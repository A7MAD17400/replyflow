window.state = {
  settings: {},
  accounts: [],
  posts: [],
  automations: [],
  contacts: [],
  logs: []
};

let editingAutoId = null;
let duplicatingAutoId = null;
let selectedDupPostId = 'post_all';
let selectedSimPostId = 'post_102';
let autoStatusFilter = 'all';
let autoFolderFilter = 'all';
let crmTagFilter = 'all';
let logStatusFilter = 'important';
let activeInboxThreadId = null;
let hubLinksDraft = [];
let authModalPlatform = 'instagram';
let selectedAccountFilter = localStorage.getItem('replyflow_acc') || 'all';
let simIsFollowing = false;
let lastDeletedAuto = null;
let confirmResolver = null;
let galleryContext = { accountId: 'all', currentPostId: 'post_all', filter: 'all', onSelect: null };

const VIEW_META = {
  dashboard: { title: 'لوحة التحكم', sub: 'نظرة سريعة على الكومنتات والردود ورسائل الخاص' },
  automations: { title: 'الأوتوميشنز', sub: 'إدارة ونسخ قواعد الرد التلقائي على الريلز والفيديوهات والكاروسيل' },
  builder: { title: 'باني الأوتوميشن (Nodes)', sub: 'اسحب النودز واربطها ببعض زي ManyChat' },
  simulator: { title: 'محاكي انستجرام التفاعلي', sub: 'جرّب طلب الفولو والرد التلقائي وإرسال اللينك لايف' },
  inbox: { title: 'صندوق الرسايل الموحّد', sub: 'تابع كل المحادثات ورد يدويًا أو أوقف البوت لأي عميل' },
  linkhub: { title: 'صفحة الروابط السريعة (Link Hub)', sub: 'صفحة روابط باسمك على Cloudflare مع تتبع الضغطات' },
  contacts: { title: 'المتابعين والعملاء', sub: 'كل شخص اتفاعل مع حساباتك مع التصنيفات والملاحظات الخاصة بيه' },
  logs: { title: 'سجل العمليات', sub: 'تفاصيل كل كومنت وصل والرد اللي اتبعتله' },
  usage: { title: 'الاستهلاك والحدود', sub: 'نظام الحماية الذكي لكل تطبيق ميتا، مسارات الطابور المباشرة، وخطة السيرفر المجانية' },
  settings: { title: 'الإعدادات', sub: 'إدارة الحسابات، الاستهلاك، الميزات الاختيارية، الأمان، وإعدادات السيرفر' }
};

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeHttpUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if ((s.startsWith('/') && !s.startsWith('//')) || s.startsWith('data:image/svg+xml;')) return s;
  try {
    const u = new URL(s);
    if (u.protocol === 'https:' || u.protocol === 'http:') return u.toString();
  } catch {}
  return '';
}
window.safeHttpUrl = safeHttpUrl;

window.platformLogoSvg = function (platform, size = 16) {
  const isFb = platform === 'facebook';
  if (isFb) {
    return `<span class="plat-logo-badge fb" style="--sz:${size}px" aria-hidden="true"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M14 13.5h2.5l1-4H14v-2c0-1.03 0-2 2-2h1.5V2.14c-.326-.043-1.557-.14-2.857-.14C11.928 2 10 3.657 10 6.7v2.8H7v4h3V22h4v-8.5z"/></svg></span>`;
  }
  return `<span class="plat-logo-badge ig" style="--sz:${size}px" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none"><rect x="3" y="3" width="18" height="18" rx="5" stroke="currentColor" stroke-width="2.1"/><circle cx="12" cy="12" r="4" stroke="currentColor" stroke-width="2.1"/><circle cx="17.2" cy="6.8" r="1.25" fill="currentColor"/></svg></span>`;
};

const PIN_MINI_SVG = `<svg class="inbox-pin-svg" width="11" height="11" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M16 3H8v2l2 2v4l-3 3v2h4v5l1 1 1-1v-5h4v-2l-3-3V7l2-2V3z"/></svg>`;

function showToast(msg, opts = null) {
  const el = document.getElementById('toast');
  if (!el) return;
  const msgEl = document.getElementById('toastMsg');
  const undoBtn = document.getElementById('toastUndoBtn');
  let type = 'info';
  let undoCallback = null;
  if (typeof opts === 'function') {
    undoCallback = opts;
  } else if (typeof opts === 'string') {
    type = opts;
  } else if (opts && typeof opts === 'object') {
    type = opts.type || 'info';
    if (typeof opts.onUndo === 'function') undoCallback = opts.onUndo;
  }
  el.classList.remove('toast-error', 'toast-warn', 'toast-success');
  if (type === 'error') el.classList.add('toast-error');
  else if (type === 'warn') el.classList.add('toast-warn');
  else if (type === 'success') el.classList.add('toast-success');
  if (msgEl) msgEl.textContent = msg; else el.textContent = msg;
  if (undoBtn) {
    if (undoCallback) {
      undoBtn.style.display = 'inline-block';
      undoBtn.onclick = async () => {
        el.classList.remove('show');
        await undoCallback();
      };
    } else {
      undoBtn.style.display = 'none';
      undoBtn.onclick = null;
    }
  }
  el.classList.add('show');
  clearTimeout(window._toastTimer);
  const dur = undoCallback ? 5000 : (type === 'error' ? 4500 : 3000);
  window._toastTimer = setTimeout(() => el.classList.remove('show'), dur);
}

function confirmDialog(message, title = 'تأكيد الإجراء') {
  return new Promise((resolve) => {
    confirmResolver = resolve;
    document.getElementById('confirmModalTitle').textContent = title;
    document.getElementById('confirmModalMsg').textContent = message;
    document.getElementById('confirmModal').classList.add('open');
  });
}

function animateCountUp(el, target) {
  const num = Number(target || 0);
  if (!el || num === 0) { if (el) el.textContent = String(num); return; }
  const start = performance.now();
  const dur = 420;
  function step(now) {
    const p = Math.min(1, (now - start) / dur);
    const eased = 1 - Math.pow(1 - p, 3);
    el.textContent = String(Math.round(num * eased));
    if (p < 1) requestAnimationFrame(step);
  }
  requestAnimationFrame(step);
}

function formatTime(iso) {
  if (!iso) return '-';
  try {
    const d = new Date(iso);
    const loc = window.RF_I18N?.isEn?.() ? 'en-US' : 'ar-EG-u-nu-latn';
    return d.toLocaleTimeString(loc, { hour: '2-digit', minute: '2-digit' });
  } catch {
    return iso;
  }
}

async function api(url, options = {}) {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json' },
    ...options
  });
  const text = await res.text();
  let data = {};
  if (text) {
    try { data = JSON.parse(text); }
    catch { data = { error: res.ok ? '' : `HTTP ${res.status}` }; }
  }
  if (!res.ok) throw new Error(data.error || `حصل خطأ غير متوقع (HTTP ${res.status})`);
  return data;
}

window.addEventListener('unhandledrejection', (ev) => {
  const msg = ev?.reason?.message;
  if (msg && typeof showToast === 'function') {
    showToast(msg, 'error');
  }
});

function getAccountById(id) {
  return (window.state.accounts || []).find(a => a.id === id);
}

function getFilteredAutomations() {
  const list = window.state.automations || [];
  if (selectedAccountFilter === 'all') return list;
  return list.filter(a => a.accountId === selectedAccountFilter);
}

let _lastStateFetchAt = 0;
let _stateFetchInFlight = null;
async function loadState() {
  if (_stateFetchInFlight) return _stateFetchInFlight;
  _stateFetchInFlight = (async () => {
    try {
      const authRes = await api('/api/auth/status');
      if (authRes.locked) {
        document.getElementById('pinLockScreen').style.display = 'grid';
        return;
      }
      document.getElementById('pinLockScreen').style.display = 'none';
    } catch {}
    window.state = await api('/api/state');
    _lastStateFetchAt = Date.now();
    renderAll();
  })();
  try {
    return await _stateFetchInFlight;
  } finally {
    _stateFetchInFlight = null;
  }
}

async function switchView(viewName, opts = {}) {
  if (!opts.force && viewName !== 'builder' && document.body.classList.contains('builder-mode') && window.FlowBuilder?.hasUnsaved?.()) {
    const ok = await confirmDialog('عندك تعديلات لسه ما اتحفظتش — متأكد إنك عايز تسيب الصفحة من غير حفظ؟', 'تعديلات غير محفوظة');
    if (!ok) return false;
    window.FlowBuilder.markSaved?.();
  }
  document.body.classList.toggle('builder-mode', viewName === 'builder');
  if (viewName !== 'builder') document.body.classList.remove('zen-mode');
  if (viewName !== 'builder') localStorage.setItem('replyflow_view', viewName);

  document.querySelectorAll('.view').forEach(v => v.classList.remove('active'));
  const target = document.getElementById(`view-${viewName}`);
  if (target) target.classList.add('active');

  document.querySelectorAll('.nav-item, .mb-item').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.view === viewName || (viewName === 'builder' && btn.dataset.view === 'automations'));
  });

  const meta = VIEW_META[viewName] || VIEW_META.dashboard;
  document.getElementById('pageTitle').textContent = meta.title;
  document.getElementById('pageSubtitle').textContent = meta.sub;
  const rawTitle = `ReplyFlow — ${meta.title}`;
  document.title = window.RF_I18N?.isEn() ? window.RF_I18N.translateText(rawTitle) : rawTitle;

  if (['dashboard', 'inbox', 'logs', 'contacts'].includes(viewName) && Date.now() - _lastStateFetchAt > 30000) {
    loadState().catch(() => {});
  }
  if (viewName === 'usage') {
    loadUsageDashboard().catch(() => {});
  }

  if (viewName === 'builder' && window.FlowBuilder) {
    setTimeout(() => window.FlowBuilder.centerCanvas(), 50);
  }
  return true;
}

function applyOptionalFeaturesVisibility() {
  const s = window.state?.settings || {};
  const inboxOn = s.enableInbox === true;
  const contactsOn = s.enableContacts === true;
  const linkHubOn = s.enableLinkHub === true;

  document.querySelectorAll('.nav-item[data-view="inbox"], .mb-item[data-view="inbox"]').forEach(el => {
    el.style.display = inboxOn ? '' : 'none';
  });
  document.querySelectorAll('.nav-item[data-view="contacts"], .mb-item[data-view="contacts"]').forEach(el => {
    el.style.display = contactsOn ? '' : 'none';
  });
  document.querySelectorAll('.nav-item[data-view="linkhub"], .mb-item[data-view="linkhub"]').forEach(el => {
    el.style.display = linkHubOn ? '' : 'none';
  });

  const activeView = document.querySelector('.view.active')?.id?.replace('view-', '') || '';
  if ((activeView === 'inbox' && !inboxOn) || (activeView === 'contacts' && !contactsOn) || (activeView === 'linkhub' && !linkHubOn)) {
    switchView('dashboard');
  }
}

function renderTokenAlertBanner() {
  const banner = document.getElementById('tokenAlertBanner');
  if (!banner) return;
  const alerts = Array.isArray(window.state?.tokenAlerts) ? window.state.tokenAlerts : [];
  if (!alerts.length) {
    banner.style.display = 'none';
    banner.innerHTML = '';
    return;
  }
  const handles = alerts.map(a => esc(a.handle || a.accountId)).join(' ، ');
  const firstMsg = esc(alerts[0]?.message || 'انتهت صلاحية ربط الحساب — يلزم إعادة الربط');
  banner.style.display = 'flex';
  banner.innerHTML = `
    <div class="token-alert-body">
      <strong>⚠️ تنبيه عاجل: ربط الحساب (${handles}) فصل أو انتهت صلاحيته (خطأ ${esc(String(alerts[0]?.code || 190))})</strong>
      <span>${firstMsg}</span>
    </div>
    <button type="button" class="btn btn-sm btn-danger" id="tokenAlertFixBtn">إعادة الربط من الإعدادات</button>
  `;
  const btn = document.getElementById('tokenAlertFixBtn');
  if (btn) {
    btn.onclick = async () => {
      if (!(await switchView('settings'))) return;
      document.querySelector('.stab[data-stab="accounts"]')?.click();
    };
  }
}

function renderAll() {
  const state = window.state;
  applyOptionalFeaturesVisibility();
  renderTokenAlertBanner();
  const switcher = document.getElementById('accountSwitcher');
  if (switcher) {
    switcher.innerHTML = `<option value="all" data-platform="all">كل الحسابات (${state.accounts.length})</option>` +
      state.accounts.map(a => `<option value="${a.id}" data-platform="${a.platform === 'facebook' ? 'facebook' : 'instagram'}">${esc(a.handle)}</option>`).join('');
    switcher.value = selectedAccountFilter;
    window.enhanceSelect?.(switcher);
  }

  const isPaused = !!state.settings.globalPaused;
  const dot = document.getElementById('sidebarDot');
  if (dot) dot.classList.toggle('paused', isPaused);
  document.getElementById('sidebarMode').textContent = isPaused
    ? 'متوقف مؤقتًا (Kill Switch)'
    : (state.settings.mode === 'live' ? 'وضع مباشر (Meta API)' : 'وضع التجربة (محاكي)');
  document.getElementById('navAutoCount').textContent = getFilteredAutomations().filter(a => a.active).length;

  renderDashboard();
  renderAutomations();
  renderSimulatorPosts();
  if (state.settings?.enableInbox === true) renderInbox();
  if (state.settings?.enableLinkHub === true) renderLinkHub();
  if (state.settings?.enableContacts === true) renderContacts();
  renderLogs();
  renderAccountsAndSettings();
}

function renderDashboard() {
  const state = window.state;
  const autos = getFilteredAutomations();
  const totals = autos.reduce(
    (acc, a) => {
      acc.triggered += a.stats?.triggered || 0;
      acc.publicReplies += a.stats?.publicReplies || 0;
      acc.dmsSent += a.stats?.dmsSent || 0;
      acc.clicks += a.stats?.buttonClicks || 0;
      return acc;
    },
    { triggered: 0, publicReplies: 0, dmsSent: 0, clicks: 0 }
  );

  const activeCount = autos.filter(a => a.active).length;
  const replyPct = totals.triggered > 0 ? Math.min(100, Math.round((totals.publicReplies / totals.triggered) * 100)) : 0;
  const dmPct = totals.triggered > 0 ? Math.min(100, Math.round((totals.dmsSent / totals.triggered) * 100)) : 0;
  const pendingLive = (state.queue || []).filter(q => selectedAccountFilter === 'all' || q.accountId === selectedAccountFilter).length;

  const banner = document.getElementById('dailySummaryBanner');
  if (banner) {
    const isEnUi = window.RF_I18N?.isEn();
    const queueNote = pendingLive > 0
      ? (isEnUi ? ` · Queued now: <strong>${pendingLive}</strong>` : ` · منتظر في الطابور الآن: <strong>${pendingLive}</strong>`)
      : '';
    banner.innerHTML = isEnUi
      ? `<span>Your active automations (<strong>${activeCount}</strong>) processed <strong>${totals.triggered}</strong> events and sent <strong>${totals.dmsSent}</strong> DMs${queueNote}</span>
         <button type="button" class="btn btn-sm btn-ghost" onclick="switchView('automations')">Automations</button>`
      : `<span>أوتوميشنزك النشطة (<strong>${activeCount}</strong>) عالجت <strong>${totals.triggered}</strong> تفاعل وبعتت <strong>${totals.dmsSent}</strong> رسالة في الخاص${queueNote}</span>
         <button type="button" class="btn btn-sm btn-ghost" onclick="switchView('automations')">الأوتوميشنز</button>`;
  }

  document.getElementById('dashboardStats').innerHTML = `
    <div class="stat-card">
      <div class="stat-card-top">
        <span class="stat-ico-badge" style="background:rgba(124,58,237,0.16); color:#a78bfa;">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>
        </span>
        <span class="stat-trend">نشط · ${activeCount}</span>
      </div>
      <div class="stat-label">التفاعلات المعالجة</div>
      <div class="stat-value" data-count="${totals.triggered}">0</div>
      <div class="stat-sub">كومنتات + ردود ستوري</div>
    </div>
    <div class="stat-card">
      <div class="stat-card-top">
        <span class="stat-ico-badge" style="background:rgba(56,189,248,0.16); color:#38bdf8;">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><polyline points="9 14 4 9 9 4"/><path d="M20 20v-7a4 4 0 0 0-4-4H4"/></svg>
        </span>
        <span class="stat-trend">${totals.triggered ? `${replyPct}%` : 'جاهز'}</span>
      </div>
      <div class="stat-label">ردود على الكومنتات</div>
      <div class="stat-value" data-count="${totals.publicReplies}">0</div>
      <div class="stat-sub">بصيغ عشوائية ضد السبام</div>
    </div>
    <div class="stat-card">
      <div class="stat-card-top">
        <span class="stat-ico-badge" style="background:rgba(236,72,153,0.16); color:#f472b6;">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><line x1="22" y1="2" x2="11" y2="13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/></svg>
        </span>
        <span class="stat-trend">${totals.triggered ? `${dmPct}%` : 'جاهز'}</span>
      </div>
      <div class="stat-label">رسائل الخاص المرسلة</div>
      <div class="stat-value" data-count="${totals.dmsSent}">0</div>
      <div class="stat-sub">فوري + من الطابور</div>
    </div>
    <div class="stat-card">
      <div class="stat-card-top">
        <span class="stat-ico-badge" style="background:rgba(34,197,94,0.16); color:#4ade80;">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M16 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="8.5" cy="7" r="4"/><polyline points="17 11 19 13 23 9"/></svg>
        </span>
        <span class="stat-trend">متصل · ${(state.accounts || []).filter(a => a.active !== false).length}</span>
      </div>
      <div class="stat-label">الحسابات المربوطة</div>
      <div class="stat-value" data-count="${state.accounts.length}">0</div>
      <div class="stat-sub">إنستجرام + فيسبوك</div>
    </div>
  `;
  document.querySelectorAll('#dashboardStats [data-count]').forEach(el => animateCountUp(el, el.dataset.count));

  document.getElementById('dashAutoList').innerHTML = autos.slice(0, 4).map(a => {
    const acc = getAccountById(a.accountId);
    const platIco = window.platformLogoSvg(acc?.platform || 'instagram', 14);
    const trigNode = a.flow?.nodes?.find(n => n.type === 'trigger');
    const isStory = (trigNode?.data?.channel || a.channel) === 'story_reply';
    const trigType = trigNode?.data?.triggerType || a.triggerType || 'any';
    const trigKws = trigNode?.data?.keywords || a.keywords || [];
    const trigLabel = trigType === 'any'
      ? (isStory ? 'أي رد على الستوري' : 'كل الكومنتات')
      : `كلمات: ${trigKws.slice(0, 3).join('، ')}`;
    return `
      <div class="mini-item" style="cursor:pointer;" onclick="openBuilder('${a.id}')">
        <div>
          <strong>${esc(a.name)}</strong>
          <small class="inline-plat-row">${platIco}<span class="handle-ltr">${esc(acc?.handle || '')}</span> · ${esc(trigLabel)}</small>
        </div>
        <span class="badge ${a.active ? 'badge-success' : 'badge-muted'}">${a.active ? 'شغّال' : 'متوقف'}</span>
      </div>
    `;
  }).join('') || '<div class="empty-state-sm">مفيش أوتوميشنز للحساب ده لسه</div>';

  document.getElementById('dashLogList').innerHTML = state.logs.slice(0, 6).map(l => `
    <div class="mini-item" style="cursor:pointer;" onclick="openLogDetailModal('${l.id}')">
      <div style="min-width:0;">
        <div style="display:flex; align-items:center; gap:7px;">
          <strong class="handle-ltr">@${esc(l.username)}</strong>
          <small style="color:var(--text-3); font-size:11px;">${esc(fmtInboxRelTime(l.timestamp))}</small>
        </div>
        <small dir="${detectTextDir(l.commentText)}">${formatInboxRichText(String(l.commentText || '').slice(0, 48))} ← ${esc(l.automationName)}</small>
      </div>
      <span class="badge ${l.status === 'success' ? 'badge-success' : l.status === 'error' ? 'badge-danger' : 'badge-muted'}">
        ${l.status === 'success' ? 'تم الرد' : l.status === 'error' ? 'خطأ' : 'متجاهل'}
      </span>
    </div>
  `).join('') || '<div class="empty-state-sm">مفيش عمليات متسجلة لسه</div>';

  // Render 7-Day Analytics Bar Chart
  const chartEl = document.getElementById('analyticsChart');
  const days = state.dailyStats || [];
  if (chartEl && days.length) {
    const maxVal = Math.max(10, ...days.map(d => Math.max(d.comments, d.dms, d.follows)));
    chartEl.innerHTML = days.map(d => {
      const hC = Math.round((d.comments / maxVal) * 120);
      const hD = Math.round((d.dms / maxVal) * 120);
      const hF = Math.round((d.follows / maxVal) * 120);
      return `
        <div class="chart-col">
          <div class="chart-tooltip">
            <strong>${esc(d.day)}</strong><br/>
            كومنتات: ${d.comments} · DM: ${d.dms} · فولو: ${d.follows}
          </div>
          <div class="chart-bars">
            <div class="cbar cbar-c" style="height:${hC}px"></div>
            <div class="cbar cbar-d" style="height:${hD}px"></div>
            <div class="cbar cbar-f" style="height:${hF}px"></div>
          </div>
          <span class="chart-day">${esc(d.day)}</span>
        </div>
      `;
    }).join('');
  }

  // Render Top Performing Media (#78)
  const topEl = document.getElementById('topMediaList');
  if (topEl) {
    const byMedia = {};
    autos.forEach(a => {
      const trigData = a.flow?.nodes?.find(n => n.type === 'trigger')?.data || {};
      const isStory = (trigData.channel || a.channel) === 'story_reply';
      const key = isStory ? `story:${trigData.storyId || a.storyId || 'story_all'}:${a.id}` : (a.postId || 'post_all');
      if (!byMedia[key]) {
        byMedia[key] = { key, count: 0, autoId: a.id, isStory, storyThumb: trigData.storyThumb || a.storyThumb || '', storyLabel: trigData.storyLabel || a.storyLabel || a.name, accountId: a.accountId, postId: a.postId || 'post_all' };
      }
      byMedia[key].count += (a.stats?.triggered || 0);
    });
    const ranked = Object.values(byMedia).sort((a, b) => b.count - a.count).slice(0, 4);
    topEl.innerHTML = ranked.map(item => {
      const post = item.isStory ? null : state.posts.find(p => p.id === item.postId);
      const acc = getAccountById(post?.accountId || item.accountId);
      const thumb = item.isStory ? item.storyThumb : (post?.coverUrl || '');
      const title = item.isStory ? (item.storyLabel || 'ستوري إنستجرام') : (post ? post.title : 'أحدث محتوى');
      const kindLbl = item.isStory ? 'ستوري' : (post?.type === 'carousel' ? 'كاروسيل' : post?.type === 'reel' ? 'ريل' : 'فيديو');
      return `
        <div class="mini-item" style="cursor:pointer;" onclick="${item.autoId ? `openBuilder('${item.autoId}')` : `switchView('automations')`}">
          <div style="display:flex; align-items:center; gap:10px; min-width:0; flex:1;">
            ${thumb ? `<img src="${esc(thumb)}" alt="" style="width:36px; height:44px; border-radius:7px; object-fit:cover; flex-shrink:0;" />` : ''}
            <div style="min-width:0; flex:1;">
              <strong style="display:block; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${esc(title)}</strong>
              <small class="inline-plat-row">${acc ? window.platformLogoSvg(acc.platform, 12) : ''}${kindLbl}</small>
            </div>
          </div>
          <span class="badge" style="flex-shrink:0;">${item.count} تفاعل</span>
        </div>
      `;
    }).join('') || '<div class="empty-state-sm">مفيش بيانات لسه</div>';
  }
}

function makeSparklineSvg(points = [2, 4, 3, 6, 5, 8, 10]) {
  const max = Math.max(1, ...points);
  const step = 100 / Math.max(1, points.length - 1);
  const pts = points.map((v, i) => `${(i * step).toFixed(1)},${(26 - (v / max) * 22).toFixed(1)}`).join(' ');
  return `<svg class="sparkline-svg" viewBox="0 0 100 28" preserveAspectRatio="none"><polyline fill="none" stroke="var(--primary)" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" points="${pts}"/></svg>`;
}

let autoAccountFilter = 'all';
let autoSortMode = localStorage.getItem('replyflow_auto_sort') || 'pinned_newest';
let autoViewMode = localStorage.getItem('replyflow_auto_view') || 'grid';

