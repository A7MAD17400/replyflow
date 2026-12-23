# ⚡ ReplyFlow — Free Open-Source ManyChat Alternative (Instagram & Facebook Auto-DM)

**Free Self-Hosted ManyChat Alternative · Instagram & Facebook Comment-to-DM · Auto-DM · Instagram Story Reply Bot · Live Follow Gate · Visual Node Builder · `$0/month` on Cloudflare Free**

🌐 **Official Interactive Website:** [replyflowapp.github.io](https://replyflowapp.github.io/)  
📦 **Latest Release:** [Releases (`v1.0.0`)](https://github.com/A7MAD17400/replyflow/releases)

> ✨ **Zero Coding Needed!** ReplyFlow is a **100% free, self-hosted ManyChat alternative** for Instagram & Facebook comment-to-DM and Story reply automation. Copy **1 prompt** below and paste it into any AI Agent (**Antigravity**, **Cursor**, **Claude Code**, **Codex**, **Windsurf**) — the AI clones this repo and deploys your private 24/7 site on Cloudflare's Free Plan (`$0/month`) in ~5 minutes!

---

## 🚀 1-Prompt Setup with Any AI Agent (100% Free)

All you need is any **AI Agent** and a free **Cloudflare** account (no credit card required). Copy and paste this single prompt:

```text
Clone https://github.com/A7MAD17400/replyflow.git, read AI_SETUP.md, and set up & deploy ReplyFlow to my free Cloudflare account step by step. Then guide me through connecting my Instagram and Facebook accounts.
```

---

## ✨ Highlights

- **Visual Floating-Node Builder:** Drag, connect, and live-preview Instagram & Facebook DM flows with randomized anti-spam comment replies, 640-character long DM bubbles, structured cards, and URL buttons.
- **Instagram & Facebook Support:** Works on Instagram Reels, Posts, Carousels, Next/Trial Reels, Live Instagram Stories, and Facebook Page posts/videos.
- **Live Smart Follow Check:** Existing followers skip straight to the link; non-followers receive a Profile button + "I Followed" verification button with anti-spam retry protection.
- **Built-In Interactive Visual Guide:** Auto-opens on first visit with copy-ready Meta URLs, live readiness checklist, and 1-click **English / العربية** switching.
- **100% Private & Free:** Runs on your own Cloudflare Workers + D1 account (`$0/mo`), with optional Dashboard PIN Lock and Telegram token-expiry alerts.

---

## 📊 Real Free Capacity & Surge Protection

| Metric | Free Capacity | Notes |
|---|---|---|
| **Automations** | **Unlimited (`∞`)** | Instagram Reels, Posts, Stories & Facebook Page comments |
| **People Served / Day** | **~650 / day** *(1 free Meta App)* | ~28 full Follow-Gate users/hr; add a 2nd free Meta App for **~1,300+ / day** |
| **Viral Surge Protection** | **0 Lost Leads** | `0–79%` Normal → `80–94%` DM-First → `95%+` Smart Queue (oldest-first across 4 priority lanes + auto delay apology if queued > 2 min) |
| **Uptime** | **24/7 Always On** | Continues replying automatically even when your PC and phone are turned off |

---

<details>
<summary><b>🛠️ Manual Setup (For Developers — Click to Expand)</b></summary>

### Prerequisites
- [Node.js 22+](https://nodejs.org/)
- Free [Cloudflare](https://dash.cloudflare.com/) account
- Instagram Professional account (Creator or Business) linked to a Facebook Page

### Commands
```bash
git clone https://github.com/A7MAD17400/replyflow.git
cd replyflow
npx wrangler login
npx wrangler d1 create replyflow-db
npx wrangler kv namespace create STATE_KV
```
Copy `wrangler.example.jsonc` → `wrangler.jsonc`, paste your `database_id` and KV `id`, then run:
```bash
npm test
npx wrangler deploy
```
*(All database tables are created automatically on the very first request.)*

</details>

---

## 📄 License

MIT License — free for personal and commercial self-hosted use. See [LICENSE](./LICENSE).

---

<details>
<summary><b>🇸🇦 النسخة العربية — الشرح والتشغيل السريع (اضغط للفتح)</b></summary>

### تشغيل ReplyFlow في 5 دقائق بالذكاء الاصطناعي (مجاني 100% بدون برمجة)

كل اللي محتاجه بس **مساعد ذكاء اصطناعي (AI Agent)** وحساب **Cloudflare مجاني (بدون فيزا)**. انسخ الجملة دي وابعتها للذكاء الاصطناعي:

```text
حمّل مشروع https://github.com/A7MAD17400/replyflow.git واقرأ ملف AI_SETUP.md، وظبّط لي ReplyFlow وارفعه على حسابي المجاني في Cloudflare خطوة بخطوة، وبعدها اشرحلي بالعربي ببساطة إزاي أربط حساب إنستجرام وفيسبوك.
```

- شغّال على كومنتات **إنستجرام وفيسبوك** + **ردود ستوري إنستجرام** + **فحص الفولو الحقيقي** + **لوحة نودز مرئية**.
- أوتوميشنز غير محدودة، وحوالي **650 شخص يوميًا** بتطبيق ميتا مجاني واحد (وأكتر من **1,300 شخص/يوم** بتطبيقين)، وشغّال 24 ساعة حتى لو جهازك مقفول.
- أول ما تفتح موقعك بيظهرلك **دليل مرئي تفاعلي** وفيه زر تحويل فوري لـ **العربية**.

</details>
