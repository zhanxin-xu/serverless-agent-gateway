/**
 * GitHub API & webhook signature helpers for the releases module.
 */
import crypto from "node:crypto";
import { settingInt, settingValue } from "../../config.js";
import { formatBytes, type ReleaseAssetInfo } from "./repo.js";

const GITHUB_API = "https://api.github.com";
const USER_AGENT = "serverless-agent-gateway";
const MAX_BODY_CHARS = 4_000;

export interface ReleaseInfo {
  id: number;
  repo: string;
  tag: string;
  name: string;
  body: string;
  htmlUrl: string;
  prerelease: boolean;
  draft: boolean;
  publishedAt?: string;
  assets: ReleaseAssetInfo[];
}

interface RawGitHubAsset {
  name?: string;
  size?: number;
  browser_download_url?: string;
  content_type?: string;
}

interface RawGitHubRelease {
  id?: number;
  tag_name?: string;
  name?: string | null;
  body?: string | null;
  html_url?: string;
  prerelease?: boolean;
  draft?: boolean;
  published_at?: string | null;
  created_at?: string | null;
  assets?: RawGitHubAsset[];
}

export function normalizeRelease(repo: string, raw: RawGitHubRelease): ReleaseInfo {
  const tag = String(raw.tag_name ?? "").trim();
  const assets: ReleaseAssetInfo[] = (raw.assets ?? [])
    .filter((a) => typeof a.name === "string" && typeof a.browser_download_url === "string")
    .map((a) => ({
      name: a.name!,
      size: Number(a.size ?? 0),
      downloadUrl: a.browser_download_url!,
      ...(a.content_type ? { contentType: a.content_type } : {}),
    }));
  return {
    id: Number(raw.id ?? 0),
    repo,
    tag,
    name: String(raw.name || tag || "新版本").trim(),
    body: String(raw.body ?? "").trim(),
    htmlUrl: String(raw.html_url ?? `https://github.com/${repo}/releases/tag/${encodeURIComponent(tag)}`),
    prerelease: Boolean(raw.prerelease),
    draft: Boolean(raw.draft),
    publishedAt: raw.published_at ?? raw.created_at ?? undefined,
    assets,
  };
}

/** Verify GitHub's `X-Hub-Signature-256` header ("sha256=<hex>"). */
export function verifyGitHubSignature(secret: string, rawBody: string, signatureHeader: string): boolean {
  if (!secret || !signatureHeader.startsWith("sha256=")) return false;
  const expected = Buffer.from(`sha256=${crypto.createHmac("sha256", secret).update(rawBody, "utf8").digest("hex")}`, "utf8");
  const actual = Buffer.from(signatureHeader, "utf8");
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

function apiHeaders(): Record<string, string> {
  const token = settingValue("RELEASES_GITHUB_TOKEN");
  return {
    accept: "application/vnd.github+json",
    "user-agent": USER_AGENT,
    "x-github-api-version": "2022-11-28",
    ...(token ? { authorization: `Bearer ${token}` } : {}),
  };
}

/** Fetch the latest non-draft release for `repo` ("owner/repo"). */
export async function fetchLatestRelease(
  repo: string,
  opts: { includePrerelease: boolean; timeoutMs: number },
): Promise<ReleaseInfo | null> {
  const path = opts.includePrerelease
    ? `/repos/${repo}/releases?per_page=10`
    : `/repos/${repo}/releases/latest`;
  const res = await fetch(`${GITHUB_API}${path}`, {
    headers: apiHeaders(),
    signal: AbortSignal.timeout(opts.timeoutMs),
  });
  if (res.status === 404) return null;
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`GitHub API ${path} failed: HTTP ${res.status} ${text.slice(0, 200)}`);
  }
  const parsed: unknown = text ? JSON.parse(text) : null;
  if (opts.includePrerelease) {
    const list = Array.isArray(parsed) ? (parsed as RawGitHubRelease[]) : [];
    const first = list.find((r) => r && !r.draft);
    return first ? normalizeRelease(repo, first) : null;
  }
  const single = parsed as RawGitHubRelease | null;
  return single && !single.draft ? normalizeRelease(repo, single) : null;
}

/** Verify an optional GitHub token against /rate_limit (for the admin console's check button). */
export async function checkGitHubToken(timeoutMs = 15_000): Promise<string> {
  const res = await fetch(`${GITHUB_API}/rate_limit`, {
    headers: apiHeaders(),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`GitHub API /rate_limit failed: HTTP ${res.status}`);
  const data = (await res.json()) as { rate?: { remaining?: number; limit?: number } };
  const rem = data.rate?.remaining;
  const lim = data.rate?.limit;
  return rem !== undefined && lim !== undefined ? `GitHub API 剩余额度 ${rem}/${lim}` : "GitHub API 可用";
}

/** Max bytes allowed for a release asset download (capped at QQ's 200 MB hard limit). */
export function maxAssetBytes(): number {
  const mb = Math.min(200, Math.max(1, settingInt("RELEASES_MAX_ASSET_MB")));
  return mb * 1024 * 1024;
}

/**
 * Download a GitHub release asset with a hard byte limit.
 * Streams chunks so an oversized response aborts before exhausting function memory.
 */
export async function downloadReleaseAsset(
  url: string,
  opts: { maxBytes: number; timeoutMs: number },
): Promise<Buffer> {
  const res = await fetch(url, {
    headers: { "user-agent": USER_AGENT },
    redirect: "follow",
    signal: AbortSignal.timeout(opts.timeoutMs),
  });
  if (!res.ok) {
    throw new Error(`下载失败: HTTP ${res.status}`);
  }
  const contentLength = Number(res.headers.get("content-length") ?? 0);
  if (contentLength > opts.maxBytes) {
    throw new Error(`文件大小 ${formatBytes(contentLength)} 超过上限 ${formatBytes(opts.maxBytes)}`);
  }
  if (!res.body) {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.byteLength > opts.maxBytes) throw new Error(`文件大小 ${formatBytes(buf.byteLength)} 超过上限 ${formatBytes(opts.maxBytes)}`);
    return buf;
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = res.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > opts.maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`文件大小超过上限 ${formatBytes(opts.maxBytes)}`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

/** Clip long release notes while keeping the beginning (summary/changelog). */
export function clipReleaseBody(body: string, max = MAX_BODY_CHARS): string {
  const trimmed = body.trim();
  if (!trimmed) return "（无更新说明）";
  if (trimmed.length <= max) return trimmed;
  return `${trimmed.slice(0, max).trimEnd()}\n…（说明过长，已截断，完整内容见发布页链接）`;
}
