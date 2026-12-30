/** Chats: the list, one chat's history and events, its settings, and acting in it. */
import { chatRef } from "../../llm/end-user.js";
import { channel as channelNamed, host, persona } from "../../composition.js";
import { daysBefore, utcDay } from "../../chats/day.js";
import { historyAfter, historyBefore } from "../../chats/history.js";
import { ambientInterval, chatEnabled, parseProfile, profileChoices, replyMode, saveChatProfile, validateProfile } from "../../chats/profile.js";
import { quotaPolicy } from "../../chats/usage.js";
import { config } from "../../config.js";
import { arrivedMidStep, modelSees } from "../../conversation/derive.js";
import type { SessionEvent } from "../../conversation/events.js";
import { stickerUrl } from "../../modules/chat/tools.js";
import { Toolset } from "../../modules/registry.js";
import { assemble } from "../../prompt/assemble.js";
import { getStore, type ChatSummary, type StoredEvent } from "../../store/index.js";
import { replyWindow, resetChat, say, unlockChat, voiceAvailable, whisper } from "../chat-actions.js";
import { field, HttpError, type AdminRequest, type Route } from "../http.js";

const PAGE = 100;

function chatParam(req: AdminRequest): string {
  const chat = req.query.get("chat");
  if (!chat) throw new HttpError(400, "缺少 chat");
  return chat;
}

/** A seq from the query string, or undefined. */
function seqParam(req: AdminRequest, name: string): number | undefined {
  const value = req.query.get(name);
  return value !== null && /^-?\d+$/.test(value) ? Number(value) : undefined;
}

function limitParam(req: AdminRequest): number {
  const n = Number(req.query.get("limit") ?? PAGE);
  return Number.isInteger(n) && n > 0 ? Math.min(n, 500) : PAGE;
}

/** A chat as the console lists it: what's stored, plus the settings in effect. */
function view(c: ChatSummary) {
  const profile = parseProfile(c.profile ?? {});
  const channel = c.channel ?? c.chat.split(":")[0]!;
  const adapter = channelNamed(channel);
  const mode = replyMode(profile);
  return {
    ...c,
    channel,
    channelLabel: adapter?.label ?? channel,
    profile,
    enabled: chatEnabled(profile),
    mode,
    modeLabel: profileChoices().modes.find((o) => o.value === mode)?.label ?? mode,
    ambientIntervalSeconds: ambientInterval(profile),
    canSend: Boolean(adapter?.send),
    // How a provider's warning names this chat (llm/end-user.ts): a pasted end-user id finds it.
    ref: chatRef(c.chat),
  };
}

/**
 * Events as the model reads them, for the events tab: whether the model sees
 * each one, that the compaction summary is read first, and for what arrived
 * while a step was running, the step/end it's
 * read after (`readAfter`), or `readAfterStep` while that step still runs.
 * A message only moves within the events given, so polls include the running step.
 */
function asModelReads(events: StoredEvent[]) {
  const moved = arrivedMidStep(events as SessionEvent[]);
  return events.map((e) => ({
    ...e,
    modelSees: modelSees(e.type),
    // The model reads the summary of what came before ahead of everything else.
    ...(e.type === "compaction/summary" ? { readFirst: true } : {}),
    ...(moved.has(e.seq) ? (moved.get(e.seq) === undefined ? { readAfterStep: true } : { readAfter: moved.get(e.seq) }) : {}),
  }));
}