function renderAutomations() {
  const state = window.state;
  const baseAutos = getFilteredAutomations();

  // Populate inline account dropdown inside Automations toolbar
  const accSel = document.getElementById('autoAccountFilter');
  if (accSel) {
    const accountsList = (state.accounts || []).filter(a => selectedAccountFilter === 'all' || a.id === selectedAccountFilter);
    if (autoAccountFilter !== 'all' && !accountsList.some(a => a.id === autoAccountFilter)) autoAccountFilter = 'all';
    const optsHtml = `<option value="all" data-platform="all">كل الحسابات (${baseAutos.length})</option>` + accountsList.map(a => {
      const cnt = baseAutos.filter(x => x.accountId === a.id).length;
      return `<option value="${esc(a.id)}" data-platform="${a.platform === 'facebook' ? 'facebook' : 'instagram'}">${esc(a.handle)} (${cnt})</option>`;
    }).join('');
    if (accSel.dataset.optsKey !== optsHtml) {
      accSel.innerHTML = optsHtml;
      accSel.dataset.optsKey = optsHtml;
    }
    accSel.value = autoAccountFilter;
    if (!accSel.dataset.bound) {
      accSel.dataset.bound = '1';
      accSel.addEventListener('change', () => { autoAccountFilter = accSel.value || 'all'; renderAutomations(); });
    }
    window.enhanceSelect?.(accSel);
  }

  const sortSel = document.getElementById('autoSortSelect');
  if (sortSel) {
    sortSel.value = autoSortMode;
    if (!sortSel.dataset.bound) {
      sortSel.dataset.bound = '1';
      sortSel.addEventListener('change', () => {
        autoSortMode = sortSel.value || 'pinned_newest';
        localStorage.setItem('replyflow_auto_sort', autoSortMode);
        renderAutomations();
      });
    }
    window.enhanceSelect?.(sortSel);
  }

  const scoped = baseAutos.filter(a => autoAccountFilter === 'all' || a.accountId === autoAccountFilter);
  const cAll = scoped.length;
  const cActive = scoped.filter(a => a.active).length;
  const cPaused = cAll - cActive;
  const cPinned = scoped.filter(a => a.pinned).length;
  const totalTrig = scoped.reduce((s, a) => s + (a.stats?.triggered || 0), 0);
  const totalDms = scoped.reduce((s, a) => s + (a.stats?.dmsSent || 0), 0);

  // 1) KPI Strip
  const kpiEl = document.getElementById('autoKpiGrid');
  if (kpiEl) {
    kpiEl.innerHTML = `
      <button type="button" class="crm-kpi-card ${autoStatusFilter === 'all' ? 'active' : ''}" onclick="setAutoQuickStatus('all')">
        <span class="crm-kpi-lbl">إجمالي الأوتوميشنز</span>
        <strong class="crm-kpi-val">${cAll}</strong>
        <small>${cPinned > 0 ? `${cPinned} مثبت في الأعلى` : 'جاهز للإدارة'}</small>
      </button>
      <button type="button" class="crm-kpi-card ${autoStatusFilter === 'active' ? 'active' : ''}" onclick="setAutoQuickStatus('active')">
        <span class="crm-kpi-lbl">شغّال الآن</span>
        <strong class="crm-kpi-val is-ok">${cActive}</strong>
        <small>${cAll ? Math.round((cActive / cAll) * 100) : 0}% نشط</small>
      </button>
      <button type="button" class="crm-kpi-card ${autoStatusFilter === 'paused' ? 'active' : ''}" onclick="setAutoQuickStatus('paused')">
        <span class="crm-kpi-lbl">متوقف مؤقتًا</span>
        <strong class="crm-kpi-val">${cPaused}</strong>
        <small>محفوظ بدون حذف</small>
      </button>
      <div class="crm-kpi-card" style="cursor:default;">
        <span class="crm-kpi-lbl">إجمالي التفاعل</span>
        <strong class="crm-kpi-val">${totalTrig}</strong>
        <small>${totalDms} رسالة خاص اتبعتت</small>
      </div>
    `;
  }

  const setTxt = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };
  setTxt('autoCntAll', cAll);
  setTxt('autoCntActive', cActive);
  setTxt('autoCntPaused', cPaused);

  const toggleAllBtn = document.getElementById('autoToggleAllBtn');
  if (toggleAllBtn) {
    toggleAllBtn.style.display = scoped.length ? 'inline-flex' : 'none';
    toggleAllBtn.textContent = cActive > 0 ? 'إيقاف الكل' : 'تشغيل الكل';
    toggleAllBtn.dataset.mode = cActive > 0 ? 'pause' : 'resume';
  }

  const query = (document.getElementById('autoSearch')?.value || '').trim().toLowerCase();
  const clrBtn = document.getElementById('autoSearchClear');
  if (clrBtn) clrBtn.style.display = query ? 'grid' : 'none';

  const filtered = scoped.filter(a => {
    if (autoStatusFilter === 'active' && !a.active) return false;
    if (autoStatusFilter === 'paused' && a.active) return false;
    if (autoFolderFilter !== 'all' && (a.folder || 'عام') !== autoFolderFilter) return false;
    if (!query) return true;
    const pIds = Array.isArray(a.postIds) && a.postIds.length ? a.postIds : [a.postId];
    const pTitles = pIds.map(id => state.posts.find(p => p.id === id)?.title || '').join(' ').toLowerCase();
    return a.name.toLowerCase().includes(query)
      || pTitles.includes(query)
      || (a.keywords || []).some(k => k.toLowerCase().includes(query));
  }).sort((a, b) => {
    if (autoSortMode === 'triggered') return (b.stats?.triggered || 0) - (a.stats?.triggered || 0);
    if (autoSortMode === 'dms') return (b.stats?.dmsSent || 0) - (a.stats?.dmsSent || 0);
    if (autoSortMode === 'name') return String(a.name || '').localeCompare(String(b.name || ''), 'ar');
    if (autoSortMode === 'oldest') return (Date.parse(a.createdAt || 0) || 0) - (Date.parse(b.createdAt || 0) || 0);
    if (!!b.pinned !== !!a.pinned) return (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0);
    return (Date.parse(b.updatedAt || b.createdAt || 0) || 0) - (Date.parse(a.updatedAt || a.createdAt || 0) || 0);
  });

  const grid = document.getElementById('automationsList');
  grid.classList.toggle('list-view', autoViewMode === 'list');
  document.querySelectorAll('#autoViewToggle [data-aview]').forEach(b => b.classList.toggle('active', b.dataset.aview === autoViewMode));

  if (!filtered.length) {
    grid.innerHTML = `
      <div class="card" style="grid-column:1 / -1;">
        <div class="crm-empty-state">
          <strong>مفيش أوتوميشنز مطابقة للبحث</strong>
          <span>ابدأ أوتوميشن جديد في ثواني أو الغي الفلاتر عشان تشوف كل الأوتوميشنز.</span>
          <div style="display:flex; gap:8px; margin-top:8px;">
            <button type="button" class="btn btn-sm btn-primary" onclick="openBuilder(null)">+ أوتوميشن جديد</button>
            <button type="button" class="btn btn-sm btn-ghost" onclick="resetAutoFilters()">إلغاء الفلاتر</button>
          </div>
        </div>
      </div>`;
    return;
  }

  const cardsHtml = filtered.map(a => {
    const trigNode = a.flow?.nodes?.find(n => n.type === 'trigger');
    const isStory = (trigNode?.data?.channel || a.channel) === 'story_reply';
    const storyId = trigNode?.data?.storyId || a.storyId || 'story_all';
    const storyThumb = trigNode?.data?.storyThumb || a.storyThumb || '';
    const storyLabel = trigNode?.data?.storyLabel || a.storyLabel || '';
    const pIds = Array.isArray(a.postIds) && a.postIds.length ? a.postIds : [a.postId || 'post_all'];
    const post = state.posts.find(p => p.id === pIds[0]);
    const postSummary = isStory
      ? (storyId !== 'story_all' ? (storyLabel || 'ستوري محددة') : 'كل الستوريز النشطة تلقائيًا')
      : (pIds.length > 1
        ? `${post ? post.title : 'محتوى'} (+${pIds.length - 1})`
        : (post ? post.title : 'أحدث محتوى'));
    const acc = getAccountById(a.accountId);
    const trigType = trigNode?.data?.triggerType || a.triggerType || 'any';
    const trigKws = trigNode?.data?.keywords || a.keywords || [];
    const kws = trigType === 'any'
      ? `<span class="kw-pill is-any">${isStory ? 'أي رد على الستوري' : 'كل الكومنتات'}</span>`
      : trigKws.slice(0, 5).map(k => `<span class="kw-pill">${esc(k)}</span>`).join('') + (trigKws.length > 5 ? `<span class="kw-pill">+${trigKws.length - 5}</span>` : '');
    const nodeCount = (a.flow?.nodes || []).filter(n => n.type !== 'sticky_note').length;
    const hasFollowGate = !!(a.dmFlow?.followGate?.enabled || a.flow?.nodes?.some(n => n.type === 'follow_gate'));
    const hasOpening = !!(a.dmFlow?.opening?.enabled || a.flow?.nodes?.some(n => n.type === 'opening_dm'));
    const expiresAt = trigNode?.data?.expiresAt || a.expiresAt || '';
    const updatedRel = fmtInboxRelTime(a.updatedAt || a.createdAt);

    const flowSteps = [isStory ? 'ستوري' : 'كومنت'];
    if (hasOpening) flowSteps.push('START');
    if (hasFollowGate) flowSteps.push('فحص فولو');
    if (a.dmFlow?.enabled || a.flow?.nodes?.some(n => n.type === 'dm_message')) flowSteps.push('اللينك');
    const flowCrumbHtml = flowSteps.map((s, idx) =>
      `<span class="fb-step">${s}</span>${idx < flowSteps.length - 1 ? '<span class="fb-arrow">←</span>' : ''}`
    ).join('');

    const safeCover = safeHttpUrl(post?.coverUrl);
    const safeStoryThumb = safeHttpUrl(storyThumb);
    const thumbHtml = isStory
      ? (safeStoryThumb
        ? `<img src="${esc(safeStoryThumb)}" alt="" class="auto-card-thumb" />`
        : `<div class="auto-card-thumb auto-card-story-tile" title="ستوري إنستجرام"><svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><rect x="6" y="3" width="12" height="18" rx="3"/><line x1="9" y1="6.5" x2="15" y2="6.5"/><circle cx="12" cy="13" r="2.2"/></svg></div>`)
      : (safeCover ? `<img src="${esc(safeCover)}" alt="" class="auto-card-thumb" />` : '');

    return `
      <div class="auto-card ${a.active ? 'is-active' : 'is-paused'}" data-autoid="${a.id}">
        <div class="auto-card-top">
          <div class="auto-card-media-row">
            ${thumbHtml}
            <div style="min-width:0;">
              <div class="auto-title-row">
                <span class="auto-live-dot ${a.active ? 'on' : 'off'}"></span>
                <div class="auto-title">${esc(a.name)}</div>
              </div>
              <div class="auto-meta inline-plat-row">
                ${window.platformLogoSvg(acc?.platform || 'instagram', 13)}
                <span class="handle-ltr">${esc(acc?.handle || '')}</span>
                ${(a.folder && a.folder !== 'عام') ? `<span>·</span><span>${esc(a.folder)}</span>` : ''}
                ${updatedRel ? `<span>· ${esc(updatedRel)}</span>` : ''}
              </div>
              <div class="auto-post-sub">${esc(postSummary)}</div>
            </div>
          </div>
          <div style="display:flex; align-items:center; gap:6px; flex-shrink:0;">
            <button type="button" class="pin-btn ${a.pinned ? 'pinned' : ''}" onclick="togglePinAuto('${a.id}', ${!a.pinned})" title="${a.pinned ? 'إلغاء التثبيت' : 'تثبيت فوق'}">★</button>
            <label class="toggle-switch" title="${a.active ? 'إيقاف' : 'تفعيل'}">
              <input type="checkbox" ${a.active ? 'checked' : ''} onchange="toggleAutomation('${a.id}', this.checked)" />
              <span class="toggle-slider"></span>
            </label>
          </div>
        </div>

        <div class="auto-meta-chips">
          ${isStory ? '<span class="auto-feat-pill story">ستوري إنستجرام</span>' : ''}
          ${kws}
          ${hasFollowGate ? '<span class="auto-feat-pill fg">فحص فولو ذكي</span>' : ''}
          ${expiresAt ? `<span class="auto-feat-pill exp">ينتهي ${esc(expiresAt.slice(0, 10))}</span>` : ''}
        </div>

        <div class="flow-breadcrumb">${flowCrumbHtml}</div>

        <div class="auto-stats-bar">
          <div><strong>${a.stats?.triggered || 0}</strong>مرات التفعيل</div>
          ${isStory ? '' : `<div><strong>${a.stats?.publicReplies || 0}</strong>رد كومنت</div>`}
          <div><strong>${a.stats?.dmsSent || 0}</strong>رسائل خاص</div>
        </div>

        <div class="auto-card-actions">
          <button type="button" class="btn btn-sm btn-primary" data-rf-action="openBuilder" data-rf-val="${esc(a.id)}">تعديل النودز (${nodeCount})</button>
          <button type="button" class="btn btn-sm btn-ghost" data-rf-action="openLogsForAuto" data-rf-val="${esc(a.name)}">السجل</button>
          <button type="button" class="btn btn-sm btn-ghost" data-rf-action="openDuplicateModal" data-rf-val="${esc(a.id)}">نسخ</button>
          <button type="button" class="btn btn-sm btn-danger-ghost" data-rf-action="deleteAutomation" data-rf-val="${esc(a.id)}">حذف</button>
        </div>
      </div>
    `;
  }).join('');

  const addNewCard = autoViewMode === 'grid' ? `
    <button type="button" class="auto-add-card" onclick="openBuilder(null)">
      <span class="auto-add-ico">+</span>
      <strong>إنشاء أوتوميشن جديد</strong>
      <small>مضبوط تلقائيًا على أحدث ريل وكل الكومنتات</small>
    </button>
  ` : '';

  grid.innerHTML = cardsHtml + addNewCard;

  // Custom Right-Click Context Menu on Automation Cards!
  grid.querySelectorAll('.auto-card[data-autoid]').forEach(card => {
    card.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const id = card.dataset.autoid;
      const a = (window.state.automations || []).find(x => x.id === id);
      if (!a || !window.openContextMenu) return;
      window.openContextMenu(e.clientX, e.clientY, [
        { label: 'تعديل النودز', icon: 'edit', onClick: () => openBuilder(id) },
        { label: 'عرض سجل الأوتوميشن', icon: 'search', onClick: () => openLogsForAuto(a.name) },
        { label: 'نسخ على ريل تاني', icon: 'copy', onClick: () => openDuplicateModal(id) },
        { label: a.pinned ? 'إلغاء التثبيت' : 'تثبيت في الأعلى', icon: 'star', onClick: () => togglePinAuto(id, !a.pinned) },
        { label: a.active ? 'إيقاف مؤقت' : 'تفعيل الآن', icon: 'power', onClick: () => toggleAutomation(id, !a.active) },
        { sep: true },
        { label: 'حذف الأوتوميشن', icon: 'trash', danger: true, onClick: () => deleteAutomation(id) }
      ]);
    });
  });
}

window.setAutoQuickStatus = function (st) {
  autoStatusFilter = st;
  document.querySelectorAll('#autoStatusFilters .gfilter').forEach(b => b.classList.toggle('active', b.dataset.af === st));
  renderAutomations();
};
window.resetAutoFilters = function () {
  autoStatusFilter = 'all';
  autoFolderFilter = 'all';
  autoAccountFilter = 'all';
  const inp = document.getElementById('autoSearch');
  if (inp) inp.value = '';
  document.querySelectorAll('#autoStatusFilters .gfilter').forEach(b => b.classList.toggle('active', b.dataset.af === 'all'));
  document.querySelectorAll('#autoFolderFilters .gfilter').forEach(b => b.classList.toggle('active', b.dataset.ff === 'all'));
  renderAutomations();
};
window.openLogsForAuto = function (autoName) {
  logAutoFilter = autoName || 'all';
  logStatusFilter = 'all';
  switchView('logs');
  renderLogs();
};

window.togglePinAuto = async function (id, pinned) {
  await api(`/api/automations/${id}`, { method: 'PATCH', body: JSON.stringify({ pinned }) });
  await loadState();
};

window.toggleAutomation = async function (id, nextState) {
  await api(`/api/automations/${id}`, {
    method: 'PATCH',
    body: JSON.stringify({ active: nextState })
  });
  showToast(nextState ? 'تم تفعيل الأوتوميشن' : 'تم إيقاف الأوتوميشن مؤقتًا');
  await loadState();
};

window.deleteAutomation = async function (id) {
  const target = (window.state.automations || []).find(a => a.id === id);
  const ok = await confirmDialog(`متأكد إنك عايز تحذف "${target?.name || 'الأوتوميشن ده'}"؟`, 'حذف الأوتوميشن');
  if (!ok) return;
  lastDeletedAuto = target ? JSON.parse(JSON.stringify(target)) : null;
  await api(`/api/automations/${id}`, { method: 'DELETE' });
  await loadState();
  showToast('تم حذف الأوتوميشن', lastDeletedAuto ? async () => {
    const restore = { ...lastDeletedAuto };
    delete restore.id;
    await api('/api/automations', { method: 'POST', body: JSON.stringify(restore) });
    lastDeletedAuto = null;
    showToast('تم استرجاع الأوتوميشن ✓');
    await loadState();
  } : null);
};

/* --- FULL-WIDTH INSTAGRAM MEDIA GALLERY PICKER (MULTI-SELECT & NEWEST-FIRST) --- */
function getMediaTypeSvg(type) {
  if (type === 'trial_reel') return 'ريل · تريل';
  if (type === 'reel') return 'ريل';
  if (type === 'carousel') return 'كاروسيل';
  if (type === 'video') return 'فيسبوك';
  return 'ريل';
}

window.getActiveAccountFilter = () => selectedAccountFilter;

function getLatestPostIdForAccount(accountId) {
  const real = sortPostsNewestFirst(window.state.posts || []).filter(p => p.id !== 'post_all' && p.id !== 'post_next' && (!accountId || accountId === 'all' || p.accountId === accountId));
  return real[0]?.id || sortPostsNewestFirst(window.state.posts || []).find(p => p.id !== 'post_all' && p.id !== 'post_next')?.id || 'post_next';
}

function sortPostsNewestFirst(posts) {
  return [...(posts || [])].filter(p => p.id !== 'post_all').sort((a, b) => {
    // Newest real Reels/Carousels ALWAYS at top (#1), optional "Next Post" card at the bottom!
    const ra = a.id === 'post_next' ? 1 : 0;
    const rb = b.id === 'post_next' ? 1 : 0;
    if (ra !== rb) return ra - rb;
    const ta = a.timestamp ? Date.parse(a.timestamp) || 0 : 0;
    const tb = b.timestamp ? Date.parse(b.timestamp) || 0 : 0;
    if (tb !== ta) return tb - ta;
    const oa = typeof a.syncOrder === 'number' ? a.syncOrder : 999999;
    const ob = typeof b.syncOrder === 'number' ? b.syncOrder : 999999;
    if (oa !== ob) return oa - ob;
    return 0;
  });
}

function updateGalleryMultiFooter() {
  const footer = document.getElementById('galleryMultiFooter');
  if (!footer) return;
  if (!galleryContext.multi) {
    footer.style.display = 'none';
    return;
  }
  footer.style.display = 'flex';
  const ids = galleryContext.selectedIds || [];
  const cntEl = document.getElementById('galSelCount');
  const txtEl = document.getElementById('galSelText');
  const okBtn = document.getElementById('galConfirmSelBtn');
  if (cntEl) cntEl.textContent = ids.length;
  if (txtEl) {
    if (!ids.length) txtEl.textContent = 'اختر ريل أو أكتر من المعرض فوق...';
    else if (ids.includes('post_next')) txtEl.textContent = 'البوست / التريل ريل القادم تلقائيًا';
    else txtEl.textContent = ids.length === 1 ? 'تم اختيار 1 ريل / كاروسيل' : `تم اختيار ${ids.length} ريلز / كاروسيل مع بعض`;
  }
  if (okBtn) okBtn.disabled = ids.length === 0;
}

function renderMediaGalleryGrid() {
  const grid = document.getElementById('mediaGalleryGrid');
  if (!grid) return;
  const q = (document.getElementById('gallerySearchInput')?.value || '').trim().toLowerCase();
  const posts = sortPostsNewestFirst(window.state.posts || []).filter(p => {
    if (galleryContext.accountId && galleryContext.accountId !== 'all' && p.accountId !== 'all' && p.accountId !== galleryContext.accountId) return false;
    if (galleryContext.filter === 'reel') {
      // Show Trial Reels seamlessly inside normal Reels!
      if (p.type !== 'reel' && p.type !== 'trial_reel') return false;
    } else if (galleryContext.filter !== 'all' && p.type !== galleryContext.filter) {
      return false;
    }
    if (q && !(p.title || '').toLowerCase().includes(q) && !(p.caption || '').toLowerCase().includes(q)) return false;
    return true;
  });

  const selSet = new Set(galleryContext.multi ? (galleryContext.selectedIds || []) : [galleryContext.currentPostId]);

  grid.innerHTML = posts.map(p => {
    const active = selSet.has(p.id);
    const dateTag = p.timestamp ? new Date(p.timestamp).toLocaleDateString('ar-EG-u-nu-latn', { month: 'short', day: 'numeric' }) : '';
    return `
      <button type="button" class="gal-card ${active ? 'selected' : ''}" data-galpost="${p.id}">
        <div class="gal-poster">
          ${safeHttpUrl(p.coverUrl) ? `<img src="${esc(safeHttpUrl(p.coverUrl))}" alt="" />` : ''}
          <div class="gal-poster-overlay">
            <div class="gal-poster-top">
              <span class="gal-type-pill">${getMediaTypeSvg(p.type)}</span>
              ${active ? '<span class="gal-check-circle">✓</span>' : ''}
            </div>
            ${dateTag ? `<span class="gal-date-pill">${dateTag}</span>` : ''}
          </div>
        </div>
        <div class="gal-caption-box">
          <strong>${esc(p.title)}</strong>
          <small>${esc(p.caption || 'اضغط للاختيار')}</small>
        </div>
      </button>
    `;
  }).join('') || '<div class="empty-state-sm" style="grid-column:1/-1;">مفيش ريلز أو كاروسيل مطابقة للبحث</div>';

  grid.querySelectorAll('[data-galpost]').forEach(btn => {
    btn.onclick = () => {
      const id = btn.dataset.galpost;
      if (galleryContext.multi) {
        let sel = [...(galleryContext.selectedIds || [])];
        if (id === 'post_all' || id === 'post_next') {
          sel = [id];
        } else {
          sel = sel.filter(x => x !== 'post_all' && x !== 'post_next');
          if (sel.includes(id)) sel = sel.filter(x => x !== id);
          else sel.push(id);
        }
        galleryContext.selectedIds = sel;
        renderMediaGalleryGrid();
        updateGalleryMultiFooter();
      } else {
        document.getElementById('mediaGalleryModal').classList.remove('open');
        if (galleryContext.onSelect) galleryContext.onSelect(id);
      }
    };
  });

  updateGalleryMultiFooter();
}

window.openMediaGallery = function ({ accountId = 'all', currentPostId = '', selectedPostIds = null, multi = false, onSelect = null, onSelectMulti = null }) {
  const fallbackPid = getLatestPostIdForAccount(accountId);
  const rawInit = Array.isArray(selectedPostIds) && selectedPostIds.length
    ? [...selectedPostIds]
    : (currentPostId ? [currentPostId] : [fallbackPid]);
  const initIds = rawInit.filter(id => id && id !== 'post_all');
  galleryContext = { accountId, currentPostId: initIds[0] || fallbackPid, selectedIds: initIds.length ? initIds : [fallbackPid], multi: !!multi, filter: 'all', onSelect, onSelectMulti };
  document.querySelectorAll('#galleryFilters .gfilter').forEach(b => b.classList.toggle('active', b.dataset.gf === 'all'));
  const search = document.getElementById('gallerySearchInput');
  if (search) search.value = '';
  document.getElementById('galleryNewPostBox').style.display = 'none';
  renderMediaGalleryGrid();
  document.getElementById('mediaGalleryModal').classList.add('open');
};

/* --- DUPLICATE AUTOMATION ONTO ANOTHER VIDEO / CAROUSEL (VISUAL PICKER) --- */
function populateDuplicatePosts(accountId) {
  const posts = sortPostsNewestFirst(window.state.posts || []).filter(p => p.accountId === 'all' || p.accountId === accountId);
  if (!posts.some(p => p.id === selectedDupPostId)) {
    selectedDupPostId = posts[0]?.id || 'post_next';
  }
  const grid = document.getElementById('dupPostGrid');
  if (!grid) return;
  grid.innerHTML = posts.map(p => {
    const active = selectedDupPostId === p.id;
    const tLabel = p.type === 'reel' ? 'Reel' : p.type === 'carousel' ? 'Carousel' : p.type === 'video' ? 'Video' : 'الكل';
    return `
      <button type="button" class="media-pick-card ${active ? 'selected' : ''}" data-duppost="${p.id}">
        <div class="media-pick-img-wrap">
          ${safeHttpUrl(p.coverUrl) ? `<img src="${esc(safeHttpUrl(p.coverUrl))}" alt="" />` : `<div class="media-pick-fallback"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="2" y="4" width="20" height="16" rx="3"/><path d="m10 9 5 3-5 3z"/></svg></div>`}
          <span class="media-pick-badge">${tLabel}</span>
          ${active ? '<span class="media-pick-check">✓</span>' : ''}
        </div>
        <span class="media-pick-title">${esc(p.title)}</span>
      </button>
    `;
  }).join('');
  grid.querySelectorAll('[data-duppost]').forEach(btn => {
    btn.onclick = () => {
      selectedDupPostId = btn.dataset.duppost;
      document.getElementById('dupNewPostFields').style.display = 'none';
      populateDuplicatePosts(accountId);
    };
  });
}

window.openDuplicateModal = function (id) {
  const auto = window.state.automations.find(a => a.id === id);
  if (!auto) return;
  duplicatingAutoId = id;
  document.getElementById('dupName').value = `${auto.name} (نسخة)`;

  const accSel = document.getElementById('dupAccountId');
  accSel.innerHTML = window.state.accounts.map(a => `<option value="${a.id}" data-platform="${a.platform === 'facebook' ? 'facebook' : 'instagram'}">${esc(a.handle)}</option>`).join('');
  accSel.value = auto.accountId || window.state.accounts[0]?.id;

  selectedDupPostId = '';
  document.getElementById('dupNewPostFields').style.display = 'none';
  populateDuplicatePosts(accSel.value);
  document.getElementById('dupNewPostTitle').value = '';
  window.enhanceAllSelects?.(document.getElementById('duplicateModal'));
  document.getElementById('duplicateModal').classList.add('open');
};

/* --- VISUAL NODE BUILDER --- */
window.openBuilder = async function (id = null, presetChannel = 'comment') {
  if (document.body.classList.contains('builder-mode') && window.FlowBuilder?.hasUnsaved?.()) {
    const ok = await confirmDialog('عندك تعديلات لسه ما اتحفظتش — متأكد إنك عايز تفتح أوتوميشن تاني من غير حفظ؟', 'تعديلات غير محفوظة');
    if (!ok) return;
    window.FlowBuilder.markSaved?.();
  }
  editingAutoId = id;
  const auto = id ? window.state.automations.find(a => a.id === id) : null;
  const dft = window.RF_I18N?.defaults ? window.RF_I18N.defaults() : null;
  document.getElementById('bName').value = auto
    ? auto.name
    : (presetChannel === 'story_reply'
      ? (dft?.newStoryAutoName || 'رد تلقائي على الستوري')
      : (dft?.newAutoName || 'أوتوميشن جديد'));
  document.getElementById('bActive').checked = auto ? auto.active : true;
  const folderSel = document.getElementById('bFolder');
  if (folderSel) {
    const defFolder = auto?.folder || 'عام';
    folderSel.value = ['عروض', 'محتوى', 'عام'].includes(defFolder) ? defFolder : 'عام';
    window.enhanceSelect?.(folderSel);
  }
  const bLogs = document.getElementById('bOpenLogsBtn');
  const bDup = document.getElementById('bDuplicateBtn');
  if (bLogs) {
    bLogs.style.display = auto ? 'inline-flex' : 'none';
    bLogs.onclick = () => auto && openLogsForAuto(auto.name);
  }
  if (bDup) {
    bDup.style.display = auto ? 'inline-flex' : 'none';
    bDup.onclick = () => auto && openDuplicateModal(auto.id);
  }
  switchView('builder');
  window.FlowBuilder.loadFlow(auto, presetChannel);
};

let _isSavingBuilder = false;
async function saveBuilder() {
  if (_isSavingBuilder) return;
  const name = document.getElementById('bName').value.trim();
  if (!name) return showToast('اكتب اسم للأوتوميشن الأول', 'warn');

  const check = window.FlowBuilder?.validateFlow?.();
  if (check?.errors?.length) {
    const firstErr = check.errors[0];
    showToast(`في أخطاء لازم تتصلح قبل الحفظ: ${firstErr.msg}`, 'error');
    if (firstErr.nodeId) window.FlowBuilder?.focusNode?.(firstErr.nodeId);
    return;
  }

  const active = document.getElementById('bActive').checked;
  const folder = document.getElementById('bFolder')?.value || 'عام';
  const payload = window.FlowBuilder.exportPayload(name, active);
  payload.folder = folder;

  const saveBtn = document.getElementById('saveAutoBtn');
  _isSavingBuilder = true;
  if (saveBtn) saveBtn.disabled = true;
  try {
    if (editingAutoId) {
      await api(`/api/automations/${editingAutoId}`, { method: 'PUT', body: JSON.stringify(payload) });
      window.FlowBuilder.markSaved?.();
      showToast('تم حفظ الأوتوميشن بنجاح', 'success');
    } else {
      const created = await api('/api/automations', { method: 'POST', body: JSON.stringify(payload) });
      editingAutoId = created.id;
      window.FlowBuilder.markSaved?.();
      showToast('تم إنشاء الأوتوميشن الجديد', 'success');
    }
    await loadState();
  } catch (err) {
    showToast(err?.message || 'تعذر حفظ الأوتوميشن', 'error');
  } finally {
    _isSavingBuilder = false;
    if (saveBtn) saveBtn.disabled = false;
  }
}

/* --- LIVE SIMULATOR WITH SEGMENTED FOLLOWER SWITCH & TRACE --- */
function updateFollowBtnUI() {
  document.querySelectorAll('#simFollowSeg .sf-opt').forEach(btn => {
    btn.classList.toggle('active', String(simIsFollowing) === btn.dataset.follow);
  });
}

function addSimTrace(label) {
  const bar = document.getElementById('simTraceBar');
  if (!bar) return;
  const chip = document.createElement('span');
  chip.className = 'trace-chip';
  chip.textContent = label;
  bar.appendChild(chip);
}

function renderSimulatorPosts() {
  const strip = document.getElementById('simMediaStrip');
  if (!strip) return;
  const state = window.state;
  const selectable = sortPostsNewestFirst(state.posts).filter(p => p.id !== 'post_all' && p.id !== 'post_next' && (selectedAccountFilter === 'all' || p.accountId === selectedAccountFilter));
  if (!selectable.some(p => p.id === selectedSimPostId) && selectable.length) {
    selectedSimPostId = selectable[0].id;
  }
  if (strip) {
    strip.innerHTML = selectable.map(p => {
      const tLabel = p.type === 'reel' ? 'ريل' : p.type === 'carousel' ? 'كاروسيل' : 'فيديو';
      return `
      <button type="button" class="sim-media-pill ${selectedSimPostId === p.id ? 'selected' : ''}" data-simpost="${p.id}">
        <div class="sim-media-thumb-box">
          ${safeHttpUrl(p.coverUrl) ? `<img src="${esc(safeHttpUrl(p.coverUrl))}" alt="" />` : ''}
          <span class="sim-media-type-chip">${tLabel}</span>
        </div>
        <span>${esc(p.title)}</span>
      </button>
    `;
    }).join('');
    strip.querySelectorAll('[data-simpost]').forEach(btn => {
      btn.onclick = () => {
        selectedSimPostId = btn.dataset.simpost;
        renderSimulatorPosts();
      };
    });
  }
  updateSimPostPreview();
}

function updateSimPostPreview() {
  const state = window.state;
  const post = state.posts.find(p => p.id === selectedSimPostId) || state.posts[1] || state.posts[0];
  if (!post) return;
  const acc = getAccountById(post.accountId) || state.accounts[0];
  const ownerHandleEl = document.getElementById('simDmOwnerHandle');
  if (ownerHandleEl && acc) ownerHandleEl.textContent = acc.handle;
  const typeLabel = post.type === 'reel' ? 'Reel' : post.type === 'carousel' ? 'Carousel' : 'Video';
  const initial = ((acc?.handle || 'R').replace(/^@/, '')[0] || 'R').toUpperCase();
  const simPrevEl = document.getElementById('simPostPreview');
  if (!simPrevEl) return;
  simPrevEl.innerHTML = `
    <div class="ig-post-card">
      <div class="ig-post-head">
        <div class="ig-post-author">
          <span class="ig-story-ring"><span>${esc(initial)}</span></span>
          <div>
            <strong class="handle-ltr">${esc(acc?.handle || '@your_account')}</strong>
            <small>${esc(acc?.name || 'إنستجرام')} · ${typeLabel}</small>
          </div>
        </div>
        <span class="media-type-tag">${typeLabel}</span>
      </div>
      <div class="ig-post-media">
        ${safeHttpUrl(post.coverUrl) ? `<img src="${esc(safeHttpUrl(post.coverUrl))}" alt="" />` : ''}
        <div class="ig-post-media-ov">
          <strong>${esc(post.title)}</strong>
        </div>
      </div>
      <div class="ig-post-actions">
        <div class="ig-post-actions-right">
          <button type="button" class="ig-act-btn" onclick="this.classList.toggle('liked')" title="إعجاب">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/></svg>
          </button>
          <button type="button" class="ig-act-btn" onclick="document.getElementById('simCommentInput')?.focus()" title="كومنت">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"/></svg>
          </button>
          <button type="button" class="ig-act-btn" title="مشاركة">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="22" y1="2" x2="11" y2="13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/></svg>
          </button>
        </div>
        <button type="button" class="ig-act-btn" onclick="this.classList.toggle('saved')" title="حفظ">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"/></svg>
        </button>
      </div>
      <div class="ig-post-caption">
        <strong class="handle-ltr">${esc(acc?.handle || '@your_account')}</strong>
        <span>${esc(post.caption)}</span>
      </div>
    </div>
  `;
}

function showSimTypingIndicator(feed) {
  const el = document.createElement('div');
  el.className = 'typing-bubble';
  el.innerHTML = '<span></span><span></span><span></span>';
  feed.appendChild(el);
  feed.scrollTop = feed.scrollHeight;
  return el;
}

function appendSimDmNote(text) {
  const feed = document.getElementById('simDmFeed');
  if (feed.querySelector('.empty-state-sm')) feed.innerHTML = '';
  const note = document.createElement('div');
  note.className = 'sim-system-note';
  note.textContent = text;
  feed.appendChild(note);
  feed.scrollTop = feed.scrollHeight;
}

function appendSimDmBubble(dm, username) {
  const feed = document.getElementById('simDmFeed');
  if (feed.querySelector('.empty-state-sm')) feed.innerHTML = '';

  const div = document.createElement('div');
  div.className = 'ig-bubble bot';
  div.innerHTML = `<div>${esc(dm.text)}</div>`;

  (dm.buttons || []).forEach(btn => {
    if (btn.type === 'url') {
      const a = document.createElement('a');
      a.className = 'ig-dm-btn';
      a.href = btn.value || '#';
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.textContent = btn.label;
      div.appendChild(a);
    } else {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'ig-dm-btn';
      b.textContent = btn.label;
      b.onclick = async () => {
        const userBubble = document.createElement('div');
        userBubble.className = 'ig-bubble user';
        userBubble.textContent = btn.label;
        feed.appendChild(userBubble);
        feed.scrollTop = feed.scrollHeight;

        const res = await api('/api/simulate/button', {
          method: 'POST',
          body: JSON.stringify({ username, payload: btn.payload, isFollower: simIsFollowing })
        });
        if (res.dm) {
          if (res.dm.stage !== 'follow_retry') b.disabled = true;
          setTimeout(() => {
            if (btn.payload?.startsWith('START_FLOW::')) {
              if (res.dm.stage === 'follow_gate') {
                appendSimDmNote('🔒 المستخدم لسه مش عامل فولو ← ظهرله طلب الفولو');
              } else if (res.dm.stage === 'main_dm') {
                appendSimDmNote('✅ المستخدم عامل فولو أساسًا ← تم تخطي طلب الفولو وإرسال اللينك فورًا!');
              }
            }
            appendSimDmBubble(res.dm, username);
            loadState();
          }, 350);
        }
      };
      div.appendChild(b);
    }
  });

  feed.appendChild(div);
  requestAnimationFrame(() => { feed.scrollTop = feed.scrollHeight; });

  // Render any chained extra DM messages (DM 2 -> Delay -> DM 3) sequentially!
  if (Array.isArray(dm.extraMessages) && dm.extraMessages.length) {
    let cumDelay = 0;
    dm.extraMessages.forEach(extra => {
      cumDelay += Math.min(2500, Math.max(450, (extra.delaySec || 0) * 500));
      setTimeout(() => appendSimDmBubble({ ...extra, extraMessages: [] }, username), cumDelay);
    });
  }
}

