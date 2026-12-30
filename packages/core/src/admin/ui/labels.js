// How a chat is named and shown, shared by the chat list and the chat page.
// Names and labels come from the server (GET chats / chat); only colors and faces are decided here.
import { h, pill } from "./dom.js";

/** The color of each reply mode's pill. */
const MODE_COLORS = { normal: "ok", mention: "info", record: "mute", block: "bad" };

/** The chat's reply mode as a pill: "正常", "只回 @"…; "已关闭" when the chat is switched off. */
export const modePill = (c) => (c.enabled === false ? pill("bad", "已关闭") : pill(MODE_COLORS[c.mode] ?? "mute", c.modeLabel ?? c.mode));

/** "QQ 群", "Telegram 私聊". */
export const chatKind = (c) => `${c.channelLabel ?? c.channel}${c.chatType === "group" ? " 群" : c.chatType === "private" ? " 私聊" : ""}`;

/** "老王 #3B6834" → "老王"; a label without a name stays as its short id. */
const personName = (label) => label.replace(/ #[0-9A-Za-z?]{1,6}$/, "");

/** Who's been talking: "老王、阿青、小明 等". Where the platform gives no group name, this is how a group is recognized. */
export function speakersText(c) {
  const names = (c.speakers ?? []).map(personName);
  return names.length ? `${names.join("、")}${names.length >= 5 ? " 等" : ""}` : "";
}

/** A chat's name for people: its title; else, for a DM, the person; else a short form of its key (its last part). */
export function chatName(c) {
  if (c.profile?.title) return c.profile.title;
  if (c.chatType === "private" && c.speakers?.length) return c.speakers[0];
  const id = c.chat.split(":").at(-1);
  return id.length > 10 ? `${id.slice(0, 10)}…` : id;
}

/** The bot's picture beside its lines. */
export const botFace = () => h("img", { class: "face", src: "/admin/logo.webp", alt: "", width: 36, height: 36 });

/** A person's or a chat's stand-in picture: the first character of the name, on a color that stays theirs (platforms give no pictures). */
export function face(name, { key = name, group = false } = {}) {
  let sum = 0;
  for (const c of String(key)) sum = (sum * 31 + c.codePointAt(0)) >>> 0;
  const first = [...String(name).replace(/^[^\p{L}\p{N}]+/u, "")][0] ?? "?";
  return h("span", { class: `face face-${sum % 6}${group ? " group" : ""}`, "aria-hidden": "true" }, first.toUpperCase());
}

/** A chat's face: a DM has the person's, as beside their lines; a group without a name goes by who talked last. */
export const chatFace = (c) => face(c.profile?.title || (c.speakers?.length ? personName(c.speakers[0]) : chatName(c)), { key: (c.chatType === "private" && c.speakers?.[0]) || c.chat, group: c.chatType === "group" });