export const chatRoutes: Route[] = [
  {
    method: "GET",
    path: "chats",
    handler: async () => (await getStore().chats(utcDay())).map(view),
  },
  {
    method: "GET",
    path: "chat",
    async handler(req) {
      const chat = chatParam(req);
      const store = getStore();
      const today = utcDay();
      const [summary, usage, window] = await Promise.all([
        store.chat(chat, today),
        store.usage(chat, daysBefore(today, 6), today),
        replyWindow(chat),
      ]);
      if (!summary) throw new HttpError(404, "没有这个聊天");
      return {
        ...view(summary),
        usageByDay: usage,
        replyWindow: window,
        // The composer's "直接发语音": whether a speech provider is set up.
        voice: voiceAvailable(),
        defaults: { mode: replyMode({}), ambientIntervalSeconds: config.agent.ambientIntervalSeconds },
        choices: profileChoices(),
      };
    },
  },
  {
    method: "GET",
    // Who said what, rendered from the event log: what's new after event `after`, else a page before event `before`.
    path: "chat/history",
    handler(req) {
      const chat = chatParam(req);
      const after = seqParam(req, "after");
      if (after !== undefined) return historyAfter(getStore(), chat, after);
      return historyBefore(getStore(), chat, seqParam(req, "before") ?? Number.MAX_SAFE_INTEGER, limitParam(req));
    },
  },
  {
    method: "GET",
    // The log as the model reads it: events after `after` (polling), else a page before `before`.
    path: "chat/events",
    async handler(req) {
      const chat = chatParam(req);
      const after = seqParam(req, "after");
      const page =
        after !== undefined
          ? await getStore().open(chat, after)
          : await getStore().recentEvents(chat, seqParam(req, "before") ?? Number.MAX_SAFE_INTEGER, limitParam(req));
      const events = [...page.events].sort((a, b) => a.seq - b.seq);
      return { session: page.session, events: asModelReads(events) };
    },
  },
  {
    method: "GET",
    // One of her stickers, by name, for the history: the page's CSP keeps images on this origin, so it's fetched here.
    path: "sticker",
    async handler(req) {
      const { stickers } = persona();
      const url = stickers && stickerUrl(stickers, req.query.get("name") ?? "");
      if (!url) throw new HttpError(404, "没有这个表情包");
      const image = await fetch(url, { signal: AbortSignal.timeout(10_000) }).catch(() => undefined);
      const type = image?.headers.get("content-type") ?? "";
      if (!image?.ok || !/^image\/(gif|webp|png|jpeg)\b/.test(type)) throw new HttpError(502, "取不到这个表情包的图片");
      return new Response(image.body, { headers: { "content-type": type, "cache-control": "private, max-age=604800", "x-content-type-options": "nosniff" } });
    },
  },
  { method: "GET", path: "chat/reply-window", handler: (req) => replyWindow(chatParam(req)) },
  {
    method: "GET",
    // What the model is told and given in this chat now: the system prompt section by section, and the tools.
    path: "chat/prompt",
    async handler(req) {
      const chat = chatParam(req);
      const store = getStore();
      const today = utcDay();
      const summary = await store.chat(chat, today);
      if (!summary) throw new HttpError(404, "没有这个聊天");
      const v = view(summary);
      const toolset = new Toolset(quotaPolicy(v.profile, summary.usage ?? {}));
      const assembly = assemble({
        chatType: summary.chatType ?? "group",
        channelHint: channelNamed(v.channel)?.promptHint,
        chatExtra: v.profile.prompt,
        toolset,
      });
      return {
        sections: assembly.sections,
        tools: assembly.tools,
        modules: toolset.modules.map((m) => m.id),
        chars: assembly.prompt.length,
      };
    },
  },
  {
    method: "PUT",
    path: "chat/profile",
    async handler(req) {
      const body = await req.json();
      const chat = field(body, "chat");
      const checked = validateProfile(body.profile);
      if ("errors" in checked) throw new HttpError(400, "有设置没填对", checked.errors);
      await saveChatProfile(chat, checked.profile);
      await getStore().log("profile", chat, { profile: checked.profile });
      return checked.profile;
    },
  },
  {
    method: "POST",
    path: "chat/say",
    async handler(req) {
      const body = await req.json();
      return say(field(body, "chat"), field(body, "text"), { voice: body.voice === true });
    },
  },
  {
    method: "POST",
    path: "chat/whisper",
    async handler(req) {
      const body = await req.json();
      return whisper(field(body, "chat"), field(body, "text"), req.origin, (task) => host().background(task));
    },
  },
  {
    method: "POST",
    path: "chat/reset",
    async handler(req) {
      await resetChat(field(await req.json(), "chat"));
      return { ok: true };
    },
  },
  {
    method: "POST",
    path: "chat/unlock",
    handler: async (req) => ({ released: await unlockChat(field(await req.json(), "chat")) }),
  },
];
