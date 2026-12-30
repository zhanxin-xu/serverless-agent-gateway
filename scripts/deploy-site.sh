#!/usr/bin/env bash
# Publish site/ to the Cloudflare Pages project behind serverless-agent.cnday.cn. Needs `npx wrangler login` once.
set -euo pipefail
cd "$(dirname "$0")/.."
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
# Not part of the site: og.html is the source of og.png; _worker.js answers for the Google file.
rsync -a --exclude og.html --exclude vercel.json --exclude .vercelignore --exclude 'google*.html' --exclude .DS_Store site/ "$out/"
if [[ -n "${1:-}" ]]; then rsync -a "$out/" "$1/"; exit; fi # only collect the files into $1
cd "$out" && npx -y wrangler@latest pages deploy . --project-name serverless-agent-site --branch main
