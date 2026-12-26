/**
 * ReplyFlow Interactive Visual Onboarding Tutorial (Bilingual EN LTR + AR RTL)
 * - Auto-opens once on first visit (unless PIN lock screen is visible).
 * - Re-openable anytime via #openTutorialBtn ("Quick Guide" / "دليل البدء").
 * - Includes an instant English / العربية toggle right inside the modal header.
 */
(function initReplyFlowTutorial() {
  const DONE_KEY = 'replyflow_tutorial_done';
  let currentStep = 0;
  let modalEl = null;

  const isAr = () => !window.RF_I18N?.isEn();

  function copyVal(text, btn) {
    if (!text) return;
    const orig = btn.textContent;
    const doneTxt = isAr() ? 'تم النسخ ✓' : 'Copied ✓';
    const done = () => {
      btn.textContent = doneTxt;
      btn.classList.add('is-copied');
      setTimeout(() => {
        btn.textContent = orig;
        btn.classList.remove('is-copied');
      }, 1600);
    };
    if (navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(text).then(done).catch(() => done());
    } else {
      done();
    }
  }

  function getOrigin() {
    try {
      const base = window.state?.settings?.publicBaseUrl;
      if (base && /^https?:\/\//i.test(base) && !base.includes('127.0.0.1')) return base.replace(/\/$/, '');
    } catch {}
    return window.location.origin;
  }

  function getVerifyToken() {
    return window.state?.settings?.verifyToken || 'replyflow_verify_2026';
  }

  function escTut(s) {
    return String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function getSlides() {
    const ar = isAr();
    const origin = getOrigin();
    const verifyTok = getVerifyToken();
    const st = window.state || {};
    const hasMetaApp = !!(st.settings?.metaAppId);
    const hasOAuthAcc = (st.accounts || []).some(a => a.connectedVia === 'oauth');
    const activeAutos = (st.automations || []).filter(a => a.active).length;

    return [
      // SLIDE 1: Welcome & Visual Architecture Flow
      {
        badge: ar ? 'أهلاً بك في ReplyFlow' : 'Welcome to ReplyFlow',
        title: ar
          ? 'رد تلقائي على كومنتات وستوري إنستجرام — مجانًا 24/7'
          : 'Instagram Comment & Story Automation — Free 24/7',
        subtitle: ar
          ? 'نسختك المستقلة على سيرفر Cloudflare الخاص بيك: بدون اشتراك شهري، بدعم كامل للعربي والإنجليزي، وبنظام حماية ذكي ضد حظر وحدود ميتا.'
          : 'Your own self-hosted automation platform on Cloudflare Workers Free ($0/mo): bilingual UI, Visual Flow Builder, and Smart Meta Rate-Limit Protection.',
        visualHtml: `
          <div class="tut-arch-flow">
            <div class="tut-arch-node is-ig">
              <div class="tut-arch-ico">💬</div>
              <strong>${ar ? 'كومنت أو رد ستوري' : 'Comment / Story'}</strong>
              <span>${ar ? 'على الريل أو البوست أو الستوري' : 'On any Reel, Post, or Story'}</span>
            </div>
            <div class="tut-arch-arrow" aria-hidden="true">${ar ? '←' : '→'}</div>
            <div class="tut-arch-node is-edge">
              <div class="tut-arch-ico">⚡</div>
              <strong>${ar ? 'سيرفرك 24/7' : 'Cloudflare Edge'}</strong>
              <span>${ar ? 'شغّال حتى لو جهازك مقفول' : 'Runs 24/7 · $0/mo Free Tier'}</span>
            </div>
            <div class="tut-arch-arrow" aria-hidden="true">${ar ? '←' : '→'}</div>
            <div class="tut-arch-node is-gate">
              <div class="tut-arch-ico">🫡</div>
              <strong>${ar ? 'فحص فولو ذكي' : 'Smart Follow Gate'}</strong>
              <span>${ar ? 'المتابع يستلم فورًا · الزائر يعمل فولو' : 'Followers skip · Non-followers follow'}</span>
            </div>
            <div class="tut-arch-arrow" aria-hidden="true">${ar ? '←' : '→'}</div>
            <div class="tut-arch-node is-dm">
              <div class="tut-arch-ico">📩</div>
              <strong>${ar ? 'اللينك في الخاص' : 'Instant Link DM'}</strong>
              <span>${ar ? 'مع طابور حماية وقت الضغط العالي' : 'Auto-queued safely on viral surges'}</span>
            </div>
          </div>
          <div class="tut-pill-row">
            <span class="tut-chip">${ar ? 'مجاني 100% على Cloudflare' : '$0/mo Cloudflare Free'}</span>
            <span class="tut-chip">${ar ? 'كومنتات + ردود ستوري' : 'Comments + Story Replies'}</span>
            <span class="tut-chip">${ar ? 'حماية ذكية من حدود ميتا' : 'Smart Meta Rate Protection'}</span>
            <span class="tut-chip">${ar ? 'عربي + إنجليزي' : 'English + Arabic'}</span>
          </div>
        `
      },

      // SLIDE 2: Connect Meta App & Accounts
      {
        badge: ar ? 'الخطوة 1 · ربط الحساب' : 'Step 1 · Connect Meta',
        title: ar
          ? 'اربط تطبيق Meta وحساب إنستجرام في 3 خطوات'
          : 'Connect Your Meta App & Instagram in 3 Steps',
        subtitle: ar
          ? 'اعمل تطبيق مجاني على developers.facebook.com، وانسخ الروابط الجاهزة دي وحطها هناك، وبعدها اضغط ربط إنستجرام من الإعدادات.'
          : 'Create a free app at developers.facebook.com, paste your live server URLs below, then enter your App ID & Secret in Settings → Server.',
        visualHtml: `
          <div class="tut-copy-list">
            <div class="tut-copy-row">
              <div class="tut-copy-meta">
                <span class="tut-copy-lbl">1. OAuth Redirect URI</span>
                <code class="tut-copy-val handle-ltr">${escTut(origin)}/auth/meta/callback</code>
              </div>
              <button type="button" class="btn btn-sm btn-ghost tut-copy-btn" data-copy="${escTut(origin)}/auth/meta/callback">${ar ? 'نسخ' : 'Copy'}</button>
            </div>
            <div class="tut-copy-row">
              <div class="tut-copy-meta">
                <span class="tut-copy-lbl">2. Webhook Callback URL</span>
                <code class="tut-copy-val handle-ltr">${escTut(origin)}/webhook</code>
              </div>
              <button type="button" class="btn btn-sm btn-ghost tut-copy-btn" data-copy="${escTut(origin)}/webhook">${ar ? 'نسخ' : 'Copy'}</button>
            </div>
            <div class="tut-copy-row">
              <div class="tut-copy-meta">
                <span class="tut-copy-lbl">3. Webhook Verify Token</span>
                <code class="tut-copy-val handle-ltr">${escTut(verifyTok)}</code>
              </div>
              <button type="button" class="btn btn-sm btn-ghost tut-copy-btn" data-copy="${escTut(verifyTok)}">${ar ? 'نسخ' : 'Copy'}</button>
            </div>
          </div>
          <div class="tut-inline-cta">
            <span>${ar ? 'ملحوظة: حساب إنستجرام لازم يكون احترافي (Creator أو Business) ومربوط بصفحة فيسبوك.' : 'Tip: Your Instagram account must be Professional (Creator or Business) linked to a Facebook Page.'}</span>
            <button type="button" class="btn btn-sm btn-primary" data-tut-action="open-server-settings">${ar ? 'افتح إعدادات السيرفر' : 'Open Server Settings'}</button>
          </div>
        `
      },

      // SLIDE 3: Visual Flow Builder
      {
        badge: ar ? 'الخطوة 2 · محرر النودز' : 'Step 2 · Visual Flow Builder',
        title: ar
          ? 'ابني مسار الرد التلقائي بالسحب والتوصيل'
          : 'Build Flows Visually with Floating Nodes',
        subtitle: ar
          ? 'صمّم مسارك زي ManyChat: اختار الريل أو الستوري، واكتب ردود عشوائية على الكومنت، وفحص الفولو الذكي، ورسالة اللينك — مع معاينة فورية لشكل الرسالة في إنستجرام.'
          : 'Design automations visually: pick any Reel, Post, or live Story, configure anti-spam comment replies, live Follow Gate, and DM link cards with live chat preview.',
        visualHtml: `
          <div class="tut-flow-canvas">
            <div class="tut-mini-node n-trig">
              <span class="tut-mn-num">01</span>
              <strong>${ar ? 'كومنت جديد / ستوري' : 'Trigger (Reel / Story)'}</strong>
              <small>${ar ? 'كل الكومنتات أو كلمات محددة' : 'Any comment or keywords'}</small>
            </div>
            <div class="tut-flow-split">
              <div class="tut-mini-node n-pub">
                <span class="tut-mn-num">02</span>
                <strong>${ar ? 'رد على الكومنت' : 'Comment Reply'}</strong>
                <small>${ar ? 'صيغ عشوائية ضد السبام' : 'Randomized anti-spam'}</small>
              </div>
              <div class="tut-mini-node n-open">
                <span class="tut-mn-num">03</span>
                <strong>${ar ? 'رسالة البداية (START)' : 'Opening DM (START)'}</strong>
                <small>${ar ? 'تفتح نافذة الـ 24 ساعة' : 'Opens 24h DM window'}</small>
              </div>
              <div class="tut-mini-node n-gate">
                <span class="tut-mn-num">04</span>
                <strong>${ar ? 'فحص الفولو الذكي' : 'Smart Follow Gate'}</strong>
                <small>${ar ? 'فحص حقيقي لحظي' : 'Live follower verify'}</small>
              </div>
              <div class="tut-mini-node n-dm">
                <span class="tut-mn-num">05</span>
                <strong>${ar ? 'إرسال اللينك في DM' : 'Send Link DM'}</strong>
                <small>${ar ? 'رسالة طويلة (640 حرف) أو كارت' : '640-char bubble or card'}</small>
              </div>
            </div>
          </div>
          <div class="tut-inline-cta">
            <span>${ar ? 'تلميح: سيب السطر التاني فاضي لو عايز تبعت رسالة طويلة كاملة لحد 640 حرف مع الأزرار.' : 'Pro Tip: Leave the subtitle blank to send a full 640-char message bubble with link buttons.'}</span>
            <button type="button" class="btn btn-sm btn-primary" data-tut-action="open-builder">${ar ? 'جرّب المحرر الآن' : 'Try Flow Builder'}</button>
          </div>
        `
      },

      // SLIDE 4: Smart Traffic Protection & Priority Queue
      {
        badge: ar ? 'الخطوة 3 · الحماية الذكية' : 'Step 3 · Smart Protection',
        title: ar
          ? 'لو الريل بتاعك جاب 1,000 كومنت — ولا شخص واحد هيضيع!'
          : 'Viral Reel Surge? Zero Lost Leads, Zero Meta Bans',
        subtitle: ar
          ? 'ReplyFlow بيراقب استهلاك ميتا لحظيًا وبيبدّل الأوضاع تلقائيًا عشان يحمي حسابك، وأي ضغط زيادة بيدخل الطابور ويتبعت بالترتيب أوتوماتيك.'
          : 'ReplyFlow monitors Meta rate-limit headers live and shifts automatically through 3 protection zones, queuing surge traffic cleanly across 4 priority lanes.',
        visualHtml: `
          <div class="tut-zones-grid">
            <div class="tut-zone z-ok">
              <strong>0–79% · ${ar ? 'طبيعي' : 'Normal'}</strong>
              <span>${ar ? 'رد على الكومنت + رسالة الخاص فورًا' : 'Instant Comment Reply + DM'}</span>
            </div>
            <div class="tut-zone z-warn">
              <strong>80–94% · ${ar ? 'أولوية الخاص' : 'DM-First'}</strong>
              <span>${ar ? 'الخاص فورًا · تأجيل رد الكومنت للهدوء' : 'Instant DM · Defer public reply'}</span>
            </div>
            <div class="tut-zone z-danger">
              <strong>95%+ · ${ar ? 'طابور آمن' : 'Safe Queue'}</strong>
              <span>${ar ? 'حفظ الكل وتفريغ تدريجي أوتوماتيك' : 'Queue all & drain automatically'}</span>
            </div>
          </div>
          <div class="tut-prio-strip">
            <div class="tut-prio-pill p1"><span>1</span>${ar ? 'مستنيين رد خاص / ستوري' : 'Waiting DMs & Stories'}</div>
            <div class="tut-prio-pill p2"><span>2</span>${ar ? 'كومنتات ناس جديدة' : 'New Commenters'}</div>
            <div class="tut-prio-pill p3"><span>3</span>${ar ? 'ردود كومنت مؤجلة' : 'Deferred Replies'}</div>
            <div class="tut-prio-pill p4"><span>4</span>${ar ? 'مكررين (بعد الهدوء)' : 'Repeats (After Calm)'}</div>
          </div>
          <div class="tut-inline-cta">
            <span>${ar ? 'وكمان لو حد اتأخر عليه الرد أكتر من دقيقتين، البرنامج بيضيف اعتذار تلقائي مهذّب جوه نفس الرسالة.' : 'If any queued DM waits over 2 minutes, ReplyFlow automatically adds a polite delay apology inside the same DM.'}</span>
            <button type="button" class="btn btn-sm btn-ghost" data-tut-action="open-usage">${ar ? 'شوف صفحة الاستهلاك' : 'Open Usage View'}</button>
          </div>
        `
      },

      // SLIDE 5: Live Quick-Start Readiness Checklist
      {
        badge: ar ? 'الخطوة 4 · جاهز للانطلاق' : 'Step 4 · Ready to Launch',
        title: ar
          ? 'قائمة الجاهزية المباشرة لمساحة عملك'
          : 'Your Live Workspace Readiness Checklist',
        subtitle: ar
          ? 'دي حالة إعدادك الحالية لايف — خلّص الخطوات اللي عليها علامة انتظار وابدأ تشغيل أول أوتوميشن حقيقي، وتقدر تفتح الدليل ده تاني في أي وقت من القائمة الجانبية.'
          : 'Here is your live setup status right now. Complete any pending items below to go live — you can reopen this visual guide anytime from the sidebar.',
        visualHtml: `
          <div class="tut-checklist">
            <div class="tut-check-item ${hasMetaApp ? 'is-done' : ''}">
              <span class="tut-check-ico">${hasMetaApp ? '✓' : '1'}</span>
              <div>
                <strong>${ar ? 'إضافة بيانات تطبيق Meta (App ID & Secret)' : 'Add Meta App Credentials (App ID & Secret)'}</strong>
                <small>${hasMetaApp ? (ar ? 'مضبوط وجاهز ✓' : 'Configured & ready ✓') : (ar ? 'من الإعدادات ← السيرفر والنسخ' : 'Go to Settings → Server & Backup')}</small>
              </div>
              ${hasMetaApp ? '' : `<button type="button" class="btn btn-xs btn-ghost" data-tut-action="open-server-settings">${ar ? 'ضبط' : 'Set up'}</button>`}
            </div>
            <div class="tut-check-item ${hasOAuthAcc ? 'is-done' : ''}">
              <span class="tut-check-ico">${hasOAuthAcc ? '✓' : '2'}</span>
              <div>
                <strong>${ar ? 'ربط حساب إنستجرام أو صفحة فيسبوك (OAuth)' : 'Connect Instagram or Facebook Account (OAuth)'}</strong>
                <small>${hasOAuthAcc ? (ar ? 'حساب حقيقي مربوط ✓' : 'Live OAuth account connected ✓') : (ar ? 'من الإعدادات ← الحسابات ← ربط إنستجرام' : 'Go to Settings → Accounts → Connect Instagram')}</small>
              </div>
              ${hasOAuthAcc ? '' : `<button type="button" class="btn btn-xs btn-ghost" data-tut-action="open-accounts-settings">${ar ? 'ربط' : 'Connect'}</button>`}
            </div>
            <div class="tut-check-item ${activeAutos > 0 ? 'is-done' : ''}">
              <span class="tut-check-ico">${activeAutos > 0 ? '✓' : '3'}</span>
              <div>
                <strong>${ar ? 'تفعيل أول أوتوميشن لكومنت أو ستوري' : 'Activate Your First Comment or Story Automation'}</strong>
                <small>${activeAutos > 0 ? (ar ? `عندك ${activeAutos} أوتوميشن نشط ✓` : `${activeAutos} active automation ready ✓`) : (ar ? 'اضغط + أوتوميشن جديد لبدء أول مسار' : 'Click + New Automation to build your first flow')}</small>
              </div>
              <button type="button" class="btn btn-xs btn-ghost" data-tut-action="open-new-auto">${ar ? 'إنشاء جديد' : 'New Flow'}</button>
            </div>
          </div>
          <div class="tut-tip-box">
            <strong>${ar ? '💡 نصيحة للتجربة:' : '💡 Testing Tip:'}</strong>
            <span>${ar ? 'لو عايز تجرّب الأوتوميشن بحسابك الشخصي أكتر من مرة، أضف يوزر حسابك في الإعدادات ← الأمان والسرعة ← حسابات مستثناة للتجربة.' : 'Want to test your own flows repeatedly without cooldowns? Add your personal handle under Settings → Safety & Speed → Test Bypass Handles.'}</span>
          </div>
        `
      }
    ];
  }

  function ensureModal() {
    if (modalEl) return modalEl;
    modalEl = document.createElement('div');
    modalEl.id = 'rfTutorialModal';
    modalEl.className = 'modal-backdrop tut-backdrop';
    modalEl.setAttribute('data-no-i18n', '1');
    modalEl.innerHTML = `<div class="modal-card tut-card" role="dialog" aria-modal="true"></div>`;
    modalEl.addEventListener('click', (e) => {
      if (e.target === modalEl) closeTutorial(true);
    });
    document.body.appendChild(modalEl);
    return modalEl;
  }

  async function runAction(action) {
    closeTutorial(true);
    if (action === 'open-server-settings') {
      if (await window.switchView?.('settings')) {
        setTimeout(() => document.querySelector('.stab[data-stab="cloud"]')?.click(), 60);
      }
    } else if (action === 'open-accounts-settings') {
      if (await window.switchView?.('settings')) {
        setTimeout(() => document.querySelector('.stab[data-stab="accounts"]')?.click(), 60);
      }
    } else if (action === 'open-usage') {
      window.switchView?.('usage');
    } else if (action === 'open-builder') {
      const firstId = window.state?.automations?.[0]?.id || null;
      window.openBuilder?.(firstId);
    } else if (action === 'open-new-auto') {
      window.openBuilder?.(null);
    }
  }

  function renderSlide() {
    const el = ensureModal();
    const card = el.querySelector('.tut-card');
    const slides = getSlides();
    const ar = isAr();
    if (currentStep < 0) currentStep = 0;
    if (currentStep >= slides.length) currentStep = slides.length - 1;
    const s = slides[currentStep];
    const isFirst = currentStep === 0;
    const isLast = currentStep === slides.length - 1;

    el.dir = ar ? 'rtl' : 'ltr';
    card.innerHTML = `
      <div class="tut-head">
        <div class="tut-brand-row">
          <span class="tut-brand-pill">⚡ ReplyFlow</span>
          <span class="tut-step-counter">${ar ? `خطوة ${currentStep + 1} من ${slides.length}` : `Step ${currentStep + 1} of ${slides.length}`}</span>
        </div>
        <div class="tut-head-right">
          <div class="tut-lang-switch" role="group" aria-label="Language">
            <button type="button" class="tut-lang-btn ${!ar ? 'active' : ''}" data-tut-lang="en">English</button>
            <button type="button" class="tut-lang-btn ${ar ? 'active' : ''}" data-tut-lang="ar">العربية</button>
          </div>
          <button type="button" class="icon-btn tut-close-btn" aria-label="${ar ? 'إغلاق' : 'Close'}">✕</button>
        </div>
      </div>

      <div class="tut-body">
        <span class="tut-slide-badge">${s.badge}</span>
        <h2 class="tut-slide-title">${s.title}</h2>
        <p class="tut-slide-sub">${s.subtitle}</p>
        <div class="tut-visual-stage">${s.visualHtml}</div>
      </div>

      <div class="tut-foot">
        <div class="tut-dots">
          ${slides.map((_, idx) => `<button type="button" class="tut-dot ${idx === currentStep ? 'active' : ''}" data-tut-step="${idx}" aria-label="Step ${idx + 1}"></button>`).join('')}
        </div>
        <div class="tut-nav-btns">
          ${isFirst
            ? `<button type="button" class="btn btn-sm btn-ghost" data-tut-skip="1">${ar ? 'تخطي الآن' : 'Skip for now'}</button>`
            : `<button type="button" class="btn btn-sm btn-ghost" data-tut-prev="1">${ar ? 'السابق' : 'Back'}</button>`}
          ${isLast
            ? `<button type="button" class="btn btn-sm btn-primary" data-tut-done="1">${ar ? 'ابدأ استخدام ReplyFlow ✓' : 'Start Using ReplyFlow ✓'}</button>`
            : `<button type="button" class="btn btn-sm btn-primary" data-tut-next="1">${ar ? 'التالي ←' : 'Next →'}</button>`}
        </div>
      </div>
    `;

    card.querySelector('.tut-close-btn')?.addEventListener('click', () => closeTutorial(true));
    card.querySelector('[data-tut-skip]')?.addEventListener('click', () => closeTutorial(true));
    card.querySelector('[data-tut-done]')?.addEventListener('click', () => closeTutorial(true));
    card.querySelector('[data-tut-prev]')?.addEventListener('click', () => { currentStep--; renderSlide(); });
    card.querySelector('[data-tut-next]')?.addEventListener('click', () => { currentStep++; renderSlide(); });
    card.querySelectorAll('[data-tut-step]').forEach(btn => {
      btn.addEventListener('click', () => {
        currentStep = Number(btn.dataset.tutStep || 0);
        renderSlide();
      });
    });
    card.querySelectorAll('[data-tut-lang]').forEach(btn => {
      btn.addEventListener('click', () => {
        const nextLang = btn.dataset.tutLang === 'ar' ? 'ar' : 'en';
        window.RF_I18N?.applyLang?.(nextLang);
        renderSlide();
      });
    });
    card.querySelectorAll('[data-copy]').forEach(btn => {
      btn.addEventListener('click', () => copyVal(btn.dataset.copy, btn));
    });
    card.querySelectorAll('[data-tut-action]').forEach(btn => {
      btn.addEventListener('click', () => runAction(btn.dataset.tutAction));
    });
  }

  function openTutorial(startStep = 0) {
    currentStep = startStep;
    const el = ensureModal();
    renderSlide();
    el.classList.add('open');
  }

  function closeTutorial(markDone = true) {
    if (markDone) {
      try { localStorage.setItem(DONE_KEY, '1'); } catch {}
    }
    if (modalEl) modalEl.classList.remove('open');
  }

  window.openReplyFlowTutorial = openTutorial;
  window.closeReplyFlowTutorial = closeTutorial;

  document.addEventListener('keydown', (e) => {
    if (!modalEl || !modalEl.classList.contains('open')) return;
    if (e.key === 'Escape') { closeTutorial(true); return; }
    const ar = isAr();
    if (e.key === (ar ? 'ArrowLeft' : 'ArrowRight')) {
      const total = getSlides().length;
      if (currentStep < total - 1) { currentStep++; renderSlide(); }
    } else if (e.key === (ar ? 'ArrowRight' : 'ArrowLeft')) {
      if (currentStep > 0) { currentStep--; renderSlide(); }
    }
  });

  function bootTutorial() {
    document.getElementById('openTutorialBtn')?.addEventListener('click', () => openTutorial(0));
    let seen = false;
    try { seen = localStorage.getItem(DONE_KEY) === '1'; } catch {}
    if (!seen) {
      setTimeout(() => {
        const pinEl = document.getElementById('pinLockScreen');
        const pinOpen = !!(pinEl && getComputedStyle(pinEl).display !== 'none');
        const alreadyLive = window.state?.settings?.mode === 'live' && (window.state?.accounts || []).some(a => a.connectedVia === 'oauth');
        if (!pinOpen && !alreadyLive && !modalEl?.classList.contains('open')) {
          openTutorial(0);
        }
      }, 650);
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bootTutorial);
  } else {
    bootTutorial();
  }
})();