async function runSimComment(commentText) {
  const username = document.getElementById('simUsername')?.value?.trim() || 'youssef_99';
  const postId = selectedSimPostId;
  const post = window.state.posts.find(p => p.id === postId);
  const acc = getAccountById(post?.accountId) || window.state.accounts[0];
  const cFeed = document.getElementById('simCommentsFeed');
  if (cFeed.querySelector('.empty-state-sm')) cFeed.innerHTML = '';

  const userEl = document.createElement('div');
  userEl.className = 'ig-comment-item';
  userEl.innerHTML = `
    <div class="ig-avatar">${esc(username[0] || 'U').toUpperCase()}</div>
    <div class="ig-comment-body">
      <strong class="handle-ltr">@${esc(username)}</strong>
      <p>${esc(commentText)}</p>
      <small>الآن · كومنت · ${simIsFollowing ? 'متابع' : 'غير متابع'}</small>
    </div>
  `;
  cFeed.appendChild(userEl);
  cFeed.scrollTop = cFeed.scrollHeight;

  const result = await api('/api/simulate/comment', {
    method: 'POST',
    body: JSON.stringify({ channel: 'comment', username, commentText, postId, isFollower: simIsFollowing })
  });

  const statusBadge = document.getElementById('simDmStatus');

  if (!result.matched) {
    const note = document.createElement('div');
    note.className = 'sim-system-note';
    note.textContent = `ℹ️ ${result.reason}`;
    cFeed.appendChild(note);
    statusBadge.textContent = 'لم يطابق أي قاعدة';
    await loadState();
    return;
  }

  statusBadge.textContent = result.waitingForFollow
    ? `🔒 طلب فولو أولاً · ${result.automation.name}`
    : `⚡ اشتغل: ${result.automation.name}`;

  const dmFeed = document.getElementById('simDmFeed');
  const typingEl = result.dm ? showSimTypingIndicator(dmFeed) : null;
  const delayMs = Math.min(Math.max(550, (result.automation.delaySec || 1) * 450), 1300);

  setTimeout(() => {
    if (typingEl) typingEl.remove();
    if (result.publicReply) {
      const repEl = document.createElement('div');
      repEl.className = 'ig-comment-item ig-reply';
      repEl.innerHTML = `
        <div class="ig-avatar owner">⚡</div>
        <div class="ig-comment-body">
          <strong class="handle-ltr">${esc(acc?.handle || '@your_account')}</strong>
          <p>${esc(result.publicReply)}</p>
          <small>رد تلقائي · ${esc(result.automation.name)}</small>
        </div>
      `;
      cFeed.appendChild(repEl);
      cFeed.scrollTop = cFeed.scrollHeight;
    }

    if (result.dm) {
      appendSimDmBubble(result.dm, username);
      if (result.waitingForFollow) {
        appendSimDmNote('🔒 في انتظار إن المستخدم يضغط "اعمل فولو للحساب" فوق عشان اللينك يتبعت أوتوماتيك...');
      }
    }

    loadState();
  }, delayMs);
}

/* --- UNIFIED LIVE INBOX (#75 + #26) --- */
let inboxFilterMode = 'all';
let inboxSortMode = localStorage.getItem('replyflow_inbox_sort') || 'newest';
let inboxAccountTab = 'all';
let inboxChatSearchQuery = '';

function isThreadWaitingReply(t) {
  const msgs = t.messages || [];
  return msgs.length > 0 && msgs[msgs.length - 1]?.from === 'user';
}

function getThreadLastTs(t) {
  const msgs = t.messages || [];
  const lastAt = msgs[msgs.length - 1]?.at || t.updatedAt || '';
  const ts = Date.parse(lastAt);
  return Number.isFinite(ts) ? ts : 0;
}

function fmtInboxTime(iso) {
  if (!iso) return '';
  try {
    return new Date(iso).toLocaleTimeString('ar-EG-u-nu-latn', { hour: '2-digit', minute: '2-digit' });
  } catch { return ''; }
}

function fmtInboxRelTime(iso) {
  if (!iso) return '';
  try {
    const d = new Date(iso);
    const diffMs = Date.now() - d.getTime();
    if (diffMs < 60000) return 'الآن';
    if (diffMs < 3600000) return `منذ ${Math.floor(diffMs / 60000)} د`;
    const today = new Date();
    if (d.toDateString() === today.toDateString()) {
      return d.toLocaleTimeString('ar-EG-u-nu-latn', { hour: '2-digit', minute: '2-digit' });
    }
    const yest = new Date(Date.now() - 86400000);
    if (d.toDateString() === yest.toDateString()) return 'أمس';
    return d.toLocaleDateString('ar-EG-u-nu-latn', { day: 'numeric', month: 'short' });
  } catch { return ''; }
}

function fmtInboxDay(iso) {
  if (!iso) return '';
  try {
    const d = new Date(iso);
    const today = new Date();
    if (d.toDateString() === today.toDateString()) return 'اليوم';
    const yest = new Date(Date.now() - 86400000);
    if (d.toDateString() === yest.toDateString()) return 'أمس';
    return d.toLocaleDateString('ar-EG-u-nu-latn', { day: 'numeric', month: 'short' });
  } catch { return ''; }
}

function detectTextDir(raw) {
  const s = String(raw || '');
  return /[\u0600-\u06FF]/.test(s) ? 'rtl' : 'ltr';
}

function formatInboxRichText(raw, highlightQ = '') {
  // Isolate every URL, @handle, and English phrase in <bdi dir="ltr"> so mixed Arabic+English NEVER reverses!
  const text = String(raw || '');
  const applyHighlight = (escaped) => {
    if (!highlightQ) return escaped;
    const escQ = esc(highlightQ).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    try {
      return escaped.replace(new RegExp(`(${escQ})`, 'gi'), '<mark class="inbox-mark">$1</mark>');
    } catch { return escaped; }
  };
  const latinRe = /(https?:\/\/[^\s]+|@[A-Za-z0-9._-]+|[A-Za-z][A-Za-z0-9._+-]*(?:[ \t]+[A-Za-z][A-Za-z0-9._+-]*)*)/g;
  return text.split('\n').map(line => {
    let out = '';
    let lastIdx = 0;
    let m;
    latinRe.lastIndex = 0;
    while ((m = latinRe.exec(line)) !== null) {
      if (m.index > lastIdx) {
        out += applyHighlight(esc(line.slice(lastIdx, m.index)));
      }
      out += `<bdi dir="ltr">${applyHighlight(esc(m[0]))}</bdi>`;
      lastIdx = m.index + m[0].length;
    }
    if (lastIdx < line.length) {
      out += applyHighlight(esc(line.slice(lastIdx)));
    }
    return out;
  }).join('\n');
}

function sortInboxThreads(list) {
  const arr = [...list];
  arr.sort((a, b) => {
    // Pinned threads always stay on top
    if (!!a.pinned !== !!b.pinned) return a.pinned ? -1 : 1;
    if (inboxSortMode === 'waiting') {
      const aw = isThreadWaitingReply(a);
      const bw = isThreadWaitingReply(b);
      if (aw !== bw) return aw ? -1 : 1;
      return getThreadLastTs(b) - getThreadLastTs(a);
    }
    if (inboxSortMode === 'unread') {
      if (!!a.unread !== !!b.unread) return a.unread ? -1 : 1;
      return getThreadLastTs(b) - getThreadLastTs(a);
    }
    if (inboxSortMode === 'most_msgs') {
      const diff = (b.messages?.length || 0) - (a.messages?.length || 0);
      return diff !== 0 ? diff : (getThreadLastTs(b) - getThreadLastTs(a));
    }
    if (inboxSortMode === 'oldest') {
      return getThreadLastTs(a) - getThreadLastTs(b);
    }
    if (inboxSortMode === 'name') {
      return String(a.username || '').localeCompare(String(b.username || ''), 'en', { sensitivity: 'base' });
    }
    // Default: newest interaction first
    return getThreadLastTs(b) - getThreadLastTs(a);
  });
  return arr;
}

function renderInbox() {
  const baseThreads = (window.state.inbox || []).filter(t => selectedAccountFilter === 'all' || t.accountId === selectedAccountFilter);

  // Account dropdown inside Messages sidebar (show ALL connected accounts, including those with 0 chats)
  const accSel = document.getElementById('inboxAccSelect');
  if (accSel) {
    const accountsList = (window.state.accounts || []).filter(a => selectedAccountFilter === 'all' || a.id === selectedAccountFilter);
    const accIds = accountsList.map(a => a.id);
    if (inboxAccountTab !== 'all' && !accIds.includes(inboxAccountTab)) inboxAccountTab = 'all';
    const optsHtml = `<option value="all" data-platform="all">كل الحسابات (${baseThreads.length})</option>` + accountsList.map(a => {
      const cnt = baseThreads.filter(t => t.accountId === a.id).length;
      const lbl = a.handle || a.name || a.id;
      return `<option value="${esc(a.id)}" data-platform="${a.platform === 'facebook' ? 'facebook' : 'instagram'}">${esc(lbl)} (${cnt})</option>`;
    }).join('');
    if (accSel.dataset.optsKey !== optsHtml) {
      accSel.innerHTML = optsHtml;
      accSel.dataset.optsKey = optsHtml;
    }
    accSel.value = inboxAccountTab;
    if (!accSel.dataset.bound) {
      accSel.dataset.bound = '1';
      accSel.addEventListener('change', () => { inboxAccountTab = accSel.value || 'all'; renderInbox(); });
    }
    window.enhanceSelect?.(accSel);
  }
  const sortSel = document.getElementById('inboxSortSelect');
  if (sortSel) {
    sortSel.value = inboxSortMode;
    if (!sortSel.dataset.bound) {
      sortSel.dataset.bound = '1';
      sortSel.addEventListener('change', () => {
        inboxSortMode = sortSel.value || 'newest';
        localStorage.setItem('replyflow_inbox_sort', inboxSortMode);
        renderInbox();
      });
    }
    window.enhanceSelect?.(sortSel);
  }

  const allThreads = baseThreads.filter(t => inboxAccountTab === 'all' || t.accountId === inboxAccountTab);
  const unreadTotal = (window.state.inbox || []).filter(t => t.unread).length;
  const badge = document.getElementById('navInboxCount');
  if (badge) badge.textContent = unreadTotal > 0 ? unreadTotal : (window.state.inbox || []).length;
  const totalPill = document.getElementById('inboxTotalPill');
  if (totalPill) totalPill.textContent = allThreads.length;

  // Update filter tab counts
  const cAll = document.getElementById('inboxCntAll');
  const cWait = document.getElementById('inboxCntWaiting');
  const cMan = document.getElementById('inboxCntManual');
  const cPin = document.getElementById('inboxCntPinned');
  if (cAll) cAll.textContent = allThreads.length;
  if (cWait) cWait.textContent = allThreads.filter(isThreadWaitingReply).length;
  if (cMan) cMan.textContent = allThreads.filter(t => !!t.pausedBot).length;
  if (cPin) cPin.textContent = allThreads.filter(t => !!t.pinned).length;

  const listEl = document.getElementById('inboxThreadsList');
  if (!listEl) return;

  const searchInp = document.getElementById('inboxSearchInput');
  const searchClear = document.getElementById('inboxSearchClear');
  if (searchInp && !searchInp.dataset.bound) {
    searchInp.dataset.bound = '1';
    searchInp.addEventListener('input', renderInbox);
  }
  if (searchClear && !searchClear.dataset.bound) {
    searchClear.dataset.bound = '1';
    searchClear.onclick = () => {
      if (searchInp) searchInp.value = '';
      renderInbox();
    };
  }
  if (searchClear) searchClear.style.display = (searchInp?.value || '').trim() ? 'grid' : 'none';

  const sortPills = null;
  if (sortPills) {
    sortPills.dataset.bound = '1';
    sortPills.querySelectorAll('.inbox-sort-chip').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.isort === inboxSortMode);
      btn.onclick = () => {
        inboxSortMode = btn.dataset.isort || 'newest';
        localStorage.setItem('replyflow_inbox_sort', inboxSortMode);
        sortPills.querySelectorAll('.inbox-sort-chip').forEach(b => b.classList.toggle('active', b === btn));
        renderInbox();
      };
    });
  }

  const filterRow = document.getElementById('inboxFilterRow');
  if (filterRow && !filterRow.dataset.bound) {
    filterRow.dataset.bound = '1';
    filterRow.querySelectorAll('.inbox-ftab').forEach(btn => {
      btn.onclick = () => {
        inboxFilterMode = btn.dataset.ifilter || 'all';
        filterRow.querySelectorAll('.inbox-ftab').forEach(b => b.classList.toggle('active', b === btn));
        renderInbox();
      };
    });
  }

  const q = (searchInp?.value || '').trim().toLowerCase();
  const filtered = allThreads.filter(t => {
    if (inboxFilterMode === 'waiting' && !isThreadWaitingReply(t)) return false;
    if (inboxFilterMode === 'manual' && !t.pausedBot) return false;
    if (inboxFilterMode === 'pinned' && !t.pinned) return false;
    if (q) {
      const lastTxt = (t.messages || []).map(m => m.text).join(' ').toLowerCase();
      if (!(t.username || '').toLowerCase().includes(q) && !lastTxt.includes(q)) return false;
    }
    return true;
  });

  const threads = sortInboxThreads(filtered);

  if ((!activeInboxThreadId || !threads.some(t => t.id === activeInboxThreadId)) && threads.length) {
    activeInboxThreadId = threads[0].id;
  }

  const palette = [
    'linear-gradient(135deg, #7c3aed, #ec4899)',
    'linear-gradient(135deg, #6366f1, #a855f7)',
    'linear-gradient(135deg, #db2777, #f43f5e)',
    'linear-gradient(135deg, #8b5cf6, #3b82f6)',
    'linear-gradient(135deg, #c026d3, #f97316)'
  ];
  const colorForUser = (name) => {
    let h = 0;
    for (const ch of String(name || 'u')) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    return palette[h % palette.length];
  };

  listEl.innerHTML = threads.map((t) => {
    const msgs = t.messages || [];
    const lastMsg = msgs[msgs.length - 1];
    const previewPrefix = lastMsg?.from === 'agent' ? 'أنت: ' : lastMsg?.from === 'bot' ? 'البوت: ' : '';
    const cleanPrev = String(lastMsg?.text || '').replace(/^(كومنت|زر):\s*/, '').replace(/\s+/g, ' ').slice(0, 52);
    const timeStr = fmtInboxRelTime(lastMsg?.at || t.updatedAt);
    const acc = getAccountById(t.accountId);
    const isUnread = !!t.unread && t.id !== activeInboxThreadId;
    return `
      <button type="button" class="inbox-row ${t.id === activeInboxThreadId ? 'active' : ''} ${isUnread ? 'is-unread' : ''}" onclick="selectInboxThread('${t.id}')">
        <span class="inbox-av" style="background:${colorForUser(t.username)}">
          ${esc((t.username || 'U')[0].toUpperCase())}
          <span class="inbox-plat-wrap">${window.platformLogoSvg(t.platform === 'facebook' ? 'facebook' : 'instagram', 14)}</span>
        </span>
        <div class="inbox-row-body">
          <div class="inbox-row-top">
            <span class="inbox-row-name-wrap">
              ${t.pinned ? `<span class="inbox-pin-mark" title="محادثة مثبّتة">${PIN_MINI_SVG}</span>` : ''}
              <strong class="handle-ltr">@${esc(t.username)}</strong>
            </span>
            <span class="inbox-row-time">${isUnread ? '<i class="inbox-unread-dot"></i>' : ''}${esc(timeStr)}</span>
          </div>
          <div class="inbox-row-preview" dir="${detectTextDir(previewPrefix + cleanPrev)}">${formatInboxRichText(previewPrefix + cleanPrev)}</div>
          <div class="inbox-row-foot">
            <div class="inbox-row-badges">
              ${t.pausedBot ? '<span class="inbox-status-chip manual">يدوي</span>' : ''}
              <span class="inbox-count-mini" title="عدد الرسائل">${msgs.length} رسالة</span>
            </div>
            ${acc && inboxAccountTab === 'all' ? `<span class="inbox-acc-tag handle-ltr">${esc(acc.handle)}</span>` : ''}
          </div>
        </div>
      </button>
    `;
  }).join('') || '<div class="empty-state-sm" style="padding:28px 16px;">مفيش محادثات مطابقة</div>';

  const active = threads.find(t => t.id === activeInboxThreadId) || allThreads.find(t => t.id === activeInboxThreadId);
  const feed = document.getElementById('inboxMessagesFeed');
  const compArea = document.getElementById('inboxComposerArea');
  const actionsWrap = document.getElementById('inboxChatActions');
  const avEl = document.getElementById('inboxActiveAvatar');
  const profEl = document.getElementById('inboxProfileLink');
  const follPill = document.getElementById('inboxFollowerPill');
  const msgCntPill = document.getElementById('inboxMsgCountPill');
  const pinBtn = document.getElementById('inboxPinBtn');
  const crmBtn = document.getElementById('inboxCrmBtn');

  if (!active) {
    if (compArea) compArea.style.display = 'none';
    if (actionsWrap) actionsWrap.style.display = 'none';
    if (profEl) profEl.style.display = 'none';
    if (follPill) follPill.style.display = 'none';
    if (msgCntPill) msgCntPill.style.display = 'none';
    return;
  }

  const acc = getAccountById(active.accountId);
  const crmContact = (window.state.contacts || []).find(c => String(c.username || '').toLowerCase() === String(active.username || '').toLowerCase());
  const isFoll = active.isFollower === true || crmContact?.isFollower === true;

  document.getElementById('inboxActiveUser').textContent = `@${active.username}`;
  document.getElementById('inboxActiveMeta').innerHTML = `
    <span class="inbox-live-dot ${active.pausedBot ? 'manual' : 'bot'}"></span>
    ${active.pausedBot ? 'الرد اليدوي شغّال' : 'البوت شغّال'}
    ${acc ? ` · <span class="inline-plat-row">${window.platformLogoSvg(acc.platform || active.platform, 13)}<span class="handle-ltr">${esc(acc.handle)}</span></span>` : ''}
    ${active.senderId ? ' · <span class="inbox-live-tag">متصل مباشر</span>' : ''}
  `;
  if (avEl) {
    avEl.textContent = (active.username || 'U')[0].toUpperCase();
    avEl.style.background = colorForUser(active.username);
  }
  if (follPill) follPill.style.display = isFoll ? 'inline-flex' : 'none';
  if (msgCntPill) {
    const cnt = (active.messages || []).length;
    msgCntPill.textContent = `${cnt} رسالة`;
    msgCntPill.style.display = 'inline-flex';
  }
  if (profEl) {
    profEl.style.display = 'inline-flex';
    profEl.href = active.platform === 'facebook'
      ? `https://www.facebook.com/`
      : `https://www.instagram.com/${encodeURIComponent(active.username)}/`;
  }
  if (actionsWrap) actionsWrap.style.display = 'flex';
  if (pinBtn) {
    pinBtn.classList.toggle('is-active', !!active.pinned);
    pinBtn.title = active.pinned ? 'إلغاء تثبيت المحادثة' : 'تثبيت المحادثة بالأعلى';
  }
  if (crmBtn) {
    crmBtn.style.display = crmContact ? 'grid' : 'none';
    crmBtn.dataset.cid = crmContact?.id || '';
  }
  document.getElementById('inboxPauseBotToggle').checked = !!active.pausedBot;
  if (compArea) compArea.style.display = 'flex';

  const chatQ = inboxChatSearchQuery.trim();
  const chatQLower = chatQ.toLowerCase();
  const msgs = active.messages || [];
  let matchCount = 0;
  let lastDay = '';

  const itemsHtml = msgs.map((m, idx) => {
    const dayLbl = fmtInboxDay(m.at);
    const showDay = !!(dayLbl && dayLbl !== lastDay);
    const dayDivider = showDay ? `<div class="inbox-day-pill" dir="rtl">${esc(dayLbl)}</div>` : '';
    if (dayLbl) lastDay = dayLbl;

    const prev = msgs[idx - 1];
    const next = msgs[idx + 1];
    const samePrev = !showDay && prev && prev.from === m.from && (Math.abs(Date.parse(m.at || 0) - Date.parse(prev.at || 0)) < 240000);
    const sameNext = next && next.from === m.from && fmtInboxDay(next.at) === dayLbl && (Math.abs(Date.parse(next.at || 0) - Date.parse(m.at || 0)) < 240000);

    const isUser = m.from === 'user';
    const rawStr = String(m.text || '');
    const isComment = isUser && rawStr.startsWith('كومنت:');
    const isBtnTap = isUser && rawStr.startsWith('زر:');
    const displayBody = isComment
      ? rawStr.replace(/^كومنت:\s*/, '')
      : isBtnTap
        ? rawStr.replace(/^زر:\s*/, '')
        : rawStr;

    const isMatch = chatQLower && displayBody.toLowerCase().includes(chatQLower);
    if (isMatch) matchCount += 1;

    const senderHtml = isUser
      ? `<bdi dir="ltr">@${esc(active.username)}</bdi>`
      : esc(m.from === 'agent' ? (m.liveSent ? 'أنت · أُرسل مباشر ✓' : 'أنت · رد يدوي') : 'البوت');
    const tStr = fmtInboxTime(m.at);
    const bodyDir = detectTextDir(displayBody);
    const badgeHtml = isComment
      ? '<span class="inbox-kind-badge comment">كومنت على بوست</span>'
      : isBtnTap
        ? '<span class="inbox-kind-badge tap">ضغط زر</span>'
        : '';

    const bubbleClass = [
      'inbox-bubble',
      isUser ? 'bubble-in' : (m.from === 'agent' ? 'bubble-agent' : 'bubble-out'),
      isBtnTap ? 'bubble-tap' : '',
      isMatch ? 'is-search-hit' : ''
    ].filter(Boolean).join(' ');

    const rowClass = [
      'inbox-msg-row',
      isUser ? 'from-user' : 'from-bot',
      samePrev ? 'grouped-top' : '',
      sameNext ? 'grouped-bot' : ''
    ].filter(Boolean).join(' ');

    return `${dayDivider}<div class="${rowClass}">${isUser ? (sameNext ? '<span class="inbox-msg-av-spacer"></span>' : `<span class="inbox-msg-av" style="background:${colorForUser(active.username)}">${esc((active.username || 'U')[0].toUpperCase())}</span>`) : ''}<div class="inbox-msg-col"><div class="inbox-bubble-wrap"><div class="${bubbleClass}" dir="${bodyDir}">${badgeHtml}<div class="inbox-bubble-text" dir="${bodyDir}">${formatInboxRichText(displayBody, chatQ)}</div></div><button type="button" class="inbox-copy-mini" title="نسخ الرسالة" data-rf-action="copyRawText" data-rf-val="${esc(displayBody)}">نسخ</button></div>${!sameNext ? `<div class="inbox-msg-meta" dir="rtl"><span>${senderHtml}</span>${tStr ? `<span>· ${esc(tStr)}</span>` : ''}</div>` : ''}</div></div>`;
  }).join('');

  const scCount = document.getElementById('inboxChatSearchCount');
  if (scCount) {
    scCount.textContent = chatQ ? (matchCount ? `${matchCount} نتيجة` : 'لا توجد نتائج') : '';
  }

  feed.innerHTML = itemsHtml || '<div class="empty-state-sm" dir="rtl">لا توجد رسائل في هذه المحادثة بعد</div>';
  requestAnimationFrame(() => {
    if (chatQ) {
      const hit = feed.querySelector('.is-search-hit');
      if (hit) { hit.scrollIntoView({ behavior: 'smooth', block: 'center' }); return; }
    }
    feed.scrollTop = feed.scrollHeight;
  });
}

window.selectInboxThread = function (id) {
  activeInboxThreadId = id;
  const thr = (window.state.inbox || []).find(t => t.id === id);
  if (thr && thr.unread) {
    thr.unread = false;
    api(`/api/inbox/${id}`, { method: 'PATCH', body: JSON.stringify({ unread: false }) }).catch(() => {});
  }
  renderInbox();
};

/* --- MINI LINK HUB (#42) WITH LIVE PHONE PREVIEW --- */
function renderHubPhonePreview() {
  const el = document.getElementById('hubLivePhonePreview');
  if (!el) return;
  const title = document.getElementById('hubTitle')?.value.trim() || 'روابطي';
  const bio = document.getElementById('hubBio')?.value.trim() || '';
  const slug = (document.getElementById('hubSlug')?.value.trim() || 'links').toLowerCase();
  const base = (window.state.settings?.publicBaseUrl || window.location.origin).replace(/\/$/, '');
  const fullUrl = `${base}/hub/${slug}`;
  const urlBox = document.getElementById('hubFullUrlBox');
  if (urlBox) urlBox.textContent = fullUrl;
  const liveLink = document.getElementById('hubLivePreviewLink');
  if (liveLink) liveLink.href = `/hub/${slug}`;

  const linksHtml = (hubLinksDraft || []).map(l => `
    <div class="hub-prev-btn">
      <span>${esc(l.label || 'رابط')}</span>
      <small>↗</small>
    </div>
  `).join('') || '<div class="hub-prev-empty">أضف روابط لتظهر هنا</div>';

  el.innerHTML = `
    <div class="hub-phone-notch"></div>
    <div class="hub-prev-av">${esc(title[0] || 'R')}</div>
    <strong class="hub-prev-title">${esc(title)}</strong>
    ${bio ? `<p class="hub-prev-bio">${esc(bio)}</p>` : ''}
    <div class="hub-prev-links">${linksHtml}</div>
    <div class="hub-prev-foot">ReplyFlow</div>
  `;
}

function renderLinkHub() {
  const hubs = window.state.linkHubs || [];
  const hub = hubs[0] || { slug: 'links', title: 'روابطي', bio: '', views: 0, links: [] };
  const slugEl = document.getElementById('hubSlug');
  if (!slugEl) return;
  slugEl.value = hub.slug || 'links';
  document.getElementById('hubTitle').value = hub.title || '';
  document.getElementById('hubBio').value = hub.bio || '';
  if (!slugEl.dataset.bound) {
    slugEl.dataset.bound = '1';
    ['hubSlug', 'hubTitle', 'hubBio'].forEach(id => {
      document.getElementById(id)?.addEventListener('input', renderHubPhonePreview);
    });
  }
  hubLinksDraft = JSON.parse(JSON.stringify(hub.links || []));
  renderHubLinksEditor();

  const totalClicks = (hub.links || []).reduce((s, l) => s + (l.clicks || 0), 0);
  document.getElementById('hubStatsBox').innerHTML = `
    <div class="q-stat"><span>زيارات الصفحة</span><strong>${hub.views || 0}</strong></div>
    <div class="q-stat"><span>عدد الروابط</span><strong>${(hub.links || []).length}</strong></div>
    <div class="q-stat"><span>إجمالي الضغطات</span><strong>${totalClicks}</strong></div>
  `;
}

window.moveHubLink = function (idx, dir) {
  const next = idx + dir;
  if (next < 0 || next >= hubLinksDraft.length) return;
  const tmp = hubLinksDraft[idx];
  hubLinksDraft[idx] = hubLinksDraft[next];
  hubLinksDraft[next] = tmp;
  renderHubLinksEditor();
};

function renderHubLinksEditor() {
  const wrap = document.getElementById('hubLinksEditor');
  if (!wrap) return;
  wrap.innerHTML = hubLinksDraft.map((l, i) => `
    <div class="dm-btn-editor">
      <div class="dm-btn-editor-top" style="grid-template-columns:1fr auto auto auto;">
        <input type="text" class="input input-sm" value="${esc(l.label)}" placeholder="عنوان الزر" oninput="hubLinksDraft[${i}].label=this.value; renderHubPhonePreview()" />
        <button type="button" class="btn btn-sm btn-ghost" onclick="moveHubLink(${i},-1)" ${i === 0 ? 'disabled' : ''} title="تحريك لأعلى">↑</button>
        <button type="button" class="btn btn-sm btn-ghost" onclick="moveHubLink(${i},1)" ${i === hubLinksDraft.length - 1 ? 'disabled' : ''} title="تحريك لأسفل">↓</button>
        <button type="button" class="btn btn-sm btn-danger-ghost" onclick="hubLinksDraft.splice(${i},1); renderHubLinksEditor()">✕</button>
      </div>
      <input type="url" dir="ltr" class="input input-sm" value="${esc(l.url)}" placeholder="https://..." oninput="hubLinksDraft[${i}].url=this.value" />
    </div>
  `).join('');
  renderHubPhonePreview();
}

/* --- CONTACTS CRM (30+ Pro Upgrades) --- */
let crmPlatformFilter = 'all';
let crmStatusFilter = 'all';
let crmSortMode = localStorage.getItem('replyflow_crm_sort') || 'recent';
let crmViewMode = localStorage.getItem('replyflow_crm_view') || 'table';
let crmSelectedIds = new Set();
let ceTagsDraft = [];
let editingContactId = null;

function getTagColorClass(tag) {
  const t = String(tag || '');
  if (/مهم|vip|سبونسر|إعلان/i.test(t)) return 'tag-pink';
  if (/أفلام|فيلم|مسلسل/i.test(t)) return 'tag-violet';
  if (/جيمنج|ألعاب|ستيم/i.test(t)) return 'tag-sky';
  if (/متابع|اشترى|تم/i.test(t)) return 'tag-green';
  if (/لاحق|انتظار/i.test(t)) return 'tag-amber';
  return 'tag-violet';
}

