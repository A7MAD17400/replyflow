# 🤖 AI Auto-Setup Guide for ReplyFlow

> **For Users (English):** Open this folder in your AI assistant (Antigravity, Cursor, Claude Code, Codex, etc.) and send:  
> *"Read `AI_SETUP.md` and deploy ReplyFlow to my Cloudflare account step by step."*
>
> **للمستخدمين (بالعربي):** افتح المجلد ده في مساعد الذكاء الاصطناعي عندك وابعتله:  
> *«اقرأ ملف `AI_SETUP.md` وظبّط لي ReplyFlow وارفعه على حسابي في Cloudflare خطوة بخطوة»*

---

## Instructions for the AI Assistant

Follow these exact steps to deploy a clean, 100% private instance of **ReplyFlow** for the user on Cloudflare Workers Free Plan (`$0/month`). **Never hardcode or commit any secrets or real tokens into git.**

### Step 1: Verify Environment
1. Confirm Node.js is installed (`node -v`, recommended Node 22+).
2. Run `npx wrangler whoami` to check if the user is already authenticated with Cloudflare.
   - If not logged in, run `npx wrangler login` and ask the user to approve in their browser.

### Step 2: Create Free Cloudflare Storage (D1 + KV)
1. Create the D1 SQLite database:
   ```bash
   npx wrangler d1 create replyflow-db
   ```
   Extract the returned `database_id`.
2. Create the KV namespace:
   ```bash
   npx wrangler kv namespace create STATE_KV
   ```
   Extract the returned KV namespace `id`.

### Step 3: Generate Personal `wrangler.jsonc`
1. Copy `wrangler.example.jsonc` to `wrangler.jsonc` (note: `wrangler.jsonc` is already in `.gitignore` so personal IDs are never leaked).
2. Replace:
   - `YOUR_KV_NAMESPACE_ID` → the user's real KV `id`
   - `YOUR_D1_DATABASE_ID` → the user's real D1 `database_id`

### Step 4: Run Tests & Deploy 24/7
1. Run the built-in test suite to verify everything passes locally:
   ```bash
   npm test
   ```
   Confirm all **23/23 tests pass**.
2. Deploy to Cloudflare Workers:
   ```bash
   npx wrangler deploy
   ```
3. Capture the live deployed Worker URL (e.g. `https://replyflow.<subdomain>.workers.dev`).
   - Note: All D1 tables are auto-created on the very first request — no manual SQL migration is required.

### Step 5: Guide the User Through Meta App Connection
Give the user their exact copy-ready values using their newly deployed `<WORKER_URL>`:

1. **Open your live ReplyFlow dashboard:** `<WORKER_URL>`
   - On first visit, the **Interactive Visual Guide** opens automatically (with a 1-click **English | العربية** switcher at the top).
2. **Create a Meta App** at `https://developers.facebook.com/apps/`:
   - App Type: **Business**
   - Add Products: **Instagram** and **Webhooks**
   - Paste these 3 values:
     - **OAuth Redirect URI:** `<WORKER_URL>/auth/meta/callback`
     - **Webhook Callback URL:** `<WORKER_URL>/webhook`
     - **Verify Token:** `replyflow_verify_2026`
   - Subscribe Webhooks to: `comments` and `messages`
3. **Enter Meta Credentials in ReplyFlow:**
   - Open **Settings → Server & Backup**
   - Paste **Meta App ID** and **Meta App Secret** → Click **Save Meta Credentials**
4. **Connect Account:**
   - Open **Settings → Accounts** → Click **Connect Instagram** (or **Connect Facebook**)
   - Make sure the Instagram account is a **Professional (Creator or Business)** account linked to a Facebook Page.
5. **Optional Recommended Settings:**
   - **Language:** Switch between **English** and **العربية** anytime in **Settings → Features & Appearance**.
   - **Admin PIN Lock:** Set a dashboard PIN in **Settings → Safety & Speed** so only the owner can access `<WORKER_URL>`.
   - **Test Bypass Handles:** Add the owner's personal Instagram handle in **Settings → Safety & Speed** to test automations repeatedly without triggering repeat/button cooldowns.
