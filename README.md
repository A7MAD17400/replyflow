# ⚡ ReplyFlow — Free Instagram & Facebook Auto-DM (24/7)

**Comment-to-DM · Story Reply Automation · Smart Follow Check · Visual Flow Builder · `$0/month` on Cloudflare Free**

🌐 **Live Website & Visual Overview:** [a7mad17400.github.io/replyflow](https://a7mad17400.github.io/replyflow/)  
⬇️ **Direct 1-File Download (Ready for AI Setup):** [Download `replyflow-v1.0.0.zip`](https://github.com/A7MAD17400/replyflow/releases/latest/download/replyflow-v1.0.0.zip)

> ✨ **No coding needed!** Download the single ZIP file above, hand it to any AI assistant, and your own 24/7 site will be live in **5 minutes** — completely free and 100% private on your own Cloudflare account.

---

## 🇸🇦 التشغيل في 3 خطوات بسيطة (بالذكاء الاصطناعي — بدون أي برمجة!)

1. **حمّل الملف الواحد:** اضغط هنا للتحميل المباشر ← **[تحميل `replyflow-v1.0.0.zip`](https://github.com/A7MAD17400/replyflow/releases/latest/download/replyflow-v1.0.0.zip)** وفك الضغط.
2. **افتح المجلد** في أي مساعد ذكاء اصطناعي عندك (**Antigravity** أو **Cursor** أو **Claude Code** أو **Codex**).
3. **انسخ الجملة دي وابعتها للذكاء الاصطناعي:**

```text
اقرأ ملف AI_SETUP.md وظبّط لي ReplyFlow وارفعه على حسابي المجاني في Cloudflare خطوة بخطوة، وبعدها اشرحلي بالعربي ببساطة إزاي أربط حساب إنستجرام.
```

> 🎯 المساعد هيعمل لك قاعدة البيانات، ويظبّط الإعدادات، ويرفع لك موقعك الخاص شغّال 24 ساعة مجانًا — وأول ما تفتح الموقع هيظهرلك **دليل مرئي تفاعلي** (وتقدر تحوّل الواجهة للعربي بضغطة زر واحدة من فوق الدليل!).

---

## 🇬🇧 3-Step Setup with AI (Zero Coding Required!)

1. **Download 1 File:** Click **[Download `replyflow-v1.0.0.zip`](https://github.com/A7MAD17400/replyflow/releases/latest/download/replyflow-v1.0.0.zip)** and extract the folder.
2. **Open the folder** in any AI assistant (**Antigravity**, **Cursor**, **Claude Code**, **Codex**, etc.).
3. **Copy & send this single prompt:**

```text
Read AI_SETUP.md and set up & deploy ReplyFlow to my free Cloudflare account step by step, then walk me through connecting my Instagram account.
```

> 🎯 Your AI assistant will create your free Cloudflare database, configure everything, deploy your private 24/7 URL, and guide you through connecting Instagram. On first visit, an **Interactive Visual Guide** opens automatically!

---

## ✨ What's Included?

- **Visual Flow Builder:** Drag & connect floating nodes (`Comment / Story → Public Reply → Opening DM (START) → Live Follow Check → Send Link DM`) with live Instagram chat preview.
- **Comments + Instagram Stories:** Works on Reels, Posts, Carousels, Next/Trial Reels, and Live Instagram Stories.
- **Real-Time Follow Check:** Existing followers get the link right away; non-followers get a Profile + "I Followed" button.
- **Smart Meta Rate-Limit Protection:** Automatically shifts across `0–79% Normal`, `80–94% DM-First`, and `95%+ Safe Queue` with 4 priority lanes so viral Reels never lose a single DM.
- **Bilingual (English + العربية):** Defaults to English (LTR) with 1-click Arabic (RTL) switching in the Welcome Guide or Settings.
- **100% Free & Private:** Runs on your own Cloudflare Workers + D1 Free Plan (`$0/mo`) — zero shared servers, zero monthly fees.

---

<details>
<summary><b>🛠️ Manual Setup (For Developers — Click to Expand)</b></summary>

### Prerequisites
- [Node.js 22+](https://nodejs.org/)
- Free [Cloudflare](https://dash.cloudflare.com/) account
- Instagram **Professional** account (Creator or Business) linked to a Facebook Page

### Commands
```bash
git clone <YOUR_REPO_URL>
cd replyflow
npx wrangler login
npx wrangler d1 create replyflow-db
npx wrangler kv namespace create STATE_KV
```
Copy `wrangler.example.jsonc` → `wrangler.jsonc`, paste your `database_id` and KV `id`, then deploy:
```bash
npx wrangler deploy
```
*(All database tables are created automatically on the very first request!)*

### Meta App URLs (One-Time Setup)
Open your deployed URL — the built-in **Visual Guide** shows your exact copy-ready URLs:
- **OAuth Redirect URI:** `https://<your-worker-url>/auth/meta/callback`
- **Webhook Callback URL:** `https://<your-worker-url>/webhook`
- **Verify Token:** `replyflow_verify_2026`

### Run Automated Tests (23 Tests)
```bash
npm test
```

</details>

---

## 📄 License
MIT License — free for personal and commercial self-hosted use. See [LICENSE](./LICENSE).