function getFilteredContacts() {
  const all = window.state.contacts || [];
  const q = (document.getElementById('contactSearch')?.value || '').trim().toLowerCase();
  const filtered = all.filter(c => {
    if (crmPlatformFilter !== 'all' && (c.platform || 'instagram') !== crmPlatformFilter) return false;
    if (crmStatusFilter === 'follower' && !c.isFollower) return false;
    if (crmStatusFilter === 'non_follower' && c.isFollower) return false;
    if (crmStatusFilter === 'starred' && !c.starred) return false;
    if (crmStatusFilter === 'has_contact' && !c.whatsapp && !c.email) return false;
    if (crmStatusFilter === 'active' && (c.interactions || 1) < 3) return false;
    if (crmTagFilter !== 'all' && !(c.tags || []).includes(crmTagFilter)) return false;
    if (q) {
      const hay = [
        c.username, c.name, c.whatsapp, c.email, c.notes, c.lastComment,
        ...(c.tags || [])
      ].join(' ').toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  filtered.sort((a, b) => {
    if (crmSortMode === 'starred') {
      if (!!a.starred !== !!b.starred) return a.starred ? -1 : 1;
      return (Date.parse(b.lastSeen || 0) || 0) - (Date.parse(a.lastSeen || 0) || 0);
    }
    if (crmSortMode === 'interactions') {
      return (b.interactions || 1) - (a.interactions || 1);
    }
    if (crmSortMode === 'name') {
      return String(a.username || '').localeCompare(String(b.username || ''), 'en', { sensitivity: 'base' });
    }
    if (crmSortMode === 'oldest') {
      return (Date.parse(a.lastSeen || 0) || 0) - (Date.parse(b.lastSeen || 0) || 0);
    }
    return (Date.parse(b.lastSeen || 0) || 0) - (Date.parse(a.lastSeen || 0) || 0);
  });
  return filtered;
}

function updateCrmBulkBar() {
  const bar = document.getElementById('crmBulkBar');
  const cnt = document.getElementById('crmBulkCount');
  if (!bar) return;
  if (crmSelectedIds.size > 0) {
    bar.style.display = 'flex';
    if (cnt) cnt.textContent = `تم تحديد ${crmSelectedIds.size} شخص`;
  } else {
    bar.style.display = 'none';
  }
}

function renderContacts() {
  const state = window.state;
  const all = state.contacts || [];
  const totalCount = all.length;
  const followerCount = all.filter(c => c.isFollower).length;
  const withContactCount = all.filter(c => c.whatsapp || c.email).length;
  const highActiveCount = all.filter(c => (c.interactions || 1) >= 3).length;
  const starredCount = all.filter(c => c.starred).length;

  // 1) KPI Strip (clickable quick filters)
  const kpiEl = document.getElementById('crmKpiGrid');
  if (kpiEl) {
    kpiEl.innerHTML = `
      <button type="button" class="crm-kpi-card ${crmStatusFilter === 'all' ? 'active' : ''}" onclick="setCrmQuickStatus('all')">
        <span class="crm-kpi-lbl">إجمالي العملاء</span>
        <strong class="crm-kpi-val">${totalCount}</strong>
        <small>من إنستجرام وفيسبوك</small>
      </button>
      <button type="button" class="crm-kpi-card ${crmStatusFilter === 'follower' ? 'active' : ''}" onclick="setCrmQuickStatus('follower')">
        <span class="crm-kpi-lbl">متابعين مؤكدين</span>
        <strong class="crm-kpi-val">${followerCount}</strong>
        <small>${totalCount ? Math.round((followerCount / totalCount) * 100) : 0}% من القائمة</small>
      </button>
      <button type="button" class="crm-kpi-card ${crmStatusFilter === 'has_contact' ? 'active' : ''}" onclick="setCrmQuickStatus('has_contact')">
        <span class="crm-kpi-lbl">واتساب / إيميل</span>
        <strong class="crm-kpi-val">${withContactCount}</strong>
        <small>بيانات تواصل مباشرة</small>
      </button>
      <button type="button" class="crm-kpi-card ${crmStatusFilter === 'active' ? 'active' : ''}" onclick="setCrmQuickStatus('active')">
        <span class="crm-kpi-lbl">تفاعل عالي (+3)</span>
        <strong class="crm-kpi-val">${highActiveCount}</strong>
        <small>${starredCount} مميزين بنجمة</small>
      </button>
    `;
  }

  // Sync select values
  const pf = document.getElementById('crmPlatformFilter');
  const sf = document.getElementById('crmStatusFilter');
  const srt = document.getElementById('crmSortSelect');
  if (pf) { pf.value = crmPlatformFilter; window.enhanceSelect?.(pf); }
  if (sf) { sf.value = crmStatusFilter; window.enhanceSelect?.(sf); }
  if (srt) { srt.value = crmSortMode; window.enhanceSelect?.(srt); }

  const clrBtn = document.getElementById('contactSearchClear');
  if (clrBtn) clrBtn.style.display = (document.getElementById('contactSearch')?.value || '').trim() ? 'grid' : 'none';

  // 2) Labels (Classifications) Bar with per-label counts
  const tagCounts = {};
  all.forEach(c => (c.tags || []).forEach(t => { tagCounts[t] = (tagCounts[t] || 0) + 1; }));
  const allTags = Object.keys(tagCounts).sort((a, b) => tagCounts[b] - tagCounts[a]);
  const tagBar = document.getElementById('crmTagBar');
  if (tagBar) {
    tagBar.innerHTML = `<button type="button" class="crm-tag-pill ${crmTagFilter === 'all' ? 'active' : ''}" data-ctag="all">الكل <em>${all.length}</em></button>`
      + allTags.map(t => `<button type="button" class="crm-tag-pill ${getTagColorClass(t)} ${crmTagFilter === t ? 'active' : ''}" data-ctag="${esc(t)}">${esc(t)} <em>${tagCounts[t]}</em></button>`).join('');
    tagBar.querySelectorAll('[data-ctag]').forEach(btn => {
      btn.onclick = () => { crmTagFilter = btn.dataset.ctag; renderContacts(); };
    });
  }

  const list = getFilteredContacts();
  // Prune stale selected IDs
  const validIds = new Set(all.map(c => c.id));
  crmSelectedIds.forEach(id => { if (!validIds.has(id)) crmSelectedIds.delete(id); });
  updateCrmBulkBar();

  const selAllEl = document.getElementById('crmSelectAll');
  if (selAllEl) {
    selAllEl.checked = list.length > 0 && list.every(c => crmSelectedIds.has(c.id));
  }

  document.getElementById('contactsCountBadge').textContent = `${list.length} من ${totalCount}`;

  const palette = [
    'linear-gradient(135deg,#7c3aed,#ec4899)',
    'linear-gradient(135deg,#6366f1,#a855f7)',
    'linear-gradient(135deg,#db2777,#f43f5e)',
    'linear-gradient(135deg,#8b5cf6,#3b82f6)'
  ];
  const colorFor = (u) => {
    let h = 0;
    for (const ch of String(u || 'u')) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    return palette[h % palette.length];
  };

  const tableWrap = document.getElementById('crmTableWrap');
  const cardsGrid = document.getElementById('crmCardsGrid');
  document.querySelectorAll('#crmViewToggle [data-cview]').forEach(b => b.classList.toggle('active', b.dataset.cview === crmViewMode));
  if (tableWrap) tableWrap.style.display = crmViewMode === 'table' ? 'block' : 'none';
  if (cardsGrid) cardsGrid.style.display = crmViewMode === 'cards' ? 'grid' : 'none';

  const emptyHtml = `
    <div class="crm-empty-state">
      <strong>مفيش نتائج مطابقة دلوقتي</strong>
      <span>لو لسه ما استوردتش المتفاعلين من صندوق الرسائل، اضغط «استيراد من الرسايل» فوق عشان يظهروا كلهم فورًا.</span>
      <div style="display:flex; gap:8px; margin-top:6px;">
        <button type="button" class="btn btn-sm btn-primary" onclick="document.getElementById('crmSyncInboxBtn')?.click()">استيراد من الرسايل</button>
        <button type="button" class="btn btn-sm btn-ghost" onclick="resetCrmFilters()">إلغاء الفلاتر</button>
      </div>
    </div>
  `;

  if (crmViewMode === 'table') {
    document.getElementById('contactsTableBody').innerHTML = list.map(c => {
      const isFb = c.platform === 'facebook';
      const initial = esc((c.username || 'U')[0].toUpperCase());
      const checked = crmSelectedIds.has(c.id);
      const waClean = c.whatsapp ? c.whatsapp.replace(/[^\d]/g, '') : '';
      const waHref = waClean ? `https://wa.me/${waClean.startsWith('0') ? '2' + waClean : waClean}` : '';
      const waHtml = c.whatsapp
        ? `<div class="crm-contact-line"><a href="${waHref}" target="_blank" rel="noopener noreferrer" data-rf-stop="1">${esc(c.whatsapp)}</a><button type="button" class="crm-copy-btn" data-rf-stop="1" data-rf-action="copyRawText" data-rf-val="${esc(c.whatsapp)}">نسخ</button></div>`
        : '';
      const emHtml = c.email
        ? `<div class="crm-contact-line"><span class="handle-ltr">${esc(c.email)}</span><button type="button" class="crm-copy-btn" data-rf-stop="1" data-rf-action="copyRawText" data-rf-val="${esc(c.email)}">نسخ</button></div>`
        : '';
      const contactInfo = [waHtml, emHtml].filter(Boolean).join('') || '<span class="crm-muted">—</span>';
      const uniqTags = [...new Set((c.tags || []).filter(Boolean))];
      const tagsHtml = uniqTags.length
        ? uniqTags.map(t => `<button type="button" class="crm-row-tag ${getTagColorClass(t)}" data-rf-stop="1" data-rf-action="filterByCrmTag" data-rf-val="${esc(t)}" title="عرض كل اللي عندهم التصنيف ده">${esc(t)}</button>`).join('')
        : '<span class="crm-muted">بدون تصنيف</span>';
      const score = c.interactions || 1;
      const pct = Math.min(100, Math.round((score / 10) * 100));
      const relTime = fmtInboxRelTime(c.lastSeen);
      const acc = c.accountId ? getAccountById(c.accountId) : null;
      const profileHref = isFb ? 'https://www.facebook.com/' : `https://www.instagram.com/${encodeURIComponent(c.username)}/`;

      return `
        <tr class="${checked ? 'is-selected' : ''}" style="cursor:pointer;" data-rf-contact="${esc(c.id)}">
          <td data-rf-stop="1"><input type="checkbox" ${checked ? 'checked' : ''} onchange="toggleCrmSelect('${esc(c.id)}', this.checked)" /></td>
          <td>
            <div class="crm-user-cell">
              <button type="button" class="crm-star-btn ${c.starred ? 'is-starred' : ''}" onclick="event.stopPropagation(); toggleCrmStar('${c.id}', ${!c.starred})" title="${c.starred ? 'إلغاء النجمة' : 'تمييز كعميل مهم'}">★</button>
              <span class="contact-avatar" style="background:${colorFor(c.username)}">${initial}</span>
              <div class="crm-user-info">
                <div class="crm-user-top">
                  <strong class="handle-ltr">@${esc(c.username)}</strong>
                  ${c.isFollower ? '<span class="crm-foll-pill">متابع</span>' : ''}
                  ${c.notes ? '<span class="crm-note-dot" title="' + esc(c.notes) + '">ملاحظة</span>' : ''}
                </div>
                <small class="crm-user-sub">${acc ? `<span class="handle-ltr">${esc(acc.handle)}</span> · ` : ''}${relTime ? `آخر ظهور: ${esc(relTime)}` : ''}</small>
              </div>
            </div>
          </td>
          <td><span class="badge crm-plat-pill">${window.platformLogoSvg(isFb ? 'facebook' : 'instagram', 14)}<span>${isFb ? 'فيسبوك' : 'إنستجرام'}</span></span></td>
          <td>${contactInfo}</td>
          <td><div class="crm-tags-cell">${tagsHtml}</div></td>
          <td>
            <div class="crm-eng-cell">
              <strong>${score}</strong>
              <div class="crm-eng-bar"><span style="width:${pct}%"></span></div>
            </div>
          </td>
          <td>
            <div class="crm-last-txt" dir="${detectTextDir(c.lastComment)}">${formatInboxRichText(String(c.lastComment || '—').slice(0, 68))}</div>
          </td>
          <td onclick="event.stopPropagation()">
            <div class="crm-row-actions">
              <button type="button" class="crm-chat-btn" data-rf-action="openChatByUsername" data-rf-val="${esc(c.username)}" title="فتح المحادثة">الشات</button>
              <a href="${profileHref}" target="_blank" rel="noopener noreferrer" class="crm-mini-ico" title="فتح الحساب">↗</a>
              <button type="button" class="crm-mini-ico" data-rf-action="copyRawText" data-rf-val="@${esc(c.username)}" title="نسخ اسم الحساب">نسخ</button>
            </div>
          </td>
        </tr>
      `;
    }).join('') || `<tr><td colspan="8">${emptyHtml}</td></tr>`;
  } else if (cardsGrid) {
    cardsGrid.innerHTML = list.map(c => {
      const isFb = c.platform === 'facebook';
      const initial = esc((c.username || 'U')[0].toUpperCase());
      const checked = crmSelectedIds.has(c.id);
      const relTime = fmtInboxRelTime(c.lastSeen);
      const profileHref = isFb ? 'https://www.facebook.com/' : `https://www.instagram.com/${encodeURIComponent(c.username)}/`;
      return `
        <div class="crm-person-card ${checked ? 'is-selected' : ''}" data-rf-contact="${esc(c.id)}">
          <div class="crm-pc-top">
            <div class="crm-user-cell">
              <input type="checkbox" ${checked ? 'checked' : ''} onclick="event.stopPropagation()" onchange="toggleCrmSelect('${c.id}', this.checked)" />
              <span class="contact-avatar" style="background:${colorFor(c.username)}">${initial}</span>
              <div>
                <div class="crm-user-top">
                  <strong class="handle-ltr">@${esc(c.username)}</strong>
                  ${window.platformLogoSvg(isFb ? 'facebook' : 'instagram', 13)}
                </div>
                <small class="crm-user-sub">${c.interactions || 1} تفاعل ${relTime ? `· ${esc(relTime)}` : ''}</small>
              </div>
            </div>
            <button type="button" class="crm-star-btn ${c.starred ? 'is-starred' : ''}" onclick="event.stopPropagation(); toggleCrmStar('${c.id}', ${!c.starred})">★</button>
          </div>
          <div class="crm-pc-comment" dir="${detectTextDir(c.lastComment)}">${formatInboxRichText(String(c.lastComment || 'لا يوجد تعليق').slice(0, 90))}</div>
          ${c.notes ? `<div class="crm-pc-note">ملاحظة: ${esc(c.notes.slice(0, 80))}</div>` : ''}
          <div class="crm-tags-cell">
            ${c.isFollower ? '<span class="crm-foll-pill">متابع</span>' : ''}
            ${(c.tags || []).map(t => `<span class="crm-row-tag ${getTagColorClass(t)}">${esc(t)}</span>`).join('')}
          </div>
          <div class="crm-pc-foot" onclick="event.stopPropagation()">
            <span class="crm-muted" style="font-size:11px;">${esc(c.whatsapp || c.email || 'بدون رقم/إيميل')}</span>
            <div class="crm-row-actions">
              <button type="button" class="crm-chat-btn" data-rf-action="openChatByUsername" data-rf-val="${esc(c.username)}">الشات</button>
              <a href="${profileHref}" target="_blank" rel="noopener noreferrer" class="crm-mini-ico" title="فتح الحساب">↗</a>
            </div>
          </div>
        </div>
      `;
    }).join('') || emptyHtml;
  }
}

window.setCrmQuickStatus = function (st) {
  crmStatusFilter = st;
  renderContacts();
};
window.filterByCrmTag = function (t) {
  crmTagFilter = crmTagFilter === t ? 'all' : t;
  renderContacts();
};
window.resetCrmFilters = function () {
  crmPlatformFilter = 'all';
  crmStatusFilter = 'all';
  crmTagFilter = 'all';
  const inp = document.getElementById('contactSearch');
  if (inp) inp.value = '';
  renderContacts();
};
window.toggleCrmSelect = function (id, on) {
  if (on) crmSelectedIds.add(id); else crmSelectedIds.delete(id);
  updateCrmBulkBar();
  renderContacts();
};
window.toggleCrmStar = async function (id, nextVal) {
  const c = (window.state.contacts || []).find(x => x.id === id);
  if (c) c.starred = nextVal;
  renderContacts();
  await api(`/api/contacts/${id}`, { method: 'PATCH', body: JSON.stringify({ starred: nextVal }) });
};

window.openChatByUsername = function (username) {
  const target = String(username || '').replace(/^@/, '').toLowerCase();
  const thr = (window.state.inbox || []).find(t => String(t.username || '').toLowerCase() === target);
  if (thr) activeInboxThreadId = thr.id;
  switchView('inbox');
  if (!thr) showToast('لا توجد محادثة لهذا المتابع في صندوق الرسايل بعد');
};

window.copyRawText = async function (txt) {
  try {
    await navigator.clipboard.writeText(txt);
    showToast(`تم النسخ: ${txt}`);
  } catch {
    showToast('تم التحديد');
  }
};

function renderCeTagsChips() {
  const wrap = document.getElementById('ceTagsChips');
  const hidden = document.getElementById('ceTags');
  if (hidden) hidden.value = ceTagsDraft.join(', ');
  if (!wrap) return;
  wrap.innerHTML = ceTagsDraft.map((t, i) => `
    <span class="ce-tag-chip ${getTagColorClass(t)}">
      <span>${esc(t)}</span>
      <button type="button" onclick="removeCeTag(${i})" aria-label="حذف">×</button>
    </span>
  `).join('');
  document.querySelectorAll('#cePresetTags .ce-preset-chip').forEach(btn => {
    btn.classList.toggle('is-used', ceTagsDraft.includes(btn.dataset.ptag));
  });
}
window.removeCeTag = function (idx) {
  ceTagsDraft.splice(idx, 1);
  renderCeTagsChips();
};
function addCeTag(val) {
  const clean = String(val || '').trim();
  if (!clean || ceTagsDraft.includes(clean)) return;
  ceTagsDraft.push(clean);
  renderCeTagsChips();
}

window.openContactModal = function (id) {
  const isNew = !id;
  const c = isNew ? null : (window.state.contacts || []).find(x => x.id === id);
  if (!isNew && !c) return;
  editingContactId = isNew ? null : id;

  document.getElementById('contactModalTitle').innerHTML = isNew
    ? 'إضافة عميل جديد'
    : `ملف العميل: <bdi dir="ltr">@${esc(c.username)}</bdi>`;
  document.getElementById('ceCreateFields').style.display = isNew ? 'grid' : 'none';
  document.getElementById('ceDeleteBtn').style.display = isNew ? 'none' : 'inline-flex';
  document.getElementById('ceSaveBtn').textContent = isNew ? 'إضافة العميل' : 'حفظ التعديلات';

  const uInp = document.getElementById('ceUsername');
  if (uInp) { uInp.value = ''; uInp.required = isNew; }
  const pSel = document.getElementById('cePlatform');
  if (pSel) { pSel.value = c?.platform || 'instagram'; window.enhanceSelect?.(pSel); }

  document.getElementById('ceWhatsapp').value = c?.whatsapp || '';
  document.getElementById('ceEmail').value = c?.email || '';
  document.getElementById('ceNotes').value = c?.notes || '';
  document.getElementById('ceIsFollower').checked = !!c?.isFollower;
  document.getElementById('ceStarred').checked = !!c?.starred;
  ceTagsDraft = Array.isArray(c?.tags) ? [...c.tags] : [];
  renderCeTagsChips();
  const tagInp = document.getElementById('ceTagAddInput');
  if (tagInp) tagInp.value = '';

  const waBtn = document.getElementById('ceWaLink');
  if (c?.whatsapp) {
    const cleanPhone = c.whatsapp.replace(/[^\d]/g, '');
    waBtn.href = `https://wa.me/${cleanPhone.startsWith('0') ? '2' + cleanPhone : cleanPhone}`;
    waBtn.style.display = 'inline-flex';
  } else {
    waBtn.style.display = 'none';
  }

  const chatBtn = document.getElementById('ceOpenChatBtn');
  if (chatBtn) {
    if (!isNew && c?.username) {
      chatBtn.style.display = 'inline-flex';
      chatBtn.onclick = () => {
        document.getElementById('contactModal')?.classList.remove('open');
        openChatByUsername(c.username);
      };
    } else {
      chatBtn.style.display = 'none';
    }
  }

  // Per-contact recent activity history
  const histBox = document.getElementById('ceHistoryBox');
  const histList = document.getElementById('ceHistoryList');
  if (histBox && histList && c) {
    const uname = String(c.username || '').toLowerCase();
    const thr = (window.state.inbox || []).find(t => String(t.username || '').toLowerCase() === uname);
    const msgs = (thr?.messages || []).slice(-5).reverse();
    if (msgs.length) {
      histBox.style.display = 'block';
      histList.innerHTML = msgs.map(m => `
        <div class="ce-hist-row">
          <span class="ce-hist-who ${m.from === 'user' ? 'u' : 'b'}">${m.from === 'user' ? 'المتابع' : 'البوت'}</span>
          <span class="ce-hist-txt" dir="${detectTextDir(m.text)}">${formatInboxRichText(String(m.text || '').replace(/^(كومنت|زر):\s*/, '').slice(0, 75))}</span>
          <small>${fmtInboxRelTime(m.at)}</small>
        </div>
      `).join('');
    } else {
      histBox.style.display = 'none';
    }
  } else if (histBox) {
    histBox.style.display = 'none';
  }

  document.getElementById('contactModal').classList.add('open');
};

/* --- ACTIVITY LOGS (30+ Pro Upgrades) --- */
let logAutoFilter = 'all';
let logSourceFilter = 'all';
let logTimeFilter = 'all';
let logPriorityFilter = 'all';
let usageQueuePriorityFilter = 'all';

function getLogPriority(l) {
  const raw = Number(l?.priority || 0);
  if (raw >= 1 && raw <= 4) return raw;
  if (l?.status === 'ignored') return 0;
  const txt = `${l?.publicReplySent || ''} ${l?.commentText || ''}`;
  if (/أولوية\s*[٤4]|مكرر/.test(txt)) return 4;
  if (/أولوية\s*[٣3]|تأجيل الرد|رد عام بعد الهدوء|رد كومنت بعد الهدوء/.test(txt)) return 3;
  if (l?.source === 'story_reply' || l?.source === 'dm_keyword' || /أولوية\s*[١1]|ضغط زر:|رد ستوري/.test(txt)) return 1;
  if (l?.source === 'meta_webhook' && (l?.status === 'success' || l?.status === 'queued')) return 2;
  return 0;
}

function getLogPriorityMeta(p) {
  if (p === 1) return { cls: 'p1', short: 'أولوية 1 · خاص', full: 'أولوية 1 · رد خاص / ستوري / زر' };
  if (p === 2) return { cls: 'p2', short: 'أولوية 2 · جديد', full: 'أولوية 2 · كومنت شخص جديد' };
  if (p === 3) return { cls: 'p3', short: 'أولوية 3 · رد كومنت مؤجل', full: 'أولوية 3 · رد على الكومنت مؤجل بعد الهدوء' };
  if (p === 4) return { cls: 'p4', short: 'أولوية 4 · مكرر', full: 'أولوية 4 · كومنت مكرر بعد الهدوء' };
  return null;
}
let logSortAsc = false;
let logViewMode = localStorage.getItem('replyflow_logs_view') || 'table';
let logsVisibleLimit = 25;
let logsAutoRefreshTimer = null;

function explainLogErrorArabic(text) {
  const s = String(text || '');
  if (!s) return '';
  if (/already has a reply/i.test(s)) return 'إنستجرام بيسمح برد واحد بس على نفس الكومنت — الرد الأول اتبعت بالفعل.';
  if (/outside.*allowed window|24|messaging window/i.test(s)) return 'مر أكتر من 24 ساعة على آخر تفاعل للشخص ده، وميتا مش بتسمح بإرسال رسالة بعد 24 ساعة.';
  if (/rate limit|too many|code.*(4|32|613)/i.test(s)) return 'وصلنا مؤقتاً لسقف ميتا في الساعة، والنظام بيهدي السرعة تلقائياً لحماية الحساب.';
  if (/token|expired|OAuth|session/i.test(s)) return 'التصريح محتاج تجديد — ادخل الإعدادات واضغط ربط إنستجرام أو فيسبوك مرة تانية.';
  if (/signature/i.test(s)) return 'توقيع ميتا غير مطابق — تأكد من مطابقة مفتاح التطبيق السري في الإعدادات.';
  return 'حصل خطأ من سيرفر ميتا أثناء تنفيذ الخطوة دي — راجع نص الخطأ تحت.';
}

function getLogEventKind(l) {
  const txt = String(l.commentText || '');
  if (l.source === 'system') return { label: 'النظام', cls: 'sys' };
  if (l.source === 'story_reply' || txt.startsWith('رد على ستوري:')) return { label: 'ستوري', cls: 'story' };
  if (l.source === 'dm_keyword') return { label: 'رسالة خاص', cls: 'dm' };
  if (txt.startsWith('ضغط زر')) return { label: 'ضغط زر', cls: 'tap' };
  return { label: 'كومنت', cls: 'cmt' };
}

function cleanLogEventText(l) {
  const txt = String(l.commentText || '').trim();
  if (!txt) return '—';
  return txt.replace(/^رد على ستوري:\s*/i, '').trim() || 'تفاعل على الستوري';
}

function getAccountScopedLogs() {
  const all = window.state.logs || [];
  if (selectedAccountFilter === 'all') return all;
  return all.filter(l => !l.accountId || l.accountId === selectedAccountFilter);
}

function getLiveQueueAsLogs() {
  const qList = (window.state?.queue || []).filter(q => selectedAccountFilter === 'all' || !q.accountId || q.accountId === selectedAccountFilter);
  return qList.map(q => {
    const prio = Number(q.priority || 2);
    const defaultReason = prio === 3
      ? 'الخاص اتبعت ✓ · مؤجل للرد على الكومنت بعد هدوء الضغط'
      : (prio === 4
          ? 'تكرار على نفس البوست · مؤجل لما الضغط يهدى تحت 50%'
          : (q.isDirectDm ? 'مؤجل في الطابور (أولوية 1) · سيُرسل تلقائيًا عند فتح الحصة' : 'مؤجل في الطابور (أولوية 2) · سيُرسل تلقائيًا عند فتح الحصة'));
    return {
      id: q.id,
      isLiveQueue: true,
      timestamp: q.createdAt || new Date().toISOString(),
      source: q.isDirectDm ? 'dm_keyword' : 'meta_webhook',
      accountId: q.accountId || '',
      username: q.username || 'user',
      commentText: q.commentText || (q.isDirectDm ? 'رسالة / ضغطة زر' : 'كومنت'),
      automationName: q.automationName || 'أوتوميشن',
      publicReplySent: q.lastError || defaultReason,
      status: 'queued',
      priority: prio
    };
  });
}

function getFilteredLogs() {
  const all = logStatusFilter === 'queued'
    ? getLiveQueueAsLogs()
    : (logStatusFilter === 'important' ? [...getLiveQueueAsLogs(), ...getAccountScopedLogs()] : getAccountScopedLogs());
  const q = (document.getElementById('logSearchInput')?.value || '').trim().toLowerCase();
  const now = Date.now();
  const todayStr = new Date().toDateString();

  const out = all.filter(l => {
    if (logStatusFilter === 'important') {
      if (l.status !== 'success' && l.status !== 'error' && l.status !== 'queued') return false;
    } else if (logStatusFilter !== 'all' && logStatusFilter !== 'queued' && l.status !== logStatusFilter) {
      return false;
    }
    if (logAutoFilter !== 'all' && l.automationName !== logAutoFilter) return false;
    if (logSourceFilter !== 'all' && (l.source || 'meta_webhook') !== logSourceFilter) return false;
    if (logPriorityFilter !== 'all' && String(getLogPriority(l)) !== String(logPriorityFilter)) return false;
    if (logTimeFilter !== 'all' && l.timestamp) {
      const ts = Date.parse(l.timestamp) || 0;
      if (logTimeFilter === '1h' && now - ts > 3600000) return false;
      if (logTimeFilter === 'today' && new Date(ts).toDateString() !== todayStr) return false;
      if (logTimeFilter === '7d' && now - ts > 7 * 86400000) return false;
    }
    if (q) {
      const hay = [l.username, l.commentText, l.automationName, l.publicReplySent, l.source].join(' ').toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  if (logSortAsc) out.reverse();
  return out;
}

function renderLogs() {
  const all = getAccountScopedLogs();
  const liveQueueLogs = getLiveQueueAsLogs();
  const livePendingQ = liveQueueLogs.length;
  const cSuccess = all.filter(l => l.status === 'success').length;
  const cIgnored = all.filter(l => l.status === 'ignored').length;
  const cError = all.filter(l => l.status === 'error').length;
  const cImportant = cSuccess + livePendingQ + cError;
  const matchedTotal = cSuccess + cError;
  const successRate = matchedTotal ? Math.round((cSuccess / matchedTotal) * 100) : 100;

  // 1) Clean KPI Strip (Exact live parity between Logs and Usage!)
  const kpiEl = document.getElementById('logsKpiGrid');
  if (kpiEl) {
    kpiEl.innerHTML = `
      <button type="button" class="crm-kpi-card ${logStatusFilter === 'success' || logStatusFilter === 'important' ? 'active' : ''}" onclick="setLogStatusQuick('success')">
        <span class="crm-kpi-lbl">ردود ناجحة</span>
        <strong class="crm-kpi-val is-ok">${cSuccess}</strong>
        <small>نسبة نجاح الردود ${successRate}%</small>
      </button>
      <button type="button" class="crm-kpi-card ${logStatusFilter === 'queued' ? 'active' : ''}" onclick="setLogStatusQuick('queued')">
        <span class="crm-kpi-lbl">في الطابور الآن</span>
        <strong class="crm-kpi-val ${livePendingQ > 0 ? 'is-warn' : ''}">${livePendingQ}</strong>
        <small>${livePendingQ > 0 ? 'مؤجل حسب الأولوية · اضغط للعرض' : 'الطابور فاضي الآن ✓'}</small>
      </button>
      <button type="button" class="crm-kpi-card ${logStatusFilter === 'error' ? 'active' : ''}" onclick="setLogStatusQuick('error')">
        <span class="crm-kpi-lbl">أخطاء</span>
        <strong class="crm-kpi-val ${cError > 0 ? 'is-err' : ''}">${cError}</strong>
        <small>${cError > 0 ? 'اضغط لمراجعة الأخطاء' : 'السيرفر سليم تماماً'}</small>
      </button>
      <button type="button" class="crm-kpi-card ${logStatusFilter === 'all' ? 'active' : ''}" onclick="setLogStatusQuick('all')">
        <span class="crm-kpi-lbl">إجمالي السجل</span>
        <strong class="crm-kpi-val">${all.length}</strong>
        <small>محفوظ بشكل دائم · متجاهل: ${cIgnored}</small>
      </button>
    `;
  }

  // 2) Health Ratio Bar (based on matched replies vs errors)
  const hBar = document.getElementById('logsHealthBar');
  if (hBar) {
    const total = Math.max(1, all.length);
    const pOk = Math.round((cSuccess / total) * 100);
    const pIg = Math.round((cIgnored / total) * 100);
    const pEr = Math.max(0, 100 - pOk - pIg);
    hBar.innerHTML = all.length ? `
      <div class="logs-health-track" title="ناجح ${pOk}% · متجاهل ${pIg}% · أخطاء ${pEr}%">
        <span class="lh-ok" style="width:${pOk}%"></span>
        <span class="lh-ig" style="width:${pIg}%"></span>
        <span class="lh-err" style="width:${pEr}%"></span>
      </div>
    ` : '';
  }

  // Update tab counters & active pill
  const setTxt = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };
  setTxt('logCntImportant', cImportant);
  setTxt('logCntAll', all.length);
  setTxt('logCntSuccess', cSuccess);
  setTxt('logCntQueued', livePendingQ);
  setTxt('logCntIgnored', cIgnored);
  setTxt('logCntError', cError);
  document.querySelectorAll('#logStatusFilters .gfilter').forEach(b => b.classList.toggle('active', b.dataset.lf === logStatusFilter));

  const clrErrBtn = document.getElementById('logsClearErrorsBtn');
  if (clrErrBtn) clrErrBtn.style.display = cError > 0 ? 'inline-flex' : 'none';

  // Populate automation filter dropdown ONLY from existing automations (deleted automations disappear immediately!)
  const autoSel = document.getElementById('logAutoFilter');
  if (autoSel) {
    const existingAutos = (window.state?.automations || []).filter(a => selectedAccountFilter === 'all' || !a.accountId || a.accountId === selectedAccountFilter);
    const names = [...new Set(existingAutos.map(a => a.name).filter(Boolean))];
    const optsHtml = `<option value="all">كل الأوتوميشنز</option>` + names.map(n => `<option value="${esc(n)}">${esc(n)}</option>`).join('');
    if (autoSel.dataset.optsKey !== optsHtml) {
      autoSel.innerHTML = optsHtml;
      autoSel.dataset.optsKey = optsHtml;
    }
    if (logAutoFilter !== 'all' && !names.includes(logAutoFilter)) logAutoFilter = 'all';
    autoSel.value = logAutoFilter;
    window.enhanceSelect?.(autoSel);
  }
  const timeSel = document.getElementById('logTimeFilter');
  if (timeSel) { timeSel.value = logTimeFilter; window.enhanceSelect?.(timeSel); }
  const prioSel = document.getElementById('logPriorityFilter');
  if (prioSel) { prioSel.value = logPriorityFilter; window.enhanceSelect?.(prioSel); }

  const clrSearch = document.getElementById('logSearchClear');
  if (clrSearch) clrSearch.style.display = (document.getElementById('logSearchInput')?.value || '').trim() ? 'grid' : 'none';

  const sortBtn = document.getElementById('logsSortDirBtn');
  if (sortBtn) sortBtn.textContent = logSortAsc ? 'الأقدم أولاً ↑' : 'الأحدث أولاً ↓';

  const filtered = getFilteredLogs();
  const visible = filtered.slice(0, logsVisibleLimit);
  setTxt('logsSummaryText', `عرض ${visible.length} من ${filtered.length} عملية`);

  const moreWrap = document.getElementById('logsMoreWrap');
  if (moreWrap) moreWrap.style.display = filtered.length > logsVisibleLimit ? 'flex' : 'none';

  const tWrap = document.getElementById('logsTableWrap');
  const tlWrap = document.getElementById('logsTimeline');
  document.querySelectorAll('#logsViewToggle [data-lview]').forEach(b => b.classList.toggle('active', b.dataset.lview === logViewMode));
  if (tWrap) tWrap.style.display = logViewMode === 'table' ? 'block' : 'none';
  if (tlWrap) tlWrap.style.display = logViewMode === 'timeline' ? 'flex' : 'none';

  const emptyHtml = `
    <div class="crm-empty-state">
      <strong>مفيش عمليات مطابقة للبحث</strong>
      <span>${logStatusFilter === 'important' ? 'مفيش ردود أو أخطاء في الفترة دي — تقدر تعرض كل الأحداث بما فيها المتجاهل.' : 'جرّب تغيير الفلتر أو مسح خانة البحث عشان تشوف كل السجل.'}</span>
      <button type="button" class="btn btn-sm btn-ghost" onclick="resetLogFilters()">عرض الكل</button>
    </div>
  `;

  if (logViewMode === 'table') {
    document.getElementById('logsTableBody').innerHTML = visible.map(l => {
      const kind = getLogEventKind(l);
      const cleanTxt = cleanLogEventText(l);
      const acc = l.accountId ? getAccountById(l.accountId) : null;
      const stCls = l.status === 'success' ? 'badge-success' : l.status === 'error' ? 'badge-danger' : l.status === 'queued' ? 'badge-warning' : 'badge-muted';
      const stLbl = l.status === 'success' ? 'نجح' : l.status === 'error' ? 'خطأ' : l.status === 'queued' ? 'في الطابور' : 'متجاهل';
      const rel = fmtInboxRelTime(l.timestamp);
      const fullT = formatTime(l.timestamp);
      const autoClean = l.automationName === 'لم يطابق أي أوتوميشن' ? 'بدون تطابق' : (l.automationName || '—');
      const resultClean = (l.publicReplySent && l.publicReplySent !== '-') ? l.publicReplySent.replace(/^✓\s*/, '') : '';
      const prioMeta = getLogPriorityMeta(getLogPriority(l));
      return `
        <tr class="log-row log-st-${l.status || 'ignored'}" onclick="${l.isLiveQueue ? "switchView('usage')" : `openLogDetailModal('${l.id}')`}">
          <td title="${esc(fullT)}">
            <div class="log-time-cell">
              <strong>${esc(rel || fullT)}</strong>
              <small>${esc(fmtInboxTime(l.timestamp))}</small>
            </div>
          </td>
          <td onclick="event.stopPropagation()">
            <div class="log-user-stack">
              <button type="button" class="log-user-link handle-ltr" data-rf-action="filterLogsByUser" data-rf-val="${esc(l.username)}" title="عرض كل عمليات الشخص ده">@${esc(l.username)}</button>
              ${acc ? `<small class="log-acc-sub handle-ltr">${window.platformLogoSvg(acc.platform || 'instagram', 11)}<span>${esc(acc.handle)}</span></small>` : ''}
            </div>
          </td>
          <td>
            <div class="log-event-cell">
              <span class="log-kind-pill ${kind.cls}">${kind.label}</span>
              <span class="log-txt-clip" dir="${detectTextDir(cleanTxt)}" title="${esc(cleanTxt)}">${formatInboxRichText(cleanTxt)}</span>
            </div>
          </td>
          <td onclick="event.stopPropagation()">
            <button type="button" class="log-auto-link ${l.status === 'ignored' ? 'is-muted' : ''}" data-rf-action="filterLogsByAuto" data-rf-val="${esc(l.automationName)}" title="${esc(autoClean)}">${esc(autoClean)}</button>
          </td>
          <td>
            <div class="log-status-result">
              <div class="log-status-badges-row">
                <span class="badge ${stCls}">${stLbl}</span>
                ${prioMeta ? `<span class="queue-prio-badge ${prioMeta.cls} log-prio-pill" title="${esc(prioMeta.full)}">${prioMeta.short}</span>` : ''}
              </div>
              ${resultClean ? `<span class="log-res-sub" dir="${detectTextDir(resultClean)}" title="${esc(resultClean)}">${esc(resultClean)}</span>` : ''}
            </div>
          </td>
          <td onclick="event.stopPropagation()">
            <div class="crm-row-actions">
              ${window.state?.settings?.enableInbox === true ? `<button type="button" class="crm-mini-ico" data-rf-action="openChatByUsername" data-rf-val="${esc(l.username)}" title="فتح الشات">شات</button>` : ''}
              ${l.isLiveQueue ? `<button type="button" class="crm-mini-ico" data-rf-action="switchView" data-rf-val="usage" title="متابعة في الاستهلاك">الطابور</button>` : `<button type="button" class="crm-mini-ico danger" data-rf-action="deleteSingleLog" data-rf-val="${esc(l.id)}" title="حذف العملية">×</button>`}
            </div>
          </td>
        </tr>
      `;
    }).join('') || `<tr><td colspan="6">${emptyHtml}</td></tr>`;
  } else if (tlWrap) {
    let lastDay = '';
    tlWrap.innerHTML = visible.map(l => {
      const dayLbl = fmtInboxDay(l.timestamp);
      const dayHead = (dayLbl && dayLbl !== lastDay) ? `<div class="log-tl-day">${esc(dayLbl)}</div>` : '';
      if (dayLbl) lastDay = dayLbl;
      const kind = getLogEventKind(l);
      const stLbl = l.status === 'success' ? 'نجح' : l.status === 'error' ? 'خطأ' : l.status === 'queued' ? 'في الطابور' : 'متجاهل';
      const stCls = l.status === 'success' ? 'badge-success' : l.status === 'error' ? 'badge-danger' : l.status === 'queued' ? 'badge-warning' : 'badge-muted';
      const prioMeta = getLogPriorityMeta(getLogPriority(l));
      return `
        ${dayHead}
        <div class="log-tl-item log-st-${l.status || 'ignored'}" onclick="openLogDetailModal('${l.id}')">
          <span class="log-tl-dot ${l.status || 'ignored'}"></span>
          <div class="log-tl-card">
            <div class="log-tl-head">
              <div style="display:flex; align-items:center; gap:7px; flex-wrap:wrap;">
                <strong class="handle-ltr">@${esc(l.username)}</strong>
                <span class="log-kind-pill ${kind.cls}">${kind.label}</span>
                <span class="badge ${stCls}">${stLbl}</span>
                ${prioMeta ? `<span class="queue-prio-badge ${prioMeta.cls} log-prio-pill" title="${esc(prioMeta.full)}">${prioMeta.short}</span>` : ''}
              </div>
              <small>${esc(fmtInboxTime(l.timestamp))} · ${esc(l.automationName || '')}</small>
            </div>
            <div class="log-tl-body" dir="${detectTextDir(l.commentText)}">${formatInboxRichText(l.commentText || '—')}</div>
            ${l.publicReplySent && l.publicReplySent !== '-' ? `<div class="log-tl-reply" dir="${detectTextDir(l.publicReplySent)}">النتيجة: ${formatInboxRichText(l.publicReplySent)}</div>` : ''}
          </div>
        </div>
      `;
    }).join('') || emptyHtml;
  }
}

window.setLogStatusQuick = function (st) {
  logStatusFilter = st;
  document.querySelectorAll('#logStatusFilters .gfilter').forEach(b => b.classList.toggle('active', b.dataset.lf === st));
  renderLogs();
};
window.filterLogsByUser = function (u) {
  const inp = document.getElementById('logSearchInput');
  if (inp) inp.value = u || '';
  renderLogs();
};
window.filterLogsByAuto = function (name) {
  logAutoFilter = logAutoFilter === name ? 'all' : name;
  renderLogs();
};
window.resetLogFilters = function () {
  logStatusFilter = 'all';
  logAutoFilter = 'all';
  logSourceFilter = 'all';
  logTimeFilter = 'all';
  logPriorityFilter = 'all';
  const inp = document.getElementById('logSearchInput');
  if (inp) inp.value = '';
  document.querySelectorAll('#logStatusFilters .gfilter').forEach(b => b.classList.toggle('active', b.dataset.lf === 'all'));
  renderLogs();
};
window.deleteSingleLog = async function (id) {
  await api(`/api/logs/${id}`, { method: 'DELETE' });
  window.state.logs = (window.state.logs || []).filter(l => l.id !== id);
  renderLogs();
  showToast('تم حذف العملية من السجل');
};
window.openLogDetailModal = function (id) {
  const l = (window.state.logs || []).find(x => x.id === id);
  if (!l) return;
  const body = document.getElementById('logDetailBody');
  const title = document.getElementById('logDetailTitle');
  const stLbl = l.status === 'success' ? 'نجح' : l.status === 'error' ? 'خطأ' : l.status === 'queued' ? 'في الطابور' : 'متجاهل';
  const stCls = l.status === 'success' ? 'badge-success' : l.status === 'error' ? 'badge-danger' : l.status === 'queued' ? 'badge-warning' : 'badge-muted';
  const srcLbl = l.source === 'story_reply' ? 'رد على ستوري' : l.source === 'dm_keyword' ? 'رسالة خاص' : l.source === 'meta_webhook' ? 'حقيقي من ميتا' : l.source === 'system' ? 'النظام' : 'المحاكي';
  const prioMeta = getLogPriorityMeta(getLogPriority(l));
  const matchedAuto = (window.state.automations || []).find(a => a.name === l.automationName);
  const errExplain = l.status === 'error' ? explainLogErrorArabic(l.publicReplySent || l.commentText) : '';
  const summaryCopy = `@${l.username} | ${l.commentText} | ${l.publicReplySent} | ${formatTime(l.timestamp)}`;

  if (title) title.innerHTML = `تفاصيل العملية — <bdi dir="ltr">@${esc(l.username)}</bdi>`;
  if (body) {
    body.innerHTML = `
      <div class="log-detail-grid">
        <div><span>الحالة</span><span class="badge ${stCls}">${stLbl}</span></div>
        <div><span>الأولوية</span>${prioMeta ? `<span class="queue-prio-badge ${prioMeta.cls}">${prioMeta.full}</span>` : '<strong>عادي</strong>'}</div>
        <div><span>المصدر</span><strong>${srcLbl}</strong></div>
        <div><span>الوقت الدقيق</span><strong>${esc(formatTime(l.timestamp))}</strong></div>
        <div><span>الأوتوميشن</span><strong>${esc(l.automationName || '—')}</strong></div>
      </div>
      <div class="log-detail-box">
        <label>الكومنت / الحدث</label>
        <div dir="${detectTextDir(l.commentText)}">${formatInboxRichText(l.commentText || '—')}</div>
      </div>
      <div class="log-detail-box">
        <label>النتيجة / الرد المرسل</label>
        <div dir="${detectTextDir(l.publicReplySent)}">${formatInboxRichText(l.publicReplySent || '—')}</div>
      </div>
      ${errExplain ? `<div class="log-detail-explain"><strong>تفسير السبب:</strong> ${esc(errExplain)}</div>` : ''}
      <div class="modal-actions" style="justify-content:space-between; margin-top:14px;">
        <button type="button" class="btn btn-sm btn-danger-ghost" data-rf-close="logDetailModal" data-rf-action="deleteSingleLog" data-rf-val="${esc(l.id)}">حذف العملية</button>
        <div style="display:flex; gap:8px; flex-wrap:wrap;">
          <button type="button" class="btn btn-sm btn-ghost" data-rf-action="copyRawText" data-rf-val="${esc(summaryCopy)}">نسخ التفاصيل</button>
          ${matchedAuto ? `<button type="button" class="btn btn-sm btn-ghost" data-rf-close="logDetailModal" data-rf-action="openBuilder" data-rf-val="${esc(matchedAuto.id)}">فتح الأوتوميشن</button>` : ''}
          <button type="button" class="btn btn-sm btn-primary" data-rf-close="logDetailModal" data-rf-action="openChatByUsername" data-rf-val="${esc(l.username)}">فتح الشات</button>
        </div>
      </div>
    `;
  }
  document.getElementById('logDetailModal')?.classList.add('open');
};

function renderAccountsAndSettings() {
  const state = window.state;
  const s = state.settings || {};

  // Readiness Bar
  const hasMetaApp = !!(s.metaAppId && (s.hasAppSecret || s.appSecret));
  const oauthAccounts = state.accounts.filter(a => a.connectedVia === 'oauth').length;
  const base = (s.publicBaseUrl || window.location.origin).replace(/\/$/, '');
  const bar = document.getElementById('readinessBar');
  if (bar) {
    const okSvg = `<span class="rd-svg ok"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4"><path d="M20 6 9 17l-5-5"/></svg></span>`;
    const waitSvg = `<span class="rd-svg wait"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="9"/><polyline points="12 7 12 12 15 15"/></svg></span>`;
    bar.innerHTML = `
      <div class="readiness-pill ready">
        ${okSvg}
        <div>
          <strong>1. السيرفر وقاعدة البيانات D1</strong>
          <small class="handle-ltr">${esc(base)}</small>
        </div>
      </div>
      <div class="readiness-pill ${hasMetaApp ? 'ready' : 'pending'}">
        ${hasMetaApp ? okSvg : waitSvg}
        <div>
          <strong>2. بيانات تطبيق ميتا</strong>
          <small>${hasMetaApp ? 'مضبوطة وجاهزة للربط الرسمي' : 'بانتظار بيانات التطبيق'}</small>
        </div>
      </div>
      <div class="readiness-pill ${oauthAccounts > 0 ? 'ready' : 'pending'}">
        ${oauthAccounts > 0 ? okSvg : waitSvg}
        <div>
          <strong>3. الحسابات المربوطة</strong>
          <small>${oauthAccounts > 0 ? `${oauthAccounts} حساب مربوط وشغّال` : 'اضغط ربط الحسابات تحت'}</small>
        </div>
      </div>
    `;
  }

  document.getElementById('accountsCountBadge').textContent = `${state.accounts.length} حساب مربوط`;
  document.getElementById('connectedAccountsList').innerHTML = state.accounts.map(a => {
    const isFb = a.platform === 'facebook';
    const isOauth = a.connectedVia === 'oauth';
    const whBadge = isOauth
      ? (a.webhookSubscribed
          ? ' · <span style="color:#4ade80;">Webhook شغّال ✓</span>'
          : ' · <span style="color:#fbbf24;" title="' + esc(a.webhookError || 'اضغط Authorize تاني لتفعيل Webhook الصفحة') + '">اضغط Authorize لتفعيل Webhook</span>')
      : '';
    const modeLabel = isOauth ? 'مربوط رسميًا (OAuth)' : 'جاهز للتجربة (محاكي)';
    const appBadge = isOauth
      ? ((a.metaAppKey && a.metaAppKey !== 'primary')
          ? ` · <span style="color:#c4b5fd;">التطبيق الإضافي</span>`
          : ` · <span style="color:#93c5fd;">التطبيق الرئيسي</span>`)
      : '';
    return `
      <div class="account-card">
        <div class="account-card-left">
          <div class="platform-ico ${isFb ? 'fb' : 'ig'}">${window.platformLogoSvg(isFb ? 'facebook' : 'instagram', 24)}</div>
          <div>
            <strong class="handle-ltr">${esc(a.handle)}</strong>
            <div class="auto-meta">${esc(a.name)} · <span style="color:#86efac;">${modeLabel}</span>${appBadge}${whBadge}</div>
          </div>
        </div>
        <div style="display:flex; gap:6px; align-items:center;">
          ${isOauth ? `<button type="button" class="btn btn-sm btn-ghost" onclick="syncAccountPostsUI('${a.id}')" title="تحديث أحدث الريلز والكاروسيل"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/></svg></button>` : ''}
          <button type="button" class="btn btn-sm btn-danger-ghost" onclick="removeAccount('${a.id}')">فصل</button>
        </div>
      </div>
    `;
  }).join('') || '<div class="empty-state-sm">لسه ما ربطتش أي حساب، اضغط Authorize فوق!</div>';

  document.getElementById('sMetaAppId').value = s.metaAppId || '';
  const secInput = document.getElementById('sAppSecret');
  if (secInput) {
    secInput.value = '';
    secInput.placeholder = s.hasAppSecret ? 'محفوظ ومشفّر (اتركه فارغًا للإبقاء عليه)' : 'أدخل Meta App Secret';
  }
  document.getElementById('sPublicBaseUrl').value = s.publicBaseUrl || window.location.origin;
  document.getElementById('sVerifyToken').value = s.verifyToken || 'replyflow_verify_2026';
  document.getElementById('sMode').value = s.mode || 'simulator';
  window.enhanceAllSelects?.();

  // Safety & Optional Eco Features UI Sync
  const pausedEl = document.getElementById('sGlobalPaused');
  if (pausedEl) pausedEl.checked = !!s.globalPaused;

  const syncEcoCard = (inputId, lblId, cardId, on) => {
    const inp = document.getElementById(inputId);
    if (inp) inp.checked = !!on;
    const lbl = document.getElementById(lblId);
    if (lbl) {
      lbl.textContent = on ? 'مفعّل' : 'مقفول · موفّر';
      lbl.classList.toggle('is-on', !!on);
    }
    const card = document.getElementById(cardId);
    if (card) card.classList.toggle('is-on', !!on);
  };
  syncEcoCard('sEnableInbox', 'sEnableInboxLbl', 'ecoCardInbox', s.enableInbox === true);
  syncEcoCard('sEnableContacts', 'sEnableContactsLbl', 'ecoCardContacts', s.enableContacts === true);
  syncEcoCard('sEnableLinkHub', 'sEnableLinkHubLbl', 'ecoCardLinkHub', s.enableLinkHub === true);

  const offCount = [s.enableInbox !== true, s.enableContacts !== true, s.enableLinkHub !== true].filter(Boolean).length;
  const ecoPill = document.getElementById('ecoStatusPill');
  if (ecoPill) {
    ecoPill.textContent = offCount === 3
      ? 'أقصى توفير نشط (3/3 مقفولة) ✓'
      : (offCount > 0 ? `توفير جزئي (${offCount}/3 مقفولة)` : 'كل الميزات مفعّلة');
    ecoPill.className = `usage-pill ${offCount === 3 ? 'ok' : (offCount > 0 ? 'warn' : 'muted')}`;
  }
  const isLightNow = document.body.getAttribute('data-theme') === 'light';
  document.getElementById('themeSegDark')?.classList.toggle('active', !isLightNow);
  document.getElementById('themeSegLight')?.classList.toggle('active', isLightNow);
  if (s.uiLang && !localStorage.getItem('replyflow_lang') && window.RF_I18N) {
    window.RF_I18N.applyLang(s.uiLang, { skipRerender: true });
  }
  window.RF_I18N?.syncLangButtons?.(window.RF_I18N.getLang());
  const maxDmsEl = document.getElementById('sMaxDmsPerHour');
  if (maxDmsEl) {
    maxDmsEl.value = s.maxDmsPerHour || 700;
    document.getElementById('maxDmsVal').textContent = `${maxDmsEl.value} / ساعة`;
  }
  const minDEl = document.getElementById('sMinDelay');
  if (minDEl) minDEl.value = s.minDelaySec ?? 2;
  const maxDEl = document.getElementById('sMaxDelay');
  if (maxDEl) maxDEl.value = s.maxDelaySec ?? 6;
  const apOnEl = document.getElementById('sDelayApologyEnabled');
  const apTxtEl = document.getElementById('sDelayApologyText');
  const apWrapEl = document.getElementById('sDelayApologyWrap');
  const apLenEl = document.getElementById('sDelayApologyLen');
  const apOn = s.delayApologyEnabled !== false;
  const apTxt = s.delayApologyText ?? 'آسف على التأخير بسبب الضغط الكبير 🙏';
  if (apOnEl) apOnEl.checked = apOn;
  if (apTxtEl) apTxtEl.value = apTxt;
  if (apWrapEl) apWrapEl.style.opacity = apOn ? '1' : '0.45';
  if (apLenEl) apLenEl.textContent = `${Array.from(String(apTxt)).length} / 80 حرف`;
  const nestedEl = document.getElementById('sIgnoreNestedReplies');
  if (nestedEl) nestedEl.checked = s.ignoreNestedReplies !== false;
  const maxFailEl = document.getElementById('sMaxFailedFollowChecks');
  if (maxFailEl) maxFailEl.value = s.maxFailedFollowChecks ?? 4;
  const bypassEl = document.getElementById('sTestBypassHandles');
  if (bypassEl) bypassEl.value = s.testBypassHandles || '';

  const qBox = document.getElementById('queueStatsBox');
  if (qBox) {
    const pendingQ = (state.queue || []).length;
    const liveCalls1h = window._lastUsageData?.meta?.app?.calls1h ?? 0;
    const cfToday = window._lastUsageData?.cloudflare?.workerRequests?.used ?? (state.dailyRequests?.count || 0);
    qBox.innerHTML = `
      <div class="q-stat"><span>في الطابور الآن</span><strong>${pendingQ}</strong></div>
      <div class="q-stat"><span>طلبات ميتا آخر ساعة</span><strong>${liveCalls1h}</strong></div>
      <div class="q-stat"><span>قاعدة البيانات المجانية</span><strong>D1 · 100K/يوم</strong></div>
      <div class="q-stat"><span>طلبات السيرفر اليوم</span><strong>${cfToday} / 100K</strong></div>
    `;
  }

  // Secondary Meta Apps card inside Settings -> السيرفر و Meta
  const secApps = Array.isArray(s.metaApps) ? s.metaApps.filter(m => m?.key && m.key !== 'primary') : [];
  const secCard = document.getElementById('secondaryMetaAppsCard');
  const secList = document.getElementById('secondaryMetaAppsList');
  if (secCard && secList) {
    if (secApps.length) {
      secCard.style.display = '';
      secList.innerHTML = secApps.map(m => `
        <div class="usage-acc-card">
          <div class="usage-acc-head">
            <div>
              <strong>${esc(m.label || m.key)}</strong>
              <small class="handle-ltr">App ID: ${esc(m.appId)}</small>
            </div>
            <span class="usage-pill ok">${m.hasSecret ? 'مفعل ومعزول ✓' : 'ناقص App Secret'}</span>
          </div>
          <div class="hint" style="margin:0 0 8px; font-size:11.5px; word-break:break-all;">
            Webhook: <code class="handle-ltr">${esc(base)}/webhook/${esc(m.key)}</code>
          </div>
          <div style="display:flex; gap:8px; flex-wrap:wrap;">
            <a href="/auth/meta/start?platform=instagram&appKey=${encodeURIComponent(m.key)}" class="btn btn-sm btn-primary" style="text-decoration:none;">ربط / تحديث حسابات التطبيق</a>
          </div>
        </div>
      `).join('');
    } else {
      secCard.style.display = 'none';
    }
  }

  const pinEl = document.getElementById('sAdminPin');
  if (pinEl) {
    pinEl.value = '';
    pinEl.placeholder = s.hasAdminPin ? 'كلمة السر مفعّلة (اكتب جديدة للتغيير)' : 'سيبها فاضية لو مش عايز قفل';
  }
  const clearPinBtn = document.getElementById('sClearPinBtn');
  if (clearPinBtn) clearPinBtn.style.display = s.hasAdminPin ? 'inline-flex' : 'none';
  const tgTok = document.getElementById('sTgToken');
  if (tgTok) {
    tgTok.value = '';
    tgTok.placeholder = s.hasTelegramBotToken ? 'محفوظ بالفعل (اتركه فارغًا للإبقاء عليه)' : 'اختياري';
  }
  const tgChat = document.getElementById('sTgChatId');
  if (tgChat) tgChat.value = s.telegramChatId || '';
  const utmEl = document.getElementById('sAutoUtm');
  if (utmEl) utmEl.checked = s.autoUtm !== false;

  document.getElementById('oauthCallbackPreview').textContent = `${base}/auth/meta/callback`;
  document.getElementById('webhookUrlPreview').textContent = `${base}/webhook`;
}

window.syncAccountPostsUI = async function (id) {
  try {
    showToast('جاري تحديث أحدث الريلز والمنشورات...');
    const res = await api(`/api/accounts/${id}/sync-posts`, { method: 'POST' });
    showToast(`تم سحب ${res.synced} منشور جديد (الإجمالي: ${res.totalPosts})`);
    await loadState();
  } catch (err) {
    showToast(err.message);
  }
};

window.removeAccount = async function (id) {
  if (!(await confirmDialog('متأكد إنك عايز تفصل الحساب ده؟', 'فصل الحساب'))) return;
  await api(`/api/accounts/${id}`, { method: 'DELETE' });
  if (selectedAccountFilter === id) selectedAccountFilter = 'all';
  showToast('تم فصل الحساب');
  await loadState();
};

function startAuthorize(platform) {
  const s = window.state.settings || {};
  // If user already configured Meta App ID -> redirect directly to official Meta OAuth Authorize screen!
  if (s.metaAppId && s.metaAppId.trim()) {
    window.location.href = `/auth/meta/start?platform=${encodeURIComponent(platform)}`;
    return;
  }

  // Otherwise open friendly 1-click modal to connect right away or configure Meta App ID once
  authModalPlatform = platform;
  const isFb = platform === 'facebook';
  document.getElementById('authModalTitle').innerHTML = `<span class="inline-plat-row">${window.platformLogoSvg(isFb ? 'facebook' : 'instagram', 18)}<span>${isFb ? 'ربط صفحة فيسبوك' : 'ربط حساب إنستجرام'}</span></span>`;
  document.getElementById('authHandleLabel').textContent = isFb ? 'اسم صفحة الفيسبوك' : 'اسم حساب الإنستجرام (مثال: @your_account)';
  document.getElementById('authHandleInput').placeholder = isFb ? 'مثال: My Brand Page' : '@username';
  document.getElementById('authHandleInput').value = '';
  document.getElementById('authNameInput').value = '';
  document.getElementById('authModal').classList.add('open');
}

/* --- EVENTS --- */
document.addEventListener('DOMContentLoaded', () => {
  window.FlowBuilder.initEvents();
  updateFollowBtnUI();

  // Handle OAuth callback query status
  const params = new URLSearchParams(window.location.search);
  if (params.get('auth') === 'success') {
    const pCnt = params.get('pages');
    const iCnt = params.get('ig');
    const detail = pCnt !== null ? ` (صفحات: ${pCnt} · إنستجرام: ${iCnt})` : '';
    showToast(`تم الربط من Meta بنجاح${detail}`);
    history.replaceState({}, '', '/');
  } else if (params.get('auth') === 'error') {
    showToast('حصل خطأ في الربط مع Meta: ' + (params.get('msg') || 'تأكد من بيانات App'));
    history.replaceState({}, '', '/');
  }

  // Custom Confirm Modal (#93)
  function resolveConfirm(val) {
    document.getElementById('confirmModal')?.classList.remove('open');
    if (confirmResolver) { confirmResolver(val); confirmResolver = null; }
  }
  document.getElementById('confirmYesBtn')?.addEventListener('click', () => resolveConfirm(true));
  document.getElementById('confirmNoBtn')?.addEventListener('click', () => resolveConfirm(false));
  document.getElementById('confirmCancelX')?.addEventListener('click', () => resolveConfirm(false));

  // Zen Mode & Shortcuts Modal
  document.getElementById('zenModeBtn')?.addEventListener('click', () => {
    document.body.classList.toggle('zen-mode');
    setTimeout(() => window.FlowBuilder.centerCanvas(), 60);
  });
  document.getElementById('shortcutsHelpBtn')?.addEventListener('click', () => {
    document.getElementById('shortcutsModal')?.classList.add('open');
  });
  document.getElementById('closeShortcutsBtn')?.addEventListener('click', () => {
    document.getElementById('shortcutsModal')?.classList.remove('open');
  });

  // Logs Status Filters (#83)
  document.querySelectorAll('#logStatusFilters .gfilter').forEach(btn => {
    btn.onclick = () => {
      logStatusFilter = btn.dataset.lf;
      document.querySelectorAll('#logStatusFilters .gfilter').forEach(b => b.classList.toggle('active', b === btn));
      renderLogs();
    };
  });

  // Mobile Bottom Nav (#89)
  document.querySelectorAll('#mobileBottomNav .mb-item').forEach(btn => {
    btn.onclick = () => switchView(btn.dataset.view);
  });

  // Network Online/Offline Banner (#95)
  const syncNet = () => document.body.classList.toggle('is-offline', !navigator.onLine);
  window.addEventListener('online', syncNet);
  window.addEventListener('offline', syncNet);
  syncNet();

  // Simulator Segmented Follower Switch (#64)
  document.querySelectorAll('#simFollowSeg .sf-opt').forEach(btn => {
    btn.onclick = async () => {
      const nextFollow = btn.dataset.follow === 'true';
      if (nextFollow === simIsFollowing) return;
      simIsFollowing = nextFollow;
      updateFollowBtnUI();
      const username = document.getElementById('simUsername')?.value?.trim() || 'youssef_99';
      if (simIsFollowing) {
        appendSimDmNote(`✅ @${username} بقى متابع للحساب دلوقتي!`);
        const res = await api('/api/simulate/follow', { method: 'POST', body: JSON.stringify({ username }) });
        if (res.autoSent && res.dm) {
          addSimTrace('✓ تابع ← أُرسل اللينك أوتوماتيك');
          setTimeout(() => { appendSimDmBubble(res.dm, username); loadState(); }, 400);
        }
      } else {
        appendSimDmNote(`↩️ التبديل لوضع "زائر جديد (غير متابع)"`);
      }
    };
  });

  // Collapsible Sidebar (#3) + Brand Accent Swatches (#4)
  if (localStorage.getItem('replyflow_sb') === 'collapsed') document.body.classList.add('sidebar-collapsed');
  document.getElementById('collapseSidebarBtn')?.addEventListener('click', () => {
    const collapsed = document.body.classList.toggle('sidebar-collapsed');
    localStorage.setItem('replyflow_sb', collapsed ? 'collapsed' : 'open');
  });

  const savedAccent = localStorage.getItem('replyflow_accent');
  if (savedAccent) document.documentElement.style.setProperty('--primary', savedAccent);
  document.querySelectorAll('#accentSwatches .swatch').forEach(sw => {
    if (sw.dataset.accent === (savedAccent || '#7c3aed')) sw.classList.add('active');
    sw.onclick = () => {
      document.documentElement.style.setProperty('--primary', sw.dataset.accent);
      document.documentElement.style.setProperty('--primary-hover', sw.dataset.accent);
      localStorage.setItem('replyflow_accent', sw.dataset.accent);
      document.querySelectorAll('#accentSwatches .swatch').forEach(s => s.classList.toggle('active', s === sw));
      showToast('تم تغيير لون البراند ✓');
    };
  });

  // Admin PIN Login Form (#87)
  document.getElementById('pinLoginForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('/api/auth/login', { method: 'POST', body: JSON.stringify({ pin: document.getElementById('pinLoginInput').value }) });
      document.getElementById('pinLockScreen').style.display = 'none';
      await loadState();
    } catch (err) {
      showToast(err.message);
    }
  });

  // Folder Filters (#6)
  document.querySelectorAll('#autoFolderFilters .gfilter').forEach(btn => {
    btn.onclick = () => {
      autoFolderFilter = btn.dataset.ff;
      document.querySelectorAll('#autoFolderFilters .gfilter').forEach(b => b.classList.toggle('active', b === btn));
      renderAutomations();
    };
  });

  // Unified Inbox Events (#75 + #26 + Pin + Search + Quick Replies + Delete + Live Send)
  document.getElementById('inboxPauseBotToggle')?.addEventListener('change', async (e) => {
    if (!activeInboxThreadId) return;
    await api(`/api/inbox/${activeInboxThreadId}`, { method: 'PATCH', body: JSON.stringify({ pausedBot: e.target.checked }) });
    showToast(e.target.checked ? 'تم إيقاف البوت للمحادثة دي (وضع الرد اليدوي)' : 'تم إعادة تشغيل البوت للمحادثة');
    await loadState();
  });

  document.getElementById('inboxRefreshBtn')?.addEventListener('click', async () => {
    const btn = document.getElementById('inboxRefreshBtn');
    btn?.classList.add('is-spinning');
    try {
      const res = await api('/api/inbox/sync', { method: 'POST' });
      await loadState();
      if (res?.syncedMsgs > 0) {
        showToast(`تم سحب ${res.syncedMsgs} رسالة من إنستجرام/فيسبوك ✓`);
      } else if (res?.errors?.length) {
        showToast(`تم التحديث (تنبيه Meta: ${res.errors[0]})`);
      } else {
        showToast('كل المحادثات والرسايل محدثة ✓');
      }
    } finally {
      setTimeout(() => btn?.classList.remove('is-spinning'), 350);
    }
  });

  document.getElementById('inboxPinBtn')?.addEventListener('click', async () => {
    if (!activeInboxThreadId) return;
    const thr = (window.state.inbox || []).find(t => t.id === activeInboxThreadId);
    if (!thr) return;
    const nextPinned = !thr.pinned;
    await api(`/api/inbox/${activeInboxThreadId}`, { method: 'PATCH', body: JSON.stringify({ pinned: nextPinned }) });
    showToast(nextPinned ? 'تم تثبيت المحادثة بالأعلى 📌' : 'تم إلغاء التثبيت');
    await loadState();
  });

  document.getElementById('inboxUnreadBtn')?.addEventListener('click', async () => {
    if (!activeInboxThreadId) return;
    await api(`/api/inbox/${activeInboxThreadId}`, { method: 'PATCH', body: JSON.stringify({ unread: true }) });
    const thr = (window.state.inbox || []).find(t => t.id === activeInboxThreadId);
    if (thr) thr.unread = true;
    showToast('تم تحديد المحادثة كغير مقروءة ✓');
    renderInbox();
  });

  document.getElementById('inboxCrmBtn')?.addEventListener('click', () => {
    const cid = document.getElementById('inboxCrmBtn')?.dataset.cid;
    if (cid) openContactModal(cid);
  });

  document.getElementById('inboxDeleteBtn')?.addEventListener('click', async () => {
    if (!activeInboxThreadId) return;
    const thr = (window.state.inbox || []).find(t => t.id === activeInboxThreadId);
    const ok = await confirmDialog(`متأكد إنك عايز تحذف محادثة @${thr?.username || ''} من صندوق الرسائل؟`, 'حذف المحادثة');
    if (!ok) return;
    await api(`/api/inbox/${activeInboxThreadId}`, { method: 'DELETE' });
    activeInboxThreadId = null;
    showToast('تم حذف المحادثة ✓');
    await loadState();
  });

  document.getElementById('inboxChatSearchToggle')?.addEventListener('click', () => {
    const bar = document.getElementById('inboxChatSearchBar');
    if (!bar) return;
    const willOpen = bar.style.display === 'none';
    bar.style.display = willOpen ? 'flex' : 'none';
    if (willOpen) {
      document.getElementById('inboxChatSearchInput')?.focus();
    } else {
      inboxChatSearchQuery = '';
      const inp = document.getElementById('inboxChatSearchInput');
      if (inp) inp.value = '';
      renderInbox();
    }
  });

  document.getElementById('inboxChatSearchClose')?.addEventListener('click', () => {
    const bar = document.getElementById('inboxChatSearchBar');
    if (bar) bar.style.display = 'none';
    inboxChatSearchQuery = '';
    const inp = document.getElementById('inboxChatSearchInput');
    if (inp) inp.value = '';
    renderInbox();
  });

  document.getElementById('inboxChatSearchInput')?.addEventListener('input', (e) => {
    inboxChatSearchQuery = e.target.value || '';
    renderInbox();
  });

  document.querySelectorAll('#inboxQuickReplies .inbox-qr-chip').forEach(btn => {
    btn.addEventListener('click', () => {
      const inp = document.getElementById('inboxManualInput');
      if (!inp) return;
      inp.value = btn.dataset.qr || btn.textContent.trim();
      inp.focus();
    });
  });

  const inboxFeedEl = document.getElementById('inboxMessagesFeed');
  const inboxScrollBtn = document.getElementById('inboxScrollDownBtn');
  inboxFeedEl?.addEventListener('scroll', () => {
    if (!inboxScrollBtn) return;
    const distFromBottom = inboxFeedEl.scrollHeight - inboxFeedEl.scrollTop - inboxFeedEl.clientHeight;
    inboxScrollBtn.style.display = distFromBottom > 140 ? 'inline-flex' : 'none';
  });
  inboxScrollBtn?.addEventListener('click', () => {
    inboxFeedEl?.scrollTo({ top: inboxFeedEl.scrollHeight, behavior: 'smooth' });
  });

  document.getElementById('inboxManualReplyForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const inp = document.getElementById('inboxManualInput');
    const text = inp.value.trim();
    if (!text || !activeInboxThreadId) return;
    inp.value = '';
    const res = await api(`/api/inbox/${activeInboxThreadId}/reply`, { method: 'POST', body: JSON.stringify({ text }) });
    if (res?.metaDelivered) showToast('تم إرسال الرد مباشرة على إنستجرام ✓');
    else if (res?.metaError) showToast(`تم حفظ الرد محليًا (تنبيه Meta: ${res.metaError})`);
    await loadState();
  });

  // Mini Link Hub Events (#42)
  document.getElementById('addHubLinkBtn')?.addEventListener('click', () => {
    hubLinksDraft.push({ id: 'lh_' + Date.now(), label: 'رابط جديد', url: 'https://example.com', clicks: 0 });
    renderHubLinksEditor();
  });
  document.getElementById('linkHubForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    await api('/api/link-hub', {
      method: 'PUT',
      body: JSON.stringify({
        slug: document.getElementById('hubSlug').value.trim() || 'links',
        title: document.getElementById('hubTitle').value.trim(),
        bio: document.getElementById('hubBio').value.trim(),
        links: hubLinksDraft
      })
    });
    showToast('تم حفظ صفحة الروابط بنجاح ✓');
    await loadState();
  });

  // Printable Sponsor Report (#83)
  document.getElementById('printSponsorReportBtn')?.addEventListener('click', () => {
    window.print();
  });

  // Webhook Payload Tester (#96)
  document.getElementById('runWebhookTestBtn')?.addEventListener('click', async () => {
    const res = await api('/api/test-webhook', { method: 'POST' });
    const el = document.getElementById('webhookTestResult');
    if (el) el.textContent = `✓ السيرفر جاهز لاستقبال Meta Webhooks على ${res.webhookUrl} (Verify Token: ${res.verifyToken})`;
    showToast('Webhook جاهز 100% ✓');
  });

  // Theme Switcher (Dark / Light persisted in localStorage)
  const savedTheme = localStorage.getItem('replyflow_theme');
  if (savedTheme === 'light') document.body.setAttribute('data-theme', 'light');
  document.getElementById('themeToggleBtn')?.addEventListener('click', () => {
    const isLight = document.body.getAttribute('data-theme') === 'light';
    if (isLight) {
      document.body.removeAttribute('data-theme');
      localStorage.setItem('replyflow_theme', 'dark');
    } else {
      document.body.setAttribute('data-theme', 'light');
      localStorage.setItem('replyflow_theme', 'light');
    }
  });

  // Safe Global Delegated Action Dispatcher (Eliminates inline onclick XSS & fixes Contacts row bubbling!)
  document.addEventListener('click', (e) => {
    const actEl = e.target.closest('[data-rf-action]');
    if (actEl) {
      e.stopPropagation();
      const closeId = actEl.dataset.rfClose;
      if (closeId) document.getElementById(closeId)?.classList.remove('open');
      const act = actEl.dataset.rfAction;
      const val = actEl.dataset.rfVal || '';
      if (act === 'copyRawText') window.copyRawText?.(val);
      else if (act === 'filterLogsByUser') window.filterLogsByUser?.(val);
      else if (act === 'filterLogsByAuto') window.filterLogsByAuto?.(val);
      else if (act === 'openChatByUsername') window.openChatByUsername?.(val);
      else if (act === 'filterByCrmTag') window.filterByCrmTag?.(val);
      else if (act === 'openLogsForAuto') window.openLogsForAuto?.(val);
      else if (act === 'openBuilder') window.openBuilder?.(val);
      else if (act === 'openDuplicateModal') window.openDuplicateModal?.(val);
      else if (act === 'deleteAutomation') window.deleteAutomation?.(val);
      else if (act === 'deleteSingleLog') window.deleteSingleLog?.(val);
      else if (act === 'switchView') switchView(val);
      return;
    }
    if (e.target.closest('[data-rf-stop="1"], a, button, input, label')) return;
    const contactRow = e.target.closest('[data-rf-contact]');
    if (contactRow && contactRow.dataset.rfContact) {
      window.openContactModal?.(contactRow.dataset.rfContact);
    }
  });

  // Unsaved-Changes Guard on Page Reload & Topbar Metadata Edits
  window.addEventListener('beforeunload', (e) => {
    if (document.body.classList.contains('builder-mode') && window.FlowBuilder?.hasUnsaved?.()) {
      e.preventDefault();
      e.returnValue = '';
    }
  });
  ['bName', 'bFolder', 'bActive'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.addEventListener(id === 'bName' ? 'input' : 'change', () => window.FlowBuilder?.markDirty?.());
  });

  // Command Palette (Ctrl+K) with Keyboard Arrow/Enter Navigation
  let cmdItemsCache = [];
  let cmdActiveIdx = 0;
  function updateCmdHighlight() {
    const wrap = document.getElementById('cmdResults');
    if (!wrap) return;
    wrap.querySelectorAll('[data-cmdi]').forEach((btn, i) => {
      btn.classList.toggle('is-active', i === cmdActiveIdx);
      if (i === cmdActiveIdx) btn.scrollIntoView({ block: 'nearest' });
    });
  }
  function renderCmdResults(query = '') {
    const q = query.trim().toLowerCase();
    const s = window.state?.settings || {};
    const items = [
      { label: 'لوحة التحكم والإحصائيات', sub: 'صفحة', action: () => switchView('dashboard') },
      { label: 'الأوتوميشنز', sub: 'صفحة', action: () => switchView('automations') },
      ...(s.enableInbox === true ? [{ label: 'صندوق الرسايل الموحّد', sub: 'صفحة', action: () => switchView('inbox') }] : []),
      ...(s.enableLinkHub === true ? [{ label: 'صفحة الروابط السريعة', sub: 'صفحة', action: () => switchView('linkhub') }] : []),
      ...(s.enableContacts === true ? [{ label: 'المتابعين والعملاء', sub: 'صفحة', action: () => switchView('contacts') }] : []),
      { label: 'سجل العمليات', sub: 'صفحة', action: () => switchView('logs') },
      { label: 'إنشاء أوتوميشن جديد', sub: 'إجراء سريع', action: () => openBuilder(null) },
      { label: 'أوتوميشن رد على الستوري', sub: 'إجراء سريع', action: () => openBuilder(null, 'story_reply') },
      { label: 'قوالب جاهزة بضغطة واحدة', sub: 'قوالب', action: async () => { if (await switchView('automations')) document.getElementById('templatesModal')?.classList.add('open'); } },
      { label: 'مراقبة الاستهلاك والحدود', sub: 'صفحة', action: () => switchView('usage') },
      { label: 'الميزات الاختيارية وتوفير الاستهلاك', sub: 'إعدادات', action: async () => { if (await switchView('settings')) document.querySelector('.stab[data-stab="features"]')?.click(); } },
      { label: 'إعدادات الأمان والسرعة', sub: 'إعدادات', action: async () => { if (await switchView('settings')) document.querySelector('.stab[data-stab="safety"]')?.click(); } },
      { label: 'ربط حساب إنستجرام / فيسبوك', sub: 'إعدادات', action: async () => { if (await switchView('settings')) document.querySelector('.stab[data-stab="accounts"]')?.click(); } },
      { label: 'السيرفر والنسخ الاحتياطي', sub: 'إعدادات', action: async () => { if (await switchView('settings')) document.querySelector('.stab[data-stab="cloud"]')?.click(); } },
      { label: 'تبديل الوضع الليلي / النهاري', sub: 'مظهر', action: () => document.getElementById('themeToggleBtn')?.click() },
      ...(window.state.automations || []).map(a => ({
        label: `فتح النودز: ${a.name}`,
        sub: a.active ? 'شغّال' : 'متوقف',
        action: () => openBuilder(a.id)
      }))
    ].filter(it => !q || it.label.toLowerCase().includes(q) || it.sub.toLowerCase().includes(q));

    cmdItemsCache = items;
    cmdActiveIdx = 0;
    const wrap = document.getElementById('cmdResults');
    if (!wrap) return;
    wrap.innerHTML = items.map((it, idx) => `
      <button type="button" class="cmd-item ${idx === 0 ? 'is-active' : ''}" data-cmdi="${idx}">
        <span>${esc(it.label)}</span>
        <small>${esc(it.sub)}</small>
      </button>
    `).join('') || '<div class="empty-state-sm">مفيش نتائج</div>';
    wrap.querySelectorAll('[data-cmdi]').forEach(btn => {
      btn.onclick = () => {
        document.getElementById('cmdPaletteModal')?.classList.remove('open');
        items[Number(btn.dataset.cmdi)].action();
      };
    });
  }
  document.getElementById('cmdSearchInput')?.addEventListener('keydown', (e) => {
    if (!cmdItemsCache.length) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      cmdActiveIdx = (cmdActiveIdx + 1) % cmdItemsCache.length;
      updateCmdHighlight();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      cmdActiveIdx = (cmdActiveIdx - 1 + cmdItemsCache.length) % cmdItemsCache.length;
      updateCmdHighlight();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const chosen = cmdItemsCache[cmdActiveIdx];
      if (chosen) {
        document.getElementById('cmdPaletteModal')?.classList.remove('open');
        chosen.action();
      }
    }
  });

  function openCmdPalette() {
    const modal = document.getElementById('cmdPaletteModal');
    const inp = document.getElementById('cmdSearchInput');
    if (!modal || !inp) return;
    inp.value = '';
    renderCmdResults('');
    modal.classList.add('open');
    setTimeout(() => inp.focus(), 30);
  }

  document.getElementById('cmdKBtn')?.addEventListener('click', openCmdPalette);
  document.getElementById('cmdSearchInput')?.addEventListener('input', (e) => renderCmdResults(e.target.value));
  document.getElementById('cmdPaletteModal')?.addEventListener('click', (e) => {
    if (e.target.id === 'cmdPaletteModal') e.target.classList.remove('open');
  });
  window.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      openCmdPalette();
    } else if (e.key === 'Escape') {
      document.querySelectorAll('.modal-backdrop.open').forEach(m => m.classList.remove('open'));
    }
  });

  // CRM Contact Edit / Create Modal + Labels Chips + Bulk + Sync + Logs Controls
  document.getElementById('closeContactModalBtn')?.addEventListener('click', () => {
    document.getElementById('contactModal')?.classList.remove('open');
  });
  document.getElementById('closeLogDetailBtn')?.addEventListener('click', () => {
    document.getElementById('logDetailModal')?.classList.remove('open');
  });
  document.querySelectorAll('#cePresetTags .ce-preset-chip').forEach(btn => {
    btn.addEventListener('click', () => {
      const t = btn.dataset.ptag;
      if (ceTagsDraft.includes(t)) ceTagsDraft = ceTagsDraft.filter(x => x !== t);
      else ceTagsDraft.push(t);
      renderCeTagsChips();
    });
  });
  document.getElementById('ceTagAddInput')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ',' || e.key === '،') {
      e.preventDefault();
      addCeTag(e.target.value);
      e.target.value = '';
    } else if (e.key === 'Backspace' && !e.target.value && ceTagsDraft.length) {
      ceTagsDraft.pop();
      renderCeTagsChips();
    }
  });
  document.getElementById('contactEditForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const pendingTag = document.getElementById('ceTagAddInput')?.value.trim();
    if (pendingTag) { addCeTag(pendingTag); document.getElementById('ceTagAddInput').value = ''; }
    const payload = {
      whatsapp: document.getElementById('ceWhatsapp').value.trim(),
      email: document.getElementById('ceEmail').value.trim(),
      notes: document.getElementById('ceNotes').value.trim(),
      isFollower: !!document.getElementById('ceIsFollower')?.checked,
      starred: !!document.getElementById('ceStarred')?.checked,
      tags: [...ceTagsDraft]
    };
    if (editingContactId) {
      await api(`/api/contacts/${editingContactId}`, { method: 'PATCH', body: JSON.stringify(payload) });
      showToast('تم حفظ تعديلات العميل');
    } else {
      const uname = document.getElementById('ceUsername').value.trim();
      if (!uname) return showToast('اكتب اسم الحساب أولاً');
      await api('/api/contacts', {
        method: 'POST',
        body: JSON.stringify({ ...payload, username: uname, platform: document.getElementById('cePlatform').value })
      });
      showToast('تمت إضافة العميل بنجاح');
    }
    document.getElementById('contactModal')?.classList.remove('open');
    await loadState();
  });
  document.getElementById('ceDeleteBtn')?.addEventListener('click', async () => {
    if (!editingContactId) return;
    if (!(await confirmDialog('متأكد إنك عايز تحذف العميل ده؟', 'حذف العميل'))) return;
    await api(`/api/contacts/${editingContactId}`, { method: 'DELETE' });
    document.getElementById('contactModal')?.classList.remove('open');
    showToast('تم حذف العميل');
    await loadState();
  });

  // Contacts Toolbar Events
  document.getElementById('contactSearchClear')?.addEventListener('click', () => {
    const inp = document.getElementById('contactSearch');
    if (inp) inp.value = '';
    renderContacts();
  });
  document.getElementById('crmPlatformFilter')?.addEventListener('change', (e) => { crmPlatformFilter = e.target.value; renderContacts(); });
  document.getElementById('crmStatusFilter')?.addEventListener('change', (e) => { crmStatusFilter = e.target.value; renderContacts(); });
  document.getElementById('crmSortSelect')?.addEventListener('change', (e) => {
    crmSortMode = e.target.value;
    localStorage.setItem('replyflow_crm_sort', crmSortMode);
    renderContacts();
  });
  document.querySelectorAll('#crmViewToggle [data-cview]').forEach(btn => {
    btn.addEventListener('click', () => {
      crmViewMode = btn.dataset.cview || 'table';
      localStorage.setItem('replyflow_crm_view', crmViewMode);
      renderContacts();
    });
  });
  document.getElementById('crmAddNewBtn')?.addEventListener('click', () => openContactModal(null));
  document.getElementById('crmSyncInboxBtn')?.addEventListener('click', async () => {
    const res = await api('/api/contacts/sync-from-inbox', { method: 'POST' });
    showToast(`تم استيراد ${res.added} وتحديث ${res.updated} متابع (الإجمالي: ${res.total})`);
    await loadState();
  });
  document.getElementById('crmCopyPhonesBtn')?.addEventListener('click', async () => {
    const phones = getFilteredContacts().map(c => c.whatsapp).filter(Boolean);
    if (!phones.length) return showToast('مفيش أرقام واتساب في القائمة الظاهرة');
    await copyRawText(phones.join('\n'));
    showToast(`تم نسخ ${phones.length} رقم واتساب`);
  });
  document.getElementById('crmSelectAll')?.addEventListener('change', (e) => {
    const list = getFilteredContacts();
    if (e.target.checked) list.forEach(c => crmSelectedIds.add(c.id));
    else list.forEach(c => crmSelectedIds.delete(c.id));
    updateCrmBulkBar();
    renderContacts();
  });
  document.getElementById('crmBulkClearBtn')?.addEventListener('click', () => {
    crmSelectedIds.clear();
    updateCrmBulkBar();
    renderContacts();
  });
  document.getElementById('crmBulkAddTagBtn')?.addEventListener('click', async () => {
    const inp = document.getElementById('crmBulkTagInput');
    const tag = inp?.value.trim();
    if (!tag || !crmSelectedIds.size) return showToast('اكتب اسم التصنيف الأول');
    await api('/api/contacts/bulk', { method: 'POST', body: JSON.stringify({ ids: [...crmSelectedIds], action: 'add_tag', tag }) });
    inp.value = '';
    showToast(`تم إضافة تصنيف «${tag}» للمحددين`);
    await loadState();
  });
  document.getElementById('crmBulkStarBtn')?.addEventListener('click', async () => {
    if (!crmSelectedIds.size) return;
    await api('/api/contacts/bulk', { method: 'POST', body: JSON.stringify({ ids: [...crmSelectedIds], action: 'star', value: true }) });
    showToast('تم تمييز العملاء المحددين بنجمة');
    await loadState();
  });
  document.getElementById('crmBulkExportBtn')?.addEventListener('click', () => {
    const picked = (window.state.contacts || []).filter(c => crmSelectedIds.has(c.id));
    if (!picked.length) return;
    const header = ['Username', 'Platform', 'Follower', 'WhatsApp', 'Email', 'Labels', 'Notes', 'Interactions', 'Last Comment'];
    const rows = picked.map(c => [
      `@${c.username}`, c.platform || 'instagram', c.isFollower ? 'Yes' : 'No',
      c.whatsapp || '', c.email || '', (c.tags || []).join(' | '),
      String(c.notes || '').replace(/"/g, '""'), String(c.interactions || 1), String(c.lastComment || '').replace(/"/g, '""')
    ].map(v => `"${v}"`).join(','));
    const blob = new Blob(['\uFEFF' + [header.join(','), ...rows].join('\r\n')], { type: 'text/csv;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `replyflow-selected-contacts-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    showToast(`تم تصدير ${picked.length} عميل`);
  });
  document.getElementById('crmBulkDeleteBtn')?.addEventListener('click', async () => {
    if (!crmSelectedIds.size) return;
    if (!(await confirmDialog(`متأكد إنك عايز تحذف ${crmSelectedIds.size} عميل محدد؟`, 'حذف جماعي'))) return;
    await api('/api/contacts/bulk', { method: 'POST', body: JSON.stringify({ ids: [...crmSelectedIds], action: 'delete' }) });
    crmSelectedIds.clear();
    showToast('تم حذف العملاء المحددين');
    await loadState();
  });

  // Logs Toolbar Events
  document.getElementById('logSearchInput')?.addEventListener('input', () => { logsVisibleLimit = 25; renderLogs(); });
  document.getElementById('logSearchClear')?.addEventListener('click', () => {
    const inp = document.getElementById('logSearchInput');
    if (inp) inp.value = '';
    renderLogs();
  });
  document.getElementById('logAutoFilter')?.addEventListener('change', (e) => { logAutoFilter = e.target.value; renderLogs(); });
  document.getElementById('logSourceFilter')?.addEventListener('change', (e) => { logSourceFilter = e.target.value; renderLogs(); });
  document.getElementById('logTimeFilter')?.addEventListener('change', (e) => { logTimeFilter = e.target.value; renderLogs(); });
  document.getElementById('logPriorityFilter')?.addEventListener('change', (e) => { logPriorityFilter = e.target.value; renderLogs(); });
  document.querySelectorAll('#logsViewToggle [data-lview]').forEach(btn => {
    btn.addEventListener('click', () => {
      logViewMode = btn.dataset.lview || 'table';
      localStorage.setItem('replyflow_logs_view', logViewMode);
      renderLogs();
    });
  });
  document.getElementById('logsSortDirBtn')?.addEventListener('click', () => {
    logSortAsc = !logSortAsc;
    renderLogs();
  });
  document.getElementById('logsShowMoreBtn')?.addEventListener('click', () => {
    logsVisibleLimit += 30;
    renderLogs();
  });
  document.getElementById('logsRefreshBtn')?.addEventListener('click', async () => {
    await loadState();
    showToast('تم تحديث السجل');
  });
  document.getElementById('logsAutoRefreshBtn')?.addEventListener('click', (e) => {
    const btn = e.currentTarget;
    if (logsAutoRefreshTimer) {
      clearInterval(logsAutoRefreshTimer);
      logsAutoRefreshTimer = null;
      btn.classList.remove('is-live-on');
      showToast('تم إيقاف المتابعة التلقائية');
    } else {
      btn.classList.add('is-live-on');
      logsAutoRefreshTimer = setInterval(() => {
        if (document.getElementById('view-logs')?.classList.contains('active')) loadState();
      }, 15000);
      showToast('شغّال: السجل بيتحدث تلقائيًا كل 15 ثانية');
    }
  });
  document.getElementById('logsClearErrorsBtn')?.addEventListener('click', async () => {
    if (!(await confirmDialog('مسح الأخطاء فقط مع الإبقاء على العمليات الناجحة؟', 'مسح الأخطاء'))) return;
    await api('/api/logs?status=error', { method: 'DELETE' });
    showToast('تم مسح الأخطاء فقط');
    await loadState();
  });
  document.getElementById('logsExportCsvBtn')?.addEventListener('click', () => {
    const list = getFilteredLogs();
    if (!list.length) return showToast('مفيش عمليات للتصدير');
    const csvCell = (val) => {
      let s = String(val ?? '');
      if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
      return `"${s.replace(/"/g, '""')}"`;
    };
    const header = ['Time', 'Username', 'Comment', 'Automation', 'Reply', 'Status', 'Source'];
    const rows = list.map(l => [
      l.timestamp || '', `@${l.username || ''}`, l.commentText || '',
      l.automationName || '', l.publicReplySent || '', l.status || '', l.source || ''
    ].map(csvCell).join(','));
    const blob = new Blob(['\uFEFF' + [header.join(','), ...rows].join('\r\n')], { type: 'text/csv;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `replyflow-logs-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    showToast(`تم تصدير ${list.length} عملية`);
  });

  // Automations Grid / List View Toggle + Search Clear + Pause/Resume All
  document.getElementById('autoSearchClear')?.addEventListener('click', () => {
    const inp = document.getElementById('autoSearch');
    if (inp) inp.value = '';
    renderAutomations();
  });
  document.getElementById('autoToggleAllBtn')?.addEventListener('click', async (e) => {
    const mode = e.currentTarget.dataset.mode;
    const targetActive = mode === 'resume';
    const list = getFilteredAutomations().filter(a => autoAccountFilter === 'all' || a.accountId === autoAccountFilter);
    if (!list.length) return;
    const msg = targetActive ? `تشغيل كل الأوتوميشنز الظاهرة (${list.length})؟` : `إيقاف كل الأوتوميشنز الظاهرة (${list.length}) مؤقتًا؟`;
    if (!(await confirmDialog(msg, targetActive ? 'تشغيل الكل' : 'إيقاف الكل'))) return;
    for (const a of list) {
      if (a.active !== targetActive) {
        await api(`/api/automations/${a.id}`, { method: 'PATCH', body: JSON.stringify({ active: targetActive }) });
      }
    }
    showToast(targetActive ? 'تم تشغيل كل الأوتوميشنز' : 'تم إيقاف كل الأوتوميشنز مؤقتًا');
    await loadState();
  });
  document.querySelectorAll('#autoViewToggle [data-aview]').forEach(btn => {
    btn.onclick = () => {
      autoViewMode = btn.dataset.aview || 'grid';
      localStorage.setItem('replyflow_auto_view', autoViewMode);
      renderAutomations();
    };
  });

  // Automation Status Filter Pills
  document.querySelectorAll('#autoStatusFilters .gfilter').forEach(btn => {
    btn.onclick = () => {
      autoStatusFilter = btn.dataset.af;
      document.querySelectorAll('#autoStatusFilters .gfilter').forEach(b => b.classList.toggle('active', b === btn));
      renderAutomations();
    };
  });

  // Full-Width Media Gallery Events
  document.getElementById('closeMediaGalleryBtn')?.addEventListener('click', () => {
    document.getElementById('mediaGalleryModal').classList.remove('open');
  });
  document.querySelectorAll('#galleryFilters .gfilter').forEach(btn => {
    btn.onclick = () => {
      galleryContext.filter = btn.dataset.gf;
      document.querySelectorAll('#galleryFilters .gfilter').forEach(b => b.classList.toggle('active', b === btn));
      renderMediaGalleryGrid();
    };
  });
  document.getElementById('gallerySearchInput')?.addEventListener('input', renderMediaGalleryGrid);
  document.getElementById('galleryAddNewBtn')?.addEventListener('click', () => {
    document.getElementById('galleryNewPostBox').style.display = 'block';
    document.getElementById('galNewTitle').value = '';
    document.getElementById('galNewTitle').focus();
  });
  document.getElementById('galCancelNewBtn')?.addEventListener('click', () => {
    document.getElementById('galleryNewPostBox').style.display = 'none';
  });
  document.getElementById('galSaveNewBtn')?.addEventListener('click', async () => {
    const title = document.getElementById('galNewTitle').value.trim();
    if (!title) return showToast('اكتب عنوان الريل أو الكاروسيل');
    const type = document.getElementById('galNewType').value;
    const created = await api('/api/posts', {
      method: 'POST',
      body: JSON.stringify({
        accountId: galleryContext.accountId !== 'all' ? galleryContext.accountId : (window.state.accounts[0]?.id || 'acc_ig_demo'),
        title,
        type
      })
    });
    await loadState();
    document.getElementById('mediaGalleryModal').classList.remove('open');
    showToast('تم إضافة المحتوى واختياره بنجاح');
    if (galleryContext.onSelect) galleryContext.onSelect(created.id);
  });

  // 1-Click Copy Buttons for OAuth & Webhook URLs
  document.querySelectorAll('[data-copy-el]').forEach(btn => {
    btn.onclick = async () => {
      const txt = document.getElementById(btn.dataset.copyEl)?.textContent?.trim() || '';
      if (!txt) return;
      try {
        await navigator.clipboard.writeText(txt);
        showToast('تم نسخ الرابط بنجاح ✓');
      } catch {
        showToast('انسخ الرابط يدويًا');
      }
    };
  });

  // Import Backup JSON
  document.getElementById('importBackupFile')?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      await api('/api/backup/import', { method: 'POST', body: JSON.stringify(parsed) });
      showToast('تم استيراد النسخة الاحتياطية بنجاح ✓');
      await loadState();
    } catch (err) {
      showToast('فشل استيراد الملف: ' + err.message);
    }
    e.target.value = '';
  });

  // Settings Tabs
  document.querySelectorAll('.stab').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.stab').forEach(b => b.classList.remove('active'));
      document.querySelectorAll('.stab-panel').forEach(p => p.classList.remove('active'));
      btn.classList.add('active');
      document.getElementById(`stab-${btn.dataset.stab}`)?.classList.add('active');
      if (btn.dataset.stab === 'usage') loadUsageDashboard();
    });
  });

  document.getElementById('usageRefreshBtn')?.addEventListener('click', () => loadUsageDashboard(true));
  document.getElementById('usageInspectTokensBtn')?.addEventListener('click', async () => {
    const btn = document.getElementById('usageInspectTokensBtn');
    if (btn) btn.disabled = true;
    try {
      showToast('جاري فحص نوع التوكن لكل حساب عبر Meta...');
      const res = await api('/api/usage/inspect-tokens', { method: 'POST' });
      if (res.error) showToast(res.error);
      else showToast(`تم فحص ${res.checked || 0} حساب بنجاح ✓`);
      await loadUsageDashboard(true);
    } catch (err) {
      showToast(err.message || 'تعذّر فحص التوكنز');
    } finally {
      if (btn) btn.disabled = false;
    }
  });
  document.getElementById('usageDrainNowBtn')?.addEventListener('click', async () => {
    const btn = document.getElementById('usageDrainNowBtn');
    if (btn) btn.disabled = true;
    try {
      const res = await api('/api/queue/drain-now', { method: 'POST' });
      showToast(`تمت معالجة ${res.processed || 0} عملية (متبقي في الطابور: ${res.queue?.pending || 0})`);
      await loadUsageDashboard(true);
    } catch (err) {
      showToast(err.message || 'تعذّر تشغيل الطابور');
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  // Templates Modal
  document.getElementById('openTemplatesBtn')?.addEventListener('click', () => {
    document.getElementById('templatesModal')?.classList.add('open');
  });
  document.getElementById('closeTplModalBtn')?.addEventListener('click', () => {
    document.getElementById('templatesModal')?.classList.remove('open');
  });

  // Aceternity Mouse-Tracking Spotlight on Cards
  document.addEventListener('pointermove', (e) => {
    const card = e.target.closest?.('.stat-card, .auto-card');
    if (!card) return;
    const r = card.getBoundingClientRect();
    card.style.setProperty('--mx', `${e.clientX - r.left}px`);
    card.style.setProperty('--my', `${e.clientY - r.top}px`);
  });

  // Safe Speed Presets (250 / 500 / 700 DM/hr)
  document.querySelectorAll('#speedPresets [data-speed]').forEach(btn => {
    btn.onclick = () => {
      const val = Number(btn.dataset.speed);
      const sl = document.getElementById('sMaxDmsPerHour');
      if (sl) {
        sl.value = val;
        document.getElementById('maxDmsVal').textContent = `${val} / ساعة`;
      }
    };
  });

  // Safety Form (Smart Rate-Limit Queue + Kill Switch)
  document.getElementById('sMaxDmsPerHour')?.addEventListener('input', (e) => {
    document.getElementById('maxDmsVal').textContent = `${e.target.value} / ساعة`;
  });
  const bindEcoToggle = (elId, lblId, cardId, key, nameAr) => {
    document.getElementById(elId)?.addEventListener('change', async (e) => {
      const enabled = e.target.checked;
      const lbl = document.getElementById(lblId);
      const card = document.getElementById(cardId);
      if (lbl) { lbl.textContent = enabled ? 'مفعّل' : 'مقفول · موفّر'; lbl.classList.toggle('is-on', enabled); }
      if (card) card.classList.toggle('is-on', enabled);
      try {
        await api('/api/settings', { method: 'PUT', body: JSON.stringify({ [key]: enabled }) });
        await loadState();
        showToast(enabled ? `تم تفعيل ${nameAr} ✓` : `تم إيقاف ${nameAr} لتوفير الاستهلاك ✓`);
      } catch (err) {
        e.target.checked = !enabled;
        if (lbl) { lbl.textContent = !enabled ? 'مفعّل' : 'مقفول · موفّر'; lbl.classList.toggle('is-on', !enabled); }
        if (card) card.classList.toggle('is-on', !enabled);
        showToast('تعذّر حفظ الإعداد: ' + (err.message || 'خطأ'));
      }
    });
  };
  bindEcoToggle('sEnableInbox', 'sEnableInboxLbl', 'ecoCardInbox', 'enableInbox', 'صندوق الرسايل');
  bindEcoToggle('sEnableContacts', 'sEnableContactsLbl', 'ecoCardContacts', 'enableContacts', 'قائمة العملاء');
  bindEcoToggle('sEnableLinkHub', 'sEnableLinkHubLbl', 'ecoCardLinkHub', 'enableLinkHub', 'صفحة الروابط');
  document.querySelectorAll('#settingsThemeSeg [data-tmode]').forEach(btn => {
    btn.addEventListener('click', () => {
      const wantLight = btn.dataset.tmode === 'light';
      if (wantLight) {
        document.body.setAttribute('data-theme', 'light');
        localStorage.setItem('replyflow_theme', 'light');
      } else {
        document.body.removeAttribute('data-theme');
        localStorage.setItem('replyflow_theme', 'dark');
      }
      document.getElementById('themeSegDark')?.classList.toggle('active', !wantLight);
      document.getElementById('themeSegLight')?.classList.toggle('active', wantLight);
    });
  });

  // Language Switcher inside Settings -> Appearance & Language (AR RTL <-> EN LTR)
  document.querySelectorAll('#settingsLangSeg [data-lang]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const nextLang = btn.dataset.lang === 'en' ? 'en' : 'ar';
      window.RF_I18N?.applyLang(nextLang);
      showToast(nextLang === 'en' ? 'Switched to English (LTR) ✓' : 'تم التحويل للعربية ✓');
      try {
        await api('/api/settings', { method: 'PUT', body: JSON.stringify({ uiLang: nextLang }) });
      } catch {}
    });
  });

  document.getElementById('sDelayApologyEnabled')?.addEventListener('change', (e) => {
    const w = document.getElementById('sDelayApologyWrap');
    if (w) w.style.opacity = e.target.checked ? '1' : '0.45';
  });
  document.getElementById('sDelayApologyText')?.addEventListener('input', (e) => {
    const l = document.getElementById('sDelayApologyLen');
    if (l) l.textContent = `${Array.from(String(e.target.value || '')).length} / 80 حرف`;
  });
  document.getElementById('sClearPinBtn')?.addEventListener('click', async () => {
    if (!(await confirmDialog('هل تريد إلغاء كلمة سر لوحة التحكم؟ ستصبح اللوحة مفتوحة بدون قفل.', 'إلغاء كلمة السر'))) return;
    await api('/api/settings', { method: 'PUT', body: JSON.stringify({ clearAdminPin: true }) });
    showToast('تم إلغاء كلمة السر بنجاح ✓');
    await loadState();
  });

  document.getElementById('safetyForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const minRaw = document.getElementById('sMinDelay')?.value;
    const maxRaw = document.getElementById('sMaxDelay')?.value;
    const payload = {
      globalPaused: document.getElementById('sGlobalPaused').checked,
      enableInbox: document.getElementById('sEnableInbox')?.checked === true,
      enableContacts: document.getElementById('sEnableContacts')?.checked === true,
      enableLinkHub: document.getElementById('sEnableLinkHub')?.checked === true,
      maxDmsPerHour: Number(document.getElementById('sMaxDmsPerHour').value || 700),
      minDelaySec: minRaw === '' || minRaw === undefined ? 2 : Number(minRaw),
      maxDelaySec: maxRaw === '' || maxRaw === undefined ? 6 : Number(maxRaw),
      delayApologyEnabled: document.getElementById('sDelayApologyEnabled')?.checked !== false,
      delayApologyText: (document.getElementById('sDelayApologyText')?.value || '').trim() || 'آسف على التأخير بسبب الضغط الكبير 🙏',
      ignoreNestedReplies: document.getElementById('sIgnoreNestedReplies')?.checked !== false,
      maxFailedFollowChecks: (() => {
        const raw = document.getElementById('sMaxFailedFollowChecks')?.value;
        return raw === '' || raw === undefined ? 4 : Math.max(0, Math.min(20, Number(raw)));
      })(),
      testBypassHandles: (document.getElementById('sTestBypassHandles')?.value || '').trim(),
      telegramChatId: document.getElementById('sTgChatId')?.value.trim() || '',
      autoUtm: document.getElementById('sAutoUtm')?.checked !== false
    };
    const newPin = document.getElementById('sAdminPin')?.value.trim();
    if (newPin) payload.adminPin = newPin;
    const newTg = document.getElementById('sTgToken')?.value.trim();
    if (newTg) payload.telegramBotToken = newTg;
    await api('/api/settings', { method: 'PUT', body: JSON.stringify(payload) });
    showToast('تم حفظ إعدادات الأمان والإشعارات ✓');
    await loadState();
  });

  document.getElementById('accountSwitcher').onchange = (e) => {
    selectedAccountFilter = e.target.value;
    localStorage.setItem('replyflow_acc', selectedAccountFilter);
    renderAll();
  };

  document.getElementById('sidebarAddAccBtn').onclick = () => {
    switchView('settings');
    startAuthorize('instagram');
  };

  document.getElementById('contactSearch')?.addEventListener('input', renderContacts);

  // Ready-to-use 1-click Pro Templates (Bilingual AR / EN defaults!)
  document.querySelectorAll('[data-tpl]').forEach(btn => {
    btn.onclick = async () => {
      const tpl = btn.dataset.tpl;
      const dft = window.RF_I18N?.defaults ? window.RF_I18N.defaults() : {};
      const accId = selectedAccountFilter !== 'all' ? selectedAccountFilter : (window.state.accounts[0]?.id || 'acc_ig_demo');
      const latestPid = getLatestPostIdForAccount(accId);
      const templates = {
        follow_link: {
          name: dft.newAutoName || 'أوتوميشن جديد',
          accountId: accId,
          channel: 'comment',
          triggerType: 'any',
          postId: latestPid,
          postIds: [latestPid],
          keywords: dft.keywords || ['لينك', 'رابط', 'link'],
          publicReply: { enabled: true, variations: dft.publicReplyVariations || ['بعتلك على الخاص', 'بص في الخاص', 'بعتلك في الـ DM', 'وصلتلك في الخاص'] },
          dmFlow: {
            enabled: true,
            opening: {
              enabled: true,
              message: dft.openingMessage || 'أهلاً دوس START 👇',
              subtitle: dft.openingSubtitle || '(لو الرد اتأخر شوية فده بسبب الضغط، هيوصلك تلقائيًا من غير ما تبعت تاني 🙏)',
              buttonText: dft.openingButton || 'START'
            },
            followGate: {
              enabled: true,
              message: dft.followRequest || 'ممكن تعمل فولو وترجع تاني؟ 🫡',
              subtitle: dft.followSubtitle || '(بعد الفولو، لو اللينك اتأخر لحظات فده بسبب الضغط وهيوصلك تلقائيًا 🙏)',
              notFollowingMessage: dft.followNotFollowing || 'لسه مش عامل فولو، اعمل فولو وارجع تاني 🫡',
              buttonText: dft.followConfirmBtn || 'عملت فولو',
              showProfileButton: true,
              profileButtonText: dft.followProfileBtn || 'البروفايل'
            },
            existingFollowerMessage: dft.dmExistingMsg || 'اتفضل',
            message: dft.dmNewMsg || 'اتفضل، وما تلغيش الفولو بقى\n😐',
            buttons: [{ id: 'b1', type: 'url', label: dft.dmLinkBtn || 'اللينك', value: 'https://example.com', trackClicks: false }]
          }
        },
        lead_whatsapp: {
          name: dft.leadAutoName || 'جمع واتساب وإرسال ملف',
          accountId: accId,
          channel: 'comment',
          triggerType: 'any',
          postId: latestPid,
          postIds: [latestPid],
          keywords: dft.leadKeywords || ['هدية', 'ملف', 'كورس'],
          flow: {
            nodes: [
              { id: 'n_trig', type: 'trigger', title: dft.triggerCommentTitle || 'كومنت جديد', x: 820, y: 140, data: { channel: 'comment', accountId: accId, postId: latestPid, postIds: [latestPid], triggerType: 'any', keywords: dft.leadKeywords || ['هدية', 'ملف', 'كورس'], tagToAdd: dft.leadTag || 'ليد واتساب' } },
              { id: 'n_rep', type: 'public_reply', title: dft.publicReplyTitle || 'رد على الكومنت', x: 520, y: 40, data: { delaySec: 1, variations: (dft.publicReplyVariations || ['بعتلك على الخاص', 'بص في الخاص']).slice(0, 2) } },
              { id: 'n_lead', type: 'lead_capture', title: dft.leadTitle || 'جمع واتساب / إيميل', x: 520, y: 230, data: { field: 'whatsapp', promptMessage: dft.leadPrompt || 'ابعتلي رقم الواتساب بتاعك هنا وهبعتلك اللينك على طول', thankYouPrefix: dft.leadThankYou || 'تم تسجيل رقمك' } },
              { id: 'n_dm', type: 'dm_message', title: dft.dmTitle || 'إرسال اللينك في DM', x: 160, y: 210, data: { existingFollowerMessage: dft.dmExistingMsg || 'اتفضل', message: dft.dmExistingMsg || 'اتفضل اللينك أهو:', buttons: [{ id: 'b1', type: 'url', label: dft.dmLinkBtn || 'اللينك', value: 'https://example.com/gift.pdf' }] } }
            ],
            edges: [
              { id: 'e1', from: 'n_trig', fromPort: 'out', to: 'n_rep' },
              { id: 'e2', from: 'n_trig', fromPort: 'out', to: 'n_lead' },
              { id: 'e3', from: 'n_lead', fromPort: 'out', to: 'n_dm' }
            ]
          }
        },
        story_reply: {
          name: dft.newStoryAutoName || 'رد تلقائي على الستوري',
          accountId: (window.state.accounts.find(a => a.id === accId && a.platform === 'instagram') || window.state.accounts.find(a => a.platform === 'instagram'))?.id || accId,
          channel: 'story_reply',
          storyId: 'story_all',
          triggerType: 'any',
          postId: 'post_all',
          postIds: ['post_all'],
          keywords: dft.keywords || ['تفاصيل', 'لينك', 'عايز'],
          flow: {
            nodes: [
              { id: 'n_trig', type: 'trigger', title: dft.triggerStoryTitle || 'رد على الستوري', x: 820, y: 150, data: { channel: 'story_reply', storyId: 'story_all', accountId: (window.state.accounts.find(a => a.id === accId && a.platform === 'instagram') || window.state.accounts.find(a => a.platform === 'instagram'))?.id || accId, postId: 'post_all', postIds: ['post_all'], triggerType: 'any', keywords: dft.keywords || ['تفاصيل', 'لينك', 'عايز'], tagToAdd: dft.storyTag || 'رد ستوري' } },
              { id: 'n_dm', type: 'dm_message', title: dft.storyDmTitle || 'إرسال الرد واللينك في DM', x: 340, y: 150, data: { existingFollowerMessage: dft.storyDmMsg || 'اتفضل', message: dft.storyDmMsg || 'اتفضل', buttons: [{ id: 'b1', type: 'url', label: dft.dmLinkBtn || 'اللينك', value: 'https://example.com', trackClicks: false }] } }
            ],
            edges: [{ id: 'e1', from: 'n_trig', fromPort: 'out', to: 'n_dm' }]
          }
        },
        dm_keyword: {
          name: window.RF_I18N?.isEn() ? 'DM Keyword Auto-Reply' : 'رد تلقائي على رسائل الخاص',
          accountId: accId,
          channel: 'dm_keyword',
          triggerType: 'keywords',
          postId: latestPid,
          postIds: [latestPid],
          keywords: window.RF_I18N?.isEn() ? ['price', 'info', 'help'] : ['السعر', 'حجز', 'استفسار'],
          flow: {
            nodes: [
              { id: 'n_trig', type: 'trigger', title: window.RF_I18N?.isEn() ? 'Direct DM Keyword' : 'رسالة DM مباشرة', x: 760, y: 150, data: { channel: 'dm_keyword', accountId: accId, postId: latestPid, postIds: [latestPid], triggerType: 'keywords', keywords: window.RF_I18N?.isEn() ? ['price', 'info', 'help'] : ['السعر', 'حجز', 'استفسار'], tagToAdd: window.RF_I18N?.isEn() ? 'Direct DM' : 'رسالة مباشرة' } },
              { id: 'n_dm', type: 'dm_message', title: window.RF_I18N?.isEn() ? 'Auto DM Reply' : 'رد تلقائي في DM', x: 320, y: 150, data: { existingFollowerMessage: window.RF_I18N?.isEn() ? 'Hey! Pick what you need below:' : 'أهلاً بيك، اختار اللي محتاجه من تحت:', message: window.RF_I18N?.isEn() ? 'Hey! Pick what you need below:' : 'أهلاً بيك، اختار اللي محتاجه من تحت:', buttons: [{ id: 'b1', type: 'quick_reply', label: window.RF_I18N?.isEn() ? 'Details' : 'التفاصيل', followUpMessage: window.RF_I18N?.isEn() ? 'Send your question and I will reply right away!' : 'ابعتلي استفسارك وهرد عليك على طول' }] } }
            ],
            edges: [{ id: 'e1', from: 'n_trig', fromPort: 'out', to: 'n_dm' }]
          }
        }
      };

      const created = await api('/api/automations', {
        method: 'POST',
        body: JSON.stringify(templates[tpl])
      });
      document.getElementById('templatesModal')?.classList.remove('open');
      showToast('تم إنشاء الأوتوميشن من القالب بنجاح');
      await loadState();
      openBuilder(created.id);
    };
  });

  // Simulator DM Reply form (for Lead Capture WhatsApp/Email & DM Keywords!)
  document.getElementById('simDmReplyForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const inp = document.getElementById('simDmReplyInput');
    const text = inp.value.trim();
    if (!text) return;
    inp.value = '';
    const username = document.getElementById('simUsername')?.value?.trim() || 'youssef_99';

    const feed = document.getElementById('simDmFeed');
    if (feed.querySelector('.empty-state-sm')) feed.innerHTML = '';
    const userBubble = document.createElement('div');
    userBubble.className = 'ig-bubble user';
    userBubble.textContent = text;
    feed.appendChild(userBubble);
    feed.scrollTop = feed.scrollHeight;

    const res = await api('/api/simulate/dm-reply', {
      method: 'POST',
      body: JSON.stringify({ username, text })
    });
    if (res.dm) {
      if (res.leadCaptured) {
        appendSimDmNote(`✅ تم حفظ ${res.field === 'email' ? 'الإيميل' : 'رقم الواتساب'} (${res.value}) في جدول العملاء (CRM)!`);
      }
      setTimeout(() => {
        appendSimDmBubble(res.dm, username);
        loadState();
      }, 350);
    }
  });

  document.querySelectorAll('.nav-item').forEach(btn => {
    btn.addEventListener('click', () => {
      if (btn.dataset.view) switchView(btn.dataset.view);
    });
  });
  document.querySelectorAll('[data-goto]').forEach(btn => {
    btn.addEventListener('click', () => switchView(btn.dataset.goto));
  });

  document.getElementById('quickNewAutoBtn').onclick = () => openBuilder(null);
  document.getElementById('topNewAutoBtn').onclick = () => openBuilder(null);
  document.getElementById('createAutoBtn2').onclick = () => openBuilder(null);
  document.getElementById('createStoryAutoBtn')?.addEventListener('click', () => openBuilder(null, 'story_reply'));
  const goSimBtn = document.getElementById('goSimBtn');
  if (goSimBtn) goSimBtn.onclick = () => switchView('simulator');
  document.getElementById('backToAutosBtn').onclick = async () => {
    if (window.FlowBuilder?.hasUnsaved?.()) {
      const ok = await confirmDialog('عندك تعديلات لسه ما اتحفظتش — متأكد إنك عايز ترجع من غير حفظ؟', 'تعديلات غير محفوظة');
      if (!ok) return;
      window.FlowBuilder.markSaved?.();
    }
    switchView('automations');
  };

  // Universal Modal Backdrop Click-to-Close & Escape Key
  document.querySelectorAll('.modal-backdrop').forEach(bd => {
    bd.addEventListener('click', (e) => {
      if (e.target !== bd) return;
      if (bd.id === 'confirmModal') {
        bd.classList.remove('open');
        if (confirmResolver) { confirmResolver(false); confirmResolver = null; }
      } else {
        bd.classList.remove('open');
      }
    });
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    const openModals = document.querySelectorAll('.modal-backdrop.open');
    if (openModals.length) {
      const top = openModals[openModals.length - 1];
      top.classList.remove('open');
      if (top.id === 'confirmModal' && confirmResolver) { confirmResolver(false); confirmResolver = null; }
    }
  });
  document.getElementById('saveAutoBtn').onclick = saveBuilder;
  const testAutoBtn = document.getElementById('testThisAutoBtn');
  if (testAutoBtn) {
    testAutoBtn.onclick = async () => {
      await saveBuilder();
      switchView('automations');
    };
  }
  document.getElementById('autoSearch').oninput = renderAutomations;

  // Duplicate Modal Events (Visual Picker)
  document.getElementById('closeDupModalBtn').onclick = () => document.getElementById('duplicateModal').classList.remove('open');
  document.getElementById('cancelDupBtn').onclick = () => document.getElementById('duplicateModal').classList.remove('open');
  document.getElementById('dupAccountId').onchange = (e) => populateDuplicatePosts(e.target.value);
  document.getElementById('dupToggleNewPostBtn')?.addEventListener('click', () => {
    const box = document.getElementById('dupNewPostFields');
    const willShow = box.style.display === 'none';
    box.style.display = willShow ? 'block' : 'none';
    if (willShow) selectedDupPostId = '__new__';
  });
  document.getElementById('duplicateForm').onsubmit = async (e) => {
    e.preventDefault();
    const isNew = selectedDupPostId === '__new__' || document.getElementById('dupNewPostFields').style.display === 'block';
    const body = {
      name: document.getElementById('dupName').value.trim(),
      accountId: document.getElementById('dupAccountId').value,
      postId: isNew ? undefined : selectedDupPostId
    };
    if (isNew) {
      const title = document.getElementById('dupNewPostTitle').value.trim();
      if (!title) return showToast('اكتب اسم الفيديو أو الكاروسيل الجديد');
      body.newPost = {
        type: document.getElementById('dupNewPostType').value,
        title
      };
    }
    const created = await api(`/api/automations/${duplicatingAutoId}/duplicate`, {
      method: 'POST',
      body: JSON.stringify(body)
    });
    document.getElementById('duplicateModal').classList.remove('open');
    showToast('تم نسخ الأوتوميشن على البوست الجديد بنجاح');
    await loadState();
    openBuilder(created.id);
  };

  // Authorize Buttons & Modal
  document.getElementById('authIgBtn').onclick = () => startAuthorize('instagram');
  document.getElementById('authFbBtn').onclick = () => startAuthorize('facebook');
  document.getElementById('disconnectAllBtn')?.addEventListener('click', async () => {
    const clearAppCreds = !!document.getElementById('disconnectClearCreds')?.checked;
    const extraNote = clearAppCreds ? ' + مسح Meta App ID و App Secret' : '';
    const ok = await confirmDialog(
      `متأكد إنك عايز تلغي الربط بالكامل؟ هيتم فصل كل حسابات إنستجرام وفيسبوك وإلغاء Webhooks من Meta ومسح كل الـ Tokens فورًا${extraNote}. (الأوتوميشنز بتاعتك هتفضل محفوظة ومش هتتمسح)`,
      'تأكيد إلغاء الربط بالكامل'
    );
    if (!ok) return;
    const res = await api('/api/meta/disconnect', {
      method: 'POST',
      body: JSON.stringify({ clearAppCreds })
    });
    showToast(`تم إلغاء الربط بالكامل ✓ (فصل ${res.accountsCount || 0} حساب وإلغاء ${res.unsubscribedPages || 0} Webhook)`);
    await loadState();
  });
  document.getElementById('closeAuthModalBtn').onclick = () => document.getElementById('authModal').classList.remove('open');
  document.getElementById('openMetaSetupBtn').onclick = () => {
    document.getElementById('authModal').classList.remove('open');
    switchView('settings');
    document.querySelector('.stab[data-stab="cloud"]')?.click();
  };
  document.getElementById('authPlatformSelect')?.addEventListener('change', (e) => {
    authModalPlatform = e.target.value;
    const isFb = authModalPlatform === 'facebook';
    document.getElementById('authHandleLabel').textContent = isFb ? 'اسم صفحة الفيسبوك' : 'اسم حساب الإنستجرام (مثال: @your_account)';
    document.getElementById('authHandleInput').placeholder = isFb ? 'مثال: My Brand Page' : '@username';
  });
  document.getElementById('quickAuthForm').onsubmit = async (e) => {
    e.preventDefault();
    const handle = document.getElementById('authHandleInput').value.trim();
    if (!handle) return;
    await api('/api/accounts', {
      method: 'POST',
      body: JSON.stringify({
        platform: authModalPlatform,
        handle,
        name: document.getElementById('authNameInput').value.trim() || handle
      })
    });
    document.getElementById('authModal').classList.remove('open');
    showToast('تم ربط الحساب بنجاح');
    await loadState();
  };

  // Simulator (optional if present)
  const simForm = document.getElementById('simCommentForm');
  if (simForm) {
    simForm.onsubmit = async (e) => {
      e.preventDefault();
      const input = document.getElementById('simCommentInput');
      const text = input?.value.trim();
      if (!text) return;
      input.value = '';
      await runSimComment(text);
    };
  }

  document.querySelectorAll('.chip').forEach(chip => {
    chip.onclick = () => runSimComment(chip.dataset.simtext);
  });

  const clearSimBtn = document.getElementById('clearSimBtn');
  if (clearSimBtn) {
    clearSimBtn.onclick = () => {
      const cf = document.getElementById('simCommentsFeed');
      const df = document.getElementById('simDmFeed');
      const tb = document.getElementById('simTraceBar');
      if (cf) cf.innerHTML = '<div class="empty-state-sm">اكتب كومنت تحت</div>';
      if (df) df.innerHTML = '<div class="empty-state-sm">أول ما تكتب كومنت، رسالة البداية (Start) هتظهر هنا فورًا</div>';
      if (tb) tb.innerHTML = '<span class="badge badge-muted" id="simDmStatus">في انتظار كومنت على البوست</span>';
    };
  }

  // Logs & Settings
  document.getElementById('clearLogsBtn').onclick = async () => {
    await api('/api/logs', { method: 'DELETE' });
    showToast('تم مسح السجل');
    await loadState();
  };

  document.getElementById('settingsForm').onsubmit = async (e) => {
    e.preventDefault();
    const payload = {
      mode: document.getElementById('sMode').value,
      metaAppId: document.getElementById('sMetaAppId').value.trim(),
      publicBaseUrl: document.getElementById('sPublicBaseUrl').value.trim(),
      verifyToken: document.getElementById('sVerifyToken').value.trim()
    };
    const newSecret = document.getElementById('sAppSecret').value.trim();
    if (newSecret) payload.appSecret = newSecret;
    await api('/api/settings', { method: 'PUT', body: JSON.stringify(payload) });
    showToast('تم حفظ إعدادات Meta App ✅ دلوقتي زر Authorize هيفتح شاشة Meta الرسمية!');
    await loadState();
  };

  document.getElementById('resetDemoBtn').onclick = async () => {
    if (!(await confirmDialog('متأكد إنك عايز ترجع كل البيانات الافتراضية؟', 'إعادة ضبط البيانات'))) return;
    await api('/api/reset', { method: 'POST' });
    selectedAccountFilter = 'all';
    localStorage.removeItem('replyflow_acc');
    showToast('تمت إعادة الضبط ✓');
    await loadState();
  };

  document.getElementById('galConfirmSelBtn')?.addEventListener('click', () => {
    const ids = galleryContext.selectedIds?.length ? [...galleryContext.selectedIds] : ['post_all'];
    document.getElementById('mediaGalleryModal').classList.remove('open');
    if (galleryContext.onSelectMulti) galleryContext.onSelectMulti(ids);
    else if (galleryContext.onSelect) galleryContext.onSelect(ids[0]);
  });
  document.getElementById('galClearSelBtn')?.addEventListener('click', () => {
    galleryContext.selectedIds = [];
    renderMediaGalleryGrid();
    updateGalleryMultiFooter();
  });
  document.getElementById('gallerySyncNowBtn')?.addEventListener('click', async () => {
    const oauthAccs = (window.state.accounts || []).filter(a => a.connectedVia === 'oauth');
    const targets = (galleryContext.accountId && galleryContext.accountId !== 'all')
      ? oauthAccs.filter(a => a.id === galleryContext.accountId)
      : oauthAccs;
    if (!targets.length) {
      showToast('اربط حساب بـ Authorize الأول عشان تسحب أحدث الريلز');
      return;
    }
    showToast('جاري تحديث أحدث الريلز والكاروسيل... 🔄');
    for (const acc of targets) {
      try { await api(`/api/accounts/${acc.id}/sync-posts`, { method: 'POST' }); } catch {}
    }
    await loadState();
    renderMediaGalleryGrid();
    showToast('تم تحديث وترتيب المحتوى من الأحدث للأقدم ✓');
  });

  // Restore last active view (#98)
  const savedView = localStorage.getItem('replyflow_view');
  if (savedView && document.getElementById(`view-${savedView}`)) {
    switchView(savedView);
  }

  window.enhanceAllSelects?.();
  loadState();
});

