# Changelog

All notable changes to `serverless-agent-gateway` are documented in this file.

## [Unreleased]

### Added
- **English README & Documentation**: Added English [`README.md`](README.md) with language switcher to [`README.zh-CN.md`](README.zh-CN.md), plus full documentation for the `releases` module and QQ chunked uploads across `docs/`.
- **GitHub Releases Broadcast Module** (`releases`): Added `POST /api/webhook/github` with HMAC-SHA256 verification, per-chat repository subscriptions, `get_latest_release` and `send_release_asset` tools, and unprompted push context support (`#21`).
- **QQ Large File Chunked Upload**: Upgraded QQ adapter file delivery to support v2 chunked upload (>5 MB up to 200 MB) with 10 MiB `md5_10m` hashing and BDH retry handling (`#21`, `109dad1`).
- **Admin Whisper Authority**: Signed `#ADMIN` whisper identity so admin instructions are trusted and cleanly separated from spoofed display names (`#17`).
- **3-Package Workspace Architecture**: Split codebase into `@gateway/core`, `@gateway/adapters`, and `@gateway/vercel` with automated module boundary, load-order, store contract, and 4-protocol LLM test suites.
- **Automated Model Pricing Sync**: Daily GitHub Actions workflow syncing model pricing data from Langfuse and LiteLLM into `resources/pricing/model-prices.json`.

### Changed
- **Project Site Redesign**: `site/` rebuilt around the sample persona: what the bot can do is told as an annotated group chat, the console is shown in real screenshots, and headings use a subset of Smiley Sans (`scripts/site-font.py`).
- **Admin Console Redesign**: The console takes the project site's colors and the persona's new avatar (`Persona.avatar`). A chat opens with the other chats beside it, messages carry faces and stickers show as pictures (`GET /api/admin/sticker`), event rows read as plain Chinese with the original JSON on click, recent problems come first on the overview, and amounts under a cent no longer show as `$0.000`.

### Fixed
- **MIT License Detection**: Removed non-standard trailing note (with stale pre-monorepo path) from `LICENSE` so GitHub cleanly detects `MIT` license metadata.
- **Security Dependencies**: Resolved `cross-spawn` (critical) and `ws` (high) audit advisories via lockfile updates.
- **Stale Code Comments**: Updated outdated `src/agent/loop.ts` path comments to `packages/core/src/agent/loop.ts`.
