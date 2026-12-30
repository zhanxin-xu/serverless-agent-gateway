/**
 * Offline end-to-end test of the Vercel deployment: `npm test`.
 * Composes the gateway as packages/vercel does, stubs global fetch (the model
 * over the Responses API's stream, DeepSeek tools, QQ, Telegram, Supabase, Upstash Vector) and Vercel's
 * waitUntil, then drives each channel through the real webhook handler, event
 * log and agent loop.
 */
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { responsesStream } from "./fake-llm.js";

process.env.MODEL_OPENROUTER_API_KEY = "test-key";
process.env.MODEL_OPENROUTER_BASE_URL = "https://gw.example.com/api/v1/";
process.env.MODEL_OPENROUTER_MODEL = "openai/gpt-6-luna";
process.env.MODEL_OPENROUTER_EXTRA_BODY = '{"provider":{"only":["openai"],"allow_fallbacks":false},"max_output_tokens":2000}';
process.env.MODEL_OPENROUTER_EXTRA_HEADERS = '{"X-Title":"selftest"}';
process.env.SEARCH_DEEPSEEK_API_KEY = "ds-key";
process.env.QQ_APP_ID = "102000000";
process.env.QQ_APP_SECRET = "naOC0ocQE3shWLAfffVLB1rhYPG7";
process.env.TELEGRAM_BOT_TOKEN = "123:abc";
process.env.TELEGRAM_WEBHOOK_SECRET = "tg-secret";
process.env.HTTP_CHANNEL_TOKEN = "http-secret";
for (const name of [
  "UPSTASH_VECTOR_REST_URL",
  "UPSTASH_VECTOR_REST_TOKEN",
  "VERCEL",
  "VERCEL_OIDC_TOKEN",
  "SANDBOX_VERCEL_ENABLED",
  "SUPABASE_URL",
  "SUPABASE_SECRET_KEY",
]) {
  delete process.env[name];
}

// ── Capture waitUntil promises ──
const pending: Promise<unknown>[] = [];
(globalThis as Record<symbol, unknown>)[Symbol.for("@vercel/request-context")] = {
  get: () => ({ waitUntil: (p: Promise<unknown>) => pending.push(p) }),
};
const drain = async () => {
  while (pending.length) await Promise.all(pending.splice(0));
};

// ── A clock tests can move forward ──
const realNow = Date.now;
let clockOffset = 0;
Date.now = () => realNow() + clockOffset;

// ── Stub fetch ──
interface Call {
  url: string;
  body: any;
  headers: Headers;
}
const calls: Call[] = [];
let llmCalls = 0;
/** Model calls in flight right now, and the most seen at once. */
let inFlight = 0;
let maxInFlight = 0;
/** Tests can hold the fake model until they release this gate. */
let gate: Promise<void> | undefined;
let fakeInputTokens: number | undefined;

const textMessage = (text: string) => ({
  type: "message",
  role: "assistant",
  status: "completed",
  content: [{ type: "output_text", text, annotations: [] }],
});
const fnCall = (callId: string, name: string, args: unknown) => ({
  type: "function_call",
  id: `fc_${callId}`,
  call_id: callId,
  name,
  arguments: JSON.stringify(args),
});
const sendCall = (callId: string, text: string, extra: Record<string, unknown> = {}) => fnCall(callId, "send_message", { text, ...extra });
/** A tool call's id in the log is "call_id|item id" (pi-ai's): its call_id, as the fake model chose it. */
const callOf = (e: { data: { callId: string } }) => e.data.callId.split("|")[0];
/** An assistant message as the log stores it, from the configured model. */
const assistantMessage = (content: unknown[]) => ({
  role: "assistant",
  content,
  api: "openai-responses",
  provider: "https://gw.example.com/api/v1",
  model: "openai/gpt-6-luna",
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  stopReason: "toolUse",
  timestamp: 0,
});

/**
 * Supabase's Data API: the real functions of the Supabase adapter's schema.sql in a local
 * Postgres when TEST_DATABASE_URL is set, else a MemoryStore behind the same URLs.
 */
const { MemoryStore } = await import("../packages/core/src/store/index.js");
const { memoryRpc, postgresRpc, rpcResponse } = await import("./rpc-shim.js");
const pgBackend = process.env.TEST_DATABASE_URL ? await postgresRpc(process.env.TEST_DATABASE_URL) : undefined;
const supabaseRpc = pgBackend?.rpc ?? memoryRpc(new MemoryStore());
const fakeSupabase = rpcResponse(supabaseRpc, "sb_secret_test");
/** The same database as it was before the admin console: only the original functions. */
const V1_FUNCTIONS = new Set(["chat_ingest", "chat_open", "chat_append", "chat_trim", "chat_lock", "chat_claim_ambient", "chat_begin_turn", "chat_set_cursor", "reply_get", "reply_put", "image_put", "image_get", "gateway_expire"]);
const oldSupabase = rpcResponse(async (fn, args) => {
  if (!V1_FUNCTIONS.has(fn)) throw new Error(`function public.${fn}() does not exist`);
  return supabaseRpc(fn, args);
}, "sb_secret_test");

/** Minimal Upstash Vector emulator: "similarity" is just shared characters with the query. */
const vectors = new Map<string, { data: string; metadata: unknown }>();
function fakeVector(url: string, method: string, body: any) {
  const path = new URL(url).pathname;
  if (path === "/upsert-data" && method === "POST") {
    vectors.set(body.id, { data: body.data, metadata: body.metadata });
    return Response.json({ result: "Success" });
  }
  if (path === "/query-data" && method === "POST") {
    const score = (text: string) => [...new Set(body.data)].filter((ch) => text.includes(ch as string)).length / new Set(body.data).size;
    const hits = [...vectors].map(([id, v]) => ({ id, score: score(v.data), data: v.data, metadata: v.metadata }));
    return Response.json({ result: hits.sort((a, b) => b.score - a.score).slice(0, body.topK) });
  }
  if (path === "/delete" && method === "DELETE") {
    return Response.json({ result: { deleted: body.ids.filter((id: string) => vectors.delete(id)).length } });
  }
  return Response.json({ error: `unexpected ${method} ${path}`, status: 400 }, { status: 400 });
}

const textOf = (m: any): string => (typeof m.content === "string" ? m.content : m.content.find((p: any) => p.type === "input_text").text);
/** A system note ("（系统提示）…"): sent as a user message. */
const isNote = (m: any) => m.role === "user" && textOf(m).startsWith("（系统提示）");

/**
 * Fake Responses API, keyed off the newest user message (its header line dropped).
 * By default: first step calls calculate, the next answers in plain text
 * (the fallback path). Talk-only outputs get an end_turn, like a good model.
 */
async function fakeResponses(body: any) {
  llmCalls++;
  inFlight++;
  maxInFlight = Math.max(maxInFlight, inFlight);
  try {
    // The compaction call: summarize, no tools.
    const last = body.input.at(-1);
    if (last.role === "user" && textOf(last).includes("对话压缩器")) {
      assert.equal(body.tool_choice, "none");
      return respond(body, [textMessage("摘要：大家聊过天气和算术。")]);
    }
    // Only this turn's tool results count (the log keeps earlier turns' too): a turn starts after
    // the last one ended, with end_turn ("turn ended") or a plain-text answer.
    const turnStart = body.input.findLastIndex(
      (i: any) => (i.type === "function_call_output" && i.output === "turn ended") || (i.type === "message" && i.role === "assistant"),
    );
    const toolOutput = body.input.slice(turnStart + 1).findLast((i: any) => i.type === "function_call_output");
    const lastUser = body.input.findLast((i: any) => i.role === "user" && !isNote(i));
    const userText = textOf(lastUser).split("\n").slice(1).join("\n");
    if (userText.startsWith("慢") && gate) await gate;

    let output: unknown[];
    if (userText.includes("表情")) {
      output = toolOutput ? [] : [fnCall("call_s1", "send_sticker", { name: "红温了" }), sendCall("call_s2", "气死我了")];
    } else if (userText.startsWith("路过")) {
      output = [fnCall(`call_end${llmCalls}`, "end_turn", {})];
    } else if (userText.includes("连发")) {
      output = toolOutput ? [textMessage("这句是收尾文字，不应该被发出去")] : [sendCall("call_a", "第一条"), sendCall("call_b", "第二条")];
    } else if (userText.startsWith("刷屏")) {
      output = toolOutput ? [] : [1, 2, 3, 4, 5, 6].map((i) => sendCall(`call_f${i}`, `第${i}遍`));
    } else if (/^回复(\d+)/.test(userText)) {
      output = toolOutput ? [] : [sendCall("call_r", "回你之前那条", { reply_to: Number(/^回复(\d+)/.exec(userText)![1]) })];
    } else if (userText.startsWith("先挂")) {
      // Hangs up first, then talks and calculates: everything in the step still runs, in order.
      output = [fnCall("call_e", "end_turn", {}), sendCall("call_1", "第一条"), fnCall("call_c", "calculate", { expression: "6*7" }), sendCall("call_2", "第二条")];
    } else if (userText.startsWith("死循环")) {
      // Keeps calling tools until the last-step note shows up, then reports.
      const calc = fnCall(`call_l${llmCalls}`, "calculate", { expression: "1+1" });
      output = isNote(last) && textOf(last).includes("最后一步") ? [sendCall("call_done", "做到一半")] : [calc];
    } else if (userText.startsWith("发文件")) {
      output = toolOutput ? [textMessage(`结果：${toolOutput.output}`)] : [fnCall("call_f", "send_file", { path: userText.slice(3).trim() })];
    } else if (userText.startsWith("存附件")) {
      const seq = Number(/^存附件\s*(\d+)/.exec(userText)?.[1] ?? 0);
      output = toolOutput ? [textMessage(`结果：${toolOutput.output}`)] : [fnCall("call_sa", "save_attachment", { message: seq })];
    } else if (userText.startsWith("断网")) {
      // A model that keeps trying: two messages every step, whatever happened before.
      output = [fnCall(`call_n${llmCalls}a`, "send_message", { text: "第一句" }), fnCall(`call_n${llmCalls}b`, "send_message", { text: "第二句" })];
    } else if (userText.startsWith("引用")) {
      output = toolOutput ? [] : [sendCall("call_quote", "收到", { quote: true })];
    } else if (userText.startsWith("艾特")) {
      // Says the rest of the message back, so a test can put @#ID in it.
      output = toolOutput ? [] : [sendCall("call_at", userText.slice(2).trim())];
    } else if (userText.startsWith("说句话")) {
      output = toolOutput ? [textMessage(`结果：${toolOutput.output}`)] : [fnCall("call_v", "send_voice", { text: userText.slice(3).trim() || "你好呀" })];
    } else if (userText.startsWith("读图")) {
      output = toolOutput ? [textMessage("看到了")] : [fnCall("call_r", "read_file", { path: "out/plot.png" })];
    } else if (userText.includes("GitHub 发版通知")) {
      const urlMatch = /下载链接：(https:\/\/github\.com\/\S+)/.exec(userText);
      output = toolOutput
        ? []
        : [
            sendCall("call_rel_msg", "MotoDeck 发新版啦，快更新！"),
            ...(urlMatch ? [fnCall("call_rel_asset", "send_release_asset", { url: urlMatch[1] })] : []),
          ];
    } else if (userText.startsWith("查最新版")) {
      output = toolOutput ? [textMessage(`最新：${toolOutput.output.split("\n")[1] ?? toolOutput.output}`)] : [fnCall("call_rel_get", "get_latest_release", {})];
    } else if (toolOutput) {
      output = [{ type: "reasoning", id: "rs_2", summary: [] }, textMessage(`答案是 ${toolOutput.output}`)];
    } else {
      output = [
        { type: "reasoning", id: "rs_1", summary: [{ type: "summary_text", text: "先算一下" }], encrypted_content: "enc" },
        userText.startsWith("搜索")
          ? fnCall("call_s", "web_search", { query: userText.slice(2).trim() })
          : fnCall(`call_${llmCalls}`, "calculate", { expression: "(2+3)*4" }),
      ];
    }
    const TALK = ["send_message", "send_sticker", "send_file", "send_voice", "send_release_asset"];
    if (output.length && output.every((o: any) => o.type === "function_call" && TALK.includes(o.name))) {
      output = [...output, fnCall(`call_end${llmCalls}`, "end_turn", {})];
    }
    return respond(body, output);
  } finally {
    inFlight--;
  }
}
function respond(_body: any, output: any[]) {
  const input = fakeInputTokens ?? 10;
  return responsesStream(output, {
    input_tokens: input,
    input_tokens_details: { cached_tokens: 6 },
    output_tokens: 5,
    output_tokens_details: { reasoning_tokens: 3 },
    total_tokens: input + 5,
  });
}

let worker: ((request: Request) => Promise<Response>) | undefined;
/** The next this-many calls to QQ's API fail to connect (as undici reports a connect timeout). */
let qqConnectFailures = 0;
/** Tests can answer a QQ API call themselves (return undefined for the normal reply). */
let qqReply: ((body: any) => Response | undefined) | undefined;
/** What the fake image API answers; set by the generate_image test. */
let imageResponse: (() => Response) | undefined;
/** Half a second of a 440 Hz tone, as the speech API returns it (mono s16le PCM). */
function tonePcm(rate = 44100): Buffer {
  const samples = new Int16Array(rate / 2);
  for (let i = 0; i < samples.length; i++) samples[i] = Math.round(8000 * Math.sin((2 * Math.PI * 440 * i) / rate));
  return Buffer.from(samples.buffer);
}
/** What the fake speech API answers; PCM at 44.1 kHz unless a test changes it. */
let ttsResponse = () => new Response(new Uint8Array(tonePcm()), { headers: { "content-type": "audio/pcm;rate=44100;channels=1" } });

globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const req = new Request(input, init);
  const url = req.url;
  if (url.endsWith("/api/worker")) {
    calls.push({ url, body: await req.clone().json(), headers: req.headers });
    return worker!(req);
  }
  const isBinaryPut = req.method === "PUT" && url.startsWith("https://cos.example.qq.com/");
  const body = isBinaryPut
    ? Buffer.from(await req.arrayBuffer())
    : (() => {
        return null;
      })();
  if (isBinaryPut) {
    calls.push({ url, body, headers: req.headers });
    return new Response("", { status: 200 });
  }
  const text = await req.text();
  const parsedBody = text && req.headers.get("content-type")?.includes("json") !== false ? safeJson(text) : text;
  calls.push({ url, body: parsedBody, headers: req.headers });
  const reqBody = parsedBody;

  if (url === "https://gw.example.com/api/v1/responses") return fakeResponses(reqBody);
  if (url === "https://img.example.com/api/v1/images") return imageResponse!();
  if (url.startsWith("https://oai.example.com/v1/images/")) return imageResponse!();
  if (url === "https://tts.example.com/api/v1/audio/speech") return ttsResponse();
  if (url === "https://img.example.com/api/v1/key") {
    return Response.json({
      data: { label: "sk-or-v1-img...", limit: 2, limit_remaining: 1.88, limit_reset: "daily", usage: 0.12, usage_daily: 0.12, usage_weekly: 0.12, usage_monthly: 0.12 },
    });
  }
  if (url === "https://img.example.com/broken/key") return new Response("not found", { status: 404 });
  if (url === "https://api.deepseek.com/v1/tools/search") {
    return Response.json({ results: [{ title: "DeepSeek V4", url: "https://example.com/v4", summary: "发布了", rerank_score: 2.1, authority: 3 }] });
  }
  if (url === "https://api.deepseek.com/v1/tools/fetch") return Response.json({ title: "T", content: "# body" });
  if (url === "https://api.deepseek.com/user/balance") {
    return Response.json({
      is_available: true,
      balance_infos: [{ currency: "CNY", total_balance: "12.50", granted_balance: "2.50", topped_up_balance: "10.00" }],
    });
  }
  if (url === "https://gw.example.com/api/v1/key") {
    return Response.json({
      data: {
        label: "sk-or-v1-abc...xyz",
        limit: 20,
        limit_remaining: 14.5,
        limit_reset: "monthly",
        usage: 5.5,
        usage_daily: 0.3,
        usage_weekly: 1.2,
        usage_monthly: 5.5,
        byok_usage: 3,
        byok_usage_daily: 0.34,
        byok_usage_weekly: 1,
        byok_usage_monthly: 3,
        include_byok_in_limit: true,
        is_free_tier: false,
        effective_budget: { scope: "api_key", limit_usd: 20, spend_usd: 5.5, remaining_usd: 14.5, reset_interval: "monthly", resets_at: "2026-12-01T00:00:00Z", include_byok: true },
      },
    });
  }
  if (url.startsWith("https://db.example.supabase.co/rest/v1/rpc/")) return fakeSupabase(url, req.headers, reqBody);
  if (url.startsWith("https://olddb.example.supabase.co/rest/v1/rpc/")) return oldSupabase(url, req.headers, reqBody);
  if (url.startsWith("https://vector.example.com/")) return fakeVector(url, req.method, reqBody);
  if (url.startsWith("https://api.github.com/repos/zhanxin-xu/MotoDeck/releases")) {
    const rel = {
      id: 901,
      tag_name: "v0.1.0-preview.2",
      name: "MotoDeck 0.1.0-preview.2",
      body: "新增 450R 实车验证通过。",
      html_url: "https://github.com/zhanxin-xu/MotoDeck/releases/tag/v0.1.0-preview.2",
      prerelease: false,
      draft: false,
      published_at: "2026-12-09T16:28:08Z",
      assets: [
        {
          name: "MotoDeck-0.1.0-preview.2.apk",
          size: 6 * 1024 * 1024,
          browser_download_url: "https://github.com/zhanxin-xu/MotoDeck/releases/download/v0.1.0-preview.2/MotoDeck-0.1.0-preview.2.apk",
        },
        {
          name: "MotoDeck-0.1.0-preview.2.apk.sha256",
          size: 95,
          browser_download_url: "https://github.com/zhanxin-xu/MotoDeck/releases/download/v0.1.0-preview.2/MotoDeck-0.1.0-preview.2.apk.sha256",
        },
      ],
    };
    return Response.json(url.endsWith("/latest") ? rel : [rel]);
  }
  if (url === "https://github.com/zhanxin-xu/MotoDeck/releases/download/v0.1.0-preview.2/MotoDeck-0.1.0-preview.2.apk") {
    // 6 MB synthetic APK (> 5 MB direct limit) to exercise QQ v2 chunked upload.
    const data = Buffer.alloc(6 * 1024 * 1024, 0x4b);
    return new Response(data, { headers: { "content-type": "application/vnd.android.package-archive", "content-length": String(data.byteLength) } });
  }
  if (url.startsWith("https://multimedia.nt.qq.com.cn/")) {
    if (url.includes("missing")) return new Response("gone", { status: 404 });
    if (url.includes("flaky") && calls.filter((c) => c.url === url).length === 1) return new Response("busy", { status: 503 });
    return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), { headers: { "content-type": "image/png" } });
  }
  if (url.startsWith("https://api.sgroup.qq.com/") && qqConnectFailures > 0) {
    qqConnectFailures--;
    throw new TypeError("fetch failed", { cause: Object.assign(new Error("Connect Timeout Error"), { code: "UND_ERR_CONNECT_TIMEOUT" }) });
  }
  if (url === "https://bots.qq.com/app/getAppAccessToken") return Response.json({ access_token: "qq-token", expires_in: "7200" });
  if (url.startsWith("https://api.sgroup.qq.com/v2/") && url.endsWith("/upload_prepare")) {
    const size = Number(reqBody.file_size);
    const block = 5 * 1024 * 1024;
    const count = Math.ceil(size / block);
    return Response.json({
      upload_id: "up_chunk_1",
      block_size: block,
      // Real QQ returns 1-based part indices.
      parts: Array.from({ length: count }, (_, i) => ({
        index: i + 1,
        presigned_url: `https://cos.example.qq.com/part/${i + 1}`,
        block_size: Math.min(block, size - i * block),
      })),
    });
  }
  if (url.startsWith("https://api.sgroup.qq.com/v2/") && url.endsWith("/upload_part_finish")) {
    // Simulate a transient 850012 BDH retry on the first part_finish call.
    if (reqBody.part_index === 1 && calls.filter((c) => c.url === url && c.body?.part_index === 1).length === 1) {
      return Response.json({ message: "large file upload, bdh need retry", code: 850012, err_code: 850012 }, { status: 500 });
    }
    return Response.json({});
  }
  if (url.startsWith("https://api.sgroup.qq.com/v2/") && url.endsWith("/files")) {
    return Response.json({ file_uuid: "u1", file_info: reqBody?.upload_id ? `CHUNKED:${reqBody.upload_id}` : "FILEINFO", ttl: 3600 });
  }
  if (url.startsWith("https://api.sgroup.qq.com/")) return qqReply?.(reqBody) ?? Response.json({ id: "sent", timestamp: 1 });
  if (url.startsWith("https://api.telegram.org/")) return Response.json({ ok: true, result: {} });
  throw new Error(`unexpected fetch ${url}`);
}) as typeof fetch;

