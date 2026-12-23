# 🤖 AI Auto-Setup Instructions — ReplyFlow

> **Reply in the user's language** (Arabic if the user messaged you in Arabic, English if English). Keep every explanation simple, friendly, and beginner-friendly — assume the user is a content creator, NOT a developer.

Your job is to deploy a **100% private, free 24/7 instance of ReplyFlow** on the user's own Cloudflare account (`$0/month` Free Plan), and then walk them through connecting their Instagram/Facebook account step by step.

---

## Rules
- **NEVER** hardcode or commit secrets, tokens, or real IDs to git (`wrangler.jsonc` is already in `.gitignore`).
- **NEVER** ask the user to edit JSON or code files manually — do all file creation and CLI commands for them.
- **Only pause to ask the user** when a browser click is required (Cloudflare login or Meta Developer Dashboard).

---

## Phase 0: Get the Code (If Not Already Inside the Repo Folder)

Check if `wrangler.example.jsonc` and `src/worker.js` exist in the current workspace.
- If **NOT**, clone the repository first and `cd` into it:
  ```bash
  git clone https://github.com/replyflowapp/replyflow.git
  cd replyflow
  ```
  *(If `git` is not installed, download and extract `https://github.com/replyflowapp/replyflow/archive/refs/heads/main.zip`.)*

---

## Phase 1: Check Tools & Log in to Cloudflare

1. Check Node.js (`node -v`). If Node.js is missing, guide the user to install Node.js LTS from `https://nodejs.org/` and resume once installed.
2. Check Cloudflare login:
   ```bash
   npx --yes wrangler whoami
   ```
3. If not logged in, run:
   ```bash
   npx --yes wrangler login
   ```
   Tell the user clearly: *"A Cloudflare login page just opened in your browser — click **Allow** to connect your free Cloudflare account, then let me know!"*

---

## Phase 2: Create Free Database (D1) & Storage (KV)

1. Create the D1 SQLite database:
   ```bash
   npx --yes wrangler d1 create replyflow-db
   ```
   Save the returned `database_id` (UUID).
   *(If `replyflow-db` already exists on their account, run `npx --yes wrangler d1 list` and reuse its `database_id`.)*

2. Create the KV namespace:
   ```bash
   npx --yes wrangler kv namespace create STATE_KV
   ```
   Save the returned KV `id`.
   *(If `STATE_KV` already exists, run `npx --yes wrangler kv namespace list` and reuse its `id`.)*

---

## Phase 3: Write `wrangler.jsonc` Automatically

1. Read `wrangler.example.jsonc`.
2. Write `wrangler.jsonc` in the project root with:
   - `YOUR_KV_NAMESPACE_ID` replaced by the user's real KV `id`
   - `YOUR_D1_DATABASE_ID` replaced by the user's real D1 `database_id`
   *(Optional: if the worker name `replyflow` conflicts or the user wants a custom subdomain name, adjust `"name"` accordingly.)*

---

## Phase 4: Verify & Deploy 24/7

1. Run the quick test suite to confirm everything is healthy:
   ```bash
   npm test
   ```
   Confirm all **23/23 tests pass**.
2. Deploy to Cloudflare Workers:
   ```bash
   npx --yes wrangler deploy
   ```
3. Extract the user's live deployed URL from the output (e.g. `https://replyflow.<subdomain>.workers.dev`).
   - All D1 database tables are created **automatically** on the very first request — do NOT run any manual SQL file.

---

## Phase 5: Walk the User Through Connecting Meta (Simple Non-Technical Guide)

Send the user their **live ReplyFlow URL** plus these exact copy-ready steps (fill in `<WORKER_URL>` with their real URL):

1. **Open your live ReplyFlow website:** `<WORKER_URL>`
   - A **5-step Interactive Visual Guide** opens automatically on first visit.
   - Arabic users can click **العربية** right at the top of the welcome guide to switch the whole app to Arabic instantly!

2. **Make sure your Instagram account is ready:**
   - Instagram must be a **Professional Account** (Creator or Business — free in Instagram Settings).
   - It must be linked to a **Facebook Page**.

3. **Create your free Meta App (one-time, ~3 minutes):**
   - Go to `https://developers.facebook.com/apps/` → **Create App** → choose **Business** (or **Other → Business**).
   - Add two products: **Instagram** and **Webhooks**.
   - Paste these 3 exact values (they are also ready to 1-click copy inside ReplyFlow's Visual Guide):
     - **OAuth Redirect URI:** `<WORKER_URL>/auth/meta/callback`
     - **Webhook Callback URL:** `<WORKER_URL>/webhook`
     - **Verify Token:** `replyflow_verify_2026`
   - Under **Webhooks**, subscribe to: **`comments`** and **`messages`**.

4. **Paste Meta App ID & Secret into ReplyFlow:**
   - In ReplyFlow → **Settings → Server & Backup**
   - Enter your **Meta App ID** and **Meta App Secret** → click **Save Meta Credentials**.

5. **Connect your Instagram / Facebook account:**
   - In ReplyFlow → **Settings → Accounts** → click **Connect Instagram** (or **Connect Facebook**) and approve access.

6. **Recommended security & testing tips:**
   - **Protect your dashboard:** Set a PIN in **Settings → Safety & Speed → Dashboard PIN Lock** so nobody else can open your URL.
   - **Test your own automations freely:** Add your personal Instagram `@handle` under **Settings → Safety & Speed → Test Bypass Handles** so you can test flows repeatedly without cooldowns.
