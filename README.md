# ⚡ ReplyFlow — Free Self-Hosted Instagram & Facebook Auto-DM (24/7)

**Comment-to-DM · Story Reply Automation · Smart Follow Check · Visual Flow Builder · `$0/month` on Cloudflare Free**

🌐 **Interactive Showcase Website:** [a7mad17400.github.io/replyflow](https://a7mad17400.github.io/replyflow/)

> ✨ **Zero Downloads · Zero Coding!** Just copy **1 prompt** below and paste it into any AI Agent (**Antigravity**, **Cursor**, **Claude Code**, **Codex**, **Windsurf**). The AI clones this repo and deploys your own private 24/7 site on Cloudflare's Free Plan (`$0/month`) in ~5 minutes!

---

## 🇸🇦 التشغيل بـ 1 برومبت فقط (بالذكاء الاصطناعي — مجاني 100%)

كل اللي محتاجه بس **مساعد ذكاء اصطناعي (AI Agent)** وحساب **Cloudflare مجاني (بدون فيزا)**. انسخ الجملة دي وابعتها للذكاء الاصطناعي:

```text
حمّل مشروع https://github.com/A7MAD17400/replyflow.git واقرأ ملف AI_SETUP.md، وظبّط لي ReplyFlow وارفعه على حسابي المجاني في Cloudflare خطوة بخطوة، وبعدها اشرحلي بالعربي ببساطة إزاي أربط حساب إنستجرام.
```

> 🎯 المساعد هيسحب الكود من GitHub، ويعملك قاعدة البيانات المجانية، ويرفع موقعك الخاص شغّال 24 ساعة — وأول ما تفتح الموقع هيظهرلك **دليل مرئي تفاعلي** وفيه زر تحويل فوري لـ **العربية**.

---

## 🇬🇧 1-Prompt Setup with Any AI Agent (100% Free)

All you need is any **AI Agent** and a free **Cloudflare** account (no credit card). Copy and paste this single prompt:

```text
Clone https://github.com/A7MAD17400/replyflow.git, read AI_SETUP.md, and set up & deploy ReplyFlow to my free Cloudflare account step by step. Then guide me through connecting my Instagram account.
```

---

## 📊 Real Free Limits & Viral Surge Protection

| Component | Free Limit | How ReplyFlow Handles It |
|---|---|---|
| **Cloudflare Workers + D1** | `100,000` requests/day · `100,000` D1 writes/day (`$0/mo`, no card) | Runs 24/7 even when your PC is off, with automatic 2-min Cron queue drain |
| **Meta Dev Mode (Instant, No Review)** | `200` API calls/hr per Meta App (~`28` full Follow-Gate users/hr) | Durable priority queue serves **~650 users/day** smoothly; add a 2nd Meta App for **~1,300+/day** |
| **Smart Traffic Protection** | `0–79%` Normal · `80–94%` DM-First · `95%+` Safe Full Queue | Serves **oldest-first** across 4 priority lanes (`P1 DMs/Stories → P2 New → P3 Deferred Replies → P4 Repeats`) + auto delay apology if queued > 2 min |

---

<details>
<summary><b>🛠️ Manual Setup (For Developers — Click to Expand)</b></summary>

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

</details>

## 📄 License
MIT License — free for personal and commercial self-hosted use. See [LICENSE](./LICENSE).
