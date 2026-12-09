/** GitHub Release tracking, webhook broadcasts, and installer delivery. */
import { settingValue } from "../../config.js";
import { notReady, READY, type Module } from "../types.js";
import { checkGitHubToken } from "./github.js";
import { CONFIG } from "./settings.js";
import { getLatestReleaseTool, sendReleaseAssetTool } from "./tools.js";

const GUIDE = `# 发版推送与版本查询

- 有人问这个聊天关联项目的最新版本、更新内容或安装包时，先调 get_latest_release 查最新 Release，再用你自己的话总结要点回复。
- 需要把 Release 里的安装包发到聊天里时（无论是收到新版本推送通知，还是有人要安装包），用 send_release_asset 传入对应的下载链接发送文件。
- 如果 send_release_asset 返回发送失败或文件超限，别强行重试，直接在消息里附上 Release 发布页或下载链接。`;

export function releasesModule(): Module {
  return {
    id: "releases",
    label: "发版推送",
    summary: "监听 GitHub Release 回调，润色播报更新说明并发送安装包，也支持群友查最新版本。",
    config: CONFIG,
    ready: () => (settingValue("RELEASES_WEBHOOK_SECRET") ? READY : notReady("还没填 GitHub Webhook Secret")),
    tools: [getLatestReleaseTool, sendReleaseAssetTool],
    section: { order: 5700, text: () => GUIDE },
    async check() {
      if (!settingValue("RELEASES_WEBHOOK_SECRET")) throw new Error("还没填 RELEASES_WEBHOOK_SECRET");
      if (settingValue("RELEASES_GITHUB_TOKEN")) {
        const rate = await checkGitHubToken();
        return `Webhook Secret 已配置 · ${rate}`;
      }
      return "Webhook Secret 已配置（回调路径 /api/webhook/github）";
    },
  };
}

export { handleGitHubWebhook } from "./webhook.js";
