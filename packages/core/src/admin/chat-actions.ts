/**
 * What an admin can do in a chat besides reading it:
 *   - say: send a message in the bot's name, as text or (`voice`) spoken in
 *     her default voice. It is logged as admin/message, which the model reads
 *     as something it said itself ("[语音] …" for a voice message).
 *   - whisper: tell the bot something the chat doesn't see; it is logged as a
 *     message to the bot (an @) signed "管理员 #ADMIN", and the bot does what
 *     it says (channels/format.ts, prompt/rules.ts).
 *   - reset (like /reset) and unlock (take a stuck run's lock).
 *
 * Platforms like QQ only take replies to a recent message (5 minutes in a
 * group, 60 in a DM; 5 replies each), so both say and whisper ride on the
 * newest message that can still take a reply, the same budget the bot uses.
 */
import crypto from "node:crypto";
import { channel } from "../composition.js";
import type { ChannelAdapter, InboundMessage } from "../channels/types.js";
import { chatEnabled, chatProfile, replyMode } from "../chats/profile.js";
import { isEvent, isWhisper, type SessionEvent } from "../conversation/events.js";
import { chatPeople } from "../conversation/people.js";
import { select, use } from "../modules/capability.js";
import { BudgetUsedError } from "../modules/spend.js";
import { describeOutgoing, type Outgoing } from "../modules/tool.js";
import { speechCapability } from "../modules/voice/capability.js";
import { MAX_TEXT_CHARS as MAX_VOICE_TEXT } from "../modules/voice/tools.js";
import { deliverOutgoing } from "../runtime/deliver.js";
import { handleMessage, resetLog } from "../runtime/ingress.js";
import { DeliveryRefusedError, Outbox, type MessageLookup } from "../runtime/outbox.js";
import type { ChatMeta } from "../runtime/types.js";
import { getStore, type SessionState } from "../store/index.js";
import { HttpError } from "./http.js";

/** How far back to look for a message that can take a reply. */
const RECENT_EVENTS = 200;
const MAX_TEXT = 2000;
/** How long making a voice message may take. */
const SPEECH_TIMEOUT_MS = 60_000;

interface ChatContext {
  session: SessionState;
  meta: ChatMeta;
  adapter: ChannelAdapter;
  /** Recent events, oldest first. */
  events: SessionEvent[];
  outbox: Outbox;
}

async function openChat(chat: string, origin?: string): Promise<ChatContext> {
  const store = getStore();
  const { session, events } = await store.recentEvents(chat, Number.MAX_SAFE_INTEGER, RECENT_EVENTS);
  if (!session) throw new HttpError(404, "这个聊天没有进行中的会话（7 天没人说话会被清理），等有人说话再试");
  const adapter = channel(session.channel);
  if (!adapter?.send) throw new HttpError(400, `${session.channel} 渠道不能主动发消息`);
  const meta: ChatMeta = { channel: session.channel, conversationId: session.conversationId, chatType: session.chatType, origin: origin ?? session.origin ?? undefined };
  const ordered = (events as SessionEvent[]).slice().reverse();
  const lookup: MessageLookup = {
    chatKey: chat,
    message: (seq) => ordered.find((e): e is SessionEvent<"user/message"> => e.seq === seq && isEvent(e, "user/message")),
  };
  return { session, meta, adapter, events: ordered, outbox: new Outbox(store, adapter, lookup, meta, undefined) };
}

/** The newest message from the platform (not an admin's whisper) that can still take a reply. */
async function replyTarget(c: ChatContext): Promise<SessionEvent<"user/message"> | undefined> {
  const messages = c.events.filter((e): e is SessionEvent<"user/message"> => isEvent(e, "user/message") && !isWhisper(e));
  for (let i = messages.length - 1; i >= 0; i--) if (await c.outbox.canReply(messages[i]!.seq)) return messages[i];
  return undefined;
}

export interface ReplyWindow {
  /** Whether the bot can be made to say something now. */
  open: boolean;
  /** Why not, for people to read. */
  reason?: string;
  seq?: number;
  sender?: string;
  replies?: number;
  max?: number;
  closesAt?: number;
  /** It would go out as a message of its own (the reply window closed; the platform takes pushes). */
  push?: boolean;
}

/** What say / whisper would reply to now. */
export async function replyWindow(chat: string): Promise<ReplyWindow> {
  let c: ChatContext;
  try {
    c = await openChat(chat);
  } catch (err) {
    if (err instanceof HttpError) return { open: false, reason: err.message };
    throw err;
  }
  const target = await replyTarget(c);
  if (!target) {
    return {
      open: false,
      reason: c.adapter.replyRule ?? "最近没有能回复的消息",
    };
  }
  const state = await c.outbox.replyState(target.seq);
  return { open: true, seq: target.seq, sender: target.data.sender, ...state };
}