/* =========================================================
   UNIFIED CUSTOM OBSIDIAN-GLASS SELECT (ZERO WHITE POPUPS!)
   ========================================================= */
(function initCustomSelectSystem() {
  function closeAllSelects(exceptWrap = null) {
    document.querySelectorAll('.rf-select-wrap.open').forEach(w => {
      if (w !== exceptWrap) w.classList.remove('open');
    });
  }

  document.addEventListener('click', (e) => {
    if (!e.target.closest('.rf-select-wrap')) closeAllSelects();
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeAllSelects();
  });

  window.enhanceSelect = function (sel) {
    if (!sel || sel.tagName !== 'SELECT') return;
    let wrap = sel.parentElement?.classList.contains('rf-select-wrap') ? sel.parentElement : null;
    if (!wrap) {
      wrap = document.createElement('div');
      wrap.className = 'rf-select-wrap';
      if (sel.classList.contains('input-sm')) wrap.classList.add('rf-select-sm');
      sel.parentNode.insertBefore(wrap, sel);
      wrap.appendChild(sel);
      sel.classList.add('rf-native-select');

      const trigger = document.createElement('button');
      trigger.type = 'button';
      trigger.className = 'rf-select-trigger';
      trigger.innerHTML = `<span class="rf-select-label"></span><svg class="rf-select-chev" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><polyline points="6 9 12 15 18 9"/></svg>`;
      wrap.appendChild(trigger);

      const menu = document.createElement('div');
      menu.className = 'rf-select-menu';
      wrap.appendChild(menu);

      trigger.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const willOpen = !wrap.classList.contains('open');
        closeAllSelects(wrap);
        if (willOpen) {
          // Flip menu upward if near viewport bottom
          const rect = trigger.getBoundingClientRect();
          wrap.classList.toggle('open-up', window.innerHeight - rect.bottom < 220 && rect.top > 220);
          wrap.classList.add('open');
        } else {
          wrap.classList.remove('open');
        }
      });

      sel.addEventListener('change', () => window.enhanceSelect(sel));
    }

    const labelEl = wrap.querySelector('.rf-select-label');
    const menuEl = wrap.querySelector('.rf-select-menu');
    const opts = Array.from(sel.options);
    const activeOpt = opts.find(o => o.value === sel.value) || opts[0];
    const optIconHtml = (opt) => {
      const plat = opt?.dataset?.platform;
      if (plat === 'instagram' || plat === 'facebook') return window.platformLogoSvg(plat, 14);
      if (plat === 'all') {
        return `<span class="plat-logo-badge all" style="--sz:14px" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="9"/><path d="M3.6 9h16.8M3.6 15h16.8M12 3a14 14 0 0 0 0 18M12 3a14 14 0 0 1 0 18"/></svg></span>`;
      }
      return '';
    };
    if (labelEl) {
      labelEl.innerHTML = activeOpt
        ? `<span class="rf-opt-inner">${optIconHtml(activeOpt)}<span>${esc(activeOpt.textContent)}</span></span>`
        : '';
    }

    if (menuEl) {
      menuEl.innerHTML = '';
      opts.forEach(opt => {
        const item = document.createElement('button');
        item.type = 'button';
        item.className = `rf-select-opt ${opt.value === sel.value ? 'selected' : ''}`;
        item.innerHTML = `<span class="rf-opt-inner">${optIconHtml(opt)}<span>${esc(opt.textContent)}</span></span>${opt.value === sel.value ? '<svg class="rf-opt-check" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6"><polyline points="20 6 9 17 4 12"/></svg>' : ''}`;
        item.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          const changed = sel.value !== opt.value;
          sel.value = opt.value;
          wrap.classList.remove('open');
          window.enhanceSelect(sel);
          if (changed) {
            sel.dispatchEvent(new Event('change', { bubbles: true }));
          }
        });
        menuEl.appendChild(item);
      });
    }
  };

  window.enhanceAllSelects = function (root = document) {
    (root || document).querySelectorAll('select').forEach(sel => window.enhanceSelect(sel));
  };
})();

