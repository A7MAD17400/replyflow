# ⚡ ReplyFlow — Free Self-Hosted Instagram & Facebook Automation

**Comment-to-DM · Story Reply Automation · Smart Follow Check · Visual Flow Builder · 24/7 on Cloudflare Free Plan ($0/mo)**

> 🌍 **Bilingual UI:** Defaults to **English (LTR)** with 1-click **Arabic (RTL)** switching in Settings or right inside the First-Run Visual Guide.  
> 🇸🇦 **للنسخة العربية:** انزل لأسفل الصفحة لشرح التثبيت والتشغيل الكامل بالعربي، أو افتح ملف [AI_SETUP.md](./AI_SETUP.md) للتشغيل التلقائي بالذكاء الاصطناعي في دقائق.

---

## ✨ Why ReplyFlow?

```text
Instagram Comment / Story Reply
        │
        ▼
⚡ ReplyFlow on Cloudflare Workers (24/7 · $0/mo Free Tier)
        │
        ├──► 💬 Randomized Public Comment Reply (Anti-Spam)
        ├──► 👋 Opening DM (START Button — opens 24h Meta window)
        ├──► 🫡 Live Smart Follow Check (Followers skip · Non-followers tap Follow)
        └──► 📩 Link DM (640-char long bubble OR Title+Subtitle card + URL buttons)
                  │
                  └──► 🛡️ Smart Traffic Protection (0–79% Normal → 80–94% DM-First → 95%+ Safe Queue)
```

### Key Features
- **Visual Floating-Node Flow Builder:** Drag, connect, zoom, and live-preview Instagram chat bubbles & cards — just like ManyChat, with zero monthly fees.
- **Comments + Instagram Story Replies:** Automate Reels, Posts, Carousels, Next/Trial Reels, and Live Instagram Stories (all active stories or a specific story).
- **Real-Time Smart Follow Gate:** Checks live follow status via Meta API — existing followers receive the link immediately; non-followers get a Profile + "I Followed" button with anti-spam retry protection.
- **Smart Traffic Protection & 4-Priority Durable Queue:**
  - `0–79%` **Normal:** Comment reply + DM immediately.
  - `80–94%` **DM-First:** Sends DMs immediately and defers public comment replies until pressure drops below `65%`.
  - `95%+` **Full Safe Queue:** Saves every incoming event in Cloudflare D1 and drains automatically via a 2-minute Cron job in strict oldest-first priority order (`P1: Waiting DMs/Stories → P2: New Commenters → P3: Deferred Replies → P4: Repeats`).
  - Automatic polite delay apology appended inside the same DM (`0` extra Meta API calls) if any user waits over 2 minutes.
- **Multi-Account & Multi-Meta-App Isolation:** Connect multiple Instagram & Facebook accounts, and optionally isolate separate brands on dedicated Meta Apps so rate limits never cross-impact.
- **Built-In Interactive Visual Tutorial:** Automatically walks new users through connecting Meta, building their first flow, and understanding rate-limit protection (re-openable anytime from the sidebar).
- **100% Free & Private:** Zero external dependencies, runs entirely on your own Cloudflare Workers + D1 Free Plan (`$0/mo`), with optional Dashboard PIN Lock and Telegram token-expiry alerts.

---

## 🚀 Quick Start (Choose Your Method)

### Option 1: Automatic 5-Minute Setup with AI (Easiest for Non-Developers!)
1. Download or clone this repository.
2. Open the folder in your AI coding assistant (e.g. **Antigravity**, **Cursor**, **Claude Code**, **Codex**).
3. Tell it:
   > **"Read `AI_SETUP.md` and set up & deploy ReplyFlow to my Cloudflare account step by step."**
4. Your AI assistant will automatically create your Cloudflare D1 database & KV namespace, configure `wrangler.jsonc`, deploy your live 24/7 Worker URL, and hand you the exact 3 URLs to paste into Meta!

---

