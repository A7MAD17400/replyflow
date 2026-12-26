/**
 * ReplyFlow Pro — Full Cloudflare Workers + KV + Cron Suite (24/7 Free Tier)
 * Covers:
 *  - Admin PIN Lock (HMAC cookie) + Public /webhook, /r/:code, /hub/:slug, /health
 *  - Opening DM ("ابدأ") -> Smart Follow Check (skips follow gate for existing followers!)
 *  - Advanced Nodes: A/B Split, Unique Coupon, Spot Limit Counter, External Webhook, Lead Capture, DM Image Card, Smart Delay, Auto Tag
 *  - Multi-Post Targeting, Exclude Keywords, Schedule/Expiry, Auto-Like Comment, Per-Account 200/hr Quota, Quiet Hours
 *  - Unified Live Inbox + Human Handover Pause
 *  - Mini Link Hub (/hub/:slug) + Tracked Short Links (/r/:code) + Auto UTM
 *  - Instant Telegram Lead Alerts + Daily CF Quota Counter + Version History
 */

import {
  CF_FREE_LIMITS,
  RETENTION_POLICY,
  createInvocationBudget,
  ensureRelationalSchema,
  migrateLegacyToRelational,
  claimEventDedup,
  claimStoryCooldown,
  claimButtonTapGuard,
  isButtonFlowCompleted,
  markButtonFlowCompleted,
  hasPendingDeferredPostback,
  getFailedFollowAttemptCount,
  recordFailedFollowAttempt,
  getTokenAlerts,
  recordTokenAlert,
  clearTokenAlert,
  getUserPostCommentStatus,
  hasHigherPriorityPendingJobs,
  hasDueDeliveryJobs,
  enqueueDeliveryJob,
  claimDeliveryJobById,
  claimNextDueJobs,
  checkpointDeliveryJob,
  completeDeliveryJob,
  completeDeliveryJobWithLog,
  rescheduleDeliveryJob,
  getQueueSummary,
  getCachedMetaUser,
  upsertCachedMetaUser,
  savePendingFollowups,
  popPendingFollowups,
  insertActivityLog,
  upsertContactRow,
  recordInboxRelational,
  loadRelationalCollections,
  recordDailyMetrics,
  runPeriodicRetention,
  checkAuthRateLimit,
  recordAuthFailure,
  clearAuthFailures,
  listFailedDeliveryJobs,
  retryFailedDeliveryJob,
  clearFailedDeliveryJobs,
  getAnalyticsSummary
} from './d1-store.js';

import {
  META_POLICY,
  parseMetaUsageHeaders,
  classifyMetaError,
  computeBackoffMs,
  isWithinPrivateReplyWindow,
  isWithin24hMessagingWindow,
  checkRateGate,
  metaApiFetch,
  getBlockedScopes,
  buildUsageAndLimitsReport
} from './meta-rate-limiter.js';

const ACTIVE_STORIES_CACHE = new Map();
const FAILED_MEDIA_LOOKUPS = new Set();
const MAX_FAILED_MEDIA_CACHE = 500;

function markFailedMediaLookup(postId) {
  if (!postId) return;
  if (FAILED_MEDIA_LOOKUPS.size >= MAX_FAILED_MEDIA_CACHE) {
    const oldest = FAILED_MEDIA_LOOKUPS.values().next().value;
    if (oldest !== undefined) FAILED_MEDIA_LOOKUPS.delete(oldest);
  }
  FAILED_MEDIA_LOOKUPS.add(postId);
}

function timingSafeEqualStr(a, b) {
  const sa = String(a ?? '');
  const sb = String(b ?? '');
  const len = Math.max(sa.length, sb.length);
  let diff = sa.length ^ sb.length;
  for (let i = 0; i < len; i++) {
    diff |= (sa.charCodeAt(i) || 0) ^ (sb.charCodeAt(i) || 0);
  }
  return diff === 0;
}

function validateHttpUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  try {
    const u = new URL(s);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    return u.toString();
  } catch {
    return null;
  }
}

function validateOutboundWebhookUrl(raw, selfHost = '') {
  const s = String(raw || '').trim();
  if (!s) return null;
  try {
    const u = new URL(s);
    if (u.protocol !== 'https:') return null;
    const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (!host) return null;
    if (selfHost && host === String(selfHost).toLowerCase()) return null;
    if (
      host === 'localhost' ||
      host.endsWith('.localhost') ||
      host.endsWith('.local') ||
      host.endsWith('.internal') ||
      host === '::1' ||
      host === '::' ||
      host === '0.0.0.0' ||
      /^::ffff:/i.test(host) ||
      /^127\./.test(host) ||
      /^10\./.test(host) ||
      /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host) ||
      /^192\.168\./.test(host) ||
      /^169\.254\./.test(host) ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
      /^f[cd][0-9a-f]{2}:/i.test(host) ||
      /^fe80:/i.test(host)
    ) {
      return null;
    }
    return u.toString();
  } catch {
    return null;
  }
}

function csvSafeCell(val) {
  let s = String(val ?? '');
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return `"${s.replace(/"/g, '""')}"`;
}

async function readJsonBody(request) {
  try {
    const data = await request.json();
    if (data && typeof data === 'object') return { ok: true, data };
    return { ok: false, error: 'Invalid JSON object' };
  } catch {
    return { ok: false, error: 'Malformed JSON body' };
  }
}

function sanitizeSettingsForClient(settings) {
  const s = settings || {};
  return {
    ...s,
    appSecret: '',
    hasAppSecret: !!(s.appSecret),
    metaApps: (s.metaApps || []).map(ma => ({
      key: ma.key,
      label: ma.label,
      appId: ma.appId,
      verifyToken: ma.verifyToken,
      hasSecret: !!(ma.appSecret)
    })),
    telegramBotToken: '',
    hasTelegramBotToken: !!(s.telegramBotToken),
    aiApiKey: '',
    hasAiApiKey: !!(s.aiApiKey),
    adminPin: '',
    hasAdminPin: !!(s.adminPin),
    sessionSecret: undefined
  };
}

function sanitizeStateForClient(db, tokenAlerts = []) {
  return {
    ...db,
    settings: sanitizeSettingsForClient(db.settings),
    accounts: (db.accounts || []).map(a => ({ ...a, accessToken: '', hasToken: !!a.accessToken })),
    tokenAlerts
  };
}

function jsonResponse(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...extraHeaders
    }
  });
}

function genId(prefix = 'id') {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 8)}`;
}

function normalizeArabic(text) {
  return String(text || '')
    .replace(/[\u0640\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '') // strip tatweel & invisible bidi/zero-width
    .replace(/[\u0610-\u061A\u064B-\u065F\u0670\u06D6-\u06ED]/g, '') // strip diacritics/tashkeel
    .replace(/[٠-٩]/g, d => String(d.charCodeAt(0) - 0x0660)) // Arabic-Indic digits
    .replace(/[۰-۹]/g, d => String(d.charCodeAt(0) - 0x06F0)) // Persian digits
    .trim()
    .toLowerCase()
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/[ىی]/g, 'ي')
    .replace(/ک/g, 'ك')
    .replace(/\s+/g, ' ');
}

function foldElongation(norm) {
  // Collapse 3+ consecutive identical letters (e.g. "ليييينك" -> "لينك", "liiiink" -> "link")
  return String(norm || '').replace(/(.)\1{2,}/g, '$1');
}

function stripEdgePunctuation(norm) {
  return String(norm || '').replace(/^[\p{P}\p{S}\s]+|[\p{P}\p{S}\s]+$/gu, '').trim();
}

function matchesKeywordToken(normText, rawKeyword, matchMode = 'contains') {
  const kw = normalizeArabic(rawKeyword);
  if (!kw) return false;
  const mode = String(matchMode || 'contains').toLowerCase();
  const foldedText = foldElongation(normText);
  const foldedKw = foldElongation(kw);
  if (mode === 'exact') {
    const cleanText = stripEdgePunctuation(normText);
    const cleanFolded = stripEdgePunctuation(foldedText);
    return cleanText === kw || cleanFolded === foldedKw;
  }
  if (mode === 'starts_with') {
    const cleanText = stripEdgePunctuation(normText);
    const cleanFolded = stripEdgePunctuation(foldedText);
    return cleanText.startsWith(kw) || cleanFolded.startsWith(foldedKw);
  }
  if (mode === 'word') {
    const tokens = normText.split(/[\s\p{P}\p{S}]+/u).filter(Boolean);
    const foldedTokens = foldedText.split(/[\s\p{P}\p{S}]+/u).filter(Boolean);
    return tokens.includes(kw) || foldedTokens.includes(foldedKw);
  }
  // Default: 'contains'
  return normText.includes(kw) || foldedText.includes(foldedKw);
}

function isWithinScheduleWindow(cfg) {
  if (cfg?.startsAt) {
    const startMs = Date.parse(cfg.startsAt);
    if (Number.isFinite(startMs) && startMs > Date.now()) return false;
  }
  if (cfg?.expiresAt) {
    const expMs = Date.parse(cfg.expiresAt);
    if (Number.isFinite(expMs) && expMs < Date.now()) return false;
  }
  return true;
}

function matchesAutomationKeywords(rawText, cfg, { allowAnyWhenEmpty = true } = {}) {
  const norm = normalizeArabic(rawText);
  const ex = (cfg?.excludeKeywords || []).map(normalizeArabic).filter(Boolean);
  if (ex.length && ex.some(w => matchesKeywordToken(norm, w, 'contains'))) return false;
  if (cfg?.triggerType === 'any') {
    return allowAnyWhenEmpty ? true : norm.length > 0;
  }
  const kws = (cfg?.keywords || []).map(k => normalizeArabic(k)).filter(Boolean);
  if (!kws.length || !norm) return false;
  const mode = cfg?.matchMode || 'contains';
  return kws.some(kw => matchesKeywordToken(norm, kw, mode));
}

function renderTemplate(text, vars) {
  const rawUser = String(vars.username || '').replace(/^@/, '').trim();
  // Never print raw numeric Instagram Scoped IDs like @178414... in user-facing messages!
  const cleanUser = (rawUser && !/^\d{8,}$/.test(rawUser)) ? `@${rawUser}` : 'صديقي';
  return String(text || '')
    .replace(/\{username\}/gi, cleanUser)
    .replace(/\{comment\}/gi, vars.comment || '')
    .replace(/\{coupon\}/gi, vars.coupon || '');
}

function pickVariation(list) {
  const clean = (list || []).map(v => String(v || '').trim()).filter(Boolean);
  if (!clean.length) return '';
  return clean[Math.floor(Math.random() * clean.length)];
}

function makePosterSvg(title, badge, c1, c2) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" data-v="3" width="320" height="400" viewBox="0 0 320 400">
    <defs>
      <linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0%" stop-color="${c1}"/>
        <stop offset="100%" stop-color="${c2}"/>
      </linearGradient>
      <radialGradient id="orb1" cx="22%" cy="18%" r="58%">
        <stop offset="0%" stop-color="rgba(255,255,255,0.34)"/>
        <stop offset="100%" stop-color="rgba(255,255,255,0)"/>
      </radialGradient>
      <radialGradient id="orb2" cx="85%" cy="76%" r="55%">
        <stop offset="0%" stop-color="rgba(255,255,255,0.18)"/>
        <stop offset="100%" stop-color="rgba(255,255,255,0)"/>
      </radialGradient>
      <linearGradient id="sheen" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0%" stop-color="rgba(255,255,255,0.14)"/>
        <stop offset="45%" stop-color="rgba(255,255,255,0)"/>
        <stop offset="100%" stop-color="rgba(0,0,0,0.32)"/>
      </linearGradient>
    </defs>
    <rect width="320" height="400" fill="url(#g)"/>
    <rect width="320" height="400" fill="url(#orb1)"/>
    <rect width="320" height="400" fill="url(#orb2)"/>
    <circle cx="272" cy="82" r="96" fill="rgba(255,255,255,0.06)"/>
    <circle cx="48" cy="318" r="118" fill="rgba(0,0,0,0.18)"/>
    <path d="M-20 265 Q130 190 340 250 L340 400 L-20 400 Z" fill="rgba(0,0,0,0.18)"/>
    <rect width="320" height="400" fill="url(#sheen)"/>
  </svg>`;
  return 'data:image/svg+xml;utf8,' + encodeURIComponent(svg);
}

function escHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function buildFlowFromAutomation(auto) {
  const nodes = [
    {
      id: 'node_trigger',
      type: 'trigger',
      title: 'كومنت جديد',
      x: 912,
      y: 120,
      data: {
        channel: 'comment',
        accountId: auto.accountId || 'acc_ig_demo',
        postId: auto.postId || 'post_all',
        postIds: Array.isArray(auto.postIds) ? auto.postIds : [auto.postId || 'post_all'],
        triggerType: auto.triggerType || 'any',
        matchMode: auto.matchMode || 'contains',
        keywords: auto.keywords || ['لينك'],
        excludeKeywords: auto.excludeKeywords || [],
        expiresAt: auto.expiresAt || '',
        autoLike: !!auto.autoLike,
        tagToAdd: auto.tagToAdd || '',
        oncePerUser: !!auto.oncePerUser
      }
    }
  ];
  const edges = [];
  let prevId = 'node_trigger';
  let prevPort = 'out';

  if (auto.publicReply?.enabled) {
    nodes.push({
      id: 'node_reply',
      type: 'public_reply',
      title: 'رد على الكومنت',
      x: 520,
      y: 32,
      data: { delaySec: auto.delaySec ?? 1, variations: auto.publicReply.variations || ['بعتلك التفاصيل في الخاص'] }
    });
    edges.push({ id: 'e_trig_reply', from: 'node_trigger', fromPort: 'out', to: 'node_reply' });
  }
  if (auto.dmFlow?.opening?.enabled) {
    nodes.push({
      id: 'node_opening',
      type: 'opening_dm',
      title: 'رسالة البداية (زر ابدأ)',
      x: 560,
      y: 232,
      data: {
        message: auto.dmFlow.opening.message || 'أهلاً دوس START 👇',
        subtitle: auto.dmFlow.opening.subtitle ?? '(لو الرد اتأخر شوية فده بسبب الضغط، هيوصلك تلقائيًا من غير ما تبعت تاني 🙏)',
        buttonText: auto.dmFlow.opening.buttonText || 'ابدأ الآن 🚀'
      }
    });
    edges.push({ id: 'e_trig_open', from: 'node_trigger', fromPort: 'out', to: 'node_opening' });
    prevId = 'node_opening';
    prevPort = 'out';
  }
  if (auto.dmFlow?.followGate?.enabled) {
    nodes.push({
      id: 'node_follow',
      type: 'follow_gate',
      title: 'فحص الفولو الذكي',
      x: 224,
      y: 232,
      data: {
        requestMessage: auto.dmFlow.followGate.message || '',
        requestSubtitle: auto.dmFlow.followGate.subtitle ?? '(بعد الفولو، لو اللينك اتأخر لحظات فده بسبب الضغط وهيوصلك تلقائيًا 🙏)',
        notFollowingMessage: auto.dmFlow.followGate.notFollowingMessage || 'لسه مش ظاهر إنك عملت فولو 👀 اعمل فولو للأكونت الأول وهبعتلك اللينك فورًا!',
        confirmButtonText: auto.dmFlow.followGate.buttonText || 'عملت فولو ✅ ابعت اللينك',
        showProfileButton: auto.dmFlow.followGate.showProfileButton !== false,
        profileButtonText: auto.dmFlow.followGate.profileButtonText || 'البروفايل',
        autoSendOnFollow: true
      }
    });
    edges.push({ id: 'e_prev_follow', from: prevId, fromPort: prevPort, to: 'node_follow' });
    prevId = 'node_follow';
    prevPort = 'followed';
  }
  if (auto.dmFlow?.enabled) {
    nodes.push({
      id: 'node_dm',
      type: 'dm_message',
      title: 'إرسال اللينك في DM',
      x: -144,
      y: 208,
      data: {
        message: auto.dmFlow.message || '',
        subtitle: auto.dmFlow.subtitle || '',
        existingFollowerMessage: auto.dmFlow.existingFollowerMessage || '',
        existingFollowerSubtitle: auto.dmFlow.existingFollowerSubtitle || '',
        buttons: auto.dmFlow.buttons || []
      }
    });
    edges.push({ id: 'e_prev_dm', from: prevId, fromPort: prevPort, to: 'node_dm' });
    const qBtn = (auto.dmFlow.buttons || []).find(b => b.type === 'quick_reply' && b.followUpMessage);
    if (qBtn) {
      nodes.push({
        id: 'node_followup',
        type: 'followup_dm',
        title: 'رسالة متابعة',
        x: -464,
        y: 336,
        data: { triggerLabel: qBtn.label, message: qBtn.followUpMessage }
      });
      edges.push({ id: 'e_dm_follow', from: 'node_dm', fromPort: 'out', to: 'node_followup' });
    }
  }
  return { nodes, edges };
}

function defaultState(env, origin) {
  const now = new Date().toISOString();
  const auto1 = {
    id: 'auto_starter_link',
    accountId: 'acc_ig_demo',
    folder: 'عام',
    pinned: true,
    name: 'Starter Comment → Follow Check → Link DM',
    active: true,
    postId: 'post_demo_1',
    postIds: ['post_demo_1'],
    triggerType: 'any',
    matchMode: 'contains',
    keywords: ['link', 'info', 'send'],
    excludeKeywords: [],
    autoLike: true,
    oncePerUser: false,
    delaySec: 1,
    publicReply: { enabled: true, variations: ['Sent you a DM! ✉️', 'Check your DMs!', 'Just sent it to your inbox ✓'] },
    dmFlow: {
      enabled: true,
      opening: {
        enabled: true,
        message: 'Hey! Tap START 👇',
        subtitle: '(Short delay possible during high traffic — link arrives automatically 🙏)',
        buttonText: 'START'
      },
      followGate: {
        enabled: true,
        message: 'Could you follow first and tap below? 🫡',
        subtitle: '(After following, your link arrives automatically even during peak traffic 🙏)',
        notFollowingMessage: 'Looks like you haven\'t followed yet — tap Follow and try again 🫡',
        buttonText: 'I Followed',
        showProfileButton: true,
        profileButtonText: 'Profile',
        autoSendOnFollow: true
      },
      existingFollowerMessage: 'Here you go!',
      message: 'Here\'s your link — thanks for the follow! 🙌',
      buttons: [
        { id: 'btn_1', type: 'url', label: 'Open Link', value: 'https://example.com/your-link', trackClicks: false }
      ]
    },
    tagToAdd: '',
    versions: [],
    stats: { triggered: 0, publicReplies: 0, dmsSent: 0, buttonClicks: 0, spark: [0, 0, 0, 0, 0, 0, 0] },
    createdAt: now,
    updatedAt: now
  };
  auto1.flow = buildFlowFromAutomation(auto1);

  return {
    settings: {
      mode: env.META_APP_ID ? 'live' : 'simulator',
      metaAppId: env.META_APP_ID || '',
      appSecret: env.META_APP_SECRET || '',
      publicBaseUrl: env.PUBLIC_BASE_URL || origin || '',
      verifyToken: env.WEBHOOK_VERIFY_TOKEN || 'replyflow_verify_2026',
      graphApiVersion: 'v21.0',
      globalPaused: false,
      maxDmsPerHour: 700,
      minDelaySec: 2,
      maxDelaySec: 6,
      delayApologyEnabled: true,
      delayApologyText: 'Sorry for the slight delay due to high traffic 🙏',
      ignoreNestedReplies: true,
      maxFailedFollowChecks: 4,
      testBypassHandles: '',
      quietHoursEnabled: false,
      quietStart: '02:00',
      quietEnd: '08:00',
      timezone: 'Africa/Cairo',
      requireWebhookSignature: true,
      sessionVersion: 1,
      autoUtm: true,
      enableInbox: false,
      enableContacts: false,
      enableLinkHub: false,
      adminPin: '',
      telegramBotToken: '',
      telegramChatId: '',
      aiApiKey: ''
    },
    accounts: [
      { id: 'acc_ig_demo', platform: 'instagram', name: 'My Instagram Account', handle: '@your_account', externalId: '', accessToken: '', connectedVia: 'simulator', active: true, createdAt: now }
    ],
    posts: [
      { id: 'post_next', accountId: 'all', title: 'Next Post / Trial Reel Automatically', type: 'trial_reel', caption: 'Automatically attaches to your next published Reel or Trial Reel', thumbnail: '🎬', coverUrl: makePosterSvg('Next Post', 'NEXT', '#ec4899', '#7c3aed') },
      { id: 'post_demo_1', accountId: 'acc_ig_demo', title: 'Sample Reel — Comment to DM', type: 'reel', caption: 'Comment "link" below to receive the link in your DMs', thumbnail: '🎞️', coverUrl: makePosterSvg('Sample Reel', 'REEL', '#7c3aed', '#1e1b4b') }
    ],
    automations: [auto1],
    contacts: [],
    inbox: [],
    linkHubs: [
      {
        slug: 'links',
        title: 'My Links',
        bio: 'All my links in one fast page',
        views: 0,
        links: [
          { id: 'lh_1', label: 'My Website', url: 'https://example.com', clicks: 0 }
        ]
      }
    ],
    logs: [],
    dailyStats: [
      { day: 'السبت', comments: 0, dms: 0, follows: 0 },
      { day: 'الأحد', comments: 0, dms: 0, follows: 0 },
      { day: 'الإثنين', comments: 0, dms: 0, follows: 0 },
      { day: 'الثلاثاء', comments: 0, dms: 0, follows: 0 },
      { day: 'الأربعاء', comments: 0, dms: 0, follows: 0 },
      { day: 'الخميس', comments: 0, dms: 0, follows: 0 },
      { day: 'الجمعة', comments: 0, dms: 0, follows: 0 }
    ],
    handledUsers: {},
    pendingFollows: {},
    pendingLeads: {},
    shortLinks: {},
    queue: [],
    hourlySentTimestamps: [],
    hourlyByAccount: {},
    dailyRequests: { date: now.slice(0, 10), count: 0 },
    processedCommentIds: []
  };
}

async function ensureD1(env, budget = null) {
  if (!env?.DB) return;
  await ensureRelationalSchema(env, budget);
}

async function kvGet(env, key) {
  if (env.DB) {
    await ensureD1(env);
    const row = await env.DB.prepare('SELECT v FROM rf_store WHERE k = ?').bind(key).first();
    if (row && typeof row.v === 'string') return row.v;
    if (env.STATE_KV) {
      const legacy = await env.STATE_KV.get(key);
      if (legacy) {
        await env.DB.prepare(
          'INSERT OR REPLACE INTO rf_store (k, v, updated_at) VALUES (?, ?, ?)'
        ).bind(key, legacy, new Date().toISOString()).run();
        return legacy;
      }
    }
    return null;
  }
  return env.STATE_KV ? env.STATE_KV.get(key) : null;
}

async function kvPut(env, key, value) {
  if (env.DB) {
    await ensureD1(env);
    await env.DB.prepare(
      'INSERT OR REPLACE INTO rf_store (k, v, updated_at) VALUES (?, ?, ?)'
    ).bind(key, value, new Date().toISOString()).run();
    return;
  }
  if (env.STATE_KV) await env.STATE_KV.put(key, value);
}

async function kvDel(env, key) {
  if (env.DB) {
    await ensureD1(env);
    await env.DB.prepare('DELETE FROM rf_store WHERE k = ?').bind(key).run();
    return;
  }
  if (env.STATE_KV) await env.STATE_KV.delete(key);
}

function pruneCoreConfig(state) {
  const now = Date.now();
  const oneHrAgo = now - 3600 * 1000;
  const sevenDaysAgo = now - 7 * 24 * 3600 * 1000;

  if (Array.isArray(state.processedCommentIds) && state.processedCommentIds.length > 200) {
    state.processedCommentIds = state.processedCommentIds.slice(-200);
  }
  if (Array.isArray(state.hourlySentTimestamps)) {
    state.hourlySentTimestamps = state.hourlySentTimestamps.filter(ts => ts > oneHrAgo);
  }
  if (state.hourlyByAccount && typeof state.hourlyByAccount === 'object') {
    for (const [accId, list] of Object.entries(state.hourlyByAccount)) {
      const fresh = (list || []).filter(ts => ts > oneHrAgo);
      if (fresh.length) state.hourlyByAccount[accId] = fresh;
      else delete state.hourlyByAccount[accId];
    }
  }
  for (const key of ['pendingFollows', 'pendingLeads']) {
    const obj = state[key];
    if (obj && typeof obj === 'object') {
      const entries = Object.entries(obj).filter(([, v]) => {
        if (!v || !v.createdAt) return true;
        return (Date.parse(v.createdAt) || 0) > sevenDaysAgo;
      });
      state[key] = Object.fromEntries(entries.slice(-500));
    }
  }
  if (state.handledUsers && typeof state.handledUsers === 'object') {
    const keys = Object.keys(state.handledUsers);
    if (keys.length > 3000) {
      const trimmed = {};
      for (const k of keys.slice(-3000)) trimmed[k] = state.handledUsers[k];
      state.handledUsers = trimmed;
    }
  }
  if (Array.isArray(state.automations)) {
    for (const a of state.automations) {
      if (Array.isArray(a.versions) && a.versions.length > 10) {
        a.versions = a.versions.slice(0, 10);
      }
    }
  }
}

function isInboxEnabled(db) {
  return db?.settings?.enableInbox === true;
}

function isContactsEnabled(db) {
  return db?.settings?.enableContacts === true;
}

function cfgUsesUsername(cfg) {
  if (!cfg) return false;
  const parts = [
    cfg.dmFlow?.opening?.message,
    cfg.dmFlow?.followGate?.message,
    cfg.dmFlow?.followGate?.notFollowingMessage,
    cfg.dmFlow?.message,
    cfg.dmFlow?.existingFollowerMessage,
    cfg.abNode?.data?.variantBMessage
  ];
  for (const seq of [cfg.dmSequence, cfg.dmSequenceAlready, cfg.dmSequenceFollowed]) {
    for (const step of seq || []) {
      parts.push(step?.node?.data?.message, step?.node?.data?.existingFollowerMessage, step?.node?.data?.title, step?.node?.data?.subtitle);
    }
  }
  return parts.some(p => /\{username\}/i.test(String(p || '')));
}

async function loadState(env, origin, opts = {}) {
  const includeCollections = opts.includeCollections !== false;
  const budget = opts.budget || null;
  let db = null;
  let loadedMainSnap = null;
  let upgraded = false;

  if (env.DB) {
    await ensureRelationalSchema(env, budget);
    const [mainRow, migRow] = await env.DB.batch([
      env.DB.prepare("SELECT v FROM rf_store WHERE k = 'main'"),
      env.DB.prepare("SELECT v FROM rf_store WHERE k = 'schema_v2_migrated'")
    ]);
    if (budget) budget.useQuery(2, 0, 2);

    let mainRaw = mainRow?.results?.[0]?.v || null;
    const isMigrated = migRow?.results?.[0]?.v === '1';

    if (!mainRaw && env.STATE_KV) {
      const legacy = await env.STATE_KV.get('main');
      if (legacy) {
        mainRaw = legacy;
        upgraded = true;
      }
    }
    if (!mainRaw) {
      const fresh = defaultState(env, origin);
      await saveState(env, fresh, budget);
      await migrateLegacyToRelational(env, fresh, budget);
      return fresh;
    }

    db = JSON.parse(mainRaw);
    loadedMainSnap = mainRaw;

    // Transparent zero-loss one-time migration from legacy JSON shards -> relational D1 tables!
    if (!isMigrated) {
      const shardRes = await env.DB.prepare(
        "SELECT k, v FROM rf_store WHERE k IN ('inbox', 'contacts', 'logs')"
      ).all();
      const sMap = {};
      for (const r of shardRes?.results || []) sMap[r.k] = r.v;
      if (sMap.inbox) db.inbox = JSON.parse(sMap.inbox);
      if (sMap.contacts) db.contacts = JSON.parse(sMap.contacts);
      if (sMap.logs) db.logs = JSON.parse(sMap.logs);
      await migrateLegacyToRelational(env, db, budget);
      // Clear migrated heavy arrays from core main JSON (cold backups remain intact in rf_store 'inbox'/'contacts'/'logs')
      db.queue = [];
      upgraded = true;
    }

    if (includeCollections) {
      const rel = await loadRelationalCollections(env, {
        includeInbox: opts.forceCollections === true || isInboxEnabled(db),
        includeContacts: opts.forceCollections === true || isContactsEnabled(db)
      }, budget);
      db.inbox = rel.inbox;
      db.contacts = rel.contacts;
      db.logs = rel.logs;
      db.queue = rel.queue;
    } else {
      db.inbox = [];
      db.contacts = [];
      db.logs = [];
      db.queue = [];
    }
  } else {
    const raw = await kvGet(env, 'main');
    if (!raw) {
      const fresh = defaultState(env, origin);
      await saveState(env, fresh, budget);
      return fresh;
    }
    db = JSON.parse(raw);
  }

  if (origin && (!db.settings.publicBaseUrl || db.settings.publicBaseUrl.includes('127.0.0.1'))) {
    db.settings.publicBaseUrl = origin;
  }
  if (!Array.isArray(db.inbox)) db.inbox = [];
  if (!Array.isArray(db.contacts)) db.contacts = [];
  if (!Array.isArray(db.logs)) db.logs = [];
  if (!Array.isArray(db.queue)) db.queue = [];
  if (!Array.isArray(db.linkHubs)) db.linkHubs = defaultState(env, origin).linkHubs;
  if (!db.hourlyByAccount) db.hourlyByAccount = {};
  if (!db.dailyRequests) db.dailyRequests = { date: new Date().toISOString().slice(0, 10), count: 0 };
  const today = new Date().toISOString().slice(0, 10);
  if (db.dailyRequests.date !== today) db.dailyRequests = { date: today, count: 0 };

  if (Array.isArray(db.posts)) {
    const freshPosts = defaultState(env, origin).posts;
    db.posts.forEach(p => {
      if (p.coverUrl && p.coverUrl.startsWith('data:image/svg+xml') && !p.coverUrl.includes('data-v%3D%223%22')) {
        const match = freshPosts.find(fp => fp.id === p.id);
        if (match) { p.coverUrl = match.coverUrl; upgraded = true; }
      }
    });
    const beforeLen = db.posts.length;
    db.posts = db.posts.filter(p => p.id !== 'post_all');
    if (db.posts.length !== beforeLen) upgraded = true;
    if (!db.posts.some(p => p.id === 'post_next')) {
      const nextCard = freshPosts.find(fp => fp.id === 'post_next');
      if (nextCard) {
        db.posts.push(nextCard);
        upgraded = true;
      }
    }
  }
  if (Array.isArray(db.automations)) {
    db.automations.forEach(a => {
      const fn = a.flow?.nodes?.find(n => n.id === 'node_followup');
      if (fn && fn.x === -144 && fn.y >= 420) {
        fn.x = -464;
        fn.y = 336;
        upgraded = true;
      }
    });
  }
  if (loadedMainSnap) {
    Object.defineProperty(db, '_mainSnap', { value: loadedMainSnap, writable: true, enumerable: false, configurable: true });
  }
  if (upgraded) await saveState(env, db, budget);
  return db;
}