/* =========================================================
   UNIFIED CUSTOM RIGHT-CLICK CONTEXT MENU (#rfContextMenu)
   ========================================================= */
(function initContextMenuSystem() {
  const CTX_ICONS = {
    edit: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"/></svg>',
    rename: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="4 7 4 4 20 4 20 7"/><line x1="9" y1="20" x2="15" y2="20"/><line x1="12" y1="4" x2="12" y2="20"/></svg>',
    copy: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>',
    plus: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>',
    unlink: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18.84 12.25l1.72-1.71h-.02a5.004 5.004 0 0 0-.12-7.07 5.006 5.006 0 0 0-6.95 0l-1.72 1.71"/><path d="M5.17 11.75l-1.71 1.71a5.004 5.004 0 0 0 .12 7.07 5.006 5.006 0 0 0 6.95 0l1.71-1.71"/><line x1="8" y1="2" x2="8" y2="5"/><line x1="2" y1="8" x2="5" y2="8"/><line x1="16" y1="19" x2="16" y2="22"/><line x1="19" y1="16" x2="22" y2="16"/></svg>',
    trash: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6M14 11v6"/></svg>',
    layout: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/></svg>',
    fit: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/><line x1="21" y1="3" x2="14" y2="10"/><line x1="3" y1="21" x2="10" y2="14"/></svg>',
    phone: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="5" y="2" width="14" height="20" rx="2"/><line x1="12" y1="18" x2="12.01" y2="18"/></svg>',
    note: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>',
    undo: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="9 14 4 9 9 4"/><path d="M20 20v-7a4 4 0 0 0-4-4H4"/></svg>',
    star: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>',
    power: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18.36 6.64a9 9 0 1 1-12.73 0"/><line x1="12" y1="2" x2="12" y2="12"/></svg>'
  };

  window.closeContextMenu = function () {
    document.getElementById('rfContextMenu')?.classList.remove('open');
  };

  window.openContextMenu = function (clientX, clientY, items) {
    const menu = document.getElementById('rfContextMenu');
    if (!menu) return;
    menu.innerHTML = '';
    items.forEach(item => {
      if (item.sep) {
        const sep = document.createElement('div');
        sep.className = 'rf-ctx-sep';
        menu.appendChild(sep);
        return;
      }
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `rf-ctx-item ${item.danger ? 'danger' : ''}`;
      if (item.disabled) btn.disabled = true;
      btn.innerHTML = `
        <span class="rf-ctx-ico">${CTX_ICONS[item.icon] || ''}</span>
        <span class="rf-ctx-lbl">${esc(item.label)}</span>
        ${item.kbd ? `<kbd class="rf-ctx-kbd">${esc(item.kbd)}</kbd>` : ''}
      `;
      btn.onclick = (e) => {
        e.stopPropagation();
        window.closeContextMenu();
        if (!item.disabled && item.onClick) item.onClick();
      };
      menu.appendChild(btn);
    });

    menu.classList.add('open');
    const mw = menu.offsetWidth || 220;
    const mh = menu.offsetHeight || 220;
    const left = Math.max(10, Math.min(window.innerWidth - mw - 10, clientX));
    const top = Math.max(10, Math.min(window.innerHeight - mh - 10, clientY));
    menu.style.left = `${left}px`;
    menu.style.top = `${top}px`;
  };

  document.addEventListener('click', (e) => {
    if (!e.target.closest('#rfContextMenu')) window.closeContextMenu();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') window.closeContextMenu();
  });
})();


