/**
 * GitHub Release webhook handler (`POST /api/webhook/github`):
 * verifies the HMAC-SHA256 signature, finds every chat subscribed to the
 * repository, and wakes each chat's agent with a trusted admin notification
 * containing the release notes and downloadable asset URLs.
 */
import { channel, host } from "../../composition.js";
import { json, type ChannelAdapter, type InboundMessage } from "../../channels/types.js";
import { utcDay } from "../../chats/day.js";
import { chatEnabled, parseProfile, replyMode } from "../../chats/profile.js";
import { settingValue } from "../../config.js";
import { isEvent, isWhisper, type SessionEvent } from "../../conversation/events.js";
import { handleMessage } from "../../runtime/ingress.js";
import { Outbox, type MessageLookup } from "../../runtime/outbox.js";
import type { ChatMeta } from "../../runtime/types.js";
import { refreshSettings } from "../../settings/service.js";
import { getStore, SchemaOutdatedError, type ChatSummary } from "../../store/index.js";
import { publicOrigin } from "../../webhook.js";
import { clipReleaseBody, maxAssetBytes, normalizeRelease, verifyGitHubSignature, type ReleaseInfo } from "./github.js";
import { filterReleaseAssets, formatBytes, sameRepo, type ReleaseAssetInfo } from "./repo.js";

/** How many recent events to inspect when looking for an open passive reply window. */
const RECENT_EVENTS = 100;

interface GitHubReleaseWebhookPayload {
  action?: string;
  repository?: { full_name?: string };
  release?: {
    id?: number;
    tag_name?: string;
    name?: string | null;
    body?: string | null;
    html_url?: string;
    prerelease?: boolean;
    draft?: boolean;
    published_at?: string | null;
    created_at?: string | null;
    assets?: Array<{ name?: string; size?: number; browser_download_url?: string; content_type?: string }>;
  };
}

/** Parse `{ channel, conversationId }` from a ChatSummary, even when its session expired. */
function parseChatTarget(summary: ChatSummary): { channelName: string; conversationId: string; chatType?: "private" | "group" } | null {
  if (summary.channel && summary.conversationId) {
    return {
      channelName: summary.channel,
      conversationId: summary.conversationId,
      ...(summary.chatType ? { chatType: summary.chatType } : {}),
    };
  }
  const sep = summary.chat.indexOf(":");
  if (sep <= 0) return null;
  const channelName = summary.chat.slice(0, sep);
  const conversationId = summary.chat.slice(sep + 1);
  if (!conversationId) return null;
  return { channelName, conversationId };
}

/** Build the trusted context-injection prompt handed to the chat's agent. */
export function buildReleaseNotification(
  release: ReleaseInfo,
  matchedAssets: ReleaseAssetInfo[],
  limitBytes: number,
  chatType: "private" | "group",
): string {
  const where = chatType === "group" ? "群里" : "对方";
  const sendable = matchedAssets.filter((a) => a.size <= limitBytes);
  const oversized = matchedAssets.filter((a) => a.size > limitBytes);

  const lines: string[] = [
    `（GitHub 发版通知，${where}看不到，照做）`,
    `仓库 ${release.repo} 刚发布了新版本：${release.name}（${release.tag}${release.prerelease ? "，预览版" : ""}）。`,
    `发布页：${release.htmlUrl}`,
    "",
    "请你用自己的语气，把下面的更新说明提炼润色成一条好读的新版本播报发出去（保留关键更新点、适配/安装注意事项和发布页链接，不要直接堆砌原始 Markdown 符号）。",
  ];

  if (sendable.length) {
    lines.push("另外，请调用 send_release_asset 把下面的安装包文件直接发出去（如果平台拒收或上传失败，就在文字里贴上发布页或下载链接兜底）：");
    for (const a of sendable) {
      lines.push(`- 文件名：${a.name}（${formatBytes(a.size)}）｜下载链接：${a.downloadUrl}`);
    }
  } else if (oversized.length) {
    lines.push(`本次安装包超过 ${formatBytes(limitBytes)} 的直发上限，不用发文件，直接在播报里附上发布页或下载链接即可：`);
    for (const a of oversized) {
      lines.push(`- ${a.name}（${formatBytes(a.size)}）：${a.downloadUrl}`);
    }
  } else {
    lines.push("这次发布没有匹配到需要直发的安装包附件，只需发送更新说明和发布页链接。");
  }

  lines.push("", "--- 原始更新说明 ---", clipReleaseBody(release.body));
  return lines.join("\n");
}