async function saveState(env, state, budget = null) {
  pruneCoreConfig(state);
  if (env.DB) {
    await ensureRelationalSchema(env, budget);
    // Keep core config JSON light & clean — inbox, contacts, logs, queue live in indexed relational D1 tables!
    const { inbox, contacts, logs, queue, ...mainCore } = state;
    const nextMain = JSON.stringify(mainCore);
    if (state._mainSnap !== nextMain) {
      await env.DB.prepare(
        'INSERT OR REPLACE INTO rf_store (k, v, updated_at) VALUES (?, ?, ?)'
      ).bind('main', nextMain, new Date().toISOString()).run();
      if (budget) budget.useQuery(0, 1, 1);
      Object.defineProperty(state, '_mainSnap', { value: nextMain, writable: true, enumerable: false, configurable: true });
    }
    return;
  }
  await kvPut(env, 'main', JSON.stringify(state));
}

function getEffectiveAdminPin(db, env) {
  return String(db?.settings?.adminPin || env?.ADMIN_PIN || '').trim();
}

function getOrInitSessionSecret(db, env) {
  if (env?.SESSION_SECRET) return String(env.SESSION_SECRET);
  if (env?.META_APP_SECRET) return String(env.META_APP_SECRET);
  if (db?.settings?.sessionSecret) return String(db.settings.sessionSecret);
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  const generated = Array.from(bytes).map(b => b.toString(16).padStart(2, '0')).join('');
  if (db?.settings) db.settings.sessionSecret = generated;
  return generated;
}

async function signPinToken(pin, env = null, sessionVersion = 1, expSec = 0, db = null) {
  const enc = new TextEncoder();
  const secret = getOrInitSessionSecret(db, env);
  const exp = expSec || Math.floor(Date.now() / 1000) + 30 * 24 * 3600;
  const payload = `v2:${sessionVersion}:${exp}`;
  const key = await crypto.subtle.importKey('raw', enc.encode(`${secret}::${pin}`), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sigBuf = await crypto.subtle.sign('HMAC', key, enc.encode(payload));
  const sigHex = Array.from(new Uint8Array(sigBuf)).map(b => b.toString(16).padStart(2, '0')).join('').slice(0, 32);
  return `${exp}.${sigHex}`;
}

async function isAuthorizedAdmin(request, db, env = null) {
  const pin = getEffectiveAdminPin(db, env);
  if (!pin) return true;
  const cookie = request.headers.get('cookie') || '';
  const match = cookie.match(/rf_auth=([0-9]+\.[a-f0-9]+)/);
  if (!match) return false;
  const [expStr, sigHex] = match[1].split('.');
  const exp = Number(expStr || 0);
  if (!Number.isFinite(exp) || exp < Math.floor(Date.now() / 1000)) return false;
  const ver = Number(db?.settings?.sessionVersion || 1);
  const expectedFull = await signPinToken(pin, env, ver, exp, db);
  const expectedSig = expectedFull.split('.')[1];
  return timingSafeEqualStr(sigHex, expectedSig);
}

async function verifyMetaSignature(rawBody, signatureHeader, appSecret, requireSignature = true) {
  if (!appSecret) {
    return !requireSignature;
  }
  if (!signatureHeader || !signatureHeader.startsWith('sha256=')) return false;
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(appSecret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sigBuf = await crypto.subtle.sign('HMAC', key, enc.encode(rawBody));
  const expected = 'sha256=' + Array.from(new Uint8Array(sigBuf)).map(b => b.toString(16).padStart(2, '0')).join('');
  return timingSafeEqualStr(expected, signatureHeader);
}

async function sendTelegramAlert(settings, text) {
  if (!settings?.telegramBotToken || !settings?.telegramChatId) return;
  try {
    await fetch(`https://api.telegram.org/bot${settings.telegramBotToken}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: settings.telegramChatId, text, parse_mode: 'HTML' })
    });
  } catch {}
}

function isTestBypassUser(db, usernameOrHandle) {
  const raw = String(db?.settings?.testBypassHandles || '').trim();
  if (!raw || !usernameOrHandle) return false;
  const target = String(usernameOrHandle).replace(/^@/, '').trim().toLowerCase();
  if (!target) return false;
  const list = raw.split(/[\s,،;\n]+/).map(x => x.replace(/^@/, '').trim().toLowerCase()).filter(Boolean);
  return list.includes(target);
}

async function handleTokenAuthFailure(env, db, acc, err, budget = null) {
  const code = Number(err?.code || 0);
  if (!acc?.id || (code !== 190 && code !== 102)) return false;
  const res = await recordTokenAlert(env, acc.id, {
    handle: acc.handle || acc.name || acc.id,
    code,
    message: String(err?.message || 'انتهت صلاحية ربط الحساب — يلزم إعادة الربط')
  }, budget);
  if (res.shouldNotify) {
    await sendTelegramAlert(
      db?.settings,
      `⚠️ <b>تنبيه عاجل — فصل ربط حساب!</b>\nالحساب: <b>${escHtml(acc.handle || acc.name || acc.id)}</b>\nالخطأ: <code>Meta #${code}</code>\nالتفاصيل: ${escHtml(String(err?.message || '').slice(0, 160))}\n\nافتح الإعدادات وأعد ربط الحساب فورًا.`
    );
  }
  return true;
}

function getReachableNodeIds(nodes, edges) {
  const reachable = new Set();
  const trig = (nodes || []).find(n => n.type === 'trigger');
  if (!trig) return reachable;
  const queue = [trig.id];
  reachable.add(trig.id);
  while (queue.length) {
    const cur = queue.shift();
    for (const e of edges || []) {
      if (e.from === cur && e.to && !reachable.has(e.to)) {
        reachable.add(e.to);
        queue.push(e.to);
      }
    }
  }
  return reachable;
}

function extractDmSequence(nodes, edges, reachable, followBranchPort = null) {
  const byId = new Map((nodes || []).map(n => [n.id, n]));
  const trig = (nodes || []).find(n => n.type === 'trigger');
  if (!trig) return [];
  const visited = new Set([trig.id]);
  const queue = [{ id: trig.id, pendingDelay: 0 }];
  const seq = [];
  while (queue.length) {
    const { id, pendingDelay } = queue.shift();
    const node = byId.get(id);
    if (!node || !reachable.has(id)) continue;
    let nextDelay = pendingDelay;
    if (node.type === 'delay') {
      nextDelay = Math.min(10, Math.max(1, Number(node.data?.seconds || 2)));
    } else if (
      node.type === 'dm_message' ||
      node.type === 'dm_card' ||
      (node.type === 'followup_dm' && node.data?.mode !== 'on_quick_reply')
    ) {
      seq.push({ node, delaySec: pendingDelay });
      nextDelay = 0;
    }
    for (const e of edges || []) {
      if (e.from !== id || !e.to || visited.has(e.to) || !reachable.has(e.to)) continue;
      // On follow_gate nodes, route cleanly to the requested branch ('already_followed' vs 'followed')!
      if (node.type === 'follow_gate' && followBranchPort) {
        const ep = e.fromPort || 'followed';
        if (ep !== followBranchPort) continue;
      }
      visited.add(e.to);
      queue.push({ id: e.to, pendingDelay: nextDelay });
    }
  }
  return seq;
}

function resolveCfg(auto) {
  if (auto.flow?.nodes?.length) {
    const nodes = auto.flow.nodes;
    const edges = auto.flow.edges || [];
    const reachable = getReachableNodeIds(nodes, edges);
    const conn = (id) => reachable.has(id);
    const trig = nodes.find(n => n.type === 'trigger');
    const rep = nodes.find(n => n.type === 'public_reply' && conn(n.id));
    const op = nodes.find(n => n.type === 'opening_dm' && conn(n.id));
    const fg = nodes.find(n => n.type === 'follow_gate' && conn(n.id));
    const lead = nodes.find(n => n.type === 'lead_capture' && conn(n.id));
    const coupon = nodes.find(n => n.type === 'coupon' && conn(n.id));
    const spot = nodes.find(n => n.type === 'spot_limit' && conn(n.id));
    const ab = nodes.find(n => n.type === 'ab_split' && conn(n.id));
    const wh = nodes.find(n => n.type === 'webhook_http' && conn(n.id));
    const dmSequenceAll = extractDmSequence(nodes, edges, reachable, null);
    const dmSeqFollowedRaw = fg ? extractDmSequence(nodes, edges, reachable, 'followed') : dmSequenceAll;
    const dmSeqAlreadyRaw = fg ? extractDmSequence(nodes, edges, reachable, 'already_followed') : dmSequenceAll;
    const dmSequenceFollowed = dmSeqFollowedRaw.length ? dmSeqFollowedRaw : (dmSeqAlreadyRaw.length ? dmSeqAlreadyRaw : dmSequenceAll);
    const dmSequenceAlready = dmSeqAlreadyRaw.length ? dmSeqAlreadyRaw : (dmSeqFollowedRaw.length ? dmSeqFollowedRaw : dmSequenceAll);
    const dmSequence = dmSequenceFollowed;
    const dm = dmSequence.find(s => s.node.type === 'dm_message')?.node || nodes.find(n => n.type === 'dm_message' && conn(n.id));
    const dmCard = dmSequence.find(s => s.node.type === 'dm_card')?.node || nodes.find(n => n.type === 'dm_card' && conn(n.id));
    const fuQr = nodes.find(n => n.type === 'followup_dm' && conn(n.id) && n.data?.mode === 'on_quick_reply');
    const buttons = (dm?.data?.buttons || []).map(b => ({ ...b }));
    if (fuQr) {
      const qb = buttons.find(b => b.type === 'quick_reply');
      if (qb && fuQr.data?.message) qb.followUpMessage = fuQr.data.message;
    }
    const postIds = Array.isArray(trig?.data?.postIds) && trig.data.postIds.length
      ? trig.data.postIds
      : [trig?.data?.postId || auto.postId || 'post_all'];
    const channel = trig?.data?.channel || auto.channel || 'comment';
    const storyId = trig?.data?.storyId || auto.storyId || 'story_all';
    const storyThumb = trig?.data?.storyThumb || auto.storyThumb || '';
    const storyLabel = trig?.data?.storyLabel || auto.storyLabel || '';
    return {
      channel,
      storyId,
      storyThumb,
      storyLabel,
      accountId: trig?.data?.accountId || auto.accountId,
      postId: postIds[0] || 'post_all',
      postIds,
      triggerType: trig?.data?.triggerType || auto.triggerType || 'any',
      matchMode: trig?.data?.matchMode || auto.matchMode || 'contains',
      keywords: trig?.data?.keywords || auto.keywords || [],
      excludeKeywords: trig?.data?.excludeKeywords || auto.excludeKeywords || [],
      startsAt: trig?.data?.startsAt || auto.startsAt || '',
      expiresAt: trig?.data?.expiresAt || auto.expiresAt || '',
      autoLike: !!(trig?.data?.autoLike),
      tagToAdd: trig?.data?.tagToAdd || auto.tagToAdd || '',
      delaySec: Number(rep?.data?.delaySec ?? 1),
      publicReply: { enabled: !!rep, variations: rep?.data?.variations || [] },
      leadCapture: {
        enabled: !!lead,
        field: lead?.data?.field || 'whatsapp',
        promptMessage: lead?.data?.promptMessage || 'ابعتلي رقم الواتساب بتاعك هنا 📱',
        thankYouPrefix: lead?.data?.thankYouPrefix || 'تم تسجيل بياناتك ✅'
      },
      couponNode: coupon || null,
      spotNode: spot || null,
      abNode: ab || null,
      webhookNode: wh || null,
      dmCardNode: dmCard || null,
      dmSequence,
      dmSequenceAlready,
      dmSequenceFollowed,
      dmFlow: {
        enabled: dmSequenceAll.length > 0,
        opening: {
          enabled: !!op,
          message: op?.data?.message || 'أهلاً دوس START 👇',
          subtitle: op?.data?.subtitle || '',
          buttonText: op?.data?.buttonText || 'START'
        },
        followGate: {
          enabled: !!fg,
          message: fg?.data?.requestMessage || 'ممكن تعمل فولو وترجع تاني؟ 🫡',
          subtitle: fg?.data?.requestSubtitle || '',
          notFollowingMessage: fg?.data?.notFollowingMessage || 'لسه مش عامل فولو، اعمل فولو وارجع تاني 🫡',
          notFollowingSubtitle: fg?.data?.notFollowingSubtitle || '',
          buttonText: fg?.data?.confirmButtonText || 'عملت فولو',
          showProfileButton: fg?.data?.showProfileButton !== false,
          profileButtonText: fg?.data?.profileButtonText || 'البروفايل'
        },
        message: dm?.data?.message || dmCard?.data?.title || '',
        subtitle: dm?.data?.subtitle || dmCard?.data?.subtitle || '',
        existingFollowerMessage: dm?.data?.existingFollowerMessage || '',
        existingFollowerSubtitle: dm?.data?.existingFollowerSubtitle || '',
        buttons
      }
    };
  }
  return {
    channel: auto.channel || 'comment',
    storyId: auto.storyId || 'story_all',
    ...auto
  };
}

function ensureTrackedUrlWorker(db, autoId, btn, origin) {
  if (!btn || btn.type !== 'url' || !btn.value || btn.trackClicks === false) return btn?.value || '';
  let targetUrl = btn.value;
  if (db.settings?.autoUtm && !targetUrl.includes('utm_source=')) {
    targetUrl += (targetUrl.includes('?') ? '&' : '?') + `utm_source=replyflow_dm&utm_campaign=${encodeURIComponent(autoId)}`;
  }
  db.shortLinks = db.shortLinks || {};
  const existing = Object.entries(db.shortLinks).find(([, v]) => v.automationId === autoId && v.url === targetUrl);
  let code;
  if (existing) {
    code = existing[0];
  } else {
    code = genId('l').replace('l_', '');
    db.shortLinks[code] = { url: targetUrl, automationId: autoId, label: btn.label || '', clicks: 0, createdAt: new Date().toISOString() };
  }
  const base = (db.settings?.publicBaseUrl || origin || '').replace(/\/$/, '');
  return base ? `${base}/r/${code}` : targetUrl;
}

function buildFollowGateButtons(auto, cfg, acc, payloadType = 'CHECK_FOLLOW') {
  const fg = cfg.dmFlow?.followGate || {};
  const btns = [];
  if (fg.showProfileButton !== false && acc) {
    const cleanHandle = String(acc.handle || '').replace(/^@/, '').trim();
    const profileUrl = acc.platform === 'facebook'
      ? (acc.externalId ? `https://www.facebook.com/${acc.externalId}` : '')
      : (cleanHandle ? `https://www.instagram.com/${cleanHandle}/` : '');
    if (profileUrl) {
      btns.push({
        id: `fg_prof_${auto.id}`,
        type: 'url',
        label: fg.profileButtonText || 'البروفايل',
        value: profileUrl
      });
    }
  }
  btns.push({
    id: `fg_${auto.id}`,
    type: 'quick_reply',
    label: fg.buttonText || 'عملت فولو',
    payload: `${payloadType}::${auto.id}`
  });
  return btns;
}

function buildMainDm(auto, cfg, vars, db = null, origin = '', followBranch = 'followed') {
  // Unique Coupon support (#32)
  if (cfg.couponNode?.data?.codes) {
    const list = Array.isArray(cfg.couponNode.data.codes) ? cfg.couponNode.data.codes : String(cfg.couponNode.data.codes).split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    if (list.length) {
      vars.coupon = list.shift();
      cfg.couponNode.data.codes = list;
    }
  }
  // Spot Limit Counter (#33)
  if (cfg.spotNode?.data) {
    const maxSpots = Number(cfg.spotNode.data.maxSpots || 100);
    const used = Number(cfg.spotNode.data.usedSpots || 0);
    if (used >= maxSpots) {
      return {
        stage: 'sold_out',
        text: renderTemplate(cfg.spotNode.data.soldOutMessage || 'للأسف العدد اكتمل! سجلناك في قائمة الانتظار للعرض الجاي 🙏', vars),
        buttons: []
      };
    }
    cfg.spotNode.data.usedSpots = used + 1;
  }

  const mapButtons = (rawBtns) => (rawBtns || []).map(b => ({
    ...b,
    value: (b.type === 'url' && db && b.trackClicks === true) ? ensureTrackedUrlWorker(db, auto.id, b, origin) : b.value,
    payload: b.type === 'quick_reply' ? `QUICK_REPLY::${auto.id}::${b.id}` : undefined
  }));

  // Pick branch-specific DM chain: already_followed (existing follower) vs followed (newly followed for link)!
  const pickedSeq = followBranch === 'already_followed'
    ? (cfg.dmSequenceAlready?.length ? cfg.dmSequenceAlready : cfg.dmSequence)
    : (cfg.dmSequenceFollowed?.length ? cfg.dmSequenceFollowed : cfg.dmSequence);
  const seq = Array.isArray(pickedSeq) && pickedSeq.length ? pickedSeq : null;
  if (seq) {
    const built = seq.map((step, idx) => {
      const n = step.node;
      let rawText = '';
      let rawSubtitle = '';
      if (n.type === 'dm_card') {
        rawText = n.data?.title || n.data?.subtitle || '';
        rawSubtitle = n.data?.title ? (n.data?.subtitle || '') : '';
      } else if (cfg.dmFlow?.followGate?.enabled && followBranch === 'already_followed' && String(n.data?.existingFollowerMessage || '').trim()) {
        rawText = n.data.existingFollowerMessage;
        rawSubtitle = n.data?.existingFollowerSubtitle || '';
      } else {
        rawText = n.data?.message || n.data?.existingFollowerMessage || '';
        rawSubtitle = n.data?.subtitle || '';
      }
      if (idx === 0) {
        if (cfg.abNode?.data?.variantBMessage && Math.random() < 0.5) {
          rawText = cfg.abNode.data.variantBMessage;
          cfg.abNode.data.bCount = (cfg.abNode.data.bCount || 0) + 1;
        } else if (cfg.abNode?.data) {
          cfg.abNode.data.aCount = (cfg.abNode.data.aCount || 0) + 1;
        }
        if (vars.coupon && !rawText.includes('{coupon}')) {
          rawText += `\n🎟️ كود الخصم الخاص بك: ${vars.coupon}`;
        }
      }
      return {
        stage: idx === 0 ? 'main_dm' : 'chained_dm',
        delaySec: step.delaySec || 0,
        text: renderTemplate(rawText, vars),
        subtitle: rawSubtitle ? renderTemplate(rawSubtitle, vars) : '',
        cardImage: n.type === 'dm_card' ? (n.data?.imageUrl || '') : '',
        cardTitle: n.type === 'dm_card' ? (n.data?.title || '') : '',
        buttons: mapButtons(n.data?.buttons || [])
      };
    }).filter(m => m.text || m.subtitle || (m.buttons && m.buttons.length));

    if (built.length) {
      const first = built[0];
      first.extraMessages = built.slice(1);
      return first;
    }
  }

  const useExistingFallback = !!(cfg.dmFlow?.followGate?.enabled && followBranch === 'already_followed' && cfg.dmFlow?.existingFollowerMessage);
  let msgText = useExistingFallback
    ? cfg.dmFlow.existingFollowerMessage
    : (cfg.dmFlow?.message || cfg.dmFlow?.existingFollowerMessage || '');
  const msgSubtitle = useExistingFallback
    ? (cfg.dmFlow?.existingFollowerSubtitle || '')
    : (cfg.dmFlow?.subtitle || '');
  // A/B Split Test (#21)
  if (cfg.abNode?.data?.variantBMessage && Math.random() < 0.5) {
    msgText = cfg.abNode.data.variantBMessage;
    cfg.abNode.data.bCount = (cfg.abNode.data.bCount || 0) + 1;
  } else if (cfg.abNode?.data) {
    cfg.abNode.data.aCount = (cfg.abNode.data.aCount || 0) + 1;
  }

  if (vars.coupon && !msgText.includes('{coupon}')) {
    msgText += `\n🎟️ كود الخصم الخاص بك: ${vars.coupon}`;
  }

  return {
    stage: 'main_dm',
    text: renderTemplate(msgText, vars),
    subtitle: msgSubtitle ? renderTemplate(msgSubtitle, vars) : '',
    cardImage: cfg.dmCardNode?.data?.imageUrl || '',
    cardTitle: cfg.dmCardNode?.data?.title || '',
    buttons: mapButtons(cfg.dmFlow.buttons || []),
    extraMessages: []
  };
}

function recordInboxMessage(db, { username, accountId, platform = 'instagram', senderId = '', isFollower = null, from, text }) {
  db.inbox = db.inbox || [];
  const cleanUser = String(username || 'متابع').replace(/^@/, '').trim() || 'متابع';
  let thread = null;
  if (senderId) {
    thread = db.inbox.find(t => t.senderId && String(t.senderId) === String(senderId) && (!accountId || t.accountId === accountId));
  }
  if (!thread) {
    thread = db.inbox.find(t => t.username.toLowerCase() === cleanUser.toLowerCase() && (!accountId || !t.accountId || t.accountId === accountId));
  }
  if (!thread) {
    thread = db.inbox.find(t => t.username.toLowerCase() === cleanUser.toLowerCase());
  }
  const now = new Date().toISOString();
  if (!thread) {
    thread = {
      id: genId('thr'),
      username: cleanUser,
      platform,
      accountId: accountId || 'acc_ig_demo',
      senderId: senderId || '',
      isFollower: typeof isFollower === 'boolean' ? isFollower : null,
      pausedBot: false,
      pinned: false,
      unread: from === 'user',
      updatedAt: now,
      messages: []
    };
    db.inbox.unshift(thread);
  } else {
    if (senderId && !thread.senderId) thread.senderId = String(senderId);
    if (typeof isFollower === 'boolean') thread.isFollower = isFollower;
    if (cleanUser && cleanUser !== 'متابع' && thread.username === 'متابع') thread.username = cleanUser;
  }
  thread.messages.push({ from, text: String(text || ''), at: now });
  thread.messages = thread.messages.slice(-60);
  thread.updatedAt = now;
  if (from === 'user') thread.unread = true;
  else if (from === 'agent') thread.unread = false;
  return thread;
}

function renderLinkHubHtml(hub) {
  const safeLinks = (hub.links || []).filter(l => validateHttpUrl(l?.url));
  const linksHtml = safeLinks.map(l => `
    <a class="hub-btn" href="${escHtml(validateHttpUrl(l.url))}" target="_blank" rel="noopener noreferrer">${escHtml(l.label)}</a>
  `).join('');
  return `<!DOCTYPE html><html lang="ar" dir="rtl"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
  <title>${escHtml(hub.title)}</title>
  <style>
    body{margin:0;min-height:100vh;display:grid;place-items:center;background:#09090b;color:#fafafa;font-family:'Segoe UI',Tahoma,sans-serif;padding:24px;}
    .wrap{width:100%;max-width:420px;text-align:center;}
    .avatar{width:76px;height:76px;border-radius:50%;margin:0 auto 14px;background:linear-gradient(135deg,#f58529,#dd2a7b,#7c3aed);display:grid;place-items:center;font-size:28px;font-weight:800;}
    h1{margin:0 0 6px;font-size:22px;} p{margin:0 0 22px;color:#a1a1aa;font-size:14px;}
    .hub-btn{display:block;background:#18181c;border:1px solid rgba(255,255,255,0.12);color:#fff;text-decoration:none;padding:14px 18px;border-radius:12px;margin-bottom:10px;font-weight:600;transition:.15s;}
    .hub-btn:hover{border-color:#7c3aed;transform:translateY(-2px);background:#222228;}
    footer{margin-top:26px;font-size:11px;color:#71717a;}
  </style></head><body><div class="wrap"><div class="avatar">⚡</div><h1>${escHtml(hub.title)}</h1><p>${escHtml(hub.bio || '')}</p>${linksHtml}<footer>Powered by ReplyFlow</footer></div></body></html>`;
}

function fixArabicBidi(str) {
  // Forces clean RTL order on Instagram iOS/Android when Arabic mixes with English words (like START / DM) & emojis!
  return String(str || '').split('\n').map(line => {
    if (!/[\u0600-\u06FF]/.test(line)) return line;
    const clean = line.replace(/[\u200E\u200F\u2066\u2067\u2068\u2069]/g, '');
    const wrapped = clean.replace(/([A-Za-z0-9][A-Za-z0-9._-]*)/g, '\u2066$1\u2069\u200F');
    return `\u200F${wrapped}`;
  }).join('\n');
}

function getMetaAppByKey(db, appKey = 'primary', env = null) {
  const k = String(appKey || 'primary').trim().toLowerCase() || 'primary';
  if (k === 'primary') {
    return {
      key: 'primary',
      label: 'تطبيق ميتا الرئيسي',
      appId: db.settings?.metaAppId || env?.META_APP_ID || '',
      appSecret: db.settings?.appSecret || env?.META_APP_SECRET || '',
      verifyToken: db.settings?.verifyToken || env?.WEBHOOK_VERIFY_TOKEN || 'replyflow_verify_2026'
    };
  }
  const found = (db.settings?.metaApps || []).find(a => String(a.key || '').toLowerCase() === k);
  if (found) {
    return {
      key: k,
      label: found.label || k,
      appId: found.appId || '',
      appSecret: found.appSecret || '',
      verifyToken: found.verifyToken || db.settings?.verifyToken || env?.WEBHOOK_VERIFY_TOKEN || 'replyflow_verify_2026'
    };
  }
  return getMetaAppByKey(db, 'primary', env);
}

function getMetaAppForAccount(db, acc) {
  return getMetaAppByKey(db, acc?.metaAppKey || 'primary');
}

async function sendMetaCommentReply(env, { graphVersion, platform, accessToken, commentId, message, accountId = '', metaAppKey = 'primary', accountMaxPerHour = 700, tokenType = 'page', bypassGate = false, forcePersistApp = false, budget = null }) {
  const ep = platform === 'facebook' ? `${commentId}/comments` : `${commentId}/replies`;
  return metaApiFetch(env, {
    url: `https://graph.facebook.com/${graphVersion || 'v21.0'}/${ep}`,
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: fixArabicBidi(message), access_token: accessToken }),
    accountId,
    metaAppKey,
    endpoint: platform === 'facebook' ? 'Comment/comments' : 'IGComment/replies',
    kind: 'comment_reply',
    accountMaxPerHour,
    tokenType,
    bypassGate,
    forcePersistApp,
    budget
  });
}

/**
 * Fetch IG/FB User Profile with Unlimited D1 Cache (evicted oldest-first ONLY if D1 approaches capacity!).
 * - For normal DMs & Quick Replies (requireLiveFollow = false): returns cached username/name (0 Meta API calls!).
 * - For Follow Gate checks (requireLiveFollow = true): ALWAYS queries Meta LIVE for is_user_follow_business!
 */
async function fetchIgUserProfile(env, { graphVersion, account, senderId, requireLiveFollow = false, budget = null, accountMaxPerHour = 700 }) {
  const accId = account?.id || '';
  const accessToken = account?.accessToken || '';
  const cached = env?.DB ? await getCachedMetaUser(env, accId, senderId, budget) : null;

  if (!requireLiveFollow && cached && (cached.username || cached.name)) {
    const ttl = RETENTION_POLICY.profileCacheTtlMs;
    const ageMs = Date.now() - Number(cached.updatedAt || 0);
    if (!ttl || ageMs < ttl) {
      return {
        username: cached.username,
        name: cached.name,
        isFollower: cached.isFollower,
        lastUserInteractionAt: cached.lastUserInteractionAt,
        fromCache: true
      };
    }
  }

  if (!accessToken || !senderId) {
    return { username: cached?.username || '', name: cached?.name || '', isFollower: null, fromCache: true };
  }

  try {
    const ver = graphVersion || 'v21.0';
    const fields = requireLiveFollow ? 'name,username,is_user_follow_business' : 'name,username';
    const { data } = await metaApiFetch(env, {
      url: `https://graph.facebook.com/${ver}/${senderId}?fields=${fields}&access_token=${encodeURIComponent(accessToken)}`,
      method: 'GET',
      accountId: accId,
      metaAppKey: account?.metaAppKey || 'primary',
      endpoint: 'IGBusinessScopedID',
      kind: 'profile',
      accountMaxPerHour,
      tokenType: account?.tokenType || 'page',
      budget
    });
    const profile = {
      username: data?.username || cached?.username || '',
      name: data?.name || cached?.name || '',
      isFollower: typeof data?.is_user_follow_business === 'boolean' ? data.is_user_follow_business : null,
      fromCache: false
    };
    if (env?.DB) {
      await upsertCachedMetaUser(env, accId, senderId, profile, budget);
    }
    return profile;
  } catch (err) {
    // Graceful fallback: keep cached username/name, NEVER fake isFollower=true when live follow check failed!
    return {
      username: cached?.username || '',
      name: cached?.name || '',
      isFollower: requireLiveFollow ? null : (cached?.isFollower ?? null),
      rateLimited: !!err.isRateLimit,
      authError: Number(err?.code || 0) === 190 || Number(err?.code || 0) === 102 ? err : null,
      fromCache: true
    };
  }
}

function clampBtnTitle(str, max = 20) {
  const chars = Array.from(String(str || '').trim());
  if (chars.length <= max) return chars.join('') || 'اضغط هنا';
  const cut = chars.slice(0, max).join('');
  const lastSpace = cut.lastIndexOf(' ');
  const clean = lastSpace >= 6 ? cut.slice(0, lastSpace).trim() : cut.trim();
  return clean || 'اضغط هنا';
}

