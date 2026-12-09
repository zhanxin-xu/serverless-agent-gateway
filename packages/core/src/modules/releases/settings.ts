// The GitHub releases module's own settings.
import type { ConfigDecl } from "../types.js";

export const DEFAULT_ASSET_PATTERNS = "*.apk,*.zip,*.exe,*.msi,*.dmg,*.AppImage,*.deb,*.rpm,*.tar.gz,*.ipa";

export const CONFIG: ConfigDecl = {
  group: {
    id: "releases",
    label: "发版推送",
    help: "接收 GitHub Releases 回调（POST /api/webhook/github），唤醒机器人播报更新说明与安装包，并支持群友查最新版本。在各个聊天的设置里填 GitHub 仓库地址即可开启。",
    enabledBy: "RELEASES_WEBHOOK_SECRET",
    essentials: ["RELEASES_WEBHOOK_SECRET"],
  },
  settings: [
    {
      key: "RELEASES_WEBHOOK_SECRET",
      group: "releases",
      label: "GitHub Webhook Secret",
      kind: "secret",
      generate: true,
      help: "在 GitHub 仓库 Settings → Webhooks 填入同一个 Secret，Payload URL 填 https://<你的域名>/api/webhook/github，Content type 选 application/json，事件勾选 Releases。",
    },
    {
      key: "RELEASES_GITHUB_TOKEN",
      group: "releases",
      label: "GitHub Token（可选）",
      kind: "secret",
      help: "公开仓库可留空；私有仓库或避免 GitHub API 查最新版本限流时可填一个带 Contents 只读权限的 Fine-grained Token。",
    },
    {
      key: "RELEASES_INCLUDE_PRERELEASE",
      group: "releases",
      label: "预览版（Prerelease）",
      kind: "enum",
      default: "yes",
      options: [
        { value: "yes", label: "包含预览版" },
        { value: "no", label: "仅正式版" },
      ],
      help: "收到标记为 Pre-release 的新版本时是否推送，以及查询最新版本时是否包含预览版。",
    },
    {
      key: "RELEASES_ASSET_PATTERNS",
      group: "releases",
      label: "安装包文件名规则",
      kind: "text",
      default: DEFAULT_ASSET_PATTERNS,
      help: "逗号分隔的通配符，用于筛选要发到群里的发布附件（自动忽略 .sha256/.sig 等校验文件）。留空则匹配全部非校验附件。",
    },
    {
      key: "RELEASES_MAX_ASSET_MB",
      group: "releases",
      label: "单文件大小上限（MB）",
      kind: "int",
      default: "100",
      min: 1,
      help: "超过此大小的发布附件不直接下载转发，改为在说明里附下载链接（QQ 官方单文件硬上限为 200 MB）。",
    },
  ],
};