/**
 * Find the best delivery path for a chat:
 *   1. If there is a recent user message with an open passive reply window, piggyback on it (saves push quota).
 *   2. Otherwise, synthesize an unprompted push context from the channel adapter (works even on quiet/expired chats).
 */
async function resolveDeliveryContext(
  chat: string,
  adapter: ChannelAdapter,
  conversationId: string,
  knownChatType?: "private" | "group",
): Promise<{ chatType: "private" | "group"; replyContext: Record<string, string>; replyVia?: string } | null> {
  const store = getStore();
  const { session, events } = await store.recentEvents(chat, Number.MAX_SAFE_INTEGER, RECENT_EVENTS);
  if (session) {
    const ordered = (events as SessionEvent[]).slice().reverse();
    const lookup: MessageLookup = {
      chatKey: chat,
      message: (seq) => ordered.find((e): e is SessionEvent<"user/message"> => e.seq === seq && isEvent(e, "user/message")),
    };
    const meta: ChatMeta = { channel: session.channel, conversationId: session.conversationId, chatType: session.chatType };
    const outbox = new Outbox(store, adapter, lookup, meta, undefined);
    const messages = ordered.filter((e): e is SessionEvent<"user/message"> => isEvent(e, "user/message") && !isWhisper(e));
    for (let i = messages.length - 1; i >= 0; i--) {
      const candidate = messages[i]!;
      if (await outbox.canReply(candidate.seq, { inWindow: true })) {
        return {
          chatType: session.chatType,
          replyContext: { ...candidate.data.reply },
          replyVia: candidate.data.eventId,
        };
      }
    }
  }

  const push = adapter.pushContext?.(conversationId);
  if (push) {
    return {
      chatType: knownChatType ?? push.chatType,
      replyContext: push.replyContext,
    };
  }
  return null;
}

async function notifyReleaseChats(
  targets: ChatSummary[],
  release: ReleaseInfo,
  matchedAssets: ReleaseAssetInfo[],
  origin: string,
): Promise<void> {
  const limitBytes = maxAssetBytes();
  const store = getStore();

  for (const summary of targets) {
    try {
      const parsed = parseChatTarget(summary);
      if (!parsed) {
        console.warn(`[releases] skipping malformed chat key "${summary.chat}"`);
        continue;
      }
      const adapter = channel(parsed.channelName);
      if (!adapter || !adapter.isConfigured() || !adapter.send) {
        console.warn(`[releases] skipping ${summary.chat}: channel "${parsed.channelName}" unavailable or sync-only`);
        continue;
      }
      const delivery = await resolveDeliveryContext(summary.chat, adapter, parsed.conversationId, parsed.chatType);
      if (!delivery) {
        console.warn(`[releases] skipping ${summary.chat}: channel "${parsed.channelName}" has no open reply window or push support`);
        continue;
      }

      const eventId = `gh-release-${release.id || release.tag}:${parsed.conversationId}`;
      const message: InboundMessage = {
        channel: parsed.channelName,
        eventId,
        conversationId: parsed.conversationId,
        chatType: delivery.chatType,
        mode: "direct",
        userId: "admin",
        senderName: "管理员",
        text: buildReleaseNotification(release, matchedAssets, limitBytes, delivery.chatType),
        replyContext: delivery.replyContext,
      };
      const outcome = await handleMessage(adapter, message, {
        origin,
        admin: true,
        ...(delivery.replyVia ? { replyVia: delivery.replyVia } : {}),
      });
      if (outcome !== "duplicate") {
        await store
          .log("release_notify", summary.chat, {
            repo: release.repo,
            tag: release.tag,
            outcome,
            assets: matchedAssets.map((a) => a.name),
          })
          .catch(() => {});
      }
      console.log(`[releases] ${release.repo}@${release.tag} -> ${summary.chat}: ${outcome}`);
    } catch (err) {
      console.error(`[releases] failed to notify ${summary.chat} for ${release.repo}@${release.tag}`, err);
    }
  }
}

