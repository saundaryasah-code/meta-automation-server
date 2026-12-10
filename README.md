# Multi-Client Meta (Instagram & Facebook) Automation Server

Built for **Star Media Influencer** (`@starmedia_influencer`) first, with isolated multi-client configs ready for **Lali Sah**, **Hisar Stock Analysis**, and **AI Digital Nova**.

## Quick Start (Local Test Mode)
```bash
npm test
```

## Start Webhook Server
```bash
cp .env.example .env
# Fill META_APP_SECRET, META_VERIFY_TOKEN, GEMINI_API_KEY, and client tokens
DRY_RUN=true npm start
```

## Endpoints
- `GET /health` — Server status & loaded clients
- `GET /webhook` — Meta webhook verification handshake (`hub.verify_token`)
- `POST /webhook` — Receives Meta IG/FB comment & messaging events (`X-Hub-Signature-256` verified)
- `GET /admin/logs` — Recent automated replies & errors
- `GET /admin/escalations` — Conversations requiring human follow-up

## Adding Any New Client (₹0 Code Changes)
1. Copy `clients/star-media-influencer.json` to `clients/<new-client>.json`.
2. Fill that client's `facebookPageId`, `instagramAccountId`, `accessTokenEnv`, `businessInfo`, `guardrails`, and `videos[]` (`mediaIds`, `keywords`, `defaultDmReply`, `defaultCommentReply`).
3. Set `"enabled": true` and restart the server.
