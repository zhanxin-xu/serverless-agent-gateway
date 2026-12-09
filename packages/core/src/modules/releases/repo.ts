/**
 * Pure GitHub repository and release-asset helpers (no side effects or store imports).
 * Shared by chat profile validation, the releases tools, and the GitHub webhook handler.
 */

const OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const REPO_RE = /^[A-Za-z0-9._-]{1,100}$/;

/** Metadata/signature files skipped by default when recommending release binaries. */
const CHECKSUM_SUFFIXES = [".sha256", ".sha512", ".sha1", ".md5", ".sig", ".asc", ".minisig", ".blockmap"];
const CHECKSUM_NAMES = new Set(["checksums.txt", "sha256sums", "sha256sums.txt", "sha512sums", "sha512sums.txt"]);

export interface ReleaseAssetInfo {
  name: string;
  size: number;
  downloadUrl: string;
  contentType?: string;
}

/**
 * Normalize a GitHub repo reference to "owner/repo".
 * Accepts "owner/repo", "github.com/owner/repo", "https://github.com/owner/repo(.git|/releases/...)".
 */
export function normalizeGitHubRepo(input: string): string | null {
  let raw = input.trim();
  if (!raw) return null;
  if (/^https?:\/\//i.test(raw)) {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      return null;
    }
    if (url.hostname.toLowerCase() !== "github.com" && url.hostname.toLowerCase() !== "www.github.com") return null;
    raw = url.pathname.replace(/^\/+/, "");
  } else if (/^(?:www\.)?github\.com\//i.test(raw)) {
    raw = raw.replace(/^(?:www\.)?github\.com\//i, "");
  }

  const parts = raw.split("/").filter(Boolean);
  if (parts.length < 2) return null;
  const owner = parts[0]!;
  const repo = parts[1]!.replace(/\.git$/i, "");
  if (!OWNER_RE.test(owner) || !REPO_RE.test(repo) || repo === "." || repo === "..") return null;
  return `${owner}/${repo}`;
}

/** GitHub owner/repo names are case-insensitive. */
export const sameRepo = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/** Parse and deduplicate a list of repo URLs or "owner/repo" strings (array or newline/comma text). */
export function parseRepoList(input: unknown): { repos: string[]; invalid?: string } {
  const items =
    typeof input === "string"
      ? input.split(/[\r\n,，]+/).map((s) => s.trim()).filter(Boolean)
      : Array.isArray(input)
        ? input.map((v) => (typeof v === "string" ? v.trim() : null))
        : null;
  if (!items) return { repos: [], invalid: "要填 GitHub 仓库地址列表" };

  const repos: string[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    if (item === null) return { repos: [], invalid: "仓库地址要是文字" };
    if (!item) continue;
    const normalized = normalizeGitHubRepo(item);
    if (!normalized) return { repos: [], invalid: `不是有效的 GitHub 仓库地址：${item}` };
    const key = normalized.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      repos.push(normalized);
    }
  }
  return { repos };
}

function globToRegExp(glob: string): RegExp {
  const escaped = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`, "i");
}

function isChecksumFile(name: string): boolean {
  const lower = name.toLowerCase();
  if (CHECKSUM_NAMES.has(lower)) return true;
  return CHECKSUM_SUFFIXES.some((suffix) => lower.endsWith(suffix));
}

/**
 * Filter release assets by comma-separated glob patterns (e.g. "*.apk,*.zip").
 * Always skips checksum/signature files unless no pattern filter excludes them and a pattern explicitly asks for them.
 */
export function filterReleaseAssets<T extends { name: string }>(assets: T[], patternsCsv: string): T[] {
  const patterns = patternsCsv
    .split(/[,，\r\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (!patterns.length) return assets.filter((a) => !isChecksumFile(a.name));
  const regexes = patterns.map((p) => ({ raw: p, re: globToRegExp(p) }));
  return assets.filter((asset) => {
    const checksum = isChecksumFile(asset.name);
    return regexes.some(({ raw, re }) => {
      if (!re.test(asset.name)) return false;
      // Don't let a broad pattern like "*" pull in .sha256 unless the pattern explicitly mentions that extension.
      if (checksum && !CHECKSUM_SUFFIXES.some((s) => raw.toLowerCase().includes(s))) return false;
      return true;
    });
  });
}

/** Validate that a download URL points to a release asset of one of the chat's allowed GitHub repos. */
export function validateReleaseAssetUrl(
  rawUrl: string,
  allowedRepos: readonly string[],
): { ok: true; repo: string; fileName: string } | { ok: false; reason: string } {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return { ok: false, reason: "下载链接格式不对" };
  }
  if (url.protocol !== "https:" || url.hostname.toLowerCase() !== "github.com") {
    return { ok: false, reason: "只允许从 github.com 的 Release 链接下载文件" };
  }
  // Expected path: /{owner}/{repo}/releases/download/{tag}/{fileName}
  const parts = url.pathname.split("/").filter(Boolean);
  if (parts.length < 6 || parts[2] !== "releases" || parts[3] !== "download") {
    return { ok: false, reason: "链接不是 GitHub Release 附件下载地址（应为 /releases/download/...）" };
  }
  const repo = normalizeGitHubRepo(`${parts[0]}/${parts[1]}`);
  if (!repo) return { ok: false, reason: "链接里的仓库名无效" };
  if (!allowedRepos.some((r) => sameRepo(r, repo))) {
    return { ok: false, reason: `这个聊天没有绑定仓库 ${repo}，不能发送它的文件` };
  }
  const rawName = parts.slice(5).join("/");
  let fileName: string;
  try {
    fileName = decodeURIComponent(rawName).split("/").pop() ?? "";
  } catch {
    fileName = rawName.split("/").pop() ?? "";
  }
  if (!fileName || fileName === "." || fileName === "..") {
    return { ok: false, reason: "下载链接里没有有效的文件名" };
  }
  return { ok: true, repo, fileName };
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