/** Handle `POST /api/webhook/github`. */
export async function handleGitHubWebhook(request: Request): Promise<Response> {
  await refreshSettings();
  if (request.method !== "POST") return json({ error: "method not allowed" }, 405);
  if (settingValue("MODULE_RELEASES") === "off") return json({ error: "releases module is switched off" }, 503);
  const secret = settingValue("RELEASES_WEBHOOK_SECRET");
  if (!secret) return json({ error: "releases webhook secret is not configured" }, 503);

  const rawBody = await request.text();
  const signature = request.headers.get("x-hub-signature-256") ?? "";
  if (!verifyGitHubSignature(secret, rawBody, signature)) {
    console.warn("[releases] rejected GitHub webhook: invalid signature");
    return json({ error: "invalid signature" }, 401);
  }

  const event = request.headers.get("x-github-event") ?? "";
  const deliveryId = request.headers.get("x-github-delivery") ?? "-";
  console.log(`[releases] github webhook event=${event || "-"} delivery=${deliveryId} bytes=${rawBody.length}`);

  if (event === "ping") return json({ ok: true, pong: true });
  if (event !== "release") return json({ ok: true, ignored: event || "unknown" });

  let payload: GitHubReleaseWebhookPayload;
  try {
    payload = JSON.parse(rawBody) as GitHubReleaseWebhookPayload;
  } catch {
    return json({ error: "invalid json" }, 400);
  }

  // GitHub fires both "published" and "released" for a release; only react to "published" to avoid duplicates.
  if (payload.action !== "published" || !payload.release || !payload.repository?.full_name) {
    return json({ ok: true, ignored: `action:${payload.action ?? "none"}` });
  }
  const release = normalizeRelease(payload.repository.full_name, payload.release);
  if (release.draft) return json({ ok: true, ignored: "draft" });
  if (release.prerelease && settingValue("RELEASES_INCLUDE_PRERELEASE") === "no") {
    return json({ ok: true, ignored: "prerelease" });
  }

  const store = getStore();
  try {
    await store.ready?.();
  } catch (err) {
    if (!(err instanceof SchemaOutdatedError)) throw err;
    console.warn(`[releases] ${err.message}`);
    return json({ error: "the database is being upgraded; try again later" }, 503);
  }

  const summaries = await store.chats(utcDay());
  const targets = summaries.filter((s) => {
    const profile = parseProfile(s.profile ?? {});
    if (!chatEnabled(profile)) return false;
    const mode = replyMode(profile);
    if (mode === "block" || mode === "record") return false;
    if ((profile.disabledModules ?? []).includes("releases")) return false;
    return (profile.releaseRepos ?? []).some((r) => sameRepo(r, release.repo));
  });

  if (!targets.length) {
    console.log(`[releases] ${release.repo}@${release.tag}: no subscribed chats`);
    return json({ ok: true, repo: release.repo, tag: release.tag, matched: 0 });
  }

  const matchedAssets = filterReleaseAssets(release.assets, settingValue("RELEASES_ASSET_PATTERNS"));
  const origin = publicOrigin(request);
  host().background(notifyReleaseChats(targets, release, matchedAssets, origin));

  return json({
    ok: true,
    repo: release.repo,
    tag: release.tag,
    matched: targets.length,
    assets: matchedAssets.map((a) => a.name),
  });
}