function clampTextByWord(str, max = 80) {
  const chars = Array.from(String(str || '').trim());
  if (chars.length <= max) return chars.join('');
  const cut = chars.slice(0, max).join('');
  const lastSpace = Math.max(cut.lastIndexOf(' '), cut.lastIndexOf('\n'));
  const clean = lastSpace >= Math.min(12, Math.floor(max / 3)) ? cut.slice(0, lastSpace).trim() : cut.trim();
  return clean || chars.slice(0, max).join('').trim();
}

function splitGenericCardText(text, explicitSubtitle = '') {
  const cleanText = fixArabicBidi(String(text || '').trim());
  const cleanSub = fixArabicBidi(String(explicitSubtitle || '').trim());
  if (cleanSub) {
    return {
      title: clampTextByWord(cleanText, 80) || 'اضغط هنا',
      subtitle: clampTextByWord(cleanSub, 80)
    };
  }
  const chars = Array.from(cleanText);
  if (chars.length <= 80) {
    return { title: cleanText || 'اضغط هنا', subtitle: '' };
  }
  // Prefer splitting on the first newline when line 1 fits inside Meta's 80-char title limit
  const nlIdx = cleanText.indexOf('\n');
  if (nlIdx > 0) {
    const firstLine = cleanText.slice(0, nlIdx).trim();
    const restLines = cleanText.slice(nlIdx + 1).replace(/\s*\n+\s*/g, ' ').trim();
    if (firstLine && Array.from(firstLine).length <= 80) {
      return {
        title: firstLine,
        subtitle: clampTextByWord(restLines, 80)
      };
    }
  }
  // Word-boundary split so NO word is ever chopped in half across title & subtitle!
  const head = chars.slice(0, 80).join('');
  const lastBreak = Math.max(head.lastIndexOf(' '), head.lastIndexOf('\n'));
  if (lastBreak >= 12) {
    const title = head.slice(0, lastBreak).trim();
    const remainder = cleanText.slice(lastBreak).trim();
    return {
      title: title || 'اضغط هنا',
      subtitle: clampTextByWord(remainder, 80)
    };
  }
  return {
    title: head.trim() || 'اضغط هنا',
    subtitle: clampTextByWord(chars.slice(80).join('').trim(), 80)
  };
}

function normalizeWebUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (/^https?:\/\//i.test(s)) return s;
  return `https://${s}`;
}

/**
 * Send Private Reply or DM via Meta Graph API with Adaptive Rate Limiter & Learned Template Preference.
 * Eliminates ~50% redundant calls by preferring Generic Template first on Instagram (which universally supports
 * web_url + postback buttons in IG Private Replies without failing on Button Template first).
 * NEVER falls back to raw plain-text URLs (anti-ban safety).
 */
async function sendMetaPrivateReply(env, {
  graphVersion,
  platform,
  externalId,
  accessToken,
  commentId,
  recipientId,
  text,
  subtitle = '',
  buttons,
  account = null,
  accountId = '',
  accountMaxPerHour = 700,
  kind = null,
  bypassGate = false,
  forcePersistApp = false,
  budget = null
}) {
  const ver = graphVersion || 'v21.0';
  const resolvedAccId = accountId || account?.id || '';
  const metaAppKey = account?.metaAppKey || 'primary';
  const tokenType = account?.tokenType || 'page';
  const targetId = (platform === 'instagram' && externalId) ? externalId : 'me';
  const endpointUrl = `https://graph.facebook.com/${ver}/${targetId}/messages`;
  const endpointName = platform === 'instagram' ? 'ShadowIGUser/messages' : 'Page/messages';
  const resolvedKind = kind || (commentId ? 'private_reply' : 'dm_message');
  const recipient = commentId ? { comment_id: commentId } : { id: recipientId };

  const templateButtons = [];
  const urlBtns = [];
  const qrBtns = [];
  for (const b of buttons || []) {
    if (b.type === 'url' && b.label && b.value) {
      const cleanUrl = normalizeWebUrl(b.value);
      if (!cleanUrl) continue;
      urlBtns.push({ ...b, value: cleanUrl });
      templateButtons.push({ type: 'web_url', url: cleanUrl, title: clampBtnTitle(b.label, 20) });
    } else if (b.label) {
      qrBtns.push(b);
      templateButtons.push({ type: 'postback', payload: b.payload || b.id || 'TAP', title: clampBtnTitle(b.label, 20) });
    }
  }

  const cleanText = fixArabicBidi(String(text || '').trim());
  const cleanSub = fixArabicBidi(String(subtitle || '').trim());
  const fullCombinedText = cleanSub ? `${cleanText}\n${cleanSub}` : cleanText;

  const buttonTemplatePayload = templateButtons.length
    ? {
        attachment: {
          type: 'template',
          payload: {
            template_type: 'button',
            text: fullCombinedText.slice(0, 640),
            buttons: templateButtons.slice(0, 3)
          }
        }
      }
    : { text: fullCombinedText.slice(0, 1000) };

  const cardParts = splitGenericCardText(cleanText, cleanSub);
  const genericEl = {
    title: cardParts.title,
    buttons: templateButtons.slice(0, 3)
  };
  if (cardParts.subtitle) {
    genericEl.subtitle = cardParts.subtitle;
  }
  const genericTemplatePayload = templateButtons.length
    ? {
        attachment: {
          type: 'template',
          payload: {
            template_type: 'generic',
            elements: [genericEl]
          }
        }
      }
    : null;

  const sendPayload = (msgObj) =>
    metaApiFetch(env, {
      url: endpointUrl,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${accessToken}`
      },
      body: JSON.stringify({ recipient, message: msgObj }),
      accountId: resolvedAccId,
      metaAppKey,
      endpoint: endpointName,
      kind: resolvedKind,
      accountMaxPerHour,
      tokenType,
      bypassGate,
      forcePersistApp,
      budget
    });

  // Plain message without buttons — single direct call (up to 1000 chars)!
  if (!templateButtons.length) {
    return await sendPayload({ text: fullCombinedText.slice(0, 1000) });
  }

  // Smart Template Selection (Best of Both Worlds):
  // 1) Explicit Title + Subtitle -> ALWAYS Generic Card (crisp bold white title + smaller gray subtitle, works on mobile + web!).
  // 2) Long single-body text (>80 chars) without subtitle -> Try Button Template FIRST (up to 640 chars in ONE continuous bubble, like AutoPublic!),
  //    falling back seamlessly to word-safe Generic Card if Meta rejects Button Template on this account/endpoint.
  // 3) Short text (<=80 chars) without subtitle on Instagram -> Generic Card (single crisp call, renders on both mobile & desktop).
  const isLongSingleText = !cleanSub && Array.from(cleanText).length > 80;
  const preferGeneric = cleanSub
    ? true
    : (platform === 'instagram'
        ? (isLongSingleText && !account?.igButtonUnsupported ? false : true)
        : (account?.preferredDmTemplate === 'generic'));

  const primaryType = preferGeneric ? 'generic' : 'button';
  const primaryPayload = preferGeneric ? genericTemplatePayload : buttonTemplatePayload;
  const fallbackType = preferGeneric ? 'button' : 'generic';
  const fallbackPayload = preferGeneric ? buttonTemplatePayload : genericTemplatePayload;

  try {
    const res = await sendPayload(primaryPayload);
    if (account && !cleanSub && !isLongSingleText) account.preferredDmTemplate = primaryType;
    return res;
  } catch (err) {
    // NEVER retry on rate limit, budget exhaustion, transient network failure, or Meta policy/window errors!
    if (err.isRateLimit || err.isBudgetExhausted || err.transient || err.policyError) throw err;
    if (/already has a reply/i.test(String(err.message || ''))) throw err;

    // Single smart template fallback (only for template-format rejection, max 1 extra call)
    if (fallbackPayload) {
      try {
        const res2 = await sendPayload(fallbackPayload);
        if (account) {
          if (platform === 'instagram' && primaryType === 'button') account.igButtonUnsupported = true;
          else if (!cleanSub && !isLongSingleText) account.preferredDmTemplate = fallbackType;
        }
        return res2;
      } catch (err2) {
        if (err2.isRateLimit || err2.isBudgetExhausted || err2.transient || err2.policyError) throw err2;
        if (qrBtns.length && urlBtns.length) {
          const postbackOnly = qrBtns.slice(0, 3).map(b => ({
            type: 'postback',
            payload: b.payload || b.id || 'TAP',
            title: clampBtnTitle(b.label, 20)
          }));
          try {
            const fbEl = { title: cardParts.title, buttons: postbackOnly };
            if (cardParts.subtitle) fbEl.subtitle = cardParts.subtitle;
            return await sendPayload({
              attachment: {
                type: 'template',
                payload: { template_type: 'generic', elements: [fbEl] }
              }
            });
          } catch (err3) {
            if (err3.isRateLimit || err3.isBudgetExhausted) throw err3;
          }
        }
        if (urlBtns.length && !qrBtns.length) {
          throw new Error(`تعذّر إرسال زر الرابط (تم إيقاف الإرسال النصي لحماية الحساب): ${err2.message}`);
        }
      }
    }

    if (qrBtns.length && !urlBtns.length) {
      try {
        return await sendPayload({
          text: fullCombinedText.slice(0, 1000),
          quick_replies: qrBtns.slice(0, 13).map(b => ({ content_type: 'text', title: clampBtnTitle(b.label, 20), payload: b.payload || b.id }))
        });
      } catch (errQr) {
        if (errQr.isRateLimit || errQr.isBudgetExhausted) throw errQr;
      }
    }

    if (!urlBtns.length) {
      return await sendPayload({ text: fullCombinedText.slice(0, 1000) });
    }
    throw err;
  }
}

function isInQuietHours(settings) {
  if (!settings?.quietHoursEnabled) return false;
  try {
    const parseMin = (hhmm, fallback) => {
      const m = String(hhmm || '').match(/^(\d{1,2}):(\d{2})$/);
      return m ? (Number(m[1]) * 60 + Number(m[2])) : fallback;
    };
    const startMin = parseMin(settings.quietStart, 120);
    const endMin = parseMin(settings.quietEnd, 480);
    if (startMin === endMin) return false;
    const tz = String(settings?.timezone || 'Africa/Cairo').trim() || 'Africa/Cairo';
    let parts;
    try {
      parts = new Intl.DateTimeFormat('en-GB', {
        timeZone: tz,
        hour: '2-digit',
        minute: '2-digit',
        hour12: false
      }).formatToParts(new Date());
    } catch {
      parts = new Intl.DateTimeFormat('en-GB', {
        timeZone: 'UTC',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false
      }).formatToParts(new Date());
    }
    const h = Number(parts.find(p => p.type === 'hour')?.value || 0);
    const mi = Number(parts.find(p => p.type === 'minute')?.value || 0);
    const nowMin = h * 60 + mi;
    return startMin < endMin ? (nowMin >= startMin && nowMin < endMin) : (nowMin >= startMin || nowMin < endMin);
  } catch {
    return false;
  }
}

/**
 * Crash-Safe, Step-Checkpointed, Meta-Policy-Compliant Comment Delivery
 * - Checkpoints publicReplyDone & dmDone immediately after each Meta success (never duplicates on restart!).
 * - Enforces 7-day Meta Private Reply window & 1-Private-Reply-per-comment policy.
 * - Saves chained extraMessages in pending_followups until the user actually replies/taps inside the 24h window.
 */
async function deliverCommentItem(env, db, item, opts = {}) {
  const budget = opts.budget || null;
  const acc = db.accounts.find(a => a.id === item.accountId);
  const autoObj = db.automations.find(a => a.id === item.automationId);
  const maxHr = Math.min(META_POLICY.privateReplyHourlyCeiling, Math.max(50, Number(db.settings?.maxDmsPerHour || 700)));

  let hitBackoff = false;
  let rateLimited = false;
  let budgetExhausted = false;
  let retryAfterMs = 0;
  let publicReplyDone = !!item.publicReplyDone || !item.publicReplyText;
  let dmDone = !!item.dmDone || !item.dmPayload;
  let replySentNow = false;
  let dmSentNow = false;
  const errors = [];
  let lastMetaCode = '';

  if (!acc?.accessToken || db.settings.mode !== 'live') {
    await completeDeliveryJob(env, item.id, { status: 'failed', publicReplyDone, dmDone, lastError: 'الحساب غير مربوط أو الوضع غير مباشر' }, budget);
    return { hitBackoff: false, rateLimited: false, done: false };
  }

  // Single preflight Rate Gate check per job (distinguishes Comment Private Replies vs Open-Window Story/Postback DMs!)
  const isDirectDmJob = !!(item.dmPayload && item.dmPayload.recipientId);
  const gateKind = (!dmDone && item.dmPayload)
    ? (isDirectDmJob ? (item.dmPayload.dmKind || 'dm_story_reply') : 'private_reply')
    : 'comment_reply';
  const gate = opts.preflightGate || await checkRateGate(env, {
    accountId: acc.id,
    metaAppKey: acc.metaAppKey || 'primary',
    kind: gateKind,
    accountMaxPerHour: maxHr,
    tokenType: acc.tokenType || 'page'
  }, budget);

  if (!gate.allowed) {
    await rescheduleDeliveryJob(env, item.id, {
      nextRunAt: Date.now() + Math.max(45000, gate.retryAfterMs || 60000),
      retries: item.retries,
      lastError: gate.reason || 'تأجيل مؤقت لحماية الحصة',
      publicReplyDone,
      dmDone
    }, budget);
    return { hitBackoff: true, rateLimited: true, done: false };
  }

  // 4-LANE SMART PRIORITY SYSTEM:
  // - Priority 1: Direct DM / Story Reply / START & Follow Button Taps waiting for a DM reply (HIGHEST PRIORITY!)
  // - Priority 2: First-time New Commenters (full comment + DM)
  // - Priority 3: Deferred Public Comment Replies (DM already delivered at >=80%; backfilled once <65%!)
  // - Priority 4: Repeat Commenters on same post (LAST priority — served ONLY once Priorities 1-3 are empty & usage <50%!)
  const worstPct = Number(gate.worstPct || 0);
  const jobPriority = Number(item.priority || 2);
  if (jobPriority >= 4) {
    const hasHigher = await hasHigherPriorityPendingJobs(env, acc.id, budget);
    if (hasHigher || worstPct >= 50) {
      await rescheduleDeliveryJob(env, item.id, {
        nextRunAt: Date.now() + 5 * 60 * 1000,
        retries: item.retries,
        priority: 4,
        lastError: hasHigher
          ? 'كومنت مكرر — ينتظر انتهاء الخاص والناس الجديدة والردود المؤجلة أولاً'
          : `كومنت مكرر — ينتظر هدوء الضغط تمامًا تحت 50% (الحالي ${Math.round(worstPct)}%)`,
        publicReplyDone,
        dmDone
      }, budget);
      return { hitBackoff: false, rateLimited: false, done: false, deferredRepeat: true };
    }
  }

  const isProbeCall = !!(gate.isHotProbe || gate.isSoftProbe);
  const isDeferredBackfillOnly = dmDone && !publicReplyDone && !!item.publicReplyText;
  const deferPublicReplyNow = !publicReplyDone && !!item.publicReplyText && (
    isDeferredBackfillOnly
      ? (worstPct >= META_POLICY.softPacePct)
      : (worstPct >= META_POLICY.throttlePct || (gate.isSoftProbe && !dmDone && !!item.dmPayload))
  );

  if (isDeferredBackfillOnly && deferPublicReplyNow) {
    await rescheduleDeliveryJob(env, item.id, {
      nextRunAt: Date.now() + 5 * 60 * 1000,
      retries: item.retries,
      priority: 3,
      lastError: `بانتظار هدوء الضغط (<65%) لإرسال الرد على الكومنت المؤجل (الحالي ${Math.round(worstPct)}%)`,
      publicReplyDone: false,
      dmDone: true
    }, budget);
    return { hitBackoff: true, rateLimited: false, done: false, deferredPublicReply: true };
  }

  // Human-like random jitter ONLY during real-time webhook delivery (skipped during batch Cron drains to respect 10ms CPU & wall budget)
  if (!opts.skipJitter && !publicReplyDone && !deferPublicReplyNow) {
    const minD = Math.max(0, Math.min(8, Number(db.settings.minDelaySec ?? 2)));
    const maxD = Math.max(minD, Math.min(10, Number(db.settings.maxDelaySec ?? 6)));
    if (maxD > 0) {
      const jitterMs = Math.round((minD + Math.random() * (maxD - minD)) * 1000);
      if (jitterMs > 0) await new Promise(r => setTimeout(r, jitterMs));
    }
  }

  // STEP 1: Public Comment Reply (skipped during >=80% surge so DM goes first; backfilled automatically once <65%!)
  let step1HighUsage = false;
  if (item.publicReplyText && !publicReplyDone && !deferPublicReplyNow) {
    try {
      const r1 = await sendMetaCommentReply(env, {
        graphVersion: db.settings.graphApiVersion,
        platform: acc.platform,
        accessToken: acc.accessToken,
        commentId: item.commentId,
        message: item.publicReplyText,
        accountId: acc.id,
        metaAppKey: acc.metaAppKey || 'primary',
        accountMaxPerHour: maxHr,
        tokenType: acc.tokenType || 'page',
        bypassGate: true,
        forcePersistApp: isProbeCall,
        budget
      });
      publicReplyDone = true;
      replySentNow = true;
      if (r1.nearLimit) hitBackoff = true;
      if ((r1.usage?.maxPct || 0) >= META_POLICY.hardPausePct) step1HighUsage = true;
      // Crash-safety checkpoint ONLY when a DM step still follows (skips redundant write on backfill-only/public-only jobs!)
      if (!dmDone && item.dmPayload) {
        await checkpointDeliveryJob(env, item.id, { publicReplyDone: true }, budget);
      }
    } catch (err) {
      lastMetaCode = String(err.code || '');
      if (err.isBudgetExhausted) {
        budgetExhausted = true;
      } else if (err.isRateLimit || err.transient) {
        rateLimited = true;
        hitBackoff = true;
        retryAfterMs = Math.max(retryAfterMs, err.retryAfterMs || 60000);
        errors.push(`تأجيل رد الكومنت: ${err.message}`);
      } else {
        await handleTokenAuthFailure(env, db, acc, err, budget);
        // Non-retryable error (e.g., deleted comment): mark public reply done so DM can still proceed or fail cleanly
        publicReplyDone = true;
        errors.push(`رد الكومنت: ${err.message}`);
      }
    }
  }

  // STEP 2: Single Private Reply per Comment (within 7 days) OR Queued Direct Story/DM/Postback Reply (within 24 hours)!
  if (!rateLimited && !budgetExhausted && item.dmPayload && !dmDone) {
    const windowOk = isDirectDmJob
      ? isWithin24hMessagingWindow(item.commentCreatedAt)
      : isWithinPrivateReplyWindow(item.commentCreatedAt);
    if (!windowOk) {
      dmDone = true;
      const expErr = isDirectDmJob
        ? 'انتهت نافذة 24 ساعة للرد على رسالة/ستوري المستخدم'
        : 'انتهت مهلة 7 أيام لإرسال الرد الخاص على هذا الكومنت';
      await completeDeliveryJobWithLog(env, item.id, {
        status: 'expired',
        publicReplyDone,
        dmDone: true,
        lastError: expErr
      }, {
        id: genId('log'),
        timestamp: new Date().toISOString(),
        source: isDirectDmJob ? (item.dmPayload.source || 'story_reply') : 'meta_webhook',
        accountId: acc.id,
        username: item.username || 'user',
        postId: item.postId || '',
        commentText: item.commentText || '',
        automationName: item.automationName || autoObj?.name || 'أوتوميشن',
        publicReplySent: expErr,
        status: 'ignored',
        metaCode: isDirectDmJob ? 'WINDOW_24H' : 'WINDOW_7D'
      }, budget);
      return { hitBackoff, rateLimited: false, expired: true };
    }

    // If this is a queued START_FLOW / CHECK_FOLLOW button tap, resolve live follow status & build nextDm right now!
    let resolvedDmPayload = item.dmPayload;
    if (item.dmPayload.deferredPostback && !autoObj) {
      await completeDeliveryJob(env, item.id, { status: 'expired', publicReplyDone: true, dmDone: true, lastError: 'Automation deleted before delivery' }, budget);
      return { hitBackoff, rateLimited: false, done: true, skippedDeletedAuto: true };
    }
    if (item.dmPayload.deferredPostback && autoObj) {
      const pbPayload = String(item.dmPayload.postbackPayload || '');
      const pbSenderId = String(item.dmPayload.recipientId || '');
      // Final safety check on drain: if the user already received the final Link DM (or hit failed follow cap), skip cleanly (0 Meta calls)!
      const pbBypass = isTestBypassUser(db, item.username || '');
      if (pbPayload.startsWith('CHECK_FOLLOW::') && pbSenderId && !pbBypass) {
        const alreadySent = await isButtonFlowCompleted(env, { accountId: acc.id, keySuffix: `follow_done:${autoObj.id}`, senderId: pbSenderId }, budget);
        if (alreadySent) {
          await completeDeliveryJob(env, item.id, { status: 'done', publicReplyDone: true, dmDone: true, lastError: '' }, budget);
          return { hitBackoff, rateLimited: false, done: true, skippedDuplicate: true };
        }
        const maxFailed = Number(db.settings?.maxFailedFollowChecks ?? 4);
        if (maxFailed > 0) {
          const failedCount = await getFailedFollowAttemptCount(env, { accountId: acc.id, automationId: autoObj.id, senderId: pbSenderId }, budget);
          if (failedCount >= maxFailed) {
            await completeDeliveryJob(env, item.id, { status: 'done', publicReplyDone: true, dmDone: true, lastError: 'تجاوز حد محاولات فحص الفولو الفاشلة' }, budget);
            return { hitBackoff, rateLimited: false, done: true, skippedFailedCap: true };
          }
        }
      }
      const pbCfg = resolveCfg(autoObj);
      const needsLiveFollow = !!(pbCfg.dmFlow?.followGate?.enabled && acc.platform === 'instagram');
      let pbProfile = { username: item.username || '', name: item.username || '', isFollower: null, rateLimited: false };
      if (needsLiveFollow) {
        pbProfile = await fetchIgUserProfile(env, {
          graphVersion: db.settings.graphApiVersion,
          account: acc,
          senderId: pbSenderId,
          requireLiveFollow: true,
          accountMaxPerHour: maxHr,
          budget
        });
        if (pbProfile.authError) {
          await handleTokenAuthFailure(env, db, acc, pbProfile.authError, budget);
        }
        if (pbProfile.rateLimited) {
          await rescheduleDeliveryJob(env, item.id, {
            nextRunAt: Date.now() + 60000,
            retries: item.retries,
            priority: 1,
            lastError: 'تأجيل مؤقت لفحص الفولو — سيعاد الفحص تلقائيًا عند فتح الحصة',
            publicReplyDone: true,
            dmDone: false
          }, budget);
          return { hitBackoff: true, rateLimited: true, done: false };
        }
      }
      const pbVars = { username: pbProfile.username || item.username || '', comment: '' };
      const pbConfirmed = acc.platform === 'instagram'
        ? (pbProfile.isFollower === true)
        : true;
      if (pbPayload.startsWith('CHECK_FOLLOW::') && pbCfg.dmFlow?.followGate?.enabled && pbProfile.isFollower === false && !pbBypass && pbSenderId) {
        await recordFailedFollowAttempt(env, { accountId: acc.id, automationId: autoObj.id, senderId: pbSenderId }, budget);
      }
      let builtDm = null;
      let pbStage = 'إرسال اللينك';
      if (pbPayload.startsWith('START_FLOW::') && pbCfg.dmFlow?.followGate?.enabled) {
        if (!pbConfirmed) {
          pbStage = 'طلب الفولو';
          builtDm = {
            text: renderTemplate(pbCfg.dmFlow.followGate.message, pbVars),
            subtitle: pbCfg.dmFlow.followGate.subtitle ? renderTemplate(pbCfg.dmFlow.followGate.subtitle, pbVars) : '',
            buttons: buildFollowGateButtons(autoObj, pbCfg, acc, 'CHECK_FOLLOW')
          };
        } else {
          pbStage = 'متابع من الأول ← إرسال اللينك';
          builtDm = buildMainDm(autoObj, pbCfg, pbVars, db, db.settings?.publicBaseUrl || '', 'already_followed');
        }
      } else if (pbPayload.startsWith('CHECK_FOLLOW::') && pbCfg.dmFlow?.followGate?.enabled && !pbConfirmed) {
        pbStage = 'لسه مش عامل فولو';
        builtDm = {
          text: renderTemplate(pbCfg.dmFlow.followGate.notFollowingMessage || 'لسه مش عامل فولو، اعمل فولو وارجع تاني 🫡', pbVars),
          subtitle: pbCfg.dmFlow.followGate.notFollowingSubtitle ? renderTemplate(pbCfg.dmFlow.followGate.notFollowingSubtitle, pbVars) : '',
          buttons: buildFollowGateButtons(autoObj, pbCfg, acc, 'CHECK_FOLLOW')
        };
      } else {
        const branchUsed = (pbPayload.startsWith('START_FLOW::') || !pbCfg.dmFlow?.followGate?.enabled) ? 'already_followed' : 'followed';
        pbStage = branchUsed === 'already_followed' ? 'إرسال اللينك' : 'تأكيد الفولو ← إرسال اللينك';
        builtDm = buildMainDm(autoObj, pbCfg, pbVars, db, db.settings?.publicBaseUrl || '', branchUsed);
      }
      resolvedDmPayload = {
        ...item.dmPayload,
        text: builtDm?.text || '',
        subtitle: builtDm?.subtitle || '',
        buttons: builtDm?.buttons || [],
        extraMessages: builtDm?.extraMessages || [],
        stageLabel: pbStage,
        deliveredFinalLink: pbConfirmed || !pbCfg.dmFlow?.followGate?.enabled
      };
    }

    if (!opts.skipJitter && replySentNow && Number(db.settings.maxDelaySec ?? 6) > 0) {
      await new Promise(r => setTimeout(r, 500 + Math.floor(Math.random() * 600)));
    }

    // Automatic polite delay apology when a Priority 1 or 2 DM waited >= 2 minutes in the queue (0 extra Meta calls!).
    // Never added on instant deliveries, Priority-4 repeat spam, or cards that already include a delay note.
    let finalDmText = String(resolvedDmPayload.text || '');
    let finalDmSub = String(resolvedDmPayload.subtitle || '');
    const queuedAgeMs = Math.max(0, Date.now() - Number(item.createdAt || Date.now()));
    const shouldAddDelayApology = db.settings?.delayApologyEnabled !== false
      && queuedAgeMs >= 2 * 60 * 1000
      && Number(item.priority || 2) <= 2;
    if (shouldAddDelayApology) {
      const apologyLine = String(db.settings?.delayApologyText ?? 'Sorry for the slight delay due to high traffic 🙏').trim();
      const alreadyMentionsDelay = /التأخير|اتأخر|تأخير|delay|high traffic/i.test(`${finalDmText} ${finalDmSub}`);
      if (apologyLine && !alreadyMentionsDelay) {
        if (!finalDmSub && Array.from(finalDmText).length <= 80) {
          finalDmSub = apologyLine;
        } else if (!finalDmSub) {
          finalDmText = `${apologyLine}\n${finalDmText}`;
        } else if (Array.from(`${apologyLine}\n${finalDmText}`).length <= 80) {
          finalDmText = `${apologyLine}\n${finalDmText}`;
        }
      }
    }

    try {
      const r2 = await sendMetaPrivateReply(env, {
        graphVersion: db.settings.graphApiVersion,
        platform: acc.platform,
        externalId: acc.externalId,
        accessToken: acc.accessToken,
        commentId: isDirectDmJob ? undefined : item.commentId,
        recipientId: isDirectDmJob ? resolvedDmPayload.recipientId : undefined,
        text: finalDmText,
        subtitle: finalDmSub,
        buttons: resolvedDmPayload.buttons,
        account: acc,
        accountId: acc.id,
        metaAppKey: acc.metaAppKey || 'primary',
        accountMaxPerHour: maxHr,
        kind: isDirectDmJob ? (resolvedDmPayload.dmKind || 'dm_story_reply') : 'private_reply',
        bypassGate: !step1HighUsage,
        forcePersistApp: isProbeCall,
        budget
      });
      if (resolvedDmPayload.stageLabel) item.dmPayload.stageLabel = resolvedDmPayload.stageLabel;
      if (resolvedDmPayload.deferredPostback && resolvedDmPayload.autoId && resolvedDmPayload.deliveredFinalLink && !isTestBypassUser(db, item.username || '')) {
        await markButtonFlowCompleted(env, { accountId: acc.id, keySuffix: `follow_done:${resolvedDmPayload.autoId}`, senderId: resolvedDmPayload.recipientId }, budget);
      }
      dmDone = true;
      dmSentNow = true;
      if (r2.nearLimit) hitBackoff = true;
      // Note: Skip redundant checkpointDeliveryJob({ dmDone: true }) when completeDeliveryJobWithLog runs right below!

      // STRICT META POLICY COMPLIANCE:
      // Meta allows ONLY 1 Private Reply per comment and requires waiting for user interaction
      // before sending any follow-up DMs (which opens the 24-hour window).
      const extraList = resolvedDmPayload.extraMessages || [];
      const recId = r2?.data?.recipient_id || resolvedDmPayload.recipientId || '';
      if (recId && extraList.length) {
        await savePendingFollowups(env, acc.id, recId, item.automationId, extraList, budget);
      }
      if (dmSentNow && isInboxEnabled(db)) {
        await recordInboxRelational(env, {
          username: item.username || 'user',
          accountId: acc.id,
          platform: acc.platform,
          senderId: recId,
          from: 'bot',
          text: resolvedDmPayload.text || item.dmPayload.text || '',
          liveSent: true
        }, budget);
      }
    } catch (err) {
      lastMetaCode = String(err.code || '');
      if (err.isBudgetExhausted) {
        budgetExhausted = true;
      } else if (/already has a reply/i.test(String(err.message || ''))) {
        // Meta confirmed this comment already received its 1 Private Reply (idempotent success!)
        dmDone = true;
      } else if (err.isRateLimit || err.transient) {
        rateLimited = true;
        hitBackoff = true;
        retryAfterMs = Math.max(retryAfterMs, err.retryAfterMs || 60000);
        errors.push(`تأجيل DM: ${err.message}`);
      } else {
        await handleTokenAuthFailure(env, db, acc, err, budget);
        dmDone = true;
        errors.push(`رسالة DM: ${err.message}`);
      }
    }
  }

  // Update automation stats (in-memory on db; saved once per batch/request)
  if (autoObj && (replySentNow || dmSentNow)) {
    autoObj.stats = autoObj.stats || { triggered: 0, publicReplies: 0, dmsSent: 0, buttonClicks: 0 };
    if (replySentNow) autoObj.stats.publicReplies += 1;
    if (dmSentNow) autoObj.stats.dmsSent += 1;
  }

  // Decide final queue state cleanly (ZERO lost jobs, ZERO duplicate deliveries, batched completion!)
  const allStepsComplete = publicReplyDone && dmDone;
  if (allStepsComplete) {
    const summaryParts = [];
    if (replySentNow && item.publicReplyText) {
      summaryParts.push(isDeferredBackfillOnly ? `${item.publicReplyText} (أولوية 3 · رد كومنت بعد الهدوء)` : item.publicReplyText);
    }
    if (dmSentNow) {
      summaryParts.push(isDirectDmJob ? `✓ ${item.dmPayload?.stageLabel || 'تم إرسال رد الستوري'} (أولوية 1 · من الطابور)` : '✓ تم إرسال DM');
    }
    if (jobPriority >= 4 && (replySentNow || dmSentNow)) {
      summaryParts.push('(أولوية 4 · مكرر بعد الهدوء)');
    }
    if (errors.length) summaryParts.push(`⚠️ ${errors.join(' | ')}`);
    await completeDeliveryJobWithLog(env, item.id, {
      status: errors.length && !replySentNow && !dmSentNow ? 'failed' : 'done',
      publicReplyDone,
      dmDone,
      lastError: errors.join(' | ')
    }, {
      id: genId('log'),
      timestamp: new Date().toISOString(),
      source: isDirectDmJob ? (item.dmPayload?.source || 'story_reply') : 'meta_webhook',
      accountId: acc.id,
      username: item.username || 'user',
      postId: item.postId || '',
      commentText: item.commentText || '',
      automationName: item.automationName || autoObj?.name || 'أوتوميشن',
      publicReplySent: summaryParts.join(' · ') || '✓ مكتمل',
      status: errors.length && !dmSentNow && !replySentNow ? 'error' : 'success',
      metaCode: lastMetaCode,
      priority: isDirectDmJob ? 1 : (isDeferredBackfillOnly ? 3 : (jobPriority >= 4 ? 4 : 2))
    }, budget);
  } else if (deferPublicReplyNow && dmDone && !publicReplyDone) {
    // DM-First Success! Reschedule ONLY the deferred public reply as Priority 3 (behind Priority 1 DMs & Priority 2 new comments!)
    await rescheduleDeliveryJob(env, item.id, {
      nextRunAt: Date.now() + 5 * 60 * 1000,
      retries: item.retries,
      priority: 3,
      lastError: `أولوية الخاص (ضغط ${Math.round(worstPct)}%) — مؤجل للرد العام بعد هدوء الضغط`,
      publicReplyDone: false,
      dmDone: true
    }, budget);
    if (dmSentNow) {
      await insertActivityLog(env, {
        id: genId('log'),
        timestamp: new Date().toISOString(),
        source: 'meta_webhook',
        accountId: acc.id,
        username: item.username || 'user',
        postId: item.postId || '',
        commentText: item.commentText || '',
        automationName: item.automationName || autoObj?.name || 'أوتوميشن',
        publicReplySent: '✓ تم إرسال DM فورًا · تأجيل الرد على الكومنت للهدوء',
        status: 'success',
        metaCode: lastMetaCode,
        priority: 3
      }, budget);
    }
  } else {
    const nextRetries = Number(item.retries || 0) + (budgetExhausted || deferPublicReplyNow ? 0 : 1);
    const maxRetries = 8;
    if (!budgetExhausted && !deferPublicReplyNow && nextRetries > maxRetries) {
      await completeDeliveryJobWithLog(env, item.id, {
        status: 'failed',
        publicReplyDone,
        dmDone,
        lastError: `تجاوز عدد المحاولات: ${errors.join(' | ')}`
      }, {
        id: genId('log'),
        timestamp: new Date().toISOString(),
        source: 'meta_webhook',
        accountId: acc.id,
        username: item.username || 'user',
        postId: item.postId || '',
        commentText: item.commentText || '',
        automationName: item.automationName || autoObj?.name || 'أوتوميشن',
        publicReplySent: `⚠️ فشل نهائي بعد ${maxRetries} محاولات: ${errors.join(' | ')}`,
        status: 'error',
        metaCode: lastMetaCode
      }, budget);
    } else {
      const waitMs = budgetExhausted
        ? 30000
        : (deferPublicReplyNow
            ? 5 * 60 * 1000
            : Math.max(retryAfterMs, computeBackoffMs({ backoffLevel: Math.max(0, nextRetries - 1), baseSec: 45, maxSec: 3600 })));
      await rescheduleDeliveryJob(env, item.id, {
        nextRunAt: Date.now() + waitMs,
        retries: nextRetries,
        lastError: errors.join(' | ') || (budgetExhausted ? 'انتظار دورة Cron التالية' : 'مؤجل تلقائيًا'),
        publicReplyDone,
        dmDone
      }, budget);
    }
  }

  return { hitBackoff, rateLimited, budgetExhausted, deferredPublicReply: deferPublicReplyNow, done: allStepsComplete };
}

/**
 * Budget-Aware, Race-Free Cron Queue Drainer for Cloudflare Free Plan:
 * - Strictly honors 36 external subrequests & 38 D1 queries ceiling per invocation (well under CF Free 50/50!).
 * - Skips globally blocked App scope or individual blocked accounts (never stalls healthy accounts!).
 * - Recovers crashed/expired Worker leases automatically without duplicating already-completed steps.
 */
async function drainQueueInWorker(env, maxItems = null) {
  const budget = createInvocationBudget({
    maxSubrequests: CF_FREE_LIMITS.safeSubrequestsPerInvocation,
    maxD1Queries: 44
  });

  // ZERO-WRITE IDLE CRON FAST-PATH: check if any queue item is due BEFORE loading state or writing metrics!
  // Cuts idle Cron D1 writes from 720/day down to ~24/day (97% reduction)!
  const hasDue = await hasDueDeliveryJobs(env, budget);
  if (!hasDue) {
    const ret = await runPeriodicRetention(env, budget);
    if (ret?.ran) {
      await recordDailyMetrics(env, { cronRuns: 1, d1Reads: budget.d1Reads, d1Writes: budget.d1Writes });
    }
    return { processed: 0, idle: true, retentionRan: !!ret?.ran };
  }

  const db = await loadState(env, '', { includeCollections: false, budget });
  if (db.settings.globalPaused || isInQuietHours(db.settings)) {
    const ret = await runPeriodicRetention(env, budget);
    if (ret?.ran) {
      await recordDailyMetrics(env, { cronRuns: 1, d1Reads: budget.d1Reads, d1Writes: budget.d1Writes });
    }
    return { processed: 0, skipped: 'paused_or_quiet' };
  }

  // Check active rate-limit blocks & per-account max eligible priority BEFORE claiming (prevents head-of-line blocking & wasted reschedules!)
  const { appBlocked, blockedAccountIds, probingAccountIds = [], maxPriorityByAccount } = await getBlockedScopes(env, db.accounts || [], budget);
  if (appBlocked) {
    const ret = await runPeriodicRetention(env, budget);
    if (ret?.ran) {
      await recordDailyMetrics(env, { cronRuns: 1, d1Reads: budget.d1Reads, d1Writes: budget.d1Writes });
    }
    return { processed: 0, skipped: 'app_blocked' };
  }

  // Adaptive high-throughput batch: single-statement SQL-filtered claim + per-account gate reuse strictly < 50 CF Free!
  // Never-Hit-100% Guard: if any account is probing right after a 95%+ pause, claim ONLY 1 gentle Priority-1/2 job!
  const desiredBatch = probingAccountIds.length > 0 ? 1 : Math.min(8, Math.max(1, Number(maxItems || 6)));
  const leaseOwner = `cron_${crypto.randomUUID().slice(0, 8)}`;
  const jobs = await claimNextDueJobs(env, {
    limit: desiredBatch,
    leaseOwner,
    leaseMs: 90000,
    blockedAccountIds,
    maxPriorityByAccount
  }, budget);

  const maxHr = Math.min(META_POLICY.privateReplyHourlyCeiling, Math.max(50, Number(db.settings?.maxDmsPerHour || 700)));
  const tickGateCache = new Map();
  const cronDeadline = Date.now() + 20000;
  let processed = 0;
  let deferred = 0;
  for (const job of jobs) {
    if (!budget.canFetch(2) || !budget.canQuery(9) || Date.now() > cronDeadline) {
      // Release remaining claimed jobs cleanly back to pending for next Cron tick
      await rescheduleDeliveryJob(env, job.id, {
        nextRunAt: Date.now() + 15000,
        retries: job.retries,
        lastError: 'انتظار الميزانية في الدورة القادمة',
        publicReplyDone: job.publicReplyDone,
        dmDone: job.dmDone
      });
      deferred += 1;
      continue;
    }
    const acc = db.accounts.find(a => a.id === job.accountId);
    const isDirectDm = !!(job.dmPayload && job.dmPayload.recipientId);
    const gateKind = (!job.dmDone && job.dmPayload)
      ? (isDirectDm ? (job.dmPayload.dmKind || 'dm_story_reply') : 'private_reply')
      : 'comment_reply';
    const gKey = `${job.accountId}:${gateKind}`;
    let cachedGate = tickGateCache.get(gKey);
    if (!cachedGate && acc) {
      cachedGate = await checkRateGate(env, {
        accountId: acc.id,
        metaAppKey: acc.metaAppKey || 'primary',
        kind: gateKind,
        accountMaxPerHour: maxHr,
        tokenType: acc.tokenType || 'page'
      }, budget);
      tickGateCache.set(gKey, cachedGate);
    }
    const res = await deliverCommentItem(env, db, job, { skipJitter: true, preflightGate: cachedGate, budget });
    processed += 1;
    // Gentle random human-like spacing (1.2s - 2.8s) between queued deliveries (0ms CPU, skipped when maxDelaySec=0 in tests!)
    if (processed < jobs.length && !res.deferredRepeat && !res.deferredPublicReply && !res.rateLimited && !res.budgetExhausted && Number(db.settings?.maxDelaySec ?? 6) > 0) {
      const qDelayMs = 1200 + Math.floor(Math.random() * 1600);
      await new Promise(r => setTimeout(r, qDelayMs));
    }
    if (cachedGate && gateKind === 'private_reply') {
      cachedGate.counts.priv1h = Number(cachedGate.counts?.priv1h || 0) + 1;
      if (cachedGate.counts.priv1h >= maxHr || res.hitBackoff || res.rateLimited) {
        tickGateCache.delete(gKey);
      }
    } else if (res.hitBackoff || res.rateLimited) {
      tickGateCache.delete(gKey);
    }
    if (res.budgetExhausted) break;
  }

  // Run hourly retention cleanup cleanly when queue is quiet & budget allows
  let ret = { ran: false };
  if (processed === 0 && budget.canQuery(9)) {
    ret = await runPeriodicRetention(env, budget);
  }

  // Only flush state & metrics when actual work happened (or hourly retention ran)!
  if (processed > 0) {
    await saveState(env, db, budget);
  }
  if (processed > 0 || ret?.ran) {
    await recordDailyMetrics(env, {
      cronRuns: 1,
      d1Reads: budget.d1Reads,
      d1Writes: budget.d1Writes,
      metaCalls: budget.metaCalls,
      metaPrivateReplies: budget.metaPrivateReplies,
      metaCommentReplies: budget.metaCommentReplies,
      metaProfileCalls: budget.metaProfileCalls,
      metaErrors: budget.metaErrors,
      metaRateLimits: budget.metaRateLimits
    });
  }
  return { processed, deferred, subrequests: budget.subrequests, d1Queries: budget.d1Queries };
}

/**
 * Inspect connected OAuth account tokens via Meta /debug_token to detect PAGE vs USER tokens.
 * NEVER exposes raw tokens!
 */
async function inspectConnectedTokens(env, db, budget = null) {
  const ver = db.settings.graphApiVersion || 'v21.0';
  const results = [];
  for (const acc of db.accounts || []) {
    if (!acc.accessToken || acc.connectedVia !== 'oauth') continue;
    if (budget && !budget.canFetch(1)) break;
    const appCfg = getMetaAppForAccount(db, acc);
    if (!appCfg.appId || !appCfg.appSecret) {
      results.push({ id: acc.id, handle: acc.handle, metaAppKey: appCfg.key, error: 'بيانات Meta App لهذا الحساب غير مكتملة' });
      continue;
    }
    const appTok = `${appCfg.appId}|${appCfg.appSecret}`;
    try {
      const { data } = await metaApiFetch(env, {
        url: `https://graph.facebook.com/${ver}/debug_token?input_token=${encodeURIComponent(acc.accessToken)}&access_token=${encodeURIComponent(appTok)}`,
        method: 'GET',
        accountId: acc.id,
        metaAppKey: appCfg.key,
        endpoint: '/debug_token',
        kind: 'token_debug',
        bypassGate: true,
        budget
      });
      const info = data?.data || {};
      const rawType = String(info.type || '').toUpperCase();
      acc.tokenType = rawType === 'PAGE' ? 'page' : (rawType === 'USER' ? 'user' : (acc.pageId ? 'page' : 'unknown'));
      acc.tokenValid = info.is_valid !== false;
      acc.tokenAppId = String(info.app_id || appCfg.appId || '');
      acc.tokenExpiresAt = info.expires_at ? new Date(Number(info.expires_at) * 1000).toISOString() : 'never';
      acc.tokenCheckedAt = new Date().toISOString();
      if (acc.tokenValid) {
        await clearTokenAlert(env, acc.id, budget);
      } else {
        await handleTokenAuthFailure(env, db, acc, { code: 190, message: info.error?.message || 'انتهت صلاحية التوكن — يلزم إعادة الربط' }, budget);
      }
      results.push({
        id: acc.id,
        handle: acc.handle,
        metaAppKey: appCfg.key,
        tokenAppId: acc.tokenAppId,
        tokenType: acc.tokenType,
        valid: acc.tokenValid,
        expiresAt: acc.tokenExpiresAt
      });
    } catch (err) {
      results.push({ id: acc.id, handle: acc.handle, metaAppKey: appCfg.key, error: err.message });
    }
  }
  await saveState(env, db, budget);
  return { checked: results.length, results };
}

