/**
 * Agent tools for the GitHub releases module:
 *   - get_latest_release: inspect the latest GitHub Release for a repo watched by this chat.
 *   - send_release_asset: download a release asset from a watched repo and send it as a chat file.
 */
import { chatProfile } from "../../chats/profile.js";
import { settingValue } from "../../config.js";
import { QUOTE, REPLY_TO, replyTo, sendOptions } from "../shared/reply.js";
import type { Tool } from "../tool.js";
import { clipReleaseBody, downloadReleaseAsset, fetchLatestRelease, maxAssetBytes, type ReleaseInfo } from "./github.js";
import { filterReleaseAssets, formatBytes, normalizeGitHubRepo, sameRepo, validateReleaseAssetUrl } from "./repo.js";

function formatReleaseReport(release: ReleaseInfo, patterns: string, limitBytes: number): string {
  const matched = filterReleaseAssets(release.assets, patterns);
  const lines: string[] = [
    `仓库：${release.repo}`,
    `版本：${release.name}（tag: ${release.tag}${release.prerelease ? "，预览版" : ""}）`,
    ...(release.publishedAt ? [`发布时间：${release.publishedAt}`] : []),
    `发布页：${release.htmlUrl}`,
  ];
  if (matched.length) {
    lines.push("可发送的安装包/附件：");
    for (const a of matched) {
      const tooBig = a.size > limitBytes ? `（超过 ${formatBytes(limitBytes)} 上限，仅提供链接）` : "";
      lines.push(`- ${a.name} (${formatBytes(a.size)})${tooBig}\n  下载链接：${a.downloadUrl}`);
    }
  } else if (release.assets.length) {
    lines.push(`附件：共 ${release.assets.length} 个（未命中安装包规则，完整列表见发布页）`);
  } else {
    lines.push("附件：无");
  }
  lines.push("", "更新说明：", clipReleaseBody(release.body));
  return lines.join("\n");
}

function resolveTargetRepos(requested: string | undefined, watched: readonly string[]): string[] {
  if (!watched.length) {
    throw new Error("this chat has no GitHub repositories configured for release tracking");
  }
  const raw = requested?.trim();
  if (!raw) return [...watched];

  const normalized = normalizeGitHubRepo(raw);
  if (normalized) {
    const found = watched.find((r) => sameRepo(r, normalized));
    if (!found) throw new Error(`repository ${normalized} is not configured for this chat (watched: ${watched.join(", ")})`);
    return [found];
  }
  // Allow short repo name like "MotoDeck" when it uniquely matches a watched repo.
  const byShort = watched.filter((r) => r.split("/")[1]?.toLowerCase() === raw.toLowerCase());
  if (byShort.length === 1) return byShort;
  if (byShort.length > 1) throw new Error(`ambiguous repository name "${raw}": matches ${byShort.join(", ")}`);
  throw new Error(`repository "${raw}" is not configured for this chat (watched: ${watched.join(", ")})`);
}

export const getLatestReleaseTool: Tool = {
  name: "get_latest_release",
  description:
    "Check the latest GitHub Release (version tag, changelog, page URL, and downloadable installer assets) for the GitHub repository watched by this chat. " +
    "Omit `repo` to check all repositories configured for this chat.",
  parameters: {
    type: "object",
    properties: {
      repo: {
        type: "string",
        description: 'Optional repository name or URL (e.g. "owner/repo" or short name). Omit to use this chat\'s configured repository.',
      },
      include_prerelease: {
        type: "boolean",
        description: "Whether to include pre-releases. Omit to follow the module's default setting.",
      },
    },
  },
  async run(args, ctx) {
    const profile = await chatProfile(ctx.chat.key);
    const targets = resolveTargetRepos(typeof args.repo === "string" ? args.repo : undefined, profile.releaseRepos ?? []);
    const includePrerelease =
      typeof args.include_prerelease === "boolean"
        ? args.include_prerelease
        : settingValue("RELEASES_INCLUDE_PRERELEASE") !== "no";
    const patterns = settingValue("RELEASES_ASSET_PATTERNS");
    const limitBytes = maxAssetBytes();
    const timeoutMs = Math.min(30_000, Math.max(5_000, ctx.callBudgetMs()));

    const sections: string[] = [];
    for (const repo of targets) {
      const release = await fetchLatestRelease(repo, { includePrerelease, timeoutMs });
      if (!release) {
        sections.push(`仓库 ${repo} 还没有公开发布的 Release${includePrerelease ? "" : "（不含预览版）"}。`);
      } else {
        sections.push(formatReleaseReport(release, patterns, limitBytes));
      }
    }
    return sections.join("\n\n---\n\n");
  },
};

export const sendReleaseAssetTool: Tool = {
  name: "send_release_asset",
  role: "talk",
  description:
    "Download a GitHub Release installer/file from a repository watched by this chat and send it directly to the chat as a file message. " +
    "Pass the exact `download_url` from a release notification or get_latest_release. " +
    "If sending fails (for example, size limit or platform restriction), explain briefly and share the release download link instead.",
  parameters: {
    type: "object",
    properties: {
      url: {
        type: "string",
        description: "Exact GitHub Release asset download URL (https://github.com/<owner>/<repo>/releases/download/<tag>/<file>).",
      },
      name: {
        type: "string",
        description: "Optional display file name (defaults to the file name in the URL).",
      },
      reply_to: REPLY_TO,
      quote: QUOTE,
    },
    required: ["url"],
  },
  async run(args, ctx) {
    const rawUrl = String(args.url ?? "").trim();
    if (!rawUrl) throw new Error("url is empty");

    const profile = await chatProfile(ctx.chat.key);
    const watched = profile.releaseRepos ?? [];
    const checked = validateReleaseAssetUrl(rawUrl, watched);
    if (!checked.ok) throw new Error(checked.reason);

    const fileName = (typeof args.name === "string" && args.name.trim()) ? args.name.trim().replace(/[/\\]/g, "_") : checked.fileName;
    const limitBytes = maxAssetBytes();
    const timeoutMs = Math.min(180_000, Math.max(15_000, ctx.callBudgetMs()));
    const data = await downloadReleaseAsset(rawUrl, { maxBytes: limitBytes, timeoutMs });

    const status = await ctx.send({ kind: "file", file: { name: fileName, data } }, replyTo(args), sendOptions(args));
    return `${status} (${fileName}, ${formatBytes(data.byteLength)})`;
  },
};