// ======================================================
// USAGE & LIMITS MONITORING DASHBOARD (Settings -> Usage)
// ======================================================
let _lastUsageLoadAt = 0;

function formatUsagePctClass(pct) {
  if (pct >= 85) return 'danger';
  if (pct >= 65) return 'warn';
  return 'ok';
}

function formatCountdownMin(untilMs) {
  if (!untilMs || untilMs <= Date.now()) return '';
  const mins = Math.max(1, Math.ceil((untilMs - Date.now()) / 60000));
  return `${mins} دقيقة`;
}

function formatBytesAr(bytes) {
  const b = Number(bytes || 0);
  if (b < 1024) return `${b} بايت`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} كيلوبايت`;
  return `${(b / (1024 * 1024)).toFixed(2)} ميجابايت`;
}

async function loadUsageDashboard(force = false) {
  const now = Date.now();
  if (!force && now - _lastUsageLoadAt < 5000) return;
  _lastUsageLoadAt = now;
  try {
    const data = await api('/api/usage');
    renderUsageDashboard(data);
  } catch (err) {
    const box = document.getElementById('usageAlertsBox');
    if (box) box.innerHTML = `<div class="usage-alert danger">تعذّر تحميل بيانات الاستهلاك: ${esc(err.message || '')}</div>`;
  }
}

function renderUsageDashboard(data) {
  if (!data) return;
  window._lastUsageData = data;
  // Sync live numbers immediately into Safety tab #queueStatsBox too!
  const qBoxSafety = document.getElementById('queueStatsBox');
  if (qBoxSafety) {
    const pendingQ = data.queue?.totalActive ?? (window.state?.queue || []).length;
    const liveCalls1h = data.meta?.app?.calls1h ?? 0;
    const cfToday = data.cloudflare?.workerRequests?.used ?? 0;
    qBoxSafety.innerHTML = `
      <div class="q-stat"><span>في الطابور الآن</span><strong>${pendingQ}</strong></div>
      <div class="q-stat"><span>طلبات ميتا آخر ساعة</span><strong>${liveCalls1h}</strong></div>
      <div class="q-stat"><span>قاعدة البيانات المجانية</span><strong>D1 · 100K/يوم</strong></div>
      <div class="q-stat"><span>طلبات السيرفر اليوم</span><strong>${cfToday.toLocaleString()} / 100K</strong></div>
    `;
  }
  const sub = document.getElementById('usageSubtitle');
  if (sub && data.generatedAt) {
    const t = new Date(data.generatedAt).toLocaleTimeString('ar-EG-u-nu-latn', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    sub.textContent = `آخر تحديث: ${t} · قياسات فعلية من رؤوس Meta وقاعدة بيانات Cloudflare D1 المجانية.`;
  }

  // 1. Alerts
  const alertsBox = document.getElementById('usageAlertsBox');
  if (alertsBox) {
    const alerts = data.alerts || [];
    if (!alerts.length) {
      alertsBox.innerHTML = `<div class="usage-alert ok">✓ كل الحسابات والحدود في النطاق الآمن — لا توجد تقييدات نشطة الآن.</div>`;
    } else {
      alertsBox.innerHTML = alerts.map(a => `<div class="usage-alert ${esc(a.level || 'warn')}">${esc(a.text)}</div>`).join('');
    }
  }

  // 1B. Per-App Smart Traffic Protection & 4-Lane Priority Queue Visual (Separate live card for EVERY Meta App!)
  const trafficBox = document.getElementById('usageTrafficVisualBox');
  const trafficPill = document.getElementById('usageTrafficModePill');
  const tr = data.meta?.traffic || { mode: 'normal', peakPct: 0, dmPriorityThresholdPct: 80, fullQueueThresholdPct: 95, publicBackfillResumePct: 65, repeatResumePct: 50 };
  const qPre = data.queue || {};
  const byP = qPre.byPriority || { directDm: 0, newComments: 0, deferredPublic: 0, repeatJobs: 0 };
  const qItems = Array.isArray(qPre.items) ? qPre.items : [];
  const appsList = Array.isArray(data.meta?.apps) && data.meta.apps.length
    ? data.meta.apps
    : [{ key: 'primary', label: 'التطبيق الرئيسي', ...(data.meta?.app || {}), trafficPct: tr.peakPct, trafficMode: tr.mode, queue: { ...byP, total: qPre.totalActive || 0 } }];
  const appNameByKey = new Map(appsList.map(ap => [ap.key, ap.label]));

  if (trafficPill) {
    const modeInfo = tr.mode === 'full_queue'
      ? { cls: 'danger', text: `أعلى ضغط: طابور كامل (${tr.peakPct}%)` }
      : (tr.mode === 'dm_priority'
          ? { cls: 'warn', text: `أعلى ضغط: أولوية الخاص (${tr.peakPct}%)` }
          : { cls: 'ok', text: `كل التطبيقات في الوضع الطبيعي ✓` });
    trafficPill.className = `usage-pill ${modeInfo.cls}`;
    trafficPill.textContent = modeInfo.text;
  }

  if (trafficBox) {
    const appCardsHtml = appsList.map(ap => {
      const pct = Math.max(0, Math.min(100, Math.round(ap.trafficPct ?? ap.maxPct ?? 0)));
      const mode = ap.trafficMode || (ap.blockedUntil || pct >= 95 ? 'full_queue' : (pct >= 80 ? 'dm_priority' : 'normal'));
      const apQ = ap.queue || { directDm: 0, newComments: 0, deferredPublic: 0, repeatJobs: 0, total: 0 };
      const assignedTxt = (ap.assignedAccounts || []).length ? ap.assignedAccounts.join(' · ') : 'بدون حسابات';
      const badge = mode === 'full_queue'
        ? { cls: 'danger', label: `طابور كامل (${pct}%)` }
        : (mode === 'dm_priority'
            ? { cls: 'warn', label: `أولوية الخاص (${pct}%)` }
            : { cls: 'ok', label: `طبيعي (${pct}%) ✓` });
      return `
        <div class="traffic-app-card mode-${mode}">
          <div class="traffic-app-head">
            <div style="min-width:0;">
              <strong>${esc(ap.label)}</strong>
              <small class="handle-ltr">${esc(assignedTxt)}</small>
            </div>
            <span class="usage-pill ${badge.cls}">${badge.label}</span>
          </div>

          <div class="traffic-gauge-wrap" style="margin-bottom:14px;">
            <div class="traffic-gauge-track" dir="ltr">
              <div class="traffic-zone z-ok" style="width:80%;"></div>
              <div class="traffic-zone z-warn" style="width:15%;"></div>
              <div class="traffic-zone z-danger" style="width:5%;"></div>
              <div class="traffic-tick" style="left:50%;" title="عودة المكرر تحت 50%"><span>50%</span></div>
              <div class="traffic-tick" style="left:65%;" title="الرد على الكومنت المؤجل تحت 65%"><span>65%</span></div>
              <div class="traffic-tick" style="left:80%;" title="أولوية الخاص عند 80%"><span>80%</span></div>
              <div class="traffic-tick" style="left:95%;" title="طابور كامل عند 95%"><span>95%</span></div>
              <div class="traffic-needle" style="left:${pct}%;"><em class="traffic-needle-val">${pct}%</em></div>
            </div>
          </div>

          <div class="traffic-stage-strip">
            <div class="tstage-pill ${mode === 'normal' ? 'is-on st-ok' : ''}">
              <span>1 · طبيعي (0-79%)</span>
              <small>رد كومنت + خاص فورًا</small>
            </div>
            <div class="tstage-pill ${mode === 'dm_priority' ? 'is-on st-warn' : ''}">
              <span>2 · الخاص بس (80-94%)</span>
              <small>الخاص فورًا + تأجيل الكومنت</small>
            </div>
            <div class="tstage-pill ${mode === 'full_queue' ? 'is-on st-danger' : ''}">
              <span>3 · طابور كامل (95%+)</span>
              <small>حفظ الكل وتفريغ تدريجي</small>
            </div>
          </div>

          <div class="traffic-app-lanes is-4">
            <div class="tapp-lane"><span class="queue-prio-badge p1">1 · خاص</span><strong>${apQ.directDm || 0}</strong></div>
            <div class="tapp-lane"><span class="queue-prio-badge p2">2 · جدد</span><strong>${apQ.newComments || 0}</strong></div>
            <div class="tapp-lane"><span class="queue-prio-badge p3">3 · كومنت مؤجل</span><strong>${apQ.deferredPublic || 0}</strong></div>
            <div class="tapp-lane"><span class="queue-prio-badge p4">4 · مكررين</span><strong>${apQ.repeatJobs || 0}</strong></div>
          </div>
        </div>
      `;
    }).join('');

    const filteredQItems = usageQueuePriorityFilter === 'all'
      ? qItems
      : qItems.filter(it => {
          const p = it.priority >= 4 ? '4' : (it.priority === 3 || (it.dmDone && !it.publicReplyDone) ? '3' : (it.priority === 1 || it.isDirectDm ? '1' : '2'));
          return p === String(usageQueuePriorityFilter);
        });

    const itemsHtml = qItems.length
      ? `
        <div class="queue-filter-bar">
          <button type="button" class="gfilter ${usageQueuePriorityFilter === 'all' ? 'active' : ''}" onclick="setUsageQueueFilter('all')">كل الطابور <em>${qItems.length}</em></button>
          <button type="button" class="gfilter ${usageQueuePriorityFilter === '1' ? 'active' : ''}" onclick="setUsageQueueFilter('1')">أولوية 1 · خاص <em>${byP.directDm || 0}</em></button>
          <button type="button" class="gfilter ${usageQueuePriorityFilter === '2' ? 'active' : ''}" onclick="setUsageQueueFilter('2')">أولوية 2 · جدد <em>${byP.newComments || 0}</em></button>
          <button type="button" class="gfilter ${usageQueuePriorityFilter === '3' ? 'active' : ''}" onclick="setUsageQueueFilter('3')">أولوية 3 · رد كومنت مؤجل <em>${byP.deferredPublic || 0}</em></button>
          <button type="button" class="gfilter ${usageQueuePriorityFilter === '4' ? 'active' : ''}" onclick="setUsageQueueFilter('4')">أولوية 4 · مكررين <em>${byP.repeatJobs || 0}</em></button>
        </div>
        ${filteredQItems.length ? `<div class="queue-live-list">
          ${filteredQItems.map(it => {
            const pCls = it.priority >= 4 ? 'p4' : (it.priority === 3 || (it.dmDone && !it.publicReplyDone) ? 'p3' : (it.priority === 1 || it.isDirectDm ? 'p1' : 'p2'));
            const pLbl = pCls === 'p4'
              ? 'أولوية 4 · مكرر'
              : (pCls === 'p3'
                  ? 'أولوية 3 · رد كومنت مؤجل (الخاص اتبعت ✓)'
                  : (pCls === 'p1' ? 'أولوية 1 · مستني رد خاص' : 'أولوية 2 · كومنت جديد'));
            const typeBadge = it.isDirectDm
              ? '<span class="queue-type-badge dm">رد خاص / ستوري / زر</span>'
              : '<span class="queue-type-badge cmt">كومنت</span>';
            const appLbl = appNameByKey.get(it.metaAppKey) || '';
            return `
              <div class="queue-live-item ${pCls}">
                <div class="queue-live-main">
                  ${typeBadge}
                  <strong class="handle-ltr">@${esc(it.username || 'user')}</strong>
                  <span class="queue-live-text">${esc(it.commentText || it.automationName || '')}</span>
                </div>
                <div class="queue-live-meta">
                  ${appLbl ? `<span class="queue-app-chip">${esc(appLbl.replace('تطبيق ميتا الرئيسي ', '').replace('تطبيق ', ''))}</span>` : ''}
                  <span class="queue-prio-badge ${pCls}">${pLbl}</span>
                  ${it.lastError ? `<small>${esc(it.lastError)}</small>` : ''}
                </div>
              </div>
            `;
          }).join('')}
        </div>` : `<div class="queue-live-empty">مفيش عمليات منتظرة في الأولوية دي حاليًا ✓</div>`}`
      : `<div class="queue-live-empty">✓ الطابور فاضي تمامًا دلوقتي — كل الكومنتات وردود الستوري والزراير بتتنفّذ فورًا بدون انتظار.</div>`;

    trafficBox.innerHTML = `
      <div class="traffic-apps-grid">${appCardsHtml}</div>

      <div class="traffic-rules-strip">
        <div class="trule-chip is-ok"><strong>0–49%</strong><span>كله فوري + المكرر مسموح</span></div>
        <div class="trule-chip is-calm"><strong>50–79%</strong><span>الجدد والخاص فوري · تأجيل المكرر (4)</span></div>
        <div class="trule-chip is-warn"><strong>80–94%</strong><span>الخاص فوري بس · تأجيل رد الكومنت (3)</span></div>
        <div class="trule-chip is-danger"><strong>95–100%</strong><span>طابور كامل بترتيب 1 ← 2 ← 3 ← 4</span></div>
      </div>

      <div class="queue-priority-header">
        <strong>ترتيب أولوية التفريغ من الطابور (من الأعلى للأقل: 1 ← 2 ← 3 ← 4)</strong>
        <span>العدادات مباشرة بنافذة متحركة آخر 60 دقيقة</span>
      </div>

      <div class="queue-lanes-grid is-4">
        <div class="queue-lane lane-p1">
          <div class="queue-lane-head">
            <span class="queue-prio-badge p1">أولوية 1 · مستنيين رد خاص</span>
            <strong>${byP.directDm || 0}</strong>
          </div>
          <small>أعلى أولوية: ردود الستوري وضغطات «ابدأ / عملت فولو» تتبعت قبل أي حد.</small>
        </div>
        <div class="queue-lane lane-p2">
          <div class="queue-lane-head">
            <span class="queue-prio-badge p2">أولوية 2 · كومنتات ناس جديدة</span>
            <strong>${byP.newComments || 0}</strong>
          </div>
          <small>الناس الجديدة اللي دخلت الطابور — يتبعتلهم الخاص + الرد على الكومنت بعد أولوية 1.</small>
        </div>
        <div class="queue-lane lane-p3">
          <div class="queue-lane-head">
            <span class="queue-prio-badge p3">أولوية 3 · ردود كومنتات مؤجلة</span>
            <strong>${byP.deferredPublic || 0}</strong>
          </div>
          <small>الخاص اتبعت لهم خلاص ✓ — يترد على كومنتاتهم تلقائيًا لما الضغط ينزل تحت 65%.</small>
        </div>
        <div class="queue-lane lane-p4">
          <div class="queue-lane-head">
            <span class="queue-prio-badge p4">أولوية 4 · ناس مكررة</span>
            <strong>${byP.repeatJobs || 0}</strong>
          </div>
          <small>كرروا الكومنت على نفس البوست — آخر أولوية بعد الكل ولما الضغط يهدى تحت 50%.</small>
        </div>
      </div>

      ${itemsHtml}
    `;
  }

  // 2. Meta App-Level Box (Supports multiple isolated Meta Apps: Movies + Gaming!)
  const appBox = document.getElementById('usageMetaAppBox');
  const apps = Array.isArray(data.meta?.apps) && data.meta.apps.length ? data.meta.apps : [{ key: 'primary', label: 'التطبيق الرئيسي', ...(data.meta?.app || {}) }];
  if (appBox) {
    appBox.innerHTML = apps.map(ap => {
      const callPct = Math.min(100, Math.round(ap.callCountPct || 0));
      const cpuPct = Math.min(100, Math.round(ap.cpuPct || 0));
      const timePct = Math.min(100, Math.round(ap.totalTimePct || 0));
      const cooldownHtml = ap.blockedUntil
        ? `<div class="usage-alert danger" style="margin-bottom:8px;">تقييد مؤقت: ${esc(ap.blockReason || '')} · ينتهي خلال ${formatCountdownMin(ap.blockedUntil)}</div>`
        : '';
      const assigned = (ap.assignedAccounts || []).length ? ap.assignedAccounts.join(' · ') : 'بدون حسابات';
      return `
        <div style="${apps.length > 1 ? 'padding:10px 12px; border:1px solid var(--border); border-radius:12px; margin-bottom:10px; background:var(--surface-2);' : ''}">
          ${apps.length > 1 ? `<div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px; gap:8px;">
            <strong style="font-size:13px;">${esc(ap.label)}</strong>
            <span class="usage-pill ${ap.blockedUntil ? 'danger' : 'ok'}">${ap.blockedUntil ? 'موقوف مؤقتًا' : 'معزول ونشط ✓'}</span>
          </div>
          <div class="hint" style="margin:0 0 8px; font-size:11px;">الحسابات: <span class="handle-ltr">${esc(assigned)}</span> · <span style="white-space:nowrap;">طلبات الساعة: <strong>${ap.calls1h || 0}</strong></span></div>` : ''}
          ${cooldownHtml}
          <div class="usage-meter-row">
            <div class="usage-meter-head"><span>عدد الطلبات</span><strong>${callPct}%</strong></div>
            <div class="usage-bar"><div class="usage-bar-fill ${formatUsagePctClass(callPct)}" style="width:${callPct}%"></div></div>
          </div>
          <div class="usage-meter-row">
            <div class="usage-meter-head"><span>استهلاك المعالج</span><strong>${cpuPct}%</strong></div>
            <div class="usage-bar"><div class="usage-bar-fill ${formatUsagePctClass(cpuPct)}" style="width:${cpuPct}%"></div></div>
          </div>
          <div class="usage-meter-row" style="margin-bottom:4px;">
            <div class="usage-meter-head"><span>زمن التنفيذ</span><strong>${timePct}%</strong></div>
            <div class="usage-bar"><div class="usage-bar-fill ${formatUsagePctClass(timePct)}" style="width:${timePct}%"></div></div>
          </div>
        </div>
      `;
    }).join('') + `
      <div class="usage-mini-kpis">
        <div class="usage-mini-kpi"><span>إجمالي طلبات الساعة</span><strong>${(data.meta?.app?.calls1h || 0).toLocaleString()}</strong></div>
        <div class="usage-mini-kpi"><span>ردود خاصة / ساعة</span><strong>${(data.meta?.app?.privateReplies1h || 0).toLocaleString()}</strong></div>
        <div class="usage-mini-kpi"><span>فحص بروفايل / ساعة</span><strong>${(data.meta?.app?.profileCalls1h || 0).toLocaleString()}</strong></div>
      </div>
      <p class="hint" style="margin:10px 0 0; font-size:11.5px;">كل تطبيق ميتا منفصل له سقفه المستقل (200 طلب/ساعة × عدد مستخدميه) بدون التأثير على التطبيق الآخر.</p>
    `;
  }

  // 3. Durable Queue Box
  const qBox = document.getElementById('usageQueueBox');
  const q = data.queue || {};
  if (qBox) {
    const etaText = q.totalActive > 0 ? `حوالي ${q.estDrainMin} دقيقة` : 'فوري (الطابور فارغ)';
    qBox.innerHTML = `
      <div class="usage-mini-kpis" style="margin-top:0;">
        <div class="usage-mini-kpi"><span>منتظر في الطابور</span><strong>${q.pending || 0}</strong></div>
        <div class="usage-mini-kpi"><span>قيد الإرسال الآن</span><strong>${q.processing || 0}</strong></div>
        <div class="usage-mini-kpi"><span>مكتمل آخر 24 ساعة</span><strong>${q.done24h || 0}</strong></div>
      </div>
      <div class="usage-mini-kpis">
        <div class="usage-mini-kpi"><span>الوقت المتوقع للانتهاء</span><strong style="font-size:13px;">${etaText}</strong></div>
        <div class="usage-mini-kpi"><span>فاشل</span><strong>${q.failed || 0}</strong></div>
        <div class="usage-mini-kpi"><span>منتهي (&gt; 7 أيام)</span><strong>${q.expired || 0}</strong></div>
      </div>
      <p class="hint" style="margin:10px 0 0; font-size:11.5px;">دورة Cron كل ${q.cronIntervalMin || 5} دقائق بحد أقصى ${q.maxBatchPerCron || 12} عملية في الدورة لحماية حد Cloudflare Free (50 Subrequests).</p>
    `;
  }

  // 4. Per-Account Cards
  const accGrid = document.getElementById('usageAccountsGrid');
  if (accGrid) {
    const accounts = data.meta?.accounts || [];
    accGrid.innerHTML = accounts.map(a => {
      const isFb = a.platform === 'facebook';
      const privPct = Math.min(100, Math.round(((a.privateReplies1h || 0) / Math.max(1, a.privateReplyCap || 700)) * 100));
      const bucPct = Math.min(100, Math.round(a.bucUsage?.maxPct || 0));
      const statusMap = {
        healthy: { cls: 'ok', label: 'نشط' },
        throttled: { cls: 'warn', label: 'تهدئة تلقائية' },
        blocked: { cls: 'danger', label: `موقوف · ${formatCountdownMin(a.blockedUntil)}` },
        disconnected: { cls: 'muted', label: 'غير مربوط' }
      };
      const st = statusMap[a.status] || statusMap.disconnected;
      const tokBadge = a.connectedVia !== 'oauth'
        ? `<span class="usage-pill muted">بدون توكن OAuth</span>`
        : (a.tokenType === 'page'
            ? `<span class="usage-pill ok">Page Token ✓</span>`
            : (a.tokenType === 'user'
                ? `<span class="usage-pill warn">User Token ⚠️</span>`
                : `<span class="usage-pill muted">اضغط فحص التوكنز</span>`));
      const tplBadge = a.platform === 'instagram'
        ? `<span class="usage-pill muted">قالب: ${esc(a.preferredDmTemplate || 'generic')}</span>`
        : '';
      return `
        <div class="usage-acc-card">
          <div class="usage-acc-head">
            <div class="usage-acc-ident">
              <div class="platform-ico ${isFb ? 'fb' : 'ig'}" style="width:30px;height:30px;">${window.platformLogoSvg(isFb ? 'facebook' : 'instagram', 18)}</div>
              <div style="min-width:0;">
                <strong class="handle-ltr">${esc(a.handle || a.name)}</strong>
                <small>${esc(a.name)}</small>
              </div>
            </div>
            <span class="usage-pill ${st.cls}">${st.label}</span>
          </div>
          <div class="usage-acc-badges">
            ${tokBadge}
            <span class="usage-pill muted">${esc(a.metaAppLabel || 'التطبيق الرئيسي')}</span>
            ${tplBadge}
            ${a.queued > 0 ? `<span class="usage-pill warn">طابور: ${a.queued} (~${a.estDrainMin} د)</span>` : ''}
          </div>
          <div class="usage-meter-row">
            <div class="usage-meter-head"><span>الردود الخاصة آخر ساعة (سقف الحساب النظري)</span><strong>${a.privateReplies1h || 0} / ${a.privateReplyCap || 700}</strong></div>
            <div class="usage-bar"><div class="usage-bar-fill ${formatUsagePctClass(privPct)}" style="width:${privPct}%"></div></div>
          </div>
          <div class="usage-meter-row" style="margin-bottom:6px;">
            <div class="usage-meter-head"><span>استهلاك حدود الأعمال من ميتا</span><strong>${bucPct}%</strong></div>
            <div class="usage-bar"><div class="usage-bar-fill ${formatUsagePctClass(bucPct)}" style="width:${bucPct}%"></div></div>
          </div>
          <div class="hint" style="margin:0; font-size:11.5px; display:flex; justify-content:space-between; flex-wrap:wrap; gap:6px;">
            <span>إجمالي طلبات الساعة: <strong>${a.calls1h || 0}</strong></span>
            <span>ردود كومنت: <strong>${a.commentReplies1h || 0}</strong></span>
            <span>أخطاء: <strong>${a.errors1h || 0}</strong></span>
          </div>
          ${a.blockReason ? `<div class="usage-alert danger" style="margin-top:8px; padding:7px 10px;">${esc(a.blockReason)}</div>` : ''}
        </div>
      `;
    }).join('') || '<div class="empty-state-sm">لا توجد حسابات مربوطة بعد.</div>';
  }

  // 5. Cloudflare Free Plan Box
  const cfBox = document.getElementById('usageCloudflareBox');
  const cf = data.cloudflare || {};
  if (cfBox) {
    const items = [
      { title: 'طلبات Workers اليوم', used: cf.workerRequests?.used || 0, limit: cf.workerRequests?.limit || 100000, measured: true, fmt: v => v.toLocaleString() },
      { title: 'كتابة صفوف D1 اليوم', used: cf.d1RowWrites?.used || 0, limit: cf.d1RowWrites?.limit || 100000, measured: true, fmt: v => v.toLocaleString() },
      { title: 'قراءة صفوف D1 اليوم', used: cf.d1RowReads?.used || 0, limit: cf.d1RowReads?.limit || 5000000, measured: false, fmt: v => v.toLocaleString() },
      { title: 'عمليات كتابة KV اليوم', used: cf.kvWrites?.used || 0, limit: cf.kvWrites?.limit || 1000, measured: true, fmt: v => v.toLocaleString() },
      { title: 'حجم قاعدة البيانات D1', used: cf.storageBytes?.used || 0, limit: cf.storageBytes?.limit || (500 * 1024 * 1024), measured: false, fmt: formatBytesAr }
    ];
    cfBox.innerHTML = items.map(it => {
      const pct = Math.min(100, Math.round((it.used / Math.max(1, it.limit)) * 100));
      return `
        <div class="usage-cf-item">
          <div class="usage-cf-top">
            <span>${it.title}</span>
            <span class="usage-tag ${it.measured ? 'measured' : 'est'}">${it.measured ? 'فعلي' : 'تقديري'}</span>
          </div>
          <div class="usage-cf-val">${it.fmt(it.used)} <small style="font-weight:400; color:var(--text-3); font-size:11.5px;">/ ${it.fmt(it.limit)}</small></div>
          <div class="usage-bar"><div class="usage-bar-fill ${formatUsagePctClass(pct)}" style="width:${pct}%"></div></div>
        </div>
      `;
    }).join('');
  }
  const cfNote = document.getElementById('usageCfNote');
  if (cfNote && cf.tableCounts) {
    const tc = cf.tableCounts;
    cfNote.textContent = `${cf.measurementNote || ''} · السجلات المخزنة في D1: ${tc.inboxThreads || 0} محادثة · ${tc.inboxMessages || 0} رسالة · ${tc.contacts || 0} عميل · ${tc.logs || 0} سجل · ${tc.dedup || 0} معرّف منع تكرار · ${tc.cache || 0} كاش مستخدمين.`;
  }
}

window.setUsageQueueFilter = function (p) {
  usageQueuePriorityFilter = usageQueuePriorityFilter === String(p) && p !== 'all' ? 'all' : String(p || 'all');
  if (window._lastUsageData) renderUsageDashboard(window._lastUsageData);
};