function sortDbPostsNewestFirst(posts) {
  const real = [];
  const nextCards = [];
  for (const p of posts || []) {
    if (p.id === 'post_all') continue;
    if (p.id === 'post_next') nextCards.push(p);
    else real.push(p);
  }
  real.sort((a, b) => {
    const ta = a.timestamp ? Date.parse(a.timestamp) || 0 : 0;
    const tb = b.timestamp ? Date.parse(b.timestamp) || 0 : 0;
    if (tb !== ta) return tb - ta;
    const oa = typeof a.syncOrder === 'number' ? a.syncOrder : 999999;
    const ob = typeof b.syncOrder === 'number' ? b.syncOrder : 999999;
    if (oa !== ob) return oa - ob;
    return 0;
  });
  return [...real, ...nextCards];
}

async function syncAccountInboxFromMeta(env, db, acc, budget = null) {
  if (!acc?.accessToken || acc.connectedVia !== 'oauth') return { syncedThreads: 0, syncedMsgs: 0, error: null };
  // Prevent hammering Meta conversations endpoint on rapid repeated clicks (2-min cooldown cache per account)
  const now = Date.now();
  if (acc.lastInboxSyncAt && (now - Number(acc.lastInboxSyncAt)) < 90 * 1000 && !acc.forceSync) {
    return { syncedThreads: 0, syncedMsgs: 0, cached: true, error: null };
  }
  const ver = db.settings.graphApiVersion || 'v21.0';
  const ownerHandle = String(acc.handle || '').replace(/^@/, '').toLowerCase();
  const isIg = acc.platform === 'instagram';
  const target = isIg ? 'me' : (acc.externalId || 'me');
  const platParam = isIg ? 'platform=instagram&' : '';
  const url = `https://graph.facebook.com/${ver}/${target}/conversations?${platParam}fields=id,updated_time,participants,messages.limit(20){id,message,from,created_time,attachments}&limit=15&access_token=${encodeURIComponent(acc.accessToken)}`;

  try {
    const { data: json } = await metaApiFetch(env, {
      url,
      method: 'GET',
      accountId: acc.id,
      metaAppKey: acc.metaAppKey || 'primary',
      endpoint: isIg ? 'IG/conversations' : 'Page/conversations',
      kind: 'sync_inbox',
      tokenType: acc.tokenType || 'page',
      budget
    });
    acc.lastInboxSyncAt = now;
    let syncedThreads = 0;
    let syncedMsgs = 0;

    for (const conv of json?.data || []) {
      const parts = conv.participants?.data || [];
      const other = parts.find(p => {
        const pid = String(p.id || '');
        const pun = String(p.username || '').replace(/^@/, '').toLowerCase();
        if (pid && String(acc.externalId || '') === pid) return false;
        if (pid && String(acc.pageId || '') === pid) return false;
        if (pun && ownerHandle && pun === ownerHandle) return false;
        return true;
      });
      if (!other) continue;

      const otherUser = String(other.username || other.name || `user_${String(other.id || '').slice(-5)}`).replace(/^@/, '').trim();
      const otherId = String(other.id || '');
      const rawMsgs = Array.isArray(conv.messages?.data) ? [...conv.messages.data].reverse() : [];
      if (!rawMsgs.length) continue;

      if (otherId && otherUser && env?.DB) {
        await upsertCachedMetaUser(env, acc.id, otherId, { username: otherUser, name: other.name || otherUser }, budget);
      }

      let hadNewMsg = false;
      for (const m of rawMsgs) {
        const fromId = String(m.from?.id || '');
        const fromUn = String(m.from?.username || '').replace(/^@/, '').toLowerCase();
        const isSelf = (fromId && (fromId === String(acc.externalId || '') || fromId === String(acc.pageId || '')))
          || (fromUn && ownerHandle && fromUn === ownerHandle);

        const rawTxt = String(m.message || '').trim();
        const atts = m.attachments?.data || [];
        const attLabels = atts.map(a => {
          const mime = String(a.mime_type || '').toLowerCase();
          if (mime.startsWith('image/')) return '📷 صورة';
          if (mime.startsWith('video/')) return '🎥 فيديو';
          if (mime.startsWith('audio/')) return '🎙️ رسالة صوتية';
          if (a.video_data) return '🎬 فيديو / ريل';
          if (a.image_data) return '📷 صورة';
          return '📎 مرفق';
        });
        const text = [rawTxt, ...attLabels].filter(Boolean).join('\n');
        if (!text) continue;

        const msgAt = m.created_time || conv.updated_time || new Date().toISOString();
        await recordInboxRelational(env, {
          username: otherUser,
          accountId: acc.id,
          platform: acc.platform,
          senderId: otherId,
          from: isSelf ? 'bot' : 'user',
          text,
          metaId: m.id || null,
          at: msgAt
        }, budget);
        hadNewMsg = true;
        syncedMsgs += 1;
      }
      if (hadNewMsg) syncedThreads += 1;
    }
    return { syncedThreads, syncedMsgs, error: null };
  } catch (err) {
    return { syncedThreads: 0, syncedMsgs: 0, error: err.message };
  }
}