function checkText(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) throw new HttpError(400, "内容是空的");
  if (trimmed.length > MAX_TEXT) throw new HttpError(400, `最多 ${MAX_TEXT} 个字`);
  return trimmed;
}

/** Whether the console can send a voice message in the bot's name, and why not. */
export function voiceAvailable(): { ok: true } | { ok: false; reason: string } {
  const selection = select(speechCapability);
  return selection.ok ? { ok: true } : { ok: false, reason: selection.reason };
}

/** `text` spoken in the bot's default voice, as send_voice would with no options. */
async function speak(text: string): Promise<Outgoing> {
  if (text.length > MAX_VOICE_TEXT) throw new HttpError(400, `语音最多 ${MAX_VOICE_TEXT} 个字`);
  const available = voiceAvailable();
  if (!available.ok) throw new HttpError(409, `发不了语音：${available.reason}`);
  const speech = use(speechCapability);
  try {
    const { pcm, sampleRate } = await speech.speak({ text, style: "", mode: "speak", voice: speech.voices()[0]!.id, timeoutMs: SPEECH_TIMEOUT_MS });
    return { kind: "voice", voice: { pcm, sampleRate, text } };
  } catch (err) {
    if (err instanceof BudgetUsedError) throw new HttpError(409, `语音额度用完了：${err.message}`);
    throw new HttpError(502, `语音没生成出来：${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Send `text` in the bot's name: as text, where "@#3B6834" mentions someone as
 * when the bot writes it, or with `voice` spoken in her default voice.
 */
export async function say(chat: string, text: string, opts: { voice?: boolean } = {}): Promise<{ seq: number; status: string }> {
  const body = checkText(text);
  const c = await openChat(chat);
  const target = await replyTarget(c);
  if (!target) throw new HttpError(409, (await replyWindow(chat)).reason ?? "现在发不出去");
  const outgoing: Outgoing = opts.voice ? await speak(body) : { kind: "text", text: body };
  let status: string;
  try {
    status = await c.outbox.deliver(target.seq, (msg) => deliverOutgoing(c.adapter, c.meta, outgoing, msg, { people: () => chatPeople(c.events) }));
  } catch (err) {
    // The platform wouldn't take it (QQ: the group doesn't allow the bot to post on its own).
    if (err instanceof DeliveryRefusedError) throw new HttpError(409, `发不出去。${c.adapter.replyRule ?? err.reason}`);
    throw err;
  }
  const store = getStore();
  const seq = await store.appendUnlocked(chat, [{ type: "admin/message", data: { text: describeOutgoing(outgoing) } }]);
  await store.log("say", chat, { text: body, replyTo: target.seq, ...(opts.voice ? { voice: true } : {}) });
  return { seq, status };
}

/**
 * Tell the bot something only it sees; it answers in this chat in its own
 * words. Runs the agent the way a message from the chat would (in the
 * background, via `background`).
 */
export async function whisper(chat: string, text: string, origin: string, background: (p: Promise<unknown>) => void): Promise<{ eventId: string }> {
  const body = checkText(text);
  // A switched-off chat would drop the whisper; a record-only or blocked one would never answer it.
  const profile = await chatProfile(chat);
  if (!chatEnabled(profile)) throw new HttpError(409, "这个聊天关掉了，不处理消息。先在“设置与额度”里打开");
  if (["record", "block"].includes(replyMode(profile))) {
    throw new HttpError(409, "这个聊天设成了只记录或屏蔽，她不会回复。先在“设置与额度”里改回正常或只回 @");
  }
  const c = await openChat(chat, origin);
  const target = await replyTarget(c);
  if (!target) throw new HttpError(409, (await replyWindow(chat)).reason ?? "现在发不出去");
  const eventId = `admin-${crypto.randomUUID()}`;
  const message: InboundMessage = {
    channel: c.meta.channel,
    eventId,
    conversationId: c.meta.conversationId,
    chatType: c.meta.chatType,
    mode: "direct",
    userId: "admin",
    senderName: "管理员",
    // Signed "管理员 #ADMIN" at ingress (replyVia marks it); the rules tell her to do what it says.
    text: `（悄悄话，${c.meta.chatType === "group" ? "群里" : "对方"}看不到，照做）${body}`,
    replyContext: { ...target.data.reply },
  };
  await getStore().log("whisper", chat, { text: body, replyTo: target.seq });
  background(handleMessage(c.adapter, message, { origin, replyVia: target.data.eventId }).catch((err) => console.error(`[admin] whisper to ${chat} failed`, err)));
  return { eventId };
}

/** Start the chat's context over, like /reset. */
export async function resetChat(chat: string): Promise<void> {
  if (!(await resetLog(chat))) throw new HttpError(404, "这个聊天没有进行中的会话");
  await getStore().log("reset", chat, {});
}

export async function unlockChat(chat: string): Promise<boolean> {
  const store = getStore();
  const released = await store.unlock(chat);
  await store.log("unlock", chat, { released });
  return released;
}
