<p align="center">
  <img src=".github/logo.png" alt="serverless-agent-gateway" width="160" height="160">
</p>

<h1 align="center">serverless-agent-gateway</h1>

<p align="center">
  <strong>English</strong> · <a href="README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  <a href="https://serverless-agent.cnday.cn"><img src="https://img.shields.io/badge/Website-serverless--agent.cnday.cn-2f5de6" alt="Website"></a>
  <a href="https://github.com/zhanxin-xu/serverless-agent-gateway/actions/workflows/ci.yml"><img src="https://github.com/zhanxin-xu/serverless-agent-gateway/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="License: MIT"></a>
  <img src="https://img.shields.io/badge/node-24.x-339933?logo=node.js&amp;logoColor=white" alt="Node.js 24">
  <img src="https://img.shields.io/badge/TypeScript-5.9-3178C6?logo=typescript&amp;logoColor=white" alt="TypeScript">
</p>

A serverless, multi-channel AI agent gateway built for Vercel Functions. Webhooks from QQ, Telegram, GitHub Releases, or any HTTP client feed into a persistent, event-sourced tool-calling agent loop and deliver replies back to the originating channel—running comfortably on free-tier infrastructure.

The repository includes a sample persona ("Dafeiyu" / 大肥鱼) to demonstrate custom voice cloning, image self-reference, and stickers; see [Customization](#customization) to swap in your own persona or modules.

Website: [serverless-agent.cnday.cn](https://serverless-agent.cnday.cn) (source in [`site/`](site/), published to Cloudflare Pages with `scripts/deploy-site.sh`).

[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2Fzhanxin-xu%2Fserverless-agent-gateway&env=MODEL_OPENROUTER_API_KEY&envDescription=API%20key%20for%20the%20chat%20model%20(OpenRouter%20by%20default))

## Highlights

- **Multi-Channel Webhook Gateway**: Unified `ChannelAdapter` interface for **QQ** (DM, group, guild; Ed25519 signature verification; chunked file uploads up to 200 MB), **Telegram**, and **generic HTTP**. *(QQ is battle-tested in production; Telegram and HTTP are covered by the offline E2E test suite.)*
- **Event-Sourced Conversations**: Inspired by [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (dsh), every chat has a single append-only event stream (`gateway.events`) recording inbound messages, model outputs (including reasoning traces), tool calls, and results. Model inputs are derived deterministically from the log to keep provider prompt caches warm, with automatic compaction at 80% of the context budget (default 200k tokens).
- **One Agent per Chat**: Message ingress and agent execution are decoupled. Concurrent messages share a single fenced run lock—only one agent runs per chat at a time, and newly arriving messages become visible on the next step.
- **Built for Serverless**: Instant webhook acknowledgment + background execution (`waitUntil`), shared-store deduplication against platform retries, per-step time budgeting against function `maxDuration`, automatic handoff to `/api/worker` when a turn needs more time, and crash recovery from the event log.
- **Four LLM Wire Protocols**: Powered by [`pi-ai`](https://github.com/earendil-works/pi) with support for **OpenAI Responses**, **OpenAI Chat Completions**, **Anthropic Messages**, and **Google Gemini** (OpenRouter by default). Preserves provider-specific reasoning traces, supports arbitrary JSON body overrides, and tracks spend using an auto-synced model pricing catalog ([`resources/pricing/`](resources/pricing/)).
- **Natural Chat UX**: Multi-bubble replies (`send_message`), targeted replies/quotes (`reply_to` / `quote`), explicit turn termination (`end_turn`), stickers, and group ambient listening (deciding whether to chime in when not `@`-mentioned).
- **Multimodal & Extensible Modules**:
  - **Vision & Voice**: Resized image persistence in the event stream; QQ ASR voice transcripts; voice message synthesis (`send_voice` via Fish Audio Drama 3 / Seed Audio with SILK encoding for QQ).
  - **Long-Term Memory**: Cross-chat semantic memory backed by Upstash Vector with source attribution (`remember` / `recall` / `forget`).
  - **Persistent Sandbox Workspace**: Per-chat Vercel Sandbox + persistent drive for `bash`, Python, Node, reading images, saving inbound attachments, and sending files back.
  - **Web Search & Fetch**: DeepSeek search/fetch integration plus per-module API balance and spend caps.
  - **Image Generation & Editing**: OpenRouter Image API and OpenAI Image API with multi-reference editing.
  - **GitHub Release Broadcasts**: HMAC-SHA256 verified `POST /api/webhook/github` endpoint that wakes subscribed chats to summarize release notes in character and deliver installer assets (`get_latest_release` / `send_release_asset`).
- **Zero-Redeploy Admin Console**: Built-in `/admin` dashboard with guided setup wizard, database-backed live settings, per-chat policies & daily quotas, full event stream inspector, and admin send/whisper controls.
- **Runs on Free Tiers**: Designed to run on Vercel Hobby + Supabase Free + Upstash Vector Free.

## How It Works

```
 QQ / Telegram / HTTP / GitHub Releases
         │ Webhook
         ▼
 /api/webhook/:channel ── Verify signature → Immediate ACK
         │ waitUntil
         ▼
 Deduplicate → Append to event stream → Should wake? ── Agent already running → Exit
                         │ Acquire fenced lock
                         ▼
   Each step: Derive context → Call LLM → Append output & tool results
                         │ Approaching function timeout: POST /api/worker (handoff lock)
                         │
  LLM (pi-ai: Responses / Completions / Anthropic / Gemini) · Supabase · Upstash Vector · Vercel Sandbox
```

## Quick Start

1. **Deploy to Vercel**: Click **Deploy with Vercel** above or run `npx vercel`. Before the first deployment, set the project **Root Directory** to `packages/vercel` (neither the Deploy button nor `npx vercel` sets it automatically). See [Deployment Guide (zh-CN)](docs/deployment.md).
2. **Set Admin Password & Database**: Add `ADMIN_PASSWORD` in Vercel Environment Variables, attach **Supabase** from the Vercel Storage tab (which injects connection variables automatically), and redeploy.
3. **Complete Setup in `/admin`**: Open `https://<your-domain>/admin` and follow the 6-step setup wizard (initialize schema, add LLM API key, connect channels, configure optional modules). All runtime settings are stored in Postgres and take effect within 30 seconds without redeploying. Environment variables remain supported; see [`.env.example`](.env.example).
4. **Configure Channel Webhooks**: Point your channel webhook to `https://<your-domain>/api/webhook/<channel>` (`qq`, `telegram`, `http`, or `github` for releases).
   - *QQ in Mainland China*: Bind a custom domain (QQ Open Platform cannot reach `*.vercel.app`). To let the bot observe non-`@` group messages, subscribe to `GROUP_MESSAGE_CREATE` and enable full-message permission per group in the QQ mobile app.

## Architecture & Packages

This repository is structured as npm workspaces with strict dependency boundaries enforced by automated tests:

```
packages/
  core/       @gateway/core      Runtime, agent loop, event log, prompt assembly, modules, store interfaces, /admin UI
  adapters/   @gateway/adapters  External service & channel implementations (one directory per vendor)
  vercel/     @gateway/vercel    Vercel Functions host, /api/* routes, composition, personas, vercel.json
resources/    Model pricing catalog (pricing/, synced daily via GitHub Actions)
scripts/      Offline E2E, module boundary, store contract, LLM protocol, and load-order test suites
docs/         In-depth documentation (zh-CN)
site/         Project landing page (serverless-agent.cnday.cn)
```

## Customization

| What to change | Where to look |
|---|---|
| Persona (identity, appearance, voice, stickers, examples) | [`packages/vercel/src/personas/dafeiyu/`](packages/vercel/src/personas/dafeiyu/) — swap in composition |
| Turn-level decision rules | [`packages/core/src/prompt/rules.ts`](packages/core/src/prompt/rules.ts) |
| Module prompt & tool usage | Each module's directory, e.g. [`packages/core/src/modules/memory/index.ts`](packages/core/src/modules/memory/index.ts) |
| Add a new tool or module | [`packages/core/src/modules/`](packages/core/src/modules/) |
| Swap provider, add channel, or change store | [`packages/adapters/src/`](packages/adapters/src/) |
| Deployment composition (enabled modules/providers/channels) | [`packages/vercel/src/composition.ts`](packages/vercel/src/composition.ts) |

## Local Development & Testing

Requires **Node.js 24**. All tests run completely offline without real API keys (all external HTTP endpoints are mocked; store contract tests optionally target a real Postgres instance via `TEST_DATABASE_URL`).

```bash
npm install
cp .env.example .env.local   # Fill in variables you need
npm run dev                  # Run Vercel package locally at http://localhost:3000/admin
npm run typecheck            # TypeScript check across all workspaces
npm run build                # Build @gateway/core and @gateway/adapters
npm test                     # Offline E2E, module boundary, and 4-protocol LLM tests
npm run test:store           # Storage contract tests (in-memory + optional Postgres)
npm run test:load            # Module load-order cycle verification
```

To receive real QQ, Telegram, or GitHub webhooks locally, expose port `3000` using `cloudflared tunnel` or `ngrok`.

## Documentation

Detailed engineering documentation is maintained in [`docs/`](docs/) (currently in Chinese):

| Document | Topics |
|---|---|
| [Architecture](docs/architecture.md) | 3-package monorepo, composition, build pipeline, adding a new deployment host |
| [Deployment](docs/deployment.md) | Vercel setup, Supabase & Upstash, custom domains, free-tier usage estimates |
| [Admin Console](docs/admin.md) | Setup wizard, DB settings, event inspector, admin send/whisper, per-chat quotas |
| [Channels](docs/channels.md) | QQ, Telegram, HTTP setup, passive/proactive reply windows, adding channels |
| [Agent & Conversations](docs/agent.md) | Event stream schema, locking, turn termination, time budgets, compaction, recovery |
| [Modules](docs/modules.md) | Module/Capability/Provider layers, system prompt assembly, adding modules |
| [Tools](docs/tools.md) | Built-in modules, memory, sandbox, image/voice, GitHub releases, stickers |
| [Configuration](docs/configuration.md) | Complete settings & environment variables reference |

## Contributing & Security

- Contributions are welcome! Please read [CONTRIBUTING.md](CONTRIBUTING.md) before opening a Pull Request.
- Please **do not** report security vulnerabilities in public issues. Follow [SECURITY.md](SECURITY.md) for private disclosure.
- Recent project history is tracked in [CHANGELOG.md](CHANGELOG.md).

## Acknowledgements

- Event stream, module, and composition architecture takes inspiration from [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (dsh, MIT); no code is copied.
- Model pricing data is largely sourced from [langfuse](https://github.com/langfuse/langfuse) and [litellm](https://github.com/BerriAI/litellm) (both MIT); see [`resources/pricing/THIRD_PARTY_NOTICES.md`](resources/pricing/THIRD_PARTY_NOTICES.md).
- Sample persona stickers ("Blue Whale / DeepSeek-chan") are referenced via public hotlinks from [GengJing Meme Archive](https://aigengtu.com) ([GitHub](https://github.com/the-beating-light-of-the-nail/deepseek-chan-meme-pack)). No sticker images are stored in this repository; see [`docs/tools.md`](docs/tools.md#表情包出处与版权) for copyright details.

## License

Code is licensed under the [MIT License](LICENSE). The MIT license applies to source code only and does not cover third-party sticker images referenced by URL.

This project is not affiliated with DeepSeek; DeepSeek and related names belong to their respective owners.