async function syncAccountPostsFromMeta(env, db, acc, budget = null) {
  if (!acc || !acc.externalId || !acc.accessToken) return { synced: 0, error: 'الحساب محتاج ربط OAuth أولاً' };
  const ver = db.settings.graphApiVersion || 'v21.0';
  let synced = 0;
  try {
    if (acc.platform === 'instagram') {
      const { data: mJson } = await metaApiFetch(env, {
        url: `https://graph.facebook.com/${ver}/${acc.externalId}/media?fields=id,caption,media_type,media_product_type,media_url,thumbnail_url,permalink,timestamp&limit=50&access_token=${encodeURIComponent(acc.accessToken)}`,
        method: 'GET',
        accountId: acc.id,
        metaAppKey: acc.metaAppKey || 'primary',
        endpoint: 'IGUser/media',
        kind: 'sync_posts',
        tokenType: acc.tokenType || 'page',
        budget
      });
      const incoming = [];
      const list = mJson?.data || [];
      list.forEach((m, idx) => {
        const type = m.media_type === 'CAROUSEL_ALBUM' ? 'carousel' : (m.media_type === 'VIDEO' || m.media_product_type === 'REELS' ? 'reel' : 'post');
        const title = String(m.caption || (type === 'reel' ? 'ريل إنستجرام' : 'بوست إنستجرام')).split('\n')[0].slice(0, 60);
        const coverUrl = m.thumbnail_url || m.media_url || makePosterSvg(title, type.toUpperCase(), '#7c3aed', '#18181b');
        const ts = m.timestamp || '';
        const existing = db.posts.find(p => p.id === m.id);
        if (existing) {
          existing.title = title;
          existing.caption = m.caption || '';
          existing.coverUrl = coverUrl;
          existing.type = type;
          existing.timestamp = ts;
          existing.syncOrder = idx;
          existing.accountId = acc.id;
        } else {
          incoming.push({ id: m.id, accountId: acc.id, title, type, caption: m.caption || '', thumbnail: type === 'reel' ? '🎬' : '🖼️', coverUrl, permalink: m.permalink || '', timestamp: ts, syncOrder: idx });
          synced += 1;
        }
      });
      if (incoming.length) db.posts.push(...incoming);
      if (list.length > 0) {
        db.posts = db.posts.filter(p => !(p.accountId === acc.id && /^post_\d{3}$/.test(p.id)));
      }
    } else {
      const { data: pJson } = await metaApiFetch(env, {
        url: `https://graph.facebook.com/${ver}/${acc.externalId}/posts?fields=id,message,full_picture,permalink_url,created_time&limit=30&access_token=${encodeURIComponent(acc.accessToken)}`,
        method: 'GET',
        accountId: acc.id,
        metaAppKey: acc.metaAppKey || 'primary',
        endpoint: 'Page/posts',
        kind: 'sync_posts',
        tokenType: acc.tokenType || 'page',
        budget
      });
      const incoming = [];
      const list = pJson?.data || [];
      list.forEach((p, idx) => {
        const title = String(p.message || 'بوست فيسبوك').split('\n')[0].slice(0, 60);
        const coverUrl = p.full_picture || makePosterSvg(title, 'VIDEO', '#1d4ed8', '#0f172a');
        const ts = p.created_time || '';
        const existing = db.posts.find(x => x.id === p.id);
        if (existing) {
          existing.title = title;
          existing.caption = p.message || '';
          existing.coverUrl = coverUrl;
          existing.timestamp = ts;
          existing.syncOrder = idx;
          existing.accountId = acc.id;
        } else {
          incoming.push({ id: p.id, accountId: acc.id, title, type: 'video', caption: p.message || '', thumbnail: '📘', coverUrl, permalink: p.permalink_url || '', timestamp: ts, syncOrder: idx });
          synced += 1;
        }
      });
      if (incoming.length) db.posts.push(...incoming);
    }
    acc.lastPostSyncAt = Date.now();
    db.posts = sortDbPostsNewestFirst(db.posts);
    return { synced, error: null };
  } catch (err) {
    return { synced: 0, error: err.message };
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const { pathname } = url;
    const method = request.method;

    if (method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type'
        }
      });
    }

    // --- PUBLIC ROUTES (Always accessible even with Admin PIN Lock!) ---

    // Block all search engines from indexing this private automation server
    if (pathname === '/robots.txt' && method === 'GET') {
      return new Response('User-agent: *\nDisallow: /\n', {
        headers: { 'Content-Type': 'text/plain; charset=utf-8', 'X-Robots-Tag': 'noindex, nofollow' }
      });
    }

    // Public Privacy Policy & Data Deletion Pages (Required for Meta App Live Mode)
    if (pathname === '/privacy' && method === 'GET') {
      const html = `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>ReplyFlow — Privacy Policy</title><style>body{font-family:system-ui,-apple-system,sans-serif;background:#09090b;color:#f4f4f5;max-width:740px;margin:48px auto;padding:0 20px;line-height:1.7}h1{font-size:28px;margin-bottom:8px}h2{font-size:18px;margin-top:26px;color:#c4b5fd}p,li{color:#a1a1aa}code{background:#18181c;padding:2px 6px;border-radius:6px;color:#e4e4e7}</style></head><body><h1>ReplyFlow Privacy Policy</h1><p>Last updated: 2026</p><h2>1. Data We Process</h2><p>ReplyFlow processes Instagram and Facebook comments, direct messages, and public profile usernames strictly to execute automated comment replies and direct messages configured by the account owner.</p><h2>2. How Data Is Used</h2><p>Data is used solely to deliver the automated replies, follow checks, and links requested by users who comment on the creator's posts or Reels. We never sell or share user data with third parties.</p><h2>3. Data Storage &amp; Retention</h2><p>Automation settings and interaction logs are stored securely on Cloudflare Workers D1 solely for the account owner's dashboard analytics and rate-limit protection.</p><h2>4. Data Deletion</h2><p>Users may request deletion of their interaction data at any time via <code>/data-deletion</code> or by contacting the page owner directly.</p></body></html>`;
      return new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'strict-origin-when-cross-origin' } });
    }

    if (pathname === '/data-deletion' && method === 'GET') {
      const html = `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>ReplyFlow — User Data Deletion</title><style>body{font-family:system-ui,-apple-system,sans-serif;background:#09090b;color:#f4f4f5;max-width:740px;margin:48px auto;padding:0 20px;line-height:1.7}h1{font-size:26px}p{color:#a1a1aa}</style></head><body><h1>User Data Deletion Instructions</h1><p>If you interacted with a creator account using ReplyFlow and would like your stored username or contact details deleted, simply send a direct message with "DELETE" to the Instagram or Facebook page you interacted with, or contact the account administrator. All matching records are permanently removed from our Cloudflare D1 storage within 48 hours.</p></body></html>`;
      return new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'strict-origin-when-cross-origin' } });
    }

    // Mini Link Hub Page (/hub/:slug) — #42 (CSP-hardened & URL-validated)
    const hubMatch = pathname.match(/^\/hub\/([a-zA-Z0-9_-]+)$/);
    if (hubMatch && method === 'GET') {
      const db = await loadState(env, url.origin, { includeCollections: false });
      const hub = (db.linkHubs || []).find(h => h.slug === hubMatch[1]);
      if (!hub) return new Response('Hub not found', { status: 404 });
      hub.views = (hub.views || 0) + 1;
      ctx.waitUntil(saveState(env, db));
      return new Response(renderLinkHubHtml(hub), {
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
          'X-Content-Type-Options': 'nosniff'
        }
      });
    }

    // Smart Tracked Short Link Redirect (/r/:code)
    const shortMatch = pathname.match(/^\/r\/([a-zA-Z0-9_-]+)$/);
    if (shortMatch && method === 'GET') {
      const db = await loadState(env, url.origin, { includeCollections: false });
      const entry = db.shortLinks && db.shortLinks[shortMatch[1]];
      const safeTarget = entry?.url ? validateHttpUrl(entry.url) : null;
      if (!entry || !safeTarget) return new Response('Link not found', { status: 404 });
      entry.clicks = (entry.clicks || 0) + 1;
      const auto = db.automations.find(a => a.id === entry.automationId);
      if (auto) {
        auto.stats = auto.stats || { triggered: 0, publicReplies: 0, dmsSent: 0, buttonClicks: 0 };
        auto.stats.buttonClicks += 1;
      }
      ctx.waitUntil(saveState(env, db));
      return Response.redirect(safeTarget, 302);
    }

    // Minimal Public Health Check (Detailed telemetry moved to authenticated /api/diagnostics)
    if (pathname === '/health') {
      const budget = createInvocationBudget();
      await loadState(env, url.origin, { includeCollections: false, budget });
      return jsonResponse({
        ok: true,
        status: 'healthy',
        runtime: env.DB ? 'cloudflare-workers-d1-relational' : 'cloudflare-workers-kv',
        relational: !!env.DB
      });
    }

    // Admin PIN Login / Logout (#87) with D1-backed Brute-Force Rate-Limit Protection
    if (pathname === '/api/auth/status' && method === 'GET') {
      const db = await loadState(env, url.origin, { includeCollections: false });
      const hasPin = !!getEffectiveAdminPin(db, env);
      const locked = hasPin && !(await isAuthorizedAdmin(request, db, env));
      return jsonResponse({ locked, hasPin });
    }

    if (pathname === '/api/auth/logout' && method === 'POST') {
      const db = await loadState(env, url.origin, { includeCollections: false });
      if (await isAuthorizedAdmin(request, db, env)) {
        db.settings.sessionVersion = Number(db.settings.sessionVersion || 1) + 1;
        await saveState(env, db);
      }
      const secureFlag = url.protocol === 'https:' ? '; Secure' : '';
      return jsonResponse({ ok: true }, 200, {
        'Set-Cookie': `rf_auth=; Path=/; HttpOnly; SameSite=Lax${secureFlag}; Max-Age=0`
      });
    }

    if (pathname === '/api/auth/login' && method === 'POST') {
      const ip = request.headers.get('cf-connecting-ip') || 'unknown';
      const rl = await checkAuthRateLimit(env, ip);
      if (rl.blocked) {
        return jsonResponse(
          { error: 'محاولات كتير غلط — استنى 15 دقيقة وحاول تاني' },
          429,
          { 'Retry-After': String(Math.max(1, rl.retryAfterSec || 900)) }
        );
      }
      const parsed = await readJsonBody(request);
      if (!parsed.ok) return jsonResponse({ error: parsed.error }, 400);
      const { pin = '' } = parsed.data;
      const db = await loadState(env, url.origin, { includeCollections: false });
      const expectedPin = getEffectiveAdminPin(db, env);
      if (!expectedPin || timingSafeEqualStr(String(pin).trim(), expectedPin)) {
        if (rl.fails > 0) await clearAuthFailures(env, ip);
        const hadSecret = !!db.settings.sessionSecret;
        const token = await signPinToken(expectedPin || 'open', env, Number(db.settings.sessionVersion || 1), 0, db);
        if (!hadSecret && db.settings.sessionSecret) await saveState(env, db);
        const secureFlag = url.protocol === 'https:' ? '; Secure' : '';
        return jsonResponse({ ok: true }, 200, {
          'Set-Cookie': `rf_auth=${token}; Path=/; HttpOnly; SameSite=Lax${secureFlag}; Max-Age=2592000`
        });
      }
      const nextFails = await recordAuthFailure(env, ip, 900000);
      return jsonResponse({ error: `كلمة السر غير صحيحة (متبقي ${Math.max(0, 5 - nextFails)} محاولات)` }, 401);
    }

    // Meta Webhook Verification & Receiver (Supports /webhook for primary app AND /webhook/:appKey for dedicated secondary apps!)
    const whMatch = pathname.match(/^\/webhook(?:\/([a-zA-Z0-9_-]+))?$/);
    if (whMatch && method === 'GET') {
      const appKey = (whMatch[1] || 'primary').toLowerCase();
      const db = await loadState(env, url.origin, { includeCollections: false });
      const appCfg = getMetaAppByKey(db, appKey, env);
      const tokenParam = url.searchParams.get('hub.verify_token') || '';
      if (url.searchParams.get('hub.mode') === 'subscribe' && appCfg.verifyToken && timingSafeEqualStr(tokenParam, appCfg.verifyToken)) {
        return new Response(url.searchParams.get('hub.challenge') || 'OK', { status: 200 });
      }
      return new Response('Verification failed', { status: 403 });
    }

    if (whMatch && method === 'POST') {
      const appKey = (whMatch[1] || 'primary').toLowerCase();
      const budget = createInvocationBudget();
      // Fast hot-path load: reads ONLY core config (1 row read instead of 500 logs + 150 threads!)
      const db = await loadState(env, url.origin, { includeCollections: false, budget });
      const appCfg = getMetaAppByKey(db, appKey, env);
      const effectiveSecret = appCfg.appSecret || (appKey === 'primary' ? (env.META_APP_SECRET || '') : '');
      const requireSig = db.settings?.requireWebhookSignature !== false && db.settings?.mode === 'live';
      const raw = await request.text();
      if (!(await verifyMetaSignature(raw, request.headers.get('x-hub-signature-256'), effectiveSecret, requireSig))) {
        ctx.waitUntil(insertActivityLog(env, {
          id: genId('log'),
          timestamp: new Date().toISOString(),
          source: 'meta_webhook',
          username: 'Meta',
          postId: '',
          commentText: effectiveSecret
            ? `توقيع Webhook غير مطابق (${appCfg.label})`
            : `Webhook مرفوض: App Secret غير مضبوط (${appCfg.label})`,
          automationName: 'Webhook Security',
          publicReplySent: effectiveSecret ? 'Invalid x-hub-signature-256' : 'Missing Meta App Secret (fail-closed)',
          status: 'error',
          metaCode: 'SIG_403'
        }, budget));
        return jsonResponse({ error: effectiveSecret ? 'Invalid Meta signature' : 'Webhook signature required: configure Meta App Secret' }, 403);
      }
      let json = {};
      try {
        json = JSON.parse(raw || '{}');
      } catch {
        return jsonResponse({ error: 'Malformed webhook JSON' }, 400);
      }
      ctx.waitUntil((async () => {
        try {
        if (db.settings.globalPaused) {
          await recordDailyMetrics(env, { workerRequests: 1, webhookRequests: 1, d1Reads: budget.d1Reads, d1Writes: budget.d1Writes });
          return;
        }
        let mainMutated = false;
        const maxHr = Math.min(META_POLICY.privateReplyHourlyCeiling, Math.max(50, Number(db.settings.maxDmsPerHour || 700)));

        for (const entry of json.entry || []) {
          // STRICT MULTI-APP ISOLATION: Only handle accounts owned by THIS webhook's Meta App!
          const acc = db.accounts.find(a =>
            String(a.externalId) === String(entry.id)
            && String(a.metaAppKey || 'primary').toLowerCase() === appKey
          );
          if (!acc) continue;
          for (const ch of entry.changes || []) {
            const isIg = ch.field === 'comments' && ch.value;
            const isFb = ch.field === 'feed' && ch.value?.item === 'comment' && ch.value?.verb === 'add';
            if (!isIg && !isFb) continue;
            const val = ch.value;
            const commentId = isIg ? val.id : val.comment_id;
            const text = isIg ? val.text : val.message;
            const postId = isIg ? (val.media?.id || 'post_all') : (val.post_id || 'post_all');
            const username = isIg ? (val.from?.username || val.from?.id) : (val.from?.name || val.from?.id);
            const commentCreatedAt = val.created_time
              ? (typeof val.created_time === 'number' ? val.created_time * 1000 : (Date.parse(val.created_time) || Date.now()))
              : Date.now();

            // Ignore account owner's own bot comment replies (Instagram handle OR Facebook Page externalId!)
            const ownerHandle = String(acc?.handle || '').replace(/^@/, '').toLowerCase();
            if (isIg && ownerHandle && String(username || '').toLowerCase() === ownerHandle) continue;
            if (isFb && val.from?.id && String(val.from.id) === String(acc.externalId)) continue;
            if (!commentId) continue;

            // Ignore nested replies (replies to another comment / bot reply) when enabled (default ON -> 0 Meta calls & 0 queue writes!)
            // Handles BOTH official Meta parent_id AND Instagram Reels replies where Meta omits parent_id but prepends @owner or @self!
            const trimmedReplyText = String(text || '').trim().toLowerCase();
            const selfHandle = String(username || '').replace(/^@/, '').toLowerCase();
            const isIgMentionReplyToOwnerOrSelf = isIg && (
              (ownerHandle && (trimmedReplyText.startsWith(`@${ownerHandle} `) || trimmedReplyText === `@${ownerHandle}`))
              || (selfHandle && (trimmedReplyText.startsWith(`@${selfHandle} `) || trimmedReplyText === `@${selfHandle}`))
            );
            const isNestedReply = isIg
              ? (!!(val.parent_id || val.parent?.id) || isIgMentionReplyToOwnerOrSelf)
              : !!(val.parent_id && val.post_id && String(val.parent_id) !== String(val.post_id));
            if (isNestedReply && db.settings.ignoreNestedReplies !== false) {
              continue;
            }

            // ATOMIC IDEMPOTENCY: INSERT OR IGNORE in D1 event_dedup (eliminates duplicate webhook races!)
            const claimed = await claimEventDedup(env, `cmt:${commentId}`, 'comment', acc?.id || '', budget);
            if (!claimed) continue;

            const postSuffix = String(postId || '').includes('_') ? String(postId).split('_').pop() : '';
            const auto = db.automations.find(a => {
              if (!a.active) return false;
              const cfg = resolveCfg(a);
              if ((cfg.channel || 'comment') !== 'comment') return false;
              if (!isWithinScheduleWindow(cfg)) return false;
              if (acc && cfg.accountId && cfg.accountId !== acc.id) return false;
              const matchesPost = cfg.postIds.includes('post_all')
                || cfg.postIds.includes('post_next')
                || cfg.postIds.includes(postId)
                || (isFb && postSuffix && cfg.postIds.some(pid => String(pid).endsWith('_' + postSuffix)));
              if (!matchesPost) return false;
              return matchesAutomationKeywords(text, cfg, { allowAnyWhenEmpty: true });
            });
            if (!auto) {
              await insertActivityLog(env, {
                id: genId('log'),
                timestamp: new Date().toISOString(),
                source: 'meta_webhook',
                accountId: acc?.id || '',
                username: username || 'user',
                postId,
                commentText: text || '',
                automationName: 'لم يطابق أي أوتوميشن',
                publicReplySent: '-',
                status: 'ignored'
              }, budget);
              continue;
            }

            // Auto-capture Trial Reels / new Reels ONLY when a matched automation targets an unknown post (avoids wasting Meta calls on old unmatched posts!)
            if (isIg && postId && postId !== 'post_all' && acc?.accessToken && !FAILED_MEDIA_LOOKUPS.has(postId) && !db.posts.some(p => p.id === postId) && budget.canFetch(1)) {
              try {
                const ver = db.settings.graphApiVersion || 'v21.0';
                const { data: m } = await metaApiFetch(env, {
                  url: `https://graph.facebook.com/${ver}/${postId}?fields=id,caption,media_type,media_product_type,media_url,thumbnail_url,permalink,timestamp&access_token=${encodeURIComponent(acc.accessToken)}`,
                  method: 'GET',
                  accountId: acc.id,
                  metaAppKey: acc.metaAppKey || 'primary',
                  endpoint: 'IGMedia/lookup',
                  kind: 'media_lookup',
                  tokenType: acc.tokenType || 'page',
                  budget
                });
                if (m && m.id && !m.error) {
                  const type = m.media_type === 'CAROUSEL_ALBUM' ? 'carousel' : 'reel';
                  const title = String(m.caption || 'ريل إنستجرام').split('\n')[0].slice(0, 60);
                  const coverUrl = m.thumbnail_url || m.media_url || makePosterSvg(title, type.toUpperCase(), '#ec4899', '#18181b');
                  db.posts.push({ id: m.id, accountId: acc.id, title, type, caption: m.caption || '', thumbnail: '🎬', coverUrl, permalink: m.permalink || '', timestamp: m.timestamp || new Date().toISOString(), syncOrder: -1 });
                  db.posts = sortDbPostsNewestFirst(db.posts);
                  mainMutated = true;
                } else {
                  markFailedMediaLookup(postId);
                }
              } catch (lookupErr) {
                const code = Number(lookupErr?.code || 0);
                if (code === 100 || code === 803 || lookupErr?.status === 404) {
                  markFailedMediaLookup(postId);
                }
              }
            }

            // Free 30-day username cache warm-up from comment webhook (0 Meta API calls -> future Story replies/DMs already know @username!)
            if (val.from?.id && username && String(username) !== String(val.from.id)) {
              await upsertCachedMetaUser(env, acc?.id || auto.accountId, String(val.from.id), {
                username: String(username),
                name: isFb ? String(username) : ''
              }, budget);
            }

            if (postId && postId !== 'post_all' && (auto.postId === 'post_next' || (auto.postIds || []).includes('post_next'))) {
              auto.postId = postId;
              auto.postIds = [postId];
              const trigNode = auto.flow?.nodes?.find(n => n.type === 'trigger');
              if (trigNode?.data) { trigNode.data.postId = postId; trigNode.data.postIds = [postId]; }
            }

            auto.stats = auto.stats || { triggered: 0, publicReplies: 0, dmsSent: 0, buttonClicks: 0 };
            auto.stats.triggered += 1;
            mainMutated = true;

            const cfg = resolveCfg(auto);
            const vars = { username, comment: text };
            const publicReplyText = cfg.publicReply?.enabled ? renderTemplate(pickVariation(cfg.publicReply.variations), vars) : null;
            let dmPayload = null;
            if (cfg.dmFlow?.opening?.enabled) {
              dmPayload = {
                text: renderTemplate(cfg.dmFlow.opening.message, vars),
                subtitle: cfg.dmFlow.opening.subtitle ? renderTemplate(cfg.dmFlow.opening.subtitle, vars) : '',
                buttons: [{ type: 'quick_reply', label: cfg.dmFlow.opening.buttonText || 'START', payload: `START_FLOW::${auto.id}` }]
              };
            } else if (cfg.dmFlow?.followGate?.enabled && acc?.platform === 'instagram') {
              dmPayload = {
                text: renderTemplate(cfg.dmFlow.followGate.message, vars),
                subtitle: cfg.dmFlow.followGate.subtitle ? renderTemplate(cfg.dmFlow.followGate.subtitle, vars) : '',
                buttons: buildFollowGateButtons(auto, cfg, acc, 'CHECK_FOLLOW')
              };
            } else if (cfg.dmFlow?.enabled) {
              dmPayload = buildMainDm(auto, cfg, vars, db, url.origin, 'already_followed');
            }

            const targetAccId = acc?.id || auto.accountId;
            if (isInboxEnabled(db)) {
              await recordInboxRelational(env, {
                username,
                accountId: targetAccId,
                platform: acc?.platform || 'instagram',
                senderId: val.from?.id ? String(val.from.id) : '',
                from: 'user',
                text: `كومنت: ${text}`
              }, budget);
            }

            // 4-Lane Priority Queue + Extreme Spam Safety Cap (1st immediate + up to 3 repeats = 4 replies max per user/post!):
            // - Priority 1: Direct DM / Story / Button taps (handled in messaging branch)
            // - Priority 2: 1st comment from this user on this post (immediate when <95%, ahead of backfills & repeats!)
            // - Priority 3: Deferred Public Reply after DM sent at 80%+
            // - Priority 4: Repeat comments #1..#3 from SAME user on SAME post (queued LAST until calm <50% & Priorities 1-3 empty!)
            // - 5th+ spam comment from same user on same post: ignored cleanly (0 Meta calls, 0 queue writes!)
            // - Test Bypass Accounts (configured in Settings): bypass spam cap & Priority-4 deferral for repeated testing!
            const isBypassCommentUser = isTestBypassUser(db, username || '');
            let isFirstCommentOnPost = true;
            if (!isBypassCommentUser) {
              const userPostStatus = await getUserPostCommentStatus(env, targetAccId, postId, String(username || val.from?.id || ''), 4, budget);
              if (userPostStatus.exceedsCap) {
                continue;
              }
              isFirstCommentOnPost = userPostStatus.isFirst;
            }

            // Durable Queue First: INSERT OR IGNORE guarantees zero lost comments even if Worker crashes mid-delivery!
            const commentJob = {
              id: genId('q'),
              commentId,
              accountId: targetAccId,
              automationId: auto.id,
              automationName: auto.name,
              postId,
              username,
              commentText: text || '',
              commentCreatedAt,
              createdAt: Date.now(),
              publicReplyText,
              dmPayload,
              priority: isFirstCommentOnPost ? 2 : 4,
              publicReplyDone: false,
              dmDone: false,
              retries: 0
            };

            const gate = await checkRateGate(env, {
              accountId: targetAccId,
              metaAppKey: acc?.metaAppKey || 'primary',
              kind: 'private_reply',
              accountMaxPerHour: maxHr,
              tokenType: acc?.tokenType || 'page'
            }, budget);

            const canDeliverNow = isFirstCommentOnPost
              && !isInQuietHours(db.settings)
              && acc?.accessToken
              && db.settings.mode === 'live'
              && gate.allowed
              && budget.canFetch(2)
              && budget.canQuery(6);

            commentJob.nextRunAt = canDeliverNow
              ? Date.now()
              : (Date.now() + (isFirstCommentOnPost ? Math.max(30000, gate.retryAfterMs || 0) : (5 * 60 * 1000)));
            if (canDeliverNow) {
              // Atomic pre-claimed INSERT saves 1 D1 query + 1 D1 write on every real-time comment!
              commentJob.status = 'processing';
              commentJob.leaseOwner = 'webhook';
              commentJob.leaseUntil = Date.now() + 90000;
            }
            const enq = await enqueueDeliveryJob(env, commentJob, budget);

            if (enq.inserted && canDeliverNow) {
              await deliverCommentItem(env, db, commentJob, { skipJitter: false, preflightGate: gate, budget });
            }

            if (cfg.webhookNode?.data?.url && budget.canFetch(1)) {
              const safeWhUrl = validateOutboundWebhookUrl(cfg.webhookNode.data.url, url.hostname);
              if (safeWhUrl) {
                budget.useFetch(1);
                await fetch(safeWhUrl, {
                  method: 'POST',
                  redirect: 'manual',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ event: 'comment_matched', username, comment: text, automation: auto.name, timestamp: new Date().toISOString() }),
                  signal: AbortSignal.timeout(5000)
                }).catch(() => {});
              }
            }
          }

          // Handle ALL incoming Instagram / Facebook DMs (text, attachments, postbacks & quick_replies)
          for (const msgEv of entry.messaging || []) {
            if (msgEv.message?.is_echo || msgEv.postback?.is_echo || msgEv.message?.is_deleted) continue;
            if (!msgEv.message && !msgEv.postback) continue;
            const senderId = msgEv.sender?.id;
            if (!senderId || !acc?.accessToken) continue;
            if (String(senderId) === String(acc.externalId)) continue;

            const payload = msgEv.postback?.payload || msgEv.message?.quick_reply?.payload || '';
            const evMid = msgEv.postback?.mid || msgEv.message?.mid || `${acc.id}_${senderId}_${payload || (msgEv.message?.text || '').slice(0, 20)}_${Math.floor(Date.now() / 3000)}`;

            const ver = db.settings.graphApiVersion || 'v21.0';
            const inboxOn = isInboxEnabled(db);
            const contactsOn = isContactsEnabled(db);

            // 1) Normal incoming DM message OR Instagram Story Reply!
            if (!payload) {
              const storyReply = msgEv.message?.reply_to?.story || null;
              const rawText = String(msgEv.message?.text || '').trim();
              const atts = Array.isArray(msgEv.message?.attachments) ? msgEv.message.attachments : [];
              const attLabels = atts.map(a => {
                const t = String(a.type || '').toLowerCase();
                if (t === 'image') return '📷 صورة';
                if (t === 'video') return '🎥 فيديو';
                if (t === 'audio') return '🎙️ رسالة صوتية';
                if (t === 'story_mention') return '📣 إشارة في ستوري';
                if (t === 'ig_reel' || t === 'reel' || t === 'share') return '🎬 مشاركة ريل / بوست';
                if (t === 'like_heart' || t === 'sticker') return '❤️ ستيكر / رياكشن';
                return '📎 مرفق';
              });
              const combinedText = [rawText, ...attLabels].filter(Boolean).join('\n') || (storyReply ? 'تفاعل على الستوري' : '');
              if (!combinedText) continue;

              // Match Story Reply Automation (or DM Keyword Automation on regular DM) FIRST in memory (0 DB/API cost!)
              // CRITICAL: Match keywords ONLY against real user text (rawText), NEVER against synthetic attachment labels!
              let matchedMsgAuto = !db.settings.globalPaused ? db.automations.find(a => {
                if (!a.active) return false;
                const cfg = resolveCfg(a);
                if (!isWithinScheduleWindow(cfg)) return false;
                if (cfg.accountId && cfg.accountId !== acc.id) return false;
                if (storyReply) {
                  if (cfg.channel !== 'story_reply') return false;
                  const targetStory = String(cfg.storyId || 'story_all');
                  if (targetStory !== 'story_all' && String(storyReply.id || '') !== targetStory) return false;
                  return matchesAutomationKeywords(rawText, cfg, { allowAnyWhenEmpty: true });
                } else {
                  if (cfg.channel !== 'dm_keyword') return false;
                  if (cfg.triggerType === 'any') return false; // Never hijack arbitrary normal DMs unless specific keywords match
                  return matchesAutomationKeywords(rawText, cfg, { allowAnyWhenEmpty: false });
                }
              }) : null;

              // Deliver any pending chained follow-ups now that the user opened the 24-hour messaging window!
              const pendingFus = await popPendingFollowups(env, acc.id, senderId, budget);

              // ECO FAST-EXIT (BEFORE event_dedup write!): When Inbox & Contacts are OFF and NO automation or pending follow-up matched,
              // skip ALL Meta API calls AND ALL D1 writes! (0 Meta calls + 0 D1 writes on random/spam DMs!)
              if (!matchedMsgAuto && !pendingFus.length && !inboxOn && !contactsOn) {
                continue;
              }

              const claimedEv = await claimEventDedup(env, `msg:${evMid}`, 'messaging', acc.id, budget);
              if (!claimedEv) continue;

              // STORY FAST-DUPLICATE COOLDOWN (10 min per user per SAME story; bypassed only for configured test accounts!)
              // Checked BEFORE profile fetch so rapid repeat replies on the same story make 0 Meta API calls!
              if (storyReply && matchedMsgAuto) {
                let storyBypass = false;
                if (String(db.settings?.testBypassHandles || '').trim() && env?.DB) {
                  const cachedStoryUser = await getCachedMetaUser(env, acc.id, senderId, budget);
                  storyBypass = isTestBypassUser(db, cachedStoryUser?.username || '');
                }
                if (!storyBypass) {
                  const storyAllowed = await claimStoryCooldown(env, acc.id, storyReply.id || 'all', senderId, 10 * 60 * 1000, budget);
                  if (!storyAllowed) {
                    matchedMsgAuto = null;
                    if (!pendingFus.length && !inboxOn && !contactsOn) continue;
                  }
                }
              }

              // User interacted -> open/refresh Meta 24-hour messaging window!
              if (inboxOn || matchedMsgAuto || pendingFus.length) {
                await upsertCachedMetaUser(env, acc.id, senderId, { touchUserInteraction: true }, budget);
              }

              const matchedCfg = matchedMsgAuto ? resolveCfg(matchedMsgAuto) : null;
              // Story Reply already opens Meta's 24h messaging window & user consent, so live follow check is legal immediately!
              const needsLiveFollow = !!(matchedCfg?.dmFlow?.followGate?.enabled && acc.platform === 'instagram');
              const needsMetaProfile = needsLiveFollow || cfgUsesUsername(matchedCfg) || inboxOn || contactsOn;

              let profile = { username: '', name: '', isFollower: null, fromCache: true };
              if (needsMetaProfile) {
                profile = await fetchIgUserProfile(env, {
                  graphVersion: ver,
                  account: acc,
                  senderId,
                  requireLiveFollow: needsLiveFollow,
                  accountMaxPerHour: maxHr,
                  budget
                });
              } else if (env?.DB) {
                // Zero-Meta-call local cache lookup for friendly log username if already cached
                const cached = await getCachedMetaUser(env, acc.id, senderId, budget);
                if (cached) profile = { username: cached.username || '', name: cached.name || '', isFollower: cached.isFollower, fromCache: true };
              }
              const displayUser = profile.username || profile.name || `user_${String(senderId).slice(-5)}`;
              const inboxText = storyReply ? `رد على ستوري: ${combinedText}` : combinedText;

              if (inboxOn) {
                await recordInboxRelational(env, {
                  username: displayUser,
                  accountId: acc.id,
                  platform: acc.platform,
                  senderId,
                  isFollower: profile.isFollower,
                  from: 'user',
                  text: inboxText,
                  metaId: msgEv.message?.mid || null
                }, budget);
              }

              if (contactsOn) {
                const contactTags = [storyReply ? 'رد ستوري' : 'رسالة DM'];
                if (matchedCfg?.tagToAdd && !contactTags.includes(matchedCfg.tagToAdd)) contactTags.push(matchedCfg.tagToAdd);
                await upsertContactRow(env, {
                  username: displayUser,
                  name: profile.name || displayUser,
                  platform: acc.platform,
                  accountId: acc.id,
                  tags: contactTags,
                  isFollower: profile.isFollower,
                  incInteractions: 1,
                  lastComment: inboxText.slice(0, 120)
                }, budget);
              }

              for (const extra of pendingFus) {
                if (!budget.canFetch(1)) break;
                try {
                  await sendMetaPrivateReply(env, {
                    graphVersion: ver,
                    platform: acc.platform,
                    externalId: acc.externalId,
                    accessToken: acc.accessToken,
                    recipientId: senderId,
                    text: extra.text,
                    subtitle: extra.subtitle || '',
                    buttons: extra.buttons,
                    account: acc,
                    accountId: acc.id,
                    accountMaxPerHour: maxHr,
                    kind: 'dm_followup',
                    budget
                  });
                  if (inboxOn) {
                    await recordInboxRelational(env, { username: displayUser, accountId: acc.id, platform: acc.platform, senderId, from: 'bot', text: extra.text, liveSent: true }, budget);
                  }
                } catch {}
              }

              // Execute matched Story Reply / DM Keyword Automation immediately inside the open 24h window!
              if (matchedMsgAuto && matchedCfg && db.settings.mode === 'live' && !isInQuietHours(db.settings)) {
                // Respect manual human handover (paused_bot) on this thread if Inbox is enabled
                let threadPaused = false;
                if (inboxOn && env.DB && budget.canQuery(1)) {
                  try {
                    budget.useQuery(1);
                    const thrState = await env.DB.prepare(
                      `SELECT paused_bot FROM inbox_threads WHERE account_id = ? AND (sender_id = ? OR lower(username) = lower(?)) LIMIT 1`
                    ).bind(acc.id, senderId, displayUser).first();
                    threadPaused = Number(thrState?.paused_bot || 0) === 1;
                  } catch {}
                }
                if (!threadPaused) {
                  matchedMsgAuto.stats = matchedMsgAuto.stats || { triggered: 0, publicReplies: 0, dmsSent: 0, buttonClicks: 0 };
                  matchedMsgAuto.stats.triggered += 1;
                  mainMutated = true;

                  const vars = { username: profile.username || profile.name || '', comment: rawText || combinedText };
                  const isConfirmedFollower = acc.platform === 'instagram' ? (profile.isFollower === true) : true;
                  let replyDm = null;
                  let stageLabel = storyReply ? 'رد تلقائي على الستوري' : 'رد تلقائي على رسالة الخاص';

                  if (matchedCfg.dmFlow?.opening?.enabled) {
                    stageLabel = 'رسالة البداية';
                    replyDm = {
                      text: renderTemplate(matchedCfg.dmFlow.opening.message, vars),
                      subtitle: matchedCfg.dmFlow.opening.subtitle ? renderTemplate(matchedCfg.dmFlow.opening.subtitle, vars) : '',
                      buttons: [{ type: 'quick_reply', label: matchedCfg.dmFlow.opening.buttonText || 'START', payload: `START_FLOW::${matchedMsgAuto.id}` }]
                    };
                  } else if (matchedCfg.dmFlow?.followGate?.enabled && acc.platform === 'instagram') {
                    if (!isConfirmedFollower) {
                      stageLabel = 'فحص الفولو (رد ستوري)';
                      replyDm = {
                        text: renderTemplate(matchedCfg.dmFlow.followGate.message, vars),
                        subtitle: matchedCfg.dmFlow.followGate.subtitle ? renderTemplate(matchedCfg.dmFlow.followGate.subtitle, vars) : '',
                        buttons: buildFollowGateButtons(matchedMsgAuto, matchedCfg, acc, 'CHECK_FOLLOW')
                      };
                    } else {
                      stageLabel = 'متابع بالفعل ← إرسال اللينك';
                      replyDm = buildMainDm(matchedMsgAuto, matchedCfg, vars, db, url.origin, 'already_followed');
                    }
                  } else if (matchedCfg.dmFlow?.enabled) {
                    replyDm = buildMainDm(matchedMsgAuto, matchedCfg, vars, db, url.origin, 'already_followed');
                  }

                  if (replyDm && budget.canFetch(1)) {
                    try {
                      await sendMetaPrivateReply(env, {
                        graphVersion: ver,
                        platform: acc.platform,
                        externalId: acc.externalId,
                        accessToken: acc.accessToken,
                        recipientId: senderId,
                        text: replyDm.text,
                        subtitle: replyDm.subtitle || '',
                        buttons: replyDm.buttons,
                        account: acc,
                        accountId: acc.id,
                        accountMaxPerHour: maxHr,
                        kind: storyReply ? 'dm_story_reply' : 'dm_keyword_reply',
                        budget
                      });
                      matchedMsgAuto.stats.dmsSent += 1;
                      mainMutated = true;
                      if (inboxOn) {
                        await recordInboxRelational(env, { username: displayUser, accountId: acc.id, platform: acc.platform, senderId, isFollower: profile.isFollower, from: 'bot', text: replyDm.text, liveSent: true }, budget);
                      }
                      await insertActivityLog(env, {
                        id: genId('log'),
                        timestamp: new Date().toISOString(),
                        source: storyReply ? 'story_reply' : 'dm_keyword',
                        accountId: acc.id,
                        username: displayUser,
                        postId: storyReply?.id || 'story',
                        commentText: inboxText,
                        automationName: matchedMsgAuto.name,
                        publicReplySent: `✓ ${stageLabel}`,
                        status: 'success',
                        priority: 1
                      }, budget);

                      // Chained extra messages are immediately allowed because user opened the 24h window!
                      for (const extra of replyDm.extraMessages || []) {
                        if (!budget.canFetch(1)) break;
                        const waitMs = Math.min(6000, Math.max(400, (extra.delaySec || 0) * 1000));
                        await new Promise(r => setTimeout(r, waitMs));
                        try {
                          const rEx = await sendMetaPrivateReply(env, {
                            graphVersion: ver,
                            platform: acc.platform,
                            externalId: acc.externalId,
                            accessToken: acc.accessToken,
                            recipientId: senderId,
                            text: extra.text,
                            subtitle: extra.subtitle || '',
                            buttons: extra.buttons,
                            account: acc,
                            accountId: acc.id,
                            accountMaxPerHour: maxHr,
                            kind: 'dm_followup',
                            budget
                          });
                          if (inboxOn) {
                            await recordInboxRelational(env, { username: displayUser, accountId: acc.id, platform: acc.platform, senderId, from: 'bot', text: extra.text, liveSent: true }, budget);
                          }
                          if ((rEx?.usage?.maxPct || 0) >= META_POLICY.hardPausePct) break;
                        } catch {
                          break;
                        }
                      }
                    } catch (err) {
                      if (err.isRateLimit || err.transient || err.isBudgetExhausted) {
                        // Queue Story Reply / Direct DM safely into delivery_queue so ZERO story/DM replies are ever lost!
                        await enqueueDeliveryJob(env, {
                          id: genId('q'),
                          commentId: `dm:${evMid}`,
                          accountId: acc.id,
                          automationId: matchedMsgAuto.id,
                          automationName: matchedMsgAuto.name,
                          postId: storyReply?.id || 'story',
                          username: displayUser,
                          commentText: inboxText,
                          commentCreatedAt: Date.now(),
                          publicReplyText: null,
                          dmPayload: {
                            ...replyDm,
                            recipientId: senderId,
                            dmKind: storyReply ? 'dm_story_reply' : 'dm_keyword_reply',
                            source: storyReply ? 'story_reply' : 'dm_keyword',
                            stageLabel
                          },
                          priority: 1,
                          publicReplyDone: true,
                          dmDone: false,
                          retries: 0,
                          nextRunAt: Date.now() + Math.max(60000, err.retryAfterMs || 60000)
                        }, budget);
                        await insertActivityLog(env, {
                          id: genId('log'),
                          timestamp: new Date().toISOString(),
                          source: storyReply ? 'story_reply' : 'dm_keyword',
                          accountId: acc.id,
                          username: displayUser,
                          postId: storyReply?.id || 'story',
                          commentText: inboxText,
                          automationName: matchedMsgAuto.name,
                          publicReplySent: `⏳ مؤجل في الطابور (${storyReply ? 'رد ستوري' : 'رسالة خاص'}) — سيُرسل تلقائيًا عند فتح الحصة`,
                          status: 'queued',
                          metaCode: String(err.code || ''),
                          priority: 1
                        }, budget);
                      } else {
                        await handleTokenAuthFailure(env, db, acc, err, budget);
                        await insertActivityLog(env, {
                          id: genId('log'),
                          timestamp: new Date().toISOString(),
                          source: storyReply ? 'story_reply' : 'dm_keyword',
                          accountId: acc.id,
                          username: displayUser,
                          postId: storyReply?.id || 'story',
                          commentText: inboxText,
                          automationName: matchedMsgAuto.name,
                          publicReplySent: `⚠️ فشل إرسال رد الستوري: ${err.message}`,
                          status: 'error',
                          metaCode: String(err.code || '')
                        }, budget);
                      }
                    }
                  } else if (replyDm) {
                    // Subrequest budget reached in webhook -> queue Story Reply / Direct DM safely for Cron!
                    await enqueueDeliveryJob(env, {
                      id: genId('q'),
                      commentId: `dm:${evMid}`,
                      accountId: acc.id,
                      automationId: matchedMsgAuto.id,
                      automationName: matchedMsgAuto.name,
                      postId: storyReply?.id || 'story',
                      username: displayUser,
                      commentText: inboxText,
                      commentCreatedAt: Date.now(),
                      publicReplyText: null,
                      dmPayload: {
                        ...replyDm,
                        recipientId: senderId,
                        dmKind: storyReply ? 'dm_story_reply' : 'dm_keyword_reply',
                        source: storyReply ? 'story_reply' : 'dm_keyword',
                        stageLabel
                      },
                      priority: 1,
                      publicReplyDone: true,
                      dmDone: false,
                      retries: 0,
                      nextRunAt: Date.now() + 30000
                    }, budget);
                  }

                  if (matchedCfg.webhookNode?.data?.url && budget.canFetch(1)) {
                    const safeStoryWhUrl = validateOutboundWebhookUrl(matchedCfg.webhookNode.data.url, url.hostname);
                    if (safeStoryWhUrl) {
                      budget.useFetch(1);
                      await fetch(safeStoryWhUrl, {
                        method: 'POST',
                        redirect: 'manual',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ event: storyReply ? 'story_reply_matched' : 'dm_keyword_matched', username: displayUser, text: rawText || combinedText, storyId: storyReply?.id || '', automation: matchedMsgAuto.name, timestamp: new Date().toISOString() }),
                        signal: AbortSignal.timeout(5000)
                      }).catch(() => {});
                    }
                  }
                }
              }
              continue;
            }

            // User tapped a postback/quick_reply button -> claim dedup + refresh 24h interaction window
            const claimedPb = await claimEventDedup(env, `msg:${evMid}`, 'messaging', acc.id, budget);
            if (!claimedPb) continue;
            await upsertCachedMetaUser(env, acc.id, senderId, { touchUserInteraction: true }, budget);

            if (payload.startsWith('START_FLOW::') || payload.startsWith('CHECK_FOLLOW::')) {
              const autoId = payload.split('::')[1];
              const auto = db.automations.find(a => a.id === autoId);
              if (!auto) continue;
              const cfg = resolveCfg(auto);
              if (cfg.accountId && cfg.accountId !== acc.id) continue;

              const isStartTap = payload.startsWith('START_FLOW::');
              const tapBtnLabel = isStartTap ? 'START' : 'عملت فولو';

              const cachedPbUser = env?.DB ? await getCachedMetaUser(env, acc.id, senderId, budget) : null;
              const fallbackUser = cachedPbUser?.username || cachedPbUser?.name || `user_${String(senderId).slice(-5)}`;
              const isBypassPbUser = isTestBypassUser(db, cachedPbUser?.username || '');

              // INTERACTIVE BUTTON SPAM GUARD (0 Meta calls on duplicate taps! Web URL links remain unlimited!):
              // - START_FLOW: 1 tap per 24h per user per automation.
              // - CHECK_FOLLOW: permanently locked once user already received the Link DM; 15s cooldown between retries; max 4 failed attempts/24h!
              // - Test Bypass Accounts (configured in Settings): bypass all button limits for easy repeated testing!
              if (!isBypassPbUser) {
                if (isStartTap) {
                  const startAllowed = await claimButtonTapGuard(env, { accountId: acc.id, keySuffix: `start:${auto.id}`, senderId, cooldownMs: 24 * 3600 * 1000 }, budget);
                  if (!startAllowed) continue;
                } else {
                  const alreadyDone = await isButtonFlowCompleted(env, { accountId: acc.id, keySuffix: `follow_done:${auto.id}`, senderId }, budget);
                  if (alreadyDone) continue;
                  const maxFailed = Number(db.settings?.maxFailedFollowChecks ?? 4);
                  if (maxFailed > 0) {
                    const failedCnt = await getFailedFollowAttemptCount(env, { accountId: acc.id, automationId: auto.id, senderId }, budget);
                    if (failedCnt >= maxFailed) continue;
                  }
                  const retryAllowed = await claimButtonTapGuard(env, { accountId: acc.id, keySuffix: `follow_try:${auto.id}`, senderId, cooldownMs: 15000 }, budget);
                  if (!retryAllowed) continue;
                }
              }

              // Helper to safely enqueue ANY rate-limited/deferred START or CHECK_FOLLOW button tap into Priority 1!
              // Deduplicates against any already-pending/processing button job for the same user+automation so impatient re-taps NEVER pile up!
              const enqueueDeferredPostback = async (retryMs = 60000, metaCode = '') => {
                const alreadyQueued = await hasPendingDeferredPostback(env, { accountId: acc.id, automationId: auto.id, senderId }, budget);
                if (alreadyQueued) return;
                await enqueueDeliveryJob(env, {
                  id: genId('q'),
                  commentId: `dm:pb_${evMid}`,
                  accountId: acc.id,
                  automationId: auto.id,
                  automationName: auto.name,
                  postId: '',
                  username: fallbackUser,
                  commentText: `ضغط زر: ${tapBtnLabel}`,
                  commentCreatedAt: Date.now(),
                  publicReplyText: null,
                  dmPayload: {
                    recipientId: senderId,
                    dmKind: 'dm_postback',
                    source: 'meta_webhook',
                    postbackPayload: payload,
                    autoId: auto.id,
                    deferredPostback: true,
                    stageLabel: `استكمال زر ${tapBtnLabel}`
                  },
                  priority: 1,
                  publicReplyDone: true,
                  dmDone: false,
                  retries: 0,
                  nextRunAt: Date.now() + Math.max(60000, retryMs || 60000)
                }, budget);
                await insertActivityLog(env, {
                  id: genId('log'),
                  timestamp: new Date().toISOString(),
                  source: 'meta_webhook',
                  accountId: acc.id,
                  username: fallbackUser,
                  postId: '',
                  commentText: `ضغط زر: ${tapBtnLabel}`,
                  automationName: auto.name,
                  publicReplySent: `⏳ مؤجل في الطابور (أولوية 1) — سيُستكمل تلقائيًا عند فتح الحصة`,
                  status: 'queued',
                  metaCode: String(metaCode || ''),
                  priority: 1
                }, budget);
              };

              // Preflight Gate Check for Solution 4:
              // - >= 95% / Blocked: Queue immediately into Priority 1 (0 Meta calls wasted, 0 clicks lost!)
              // - 80% - 94% (DM-Priority Peak): Skip profile check on CHECK_FOLLOW -> send Link DM immediately in 1 call!
              // - < 80%: Full live follow verification as normal!
              const pbGate = await checkRateGate(env, {
                accountId: acc.id,
                metaAppKey: acc.metaAppKey || 'primary',
                kind: 'dm_postback',
                accountMaxPerHour: maxHr,
                tokenType: acc.tokenType || 'page'
              }, budget);

              if (!pbGate.allowed || !budget.canFetch(1)) {
                await enqueueDeferredPostback(pbGate.retryAfterMs || 60000, 'GATED');
                continue;
              }

              // Live Follow Check is ALWAYS enforced whenever Follow Gate is enabled — even at 80%-94% pressure!
              // (At >=95% / Blocked, pbGate queues safely into Priority 1 above so zero clicks are lost!)
              const skipNonEssentialProfileAtPeak = Number(pbGate.worstPct || 0) >= META_POLICY.throttlePct;
              const needsLiveFollow = !!(cfg.dmFlow?.followGate?.enabled && acc.platform === 'instagram');
              const needsMetaProfile = needsLiveFollow || (!skipNonEssentialProfileAtPeak && (cfgUsesUsername(cfg) || inboxOn || contactsOn));
              let profile = {
                username: cachedPbUser?.username || '',
                name: cachedPbUser?.name || '',
                isFollower: cachedPbUser?.isFollower ?? null,
                fromCache: true,
                rateLimited: false
              };
              if (needsMetaProfile) {
                profile = await fetchIgUserProfile(env, {
                  graphVersion: ver,
                  account: acc,
                  senderId,
                  requireLiveFollow: needsLiveFollow,
                  accountMaxPerHour: maxHr,
                  budget
                });
                if (profile.authError) {
                  await handleTokenAuthFailure(env, db, acc, profile.authError, budget);
                }
                // If Meta rate-limited the live follow check -> queue cleanly in Priority 1 instead of falsely claiming "not following"!
                if (profile.rateLimited) {
                  await enqueueDeferredPostback(60000, 'RATE_LIMIT');
                  continue;
                }
              }
              const vars = { username: profile.username || profile.name || '', comment: '' };
              const displayUser = profile.username || profile.name || `user_${String(senderId).slice(-5)}`;
              const isConfirmedFollower = acc.platform === 'instagram'
                ? (profile.isFollower === true)
                : true;

              const tapTitle = msgEv.postback?.title || msgEv.message?.text || tapBtnLabel;
              if (inboxOn) {
                await recordInboxRelational(env, {
                  username: displayUser,
                  accountId: acc.id,
                  platform: acc.platform,
                  senderId,
                  isFollower: profile.isFollower,
                  from: 'user',
                  text: `زر: ${tapTitle}`,
                  metaId: msgEv.postback?.mid || msgEv.message?.mid || null
                }, budget);
              }

              let nextDm = null;
              let stageLabel = 'إرسال اللينك';
              if (isStartTap && cfg.dmFlow?.followGate?.enabled) {
                if (!isConfirmedFollower) {
                  stageLabel = 'طلب الفولو';
                  nextDm = {
                    text: renderTemplate(cfg.dmFlow.followGate.message, vars),
                    subtitle: cfg.dmFlow.followGate.subtitle ? renderTemplate(cfg.dmFlow.followGate.subtitle, vars) : '',
                    buttons: buildFollowGateButtons(auto, cfg, acc, 'CHECK_FOLLOW')
                  };
                } else {
                  stageLabel = 'متابع من الأول ← إرسال اللينك';
                  nextDm = buildMainDm(auto, cfg, vars, db, url.origin, 'already_followed');
                }
              } else if (!isStartTap && cfg.dmFlow?.followGate?.enabled && !isConfirmedFollower) {
                if (profile.isFollower === false && !isBypassPbUser && !isTestBypassUser(db, profile.username || '')) {
                  await recordFailedFollowAttempt(env, { accountId: acc.id, automationId: auto.id, senderId }, budget);
                }
                stageLabel = 'لسه مش عامل فولو';
                nextDm = {
                  text: renderTemplate(cfg.dmFlow.followGate.notFollowingMessage || 'لسه مش عامل فولو، اعمل فولو وارجع تاني 🫡', vars),
                  subtitle: cfg.dmFlow.followGate.notFollowingSubtitle ? renderTemplate(cfg.dmFlow.followGate.notFollowingSubtitle, vars) : '',
                  buttons: buildFollowGateButtons(auto, cfg, acc, 'CHECK_FOLLOW')
                };
              } else {
                const branchUsed = (isStartTap || !cfg.dmFlow?.followGate?.enabled) ? 'already_followed' : 'followed';
                stageLabel = branchUsed === 'already_followed' ? 'إرسال اللينك (متابع / بدون فولو)' : 'تأكيد الفولو الجديد ← إرسال اللينك';
                nextDm = buildMainDm(auto, cfg, vars, db, url.origin, branchUsed);
              }

              if (nextDm) {
                try {
                  await sendMetaPrivateReply(env, {
                    graphVersion: ver,
                    platform: acc.platform,
                    externalId: acc.externalId,
                    accessToken: acc.accessToken,
                    recipientId: senderId,
                    text: nextDm.text,
                    subtitle: nextDm.subtitle || '',
                    buttons: nextDm.buttons,
                    account: acc,
                    accountId: acc.id,
                    accountMaxPerHour: maxHr,
                    kind: 'dm_postback',
                    bypassGate: true,
                    budget
                  });
                  mainMutated = true;
                  // Lock CHECK_FOLLOW permanently once the user actually received the final Link DM (except configured test accounts!)
                  const deliveredFinalLink = (!cfg.dmFlow?.followGate?.enabled) || isConfirmedFollower;
                  if (deliveredFinalLink && !isBypassPbUser && !isTestBypassUser(db, profile.username || '')) {
                    await markButtonFlowCompleted(env, { accountId: acc.id, keySuffix: `follow_done:${auto.id}`, senderId }, budget);
                  }
                  if (inboxOn) {
                    await recordInboxRelational(env, { username: displayUser, accountId: acc.id, platform: acc.platform, senderId, isFollower: profile.isFollower, from: 'bot', text: nextDm.text, liveSent: true }, budget);
                  }
                  await insertActivityLog(env, {
                    id: genId('log'),
                    timestamp: new Date().toISOString(),
                    source: 'meta_webhook',
                    accountId: acc.id,
                    username: displayUser,
                    postId: '',
                    commentText: `ضغط زر: ${tapBtnLabel}`,
                    automationName: auto.name,
                    publicReplySent: `✓ ${stageLabel}`,
                    status: 'success',
                    priority: 1
                  }, budget);

                  // User JUST interacted inside DM -> 24-hour window is officially OPEN, so chained DMs are policy-compliant!
                  for (const extra of nextDm.extraMessages || []) {
                    if (!budget.canFetch(1)) break;
                    const waitMs = Math.min(6000, Math.max(400, (extra.delaySec || 0) * 1000));
                    await new Promise(r => setTimeout(r, waitMs));
                    try {
                      await sendMetaPrivateReply(env, {
                        graphVersion: ver,
                        platform: acc.platform,
                        externalId: acc.externalId,
                        accessToken: acc.accessToken,
                        recipientId: senderId,
                        text: extra.text,
                        subtitle: extra.subtitle || '',
                        buttons: extra.buttons,
                        account: acc,
                        accountId: acc.id,
                        accountMaxPerHour: maxHr,
                        kind: 'dm_followup',
                        budget
                      });
                      if (inboxOn) {
                        await recordInboxRelational(env, { username: displayUser, accountId: acc.id, platform: acc.platform, senderId, from: 'bot', text: extra.text, liveSent: true }, budget);
                      }
                    } catch {}
                  }
                } catch (err) {
                  if (err.isRateLimit || err.transient || err.isBudgetExhausted) {
                    await enqueueDeferredPostback(err.retryAfterMs || 60000, err.code || '');
                  } else {
                    await handleTokenAuthFailure(env, db, acc, err, budget);
                    await insertActivityLog(env, {
                      id: genId('log'),
                      timestamp: new Date().toISOString(),
                      source: 'meta_webhook',
                      accountId: acc.id,
                      username: displayUser,
                      postId: '',
                      commentText: `ضغط زر: ${tapBtnLabel}`,
                      automationName: auto.name,
                      publicReplySent: `⚠️ فشل إرسال رد الزر: ${err.message}`,
                      status: 'error',
                      metaCode: String(err.code || '')
                    }, budget);
                  }
                }
              }
            } else if (payload.startsWith('QR::') || payload.startsWith('QUICK_REPLY::')) {
              const [, autoId, btnId] = payload.split('::');
              const auto = db.automations.find(a => a.id === autoId);
              if (!auto) continue;
              const cfg = resolveCfg(auto);
              if (cfg.accountId && cfg.accountId !== acc.id) continue;
              // Guard quick-reply button against duplicate/spam taps (1 tap per 24h per user per button; bypassed for test accounts!)
              let qrBypass = false;
              if (String(db.settings?.testBypassHandles || '').trim() && env?.DB) {
                const cachedQrUser = await getCachedMetaUser(env, acc.id, senderId, budget);
                qrBypass = isTestBypassUser(db, cachedQrUser?.username || '');
              }
              if (!qrBypass) {
                const qrAllowed = await claimButtonTapGuard(env, { accountId: acc.id, keySuffix: `qr:${auto.id}:${btnId || 'btn'}`, senderId, cooldownMs: 24 * 3600 * 1000 }, budget);
                if (!qrAllowed) continue;
              }
              const btn = (cfg.dmFlow?.buttons || []).find(b => b.id === btnId);
              if (btn?.followUpMessage) {
                const needQrProf = /\{username\}/i.test(String(btn.followUpMessage || '')) || inboxOn || contactsOn;
                let profile = { username: '', name: '', isFollower: null };
                if (needQrProf) {
                  profile = await fetchIgUserProfile(env, {
                    graphVersion: ver,
                    account: acc,
                    senderId,
                    requireLiveFollow: false,
                    accountMaxPerHour: maxHr,
                    budget
                  });
                } else if (env?.DB) {
                  const cached = await getCachedMetaUser(env, acc.id, senderId, budget);
                  if (cached) profile = { username: cached.username || '', name: cached.name || '', isFollower: cached.isFollower };
                }
                const displayUser = profile.username || profile.name || `user_${String(senderId).slice(-5)}`;
                const vars = { username: profile.username || profile.name || '', comment: '' };
                const fuText = renderTemplate(btn.followUpMessage, vars);
                if (inboxOn) {
                  await recordInboxRelational(env, { username: displayUser, accountId: acc.id, platform: acc.platform, senderId, isFollower: profile.isFollower, from: 'user', text: `زر: ${btn.label || msgEv.message?.text || 'رد سريع'}` }, budget);
                }
                await sendMetaPrivateReply(env, {
                  graphVersion: ver,
                  platform: acc.platform,
                  externalId: acc.externalId,
                  accessToken: acc.accessToken,
                  recipientId: senderId,
                  text: fuText,
                  buttons: [],
                  account: acc,
                  accountId: acc.id,
                  accountMaxPerHour: maxHr,
                  kind: 'dm_followup',
                  budget
                }).catch(() => {});
                if (inboxOn) {
                  await recordInboxRelational(env, { username: displayUser, accountId: acc.id, platform: acc.platform, senderId, from: 'bot', text: fuText, liveSent: true }, budget);
                }
              }
            }
          }
        }
        if (mainMutated) {
          db.dailyRequests.count += 1;
          await saveState(env, db, budget);
        }
        await recordDailyMetrics(env, {
          workerRequests: 1,
          webhookRequests: 1,
          d1Reads: budget.d1Reads,
          d1Writes: budget.d1Writes,
          metaCalls: budget.metaCalls,
          metaPrivateReplies: budget.metaPrivateReplies,
          metaCommentReplies: budget.metaCommentReplies,
          metaProfileCalls: budget.metaProfileCalls,
          metaErrors: budget.metaErrors,
          metaRateLimits: budget.metaRateLimits
        });
        } catch (whErr) {
          console.error(JSON.stringify({ event: 'webhook_processing_error', appKey, error: String(whErr?.message || whErr) }));
        }
      })());
      return jsonResponse({ received: true });
    }

    // Meta OAuth (Supports Multi-Meta-App via ?appKey=primary|gaming + CSRF state nonce protection!)
    if (pathname === '/auth/meta/start' && method === 'GET') {
      const db = await loadState(env, url.origin, { includeCollections: false });
      if (!(await isAuthorizedAdmin(request, db, env))) {
        return jsonResponse({ error: 'غير مصرح — سجل دخول لوحة التحكم أولاً' }, 401);
      }
      const platform = url.searchParams.get('platform') || 'instagram';
      const appKey = (url.searchParams.get('appKey') || 'primary').toLowerCase();
      const appCfg = getMetaAppByKey(db, appKey);
      if (!appCfg.appId) return jsonResponse({ error: `Configure Meta App ID for ${appKey} first` }, 400);
      const redirectUri = `${(db.settings.publicBaseUrl || url.origin).replace(/\/$/, '')}/auth/meta/callback`;
      const scopes = platform === 'facebook'
        ? 'pages_show_list,pages_read_engagement,pages_manage_engagement,pages_manage_metadata,pages_messaging,business_management'
        : 'instagram_basic,instagram_manage_comments,instagram_manage_messages,pages_show_list,pages_read_engagement,pages_manage_engagement,pages_manage_metadata,pages_messaging,business_management';
      const nonceBytes = new Uint8Array(16);
      crypto.getRandomValues(nonceBytes);
      const nonce = Array.from(nonceBytes).map(b => b.toString(16).padStart(2, '0')).join('');
      const stateVal = `${platform}|${appKey}|${nonce}`;
      const secureFlag = url.protocol === 'https:' ? '; Secure' : '';
      const oauthUrl = `https://www.facebook.com/${db.settings.graphApiVersion || 'v21.0'}/dialog/oauth?client_id=${encodeURIComponent(appCfg.appId)}&redirect_uri=${encodeURIComponent(redirectUri)}&scope=${encodeURIComponent(scopes)}&state=${encodeURIComponent(stateVal)}&auth_type=rerequest&response_type=code`;
      return new Response(null, {
        status: 302,
        headers: {
          Location: oauthUrl,
          'Set-Cookie': `rf_oauth_nonce=${nonce}; Path=/auth/meta/callback; HttpOnly; SameSite=Lax${secureFlag}; Max-Age=600`
        }
      });
    }

    if (pathname === '/auth/meta/callback' && method === 'GET') {
      const db = await loadState(env, url.origin, { includeCollections: false });
      if (!(await isAuthorizedAdmin(request, db, env))) {
        return Response.redirect(`${url.origin}/?auth=locked`, 302);
      }
      const code = url.searchParams.get('code');
      const rawState = String(url.searchParams.get('state') || '');
      const [platform = 'instagram', appKey = 'primary', stateNonce = ''] = rawState.split('|');
      const cookieHdr = request.headers.get('cookie') || '';
      const cookieNonceMatch = cookieHdr.match(/rf_oauth_nonce=([a-f0-9]+)/);
      const cookieNonce = cookieNonceMatch ? cookieNonceMatch[1] : '';
      const secureFlag = url.protocol === 'https:' ? '; Secure' : '';
      const clearNonceCookie = `rf_oauth_nonce=; Path=/auth/meta/callback; HttpOnly; SameSite=Lax${secureFlag}; Max-Age=0`;
      if (!stateNonce || !cookieNonce || !timingSafeEqualStr(stateNonce, cookieNonce)) {
        return new Response(null, {
          status: 302,
          headers: {
            Location: `${url.origin}/?auth=error&msg=${encodeURIComponent('Invalid OAuth state (CSRF check failed)')}`,
            'Set-Cookie': clearNonceCookie
          }
        });
      }
      const appCfg = getMetaAppByKey(db, appKey, env);
      const redirectClearNonce = (loc) => new Response(null, {
        status: 302,
        headers: { Location: loc, 'Set-Cookie': clearNonceCookie }
      });
      const redirectUri = `${(db.settings.publicBaseUrl || url.origin).replace(/\/$/, '')}/auth/meta/callback`;
      if (!code || !appCfg.appId || !appCfg.appSecret) return redirectClearNonce(`${url.origin}/?auth=error`);
      try {
        const ver = db.settings.graphApiVersion || 'v21.0';
        const sRes = await fetch(`https://graph.facebook.com/${ver}/oauth/access_token?client_id=${encodeURIComponent(appCfg.appId)}&redirect_uri=${encodeURIComponent(redirectUri)}&client_secret=${encodeURIComponent(appCfg.appSecret)}&code=${encodeURIComponent(code)}`);
        const sData = await sRes.json();
        if (!sData.access_token) throw new Error(sData.error?.message || 'OAuth failed');
        let userToken = sData.access_token;
        try {
          const lRes = await fetch(`https://graph.facebook.com/${ver}/oauth/access_token?grant_type=fb_exchange_token&client_id=${encodeURIComponent(appCfg.appId)}&client_secret=${encodeURIComponent(appCfg.appSecret)}&fb_exchange_token=${encodeURIComponent(userToken)}`);
          const lData = await lRes.json();
          if (lData.access_token) userToken = lData.access_token;
        } catch {}
        const pagesMap = new Map();
        const igMap = new Map();

        const addPage = (p) => {
          if (p && p.id && !pagesMap.has(p.id)) pagesMap.set(p.id, p);
        };

        // 1. Standard /me/accounts
        const pRes = await fetch(`https://graph.facebook.com/${ver}/me/accounts?fields=id,name,access_token,instagram_business_account{id,username,name}&limit=100&access_token=${encodeURIComponent(userToken)}`);
        const pJson = await pRes.json();
        if (pJson.error) throw new Error(pJson.error.message || 'Meta /me/accounts error');
        for (const page of pJson.data || []) addPage(page);

        // 2. Business Portfolio pages
        try {
          const bRes = await fetch(`https://graph.facebook.com/${ver}/me/businesses?fields=id,name,owned_pages{id,name,access_token,instagram_business_account{id,username,name}},client_pages{id,name,access_token,instagram_business_account{id,username,name}}&limit=50&access_token=${encodeURIComponent(userToken)}`);
          const bJson = await bRes.json();
          for (const biz of bJson.data || []) {
            for (const p of biz.owned_pages?.data || []) addPage(p);
            for (const p of biz.client_pages?.data || []) addPage(p);
          }
        } catch {}

        // 3. Granular-scopes fallback via /debug_token using THIS Meta App's credentials
        try {
          const appTok = `${appCfg.appId}|${appCfg.appSecret}`;
          const dRes = await fetch(`https://graph.facebook.com/${ver}/debug_token?input_token=${encodeURIComponent(userToken)}&access_token=${encodeURIComponent(appTok)}`);
          const dJson = await dRes.json();
          const gScopes = dJson.data?.granular_scopes || [];
          const pageIds = new Set();
          const igIds = new Set();
          for (const gs of gScopes) {
            if (['pages_show_list', 'pages_read_engagement', 'pages_messaging'].includes(gs.scope)) {
              (gs.target_ids || []).forEach(id => pageIds.add(String(id)));
            }
            if (['instagram_basic', 'instagram_manage_comments', 'instagram_manage_messages'].includes(gs.scope)) {
              (gs.target_ids || []).forEach(id => igIds.add(String(id)));
            }
          }
          for (const pid of pageIds) {
            if (!pagesMap.has(pid)) {
              try {
                const oneRes = await fetch(`https://graph.facebook.com/${ver}/${pid}?fields=id,name,access_token,instagram_business_account{id,username,name}&access_token=${encodeURIComponent(userToken)}`);
                const one = await oneRes.json();
                if (one && one.id && !one.error) addPage(one);
              } catch {}
            }
          }
          for (const igid of igIds) {
            try {
              const igRes = await fetch(`https://graph.facebook.com/${ver}/${igid}?fields=id,username,name&access_token=${encodeURIComponent(userToken)}`);
              const igObj = await igRes.json();
              if (igObj && igObj.id && !igObj.error) igMap.set(String(igObj.id), { ...igObj, token: userToken, tokenType: 'user' });
            } catch {}
          }
        } catch {}

        const now = new Date().toISOString();
        let pagesFound = 0;
        let igFound = 0;

        for (const page of pagesMap.values()) {
          pagesFound += 1;
          const hasPageToken = !!page.access_token;
          const pToken = page.access_token || userToken;
          const pTokenType = hasPageToken ? 'page' : 'user';
          const exFb = db.accounts.find(a => a.externalId === page.id || (a.platform === 'facebook' && a.connectedVia === 'simulator' && a.name === page.name));
          // CRITICAL: If user intentionally unchecked this Page for THIS app (so Meta returned NO page.access_token),
          // NEVER overwrite an existing Page token belonging to another Meta App!
          if (!hasPageToken && exFb && exFb.accessToken && exFb.tokenType === 'page' && String(exFb.metaAppKey || 'primary').toLowerCase() !== appKey) {
            continue;
          }
          let ig = page.instagram_business_account || null;
          if (!ig) {
            try {
              const fbRes = await fetch(`https://graph.facebook.com/${ver}/${page.id}?fields=connected_instagram_account{id,username,name}&access_token=${encodeURIComponent(pToken)}`);
              const fbData = await fbRes.json();
              if (fbData.connected_instagram_account) ig = fbData.connected_instagram_account;
            } catch {}
          }

          // If this Page was previously subscribed under a DIFFERENT Meta App, unsubscribe the old app first to avoid duplicate webhooks!
          if (exFb && exFb.accessToken && String(exFb.metaAppKey || 'primary').toLowerCase() !== appKey) {
            try {
              await fetch(`https://graph.facebook.com/${ver}/${page.id}/subscribed_apps?access_token=${encodeURIComponent(exFb.accessToken)}`, { method: 'DELETE' });
            } catch {}
          }

          let subOk = false;
          let subErr = '';
          if (page.access_token) {
            try {
              const subRes = await fetch(`https://graph.facebook.com/${ver}/${page.id}/subscribed_apps?subscribed_fields=feed,messages,messaging_postbacks&access_token=${encodeURIComponent(page.access_token)}`, { method: 'POST' });
              const subJson = await subRes.json();
              if (subJson.success) subOk = true;
              else subErr = subJson.error?.message || 'Subscribe failed';
            } catch (e) { subErr = e.message; }
          }

          if (exFb) {
            exFb.externalId = page.id;
            exFb.accessToken = pToken;
            exFb.tokenType = pTokenType;
            exFb.metaAppKey = appKey;
            exFb.metaAppId = appCfg.appId;
            exFb.connectedVia = 'oauth';
            exFb.name = page.name;
            exFb.handle = page.name;
            exFb.webhookSubscribed = subOk;
            exFb.webhookError = subErr;
            await clearTokenAlert(env, exFb.id);
          } else {
            db.accounts.push({ id: genId('acc_fb'), platform: 'facebook', name: page.name, handle: page.name, externalId: page.id, accessToken: pToken, tokenType: pTokenType, metaAppKey: appKey, metaAppId: appCfg.appId, connectedVia: 'oauth', webhookSubscribed: subOk, webhookError: subErr, active: true, createdAt: now });
          }
          if (ig && ig.id) {
            igMap.set(String(ig.id), { ...ig, token: pToken, tokenType: pTokenType, pageId: page.id, webhookSubscribed: subOk, webhookError: subErr });
          }
        }

        for (const ig of igMap.values()) {
          igFound += 1;
          const igHandle = '@' + String(ig.username || ig.id).replace(/^@/, '');
          const ex = db.accounts.find(a => a.externalId === String(ig.id) || (a.platform === 'instagram' && String(a.handle || '').toLowerCase() === igHandle.toLowerCase()));
          if (ex) {
            ex.externalId = String(ig.id);
            ex.accessToken = ig.token || userToken;
            ex.tokenType = ig.tokenType || (ig.pageId ? 'page' : 'user');
            ex.metaAppKey = appKey;
            ex.metaAppId = appCfg.appId;
            ex.pageId = ig.pageId || ex.pageId || '';
            ex.connectedVia = 'oauth';
            ex.webhookSubscribed = !!ig.webhookSubscribed;
            ex.webhookError = ig.webhookError || '';
            ex.name = ig.name || ig.username || ex.name;
            ex.handle = igHandle;
            await clearTokenAlert(env, ex.id);
          } else {
            db.accounts.push({ id: genId('acc_ig'), platform: 'instagram', name: ig.name || ig.username || igHandle, handle: igHandle, externalId: String(ig.id), pageId: ig.pageId || '', accessToken: ig.token || userToken, tokenType: ig.tokenType || (ig.pageId ? 'page' : 'user'), metaAppKey: appKey, metaAppId: appCfg.appId, preferredDmTemplate: 'generic', connectedVia: 'oauth', webhookSubscribed: !!ig.webhookSubscribed, webhookError: ig.webhookError || '', active: true, createdAt: now });
          }
        }
        db.settings.mode = 'live';
        await saveState(env, db);
        return redirectClearNonce(`${url.origin}/?auth=success&app=${encodeURIComponent(appKey)}&pages=${pagesFound}&ig=${igFound}`);
      } catch (err) {
        return redirectClearNonce(`${url.origin}/?auth=error&msg=${encodeURIComponent(err.message)}`);
      }
    }

    // --- PROTECTED API ROUTES (Checked against Admin PIN if configured) ---
    if (pathname.startsWith('/api/')) {
      try {
      const budget = createInvocationBudget();
      const needsCollections = pathname === '/api/state' || pathname === '/api/backup' || pathname === '/api/contacts/export.csv' || pathname === '/api/contacts/sync-from-inbox' || pathname.startsWith('/api/simulate/');
      const forceCollections = pathname === '/api/backup' || pathname === '/api/contacts/export.csv' || pathname === '/api/contacts/sync-from-inbox' || pathname.startsWith('/api/simulate/');
      const db = await loadState(env, url.origin, { includeCollections: needsCollections, forceCollections, budget });
      if (!(await isAuthorizedAdmin(request, db, env))) {
        return jsonResponse({ error: 'مطلوب إدخال كلمة سر لوحة التحكم', locked: true }, 401);
      }
      ctx.waitUntil(recordDailyMetrics(env, { workerRequests: 1, d1Reads: budget.d1Reads, d1Writes: budget.d1Writes }));

      // Authenticated Diagnostics Endpoint (Full operational telemetry, D1 ping, DLQ & Webhook Security Readiness)
      if (pathname === '/api/diagnostics' && method === 'GET') {
        const t0 = Date.now();
        const qSummary = await getQueueSummary(env, budget);
        let tableCounts = null;
        let d1LatencyMs = null;
        if (env.DB) {
          try {
            const tc = await env.DB.prepare(
              `SELECT
                 (SELECT COUNT(*) FROM inbox_threads) AS inbox,
                 (SELECT COUNT(*) FROM inbox_messages) AS messages,
                 (SELECT COUNT(*) FROM contacts_tbl) AS contacts,
                 (SELECT COUNT(*) FROM activity_logs) AS logs,
                 (SELECT COUNT(*) FROM event_dedup) AS dedup,
                 (SELECT COUNT(*) FROM meta_user_cache) AS userCache,
                 (SELECT COUNT(*) FROM delivery_queue WHERE status IN ('failed','expired')) AS dlqCount`
            ).first();
            d1LatencyMs = Date.now() - t0;
            tableCounts = tc || null;
          } catch {}
        }
        const rawAlerts = await getTokenAlerts(env, budget);
        const liveAccIds = new Set((db.accounts || []).map(a => a.id));
        const tokenAlerts = Object.values(rawAlerts || {}).filter(al => liveAccIds.has(al.accountId));
        const primarySecretReady = !!(db.settings?.appSecret || env.META_APP_SECRET);
        const secondaryAppsReadiness = (db.settings?.metaApps || [])
          .filter(m => m?.key && m.key !== 'primary')
          .map(m => ({ key: m.key, label: m.label || m.key, hasSecret: !!m.appSecret }));
        return jsonResponse({
          ok: true,
          runtime: env.DB ? 'cloudflare-workers-d1-relational' : 'cloudflare-workers-kv',
          dailyWriteQuota: env.DB ? 100000 : 1000,
          cronInterval: '2m',
          relational: !!env.DB,
          d1LatencyMs,
          pinProtected: !!getEffectiveAdminPin(db, env),
          requireWebhookSignature: db.settings?.requireWebhookSignature !== false,
          timezone: db.settings?.timezone || 'Africa/Cairo',
          webhookReadiness: { primary: primarySecretReady, secondary: secondaryAppsReadiness },
          queue: qSummary,
          counts: {
            accounts: (db.accounts || []).length,
            automations: (db.automations || []).length,
            ...(tableCounts || {})
          },
          tokenAlertsCount: tokenAlerts.length
        });
      }

      // Real Analytics Rollup API (7d/14d/30d D1 activity & metrics breakdown)
      if (pathname === '/api/analytics' && method === 'GET') {
        const days = Math.min(90, Math.max(1, Number(url.searchParams.get('days') || 14)));
        const summary = await getAnalyticsSummary(env, days, budget);
        return jsonResponse({ ok: true, rangeDays: days, ...summary });
      }

      // Dead-Letter Queue (DLQ) Inspection, Retry & Clear
      if (pathname === '/api/queue/failed' && method === 'GET') {
        const limit = Number(url.searchParams.get('limit') || 50);
        const items = await listFailedDeliveryJobs(env, limit, budget);
        return jsonResponse({ ok: true, items, total: items.length });
      }
      if (pathname === '/api/queue/failed' && method === 'DELETE') {
        const deleted = await clearFailedDeliveryJobs(env, budget);
        return jsonResponse({ ok: true, deleted });
      }
      const dlqRetryMatch = pathname.match(/^\/api\/queue\/([^/]+)\/retry$/);
      if (dlqRetryMatch && method === 'POST') {
        const retried = await retryFailedDeliveryJob(env, dlqRetryMatch[1], budget);
        if (!retried) return jsonResponse({ error: 'Job not found or not failed' }, 404);
        return jsonResponse({ ok: true, id: dlqRetryMatch[1], status: 'pending' });
      }

      // Single-Automation Template Export / Import
      const autoExportMatch = pathname.match(/^\/api\/automations\/([^/]+)\/export$/);
      if (autoExportMatch && method === 'GET') {
        const auto = (db.automations || []).find(a => a.id === autoExportMatch[1]);
        if (!auto) return jsonResponse({ error: 'Automation not found' }, 404);
        const cleanTemplate = {
          schemaVersion: 1,
          exportedAt: new Date().toISOString(),
          name: auto.name,
          folder: auto.folder || 'عام',
          triggerType: auto.triggerType || 'any',
          matchMode: auto.matchMode || 'contains',
          keywords: auto.keywords || [],
          excludeKeywords: auto.excludeKeywords || [],
          publicReply: auto.publicReply || { enabled: false, variations: [] },
          dmFlow: auto.dmFlow || {},
          flow: auto.flow ? {
            nodes: (auto.flow.nodes || []).map(n => n.type === 'trigger'
              ? { ...n, data: { ...n.data, accountId: '', postId: 'post_all', postIds: ['post_all'], storyId: 'story_all' } }
              : n),
            edges: auto.flow.edges || []
          } : null
        };
        return jsonResponse(cleanTemplate);
      }
      if (pathname === '/api/automations/import' && method === 'POST') {
        const parsed = await readJsonBody(request);
        if (!parsed.ok) return jsonResponse({ error: parsed.error }, 400);
        const tpl = parsed.data;
        if (!tpl.name || (tpl.flow && (!Array.isArray(tpl.flow.nodes) || !Array.isArray(tpl.flow.edges)))) {
          return jsonResponse({ error: 'قالب الأوتوميشن غير صالح' }, 400);
        }
        const nowIso = new Date().toISOString();
        const defaultAccId = db.accounts[0]?.id || 'acc_ig_demo';
        const importedFlow = tpl.flow ? {
          nodes: tpl.flow.nodes.map(n => n.type === 'trigger'
            ? { ...n, data: { ...n.data, accountId: n.data?.accountId || defaultAccId, postId: n.data?.postId || 'post_all', postIds: Array.isArray(n.data?.postIds) && n.data.postIds.length ? n.data.postIds : ['post_all'] } }
            : n),
          edges: tpl.flow.edges
        } : null;
        const created = {
          id: genId('auto'),
          accountId: defaultAccId,
          folder: String(tpl.folder || 'عام').slice(0, 60),
          pinned: false,
          name: String(tpl.name).trim().slice(0, 120),
          active: false, // Imported templates start paused until user picks Reel/Account
          postId: 'post_all',
          postIds: ['post_all'],
          triggerType: tpl.triggerType || 'any',
          matchMode: tpl.matchMode || 'contains',
          keywords: Array.isArray(tpl.keywords) ? tpl.keywords : [],
          excludeKeywords: Array.isArray(tpl.excludeKeywords) ? tpl.excludeKeywords : [],
          publicReply: tpl.publicReply || { enabled: false, variations: [] },
          dmFlow: tpl.dmFlow || { enabled: true, message: '', buttons: [] },
          flow: importedFlow,
          versions: [],
          stats: { triggered: 0, publicReplies: 0, dmsSent: 0, buttonClicks: 0, spark: [0, 0, 0, 0, 0, 0, 0] },
          createdAt: nowIso,
          updatedAt: nowIso
        };
        if (!created.flow) created.flow = buildFlowFromAutomation(created);
        db.automations.unshift(created);
        await saveState(env, db, budget);
        return jsonResponse(created, 201);
      }

      // Live Usage & Limits Dashboard Telemetry (ZERO secrets exposed!)
      if (pathname === '/api/usage' && method === 'GET') {
        const report = await buildUsageAndLimitsReport(env, db, budget);
        const rawAlerts = await getTokenAlerts(env, budget);
        const liveAccIds = new Set((db.accounts || []).map(a => a.id));
        const tokenAlerts = Object.values(rawAlerts || {}).filter(al => liveAccIds.has(al.accountId));
        return jsonResponse({ ...report, tokenAlerts });
      }

      // Register / Update a Secondary Meta App (e.g. 'gaming' so Movies & Gaming have separate 200/hr Meta App quotas!)
      if (pathname === '/api/meta-apps' && method === 'POST') {
        const body = await request.json();
        const key = String(body.key || 'gaming').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '');
        if (!key || key === 'primary') return jsonResponse({ error: 'استخدم مفتاح مختلف عن primary (مثلاً: gaming)' }, 400);
        const appId = String(body.appId || '').trim();
        const label = String(body.label || key).trim();
        const verifyToken = String(body.verifyToken || `replyflow_${key}_2026`).trim();
        if (!appId) return jsonResponse({ error: 'أدخل Meta App ID' }, 400);
        db.settings.metaApps = Array.isArray(db.settings.metaApps) ? db.settings.metaApps : [];
        const idx = db.settings.metaApps.findIndex(a => a.key === key);
        const existingSecret = idx >= 0 ? (db.settings.metaApps[idx].appSecret || '') : '';
        const appSecret = String(body.appSecret || '').trim() || existingSecret;
        if (!appSecret) return jsonResponse({ error: 'أدخل Meta App Secret' }, 400);
        const entry = { key, label, appId, appSecret, verifyToken };
        if (idx >= 0) db.settings.metaApps[idx] = entry;
        else db.settings.metaApps.push(entry);
        await saveState(env, db, budget);
        return jsonResponse({
          ok: true,
          app: { key, label, appId, verifyToken, hasSecret: true, webhookUrl: `${(db.settings.publicBaseUrl || url.origin).replace(/\/$/, '')}/webhook/${key}` }
        });
      }

      const metaAppDelMatch = pathname.match(/^\/api\/meta-apps\/([a-zA-Z0-9_-]+)$/);
      if (metaAppDelMatch && method === 'DELETE') {
        const key = metaAppDelMatch[1].toLowerCase();
        if (key === 'primary') return jsonResponse({ error: 'لا يمكن حذف التطبيق الرئيسي' }, 400);
        db.settings.metaApps = (db.settings.metaApps || []).filter(a => a.key !== key);
        await saveState(env, db, budget);
        return jsonResponse({ deleted: true, key });
      }

      // Live Probe across all connected Meta Apps (verifies live connectivity, independent X-App-Usage & BUC headers!)
      if (pathname === '/api/usage/probe-apps' && method === 'POST') {
        const ver = db.settings.graphApiVersion || 'v21.0';
        const probes = [];
        for (const acc of db.accounts || []) {
          if (!acc.accessToken || acc.connectedVia !== 'oauth' || !acc.externalId) continue;
          if (!budget.canFetch(1)) break;
          const fields = acc.platform === 'instagram' ? 'id,username' : 'id,name';
          try {
            const r = await metaApiFetch(env, {
              url: `https://graph.facebook.com/${ver}/${acc.externalId}?fields=${fields}&access_token=${encodeURIComponent(acc.accessToken)}`,
              method: 'GET',
              accountId: acc.id,
              metaAppKey: acc.metaAppKey || 'primary',
              endpoint: acc.platform === 'instagram' ? 'IGUser/probe' : 'Page/probe',
              kind: 'probe',
              tokenType: acc.tokenType || 'page',
              bypassGate: true,
              budget
            });
            await clearTokenAlert(env, acc.id, budget);
            probes.push({
              id: acc.id,
              handle: acc.handle,
              platform: acc.platform,
              metaAppKey: acc.metaAppKey || 'primary',
              metaAppId: getMetaAppForAccount(db, acc).appId,
              ok: true,
              returned: r.data?.username || r.data?.name || r.data?.id,
              appUsage: r.usage?.appUsage || null,
              bucUsage: r.usage?.bucUsage ? { call_count: r.usage.bucUsage.call_count, total_cputime: r.usage.bucUsage.total_cputime, total_time: r.usage.bucUsage.total_time } : null
            });
          } catch (err) {
            await handleTokenAuthFailure(env, db, acc, err, budget);
            probes.push({ id: acc.id, handle: acc.handle, metaAppKey: acc.metaAppKey || 'primary', ok: false, error: err.message });
          }
        }
        return jsonResponse({ ok: true, probes });
      }

      // Inspect OAuth tokens via Meta /debug_token (returns PAGE vs USER type, NEVER exposes tokens!)
      if (pathname === '/api/usage/inspect-tokens' && method === 'POST') {
        const res = await inspectConnectedTokens(env, db, budget);
        return jsonResponse(res);
      }

      // Manually drain one budget-safe batch from durable delivery_queue
      if (pathname === '/api/queue/drain-now' && method === 'POST') {
        const result = await drainQueueInWorker(env, 10);
        const summary = await getQueueSummary(env, budget);
        return jsonResponse({ ok: true, ...result, queue: summary });
      }

      if (pathname === '/api/state' && method === 'GET') {
        const needsTsBackfill = (db.accounts || []).filter(a => a.connectedVia === 'oauth' && a.platform === 'instagram' && a.externalId && a.accessToken && db.posts.some(p => p.accountId === a.id && !/^post_/.test(p.id) && !p.timestamp));
        if (needsTsBackfill.length) {
          for (const acc of needsTsBackfill) {
            try { await syncAccountPostsFromMeta(env, db, acc, budget); } catch {}
          }
          await saveState(env, db, budget);
        }
        // SECURITY: NEVER expose Meta access tokens, App Secret, AI Key, Telegram Bot Token, or Admin PIN to client-side JS!
        const rawAlerts = await getTokenAlerts(env, budget);
        const liveAccIds = new Set((db.accounts || []).map(a => a.id));
        const tokenAlerts = Object.values(rawAlerts || {}).filter(al => liveAccIds.has(al.accountId));
        return jsonResponse(sanitizeStateForClient(db, tokenAlerts));
      }

      if (pathname === '/api/backup' && method === 'GET') {
        const sanitized = {
          ...db,
          settings: {
            ...db.settings,
            appSecret: '',
            metaApps: (db.settings?.metaApps || []).map(ma => ({ ...ma, appSecret: '' })),
            telegramBotToken: '',
            aiApiKey: '',
            adminPin: '',
            sessionSecret: undefined
          },
          accounts: (db.accounts || []).map(a => ({ ...a, accessToken: '' }))
        };
        return new Response(JSON.stringify(sanitized, null, 2), {
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
            'Content-Disposition': `attachment; filename="replyflow-backup-${new Date().toISOString().slice(0, 10)}.json"`
          }
        });
      }

      if (pathname === '/api/backup/import' && method === 'POST') {
        const body = await request.json();
        if (!body || !Array.isArray(body.automations) || !Array.isArray(body.accounts)) return jsonResponse({ error: 'ملف غير صالح' }, 400);
        body.settings = (body.settings && typeof body.settings === 'object') ? body.settings : {};
        // Preserve ALL live secrets & tokens if imported backup had them redacted (Primary App Secret, Secondary Meta App Secrets, Admin PIN, Telegram Token, OAuth Tokens)
        if (!body.settings.appSecret && db.settings?.appSecret) body.settings.appSecret = db.settings.appSecret;
        if (!body.settings.telegramBotToken && db.settings?.telegramBotToken) body.settings.telegramBotToken = db.settings.telegramBotToken;
        if (!body.settings.aiApiKey && db.settings?.aiApiKey) body.settings.aiApiKey = db.settings.aiApiKey;
        if (!body.settings.adminPin && db.settings?.adminPin) body.settings.adminPin = db.settings.adminPin;
        if (db.settings?.sessionSecret) body.settings.sessionSecret = db.settings.sessionSecret;
        body.settings.sessionVersion = Math.max(Number(db.settings?.sessionVersion || 1), Number(body.settings?.sessionVersion || 1));
        const liveMetaApps = Array.isArray(db.settings?.metaApps) ? db.settings.metaApps : [];
        if (Array.isArray(body.settings.metaApps)) {
          body.settings.metaApps = body.settings.metaApps.map(ma => {
            if (!ma || typeof ma !== 'object') return ma;
            if (!ma.appSecret) {
              const liveMa = liveMetaApps.find(x => String(x?.key || '').toLowerCase() === String(ma.key || '').toLowerCase());
              if (liveMa?.appSecret) return { ...ma, appSecret: liveMa.appSecret };
            }
            return ma;
          });
        } else if (liveMetaApps.length) {
          body.settings.metaApps = liveMetaApps;
        }
        for (const acc of body.accounts || []) {
          if (!acc.accessToken) {
            const liveAcc = (db.accounts || []).find(a => a.id === acc.id || (a.externalId && a.externalId === acc.externalId));
            if (liveAcc?.accessToken) acc.accessToken = liveAcc.accessToken;
          }
        }
        await saveState(env, body, budget);
        if (env.DB) {
          await env.DB.prepare(`DELETE FROM rf_store WHERE k = 'schema_v2_migrated'`).run();
          await migrateLegacyToRelational(env, body, budget);
        }
        return jsonResponse({ imported: true });
      }

      if (pathname === '/api/contacts/export.csv' && method === 'GET') {
        const header = ['Username', 'Platform', 'Follower', 'WhatsApp', 'Email', 'Tags', 'Notes', 'Interactions', 'Last Comment'];
        const rows = (db.contacts || []).map(c => [
          `@${c.username}`, c.platform || 'instagram', c.isFollower ? 'Yes' : 'No',
          c.whatsapp || '', c.email || '', (c.tags || []).join(' | '),
          String(c.notes || ''), String(c.interactions || 1), String(c.lastComment || '')
        ].map(csvSafeCell).join(','));
        return new Response('\uFEFF' + [header.join(','), ...rows].join('\r\n'), {
          headers: {
            'Content-Type': 'text/csv; charset=utf-8',
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
            'Content-Disposition': `attachment; filename="replyflow-contacts-${new Date().toISOString().slice(0, 10)}.csv"`
          }
        });
      }

      // Sync real Instagram & Facebook DM conversation history from Meta Graph API
      if (pathname === '/api/inbox/sync' && method === 'POST') {
        const oauthAccs = (db.accounts || []).filter(a => a.connectedVia === 'oauth' && a.accessToken);
        let syncedThreads = 0;
        let syncedMsgs = 0;
        const errors = [];
        for (const acc of oauthAccs) {
          if (!budget.canFetch(1)) break;
          const r = await syncAccountInboxFromMeta(env, db, acc, budget);
          syncedThreads += r.syncedThreads || 0;
          syncedMsgs += r.syncedMsgs || 0;
          if (r.error) errors.push(`${acc.handle}: ${r.error}`);
        }
        await saveState(env, db, budget);
        const rel = env.DB ? await loadRelationalCollections(env, { maxThreads: 150, maxContacts: 1, maxLogs: 1 }, budget) : { inbox: db.inbox };
        return jsonResponse({ ok: true, syncedThreads, syncedMsgs, totalThreads: (rel.inbox || []).length, errors });
      }

      // Unified Inbox API (#75 + #26 Handover + Live Meta Send + 24h Window Check)
      const inboxReplyMatch = pathname.match(/^\/api\/inbox\/([^/]+)\/reply$/);
      if (inboxReplyMatch && method === 'POST') {
        const thrId = inboxReplyMatch[1];
        const thrRow = env.DB
          ? await env.DB.prepare(`SELECT * FROM inbox_threads WHERE id = ?`).bind(thrId).first()
          : (db.inbox || []).find(t => t.id === thrId);
        if (!thrRow) return jsonResponse({ error: 'المحادثة غير موجودة' }, 404);
        const { text = '' } = await request.json();
        const cleanMsg = String(text).trim();
        if (!cleanMsg) return jsonResponse({ error: 'الرسالة فاضية' }, 400);

        const senderId = thrRow.sender_id ?? thrRow.senderId ?? '';
        const accountId = thrRow.account_id ?? thrRow.accountId ?? '';
        const lastUserAt = Number(thrRow.last_user_interaction_at ?? thrRow.lastUserInteractionAt ?? 0);
        const acc = (db.accounts || []).find(a => a.id === accountId);

        let metaDelivered = false;
        let metaError = '';
        if (senderId && acc?.accessToken && db.settings?.mode === 'live') {
          if (lastUserAt > 0 && !isWithin24hMessagingWindow(lastUserAt)) {
            metaError = 'مرت أكثر من 24 ساعة على آخر رسالة من المستخدم — سياسة Meta تمنع الإرسال حتى يرد المستخدم مجددًا.';
          } else {
            try {
              await sendMetaPrivateReply(env, {
                graphVersion: db.settings.graphApiVersion || 'v21.0',
                platform: acc.platform,
                externalId: acc.externalId,
                accessToken: acc.accessToken,
                recipientId: senderId,
                text: cleanMsg,
                buttons: [],
                account: acc,
                accountId: acc.id,
                accountMaxPerHour: Number(db.settings?.maxDmsPerHour || 700),
                kind: 'dm_manual',
                budget
              });
              metaDelivered = true;
            } catch (err) {
              metaError = err.message || 'Meta send failed';
            }
          }
        }

        if (env.DB) {
          const nowIso = new Date().toISOString();
          await env.DB.batch([
            env.DB.prepare(`INSERT INTO inbox_messages (id, thread_id, sender, text, live_sent, created_at) VALUES (?, ?, 'agent', ?, ?, ?)`).bind(genId('msg'), thrId, cleanMsg, metaDelivered ? 1 : 0, nowIso),
            env.DB.prepare(`UPDATE inbox_threads SET unread = 0, updated_at = ? WHERE id = ?`).bind(nowIso, thrId)
          ]);
        }
        return jsonResponse({ id: thrId, metaDelivered, metaError });
      }

      const inboxMatch = pathname.match(/^\/api\/inbox\/([^/]+)$/);
      if (inboxMatch && method === 'PATCH') {
        const thrId = inboxMatch[1];
        const body = await request.json();
        if (env.DB) {
          const sets = [];
          const vals = [];
          if (typeof body.pausedBot === 'boolean') { sets.push('paused_bot = ?'); vals.push(body.pausedBot ? 1 : 0); }
          if (typeof body.unread === 'boolean') { sets.push('unread = ?'); vals.push(body.unread ? 1 : 0); }
          if (typeof body.pinned === 'boolean') { sets.push('pinned = ?'); vals.push(body.pinned ? 1 : 0); }
          if (sets.length) {
            vals.push(thrId);
            await env.DB.prepare(`UPDATE inbox_threads SET ${sets.join(', ')} WHERE id = ?`).bind(...vals).run();
          }
          return jsonResponse({ id: thrId, ...body });
        }
        return jsonResponse({ error: 'المحادثة غير موجودة' }, 404);
      }
      if (inboxMatch && method === 'DELETE') {
        const thrId = inboxMatch[1];
        if (env.DB) {
          await env.DB.batch([
            env.DB.prepare(`DELETE FROM inbox_messages WHERE thread_id = ?`).bind(thrId),
            env.DB.prepare(`DELETE FROM inbox_threads WHERE id = ?`).bind(thrId)
          ]);
          return jsonResponse({ deleted: true });
        }
        return jsonResponse({ error: 'المحادثة غير موجودة' }, 404);
      }

      // Mini Link Hub CRUD (#42) — Strict URL Validation
      if (pathname === '/api/link-hub' && method === 'PUT') {
        const parsed = await readJsonBody(request);
        if (!parsed.ok) return jsonResponse({ error: parsed.error }, 400);
        const body = parsed.data;
        const rawLinks = Array.isArray(body.links) ? body.links : [];
        const cleanLinks = [];
        for (const l of rawLinks) {
          const validUrl = validateHttpUrl(l?.url);
          if (!validUrl) return jsonResponse({ error: `رابط غير صالح في Link Hub: ${String(l?.url || '').slice(0, 80)} (يجب أن يبدأ بـ https:// أو http://)` }, 400);
          cleanLinks.push({ id: l.id || genId('lh'), label: String(l.label || 'رابط').slice(0, 100), url: validUrl, clicks: Number(l.clicks || 0) });
        }
        db.linkHubs = db.linkHubs || [];
        const slug = String(body.slug || 'links').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '') || 'links';
        const idx = db.linkHubs.findIndex(h => h.slug === slug);
        const hubObj = { slug, title: String(body.title || 'روابطي').slice(0, 120), bio: String(body.bio || '').slice(0, 300), views: idx >= 0 ? (db.linkHubs[idx].views || 0) : 0, links: cleanLinks };
        if (idx >= 0) db.linkHubs[idx] = hubObj; else db.linkHubs.push(hubObj);
        await saveState(env, db);
        return jsonResponse(hubObj);
      }

      // Built-in Meta Webhook Payload Tester (#96)
      if (pathname === '/api/test-webhook' && method === 'POST') {
        const samplePayload = {
          object: 'instagram',
          entry: [{ id: db.accounts[0]?.externalId || 'demo_ig', changes: [{ field: 'comments', value: { id: 'test_' + Date.now(), text: 'ممكن اللينك؟', from: { username: 'meta_tester' }, media: { id: 'post_102' } } }] }]
        };
        return jsonResponse({ ok: true, verifyToken: db.settings.verifyToken, webhookUrl: `${url.origin}/webhook`, samplePayload });
      }

      if (pathname === '/api/posts' && method === 'POST') {
        const body = await request.json();
        const post = { id: genId('post'), accountId: body.accountId || db.accounts[0]?.id || 'acc_ig_demo', title: String(body.title || 'محتوى جديد').trim(), type: body.type || 'reel', caption: body.caption || '', thumbnail: '🎬', coverUrl: makePosterSvg(String(body.title || 'جديد').slice(0, 18), (body.type || 'reel').toUpperCase(), '#7c3aed', '#18181b') };
        db.posts.push(post);
        await saveState(env, db);
        return jsonResponse(post, 201);
      }

      if (pathname === '/api/settings' && method === 'PUT') {
        const parsed = await readJsonBody(request);
        if (!parsed.ok) return jsonResponse({ error: parsed.error }, 400);
        const body = parsed.data;
        const allowedKeys = [
          'mode', 'uiLang', 'metaAppId', 'appSecret', 'publicBaseUrl', 'verifyToken', 'graphApiVersion',
          'globalPaused', 'maxDmsPerHour', 'minDelaySec', 'maxDelaySec', 'delayApologyEnabled',
          'delayApologyText', 'ignoreNestedReplies', 'maxFailedFollowChecks', 'testBypassHandles',
          'quietHoursEnabled', 'quietStart', 'quietEnd', 'timezone', 'requireWebhookSignature',
          'autoUtm', 'enableInbox', 'enableContacts', 'enableLinkHub',
          'adminPin', 'telegramBotToken', 'telegramChatId', 'aiApiKey'
        ];
        const merged = { ...db.settings };
        for (const k of allowedKeys) {
          if (Object.prototype.hasOwnProperty.call(body, k)) merged[k] = body[k];
        }
        if (merged.uiLang !== undefined) {
          merged.uiLang = merged.uiLang === 'en' ? 'en' : 'ar';
        }
        // Preserve ALL secrets when client omits or sends empty masked placeholder
        if (!body.appSecret && db.settings.appSecret && !body.clearAppSecret) merged.appSecret = db.settings.appSecret;
        if (!body.telegramBotToken && db.settings.telegramBotToken && !body.clearTelegramBotToken) merged.telegramBotToken = db.settings.telegramBotToken;
        if (!body.aiApiKey && db.settings.aiApiKey && !body.clearAiApiKey) merged.aiApiKey = db.settings.aiApiKey;
        if (body.clearAdminPin) {
          merged.adminPin = '';
          merged.sessionVersion = Number(db.settings.sessionVersion || 1) + 1;
        } else if ((!body.adminPin || !String(body.adminPin).trim()) && db.settings.adminPin) {
          // CRITICAL: Empty string "" MUST preserve existing PIN (never silently unlock admin panel!)
          merged.adminPin = db.settings.adminPin;
        } else if (body.adminPin && String(body.adminPin).trim() !== String(db.settings.adminPin || '').trim()) {
          merged.adminPin = String(body.adminPin).trim();
          merged.sessionVersion = Number(db.settings.sessionVersion || 1) + 1;
        }
        if (merged.timezone) {
          try { new Intl.DateTimeFormat('en-GB', { timeZone: String(merged.timezone) }); }
          catch { merged.timezone = db.settings.timezone || 'Africa/Cairo'; }
        }
        db.settings = merged;
        const effectivePin = getEffectiveAdminPin(db, env);
        if (effectivePin) {
          getOrInitSessionSecret(db, env);
        }
        await saveState(env, db, budget);
        const headers = {};
        const secureFlag = url.protocol === 'https:' ? '; Secure' : '';
        if (effectivePin) {
          const tok = await signPinToken(effectivePin, env, Number(db.settings.sessionVersion || 1), 0, db);
          headers['Set-Cookie'] = `rf_auth=${tok}; Path=/; HttpOnly; SameSite=Lax${secureFlag}; Max-Age=2592000`;
        } else if (body.clearAdminPin) {
          headers['Set-Cookie'] = `rf_auth=; Path=/; HttpOnly; SameSite=Lax${secureFlag}; Max-Age=0`;
        }
        return jsonResponse(sanitizeSettingsForClient(db.settings), 200, headers);
      }

      if (pathname === '/api/contacts' && method === 'POST') {
        const body = await request.json();
        const rawUser = String(body.username || '').replace(/^@/, '').trim();
        if (!rawUser) return jsonResponse({ error: 'اكتب اسم الحساب أولاً' }, 400);
        const existing = env.DB
          ? await env.DB.prepare(`SELECT id FROM contacts_tbl WHERE lower(username) = lower(?) LIMIT 1`).bind(rawUser).first()
          : null;
        if (existing) return jsonResponse({ error: 'الشخص ده موجود بالفعل في قائمة العملاء' }, 409);
        const nowIso = new Date().toISOString();
        const created = {
          id: genId('cnt'),
          username: rawUser,
          name: String(body.name || rawUser).trim(),
          platform: body.platform === 'facebook' ? 'facebook' : 'instagram',
          accountId: body.accountId || '',
          tags: Array.isArray(body.tags) ? body.tags.map(t => String(t).trim()).filter(Boolean) : [],
          whatsapp: String(body.whatsapp || '').trim(),
          email: String(body.email || '').trim(),
          notes: String(body.notes || '').trim(),
          starred: !!body.starred,
          isFollower: !!body.isFollower,
          interactions: 1,
          lastComment: String(body.lastComment || 'تمت الإضافة يدويًا').trim(),
          lastSeen: nowIso
        };
        await upsertContactRow(env, created, budget);
        return jsonResponse(created, 201);
      }

      if (pathname === '/api/contacts/sync-from-inbox' && method === 'POST') {
        let added = 0;
        let updated = 0;
        const existingMap = new Map((db.contacts || []).map(c => [String(c.username || '').toLowerCase(), c]));
        for (const thr of db.inbox || []) {
          const uname = String(thr.username || '').replace(/^@/, '').trim();
          if (!uname || uname === 'متابع') continue;
          const msgs = thr.messages || [];
          const userMsgs = msgs.filter(m => m.from === 'user');
          const lastUserMsg = userMsgs[userMsgs.length - 1] || msgs[msgs.length - 1];
          const lastText = String(lastUserMsg?.text || '').replace(/^(كومنت|زر):\s*/, '').trim().slice(0, 120);
          const lastAt = lastUserMsg?.at || thr.updatedAt || new Date().toISOString();
          const ex = existingMap.get(uname.toLowerCase());
          await upsertContactRow(env, {
            username: uname,
            name: uname,
            platform: thr.platform === 'facebook' ? 'facebook' : 'instagram',
            accountId: thr.accountId || '',
            isFollower: thr.isFollower,
            interactions: Math.max(1, msgs.length),
            lastComment: lastText || '-',
            lastSeen: lastAt
          }, budget);
          if (ex) updated += 1; else added += 1;
        }
        return jsonResponse({ ok: true, added, updated, total: (db.contacts || []).length + added });
      }

      if (pathname === '/api/contacts/bulk' && method === 'POST') {
        const body = await request.json();
        const ids = Array.isArray(body.ids) ? body.ids.map(String) : [];
        const action = String(body.action || '');
        if (!ids.length) return jsonResponse({ error: 'لم يتم تحديد أي عميل' }, 400);
        let affected = 0;
        if (env.DB) {
          for (const cid of ids) {
            if (action === 'delete') {
              const r = await env.DB.prepare(`DELETE FROM contacts_tbl WHERE id = ?`).bind(cid).run();
              affected += Number(r?.meta?.changes || 0);
            } else if (action === 'star') {
              const r = await env.DB.prepare(`UPDATE contacts_tbl SET starred = ? WHERE id = ?`).bind(body.value !== false ? 1 : 0, cid).run();
              affected += Number(r?.meta?.changes || 0);
            } else if ((action === 'add_tag' || action === 'remove_tag') && body.tag) {
              const row = await env.DB.prepare(`SELECT tags_json FROM contacts_tbl WHERE id = ?`).bind(cid).first();
              if (!row) continue;
              let tags = [];
              try { tags = JSON.parse(row.tags_json || '[]'); } catch {}
              const tag = String(body.tag).trim();
              if (action === 'add_tag' && !tags.includes(tag)) { tags.push(tag); affected += 1; }
              else if (action === 'remove_tag' && tags.includes(tag)) { tags = tags.filter(t => t !== tag); affected += 1; }
              await env.DB.prepare(`UPDATE contacts_tbl SET tags_json = ? WHERE id = ?`).bind(JSON.stringify(tags), cid).run();
            }
          }
        }
        return jsonResponse({ ok: true, affected });
      }

      const cntMatch = pathname.match(/^\/api\/contacts\/([^/]+)$/);
      if (cntMatch) {
        const cid = cntMatch[1];
        if (method === 'PATCH' || method === 'PUT') {
          const body = await request.json();
          if (env.DB) {
            const sets = [];
            const vals = [];
            if (Array.isArray(body.tags)) { sets.push('tags_json = ?'); vals.push(JSON.stringify([...new Set(body.tags.map(t => String(t).trim()).filter(Boolean))])); }
            if (typeof body.whatsapp === 'string') { sets.push('whatsapp = ?'); vals.push(body.whatsapp.trim()); }
            if (typeof body.email === 'string') { sets.push('email = ?'); vals.push(body.email.trim()); }
            if (typeof body.notes === 'string') { sets.push('notes = ?'); vals.push(body.notes.trim()); }
            if (typeof body.name === 'string' && body.name.trim()) { sets.push('name = ?'); vals.push(body.name.trim()); }
            if (typeof body.starred === 'boolean') { sets.push('starred = ?'); vals.push(body.starred ? 1 : 0); }
            if (typeof body.isFollower === 'boolean') { sets.push('is_follower = ?'); vals.push(body.isFollower ? 1 : 0); }
            if (body.platform === 'instagram' || body.platform === 'facebook') { sets.push('platform = ?'); vals.push(body.platform); }
            if (sets.length) {
              vals.push(cid);
              await env.DB.prepare(`UPDATE contacts_tbl SET ${sets.join(', ')} WHERE id = ?`).bind(...vals).run();
            }
          }
          return jsonResponse({ id: cid, ...body });
        }
        if (method === 'DELETE') {
          if (env.DB) await env.DB.prepare(`DELETE FROM contacts_tbl WHERE id = ?`).bind(cid).run();
          return jsonResponse({ deleted: true });
        }
      }

      if (pathname === '/api/accounts' && method === 'POST') {
        const body = await request.json();
        const platform = body.platform === 'facebook' ? 'facebook' : 'instagram';
        const rawHandle = String(body.handle || body.name || 'account').trim();
        const handle = platform === 'instagram' ? '@' + rawHandle.replace(/^@/, '') : rawHandle;
        const acc = { id: genId(platform === 'facebook' ? 'acc_fb' : 'acc_ig'), platform, name: body.name || handle, handle, externalId: '', accessToken: '', connectedVia: 'oauth_demo', active: true, createdAt: new Date().toISOString() };
        db.accounts.push(acc);
        await saveState(env, db);
        return jsonResponse(acc, 201);
      }

      const syncAccMatch = pathname.match(/^\/api\/accounts\/([^/]+)\/sync-posts$/);
      if (syncAccMatch && method === 'POST') {
        const acc = (db.accounts || []).find(a => a.id === syncAccMatch[1]);
        if (!acc) return jsonResponse({ error: 'الحساب غير موجود' }, 404);
        try {
          const result = await syncAccountPostsFromMeta(env, db, acc, budget);
          if (result.error) return jsonResponse({ error: result.error }, 400);
          await saveState(env, db, budget);
          return jsonResponse({ synced: result.synced, totalPosts: db.posts.length });
        } catch (err) {
          return jsonResponse({ error: err.message }, 500);
        }
      }

      // Live Active 24-hour Instagram Stories Picker API (60s per-account cache to save Meta quota!)
      const storiesAccMatch = pathname.match(/^\/api\/accounts\/([^/]+)\/stories$/);
      if (storiesAccMatch && method === 'GET') {
        const acc = (db.accounts || []).find(a => a.id === storiesAccMatch[1]);
        if (!acc) return jsonResponse({ error: 'الحساب غير موجود' }, 404);
        if (acc.platform !== 'instagram') {
          return jsonResponse({ stories: [], unsupported: true, message: 'الرد التلقائي على الستوري متاح لحسابات إنستجرام فقط' });
        }
        if (!acc.accessToken || !acc.externalId) {
          return jsonResponse({ stories: [], message: 'الحساب غير مربوط بـ Meta بعد' });
        }
        const forceRefresh = url.searchParams.get('refresh') === '1';
        const cached = ACTIVE_STORIES_CACHE.get(acc.id);
        if (!forceRefresh && cached && (Date.now() - cached.at) < 60 * 1000) {
          return jsonResponse({ stories: cached.stories, cached: true, fetchedAt: new Date(cached.at).toISOString() });
        }
        try {
          const ver = db.settings.graphApiVersion || 'v21.0';
          const { data } = await metaApiFetch(env, {
            url: `https://graph.facebook.com/${ver}/${acc.externalId}/stories?fields=id,media_type,media_url,thumbnail_url,timestamp,permalink&limit=25&access_token=${encodeURIComponent(acc.accessToken)}`,
            method: 'GET',
            accountId: acc.id,
            metaAppKey: acc.metaAppKey || 'primary',
            endpoint: 'IGUser/stories',
            kind: 'stories_list',
            tokenType: acc.tokenType || 'page',
            budget
          });
          const stories = (data?.data || []).map((st, idx) => ({
            id: String(st.id),
            mediaType: st.media_type || 'IMAGE',
            coverUrl: st.thumbnail_url || st.media_url || '',
            timestamp: st.timestamp || '',
            permalink: st.permalink || '',
            label: `ستوري #${idx + 1}`
          }));
          ACTIVE_STORIES_CACHE.set(acc.id, { at: Date.now(), stories });
          return jsonResponse({ stories, cached: false, fetchedAt: new Date().toISOString() });
        } catch (err) {
          return jsonResponse({ stories: [], error: err.message || 'تعذّر جلب الستوريز النشطة حاليًا' }, 200);
        }
      }

      if (pathname === '/api/meta/disconnect' && method === 'POST') {
        const body = await request.json().catch(() => ({}));
        const ver = db.settings.graphApiVersion || 'v21.0';
        let unsubscribedPages = 0;
        const seenPages = new Set();
        for (const acc of db.accounts || []) {
          const pid = acc.pageId || (acc.platform === 'facebook' ? acc.externalId : '');
          if (pid && acc.accessToken && !seenPages.has(pid)) {
            seenPages.add(pid);
            try {
              const delRes = await fetch(`https://graph.facebook.com/${ver}/${pid}/subscribed_apps?access_token=${encodeURIComponent(acc.accessToken)}`, { method: 'DELETE' });
              if (delRes.ok) unsubscribedPages += 1;
            } catch {}
          }
          acc.accessToken = '';
          acc.connectedVia = 'disconnected';
          acc.webhookSubscribed = false;
          acc.webhookError = '';
        }
        if (env.DB) {
          await env.DB.prepare(`DELETE FROM delivery_queue WHERE status IN ('pending', 'processing')`).run();
        }
        db.queue = [];
        db.settings.mode = 'simulator';
        if (body.clearAppCreds) {
          db.settings.metaAppId = '';
          db.settings.appSecret = '';
        }
        await insertActivityLog(env, {
          id: genId('log'),
          timestamp: new Date().toISOString(),
          source: 'system',
          username: 'Admin',
          postId: '',
          commentText: 'إلغاء الربط بالكامل (فصل كل الحسابات و Webhooks)',
          automationName: 'Disconnect All',
          publicReplySent: `تم فصل ${(db.accounts || []).length} حساب · إلغاء ${unsubscribedPages} Webhook`,
          status: 'success'
        }, budget);
        await saveState(env, db, budget);
        return jsonResponse({ disconnected: true, accountsCount: (db.accounts || []).length, unsubscribedPages, clearedAppCreds: !!body.clearAppCreds });
      }

      const accMatch = pathname.match(/^\/api\/accounts\/([^/]+)$/);
      if (accMatch && method === 'DELETE') {
        const target = (db.accounts || []).find(a => a.id === accMatch[1]);
        if (target?.accessToken) {
          const pid = target.pageId || (target.platform === 'facebook' ? target.externalId : '');
          const otherUsesSamePage = (db.accounts || []).some(a => a.id !== target.id && a.accessToken && (a.pageId === pid || a.externalId === pid));
          if (pid && !otherUsesSamePage) {
            const ver = db.settings.graphApiVersion || 'v21.0';
            await fetch(`https://graph.facebook.com/${ver}/${pid}/subscribed_apps?access_token=${encodeURIComponent(target.accessToken)}`, { method: 'DELETE' }).catch(() => {});
          }
        }
        db.accounts = db.accounts.filter(a => a.id !== accMatch[1]);
        await clearTokenAlert(env, accMatch[1]);
        await saveState(env, db);
        return jsonResponse({ deleted: true });
      }

      const dupMatch = pathname.match(/^\/api\/automations\/([^/]+)\/duplicate$/);
      if (dupMatch && method === 'POST') {
        const source = db.automations.find(a => a.id === dupMatch[1]);
        if (!source) return jsonResponse({ error: 'Not found' }, 404);
        const body = await request.json();
        let postId = body.postId || source.postId;
        const accountId = body.accountId || source.accountId;
        if (body.newPost?.title) {
          const created = { id: genId('post'), accountId, title: body.newPost.title.trim(), type: body.newPost.type || 'reel', caption: '', thumbnail: '🎬', coverUrl: makePosterSvg(body.newPost.title.trim().slice(0, 18), 'NEW', '#7c3aed', '#18181b') };
          db.posts.push(created);
          postId = created.id;
        }
        const clone = JSON.parse(JSON.stringify(source));
        clone.id = genId('auto');
        clone.name = (body.name || `${source.name} (نسخة)`).trim();
        clone.accountId = accountId;
        clone.postId = postId;
        clone.postIds = [postId];
        clone.pinned = false;
        clone.stats = { triggered: 0, publicReplies: 0, dmsSent: 0, buttonClicks: 0, spark: [0, 0, 0, 0, 0, 0, 0] };
        const trig = clone.flow?.nodes?.find(n => n.type === 'trigger');
        if (trig?.data) { trig.data.postId = postId; trig.data.postIds = [postId]; trig.data.accountId = accountId; }
        db.automations.unshift(clone);
        await saveState(env, db);
        return jsonResponse(clone, 201);
      }

      if (pathname === '/api/debug-postback' && method === 'GET') {
        const items = JSON.parse((await kvGet(env, 'debug_messaging')) || '[]');
        return jsonResponse({ items });
      }

      if (pathname === '/api/automations' && method === 'POST') {
        const body = await request.json();
        const auto = { id: genId('auto'), accountId: body.accountId || db.accounts[0]?.id || 'acc_ig_demo', folder: body.folder || 'عام', pinned: !!body.pinned, versions: [], ...body, stats: { triggered: 0, publicReplies: 0, dmsSent: 0, buttonClicks: 0, spark: [0, 0, 0, 0, 0, 0, 1] }, createdAt: new Date().toISOString() };
        if (!auto.flow) auto.flow = buildFlowFromAutomation(auto);
        db.automations.unshift(auto);
        await saveState(env, db);
        if (!env.DB) await kvPut(env, `auto::${auto.id}`, JSON.stringify(auto));
        return jsonResponse(auto, 201);
      }

      const autoMatch = pathname.match(/^\/api\/automations\/([^/]+)$/);
      if (autoMatch) {
        const idx = db.automations.findIndex(a => a.id === autoMatch[1]);
        if (idx === -1) return jsonResponse({ error: 'Not found' }, 404);
        if (method === 'PUT' || method === 'PATCH') {
          const body = await request.json();
          const prev = db.automations[idx];
          // Auto-save Version History snapshot (#34)
          const versions = Array.isArray(prev.versions) ? [...prev.versions] : [];
          if (body.flow && prev.flow) {
            versions.unshift({ at: new Date().toISOString(), flow: prev.flow, name: prev.name });
            if (versions.length > 8) versions.length = 8;
          }
          db.automations[idx] = { ...prev, ...body, id: autoMatch[1], versions, updatedAt: new Date().toISOString() };
          await saveState(env, db);
          if (!env.DB) await kvPut(env, `auto::${autoMatch[1]}`, JSON.stringify(db.automations[idx]));
          return jsonResponse(db.automations[idx]);
        }
        if (method === 'DELETE') {
          db.automations.splice(idx, 1);
          await saveState(env, db);
          return jsonResponse({ deleted: true });
        }
      }

      // Simulator endpoints
      if (pathname === '/api/simulate/comment' && method === 'POST') {
        const { username = 'youssef_99', commentText = '', postId = 'post_all', isFollower = false } = await request.json();
        if (db.settings.globalPaused) return jsonResponse({ matched: false, reason: 'الأوتوميشنز متوقفة مؤقتًا' });
        const thr = (db.inbox || []).find(t => t.username.toLowerCase() === username.toLowerCase());
        if (thr?.pausedBot) return jsonResponse({ matched: false, reason: 'البوت موقوف لهذه المحادثة (وضع الرد البشري Handover)' });

        const auto = db.automations.find(a => {
          if (!a.active) return false;
          const cfg = resolveCfg(a);
          if ((cfg.channel || 'comment') !== 'comment') return false;
          if (!isWithinScheduleWindow(cfg)) return false;
          if (!cfg.postIds.includes('post_all') && !cfg.postIds.includes('post_next') && !cfg.postIds.includes(postId)) return false;
          return matchesAutomationKeywords(commentText, cfg, { allowAnyWhenEmpty: true });
        });
        if (!auto) return jsonResponse({ matched: false, reason: 'الكومنت لم يطابق أي كلمة مفتاحية' });
        const cfg = resolveCfg(auto);
        const vars = { username, comment: commentText };
        const publicReply = cfg.publicReply?.enabled ? renderTemplate(pickVariation(cfg.publicReply.variations), vars) : null;
        let dm = null;
        let waitingForFollow = false;
        if (cfg.dmFlow?.opening?.enabled) {
          dm = { stage: 'opening_dm', text: renderTemplate(cfg.dmFlow.opening.message, vars), buttons: [{ id: `st_${auto.id}`, type: 'quick_reply', label: cfg.dmFlow.opening.buttonText || 'ابدأ الآن 🚀', payload: `START_FLOW::${auto.id}` }] };
        } else if (cfg.dmFlow?.followGate?.enabled && !isFollower) {
          waitingForFollow = true;
          const accObj = db.accounts.find(a => a.id === (cfg.accountId || auto.accountId)) || db.accounts[0];
          db.pendingFollows[username.toLowerCase()] = { automationId: auto.id, commentText };
          dm = { stage: 'follow_gate', text: renderTemplate(cfg.dmFlow.followGate.message, vars), buttons: buildFollowGateButtons(auto, cfg, accObj, 'FOLLOW_CONFIRM') };
        } else if (cfg.leadCapture?.enabled) {
          db.pendingLeads[username.toLowerCase()] = { automationId: auto.id, field: cfg.leadCapture.field, commentText };
          dm = { stage: 'lead_capture', text: renderTemplate(cfg.leadCapture.promptMessage, vars), buttons: [] };
        } else if (cfg.dmFlow?.enabled) {
          dm = buildMainDm(auto, cfg, vars, db, url.origin);
        }
        auto.stats = auto.stats || { triggered: 0, publicReplies: 0, dmsSent: 0, buttonClicks: 0, spark: [0,0,0,0,0,0,0] };
        auto.stats.triggered += 1;
        if (publicReply) auto.stats.publicReplies += 1;
        if (dm) auto.stats.dmsSent += 1;
        recordInboxMessage(db, { username, accountId: auto.accountId, from: 'user', text: `كومنت: ${commentText}` });
        if (dm) recordInboxMessage(db, { username, accountId: auto.accountId, from: 'bot', text: dm.text });

        // Update contact + auto Super Fan badge (#80)
        let cnt = db.contacts.find(c => c.username.toLowerCase() === username.toLowerCase());
        if (!cnt) {
          cnt = { id: genId('cnt'), username, name: username, platform: 'instagram', tags: [], whatsapp: '', email: '', notes: '', interactions: 0, isFollower, lastComment: commentText, lastSeen: new Date().toISOString() };
          db.contacts.unshift(cnt);
        }
        cnt.interactions += 1;
        cnt.lastComment = commentText;
        cnt.lastSeen = new Date().toISOString();
        if (cfg.tagToAdd && !cnt.tags.includes(cfg.tagToAdd)) cnt.tags.push(cfg.tagToAdd);
        if (cnt.interactions >= 5 && !cnt.tags.includes('Super Fan ⭐')) cnt.tags.push('Super Fan ⭐');

        db.logs.unshift({ id: genId('log'), timestamp: new Date().toISOString(), source: 'simulator', username, postId, commentText, automationName: auto.name, publicReplySent: publicReply, status: 'success' });
        await saveState(env, db);
        return jsonResponse({ matched: true, waitingForFollow, automation: { id: auto.id, name: auto.name, delaySec: cfg.delaySec || 1 }, publicReply, dm });
      }

      if (pathname === '/api/simulate/follow' && method === 'POST') {
        const { username = 'youssef_99' } = await request.json();
        const pending = db.pendingFollows[username.toLowerCase()];
        if (!pending) return jsonResponse({ ok: true, autoSent: false });
        const auto = db.automations.find(a => a.id === pending.automationId);
        delete db.pendingFollows[username.toLowerCase()];
        if (!auto) { await saveState(env, db); return jsonResponse({ ok: true, autoSent: false }); }
        const cfg = resolveCfg(auto);
        const dm = buildMainDm(auto, cfg, { username, comment: pending.commentText || '' }, db, url.origin);
        recordInboxMessage(db, { username, accountId: auto.accountId, from: 'bot', text: dm.text });
        await saveState(env, db);
        return jsonResponse({ ok: true, autoSent: true, dm });
      }

      if (pathname === '/api/simulate/button' && method === 'POST') {
        const { username = 'youssef_99', payload = '', isFollower = true } = await request.json();
        const [type, autoId, btnId] = String(payload).split('::');
        const auto = db.automations.find(a => a.id === autoId);
        if (!auto) return jsonResponse({ ok: false });
        const cfg = resolveCfg(auto);
        let dm = null;
        const accObj = db.accounts.find(a => a.id === (cfg.accountId || auto.accountId)) || db.accounts[0];
        if (type === 'START_FLOW') {
          if (cfg.dmFlow.followGate?.enabled && !isFollower) {
            db.pendingFollows[username.toLowerCase()] = { automationId: auto.id, commentText: '' };
            dm = { stage: 'follow_gate', waitingForFollow: true, text: renderTemplate(cfg.dmFlow.followGate.message, { username }), buttons: buildFollowGateButtons(auto, cfg, accObj, 'FOLLOW_CONFIRM') };
          } else if (cfg.leadCapture?.enabled) {
            db.pendingLeads[username.toLowerCase()] = { automationId: auto.id, field: cfg.leadCapture.field, commentText: '' };
            dm = { stage: 'lead_capture', text: renderTemplate(cfg.leadCapture.promptMessage, { username }), buttons: [] };
          } else {
            dm = buildMainDm(auto, cfg, { username, comment: '' }, db, url.origin, 'already_followed');
          }
        } else if (type === 'FOLLOW_CONFIRM') {
          if (!isFollower) {
            dm = { stage: 'follow_retry', text: renderTemplate(cfg.dmFlow.followGate.notFollowingMessage, { username }), buttons: buildFollowGateButtons(auto, cfg, accObj, 'FOLLOW_CONFIRM') };
          } else {
            delete db.pendingFollows[username.toLowerCase()];
            dm = buildMainDm(auto, cfg, { username, comment: '' }, db, url.origin, 'followed');
          }
        } else if (type === 'QUICK_REPLY') {
          const btn = (cfg.dmFlow.buttons || []).find(b => b.id === btnId);
          if (btn?.followUpMessage) dm = { stage: 'followup', text: renderTemplate(btn.followUpMessage, { username }), buttons: [] };
        }
        if (dm) recordInboxMessage(db, { username, accountId: auto.accountId, from: 'bot', text: dm.text });
        await saveState(env, db);
        return jsonResponse({ ok: true, dm });
      }

      if (pathname === '/api/simulate/dm-reply' && method === 'POST') {
        const { username = 'youssef_99', text = '' } = await request.json();
        const pending = db.pendingLeads[username.toLowerCase()];
        if (!pending) return jsonResponse({ ok: true, ignored: true });
        const auto = db.automations.find(a => a.id === pending.automationId);
        delete db.pendingLeads[username.toLowerCase()];
        if (!auto) { await saveState(env, db); return jsonResponse({ ok: false }); }
        const cfg = resolveCfg(auto);
        let cnt = db.contacts.find(c => c.username.toLowerCase() === username.toLowerCase());
        if (cnt) {
          if (pending.field === 'email') cnt.email = text.trim(); else cnt.whatsapp = text.trim();
        }
        // Telegram Lead Alert (#48)
        ctx.waitUntil(sendTelegramAlert(db.settings, `🔔 <b>عميل جديد في ReplyFlow!</b>\nالحساب: @${username}\n${pending.field === 'email' ? 'الإيميل' : 'الواتساب'}: <code>${text}</code>`));
        const dm = buildMainDm(auto, cfg, { username, comment: pending.commentText || '' }, db, url.origin);
        dm.text = `${cfg.leadCapture?.thankYouPrefix || 'تم تسجيل بياناتك ✅'}\n\n${dm.text}`;
        await saveState(env, db);
        return jsonResponse({ ok: true, leadCaptured: true, field: pending.field, value: text, dm });
      }

      const logOneMatch = pathname.match(/^\/api\/logs\/([^/]+)$/);
      if (logOneMatch && method === 'DELETE') {
        if (env.DB) {
          const r = await env.DB.prepare(`DELETE FROM activity_logs WHERE id = ?`).bind(logOneMatch[1]).run();
          if (!r?.meta?.changes) return jsonResponse({ error: 'Not found' }, 404);
          return jsonResponse({ deleted: true });
        }
        return jsonResponse({ error: 'Not found' }, 404);
      }

      if (pathname === '/api/logs' && method === 'DELETE') {
        const st = url.searchParams.get('status') || '';
        if (env.DB) {
          if (st && ['success', 'ignored', 'error'].includes(st)) {
            await env.DB.prepare(`DELETE FROM activity_logs WHERE status = ?`).bind(st).run();
          } else {
            await env.DB.prepare(`DELETE FROM activity_logs`).run();
          }
        }
        return jsonResponse({ cleared: true, status: st || 'all' });
      }

      if (pathname === '/api/reset' && method === 'POST') {
        const fresh = defaultState(env, url.origin);
        if (env.DB) {
          await env.DB.batch([
            env.DB.prepare(`DELETE FROM inbox_messages`),
            env.DB.prepare(`DELETE FROM inbox_threads`),
            env.DB.prepare(`DELETE FROM contacts_tbl`),
            env.DB.prepare(`DELETE FROM activity_logs`),
            env.DB.prepare(`DELETE FROM delivery_queue`),
            env.DB.prepare(`DELETE FROM event_dedup`),
            env.DB.prepare(`DELETE FROM pending_followups`),
            env.DB.prepare(`DELETE FROM rf_store WHERE k = 'schema_v2_migrated'`)
          ]);
        }
        await saveState(env, fresh, budget);
        await migrateLegacyToRelational(env, fresh, budget);
        return jsonResponse(sanitizeStateForClient(fresh, []));
      }

      return jsonResponse({ error: 'Unknown API route' }, 404);
      } catch (apiErr) {
        if (apiErr instanceof SyntaxError) {
          return jsonResponse({ error: 'Malformed JSON body' }, 400);
        }
        console.error(JSON.stringify({ event: 'api_error', pathname, method, error: String(apiErr?.message || apiErr) }));
        return jsonResponse({ error: 'Internal server error' }, 500);
      }
    }

    // Serve static frontend assets with security headers
    if (env.ASSETS) {
      const assetRes = await env.ASSETS.fetch(request);
      const secHeaders = new Headers(assetRes.headers);
      secHeaders.set('X-Content-Type-Options', 'nosniff');
      secHeaders.set('X-Frame-Options', 'DENY');
      secHeaders.set('Referrer-Policy', 'strict-origin-when-cross-origin');
      return new Response(assetRes.body, { status: assetRes.status, statusText: assetRes.statusText, headers: secHeaders });
    }
    return new Response('Not Found', { status: 404 });
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(drainQueueInWorker(env, null));
  }
};