function safeJson(text: string) {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

(await import("../packages/vercel/src/composition.js")).composeVercel();
const { handleWebhook } = await import("../packages/core/src/webhook.js");
const { handleWorker } = await import("../packages/vercel/src/worker.js");
worker = handleWorker;
const registry = await import("../packages/core/src/modules/registry.js");
const { activeTools } = registry;
/** Run one tool the way a turn would, with every active tool and no chat policy. */
const runTool = (name: string, rawArgs: string, ctx: import("../packages/core/src/modules/tool.js").ToolContext) =>
  new registry.Toolset().run(name, JSON.parse(rawArgs || "{}"), ctx);
const { callBudgetMs } = await import("../packages/core/src/agent/budget.js");
const { evaluate } = await import("../packages/core/src/modules/basics/tools.js");
const { messageHeader } = await import("../packages/core/src/channels/format.js");
const { getStore, resetStore } = await import("../packages/core/src/store/index.js");
const { PostgresStore, supabaseConfig } = await import("../packages/adapters/src/supabase/index.js");
const qqMod = await import("../packages/adapters/src/qq/index.js");
const qqHint = qqMod.qqAdapter.promptHint!;
qqMod.partFinishRetry.delayMs = 5;
const { config } = await import("../packages/core/src/config.js");
const { chatModelCapability } = await import("../packages/core/src/modules/model/capability.js");
const { use } = await import("../packages/core/src/modules/capability.js");
const modelIdentity = () => use(chatModelCapability).identity();
const { settingJson } = await import("../packages/core/src/config.js");
const { setWorkspaceFactory } = await import("../packages/core/src/modules/sandbox/workspace.js");
const { attachmentFileName } = await import("../packages/core/src/modules/sandbox/tools.js");
const { driveName } = await import("../packages/adapters/src/vercel-sandbox/sandbox/client.js");
(await import("../packages/core/src/channels/net.js")).connectRetry.delayMs = 5;

/** Tool context for calling tools directly, outside a conversation. */
const testChat = { key: "http:c0", scene: "私聊" as const, sender: "#USER01", endUser: "http.test" };
const noCtx = {
  sent: [] as string[],
  send: async () => "sent",
  deadline: Number.POSITIVE_INFINITY,
  callBudgetMs(this: { deadline: number }) {
    return callBudgetMs(this.deadline);
  },
  chat: testChat,
  images: [],
  onRunEnd: () => {},
  attachments: (_seq: number) => undefined as Array<{ name: string; url: string; contentType: string }> | undefined,
  people: () => [] as Array<{ id: string; userId?: string; name?: string; lastSeen: number }>,
};

/** A chat's events as stored. */
async function events(chatKey: string): Promise<Array<{ seq: number; type: string; data: any }>> {
  return (await getStore().open(chatKey, -1)).events;
}

// ── QQ signing helpers (independent of the implementation under test) ──
function qqKeys(secret: string) {
  let seed = secret;
  while (seed.length < 32) seed += seed;
  const privateKey = crypto.createPrivateKey({
    key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.from(seed.slice(0, 32))]),
    format: "der",
    type: "pkcs8",
  });
  return { privateKey, publicKey: crypto.createPublicKey(privateKey) };
}
const keys = qqKeys(process.env.QQ_APP_SECRET!);

function qqRequest(payload: unknown, sign = true) {
  const body = JSON.stringify(payload);
  const ts = "1725000000";
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (sign) {
    headers["x-signature-timestamp"] = ts;
    headers["x-signature-ed25519"] = crypto.sign(null, Buffer.from(ts + body), keys.privateKey).toString("hex");
  }
  return new Request("https://bot.example.com/api/webhook/qq", { method: "POST", headers, body });
}
/** A message timestamp `m` minutes ago, as QQ sends it. */
const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();
const c2c = (id: string, content: string, user = "USER1", extra: Record<string, unknown> = {}) =>
  qqRequest({ op: 0, t: "C2C_MESSAGE_CREATE", d: { id, content, author: { user_openid: user }, ...extra } });

const httpCall = (text: string, conversationId = "c1") =>
  handleWebhook(
    new Request("http://localhost/api/webhook/http", {
      method: "POST",
      headers: { authorization: "Bearer http-secret" },
      body: JSON.stringify({ conversationId, text }),
    }),
    "http",
  ).then((r) => r.json() as Promise<{ reply: string | null; messages: string[]; queued?: true }>);

const llmRequests = () => calls.filter((c) => c.url.endsWith("/responses"));
/** What people said (system notes left out). */
const userLines = (req: Call) => req.body.input.filter((i: any) => i.role === "user" && !isNote(i)).map(textOf);
/** The system prompt of a Responses request: its leading system message. */
const systemOf = (body: any): string => {
  const first = body.input[0];
  assert.equal(first.role, "system");
  return textOf(first);
};
const sentTo = (path: string) => calls.filter((c) => c.url.endsWith(path)).map((c) => c.body);

let passed = 0;
async function test(name: string, fn: () => Promise<void> | void) {
  calls.length = 0;
  llmCalls = 0;
  maxInFlight = 0;
  await fn();
  await drain();
  passed++;
  console.log(`✓ ${name}`);
}

await test("calculator", () => {
  assert.equal(evaluate("(2+3)*4"), 20);
  assert.equal(evaluate("2^3^2"), 512);
  assert.equal(evaluate("-1.5 + 10 % 4"), 0.5);
  assert.throws(() => evaluate("2 +"));
});

await test("config: extra body / base url parsing", () => {
  assert.equal(modelIdentity().provider, "https://gw.example.com/api/v1");
  const saved = process.env.MODEL_OPENROUTER_EXTRA_BODY;
  process.env.MODEL_OPENROUTER_EXTRA_BODY = "{bad";
  assert.throws(() => settingJson("MODEL_OPENROUTER_EXTRA_BODY"), /MODEL_OPENROUTER_EXTRA_BODY is not valid JSON/);
  process.env.MODEL_OPENROUTER_EXTRA_BODY = "[1]";
  assert.throws(() => settingJson("MODEL_OPENROUTER_EXTRA_BODY"), /must be a JSON object/);
  process.env.MODEL_OPENROUTER_EXTRA_BODY = saved;
});

await test("DeepSeek-backed tools only enabled with SEARCH_DEEPSEEK_API_KEY", () => {
  assert.deepEqual(
    activeTools().map((t) => t.name),
    // In module order (src/modules/registry.ts): chat, basics, model, search.
    ["send_message", "send_sticker", "end_turn", "chat_members", "get_current_time", "calculate", "get_llm_key_limit", "web_search", "web_fetch", "get_search_balance"],
  );
  process.env.SEARCH_DEEPSEEK_API_KEY = "";
  assert.deepEqual(
    activeTools().map((t) => t.name),
    ["send_message", "send_sticker", "end_turn", "chat_members", "get_current_time", "calculate", "get_llm_key_limit"],
  );
  process.env.SEARCH_DEEPSEEK_API_KEY = "ds-key";
});

await test("get_search_balance: DeepSeek /user/balance", async () => {
  const out = JSON.parse(await runTool("get_search_balance", "{}", noCtx));
  const req = calls.find((c) => c.url === "https://api.deepseek.com/user/balance")!;
  assert.equal(req.headers.get("authorization"), "Bearer ds-key");
  assert.equal(out.available, true);
  assert.deepEqual(out.balances[0], { currency: "CNY", total: "12.50", granted: "2.50", topped_up: "10.00", approx_search_calls_left: 2500 });
});

await test("get_llm_key_limit: {baseUrl}/key with extra headers", async () => {
  const out = JSON.parse(await runTool("get_llm_key_limit", "{}", noCtx));
  const req = calls.find((c) => c.url === "https://gw.example.com/api/v1/key")!;
  assert.equal(req.headers.get("authorization"), "Bearer test-key");
  assert.equal(req.headers.get("x-title"), "selftest");
  const model = out.model_key;
  assert.equal(model.limit_remaining, 14.5);
  assert.deepEqual(model.usage, { today: 0.3, this_week: 1.2, this_month: 5.5, all_time: 5.5 });
  assert.deepEqual(model.byok_usage, { today: 0.34, this_week: 1, this_month: 3, all_time: 3 }, "BYOK spend reported apart from credits");
  assert.equal(model.limit_counts_byok, true);
  assert.equal(model.effective_budget.remaining, 14.5);
  assert.equal(model.effective_budget.counts_byok, true);
  assert.equal(model.effective_budget.reset_interval, "monthly");
  assert.equal(out.image_key, undefined, "no image key configured");
  assert.match(out.note, /00:00 UTC/);
});

await test("get_image_key_limit: the image module reports its own key, and which other module spends from the same key", async () => {
  process.env.IMAGE_OPENROUTER_API_KEY = "img-key";
  process.env.IMAGE_OPENROUTER_BASE_URL = "https://img.example.com/api/v1";
  // The image module needs the workspace to be on.
  process.env.SANDBOX_VERCEL_ENABLED = "1";
  try {
    assert.equal(JSON.parse(await runTool("get_llm_key_limit", "{}", noCtx)).image_key, undefined, "the model's report is about the model's key only");
    const out = JSON.parse(await runTool("get_image_key_limit", "{}", noCtx));
    const req = calls.find((c) => c.url === "https://img.example.com/api/v1/key")!;
    assert.equal(req.headers.get("authorization"), "Bearer img-key");
    assert.equal(req.headers.get("x-title"), null, "the model's extra headers stay with the model key");
    assert.deepEqual(out.image_key.usage, { today: 0.12, this_week: 0.12, this_month: 0.12, all_time: 0.12 });
    assert.equal(out.image_key.limit_remaining, 1.88);
    assert.match(out.note, /00:00 UTC/);

    process.env.IMAGE_OPENROUTER_BASE_URL = "https://img.example.com/broken";
    assert.match(await runTool("get_image_key_limit", "{}", noCtx), /^Error: .*HTTP 404/);

    // The same key as the chat model's: told by the key itself, whoever issued it.
    process.env.IMAGE_OPENROUTER_BASE_URL = "https://img.example.com/api/v1";
    process.env.IMAGE_OPENROUTER_API_KEY = "test-key";
    const shared = JSON.parse(await runTool("get_image_key_limit", "{}", noCtx));
    assert.deepEqual(shared.same_key_as, ["模型"]);
    assert.deepEqual(JSON.parse(await runTool("get_llm_key_limit", "{}", noCtx)).same_key_as, ["画图"]);
    const { balanceGroups } = await import("../packages/core/src/modules/balance.js");
    assert.deepEqual(balanceGroups().map((g) => g.map((m) => m.id)), [["model", "image"], ["search"]], "the console shows one tile per key");
  } finally {
    delete process.env.IMAGE_OPENROUTER_API_KEY;
    delete process.env.IMAGE_OPENROUTER_BASE_URL;
    delete process.env.SANDBOX_VERCEL_ENABLED;
  }
});

await test("qq: op13 callback validation", async () => {
  const res = await handleWebhook(qqRequest({ op: 13, d: { plain_token: "abc", event_ts: "123" } }, false), "qq");
  const data = (await res.json()) as { plain_token: string; signature: string };
  assert.equal(data.plain_token, "abc");
  assert.ok(crypto.verify(null, Buffer.from("123abc"), keys.publicKey, Buffer.from(data.signature, "hex")));
});

await test("qq: rejects bad signature", async () => {
  const req = c2c("m0", "hi", "u");
  req.headers.set("x-signature-ed25519", "00".repeat(64));
  assert.equal((await handleWebhook(req, "qq")).status, 401);
});