### Option 2: Manual Setup (5 Minutes)

#### Prerequisites
- [Node.js 22+](https://nodejs.org/)
- A free [Cloudflare](https://dash.cloudflare.com/) account
- An Instagram **Professional** account (Creator or Business) linked to a Facebook Page

#### 1. Clone & Log in to Cloudflare
```bash
git clone <YOUR_REPO_URL>
cd replyflow
npx wrangler login
```

#### 2. Create Your Free D1 Database & KV Namespace
```bash
npx wrangler d1 create replyflow-db
npx wrangler kv namespace create STATE_KV
```
Copy `wrangler.example.jsonc` to `wrangler.jsonc` and paste your newly created `database_id` and KV `id`:
```bash
cp wrangler.example.jsonc wrangler.jsonc
```
*(Database tables are created automatically on the very first request — no manual SQL needed!)*

#### 3. Deploy 24/7 to Cloudflare Workers
```bash
npx wrangler deploy
```
Cloudflare will print your live URL, e.g.:  
`https://replyflow.<your-subdomain>.workers.dev`

#### 4. Connect Your Meta App (One-Time Setup)
1. Open your live ReplyFlow URL — the built-in **Visual Guide** will open automatically with your exact copy-ready URLs!
2. Go to [developers.facebook.com](https://developers.facebook.com/) → **Create App** (Business type) → add **Instagram** and **Webhooks**.
3. Configure these 3 values (copy directly from the Visual Guide or **Settings → Server & Backup**):
   - **OAuth Redirect URI:** `https://<your-worker-url>/auth/meta/callback`
   - **Webhook Callback URL:** `https://<your-worker-url>/webhook`
   - **Verify Token:** `replyflow_verify_2026` *(or your custom token)*
4. Subscribe Webhooks to **`comments`** and **`messages`**.
5. In ReplyFlow → **Settings → Server & Backup**, save your **Meta App ID** and **Meta App Secret**.
6. Go to **Settings → Accounts** → click **Connect Instagram** (or **Connect Facebook**) and authorize your account. You're live! 🎉

---

## 🧪 Run Automated Tests

ReplyFlow includes **23 automated stress & integration tests** covering 5,000-comment viral surges, multi-account isolation, Story replies, Follow Gate live checks, 4-priority queue ordering, button spam guards, nested reply filtering, and backup secret preservation:

```bash
npm test
```

---

## 🇸🇦 النسخة العربية — شرح التشغيل السريع

**ReplyFlow** هو تطبيق ويب مجاني 100% ومفتوح المصدر للرد التلقائي على كومنتات إنستجرام وفيسبوك وردود الستوري وإرسال اللينك في الخاص بعد **فحص الفولو الحقيقي** — يعمل 24 ساعة في اليوم على خطة **Cloudflare Workers المجانية (0 دولار/شهر)** حتى لو جهازك مقفول.

### أسهل طريقة للتشغيل (عن طريق الذكاء الاصطناعي في 5 دقائق):
1. حمّل ملفات المشروع من جيت هاب.
2. افتح المجلد في أي مساعد ذكاء اصطناعي (مثل Antigravity أو Cursor أو Claude أو Codex).
3. ابعت له الجملة دي بس:
   > **«اقرأ ملف `AI_SETUP.md` وظبّط لي البرنامج وارفعه على حسابي في Cloudflare خطوة بخطوة»**
4. المساعد هيعمل لك قاعدة البيانات، ويظبط ملف الإعدادات، ويرفع الموقع على رابطك الخاص، ويديك الـ 3 روابط اللي هتحطهم في تطبيق ميتا، وأول ما تفتح الموقع هيظهرلك **الدليل المرئي التفاعلي** (وتقدر تحول الواجهة للعربي بضغطة واحدة من فوق الدليل أو من الإعدادات).

---

## 📄 License

MIT License — free for personal and commercial self-hosted use. See [LICENSE](./LICENSE).