await test("qq: c2c → ACK, turn on the event log, tool loop, passive reply", async () => {
  const res = await handleWebhook(c2c("msg-1", " 算一下 (2+3)*4 "), "qq");
  assert.deepEqual(await res.json(), { op: 12, d: 0 });
  await drain();

  assert.equal(llmCalls, 2, "tool round-trip = 2 model calls");
  const [first, second] = llmRequests();
  assert.equal(first!.headers.get("authorization"), "Bearer test-key");
  assert.equal(first!.headers.get("x-title"), "selftest");
  assert.equal(first!.body.model, "openai/gpt-6-luna");
  assert.deepEqual(first!.body.provider, { only: ["openai"], allow_fallbacks: false }, "extra body passed through");
  assert.equal(first!.body.max_output_tokens, 2000);
  assert.ok(systemOf(first!.body).startsWith("# 身份"), "built-in persona prompt");
  const instructions: string = systemOf(first!.body);
  assert.ok(instructions.includes(`\n\n${qqHint}\n\n# 发消息、表情包与结束一轮`), "the channel hint comes after the rules, before the modules' sections");
  assert.match(systemOf(first!.body), /# 这个聊天\n\n这是私聊，每条消息都是对你说的。/, "a DM gets the DM rule");
  assert.doesNotMatch(systemOf(first!.body), /这是群聊/);
  assert.equal(first!.body.tool_choice, "required");
  // Stateless, with the reasoning sent back encrypted, on the chat's own prompt cache (its key not the chat's ids).
  assert.equal(first!.body.store, false);
  assert.deepEqual(first!.body.include, ["reasoning.encrypted_content"]);
  assert.match(first!.body.prompt_cache_key, /^[0-9a-f]{32}$/);
  assert.equal(second!.body.prompt_cache_key, first!.body.prompt_cache_key);
  // Who each call answers, opaque to the provider and ours to trace back: channel, chat hash, person hash.
  const { endUserId } = await import("../packages/core/src/llm/end-user.js");
  const endUser = endUserId("qq:c2c:USER1", "USER1");
  assert.match(endUser, /^qq\.[0-9a-f]{16}\.[0-9a-f]{16}$/);
  assert.deepEqual([first!.body.safety_identifier, first!.body.user, second!.body.safety_identifier], [endUser, endUser, endUser]);
  const crypto = await import("node:crypto");
  assert.equal(endUser.split(".")[1], crypto.createHash("sha256").update("qq:c2c:USER1").digest("hex").slice(0, 16), "the chat part is the chat key's hash");
  assert.ok((await events("qq:c2c:USER1")).filter((e) => e.type === "step/start").every((e) => e.data.endUser === endUser), "each step records it"); 
  const [, message, ...rest] = first!.body.input;
  assert.match(textOf(message), /^\[第0条｜\d{4}\/\d{2}\/\d{2}.* Asia\/Shanghai｜私聊｜发送人 #USER1\]\n算一下 \(2\+3\)\*4$/);
  assert.deepEqual(rest, [], "an ordinary turn starts with the messages alone: no note");

  // Stateless replay of the log: the reasoning item as the model returned it (whole), the call, its output.
  assert.deepEqual(second!.body.input.slice(2).map((i: any) => i.type), ["reasoning", "function_call", "function_call_output"]);
  assert.deepEqual(second!.body.input[2], { type: "reasoning", id: "rs_1", summary: [{ type: "summary_text", text: "先算一下" }], encrypted_content: "enc" });
  assert.deepEqual(second!.body.input[3], { type: "function_call", id: "fc_call_1", call_id: "call_1", name: "calculate", arguments: '{"expression":"(2+3)*4"}' });
  assert.deepEqual(second!.body.input[4], { type: "function_call_output", call_id: "call_1", output: "20" });

  const sent = calls.find((c) => c.url.includes("/v2/users/USER1/messages"))!;
  assert.equal(sent.headers.get("authorization"), "QQBot qq-token");
  assert.deepEqual(sent.body, { content: "答案是 20", msg_type: 0, msg_id: "msg-1", msg_seq: 1 });

  // The log holds everything, in dsh's vocabulary.
  assert.deepEqual(
    (await events("qq:c2c:USER1")).map((e) => e.type),
    [
      "user/message",
      "turn/start",
      "step/start",
      "assistant/message",
      "tool/call",
      "tool/result",
      "step/end",
      "step/start",
      "assistant/message",
      "step/end",
      "turn/end",
      // The plain-text answer, sent by the runner after the turn.
      "bot/sent",
    ],
  );
});

await test("event log: the next turn replays the last request verbatim (cache prefix), reasoning included", async () => {
  await httpCall("first", "replay");
  const turn1 = llmRequests().length;
  const lastOfTurn1 = llmRequests().at(-1)!.body.input;
  await httpCall("second", "replay");
  const firstOfTurn2 = llmRequests()[turn1]!.body.input;
  // Turn 2's request starts with turn 1's last request plus turn 1's final output: a strict extension.
  assert.deepEqual(firstOfTurn2.slice(0, lastOfTurn1.length), lastOfTurn1);
  assert.equal(firstOfTurn2[2].type, "reasoning");
  assert.deepEqual(firstOfTurn2[2].summary, [{ type: "summary_text", text: "先算一下" }]);
  assert.equal(firstOfTurn2[2].encrypted_content, "enc");
  assert.match(textOf(firstOfTurn2.at(-1)), /\]\nsecond$/, "turn 2 ends with its message, no note");
});

await test("qq: send_message twice + end_turn in one step → two passive replies, one model call", async () => {
  await handleWebhook(c2c("msg-2", "连发两条"), "qq");
  await drain();
  assert.deepEqual(sentTo("/v2/users/USER1/messages"), [
    { content: "第一条", msg_type: 0, msg_id: "msg-2", msg_seq: 1 },
    { content: "第二条", msg_type: 0, msg_id: "msg-2", msg_seq: 2 },
  ]);
  assert.equal(llmCalls, 1);
});

await test("reply_to: replies go to the chosen message; msg_seq and the reply count carry over between turns", async () => {
  await handleWebhook(c2c("ra", "连发", "RUSER"), "qq");
  await drain();
  await handleWebhook(c2c("rb", "回复0", "RUSER"), "qq");
  await drain();
  assert.deepEqual(
    sentTo("/v2/users/RUSER/messages").map((b) => [b.msg_id, b.msg_seq, b.content]),
    [
      ["ra", 1, "第一条"],
      ["ra", 2, "第二条"],
      ["ra", 3, "回你之前那条"],
    ],
  );
  const result = (await events("qq:c2c:RUSER")).findLast((e) => e.type === "tool/result" && callOf(e) === "call_r")!;
  assert.match(result.data.output, /^sent as a reply to 第0条 \(3\/5\)/);
});

await test("reply cap: 5 replies per message, the 6th is refused and the model sees why", async () => {
  await handleWebhook(c2c("cap", "刷屏", "CAPUSER"), "qq");
  await drain();
  assert.equal(sentTo("/v2/users/CAPUSER/messages").length, 5);
  const sixth = (await events("qq:c2c:CAPUSER")).find((e) => e.type === "tool/result" && callOf(e) === "call_f6")!;
  assert.match(sixth.data.output, /^Error: already replied to 第0条 5 times/);
  assert.equal(llmCalls, 2, "a failed send keeps the turn going after end_turn");
});

await test("stickers: the persona's set, hotlinked from its CDN", async () => {
  const { dafeiyu } = await import("../packages/vercel/src/personas/dafeiyu/index.js");
  const stickers = dafeiyu.stickers!;
  assert.ok(Object.keys(stickers.set).length >= 30);
  assert.ok(Object.values(stickers.set).every((s) => /^(meme\/\d+\.gif|0_preview\/meme\/\d+\.webp)$/.test(s.file)));
  assert.equal(stickers.baseUrl, "https://img.aigengtu.com");
});

await test("qq: send_sticker → upload by URL, msg_type 7, then text with next msg_seq", async () => {
  await handleWebhook(c2c("msg-3", "来个表情"), "qq");
  await drain();
  const upload = calls.find((c) => c.url === "https://api.sgroup.qq.com/v2/users/USER1/files")!;
  assert.deepEqual(upload.body, { file_type: 1, url: "https://img.aigengtu.com/meme/3153.gif", srv_send_msg: false });
  assert.deepEqual(sentTo("/v2/users/USER1/messages"), [
    { msg_type: 7, media: { file_info: "FILEINFO" }, msg_id: "msg-3", msg_seq: 1 },
    { content: "气死我了", msg_type: 0, msg_id: "msg-3", msg_seq: 2 },
  ]);
});

const tgUpdate = (id: number, messageId: number, text: string) =>
  new Request("https://bot.example.com/api/webhook/telegram", {
    method: "POST",
    headers: { "x-telegram-bot-api-secret-token": "tg-secret" },
    body: JSON.stringify({ update_id: id, message: { message_id: messageId, text, chat: { id: 42, type: "private" }, from: { id: 7 } } }),
  });

await test("telegram: GIF sticker goes through sendAnimation; only the first reply quotes", async () => {
  await handleWebhook(tgUpdate(10, 6, "表情来"), "telegram");
  await drain();
  const anim = calls.find((c) => c.url.endsWith("/sendAnimation"))!;
  assert.equal(anim.body.animation, "https://img.aigengtu.com/meme/3153.gif");
  assert.equal(anim.body.reply_parameters.message_id, 6, "first message quotes the user");
  assert.equal(calls.find((c) => c.url.endsWith("/sendMessage"))!.body.reply_parameters, undefined);
});

await test("telegram: secret check + reply", async () => {
  const bad = new Request("http://localhost/api/webhook/telegram", { method: "POST", body: "{}" });
  assert.equal((await handleWebhook(bad, "telegram")).status, 401);
  assert.equal((await handleWebhook(tgUpdate(9, 5, "hello"), "telegram")).status, 200);
  await drain();
  assert.equal(calls.find((c) => c.url.endsWith("/sendMessage"))!.body.chat_id, "42");
  assert.ok(calls.some((c) => c.url.endsWith("/sendChatAction")));
});

await test("http: sticker degrades to a text line", async () => {
  const { messages } = await httpCall("表情", "stk");
  assert.deepEqual(messages, ["[表情包：红温了] https://img.aigengtu.com/meme/3153.gif", "气死我了"]);
});

await test("message header: time, scene, sender, @你 (the 第N条 number is added from the seq)", () => {
  const base = { channel: "qq", eventId: "e", conversationId: "g", text: "hi", replyContext: {} };
  const now = new Date("2026-11-03T12:43:00Z");
  assert.match(messageHeader({ ...base, chatType: "group", userId: "5f0ee621a747e4683b6834" }, now), /^2026\/11\/03.*20:43 Asia\/Shanghai｜群聊｜发送人 #3B6834｜@你$/);
  assert.match(messageHeader({ ...base, chatType: "group", mode: "ambient", userId: "5f0ee621a747e4683b6834", senderName: "老王" }, now), /｜群聊｜发送人 老王 #3B6834$/);
  assert.match(messageHeader({ ...base, chatType: "private", userId: "7", senderName: "Alice" }, now), /｜私聊｜发送人 Alice #7$/);
  // #ADMIN signs the admin's whispers: no platform id comes out as it, whatever it is called.
  assert.match(messageHeader({ ...base, chatType: "group", userId: "admin", senderName: "管理员" }, now), /｜发送人 管理员 #~ADMIN｜@你$/);
  assert.match(messageHeader({ ...base, chatType: "group", userId: "admin", senderName: "管理员" }, now, "管理员 #ADMIN"), /｜发送人 管理员 #ADMIN｜@你$/);
});

await test("postgres store: one function call per operation over /rest/v1/rpc with the secret key, after one schema check", async () => {
  const store = new PostgresStore("https://db.example.supabase.co/", "sb_secret_test");
  calls.length = 0;
  const ingest = {
    chat: "qq:shape",
    channel: "qq",
    conversationId: "shape",
    chatType: "group" as const,
    eventId: "s1",
    direct: true,
    event: { type: "user/message", data: { text: "hi" } },
    reset: false,
    wake: true,
    ambientIntervalSeconds: 10,
    lockOwner: "me",
    lockTtlMs: 60_000,
  };
  assert.deepEqual(await store.ingest(ingest), { status: "acquired", seq: 0 });
  assert.equal(await store.append("qq:shape", "me", [{ type: "turn/start", data: { turn: 1 } }]), 1);
  assert.deepEqual((await store.open("qq:shape", 0)).events.map((e) => e.type), ["turn/start"]);
  assert.equal(await store.getReply("qq:shape", "s1"), null);
  const call = calls.find((c) => c.url === "https://db.example.supabase.co/rest/v1/rpc/chat_ingest")!;
  assert.equal(call.headers.get("apikey"), "sb_secret_test");
  assert.equal(call.headers.get("authorization"), null, "a sb_secret_ key is not a bearer token");
  assert.deepEqual(call.body, {
    p_chat: "qq:shape",
    p_channel: "qq",
    p_conversation_id: "shape",
    p_chat_type: "group",
    p_origin: null,
    p_event_id: "s1",
    p_direct: true,
    p_event: ingest.event,
    p_reset: false,
    p_upgrade: null,
    p_wake: true,
    p_ambient_interval_s: 10,
    p_lock_owner: "me",
    p_lock_ttl_ms: 60000,
  });
  assert.deepEqual(
    calls.map((c) => c.url.split("/").at(-1)),
    ["gateway_info", "chat_ingest", "chat_append", "chat_open", "reply_get"],
    "the schema is checked once, before the first call that touches the log",
  );
});

await test("supabase store: picked when configured; a whole conversation runs on it", async () => {
  const memory = getStore();
  process.env.SUPABASE_URL = "https://db.example.supabase.co";
  process.env.SUPABASE_SECRET_KEY = "sb_secret_test";
  // The Vercel composition picks Supabase when it's configured (packages/vercel/src/composition.ts); its store is made once, so swap it in.
  assert.ok(supabaseConfig.configured);
  resetStore(new PostgresStore(supabaseConfig.url, supabaseConfig.key));
  try {
    assert.equal((await httpCall("first", "pgchat")).reply, "答案是 20");
    await httpCall("second", "pgchat");
    const { session, events: stored } = (await supabaseRpc("chat_open", { p_chat: "http:pgchat", p_after_seq: -1 })) as any;
    const types = stored.map((e: any) => e.type);
    assert.equal(types.filter((t: string) => t === "turn/end").length, 2);
    assert.deepEqual(stored.map((e: any) => e.seq), [...stored.keys()], "contiguous seqs from 0");
    assert.equal(session.cursor, stored.findLast((e: any) => e.type === "user/message").seq);
    assert.equal(session.turn, 2);
  } finally {
    for (const k of ["SUPABASE_URL", "SUPABASE_SECRET_KEY"]) delete process.env[k];
    resetStore(memory);
  }
});

await test("qq: retried event is de-duplicated", async () => {
  await handleWebhook(c2c("msg-1", "again"), "qq");
  await drain();
  assert.equal(llmCalls, 0);
});

await test("qq reply window: the turn's default target is a message that can still be answered", async () => {
  const groupAtOld = (id: string, m: number) =>
    qqRequest({ op: 0, t: "GROUP_AT_MESSAGE_CREATE", d: { id, content: "hi", timestamp: minutesAgo(m), group_openid: "GROUP2", author: { member_openid: "M2" } } });
  // Group message from 6 minutes ago: past the 5-minute window, so the answer goes out as a push (no msg_id).
  await handleWebhook(groupAtOld("g-old", 6), "qq");
  await drain();
  const pushed = sentTo("/v2/groups/GROUP2/messages");
  assert.equal(pushed.length, 1);
  assert.deepEqual([pushed[0].msg_id, pushed[0].msg_seq, pushed[0].content], [undefined, undefined, "答案是 20"], "a push replies to nothing");
  // 4 minutes ago: still inside the window, a real reply.
  await handleWebhook(groupAtOld("g-new", 4), "qq");
  await drain();
  assert.deepEqual(sentTo("/v2/groups/GROUP2/messages").map((b) => b.msg_id), [undefined, "g-new"]);
  // C2C: 30 minutes is inside the 60-minute window, 61 isn't; arriving together, the run replies to the one in its window.
  await handleWebhook(c2c("c-30", "hi", "USER9", { timestamp: minutesAgo(30) }), "qq");
  await handleWebhook(c2c("c-61", "hi", "USER9", { timestamp: minutesAgo(61) }), "qq");
  await drain();
  assert.deepEqual(sentTo("/v2/users/USER9/messages").map((b) => b.msg_id), ["c-30"]);
});

await test("qq adapter: 5 replies per message, the 6th is refused before calling QQ", async () => {
  const { qqAdapter } = await import("../packages/adapters/src/qq/index.js");
  const msg = {
    channel: "qq", eventId: "e", conversationId: "c2c:U", chatType: "private" as const, userId: "U", text: "x",
    replyContext: { scope: "c2c", target: "U5", msgId: "m-5", expiresAt: String(Date.now() + 60_000) } as Record<string, string>,
  };
  for (let i = 1; i <= 5; i++) await qqAdapter.send!(msg, `第${i}条`);
  await assert.rejects(qqAdapter.send!(msg, "第6条"), /at most 5 replies/);
  assert.deepEqual(sentTo("/v2/users/U5/messages").map((b) => b.msg_seq), [1, 2, 3, 4, 5]);
});

await test("http: web_search via DeepSeek tool API", async () => {
  const { reply } = await httpCall("搜索 DeepSeek V4", "search");
  const search = calls.find((c) => c.url.endsWith("/v1/tools/search"))!;
  assert.equal(search.headers.get("authorization"), "Bearer ds-key");
  assert.deepEqual(search.body, { query: "DeepSeek V4", count: 5 });
  assert.ok(reply!.includes("https://example.com/v4"), "search results reach the model");
});

await test("http: sync reply, /reset hides everything before it", async () => {
  assert.equal((await httpCall("first", "rst")).reply, "答案是 20");
  assert.equal((await httpCall("/reset", "rst")).reply, "已清空本会话的历史记录。");
  await httpCall("after", "rst");
  const input = llmRequests().at(-1)!.body.input;
  assert.ok(!input.some((i: any) => i.role === "user" && /first/.test(textOf(i))), "nothing before /reset");
  assert.match(textOf(input[1]), /\]\nafter$/);
  const stored = await events("http:rst");
  assert.equal(stored[0]!.type, "session/reset", "events before the reset were deleted");
});

await test("http: busy conversation → queued; the running turn picks the message up", async () => {
  const store = getStore();
  // Another run holds the chat: it took the lock with an earlier message.
  await store.ingest({
    chat: "http:busy",
    channel: "http",
    conversationId: "busy",
    chatType: "private",
    eventId: "earlier",
    direct: true,
    event: { type: "user/message", data: { eventId: "earlier", header: "h", text: "先来的", sender: "#A", mentioned: true, reply: {} } },
    reset: false,
    wake: true,
    ambientIntervalSeconds: 10,
    lockOwner: "someone-else",
    lockTtlMs: 60_000,
  });
  const res = await httpCall("排队", "busy");
  assert.deepEqual(res, { reply: null, messages: [], queued: true });
  assert.equal(llmCalls, 0);
  assert.equal((await events("http:busy")).at(-1)!.type, "user/message", "the message is in the log");
  await store.lock("http:busy", "someone-else", 0, "release");
});

// ── One run per chat ──
await test("concurrency: messages during a turn are seen at the next step; one model call at a time", async () => {
  let release!: () => void;
  gate = new Promise((r) => (release = r));
  await handleWebhook(c2c("k1", "慢慢算 (2+3)*4", "CONC"), "qq");
  // The first run is now waiting on the model; two more people write.
  await new Promise((r) => setTimeout(r, 20));
  await handleWebhook(c2c("k2", "顺便问个事", "CONC"), "qq");
  await new Promise((r) => setTimeout(r, 20));
  release();
  gate = undefined;
  await drain();
  assert.equal(maxInFlight, 1, "never two model calls for one chat at once");
  const step2 = llmRequests()[1]!.body.input;
  assert.match(textOf(step2.findLast((i: any) => i.role === "user")), /\]\n顺便问个事$/);
  assert.ok(!step2.some(isNote), "no note: the new message is in the log where the model reads it");
  assert.equal(llmCalls, 2, "handled inside the same turn, no second run");
});

await test("lost lock: a run whose lease was taken over stops without writing or replying", async () => {
  let release!: () => void;
  gate = new Promise((r) => (release = r));
  await handleWebhook(c2c("ll1", "慢慢算 (2+3)*4", "LOST"), "qq");
  await new Promise((r) => setTimeout(r, 20)); // the run is now waiting on the model
  // Its lease runs out (renewals failed) and another run takes the chat.
  clockOffset += 61_000;
  assert.equal(await getStore().lock("qq:c2c:LOST", "thief", 60_000, "acquire"), true);
  const before = (await events("qq:c2c:LOST")).length;
  release();
  gate = undefined;
  await drain();
  clockOffset = 0;
  assert.equal(llmCalls, 1, "no further steps");
  assert.equal(sentTo("/v2/users/LOST/messages").length, 0, "nothing sent, not even the error apology");
  assert.equal((await events("qq:c2c:LOST")).length, before, "nothing appended by the old run");
});

await test("concurrency: two @ at once in a group → one run answers both", async () => {
  const at = (id: string, text: string, who: string) =>
    qqRequest({ op: 0, t: "GROUP_AT_MESSAGE_CREATE", d: { id, content: text, group_openid: "GPAIR", author: { member_openid: who } } });
  await Promise.all([handleWebhook(at("p1", " 问题一", "MA"), "qq"), handleWebhook(at("p2", " 问题二", "MB"), "qq")]);
  await drain();
  assert.equal(maxInFlight, 1);
  const turnStarts = (await events("qq:group:GPAIR")).filter((e) => e.type === "turn/start");
  assert.equal(turnStarts.length, 1, "both arrived before the run read the log: one turn");
  assert.deepEqual(userLines(llmRequests()[0]!).map((l: string) => l.split("\n")[1]), ["问题一", "问题二"], "the model reads both");
});

// ── Full group messages (GROUP_MESSAGE_CREATE) ──
const groupMsg = (group: string, id: string, content: string, author: Record<string, unknown> = { member_openid: "MA", username: "老王" }) =>
  qqRequest({ op: 0, t: "GROUP_MESSAGE_CREATE", d: { id, content, group_openid: group, author } });
const groupAt = (group: string, id: string, content: string, author: Record<string, unknown> = { member_openid: "MB" }) =>
  qqRequest({ op: 0, t: "GROUP_AT_MESSAGE_CREATE", d: { id, content, group_openid: group, author } });

await test("qq group: ordinary messages logged; ≤1 ambient wake per window; ambient text not auto-sent; @ sees it all", async () => {
  await handleWebhook(groupMsg("GROUP3", "a1", "今天吃啥"), "qq");
  await drain();
  assert.equal(llmCalls, 2, "first ordinary message wakes an ambient turn");
  const ambient = llmRequests()[0]!.body.input;
  assert.ok(!ambient.some(isNote), "no note: the header shows there's no @");
  assert.match(systemOf(llmRequests()[0]!.body), /# 这个聊天\n\n这是群聊。.*消息头带「@你」的是在叫你/, "a group gets the group rule");
  assert.match(textOf(ambient[1]), /｜群聊｜发送人 老王 #MA\]\n今天吃啥$/, "no @你 marker, nickname shown");
  assert.equal(sentTo("/v2/groups/GROUP3/messages").length, 0, "ambient turn's plain text is not auto-sent");

  await handleWebhook(groupMsg("GROUP3", "a2", "火锅吧"), "qq");
  await drain();
  assert.equal(llmCalls, 2, "second message inside the window is only logged");

  await handleWebhook(groupAt("GROUP3", "a3", " 你觉得呢"), "qq");
  await drain();
  const direct = llmRequests()[2]!;
  const lines = userLines(direct);
  assert.deepEqual(lines.map((l: string) => l.split("\n")[1]), ["今天吃啥", "火锅吧", "你觉得呢"]);
  assert.match(lines[2]!, /｜@你\]\n你觉得呢$/);
  assert.match(textOf(direct.body.input.at(-1)), /｜@你\]\n你觉得呢$/);
  assert.equal(sentTo("/v2/groups/GROUP3/messages").length, 1, "the @ is answered");
  // Each turn's calls are for the person it answers: the same chat, another person.
  const { endUserId } = await import("../packages/core/src/llm/end-user.js");
  const [byMA, byMB] = [endUserId("qq:group:GROUP3", "MA"), endUserId("qq:group:GROUP3", "MB")];
  assert.equal(llmRequests()[0]!.body.safety_identifier, byMA, "the ambient turn answers 老王");
  assert.equal(direct.body.safety_identifier, byMB, "the @ turn answers who @-ed");
  assert.equal(byMA.split(".")[1], byMB.split(".")[1], "one chat");
  const { chatRef } = await import("../packages/core/src/llm/end-user.js");
  assert.ok(byMA.startsWith(`${chatRef("qq:group:GROUP3")}.`), "the console finds the chat by the id's first two parts");
  assert.notEqual(byMA.split(".")[2], byMB.split(".")[2], "two people");
});

await test("cost: a silent ambient wake (model only hangs up) is a handful of store calls", async () => {
  // Each store call is one function call (one HTTP request) on Supabase.
  const store = getStore() as unknown as Record<string, (...args: any[]) => Promise<unknown>>;
  const counts: Record<string, number> = {};
  const originals: Record<string, any> = {};
  for (const name of ["ingest", "open", "append", "trim", "lock", "claimAmbient", "beginTurn", "setCursor", "getReply", "putReply", "putImage", "getImages"]) {
    originals[name] = store[name];
    store[name] = async (...args: any[]) => {
      counts[name] = (counts[name] ?? 0) + 1;
      return originals[name]!.apply(store, args);
    };
  }
  try {
    await handleWebhook(groupMsg("GQUIET", "q1", "路过"), "qq");
    await drain();
  } finally {
    Object.assign(store, originals);
  }
  assert.equal(llmCalls, 1);
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  console.log(`  silent ambient wake: ${total} store calls ${JSON.stringify(counts)}`);
  assert.equal(counts.ingest, 1, "ingest de-duplicates, logs and takes the lock in one call");
  assert.ok(total <= 12, `${total} calls`);
});

await test("qq group: one message as both full and @ events → logged once, answered once", async () => {
  await handleWebhook(groupMsg("GROUP4", "b1", "<@!102000000> 在吗", { member_openid: "MC" }), "qq");
  await handleWebhook(groupAt("GROUP4", "b1", " 在吗", { member_openid: "MC" }), "qq");
  await drain();
  assert.equal(llmCalls, 2, "one turn");
  assert.equal(sentTo("/v2/groups/GROUP4/messages").length, 1);
  assert.equal((await events("qq:group:GROUP4")).filter((e) => e.type === "user/message").length, 1);
});

await test("qq group: a bare @ (no text) is still answered", async () => {
  await handleWebhook(groupAt("GROUP7", "e1", " "), "qq");
  await drain();
  assert.match(userLines(llmRequests()[0]!).at(-1), /｜@你\]\n（只 @ 了你，没说话）$/);
  assert.equal(sentTo("/v2/groups/GROUP7/messages").length, 1);
  await handleWebhook(groupMsg("GROUP7", "e2", " "), "qq");
  await drain();
  assert.equal(sentTo("/v2/groups/GROUP7/messages").length, 1, "an empty ordinary message is ignored");
});

await test("qq group: other bots ignored; AGENT_AMBIENT_INTERVAL_SECONDS=0 logs without waking the agent", async () => {
  process.env.AGENT_AMBIENT_INTERVAL_SECONDS = "0";
  await handleWebhook(groupMsg("GROUP5", "c1", "hello"), "qq");
  await handleWebhook(groupMsg("GROUP5", "c2", "我是机器人", { member_openid: "BOT", bot: true }), "qq");
  await drain();
  assert.equal(llmCalls, 0);
  delete process.env.AGENT_AMBIENT_INTERVAL_SECONDS;
  await handleWebhook(groupAt("GROUP5", "c3", " 刚才说啥了"), "qq");
  await drain();
  assert.deepEqual(userLines(llmRequests()[0]!).map((l: string) => l.split("\n")[1]), ["hello", "刚才说啥了"]);
});

// ── Attachments ──
const c2cWith = (id: string, content: string, attachments: unknown[]) =>
  qqRequest({ op: 0, t: "C2C_MESSAGE_CREATE", d: { id, content, attachments, author: { user_openid: "IMGUSER" } } });

await test("qq image: stored once, replayed in later turns (detail low)", async () => {
  await handleWebhook(c2cWith("i1", "这是啥", [{ content_type: "image/png", url: "//multimedia.nt.qq.com.cn/a.png" }]), "qq");
  await drain();
  assert.ok(calls.some((c) => c.url === "https://multimedia.nt.qq.com.cn/a.png"), "// URL normalized to https and fetched");
  const msg = llmRequests()[0]!.body.input[1];
  assert.match(msg.content[0].text, /｜私聊｜发送人 #MGUSER\]\n这是啥\n\[图片\]$/);
  assert.deepEqual(msg.content[1], { type: "input_image", image_url: "data:image/png;base64,iVBORw==", detail: "auto" });

  // The next run on this (warm) instance reads only the new image from the store.
  const store = getStore() as unknown as { getImages(keys: string[]): Promise<Record<string, string>> };
  const getImages = store.getImages;
  const asked: string[][] = [];
  store.getImages = (keys) => (asked.push(keys), getImages.call(store, keys));
  try {
    await handleWebhook(c2cWith("i2", "", [{ content_type: "image/jpeg", url: "https://multimedia.nt.qq.com.cn/b.jpg" }]), "qq");
    await drain();
  } finally {
    store.getImages = getImages;
  }
  const input = llmRequests().at(-2)!.body.input;
  assert.deepEqual(input[1], msg, "the earlier image is still there, byte for byte");
  assert.equal(calls.filter((c) => c.url.endsWith("/a.png")).length, 1, "downloaded once");
  assert.deepEqual(asked.flat().filter((k) => k.includes(":i1:")), [], "the earlier image came from the instance's cache");
});

await test("qq image: download failure tells the model instead of failing the turn", async () => {
  await handleWebhook(c2cWith("i3", "看看", [{ content_type: "image/png", url: "https://multimedia.nt.qq.com.cn/missing.png" }]), "qq");
  await drain();
  const msg = llmRequests()[0]!.body.input.findLast((i: any) => i.role === "user");
  assert.match(textOf(msg), /看看\n（有图片没加载出来）$/);
  assert.equal(sentTo("/v2/users/IMGUSER/messages").length, 1, "still replies");
  assert.equal(calls.filter((c) => c.url.endsWith("/missing.png")).length, 1, "a 404 is not retried: the link is gone");
});

await test("qq image: a slow or failing CDN gets one more try", async () => {
  await handleWebhook(c2cWith("i4", "再看", [{ content_type: "image/png", url: "https://multimedia.nt.qq.com.cn/flaky.png" }]), "qq");
  await drain();
  assert.equal(calls.filter((c) => c.url.endsWith("/flaky.png")).length, 2, "503, then OK");
  const msg = llmRequests()[0]!.body.input.findLast((i: any) => i.role === "user");
  assert.doesNotMatch(textOf(msg), /没加载出来/);
  assert.ok(msg.content.some((p: any) => p.type === "input_image"), "the image reaches the model");
});

await test("qq voice/video/file: voice uses QQ's transcript, others become placeholders", async () => {
  await handleWebhook(
    qqRequest({
      op: 0,
      t: "C2C_MESSAGE_CREATE",
      d: {
        id: "v1",
        content: "",
        author: { user_openid: "VOICE" },
        attachments: [
          { content_type: "voice", url: "//x/v.silk", asr_refer_text: "你好呀" },
          { content_type: "video/mp4", url: "//x/v.mp4" },
          { content_type: "file", url: "//x/f", filename: "报告.pdf" },
        ],
      },
    }),
    "qq",
  );
  await drain();
  assert.match(textOf(llmRequests()[0]!.body.input[1]), /\n\[语音\] 你好呀\n\[视频\]\n\[文件：报告\.pdf\]$/);
});

await test("qq mentions: others become \"@昵称 #ID\", the bot's own @ is dropped, and the log keeps who was mentioned", async () => {
  await handleWebhook(
    qqRequest({
      op: 0,
      t: "GROUP_AT_MESSAGE_CREATE",
      d: {
        id: "men-1",
        content: '<@BOTSELF> 你看<@MEMBERAB2C08>凶巴巴的，<qqbot-at-user id="NEWBIE999999" /> 也来 <qqbot-at-everyone />',
        group_openid: "GMENTION",
        author: { member_openid: "MOMMA0000001", username: "党国华" },
        mentions: [
          { scope: "single", id: "BOTSELF", member_openid: "BOTSELF", is_you: true, bot: true, username: "大肥鱼" },
          { scope: "single", id: "MEMBERAB2C08", member_openid: "MEMBERAB2C08", is_you: false, bot: false, username: "坏坏" },
        ],
      },
    }),
    "qq",
  );
  await drain();
  const msg = llmRequests()[0]!.body.input.findLast((i: any) => i.role === "user");
  assert.match(textOf(msg), /\]\n你看@坏坏 #AB2C08凶巴巴的，@#999999 也来 @全体成员$/);
  const stored = (await events("qq:group:GMENTION")).find((e) => e.type === "user/message")!;
  assert.equal(stored.data.userId, "MOMMA0000001");
  assert.deepEqual(stored.data.mentions, [{ userId: "MEMBERAB2C08", name: "坏坏" }, { userId: "NEWBIE999999" }], "not the bot");
});

await test("qq: only an @ of the bot itself is direct; @全体成员, @someone else or a bare \"@\" are ordinary messages", async () => {
  process.env.AGENT_AMBIENT_INTERVAL_SECONDS = "0";
  try {
    const say = (t: string, id: string, content: string, mentions?: unknown[]) =>
      qqRequest({ op: 0, t, d: { id, content, group_openid: "GONLY", author: { member_openid: "MOMMA0000001" }, ...(mentions ? { mentions } : {}) } });
    const everyone = { scope: "all", is_you: true, username: "全体成员" };
    const other = { scope: "single", id: "MEMBERAB2C08", member_openid: "MEMBERAB2C08", is_you: false, bot: false, username: "坏坏" };
    await handleWebhook(say("GROUP_MESSAGE_CREATE", "only-1", "<qqbot-at-everyone /> 开会了", [everyone]), "qq");
    await handleWebhook(say("GROUP_AT_MESSAGE_CREATE", "only-2", "<qqbot-at-everyone /> 开会了", [everyone]), "qq");
    await handleWebhook(say("GROUP_MESSAGE_CREATE", "only-3", '<qqbot-at-user id="MEMBERAB2C08" /> 你来', [other]), "qq");
    await handleWebhook(say("GROUP_MESSAGE_CREATE", "only-4", "邮箱 a@b.com，@"), "qq");
    await drain();
    assert.equal(llmRequests().length, 0, "none of them wakes the agent");
    const stored = (await events("qq:group:GONLY")).filter((e) => e.type === "user/message");
    assert.deepEqual(stored.map((e) => e.data.mentioned), [false, false, false, false]);

    const self = { scope: "single", id: "BOTSELF", member_openid: "BOTSELF", is_you: true, bot: true, username: "大肥鱼" };
    await handleWebhook(say("GROUP_MESSAGE_CREATE", "only-5", "<@BOTSELF> <qqbot-at-everyone /> 开会了", [everyone, self]), "qq");
    await drain();
    assert.ok(llmRequests().length > 0, "@全体成员 together with an @ of the bot still wakes it");
  } finally {
    delete process.env.AGENT_AMBIENT_INTERVAL_SECONDS;
  }
});

await test("qq faces: the tag becomes \"[表情：名字]\", with any other ext fields (a dice roll) kept", async () => {
  const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64");
  const content =
    `吃瓜<faceType=1,faceId="271",ext="${b64({ text: "[吃瓜]" })}">` +
    `骰子<faceType=3,faceId="358",ext="${b64({ text: "骰子", resultId: "3" })}">` +
    `坏的<faceType=1,faceId="1",ext="!!">`;
  await handleWebhook(c2c("face-1", content, "FACES"), "qq");
  await drain();
  const msg = llmRequests()[0]!.body.input.findLast((i: any) => i.role === "user");
  assert.match(textOf(msg), /\]\n吃瓜\[表情：吃瓜\]骰子\[表情：骰子 resultId=3\]坏的\[表情：未知\]$/);
});

await test("@#ID: in a group, a Markdown message with a real QQ mention; plain \"@昵称\" when QQ refuses or the id is unknown", async () => {
  const said = (id: string, text: string, author: Record<string, unknown>) =>
    qqRequest({ op: 0, t: "GROUP_AT_MESSAGE_CREATE", d: { id, content: text, group_openid: "GAT", author } });
  await handleWebhook(said("at-1", " 路过", { member_openid: "MEMBERAB2C08", username: "坏坏" }), "qq");
  await drain();
  calls.length = 0;
  await handleWebhook(said("at-2", " 艾特 @#ab2c08 有人找你*快来*，@#000000 你也来", { member_openid: "MOMMA0000001", username: "党国华" }), "qq");
  await drain();
  const [md] = sentTo("/v2/groups/GAT/messages");
  assert.equal(md.msg_type, 2, "groups only take @ in Markdown");
  assert.equal(md.markdown.content, '<qqbot-at-user id="MEMBERAB2C08" /> 有人找你\\*快来\\*，@#000000 你也来', "the rest escaped, the unknown id as written");
  assert.equal(md.content, undefined);
  assert.equal(md.msg_id, "at-2");

  // QQ refuses the Markdown: the text still goes out, with the name written out.
  calls.length = 0;
  qqReply = (body) => (body?.msg_type === 2 ? Response.json({ code: 40034127, message: "markdown not allowed" }, { status: 400 }) : undefined);
  try {
    await handleWebhook(said("at-3", " 艾特 @#AB2C08 在吗", { member_openid: "MOMMA0000001", username: "党国华" }), "qq");
    await drain();
  } finally {
    qqReply = undefined;
  }
  assert.deepEqual(
    sentTo("/v2/groups/GAT/messages").map((b) => [b.msg_type, b.content ?? b.markdown.content]),
    [[2, '<qqbot-at-user id="MEMBERAB2C08" /> 在吗'], [0, "@坏坏 在吗"]],
  );

  calls.length = 0;
  await handleWebhook(c2c("at-4", "艾特 @#AB2C08 在吗", "PRIVATEAT"), "qq");
  await drain();
  assert.deepEqual(sentTo("/v2/users/PRIVATEAT/messages").map((b) => b.content), ["@#AB2C08 在吗"], "no mentions in a private chat");
});

await test("quote: the model can make a reply quote the message it answers; QQ refusing the quote doesn't lose the reply", async () => {
  const msg = (id: string, text: string, ext?: string[]) =>
    qqRequest({
      op: 0,
      t: "GROUP_AT_MESSAGE_CREATE",
      d: { id, content: text, group_openid: "GQUOTED", author: { member_openid: "MQ" }, ...(ext ? { message_scene: { source: "default", ext } } : {}) },
    });
  await handleWebhook(msg("q-1", " 引用一下", ["msg_idx=REFIDX_q1"]), "qq");
  await drain();
  let [reply] = sentTo("/v2/groups/GQUOTED/messages");
  assert.deepEqual(reply.message_reference, { message_id: "REFIDX_q1" }, "quoted by the message's msg_idx");
  assert.equal(reply.msg_id, "q-1");

  calls.length = 0;
  await handleWebhook(msg("q-2", " 表情", ["msg_idx=REFIDX_q2"]), "qq");
  await drain();
  assert.ok(sentTo("/v2/groups/GQUOTED/messages").every((b) => b.message_reference === undefined), "not asked: no quote");

  calls.length = 0;
  await handleWebhook(msg("q-3", " 引用一下"), "qq");
  await drain();
  [reply] = sentTo("/v2/groups/GQUOTED/messages");
  assert.equal(reply.message_reference, undefined, "no msg_idx to point at: sent without");

  calls.length = 0;
  qqReply = (body) => (body?.message_reference ? Response.json({ code: 11255, message: "invalid reference" }, { status: 400 }) : undefined);
  try {
    await handleWebhook(msg("q-4", " 引用一下", ["msg_idx=REFIDX_q4"]), "qq");
    await drain();
  } finally {
    qqReply = undefined;
  }
  assert.deepEqual(
    sentTo("/v2/groups/GQUOTED/messages").map((b) => [b.content, b.message_reference?.message_id ?? null, b.msg_seq]),
    [["收到", "REFIDX_q4", 1], ["收到", null, 2]],
    "refused with the quote, sent again without it (next msg_seq)",
  );
  const tool = activeTools().find((t) => t.name === "send_message")!;
  assert.ok((tool.parameters as any).properties.quote, "send_message offers quote");
});

await test("chat roster: senders logged before ids were kept still count, by #ID and nickname", async () => {
  const { chatPeople, mentionParts } = await import("../packages/core/src/conversation/people.js");
  const msg = (seq: number, time: number, data: Record<string, unknown>) => ({ seq, time, type: "user/message", data: { eventId: `e${seq}`, header: "", text: "", mentioned: false, reply: {}, ...data } }) as any;
  const people = chatPeople([
    msg(1, 1000, { sender: "姨姨 #29CF3F" }), // logged before userId was stored
    msg(2, 2000, { sender: "坏坏 #AB2C08", userId: "MEMBERAB2C08", mentions: [{ userId: "NEWBIE999999" }] }),
    msg(3, 3000, { sender: "#29CF3F" }), // nickname not sent this time: keep the known one
  ]);
  assert.deepEqual(people, [
    { id: "#29CF3F", userId: undefined, name: "姨姨", lastSeen: 3000 },
    { id: "#AB2C08", userId: "MEMBERAB2C08", name: "坏坏", lastSeen: 2000 },
    { id: "#999999", userId: "NEWBIE999999", name: undefined, lastSeen: 2000 },
  ]);
  assert.deepEqual(mentionParts("@#29CF3F 看 @#ab2c08 和 @#999999！@#123456", people), [
    "@姨姨",
    " 看 ",
    { mention: { userId: "MEMBERAB2C08", name: "坏坏" } },
    " 和 ",
    { mention: { userId: "NEWBIE999999" } },
    "！@#123456",
  ]);
});

await test("chat_members: who the log has seen, most recent first, with nickname, #ID and when", async () => {
  const at = (iso: string) => Date.parse(iso);
  const ctx = {
    ...noCtx,
    people: () => [
      { id: "#AB2C08", userId: "MEMBERAB2C08", name: "坏坏", lastSeen: at("2026-11-05T12:03:00Z") },
      { id: "#999999", lastSeen: at("2026-11-05T11:58:00Z") },
    ],
  };
  assert.equal(await runTool("chat_members", "{}", ctx), "2 人：\n坏坏 #AB2C08（最后出现 11/05 20:03）\n#999999（最后出现 11/05 19:58）");
  assert.equal(await runTool("chat_members", "{}", noCtx), "nobody yet");
});

await test("qq quote: the quoted message (text and picture) is shown and its picture can be saved", async () => {
  const quoting = (id: string, author: Record<string, unknown>) =>
    qqRequest({
      op: 0,
      t: "GROUP_AT_MESSAGE_CREATE",
      d: {
        id,
        content: " 换成绿巨人",
        group_openid: "GQUOTE",
        author: { member_openid: "OWNER" },
        message_type: 103,
        message_scene: { source: "default", ext: ["msg_idx=REFIDX_new", "ref_msg_idx=REFIDX_old"] },
        msg_elements: [
          { msg_idx: "REFIDX_other", content: "别的", author: { member_openid: "X" } },
          {
            msg_idx: "REFIDX_old",
            content: "超人版来啦",
            author,
            attachments: [{ content_type: "image/png", url: "//multimedia.nt.qq.com.cn/hero.png" }],
          },
        ],
      },
    });
  await handleWebhook(quoting("quote1", { bot: true, username: "大肥鱼" }), "qq");
  await drain();
  const msg = llmRequests()[0]!.body.input.findLast((i: any) => i.role === "user");
  assert.match(textOf(msg), /\[引用 你 的消息：超人版来啦\n\[图片\]\]\n换成绿巨人/);
  assert.ok(msg.content.some((p: any) => p.type === "input_image"), "the quoted picture reaches the model");
  const stored = (await events("qq:group:GQUOTE")).find((e) => e.type === "user/message" && e.data.eventId === "quote1")!;
  assert.deepEqual(stored.data.attachments, [{ name: "", url: "https://multimedia.nt.qq.com.cn/hero.png", contentType: "image/png" }]);

  calls.length = 0;
  await handleWebhook(quoting("quote2", { member_openid: "ABCDEF123456", username: "老王" }), "qq");
  await drain();
  assert.match(textOf(llmRequests()[0]!.body.input.findLast((i: any) => i.role === "user")), /\[引用 老王 #123456 的消息：超人版来啦/);
});

// ── Compaction, recovery, hand-off ──
await test("compaction: past 80% of the context, older events become a summary (cache-friendly call), then deleted", async () => {
  await httpCall("first", "cmp");
  await httpCall("second", "cmp");
  process.env.AGENT_CONTEXT_TOKENS = "100";
  fakeInputTokens = 90;
  try {
    calls.length = 0;
    const { reply } = await httpCall("搜索 天气", "cmp");
    assert.ok(reply);
    const [step1, summarize, step2] = llmRequests().map((r) => r.body);
    // The summary call replays the start of the request just made, plus one instruction.
    assert.match(textOf(summarize!.input.at(-1)), /对话压缩器/);
    assert.deepEqual(summarize!.input.slice(0, -1), step1!.input.slice(0, summarize!.input.length - 1));
    assert.equal(systemOf(summarize!), systemOf(step1!));
    // The next request starts from the summary.
    assert.match(textOf(step2!.input[1]), /^（系统提示）以下是更早对话的摘要.*\n摘要：大家聊过天气和算术。$/);
    assert.ok(!step2!.input.some((i: any) => i.role === "user" && /\]\nfirst$/.test(textOf(i))), "summarized messages are gone");
    const stored = await events("http:cmp");
    assert.ok(!stored.some((e) => e.type === "user/message" && e.data.text === "first"), "deleted from the store");
    assert.ok(stored.some((e) => e.type === "compaction/summary"));
    assert.ok(stored[0]!.seq > 0, "seq numbering continues after deletion");
  } finally {
    delete process.env.AGENT_CONTEXT_TOKENS;
    fakeInputTokens = undefined;
  }
});

await test("recovery: a turn cut off mid-tool is closed with interrupted results, not rewritten", async () => {
  const store = getStore();
  await store.ingest({
    chat: "http:crash",
    channel: "http",
    conversationId: "crash",
    chatType: "private",
    eventId: "x0",
    direct: true,
    event: { type: "user/message", data: { eventId: "x0", header: "h", text: "跑个长任务", sender: "#A", mentioned: true, reply: {} } },
    reset: false,
    wake: true,
    ambientIntervalSeconds: 10,
    lockOwner: "crashed-run",
    lockTtlMs: 60_000,
  });
  await store.append(
    "http:crash",
    "crashed-run",
    [
    { type: "turn/start", data: { turn: 1, trigger: "direct" } },
    { type: "step/start", data: { turn: 1, step: 1 } },
    { type: "assistant/message", data: { turn: 1, step: 1, message: assistantMessage([{ type: "toolCall", id: "call_long", name: "calculate", arguments: { expression: "1" } }]) } },
    { type: "tool/call", data: { turn: 1, step: 1, callId: "call_long", name: "calculate" } },
    ],
  );
  await store.lock("http:crash", "crashed-run", 0, "release"); // its lease ran out
  await httpCall("还在吗", "crash");
  const stored = await events("http:crash");
  const fix = stored.find((e) => e.type === "tool/result" && callOf(e) === "call_long")!;
  assert.equal(fix.data.interrupted, true);
  assert.match(fix.data.output, /may or may not have taken effect/);
  const at = stored.indexOf(fix);
  assert.deepEqual(
    stored.slice(at, at + 3).map((e) => [e.type, e.data.reason]),
    [["tool/result", undefined], ["step/end", undefined], ["turn/end", "interrupted"]],
  );
  const input = llmRequests()[0]!.body.input;
  assert.ok(input.some((i: any) => i.type === "function_call_output" && i.call_id === "call_long"), "the request stays valid");
});

// ── Runs in the worker: hand-off, pause, interruption ──
const workerCalls = () => calls.filter((c) => c.url === "https://bot.example.com/api/worker");
const turnEnds = async (chatKey: string) => (await events(chatKey)).filter((e) => e.type === "turn/end").map((e) => e.data.reason);
/** Run `fn` with the fake model's fetch wrapped: `onModelCall(n)` runs before the n-th model call (1-based). */
async function withModelHook(onModelCall: (n: number) => void, fn: () => Promise<void>) {
  const original = globalThis.fetch;
  let n = 0;
  globalThis.fetch = (async (input: any, init?: any) => {
    if (String(input instanceof Request ? input.url : input).endsWith("/responses")) onModelCall(++n);
    return original(input, init);
  }) as typeof fetch;
  try {
    await fn();
  } finally {
    globalThis.fetch = original;
    clockOffset = 0;
  }
}

await test("worker: the webhook runs the agent itself; /api/worker is only for continuing", async () => {
  await handleWebhook(c2c("run-w1", "你好", "WORKER"), "qq");
  await drain();
  assert.equal(workerCalls().length, 0, "a turn that fits in the function never leaves it");
  assert.deepEqual(sentTo("/v2/users/WORKER/messages").map((b) => b.msg_id), ["run-w1"]);
  const post = (body: object) => handleWorker(new Request("https://bot.example.com/api/worker", { method: "POST", body: JSON.stringify(body) }));
  const before = llmCalls;
  assert.equal((await post({ chatKey: "qq:c2c:WORKER" })).status, 400, "no lock owner, no hand-over");
  assert.equal((await post({ chatKey: "qq:c2c:WORKER", lockOwner: crypto.randomUUID() })).status, 401, "only the lock holder can hand over");
  assert.equal((await post({ chatKey: "qq:c2c:NOSUCHCHAT", lockOwner: crypto.randomUUID() })).status, 401, "an unknown chat looks the same: nothing to probe");
  await drain();
  assert.equal(llmCalls, before, "a forged hand-over runs nothing");
});

await test("worker: unreachable when a turn pauses → the work stays in the log and the next message's run continues it", async () => {
  const { workerRetry } = await import("../packages/vercel/src/host.js");
  const original = worker!;
  const waits = workerRetry.waitsMs;
  workerRetry.waitsMs = [1, 1];
  worker = async () => new Response("down", { status: 503 });
  try {
    await withModelHook((n) => void (n === 1 && (clockOffset += 201_000)), async () => {
      await handleWebhook(c2c("run-w3", "算一下", "NOWORKER"), "qq");
      await drain();
    });
  } finally {
    worker = original;
    workerRetry.waitsMs = waits;
  }
  assert.equal(workerCalls().length, 3, "one try and two retries");
  assert.deepEqual(await turnEnds("qq:c2c:NOWORKER"), ["paused"]);
  assert.equal(sentTo("/v2/users/NOWORKER/messages").length, 0);

  calls.length = 0;
  await handleWebhook(c2c("run-w4", "在吗", "NOWORKER"), "qq");
  await drain();
  assert.deepEqual(await turnEnds("qq:c2c:NOWORKER"), ["paused", "completed"]);
  assert.match(llmRequests()[0]!.body.input.findLast(isNote).content[0].text, /^（系统提示）这一轮接着上一段继续/);
});

await test("pause: not enough time for the next step → the turn ends paused and a fresh worker continues it", async () => {
  // The first model call "takes" 201s of the 300: the next step would start with < 100s left.
  const original = worker!;
  let intruder: boolean | undefined;
  // While the hand-over is in flight the run still holds the lock: no message's run can slip in.
  worker = async (req) => ((intruder = await getStore().lock("qq:c2c:PAUSE", "intruder", 60_000, "acquire")), original(req));
  try {
    await withModelHook((n) => void (n === 1 && (clockOffset += 201_000)), async () => {
      await handleWebhook(c2c("run-p1", "算一下", "PAUSE"), "qq");
      await drain();
    });
  } finally {
    worker = original;
  }
  assert.equal(intruder, false, "the lock goes along with the hand-over");
  assert.equal(workerCalls().length, 1, "the webhook's run hands over once");
  const handoff = workerCalls()[0]!.body;
  assert.deepEqual({ ...handoff, lockOwner: typeof handoff.lockOwner }, { chatKey: "qq:c2c:PAUSE", lockOwner: "string", ambientClaimed: false });
  const replay = await handleWorker(new Request("https://bot.example.com/api/worker", { method: "POST", body: JSON.stringify(handoff) }));
  assert.equal(replay.status, 401, "a hand-over is used once");
  assert.deepEqual(await turnEnds("qq:c2c:PAUSE"), ["paused", "completed"]);
  assert.equal(llmCalls, 2, "no forced wrap-up step: the calculation's result is answered in the fresh function");
  const resumed = llmRequests()[1]!.body.input.findLast(isNote).content[0].text;
  assert.match(resumed, /^（系统提示）这一轮接着上一段继续：上一段在这个函数里的时间用完了，/);
  assert.deepEqual(sentTo("/v2/users/PAUSE/messages").map((b) => b.content), ["答案是 20"], "one answer, no progress report");
});

await test("pause: a tool the function has no time left for isn't run; the fresh worker sees why", async () => {
  // The model call leaves 22s: under the 20s margin + 5s a tool needs.
  await withModelHook((n) => void (n === 1 && (clockOffset += 278_000)), async () => {
    await handleWebhook(c2c("run-p2", "算一下", "NOTOOL"), "qq");
    await drain();
  });
  const result = (await events("qq:c2c:NOTOOL")).find((e) => e.type === "tool/result")!;
  assert.match(result.data.output, /^Error: not run, this function is out of time/);
  assert.deepEqual(await turnEnds("qq:c2c:NOTOOL"), ["paused", "completed"]);
});

await test("interrupted: a model call that times out → a fresh worker retries the turn; twice in a row → give up", async () => {
  const timeout = () => {
    throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
  };
  await withModelHook((n) => void (n === 1 && timeout()), async () => {
    await handleWebhook(c2c("run-i1", "你好", "FLAKY"), "qq");
    await drain();
  });
  assert.deepEqual(await turnEnds("qq:c2c:FLAKY"), ["interrupted", "completed"]);
  assert.match(llmRequests()[0]!.body.input.findLast(isNote).content[0].text, /上一段的最后一步被打断了/);
  assert.equal(sentTo("/v2/users/FLAKY/messages").length, 1, "answered once, by the retry");

  calls.length = 0;
  await withModelHook(timeout, async () => {
    await handleWebhook(c2c("run-i2", "你好", "STUCK"), "qq");
    await drain();
  });
  assert.deepEqual(await turnEnds("qq:c2c:STUCK"), ["interrupted", "interrupted"]);
  assert.equal(workerCalls().length, 1, "no third function");
  assert.deepEqual(sentTo("/v2/users/STUCK/messages").map((b) => b.content), ["这件事每次做到一半都超时了，我先停在这里。可以把它拆小一点再让我做。"]);
  const session = await getStore().open("qq:c2c:STUCK", -1);
  assert.equal(session.session!.cursor, 0, "given up: the message counts as handled");
});

await test("budget: a model call may take what's left of the function, minus the hand-off margin", async () => {
  process.env.AGENT_MAX_DURATION_SECONDS = "150";
  const original = AbortSignal.timeout;
  const timeouts: number[] = [];
  AbortSignal.timeout = (ms: number) => (timeouts.push(ms), original.call(AbortSignal, ms));
  try {
    await handleWebhook(c2c("run-b1", "你好", "BUDGET"), "qq");
    await drain();
  } finally {
    AbortSignal.timeout = original;
    delete process.env.AGENT_MAX_DURATION_SECONDS;
  }
  // 150s - 20s margin, a little less for the time already spent (well under the 280s default cap).
  assert.ok(timeouts.some((ms) => ms > 125_000 && ms <= 130_000), JSON.stringify(timeouts));
});

await test("push refused (the group doesn't allow the bot to post on its own): guidance, and later turns are reminded until it gets through", async () => {
  const at = (id: string, text: string, sentAt: string) =>
    qqRequest({ op: 0, t: "GROUP_AT_MESSAGE_CREATE", d: { id, content: text, timestamp: sentAt, group_openid: "GLATE", author: { member_openid: "MLATE" } } });
  // QQ refuses pushes here (40034105): 机器人主动在群聊内发言 is off.
  qqReply = (body) => (body && !body.msg_id && "msg_type" in body ? Response.json({ code: 40034105, message: "主动消息发送失败，无权限" }, { status: 400 }) : undefined);
  try {
    // QQ takes group replies for 5 minutes: this one was sent 6 minutes ago, so only a push could answer it.
    await handleWebhook(at("late-1", " 表情", minutesAgo(6)), "qq");
    await drain();
    const results = (await events("qq:group:GLATE")).filter((e) => e.type === "tool/result").map((e) => e.data.output);
    assert.match(results[0]!, /^Error: reply window closed for 第0条: QQ refused a message of the bot's own here: the group hasn't turned on 机器人主动在群聊内发言.*nothing was sent\. Don't retry on another old message/);
    assert.ok(sentTo("/v2/groups/GLATE/messages").every((b) => b.msg_id === undefined), "only pushes were tried");

    calls.length = 0;
    await handleWebhook(at("late-2", " 路过", minutesAgo(0)), "qq");
    await drain();
    const opening = llmRequests()[0]!.body.input.findLast(isNote).content[0].text;
    assert.match(opening, /之前有 2 条消息没能发出去：「红温了」「气死我了」。还用得上的话，这一轮补上。/);

    // Once a message gets through, the reminder stops. (One at a time: a message that lands
    // mid-turn would become the fake model's latest and change what it does.)
    calls.length = 0;
    await handleWebhook(at("late-3", " 表情", minutesAgo(0)), "qq");
    await drain();
    assert.equal(sentTo("/v2/groups/GLATE/messages").filter((b) => b.msg_id === "late-3").length, 2, "the sticker and the text got through");
    await handleWebhook(at("late-4", " 路过", minutesAgo(0)), "qq");
    await drain();
    assert.doesNotMatch(llmRequests().at(-1)!.body.input.findLast(isNote).content[0].text, /没发出去/);
  } finally {
    qqReply = undefined;
  }
});

// ── Tools ──
await test("memory: remember / recall / forget on Upstash Vector, shared across chats", async () => {
  assert.ok(!activeTools().some((t) => t.name === "remember"), "off without credentials");
  process.env.UPSTASH_VECTOR_REST_URL = "https://vector.example.com/";
  process.env.UPSTASH_VECTOR_REST_TOKEN = "vec-token";
  try {
    const groupCtx = { ...noCtx, chat: { key: "qq:group:G1", scene: "群聊" as const, sender: "老王 #3B6834", endUser: "qq.test" } };
    const saved = await runTool("remember", JSON.stringify({ content: "#3B6834 叫老王，是前端程序员" }), groupCtx);
    const id = /id (m_\w+)/.exec(saved)![1]!;
    const upsert = calls.find((c) => c.url === "https://vector.example.com/upsert-data")!;
    assert.equal(upsert.headers.get("authorization"), "Bearer vec-token");
    assert.deepEqual({ ...upsert.body.metadata, at: "" }, { at: "", chat: "qq:group:G1", scene: "群聊", by: "老王 #3B6834" });
    await runTool("remember", JSON.stringify({ content: "这个群在聊考研" }), groupCtx);
    const hits = JSON.parse(await runTool("recall", JSON.stringify({ query: "老王是做什么的", limit: 1 }), noCtx));
    assert.equal(hits.length, 1);
    assert.equal(hits[0].memory, "#3B6834 叫老王，是前端程序员");
    assert.equal(hits[0].same_chat, false);
    assert.equal(JSON.parse(await runTool("recall", '{"query":"老王"}', groupCtx))[0].same_chat, true);
    assert.equal(await runTool("forget", JSON.stringify({ ids: [id] }), noCtx), "deleted 1");
    assert.match(await runTool("remember", JSON.stringify({ content: "x".repeat(501) }), noCtx), /^Error: too long/);
    assert.match(
      await runTool("remember", JSON.stringify({ content: "他今年考不上研就倒立洗头" }), groupCtx),
      /^Error: memory is missing a clear subject\/#ID/,
    );
    assert.match(
      await runTool("remember", JSON.stringify({ content: "喜欢吃香菜" }), groupCtx),
      /^Error: memory is missing a clear subject\/#ID/,
    );
    assert.match(
      await runTool("remember", JSON.stringify({ content: "老王 #3B6834 对这件事很生气" }), groupCtx),
      /^Error: memory is missing a clear subject\/#ID/,
    );
  } finally {
    delete process.env.UPSTASH_VECTOR_REST_URL;
    delete process.env.UPSTASH_VECTOR_REST_TOKEN;
  }
});

/** In-memory stand-in for a sandbox with the chat's drive mounted. */
function fakeWorkspaces() {
  const opened: string[] = [];
  let closed = 0;
  const files = new Map<string, Buffer>();
  setWorkspaceFactory(async (chatKey) => {
    opened.push(chatKey);
    return {
      async run(command, timeoutSeconds) {
        if (command === "sleep 999") return { exitCode: 124, output: "partial" };
        return { exitCode: 0, output: `ran: ${command} (limit ${timeoutSeconds}s)` };
      },
      async write(file, content) {
        files.set(file, Buffer.from(content));
      },
      async read(file) {
        return files.get(file) ?? null;
      },
      async close() {
        closed++;
      },
    };
  });
  return { opened, files, closed: () => closed };
}

await test("workspace: bash / write_file / read_file share one sandbox per run", async () => {
  assert.ok(!activeTools().some((t) => t.name === "bash"), "off without Vercel credentials");
  process.env.SANDBOX_VERCEL_ENABLED = "1";
  try {
    const ws = fakeWorkspaces();
    const ctx = { ...noCtx, images: [] };
    assert.equal(await runTool("write_file", '{"path":"notes/a.md","content":"你好"}', ctx), "wrote /workspace/notes/a.md (6 bytes)");
    assert.equal(await runTool("read_file", '{"path":"/workspace/notes/a.md"}', ctx), "你好");
    assert.equal(await runTool("bash", '{"command":"ls"}', ctx), "exit 0\nran: ls (limit 60s)");
    assert.equal(await runTool("bash", '{"command":"sleep 999"}', ctx), "timed out after 60s\npartial");
    assert.match(await runTool("read_file", '{"path":"nope.txt"}', ctx), /^Error: \/workspace\/nope.txt not found/);
    ws.files.set("/workspace/a.bin", Buffer.from([1, 0, 2]));
    assert.match(await runTool("read_file", '{"path":"a.bin"}', ctx), /binary file \(3 bytes\)/);
    assert.deepEqual(ws.opened, ["http:c0"], "one sandbox for the whole run");
    assert.match(driveName("qq:group:ABC"), /^chat-[0-9a-f]{20}$/);
    assert.notEqual(driveName("qq:group:ABC"), driveName("qq:group:ABD"));
  } finally {
    delete process.env.SANDBOX_VERCEL_ENABLED;
  }
});

await test("workspace: read_file shows an image to the model, kept in the log; the sandbox stops after the run", async () => {
  process.env.SANDBOX_VERCEL_ENABLED = "1";
  try {
    const ws = fakeWorkspaces();
    ws.files.set("/workspace/out/plot.png", Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const res = await httpCall("读图", "c-img");
    assert.equal(res.reply, "看到了");
    const second = llmRequests()[1]!.body.input;
    assert.match(second.find((i: any) => i.type === "function_call_output").output, /image \/workspace\/out\/plot.png \(4 bytes\)/);
    const shown = second.at(-1);
    assert.equal(shown.role, "user");
    assert.deepEqual(shown.content[1], { type: "input_image", image_url: "data:image/png;base64,iVBORw==", detail: "auto" });
    assert.deepEqual(ws.opened, ["http:c-img"]);
    assert.equal(ws.closed(), 1, "sandbox stopped when the run ended");
    await httpCall("1+1", "c-img");
    assert.ok(llmRequests().at(-1)!.body.input.some((i: any) => i.role === "user" && i.content[1]?.detail === "auto"), "replayed in the next turn");
  } finally {
    delete process.env.SANDBOX_VERCEL_ENABLED;
  }
});

await test("workspace: bash time limit shrinks to the run's time budget (20s before the deadline)", async () => {
  process.env.SANDBOX_VERCEL_ENABLED = "1";
  try {
    fakeWorkspaces();
    const at = (seconds: number) => ({ ...noCtx, images: [], deadline: Date.now() + seconds * 1000 });
    assert.equal(await runTool("bash", '{"command":"ls"}', at(300)), "exit 0\nran: ls (limit 60s)");
    assert.match(await runTool("bash", '{"command":"ls"}', at(45)), /\(limit 19s\)$|\(limit 20s\)$/, "45s left - 20s margin - 5s kill grace");
    assert.match(await runTool("bash", '{"command":"ls"}', at(25)), /^Error: no time left in this function/);
  } finally {
    delete process.env.SANDBOX_VERCEL_ENABLED;
  }
});

await test("send_file: QQ uploads the bytes (file_data) with the right file_type, then sends msg_type 7", async () => {
  process.env.SANDBOX_VERCEL_ENABLED = "1";
  try {
    const ws = fakeWorkspaces();
    ws.files.set("/workspace/report.pdf", Buffer.from("%PDF-1"));
    ws.files.set("/workspace/out/plot.png", Buffer.from([0x89, 0x50]));
    await handleWebhook(c2c("f1", "发文件 report.pdf", "FILEUSER"), "qq");
    await drain();
    await handleWebhook(c2c("f2", "发文件 out/plot.png", "FILEUSER"), "qq");
    await drain();
    const uploads = calls.filter((c) => c.url.endsWith("/v2/users/FILEUSER/files"));
    assert.deepEqual(uploads[0]!.body, { file_type: 4, file_name: "report.pdf", file_data: Buffer.from("%PDF-1").toString("base64"), srv_send_msg: false });
    assert.equal(uploads[1]!.body.file_type, 1);
    assert.deepEqual(sentTo("/v2/users/FILEUSER/messages")[0], { msg_type: 7, media: { file_info: "FILEINFO" }, msg_id: "f1", msg_seq: 1 });
    assert.equal(llmRequests().length, 2, "send_file + end_turn: one model call per message");
  } finally {
    delete process.env.SANDBOX_VERCEL_ENABLED;
  }
});

await test("save_attachment: a QQ attachment's original is logged, then curled into the workspace", async () => {
  process.env.SANDBOX_VERCEL_ENABLED = "1";
  try {
    const runs: string[] = [];
    setWorkspaceFactory(async () => ({
      async run(command) {
        runs.push(command);
        return { exitCode: 0, output: "2840113" };
      },
      async write() {
        throw new Error("curl worked; nothing to write");
      },
      read: async () => null,
      close: async () => {},
    }));
    await handleWebhook(
      qqRequest({
        op: 0,
        t: "C2C_MESSAGE_CREATE",
        d: {
          id: "att1",
          content: "存附件 0",
          author: { user_openid: "ATTUSER" },
          attachments: [{ content_type: "file", url: "//multimedia.nt.qq.com.cn/download?fileid=abc", filename: "retouch 1.jpg" }],
        },
      }),
      "qq",
    );
    await drain();
    const logged = (await events("qq:c2c:ATTUSER")).find((e) => e.type === "user/message")!;
    assert.equal(logged.seq, 0);
    assert.deepEqual(logged.data.attachments, [{ name: "retouch 1.jpg", url: "https://multimedia.nt.qq.com.cn/download?fileid=abc", contentType: "file" }]);
    assert.match(textOf(llmRequests()[0]!.body.input[1]), /\n\[文件：retouch 1\.jpg\]$/, "the model still sees the placeholder");
    assert.equal(runs.length, 1);
    assert.ok(
      runs[0]!.includes(`curl -fsSL --retry 2 -o '/workspace/inbox/0-retouch 1.jpg' 'https://multimedia.nt.qq.com.cn/download?fileid=abc'`),
      runs[0],
    );
    const out = llmRequests()[1]!.body.input.find((i: any) => i.type === "function_call_output").output;
    assert.equal(out, "saved /workspace/inbox/0-retouch 1.jpg (2840113 bytes, file)");
  } finally {
    delete process.env.SANDBOX_VERCEL_ENABLED;
  }
});

await test("save_attachment: downloads it itself when the sandbox can't; bad numbers and expired links", async () => {
  process.env.SANDBOX_VERCEL_ENABLED = "1";
  try {
    const written = new Map<string, Buffer>();
    setWorkspaceFactory(async () => ({
      run: async () => ({ exitCode: 6, output: "curl: (6) Could not resolve host: multimedia.nt.qq.com.cn" }),
      async write(file, content) {
        written.set(file, Buffer.from(content));
      },
      read: async () => null,
      close: async () => {},
    }));
    const atts = [
      { name: "", url: "https://multimedia.nt.qq.com.cn/ok.png", contentType: "image/png" },
      { name: "../../etc/passwd", url: "https://multimedia.nt.qq.com.cn/missing", contentType: "file" },
    ];
    const ctx = { ...noCtx, images: [], attachments: (seq: number) => (seq === 7 ? atts : seq === 8 ? [] : undefined) };
    const out = await runTool("save_attachment", '{"message":7}', ctx);
    assert.equal(out.split("\n")[0], "saved /workspace/inbox/7-attachment-1.png (4 bytes, image/png)");
    assert.match(out.split("\n")[1]!, /^could not save attachment 2: sandbox: curl: \(6\) Could not resolve host.*; direct: HTTP 404 \(the link may have expired/);
    assert.deepEqual([...written.entries()], [["/workspace/inbox/7-attachment-1.png", Buffer.from([0x89, 0x50, 0x4e, 0x47])]]);
    assert.match(await runTool("save_attachment", '{"message":7,"index":2}', ctx), /^Error: could not save attachment 2/);
    assert.match(await runTool("save_attachment", '{"message":7,"index":3}', ctx), /^Error: 第7条 has 2 attachment\(s\); index is 1 to 2/);
    assert.match(await runTool("save_attachment", '{"message":8}', ctx), /^Error: 第8条 has no attachments/);
    assert.match(await runTool("save_attachment", '{"message":9}', ctx), /^Error: 第9条 isn't a message in this chat/);
    assert.equal(attachmentFileName(3, 1, atts[1]!), "3-passwd", "no path tricks");
    assert.equal(attachmentFileName(3, 0, { name: "a'b; rm -rf ~.jpg", url: "", contentType: "" }), "3-a_b_ rm -rf _.jpg");
  } finally {
    delete process.env.SANDBOX_VERCEL_ENABLED;
  }
});

await test("generate_image: workspace references become data URLs; results capped at 1080p, saved and shown", async () => {
  process.env.SANDBOX_VERCEL_ENABLED = "1";
  process.env.IMAGE_OPENROUTER_API_KEY = "img-key";
  process.env.IMAGE_OPENROUTER_BASE_URL = "https://img.example.com/api/v1";
  const sharp = (await import("sharp")).default;
  try {
    const ws = fakeWorkspaces();
    ws.files.set("/workspace/inbox/5-photo.jpg", await sharp({ create: { width: 40, height: 30, channels: 3, background: "#cc9966" } }).jpeg().toBuffer());
    const big = await sharp({ create: { width: 2400, height: 1600, channels: 3, background: "#336699" } }).png().toBuffer();
    imageResponse = () => Response.json({ created: 1, data: [{ b64_json: big.toString("base64"), media_type: "image/png" }], usage: { cost: 0.011 } });
    assert.ok(activeTools().some((t) => t.name === "generate_image"));
    const ctx = { ...noCtx, images: [] as import("../packages/core/src/llm/types.js").ImageContent[] };
    const out = await runTool(
      "generate_image",
      JSON.stringify({ prompt: "暖金胶片氛围", input_references: ["inbox/5-photo.jpg", "https://example.com/style.png"], aspect_ratio: "3:2" }),
      ctx,
    );
    const req = calls.find((c) => c.url === "https://img.example.com/api/v1/images")!;
    assert.equal(req.headers.get("authorization"), "Bearer img-key");
    assert.equal(req.body.model, "openai/gpt-image-2.6-sunburst");
    assert.equal(req.body.quality, "low");
    assert.equal(req.body.resolution, undefined, "gpt-image doesn't take it: not sent unless configured");
    assert.equal(req.body.output_format, "png");
    assert.equal(req.body.aspect_ratio, "3:2");
    assert.equal(req.body.user, ctx.chat.endUser, "drawn for the person the turn answers");
    assert.equal(req.body.n, undefined, "the API's default unless asked");
    assert.equal(req.body.input_references[0].type, "image_url");
    assert.match(req.body.input_references[0].image_url.url, /^data:image\/jpeg;base64,\/9j\//, "a workspace file sent as a data URL");
    assert.deepEqual(req.body.input_references[1], { type: "image_url", image_url: { url: "https://example.com/style.png" } });
    const saved = [...ws.files.keys()].find((k) => k.startsWith("/workspace/images/"))!;
    assert.match(saved, /^\/workspace\/images\/\d{8}-\d{6}-1\.png$/);
    const meta = await sharp(ws.files.get(saved)!).metadata();
    assert.deepEqual([meta.width, meta.height], [1620, 1080], "2400x1600 scaled down to fit 1080p");
    assert.match(out, /^generated 1 image\(s\), cost \$0\.011/);
    assert.ok(out.includes(`${saved} (1620x1080, `), out);
    assert.equal(ctx.images.length, 1, "shown to the model");
    assert.deepEqual([ctx.images[0]!.type, ctx.images[0]!.mimeType], ["image", "image/jpeg"]);

    // include_self: the persona's own picture goes first, and the image model is told who it is.
    calls.length = 0;
    const tool = activeTools().find((t) => t.name === "generate_image")!;
    assert.ok((tool.parameters as any).properties.include_self, "offered while a self picture is configured");
    assert.match(tool.description, /set include_self/);
    await runTool("generate_image", JSON.stringify({ prompt: "在海边自拍，比个耶", include_self: true, input_references: ["https://example.com/beach.png"] }), ctx);
    let body = calls.find((c) => c.url.endsWith("/images"))!.body;
    const picture = await (await import("node:fs/promises")).readFile("packages/vercel/assets/persona/dafeiyu.webp");
    assert.equal(body.input_references[0].image_url.url, `data:image/webp;base64,${picture.toString("base64")}`, "the bundled picture, as is");
    assert.deepEqual(body.input_references[1], { type: "image_url", image_url: { url: "https://example.com/beach.png" } });
    assert.match(body.prompt, /^在海边自拍，比个耶\n\nThe first reference image is the character herself/);
    calls.length = 0;
    await runTool("generate_image", '{"prompt":"一只猫"}', ctx);
    body = calls.find((c) => c.url.endsWith("/images"))!.body;
    assert.equal(body.input_references, undefined, "not in the picture: no reference");
    assert.equal(body.prompt, "一只猫");
    const sixteen = JSON.stringify({ prompt: "x", include_self: true, input_references: Array.from({ length: 16 }, (_, i) => `https://e.com/${i}.png`) });
    assert.match(await runTool("generate_image", sixteen, ctx), /^Error: at most 16 reference images, your own picture included/);
    process.env.IMAGE_SELF_REFERENCE = "none";
    assert.equal((activeTools().find((t) => t.name === "generate_image")!.parameters as any).properties.include_self, undefined, "none turns it off");
    delete process.env.IMAGE_SELF_REFERENCE;

    assert.match(await runTool("generate_image", '{"prompt":"x","input_references":["nope.png"]}', ctx), /^Error: reference \/workspace\/nope.png not found/);
    assert.match(await runTool("generate_image", '{"prompt":"x","n":11}', ctx), /^Error: n is 1 to 10/);
    imageResponse = () => Response.json({ error: { message: "rejected by the safety system" } }, { status: 400 });
    assert.match(await runTool("generate_image", '{"prompt":"x"}', ctx), /^Error: image API HTTP 400: .*safety system/);

    // The image service's budget, across every chat: each call's reported cost adds up; once used up, nothing is sent.
    const day = new Date().toISOString().slice(0, 10);
    const spent = (await getStore().spend(day, day)).find((r) => r.module === "image")!.counts;
    assert.ok(spent.cost_usd! >= 0.011 * 3 && spent.calls! >= 3, "each image call's reported cost (a failed call costs nothing and isn't counted)");
    process.env.IMAGE_DAILY_BUDGET_USD = "0.01";
    calls.length = 0;
    assert.match(
      await runTool("generate_image", '{"prompt":"x"}', ctx),
      /^Error: the image module's daily budget \(\$0\.01\) is used up; it resets at 北京时间 \d+月\d+日 08:00\. Tell them in your own words, don't retry\.$/,
    );
    assert.equal(calls.filter((c) => c.url.endsWith("/images")).length, 0, "refused before the call");
    delete process.env.IMAGE_DAILY_BUDGET_USD;
  } finally {
    delete process.env.SANDBOX_VERCEL_ENABLED;
    delete process.env.IMAGE_OPENROUTER_API_KEY;
    delete process.env.IMAGE_OPENROUTER_BASE_URL;
    imageResponse = undefined;
  }
  assert.ok(!activeTools().some((t) => t.name === "generate_image"), "off without IMAGE_OPENROUTER_API_KEY");
});

await test("generate_image through OpenAI's own Image API: generations or edits, the size from the aspect ratio, safety_identifier, its tokens priced by the core", async () => {
  const { tokensOf, sizeFor } = await import("../packages/adapters/src/openai-images/image/client.js");
  assert.equal(sizeFor(undefined), "auto");
  assert.equal(sizeFor("auto"), "auto");
  assert.equal(sizeFor("1:1"), "1024x1024");
  for (const ratio of ["3:2", "2:3", "4:3", "3:4", "16:9", "9:16", "21:9"]) {
    const [w, h] = sizeFor(ratio).split("x").map(Number);
    const [a, b] = ratio.split(":").map(Number);
    assert.ok(w! % 16 === 0 && h! % 16 === 0, `${ratio}: multiples of 16`);
    assert.ok(Math.abs(w! / h! - a! / b!) < 0.03, `${ratio}: ${w}x${h}`);
    assert.ok(Math.abs((w! * h!) / (1024 * 1024) - 1) < 0.05, `${ratio}: about a megapixel`);
  }
  assert.equal(tokensOf(undefined), undefined);
  assert.deepEqual(tokensOf({ input_tokens: 1100, input_tokens_details: { text_tokens: 100, image_tokens: 1000 }, output_tokens: 1756 }), { input: 100, inputImage: 1000, output: 1756 });
  assert.deepEqual(tokensOf({ input_tokens: 100, output_tokens: 1000 }), { input: 100, inputImage: 0, output: 1000 }, "no split: all text");

  process.env.SANDBOX_VERCEL_ENABLED = "1";
  process.env.IMAGE_OPENAI_API_KEY = "oai-img-key";
  process.env.IMAGE_OPENAI_BASE_URL = "https://oai.example.com/v1";
  process.env.IMAGE_OPENAI_EXTRA_BODY = '{"moderation":"low","quality":"high"}';
  const sharp = (await import("sharp")).default;
  try {
    const ws = fakeWorkspaces();
    ws.files.set("/workspace/inbox/7-photo.jpg", await sharp({ create: { width: 40, height: 30, channels: 3, background: "#cc9966" } }).jpeg().toBuffer());
    const png = await sharp({ create: { width: 64, height: 64, channels: 3, background: "#336699" } }).png().toBuffer();
    imageResponse = () =>
      Response.json({
        created: 1,
        data: [{ b64_json: png.toString("base64") }],
        output_format: "png",
        usage: { input_tokens: 1100, input_tokens_details: { text_tokens: 100, image_tokens: 1000 }, output_tokens: 1756 },
      });
    const ctx = { ...noCtx, images: [] as import("../packages/core/src/llm/types.js").ImageContent[] };
    const drawn = await runTool("generate_image", JSON.stringify({ prompt: "一只猫", aspect_ratio: "16:9" }), ctx);
    let req = calls.find((c) => c.url.startsWith("https://oai.example.com/"))!;
    assert.equal(req.url, "https://oai.example.com/v1/images/generations", "no reference: generations");
    assert.equal(req.headers.get("authorization"), "Bearer oai-img-key");
    assert.deepEqual(
      [req.body.model, req.body.quality, req.body.output_format, req.body.size, req.body.images],
      ["gpt-image-2.6-sunburst", "high", "png", "1360x768", undefined],
      "the override's quality wins over the setting's",
    );
    assert.equal(req.body.moderation, "low");
    assert.equal(req.body.safety_identifier, ctx.chat.endUser, "OpenAI gets the person's id as is");
    assert.equal(req.body.user, undefined);
    assert.match(drawn, /^generated 1 image\(s\), cost \$0\.061/);

    calls.length = 0;
    await runTool("generate_image", JSON.stringify({ prompt: "加个墨镜", input_references: ["inbox/7-photo.jpg", "https://example.com/style.png"] }), ctx);
    req = calls.find((c) => c.url.startsWith("https://oai.example.com/"))!;
    assert.equal(req.url, "https://oai.example.com/v1/images/edits", "references: edits");
    assert.equal(req.body.size, "auto", "follows the reference");
    assert.match(req.body.images[0].image_url, /^data:image\/jpeg;base64,/);
    assert.deepEqual(req.body.images[1], { image_url: "https://example.com/style.png" });

    imageResponse = () => Response.json({ error: { message: "Your request was rejected by the safety system." } }, { status: 400 });
    assert.match(await runTool("generate_image", '{"prompt":"x"}', ctx), /^Error: image API HTTP 400: .*safety system/);
  } finally {
    delete process.env.SANDBOX_VERCEL_ENABLED;
    delete process.env.IMAGE_OPENAI_API_KEY;
    delete process.env.IMAGE_OPENAI_BASE_URL;
    delete process.env.IMAGE_OPENAI_EXTRA_BODY;
    imageResponse = undefined;
  }
});

const VOICE_ENV = ["VOICE_OPENROUTER_API_KEY", "VOICE_OPENROUTER_BASE_URL", "VOICE_OPENROUTER_INSTRUCTIONS", "VOICE_OPENROUTER_REFERENCE_AUDIO", "VOICE_OPENROUTER_REFERENCE_TEXT", "VOICE_OPENROUTER_VOICE", "VOICE_OPENROUTER_MODEL", "VOICE_OPENROUTER_SING_REFERENCE_AUDIO", "VOICE_OPENROUTER_SING_REFERENCE_TEXT"];
function withTts() {
  process.env.VOICE_OPENROUTER_API_KEY = "tts-key";
  process.env.VOICE_OPENROUTER_BASE_URL = "https://tts.example.com/api/v1";
}
const defaultTts = ttsResponse;
function resetTts() {
  for (const name of VOICE_ENV) delete process.env[name];
  ttsResponse = defaultTts;
}

await test("send_voice: clones the bundled voice clip, asks for PCM, hands the audio to the channel", async () => {
  assert.ok(!activeTools().some((t) => t.name === "send_voice"), "off without VOICE_OPENROUTER_API_KEY");
  withTts();
  process.env.VOICE_OPENROUTER_INSTRUCTIONS = "软萌可爱";
  try {
    assert.ok(activeTools().some((t) => t.name === "send_voice"));
    const sent: any[] = [];
    const ctx = { ...noCtx, send: async (m: unknown) => (sent.push(m), "sent (reply 1/5)") };
    const out = await runTool("send_voice", JSON.stringify({ text: "[得意地] 本鱼来啦！", instructions: "困困的" }), ctx);
    assert.match(out, /^sent \(reply 1\/5\) \(voice message: spoken, model=fish-audio\/drama-3, voice=self, 0\.5s\)/);
    const req = calls.find((c) => c.url === "https://tts.example.com/api/v1/audio/speech")!;
    assert.equal(req.headers.get("authorization"), "Bearer tts-key");
    assert.equal(req.body.model, "fish-audio/drama-3");
    assert.equal(req.body.input, "[得意地] 本鱼来啦！", "directions go to the API as written");
    assert.equal(req.body.response_format, "pcm");
    assert.equal(req.body.instructions, "软萌可爱；困困的", "standing direction + the model's own");
    assert.equal(req.body.voice, undefined);
    const [audio, transcript] = req.body.input_references;
    assert.equal(audio.type, "input_audio");
    assert.match(audio.input_audio.data, /^data:audio\/mpeg;base64,/);
    const clip = await (await import("node:fs/promises")).readFile("packages/vercel/assets/voice/dafeiyu.mp3");
    assert.ok(Buffer.from(audio.input_audio.data.split(",")[1], "base64").equals(clip), "the bundled clip, as is");
    assert.equal(transcript.type, "text");
    assert.match(transcript.text, /^嘿嘿，本鱼来啦/);
    assert.equal(sent[0].kind, "voice");
    assert.equal(sent[0].voice.sampleRate, 44100, "from the content-type");
    assert.equal(sent[0].voice.pcm.byteLength, 44100);
    assert.equal(sent[0].voice.text, "[得意地] 本鱼来啦！");

    // The model is configuration, not a parameter; the schema offers the voices.
    const schema = activeTools().find((t) => t.name === "send_voice")!;
    assert.equal((schema.parameters as any).properties.model, undefined, "the agent can't pick the model");
    assert.deepEqual((schema.parameters as any).properties.voice.enum, ["self", "none"], "no singing clip configured");
    assert.match(schema.description, /The speech model is Fish Audio Drama 3/);

    // Singing with Fish: [唱歌] before, ♪ after, a singing instruction and a default style.
    calls.length = 0;
    assert.match(await runTool("send_voice", JSON.stringify({ text: "小鲸鱼～游呀游～", mode: "sing", speed: 1.2 }), ctx), /\(voice message: sung, model=fish-audio\/drama-3, voice=self, speed=1\.2, 0\.5s\)/);
    let speech = calls.find((c) => c.url.endsWith("/audio/speech"))!.body;
    assert.equal(speech.input, "[唱歌] 小鲸鱼～游呀游～ ♪");
    assert.match(speech.instructions, /^软萌可爱；这是一段歌唱：.*；欢快的儿歌旋律$/);
    assert.equal(speech.speed, 1.2, "Fish takes speed");
    assert.equal(sent[1].voice.text, "小鲸鱼～游呀游～", "the lyrics as written");

    // VOICE_OPENROUTER_MODEL=Seed: its syntax in the description; singing with plain lyrics, its own recipe and the model's style; no speed; stereo PCM folded to mono.
    process.env.VOICE_OPENROUTER_MODEL = "bytedance-seed/seed-audio-1-0";
    assert.match(activeTools().find((t) => t.name === "send_voice")!.description, /The speech model is ByteDance Seed Audio/);
    ttsResponse = () => new Response(new Uint8Array(Buffer.concat([Buffer.alloc(4 * 24000, 0)])), { headers: { "content-type": "audio/pcm;rate=24000;channels=2" } });
    calls.length = 0;
    assert.match(
      await runTool("send_voice", JSON.stringify({ text: "睡吧～", mode: "sing", instructions: "温柔的摇篮曲", speed: 1.2 }), ctx),
      /sung, model=bytedance-seed\/seed-audio-1-0, voice=self, speed=1\.2, 1\.0s/,
    );
    speech = calls.find((c) => c.url.endsWith("/audio/speech"))!.body;
    assert.equal(speech.model, "bytedance-seed/seed-audio-1-0");
    assert.equal(speech.input, "睡吧～", "no Fish tags for Seed");
    assert.match(speech.instructions, /^软萌可爱；用参考音频里的声音唱歌：.*；温柔的摇篮曲$/);
    assert.equal(speech.speed, undefined, "Seed ignores speed, so it isn't sent");
    assert.ok(speech.input_references, "still the cloned voice");
    assert.equal(sent[2].voice.sampleRate, 24000);
    assert.equal(sent[2].voice.pcm.byteLength, 2 * 24000, "stereo folded to one channel");
    ttsResponse = defaultTts;
    delete process.env.VOICE_OPENROUTER_MODEL;

    // Another character: no clone, no standing direction, the character in instructions.
    calls.length = 0;
    await runTool("send_voice", JSON.stringify({ text: "哼，小鱼干归我了。", voice: "none", instructions: "低沉沙哑的大叔" }), ctx);
    speech = calls.find((c) => c.url.endsWith("/audio/speech"))!.body;
    assert.equal(speech.input_references, undefined);
    assert.equal(speech.instructions, "低沉沙哑的大叔");

    // Only what's offered.
    calls.length = 0;
    await runTool("send_voice", JSON.stringify({ text: "hi", model: "openai/gpt-audio" }), ctx);
    assert.equal(calls.find((c) => c.url.endsWith("/audio/speech"))!.body.model, "fish-audio/drama-3", "a model argument is ignored");
    assert.match(await runTool("send_voice", JSON.stringify({ text: "hi", voice: "self_sing" }), ctx), /^Error: voice is one of self, none/);
    assert.match(await runTool("send_voice", JSON.stringify({ text: "hi", mode: "rap" }), ctx), /^Error: mode is/);
    assert.match(await runTool("send_voice", JSON.stringify({ text: "hi", speed: 5 }), ctx), /^Error: speed is 0\.5 to 2/);

    // A singing clip, when configured, is offered and sent with its words.
    process.env.VOICE_OPENROUTER_SING_REFERENCE_AUDIO = "https://cdn.example.com/sing.mp3";
    process.env.VOICE_OPENROUTER_SING_REFERENCE_TEXT = "啦啦啦";
    calls.length = 0;
    await runTool("send_voice", JSON.stringify({ text: "啦～", mode: "sing", voice: "self_sing" }), ctx);
    speech = calls.find((c) => c.url.endsWith("/audio/speech"))!.body;
    assert.deepEqual(speech.input_references, [{ type: "input_audio", input_audio: { url: "https://cdn.example.com/sing.mp3" } }, { type: "text", text: "啦啦啦" }]);
    delete process.env.VOICE_OPENROUTER_SING_REFERENCE_AUDIO;
    delete process.env.VOICE_OPENROUTER_SING_REFERENCE_TEXT;

    process.env.VOICE_OPENROUTER_REFERENCE_AUDIO = "https://cdn.example.com/me.wav";
    calls.length = 0;
    await runTool("send_voice", '{"text":"hi"}', ctx);
    let body = calls.find((c) => c.url.endsWith("/audio/speech"))!.body;
    assert.deepEqual(body.input_references, [{ type: "input_audio", input_audio: { url: "https://cdn.example.com/me.wav" } }], "a URL is passed on; no transcript for a custom clip");

    process.env.VOICE_OPENROUTER_REFERENCE_AUDIO = "none";
    process.env.VOICE_OPENROUTER_VOICE = "voice-123";
    calls.length = 0;
    await runTool("send_voice", '{"text":"hi"}', ctx);
    body = calls.find((c) => c.url.endsWith("/audio/speech"))!.body;
    assert.equal(body.input_references, undefined, "none turns cloning off");
    assert.equal(body.voice, "voice-123");

    process.env.VOICE_OPENROUTER_REFERENCE_AUDIO = "assets/voice/missing.mp3";
    assert.match(await runTool("send_voice", '{"text":"hi"}', ctx), /^Error: can't read VOICE_OPENROUTER_REFERENCE_AUDIO assets\/voice\/missing\.mp3/);
    delete process.env.VOICE_OPENROUTER_REFERENCE_AUDIO;
    assert.match(await runTool("send_voice", '{"text":"  "}', ctx), /^Error: text is empty/);
    assert.match(await runTool("send_voice", JSON.stringify({ text: "啊".repeat(501) }), ctx), /^Error: text is 501 characters/);
    ttsResponse = () => Response.json({ error: { message: "Insufficient credits" } }, { status: 402 });
    assert.match(await runTool("send_voice", '{"text":"hi"}', ctx), /^Error: speech API HTTP 402: .*Insufficient credits/);
    ttsResponse = () => new Response(new Uint8Array([0xff, 0xfb, 0x90]), { headers: { "content-type": "audio/mpeg" } });
    assert.match(await runTool("send_voice", '{"text":"hi"}', ctx), /^Error: speech API returned audio\/mpeg, expected raw PCM/);
    assert.equal(sent.length, 8, "nothing sent when making the audio failed");
  } finally {
    resetTts();
  }
});

await test("qq: a connection that fails once is tried again; nothing is lost", async () => {
  qqConnectFailures = 1;
  await handleWebhook(c2c("msg-n1", "断网 一下下"), "qq");
  await drain();
  const attempts = sentTo("/v2/users/USER1/messages");
  assert.equal(attempts.length, 3, "the first message twice (failed connect + retry), then the second");
  assert.deepEqual(attempts.slice(1).map((b: any) => [b.content, b.msg_seq]), [["第一句", 1], ["第二句", 2]], "the retry keeps its msg_seq");
  assert.equal(llmRequests().length, 1, "sent, so the turn ended as usual");
});

await test("qq unreachable: the turn ends after that step, later sends fail fast, the next message tries again", async () => {
  qqConnectFailures = 99;
  try {
    await handleWebhook(c2c("msg-n2", "断网 很久"), "qq");
    await drain();
    assert.equal(llmRequests().length, 1, "no second step to retry in");
    assert.equal(sentTo("/v2/users/USER1/messages").length, 2, "one connect + one retry; the second message isn't even tried");
    const log = await events("qq:c2c:USER1");
    const results = log.filter((e) => e.type === "tool/result" && /^call_n\d+[ab]$/.test(callOf(e)!)).slice(-2);
    for (const r of results) assert.match(r.data.output, /^Error: qq can't be reached right now \(network error: UND_ERR_CONNECT_TIMEOUT\); nothing was sent\. Stop for this turn/);
    assert.equal(log.filter((e) => e.type === "turn/end").at(-1)!.data.reason, "unreachable");
  } finally {
    qqConnectFailures = 0;
  }
  calls.length = 0;
  llmCalls = 0;
  await handleWebhook(c2c("msg-n3", "断网 好了"), "qq");
  await drain();
  assert.deepEqual(sentTo("/v2/users/USER1/messages").map((b: any) => b.content), ["第一句", "第二句"], "a new run tries again");
});

await test("qq: send_voice → SILK uploaded as file_type 3, then sent as msg_type 7", async () => {
  withTts();
  try {
    await handleWebhook(c2c("msg-v1", "说句话 你好呀"), "qq");
    await drain();
    const upload = calls.find((c) => c.url === "https://api.sgroup.qq.com/v2/users/USER1/files")!;
    assert.equal(upload.body.file_type, 3);
    assert.equal(upload.body.file_name, "voice.silk");
    const silk = Buffer.from(upload.body.file_data, "base64");
    const { getDuration, isSilk } = await import("silk-wasm");
    assert.ok(isSilk(silk), "a SILK file");
    assert.ok(Math.abs(getDuration(silk) - 500) <= 40, `about 0.5 s, got ${getDuration(silk)} ms`);
    assert.deepEqual(sentTo("/v2/users/USER1/messages"), [{ msg_type: 7, media: { file_info: "FILEINFO" }, msg_id: "msg-v1", msg_seq: 1 }]);
    const result = (await events("qq:c2c:USER1")).filter((e) => e.type === "tool/result" && callOf(e) === "call_v").at(-1)!;
    assert.match(result.data.output, /voice message: spoken, .*0\.5s/);
  } finally {
    resetTts();
  }
});

await test("admin: say with voice speaks the words in her default voice, and the model reads it as her own voice message", async () => {
  const { say } = await import("../packages/core/src/admin/chat-actions.js");
  await handleWebhook(groupMsg("GVOICE", "sv1", "唱一个"), "qq");
  await drain();
  await assert.rejects(say("qq:group:GVOICE", "你好", { voice: true }), /发不了语音/, "no speech provider set up");
  withTts();
  try {
    await assert.rejects(say("qq:group:GVOICE", "啊".repeat(501), { voice: true }), /语音最多 500 个字/);
    calls.length = 0;
    await say("qq:group:GVOICE", "本鱼来啦", { voice: true });
    assert.equal(calls.find((c) => c.url === "https://tts.example.com/api/v1/audio/speech")!.body.input.includes("本鱼来啦"), true);
    assert.equal(calls.find((c) => c.url === "https://api.sgroup.qq.com/v2/groups/GVOICE/files")!.body.file_type, 3, "uploaded as a voice");
    assert.deepEqual(sentTo("/v2/groups/GVOICE/messages").at(-1), { msg_type: 7, media: { file_info: "FILEINFO" }, msg_id: "sv1", msg_seq: 1 });
    const last = (await events("qq:group:GVOICE")).at(-1)!;
    assert.deepEqual([last.type, last.data], ["admin/message", { text: "[语音] 本鱼来啦" }]);
  } finally {
    resetTts();
  }
});

await test("send_voice elsewhere: Telegram gets a WAV file, the HTTP channel gets the words", async () => {
  withTts();
  try {
    await handleWebhook(tgUpdate(30, 31, "说句话 早上好"), "telegram");
    await drain();
    const doc = calls.find((c) => c.url.endsWith("/sendDocument"))!;
    assert.ok(doc, "sent as a document");
    assert.match(String(doc.body), /filename="voice\.wav"/);
    assert.match(String(doc.body), /RIFF[\s\S]{4}WAVEfmt /);
    const res = await httpCall("说句话 晚安", "voice-http");
    assert.deepEqual(res.messages, ["[语音] 晚安"]);
  } finally {
    resetTts();
  }
});

await test("send_file: missing file, size limit, and channels that can't send files", async () => {
  process.env.SANDBOX_VERCEL_ENABLED = "1";
  try {
    const ws = fakeWorkspaces();
    ws.files.set("/workspace/big.bin", Buffer.alloc(5 * 1024 * 1024 + 1));
    assert.match(await runTool("send_file", '{"path":"nope.txt"}', noCtx), /^Error: \/workspace\/nope.txt not found/);
    assert.match(await runTool("send_file", '{"path":"big.bin"}', noCtx), /over the 5 MB limit/);
    ws.files.set("/workspace/a.txt", Buffer.from("hi"));
    const res = await httpCall("发文件 a.txt", "c-file");
    assert.match(res.reply!, /^结果：not ended: a message failed to send/);
    const outputs = llmRequests()[1]!.body.input.filter((i: any) => i.type === "function_call_output");
    assert.match(outputs.find((o: any) => o.call_id === "call_f").output, /^Error: the http channel can't send files/);
  } finally {
    delete process.env.SANDBOX_VERCEL_ENABLED;
  }
});

await test("end_turn: talking alone doesn't end the turn, end_turn does", async () => {
  const res = await httpCall("搜索 天气", "c-end");
  assert.match(res.reply!, /^答案是 /);
  assert.ok(llmRequests().every((r) => r.body.tool_choice === "required"));
  await httpCall("连发", "c-end2");
  assert.equal(llmRequests().length, 3);
});

await test("end_turn: wherever it sits, every call in the step still runs, in order; then the turn ends", async () => {
  const ran: string[] = [];
  const log = console.log;
  console.log = (...args: unknown[]) => {
    const m = /^\[agent\] tool (\w+)/.exec(String(args[0]));
    if (m) ran.push(m[1]!);
    log(...args);
  };
  try {
    assert.equal((await httpCall("先挂", "c-order")).reply, "第一条\n第二条");
  } finally {
    console.log = log;
  }
  assert.deepEqual(ran, ["send_message", "calculate", "send_message"]);
  assert.equal(llmRequests().length, 1);
  const results = (await events("http:c-order")).filter((e) => e.type === "tool/result").map(callOf);
  assert.deepEqual(results, ["call_1", "call_c", "call_2", "call_e"], "every call has its result in the log");
  // The loop, not each talking tool, says how to end the turn: after a message sent, never after other tools.
  const output = async (id: string) => (await events("http:c-order")).find((e) => e.type === "tool/result" && callOf(e) === id)!.data.output;
  assert.match(await output("call_1"), /If you're done, call end_turn \(in the same step as your last message\)\.$/);
  assert.doesNotMatch(await output("call_c"), /end_turn/);
});

await test("step limit: the last step gets a wrap-up note and must send", async () => {
  process.env.AGENT_MAX_STEPS = "3";
  try {
    assert.equal((await httpCall("死循环", "c-steps")).reply, "做到一半");
    const reqs = llmRequests();
    assert.equal(reqs.length, 3);
    const last = reqs[2]!.body;
    assert.deepEqual(last.tool_choice, { type: "function", name: "send_message" });
    assert.equal(reqs[1]!.body.tool_choice, "required");
    assert.match(textOf(last.input.at(-1)), /^（系统提示）步数用完了，这是这一轮的最后一步：必须现在用 send_message 发一条消息/);
    assert.ok(!reqs[1]!.body.input.some((i: any) => isNote(i) && /最后一步/.test(textOf(i))));
    assert.equal((await events("http:c-steps")).at(-1)!.data.reason, "max-steps");
  } finally {
    delete process.env.AGENT_MAX_STEPS;
  }
});

await test("time limit: close to the function's deadline, the next step is the last", async () => {
  process.env.AGENT_MAX_DURATION_SECONDS = "200";
  try {
    // The first model call "takes" 120s, leaving 80s (< 90s reserve).
    const original = globalThis.fetch;
    globalThis.fetch = (async (input: any, init?: any) => {
      const res = await original(input, init);
      if (String(input instanceof Request ? input.url : input).endsWith("/responses") && llmCalls === 1) clockOffset += 120_000;
      return res;
    }) as typeof fetch;
    try {
      assert.equal((await httpCall("死循环", "c-time")).reply, "做到一半");
    } finally {
      globalThis.fetch = original;
    }
    assert.equal(llmRequests().length, 2);
    assert.match(textOf(llmRequests()[1]!.body.input.at(-1)), /^（系统提示）时间快用完了/);
  } finally {
    delete process.env.AGENT_MAX_DURATION_SECONDS;
    clockOffset = 0;
  }
});

await test("out of credit: an @ or a DM is told, an ordinary group message is skipped quietly", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: any) => {
    if (String(input instanceof Request ? input.url : input).endsWith("/responses")) {
      calls.push({ url: "https://gw.example.com/api/v1/responses", body: {}, headers: new Headers() });
      const message = "Key limit exceeded (daily limit). $3.01 of $3.00 used; resets 2026-11-06T00:00:00.000Z.";
      return Response.json({ error: { message, code: 403, metadata: { limit_source: "openrouter_key_limit" } } }, { status: 403 });
    }
    return original(input, init);
  }) as typeof fetch;
  try {
    await handleWebhook(groupMsg("GBROKE", "nc1", "今天吃啥"), "qq");
    await drain();
    assert.equal(llmRequests().length, 1, "the ambient turn tried the model");
    assert.equal(sentTo("/v2/groups/GBROKE/messages").length, 0, "and said nothing");

    await handleWebhook(groupAt("GBROKE", "nc2", " 在吗"), "qq");
    await handleWebhook(c2c("nc3", "在吗", "BROKE"), "qq");
    await drain();
    const notice = "没余额了，暂时回不了消息（北京时间 11月6日 08:00 恢复）。";
    assert.deepEqual(sentTo("/v2/groups/GBROKE/messages").map((b) => b.content), [notice]);
    assert.deepEqual(sentTo("/v2/users/BROKE/messages").map((b) => b.content), [notice]);
    assert.deepEqual(await turnEnds("qq:group:GBROKE"), ["error", "error"], "the cursor moved on: nothing is retried");
  } finally {
    globalThis.fetch = original;
  }
  const { outOfCreditText } = await import("../packages/core/src/runtime/runner.js");
  assert.equal(outOfCreditText(), "没余额了，暂时回不了消息。", "a 402 says no reset time");
});

// ── Admin console ──
const { saveSettings, refreshSettings, describeSettings } = await import("../packages/core/src/settings/service.js");
const { saveChatProfile } = await import("../packages/core/src/chats/profile.js");
const { quotaPolicy, turnUsage } = await import("../packages/core/src/chats/usage.js");
const { utcDay } = await import("../packages/core/src/chats/day.js");
const { Toolset } = await import("../packages/core/src/modules/registry.js");
const { deepseekConfig } = await import("../packages/adapters/src/deepseek/search/config.js");

await test("settings: the console's values win over the environment; secrets only leave the server masked", async () => {
  try {
    await saveSettings({ MODEL_OPENROUTER_MODEL: "x/console-model", SEARCH_DEEPSEEK_API_KEY: "ds-from-console-123" });
    assert.equal(modelIdentity().model, "x/console-model");
    assert.equal(deepseekConfig.apiKey, "ds-from-console-123");
    const view = (await describeSettings()).values.find((v) => v.key === "SEARCH_DEEPSEEK_API_KEY")!;
    assert.deepEqual([view.source, view.value], ["db", "ds-fro…-123"], "a masked preview");
    assert.deepEqual((await getStore().adminLog(1))[0]!.detail, { keys: ["MODEL_OPENROUTER_MODEL", "SEARCH_DEEPSEEK_API_KEY"] }, "the log has names, not values");

    await assert.rejects(saveSettings({ MODEL_OPENROUTER_EXTRA_BODY: "[1]", AGENT_MAX_STEPS: "0" }), (err: any) => {
      assert.deepEqual(Object.keys(err.errors).sort(), ["AGENT_MAX_STEPS", "MODEL_OPENROUTER_EXTRA_BODY"]);
      return true;
    });
    await assert.rejects(saveSettings({ NOT_A_SETTING: "x" }), /NOT_A_SETTING/);

    await saveSettings({ MODEL_OPENROUTER_MODEL: null, SEARCH_DEEPSEEK_API_KEY: "" });
    assert.equal(modelIdentity().model, "openai/gpt-6-luna", "cleared: back to the environment");
    assert.equal(deepseekConfig.apiKey, "ds-key");
    assert.equal((await describeSettings()).values.find((v) => v.key === "QQ_APP_SECRET")!.source, "env", "not in the console: the environment's");
  } finally {
    await getStore().putSettings((await getStore().listSettings()).map((r) => ({ key: r.key, value: null })));
    await refreshSettings({ force: true });
  }
});

await test("admin api: login, cookie session, same-origin JSON only; a new ADMIN_PASSWORD ends sessions; the page has a CSP", async () => {
  const { handleAdmin } = await import("../packages/core/src/admin/handler.js");
  const req = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
    handleAdmin(
      new Request(`https://bot.example.com/api/admin/${path}`, {
        method,
        headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    );
  process.env.ADMIN_PASSWORD = "admin-pw";
  try {
    assert.deepEqual(await (await req("GET", "session")).json(), { botName: "大肥鱼", passwordSet: true, loggedIn: false }, "the bot's name comes from the composed persona");
    assert.equal((await req("GET", "settings")).status, 401);
    assert.equal((await req("POST", "session", { password: "nope" })).status, 401);
    assert.equal((await req("POST", "session", { password: "admin-pw" }, { origin: "https://evil.example" })).status, 403);
    const login = await req("POST", "session", { password: "admin-pw" });
    const cookie = login.headers.get("set-cookie")!;
    assert.match(cookie, /HttpOnly; SameSite=Strict; Max-Age=\d+; Secure/);
    const auth = { cookie: cookie.split(";")[0]! };
    assert.equal((await req("GET", "settings", undefined, auth)).status, 200);
    const status = (await (await req("GET", "status", undefined, auth)).json()) as any;
    assert.equal(status.modules.find((m: any) => m.id === "model").ok, true, "the model module is ready: its key is set");
    assert.equal(status.channels.find((c: any) => c.name === "qq").webhook, "https://bot.example.com/api/webhook/qq");
    assert.equal((await req("PUT", "settings", { changes: { AGENT_MAX_STEPS: "abc" } }, auth)).status, 400);
    assert.equal((await req("GET", "nope", undefined, auth)).status, 404);

    // A sticker's picture, by its name only: fetched here, since the page's CSP keeps images on its own origin.
    const sticker = (name: string, headers = auth as Record<string, string>) => req("GET", `sticker?name=${encodeURIComponent(name)}`, undefined, headers);
    assert.equal((await sticker("偷笑", {})).status, 401);
    const original = globalThis.fetch;
    const fetched: string[] = [];
    let type = "image/webp";
    globalThis.fetch = (async (input: any, init?: any) => {
      const url = String(input?.url ?? input);
      if (!url.startsWith("https://img.aigengtu.com/")) return original(input, init);
      fetched.push(url);
      return new Response("bytes", { headers: { "content-type": type } });
    }) as typeof fetch;
    try {
      const image = await sticker("偷笑");
      assert.deepEqual([image.status, image.headers.get("content-type"), await image.text()], [200, "image/webp", "bytes"]);
      assert.equal(fetched.length, 1);
      for (const name of ["没有这个", "constructor", "https://evil.example/x.webp"]) assert.equal((await sticker(name)).status, 404, name);
      assert.equal(fetched.length, 1, "nothing outside her set is fetched");
      type = "text/html";
      assert.equal((await sticker("偷笑")).status, 502, "only images are passed on");
    } finally {
      globalThis.fetch = original;
    }

    process.env.ADMIN_PASSWORD = "changed";
    assert.equal((await req("GET", "settings", undefined, auth)).status, 401, "changing the password ends sessions");

    const page = await handleAdmin(new Request("https://bot.example.com/api/admin?__ui="));
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-security-policy")!, /script-src 'self'/);
    assert.match(await page.text(), /<link rel="modulepreload" href="\/admin\/view-chat\.js">/, "every script is preloaded");
    const etag = page.headers.get("etag")!;
    assert.equal(page.headers.get("vercel-cdn-cache-control"), "max-age=86400", "the CDN keeps it");
    const again = await handleAdmin(new Request("https://bot.example.com/api/admin?__ui=", { headers: { "if-none-match": etag } }));
    assert.equal(again.status, 304, "unchanged: the browser keeps its copy");
    assert.equal((await handleAdmin(new Request("https://bot.example.com/api/admin?__ui=..%2Fpackage.json"))).status, 404);
  } finally {
    await getStore().putSettings((await getStore().listSettings()).map((r) => ({ key: r.key, value: null })));
    delete process.env.ADMIN_PASSWORD;
    await refreshSettings({ force: true });
  }
});

await test("deploying before the database upgrade: the bot keeps the log untouched, platforms retry, the console asks for the upgrade", async () => {
  const memory = getStore();
  process.env.SUPABASE_URL = "https://olddb.example.supabase.co";
  process.env.SUPABASE_SECRET_KEY = "sb_secret_test";
  process.env.ADMIN_PASSWORD = "admin-pw";
  resetStore(new PostgresStore(supabaseConfig.url, supabaseConfig.key));
  const before = llmCalls;
  try {
    await refreshSettings({ force: true });
    assert.equal(modelIdentity().model, "openai/gpt-6-luna", "settings come from the environment");
    const res = await handleWebhook(groupAt("GOLD", "o1", " 在吗"), "qq");
    assert.equal(res.status, 503, "not ACKed: QQ delivers it again after the upgrade");
    const http = await httpCall("first", "oldschema");
    assert.equal((http as unknown as { error: string }).error, "the database is being upgraded; try again later");
    await drain();
    assert.equal(llmCalls, before, "no turn ran");
    assert.equal(sentTo("/v2/groups/GOLD/messages").length, 0);
    const { session } = (await supabaseRpc("chat_open", { p_chat: "qq:group:GOLD", p_after_seq: -1 })) as any;
    assert.equal(session, null, "nothing was written in the old format");
    const { handleAdmin } = await import("../packages/core/src/admin/handler.js");
    const login = await handleAdmin(new Request("https://bot.example.com/api/admin/session", { method: "POST", headers: { "content-type": "application/json" }, body: '{"password":"admin-pw"}' }));
    const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
    const status = (await (await handleAdmin(new Request("https://bot.example.com/api/admin/status", { headers: { cookie } }))).json()) as any;
    assert.deepEqual([status.database.connected, status.database.version, status.database.ready], [true, null, false], "the console asks for the upgrade");
    const chats = await handleAdmin(new Request("https://bot.example.com/api/admin/chats", { headers: { cookie } }));
    assert.equal(chats.status, 409, "pages that need the new tables say so");
  } finally {
    for (const k of ["SUPABASE_URL", "SUPABASE_SECRET_KEY", "ADMIN_PASSWORD"]) delete process.env[k];
    resetStore(memory);
    await refreshSettings({ force: true });
  }
});

await test("chat profiles: a switched-off chat drops its messages, whatever its mode, until switched back on", async () => {
  await saveChatProfile("qq:group:GOFF", { enabled: false, mode: "normal" });
  await handleWebhook(groupAt("GOFF", "o1", " 在吗"), "qq");
  await handleWebhook(c2c("o2", "在吗", "OFFUSER"), "qq");
  await saveChatProfile("qq:c2c:OFFUSER", { enabled: false });
  await handleWebhook(c2c("o3", "还在吗", "OFFUSER"), "qq");
  await drain();
  assert.equal((await events("qq:group:GOFF")).length, 0, "switched off: not even logged, whatever the mode");
  assert.equal((await events("qq:c2c:OFFUSER")).filter((e) => e.type === "user/message").length, 1, "only what came before it was switched off");
  const offCalls = llmCalls;
  const { whisper } = await import("../packages/core/src/admin/chat-actions.js");
  await assert.rejects(whisper("qq:group:GOFF", "说点什么", "https://bot.example.com", () => {}), /关掉了/, "no one would answer a whisper");
  await saveChatProfile("qq:group:GOFF", { mode: "normal" });
  await handleWebhook(groupAt("GOFF", "o4", " 现在呢"), "qq");
  await drain();
  assert.ok(llmCalls > offCalls, "switched back on: answered as before");
});

await test("chat profiles: block drops, record keeps quiet context, mention never chimes in, the chat's prompt is added", async () => {
  await saveChatProfile("qq:group:GBLOCK", { mode: "block" });
  await handleWebhook(groupAt("GBLOCK", "k1", " 在吗"), "qq");
  await drain();
  assert.equal(llmCalls, 0);
  assert.equal((await events("qq:group:GBLOCK")).length, 0, "not even logged");

  await saveChatProfile("qq:group:GREC", { mode: "record" });
  await handleWebhook(groupAt("GREC", "r1", " 记住这个"), "qq");
  await handleWebhook(groupAt("GREC", "r0", " /reset"), "qq");
  await drain();
  assert.equal(llmCalls, 0, "record only: never answered");
  assert.deepEqual((await events("qq:group:GREC")).map((e) => e.type), ["user/message", "user/message"], "not even /reset: it's logged like the rest");
  const { whisper } = await import("../packages/core/src/admin/chat-actions.js");
  await assert.rejects(whisper("qq:group:GREC", "说点什么", "https://bot.example.com", () => {}), /只记录或屏蔽/, "no one would answer a whisper");
  await saveChatProfile("qq:group:GREC", { prompt: "这个群说话要学术一点" });
  await handleWebhook(groupAt("GREC", "r2", " 现在呢"), "qq");
  await drain();
  const req = llmRequests()[0]!;
  assert.match(systemOf(req.body), /# 这个聊天的额外设定\n\n这个群说话要学术一点$/);
  assert.deepEqual(userLines(req).map((l: string) => l.split("\n")[1]), ["记住这个", "/reset", "现在呢"], "the quiet messages are context");
  const { session: grec } = await getStore().open("qq:group:GREC", Number.MAX_SAFE_INTEGER);
  assert.equal(grec!.cursor, 2, "but not work: the turn handled only the new @");

  const { replyMode } = await import("../packages/core/src/chats/profile.js");
  process.env.CHAT_DEFAULT_MODE = "mute";
  assert.equal(replyMode({}), "normal", "a default that isn't a mode counts as normal");
  delete process.env.CHAT_DEFAULT_MODE;

  const before = llmCalls;
  await saveChatProfile("qq:group:GMENTION", { mode: "mention" });
  await handleWebhook(groupMsg("GMENTION", "m1", "今天吃啥"), "qq");
  await drain();
  assert.equal(llmCalls, before, "only @ wakes it");
  await handleWebhook(groupAt("GMENTION", "m2", " 你说呢"), "qq");
  await drain();
  assert.ok(llmCalls > before);
});

await test("usage and quotas: each turn's usage is added up per chat per day; a used-up cost quota stops turns", async () => {
  await handleWebhook(c2c("u1", "你好", "QUOTAUSER"), "qq");
  await drain();
  const day = utcDay();
  const [today] = await getStore().usage("qq:c2c:QUOTAUSER", day, day);
  assert.equal(today!.counts.turns, 1);
  assert.equal(today!.counts.model_calls, llmCalls);
  assert.ok(today!.counts.input_tokens! > 0);

  await saveChatProfile("qq:c2c:QUOTAUSER", { quota: { cost_usd: 0 } });
  const before = llmCalls;
  await handleWebhook(c2c("u2", "还在吗", "QUOTAUSER"), "qq");
  await drain();
  assert.equal(llmCalls, before, "no model call");
  assert.match(sentTo("/v2/users/QUOTAUSER/messages").at(-1).content, /^这里今天的额度用完了，北京时间 \d+月\d+日 08:00 恢复。$/);
  await saveChatProfile("qq:c2c:QUOTAUSER", {});
});

await test("budgets: model calls add up per module across chats; a used-up daily or monthly budget stops turns", async () => {
  const { BudgetUsedError, resetSpendCache, spendGate, spendReport } = await import("../packages/core/src/modules/spend.js");
  resetSpendCache();
  const day = utcDay();
  const spentCalls = async () => (await getStore().spend(day, day)).find((r) => r.module === "model")?.counts.calls ?? 0;
  const before = await spentCalls();
  await handleWebhook(c2c("budget-1", "你好", "BUDGETUSER"), "qq");
  await drain();
  assert.ok(llmCalls > 0);
  assert.equal((await spentCalls()) - before, llmCalls, "every call of the turn, recorded for the model module");

  const sent = () => sentTo("/v2/users/BUDGETUSER/messages").at(-1).content;
  try {
    process.env.MODEL_DAILY_BUDGET_USD = "0";
    const calls0 = llmCalls;
    await handleWebhook(c2c("budget-2", "还在吗", "BUDGETUSER"), "qq");
    await drain();
    assert.equal(llmCalls, calls0, "no model call");
    assert.match(sent(), /^今天的额度用完了，北京时间 \d+月\d+日 08:00 恢复。$/);
    await assert.rejects(spendGate("model").check(), BudgetUsedError, "a call refused mid-turn ends it the same way");

    delete process.env.MODEL_DAILY_BUDGET_USD;
    process.env.MODEL_MONTHLY_BUDGET_USD = "5";
    await getStore().addSpend("model", day, { cost_usd: 5 });
    resetSpendCache();
    await handleWebhook(c2c("budget-3", "这个月呢", "BUDGETUSER"), "qq");
    await drain();
    assert.equal(llmCalls, calls0);
    assert.match(sent(), /^这个月的额度用完了，北京时间 \d+月1日 08:00 恢复。$/);
    const report = (await spendReport()).find((s) => s.module === "model")!;
    assert.equal(report.monthlyBudget, 5);
    assert.ok(report.day >= 5 && report.month >= 5 && report.calls >= llmCalls);

    delete process.env.MODEL_MONTHLY_BUDGET_USD;
    await handleWebhook(c2c("budget-4", "现在呢", "BUDGETUSER"), "qq");
    await drain();
    assert.ok(llmCalls > calls0, "no budget, no limit");
  } finally {
    delete process.env.MODEL_DAILY_BUDGET_USD;
    delete process.env.MODEL_MONTHLY_BUDGET_USD;
    resetSpendCache();
  }
});

await test("usage and quotas: tool calls are counted from the log; a used-up tool quota refuses the tool; disabled tools aren't offered", async () => {
  const ev = (seq: number, type: string, data: unknown) => ({ seq, type, time: 0, data }) as any;
  const counts = turnUsage([
    ev(0, "turn/start", { turn: 1, trigger: "direct" }),
    ev(1, "assistant/message", {
      turn: 1,
      step: 1,
      message: {
        role: "assistant",
        content: [],
        usage: { input: 200, output: 10, cacheRead: 800, cacheWrite: 0, totalTokens: 1010, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.002, totalFromProvider: true } },
      },
    }),
    ev(2, "tool/call", { turn: 1, step: 1, callId: "a", name: "web_search" }),
    ev(3, "tool/call", { turn: 1, step: 1, callId: "b", name: "generate_image" }),
    ev(4, "tool/result", { turn: 1, step: 1, callId: "a", output: "results…" }),
    ev(5, "tool/result", { turn: 1, step: 1, callId: "b", output: "Error: refused" }),
  ]);
  assert.deepEqual(counts, { turns: 1, model_calls: 1, input_tokens: 1000, cached_tokens: 800, output_tokens: 10, cost_usd: 0.002, searches: 1 });

  const toolset = new Toolset(quotaPolicy({ quota: { searches: 1 }, disabledModules: ["memory"] }, { searches: 1 }));
  assert.match(await toolset.run("web_search", { query: "x" }, noCtx), /^Error: this chat's daily quota for web_search \(1\) is used up/);
  assert.ok(!toolset.modules.some((m) => m.id === "memory") && !toolset.has("remember"));
  assert.ok(toolset.tools.some((t) => t.name === "web_fetch"));
});

await test("model order: what arrived while a step ran is read after that step; the console shows it the same way", async () => {
  const { arrivedMidStep, modelOrder, modelSees } = await import("../packages/core/src/conversation/derive.js");
  const ev = (seq: number, type: string) => ({ seq, type, time: seq, data: {} }) as any;
  const log = [
    ev(0, "turn/start"),
    ev(1, "step/start"),
    ev(2, "assistant/message"),
    ev(3, "user/message"), // came in while the tool ran
    ev(4, "tool/result"),
    ev(5, "step/end"),
    ev(6, "step/start"),
    ev(7, "user/message"), // the step is still running
    ev(8, "assistant/message"),
  ];
  assert.deepEqual([...arrivedMidStep(log)], [[3, 5], [7, undefined]]);
  assert.deepEqual(modelOrder(log).map((e) => e.seq), [0, 1, 2, 4, 5, 3, 6, 8, 7]);
  assert.deepEqual(log.filter((e) => modelSees(e.type)).map((e) => e.seq), [2, 3, 4, 7, 8]);
});

await test("history from the log: what people, the bot and admins said; not the model's tool calls", async () => {
  const { historyFromEvents } = await import("../packages/core/src/chats/history.js");
  const ev = (seq: number, type: string, data: unknown) => ({ seq, type, time: seq * 1000, data }) as any;
  const call = (id: string, name: string, args: Record<string, unknown>) => ({ type: "toolCall", id, name, arguments: args });
  const lines = historyFromEvents([
    ev(0, "user/message", { eventId: "m0", sender: "老王 #3B6834", text: "看图", images: ["k1", "k2"], mentioned: true, reply: {} }),
    ev(1, "turn/start", { turn: 1, trigger: "direct" }),
    ev(2, "developer/message", { turn: 1, text: "（系统提示）…" }),
    ev(3, "assistant/message", { turn: 1, step: 1, message: { role: "assistant", content: [{ type: "thinking", thinking: "" }, call("a", "send_message", { text: "答案是 20" })] } }),
    ev(4, "bot/sent", { turn: 1, text: "答案是 20", replyTo: 0 }),
    ev(5, "tool/result", { turn: 1, step: 1, callId: "a", output: "sent" }),
    ev(6, "user/message", { eventId: "admin-1", sender: "管理员 #ADMIN", text: "（悄悄话，群里看不到，照做）开会", mentioned: true, reply: {}, replyVia: "m0" }),
    ev(7, "bot/sent", { turn: 2, text: "[语音] 开会啦", replyTo: 0 }),
    ev(8, "admin/message", { text: "管理员说的" }),
  ]);
  assert.deepEqual(
    lines.map((l) => [l.role, l.text, l.time]),
    [
      ["user", "看图 [图片×2]", 0],
      ["bot", "答案是 20", 4000],
      ["hint", "（悄悄话，群里看不到，照做）开会", 6000],
      ["bot", "[语音] 开会啦", 7000],
      ["admin", "管理员说的", 8000],
    ],
  );
});

await test("admin: say speaks in the bot's name on the newest open message, and the model reads it as its own; whisper makes it answer", async () => {
  const { say, whisper, replyWindow } = await import("../packages/core/src/admin/chat-actions.js");
  await handleWebhook(groupMsg("GADMIN", "s1", "有人吗"), "qq");
  await drain();
  const window = await replyWindow("qq:group:GADMIN");
  assert.equal(window.open, true);
  assert.equal(window.seq, 0);

  await say("qq:group:GADMIN", "管理员替我说的");
  const said = sentTo("/v2/groups/GADMIN/messages");
  assert.equal(said.at(-1).content, "管理员替我说的");
  assert.equal(said.at(-1).msg_id, "s1", "a passive reply to the platform message");
  assert.equal((await events("qq:group:GADMIN")).at(-1)!.type, "admin/message");

  const background: Promise<unknown>[] = [];
  await whisper("qq:group:GADMIN", "提醒大家开会", "https://bot.example.com", (p) => background.push(p));
  await Promise.all(background);
  await drain();
  const req = llmRequests().at(-1)!;
  assert.ok(req.body.input.some((i: any) => i.role === "assistant" && i.content[0]?.text === "管理员替我说的"));
  assert.match(userLines(req).at(-1), /｜发送人 管理员 #ADMIN｜@你\]\n（悄悄话，群里看不到，照做）提醒大家开会$/, "signed with the id no platform message has");
  const all = sentTo("/v2/groups/GADMIN/messages");
  assert.ok(all.length > said.length, "she answered");
  assert.ok(all.every((b) => b.msg_id === "s1"), "through the same platform message");
  assert.equal(new Set(all.map((b) => b.msg_seq)).size, all.length, "with its msg_seq counting on");

  const { historyAfter, historyBefore } = await import("../packages/core/src/chats/history.js");
  const page = await historyBefore(getStore(), "qq:group:GADMIN", Number.MAX_SAFE_INTEGER, 100);
  assert.deepEqual([...new Set(page.lines.map((l) => l.role))].sort(), ["admin", "bot", "hint", "user"], "the console's history is rendered from the log");
  assert.deepEqual(page.lines.slice(0, 2).map((l) => [l.role, l.text]), [["user", "有人吗"], ["admin", "管理员替我说的"]]);
  assert.equal(page.more, false);
  const last2 = await historyBefore(getStore(), "qq:group:GADMIN", Number.MAX_SAFE_INTEGER, 2);
  assert.deepEqual(last2.lines, page.lines.slice(-2), "the newest lines");
  assert.equal(last2.more, true);
  assert.deepEqual((await historyAfter(getStore(), "qq:group:GADMIN", page.through)).lines, [], "nothing new since");
  await handleWebhook(groupMsg("GADMIN", "s9", "还有人吗"), "qq");
  await drain();
  assert.deepEqual((await historyAfter(getStore(), "qq:group:GADMIN", page.through)).lines.map((l) => l.text)[0], "还有人吗", "polling reads only what's new");
});

await test("unknown channel → 404", async () => {
  assert.equal((await handleWebhook(new Request("http://x/api/webhook/nope", { method: "POST" }), "nope")).status, 404);
});

await test("releases: GitHub webhook verifies signature, injects trusted context into subscribed cold QQ group, uploads >5MB APK in chunks, deduplicates, and supports get_latest_release", async () => {
  const { handleGitHubWebhook } = await import("../packages/core/src/modules/releases/index.js");
  const { saveChatProfile } = await import("../packages/core/src/chats/profile.js");
  const secret = "gh-webhook-secret-test";
  process.env.RELEASES_WEBHOOK_SECRET = secret;
  try {
    const sign = (body: string) => `sha256=${crypto.createHmac("sha256", secret).update(body, "utf8").digest("hex")}`;
    const ghReq = (event: string, payload: unknown, sig?: string) => {
      const raw = JSON.stringify(payload);
      return new Request("https://bot.example.com/api/webhook/github", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-github-event": event,
          "x-github-delivery": "deliv-1",
          "x-hub-signature-256": sig ?? sign(raw),
        },
        body: raw,
      });
    };

    // 1. Signature & ping & action filtering
    assert.equal((await handleGitHubWebhook(ghReq("ping", { zen: "hi" }, "sha256=bad"))).status, 401);
    const pong = await handleGitHubWebhook(ghReq("ping", { zen: "hi" }));
    assert.equal(pong.status, 200);
    assert.equal(((await pong.json()) as { pong?: boolean }).pong, true);
    const createdRes = await handleGitHubWebhook(ghReq("release", { action: "created", repository: { full_name: "zhanxin-xu/MotoDeck" }, release: { id: 901, tag_name: "v0.1.0-preview.2" } }));
    assert.equal(((await createdRes.json()) as { ignored?: string }).ignored, "action:created");

    // 2. Subscribe a cold QQ group (no prior session!) and leave another group unsubscribed
    await saveChatProfile("qq:group:GMOTO", { releaseRepos: ["zhanxin-xu/MotoDeck"] });
    await saveChatProfile("qq:group:GOTHER", { releaseRepos: ["zhanxin-xu/OtherRepo"] });

    const releasePayload = {
      action: "published",
      repository: { full_name: "zhanxin-xu/MotoDeck" },
      release: {
        id: 901,
        tag_name: "v0.1.0-preview.2",
        name: "MotoDeck 0.1.0-preview.2",
        body: "新增 450R 实车验证通过。",
        html_url: "https://github.com/zhanxin-xu/MotoDeck/releases/tag/v0.1.0-preview.2",
        prerelease: false,
        draft: false,
        assets: [
          {
            name: "MotoDeck-0.1.0-preview.2.apk",
            size: 6 * 1024 * 1024,
            browser_download_url: "https://github.com/zhanxin-xu/MotoDeck/releases/download/v0.1.0-preview.2/MotoDeck-0.1.0-preview.2.apk",
          },
          {
            name: "MotoDeck-0.1.0-preview.2.apk.sha256",
            size: 95,
            browser_download_url: "https://github.com/zhanxin-xu/MotoDeck/releases/download/v0.1.0-preview.2/MotoDeck-0.1.0-preview.2.apk.sha256",
          },
        ],
      },
    };

    const beforeCalls = calls.length;
    const res = await handleGitHubWebhook(ghReq("release", releasePayload));
    assert.equal(res.status, 200);
    const ack = (await res.json()) as { matched?: number; assets?: string[] };
    assert.equal(ack.matched, 1);
    assert.deepEqual(ack.assets, ["MotoDeck-0.1.0-preview.2.apk"], "sha256 checksum file is skipped");
    await drain();

    const newCalls = calls.slice(beforeCalls);
    // Chunked upload sequence for 6 MB APK (> 5 MB direct threshold)
    const prepare = newCalls.find((c) => c.url.endsWith("/v2/groups/GMOTO/upload_prepare"));
    assert.ok(prepare, "called upload_prepare for >5 MB APK");
    assert.equal(prepare.body.file_type, 4);
    assert.equal(prepare.body.file_name, "MotoDeck-0.1.0-preview.2.apk");
    assert.equal(prepare.body.file_size, 6 * 1024 * 1024);
    assert.equal(prepare.body.md5.length, 32);
    assert.equal(prepare.body.sha1.length, 40);
    assert.equal(prepare.body.md5_10m.length, 32);

    const puts = newCalls.filter((c) => c.url.startsWith("https://cos.example.qq.com/part/"));
    assert.equal(puts.length, 2, "6 MB split into 5 MB + 1 MB parts");
    assert.equal((puts[0]!.body as Buffer).byteLength, 5 * 1024 * 1024);
    assert.equal((puts[1]!.body as Buffer).byteLength, 1 * 1024 * 1024);

    const finishes = newCalls.filter((c) => c.url.endsWith("/v2/groups/GMOTO/upload_part_finish"));
    assert.equal(finishes.length, 3, "part 1 retried once on 850012, then part 2 succeeded");
    assert.deepEqual(
      finishes.map((f) => [f.body.part_index, f.body.block_size]),
      [
        [1, 5 * 1024 * 1024],
        [1, 5 * 1024 * 1024],
        [2, 1 * 1024 * 1024],
      ],
    );

    const merge = newCalls.find((c) => c.url.endsWith("/v2/groups/GMOTO/files"));
    assert.ok(merge && merge.body.upload_id === "up_chunk_1", "merged chunked upload on /files");

    const sent = sentTo("/v2/groups/GMOTO/messages");
    assert.equal(sent.length, 2, "sent polished text announcement + file message");
    assert.equal(sent[0].msg_type, 0);
    assert.equal(sent[0].msg_id, undefined, "proactive push to cold group has no msg_id");
    assert.equal(sent[1].msg_type, 7);
    assert.equal(sent[1].media.file_info, "CHUNKED:up_chunk_1");
    assert.equal(sentTo("/v2/groups/GOTHER/messages").length, 0, "unsubscribed group got nothing");

    // Injected event is signed ADMIN_SENDER and treated as hint in history
    const log = await events("qq:group:GMOTO");
    assert.match((log[0]!.data as { header: string }).header, /发送人 管理员 #ADMIN｜@你/);

    // 3. Duplicate webhook delivery is deduplicated
    const beforeDup = sentTo("/v2/groups/GMOTO/messages").length;
    await handleGitHubWebhook(ghReq("release", releasePayload));
    await drain();
    assert.equal(sentTo("/v2/groups/GMOTO/messages").length, beforeDup, "duplicate delivery did not post again");

    // 4. get_latest_release works for members in GMOTO and refuses unwatched repos
    await handleWebhook(groupAt("GMOTO", "gmoto-q1", "查最新版"), "qq");
    await drain();
    const afterQuery = sentTo("/v2/groups/GMOTO/messages");
    assert.match(afterQuery.at(-1).content, /MotoDeck 0\.1\.0-preview\.2/, "get_latest_release defaulted to chat's watched repo");

    // Direct tool check: refuses unwatched repo URL in send_release_asset
    const bad = await runTool(
      "send_release_asset",
      JSON.stringify({ url: "https://github.com/someone/evil/releases/download/v1/a.apk" }),
      { ...noCtx, chat: { ...testChat, key: "qq:group:GMOTO" } },
    );
    assert.match(bad, /^Error:.*没有绑定仓库/);
  } finally {
    delete process.env.RELEASES_WEBHOOK_SECRET;
  }
});

await pgBackend?.client.end();
console.log(`\n${passed} tests passed`);
process.exit(0);
