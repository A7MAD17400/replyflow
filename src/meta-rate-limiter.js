/**
 * ReplyFlow — Adaptive Meta Graph API Rate Limiter, Header Parser & Policy Guard
 *
 * Official Meta Rules Implemented:
 * 1. Application-Level Rate Limits (X-App-Usage: call_count, total_cputime, total_time; 200 * users / hr)
 * 2. Business Use Case Limits (X-Business-Use-Case-Usage nested per asset ID + estimated_time_to_regain_access)
 * 3. Instagram Private Replies Ceiling: 750 / hour per Instagram Professional Account, 1 per comment, within 7 days
 * 4. 24-Hour Messaging Window after user's last interaction for subsequent automated/manual DMs
 * 5. Retry-After (seconds or HTTP date) + Exponential Backoff with Full Jitter
 * 6. Official Meta Error Codes: HTTP 429, #4 (App), #17 (User), #32 (Page), #613 (Custom), #80000/#80001/#80002/#80004/#80006 (BUC)
 * 7. Per-Account Isolation: Account A rate limit NEVER blocks Account B (only shared App #4 / X-App-Usage >= 95% pauses app-wide)
 */

import { ensureRelationalSchema, recordDailyMetrics } from './d1-store.js';

export const META_POLICY = {
  privateReplyHourlyCeiling: 750,       // Official IG Private Replies max/hr per pro account
  privateReplyWindowMs: 7 * 24 * 3600 * 1000, // 7 days from comment creation
  messagingWindowMs: 24 * 3600 * 1000,  // 24 hours from user's last DM / button tap
  softPacePct: 65,                      // Start gentle pacing
  throttlePct: 80,                      // Defer new bursts to queue, reduce batch size
  hardPausePct: 95,                     // Proactively pause scope before hitting hard 100% block
  appLevelBaseCallsPerUser: 200         // 200 * active users / rolling hour
};

const APP_LIMIT_CODES = new Set([4]);
const USER_LIMIT_CODES = new Set([17]);
const ACCOUNT_LIMIT_CODES = new Set([32, 613, 80000, 80001, 80002, 80004, 80006]);
const NON_RETRYABLE_POLICY_CODES = new Set([10, 190, 200, 551, 100]);

/**
 * Parse X-App-Usage, nested X-Business-Use-Case-Usage, and Retry-After headers accurately.
 */
export function parseMetaUsageHeaders(headers) {
  const result = {
    appUsage: null,     // { call_count, total_cputime, total_time, maxPct }
    bucUsage: null,     // { assetId, type, call_count, total_cputime, total_time, estimated_time_to_regain_access, maxPct, allBuckets }
    retryAfterSec: 0,
    maxPct: 0,
    estimatedRegainMin: 0
  };

  if (!headers || typeof headers.get !== 'function') return result;

  // 1. X-App-Usage: {"call_count": 43, "total_cputime": 35, "total_time": 41}
  try {
    const rawApp = headers.get('x-app-usage');
    if (rawApp) {
      const p = JSON.parse(rawApp);
      const call_count = Number(p.call_count || 0);
      const total_cputime = Number(p.total_cputime || 0);
      const total_time = Number(p.total_time || 0);
      const maxPct = Math.max(call_count, total_cputime, total_time);
      result.appUsage = { call_count, total_cputime, total_time, maxPct };
      result.maxPct = Math.max(result.maxPct, maxPct);
    }
  } catch {}

  // 2. X-Business-Use-Case-Usage: {"<assetId>": [{"type": "instagram"|"pages", "call_count": 40, "total_cputime": 20, "total_time": 30, "estimated_time_to_regain_access": 0}]}
  try {
    const rawBuc = headers.get('x-business-use-case-usage');
    if (rawBuc) {
      const parsed = JSON.parse(rawBuc);
      let worst = null;
      let maxBucPct = 0;
      let maxBucRegain = 0;
      const allBuckets = [];
      if (parsed && typeof parsed === 'object') {
        for (const [assetId, list] of Object.entries(parsed)) {
          const arr = Array.isArray(list) ? list : [list];
          for (const entry of arr) {
            if (!entry || typeof entry !== 'object') continue;
            const call_count = Number(entry.call_count || 0);
            const total_cputime = Number(entry.total_cputime || 0);
            const total_time = Number(entry.total_time || 0);
            const estimated_time_to_regain_access = Number(entry.estimated_time_to_regain_access || 0);
            const maxPct = Math.max(call_count, total_cputime, total_time);
            const bucket = {
              assetId,
              type: String(entry.type || 'business'),
              call_count,
              total_cputime,
              total_time,
              estimated_time_to_regain_access,
              maxPct
            };
            allBuckets.push(bucket);
            if (maxPct > maxBucPct) maxBucPct = maxPct;
            if (estimated_time_to_regain_access > maxBucRegain) maxBucRegain = estimated_time_to_regain_access;
            if (!worst || bucket.maxPct > worst.maxPct) {
              worst = bucket;
            }
          }
        }
      }
      if (worst) {
        result.bucUsage = {
          ...worst,
          maxPct: maxBucPct,
          estimated_time_to_regain_access: maxBucRegain,
          allBuckets
        };
        result.maxPct = Math.max(result.maxPct, maxBucPct);
        result.estimatedRegainMin = Math.max(result.estimatedRegainMin, maxBucRegain);
      }
    }
  } catch {}

  // 3. Retry-After (integer seconds or HTTP date)
  try {
    const ra = headers.get('retry-after');
    if (ra) {
      const asNum = Number(ra);
      if (Number.isFinite(asNum) && asNum > 0) {
        result.retryAfterSec = Math.ceil(asNum);
      } else {
        const dt = Date.parse(ra);
        if (Number.isFinite(dt) && dt > Date.now()) {
          result.retryAfterSec = Math.ceil((dt - Date.now()) / 1000);
        }
      }
    }
  } catch {}

  return result;
}

/**
 * Classify Meta API errors strictly per official Graph API error code semantics.
 */
export function classifyMetaError(status, errObj, parsedHeaders) {
  const code = Number(errObj?.code || 0);
  const subcode = Number(errObj?.error_subcode || 0);
  const message = String(errObj?.message || `Meta API HTTP ${status}`);

  if (APP_LIMIT_CODES.has(code)) {
    return { isRateLimit: true, scopeKind: 'app', code, subcode, retryable: true, reason: `حد التطبيق العام Meta (#${code})`, message };
  }
  if (USER_LIMIT_CODES.has(code)) {
    return { isRateLimit: true, scopeKind: 'account', code, subcode, retryable: true, userTokenAlert: true, reason: `حد المستخدم Meta (#${code})`, message };
  }
  if (ACCOUNT_LIMIT_CODES.has(code)) {
    return { isRateLimit: true, scopeKind: 'account', code, subcode, retryable: true, reason: `حد الحساب / الصفحة Meta (#${code})`, message };
  }
  if (status === 429) {
    const isApp = (parsedHeaders?.appUsage?.maxPct || 0) >= 85;
    return { isRateLimit: true, scopeKind: isApp ? 'app' : 'account', code: code || 429, subcode, retryable: true, reason: 'حد السرعة HTTP 429', message };
  }
  if (status >= 500 || status === 408 || code === 1 || code === 2) {
    return { isRateLimit: false, scopeKind: 'account', code: code || status, subcode, retryable: true, transient: true, reason: `عطل مؤقت في Meta (${status})`, message };
  }
  if (NON_RETRYABLE_POLICY_CODES.has(code)) {
    return { isRateLimit: false, scopeKind: 'account', code, subcode, retryable: false, policyError: true, reason: `سياسة أو صلاحية Meta (#${code})`, message };
  }
  return { isRateLimit: false, scopeKind: 'account', code, subcode, retryable: false, reason: message, message };
}

/**
 * Exponential Backoff with Full Jitter, always respecting Meta's official wait signals.
 */
export function computeBackoffMs({ backoffLevel = 0, estimatedRegainMin = 0, retryAfterSec = 0, baseSec = 30, maxSec = 3600 } = {}) {
  const expSec = Math.min(maxSec, baseSec * Math.pow(2, Math.min(Number(backoffLevel || 0), 7)));
  const jitteredSec = Math.round(expSec * (0.5 + Math.random() * 0.5));
  const metaMinSec = Math.max(Number(estimatedRegainMin || 0) * 60, Number(retryAfterSec || 0));
  return Math.max(metaMinSec, jitteredSec) * 1000;
}

/**
 * Policy Window Checks
 */
export function isWithinPrivateReplyWindow(commentCreatedAtMs, nowMs = Date.now()) {
  if (!commentCreatedAtMs) return true;
  // 7-day official Meta window (minus 5-minute safety margin)
  return (nowMs - Number(commentCreatedAtMs)) <= (META_POLICY.privateReplyWindowMs - 5 * 60 * 1000);
}

export function isWithin24hMessagingWindow(lastUserInteractionAtMs, nowMs = Date.now()) {
  if (!lastUserInteractionAtMs) return false;
  return (nowMs - Number(lastUserInteractionAtMs)) <= META_POLICY.messagingWindowMs;
}

export function normalizeAppScope(metaAppKey = 'primary') {
  const k = String(metaAppKey || 'primary').trim().toLowerCase() || 'primary';
  return k === 'primary' ? 'app' : `app:${k}`;
}

/**
 * Read current adaptive rate-limit states for this Meta App ('app' or 'app:<key>') and an account + rolling 1-hour call counts.
 */
export async function checkRateGate(env, { accountId = '', metaAppKey = 'primary', kind = 'other', accountMaxPerHour = 700, tokenType = 'page' }, budget = null) {
  if (!env?.DB) {
    return { allowed: true, mode: 'normal', retryAfterMs: 0, reason: '', appState: null, accState: null };
  }
  await ensureRelationalSchema(env, budget);
  const now = Date.now();
  const oneHrAgo = now - 3600 * 1000;
  const appScope = normalizeAppScope(metaAppKey);
  const accScope = accountId ? `account:${accountId}` : '';

  const stmts = [
    env.DB.prepare(`SELECT * FROM rate_limit_state WHERE scope IN (?, ?)`).bind(appScope, accScope),
    env.DB.prepare(
      `SELECT
         COUNT(*) AS total_1h,
         SUM(CASE WHEN kind = 'private_reply' THEN 1 ELSE 0 END) AS priv_1h,
         SUM(CASE WHEN kind = 'comment_reply' THEN 1 ELSE 0 END) AS cmt_1h
       FROM api_call_events
       WHERE account_id = ? AND ts > ?`
    ).bind(String(accountId || ''), oneHrAgo)
  ];
  const [statesRes, countsRes] = await env.DB.batch(stmts);
  if (budget) budget.useQuery(6, 0, 2);

  let appState = null;
  let accState = null;
  for (const r of statesRes?.results || []) {
    if (r.scope === appScope) appState = r;
    else if (r.scope === accScope) accState = r;
  }

  const counts = countsRes?.results?.[0] || {};
  const priv1h = Number(counts.priv_1h || 0);
  const total1h = Number(counts.total_1h || 0);

  const appMaxPct = appState ? Math.max(Number(appState.call_count_pct || 0), Number(appState.cpu_pct || 0), Number(appState.total_time_pct || 0)) : 0;
  const accMaxPct = accState ? Math.max(Number(accState.call_count_pct || 0), Number(accState.cpu_pct || 0), Number(accState.total_time_pct || 0)) : 0;
  const SOFT_PROBE_DELAY_MS = 15 * 60 * 1000; // After 15m of silence, allow 1 single gentle P3/P4 probe to read fresh Meta headers
  const HOT_PROBE_WINDOW_MS = 60 * 60 * 1000; // Meta's 60-min rolling window; after 60m of silence, pressure has fully cooled to 0%
  const appAgeMs = appState ? (now - Number(appState.updated_at || 0)) : HOT_PROBE_WINDOW_MS;
  const accAgeMs = accState ? (now - Number(accState.updated_at || 0)) : HOT_PROBE_WINDOW_MS;
  const appExpiredHot = !!(appState && appAgeMs < HOT_PROBE_WINDOW_MS && Number(appState.blocked_until || 0) <= now && Number(appState.backoff_level || 0) > 0 && appMaxPct >= META_POLICY.hardPausePct);
  const accExpiredHot = !!(accState && accAgeMs < HOT_PROBE_WINDOW_MS && Number(accState.blocked_until || 0) <= now && Number(accState.backoff_level || 0) > 0 && accMaxPct >= META_POLICY.hardPausePct);
  const appWasBlockedAndExpired = !!(appState && appAgeMs < HOT_PROBE_WINDOW_MS && Number(appState.blocked_until || 0) <= now && Number(appState.backoff_level || 0) > 0);
  const accWasBlockedAndExpired = !!(accState && accAgeMs < HOT_PROBE_WINDOW_MS && Number(accState.blocked_until || 0) <= now && Number(accState.backoff_level || 0) > 0);
  const freshApp = (!appWasBlockedAndExpired && appState && appAgeMs < 15 * 60 * 1000) ? appMaxPct : 0;
  const freshAcc = (!accWasBlockedAndExpired && accState && accAgeMs < 15 * 60 * 1000) ? accMaxPct : 0;
  const isHotProbe = (appExpiredHot && appAgeMs < SOFT_PROBE_DELAY_MS) || (accExpiredHot && accAgeMs < SOFT_PROBE_DELAY_MS);
  const isSoftProbe = !isHotProbe && ((appExpiredHot && appAgeMs >= SOFT_PROBE_DELAY_MS) || (accExpiredHot && accAgeMs >= SOFT_PROBE_DELAY_MS));
  const worstPct = Math.max(freshApp, freshAcc, isHotProbe ? META_POLICY.throttlePct : 0);

  // 1. Check active App-Level Hard Block
  if (appState && Number(appState.blocked_until || 0) > now) {
    return {
      allowed: false,
      mode: 'blocked_app',
      retryAfterMs: Number(appState.blocked_until) - now,
      reason: appState.block_reason || 'تقييد مؤقت على مستوى التطبيق',
      appState,
      accState,
      worstPct: Math.max(worstPct, 100),
      counts: { total1h, priv1h }
    };
  }

  // 2. Check active Per-Account Hard Block (does NOT affect other accounts!)
  if (accState && Number(accState.blocked_until || 0) > now) {
    return {
      allowed: false,
      mode: 'blocked_account',
      retryAfterMs: Number(accState.blocked_until) - now,
      reason: accState.block_reason || 'تقييد مؤقت على هذا الحساب',
      appState,
      accState,
      worstPct: Math.max(worstPct, 100),
      counts: { total1h, priv1h }
    };
  }

  // 3. Enforce Official Meta Private Reply Ceiling (750/hr per IG account) AND User-Configured Per-Account Cap
  const effectivePrivCap = Math.min(META_POLICY.privateReplyHourlyCeiling, Math.max(10, Number(accountMaxPerHour || 700)));
  if (kind === 'private_reply' && priv1h >= effectivePrivCap) {
    return {
      allowed: false,
      mode: 'hourly_cap_account',
      retryAfterMs: 5 * 60 * 1000,
      reason: `وصل الحساب للحد الساعي للردود الخاصة (${priv1h}/${effectivePrivCap})`,
      appState,
      accState,
      worstPct,
      counts: { total1h, priv1h }
    };
  }

  // 4. Proactive Header-Driven Slowdown / Hard Pause
  if (freshApp >= META_POLICY.hardPausePct) {
    return { allowed: false, mode: 'proactive_pause_app', retryAfterMs: 5 * 60 * 1000, reason: `اقتراب استهلاك التطبيق من الحد (${Math.round(freshApp)}%)`, appState, accState, worstPct, counts: { total1h, priv1h } };
  }
  if (freshAcc >= META_POLICY.hardPausePct) {
    return { allowed: false, mode: 'proactive_pause_account', retryAfterMs: 5 * 60 * 1000, reason: `اقتراب استهلاك الحساب من الحد (${Math.round(freshAcc)}%)`, appState, accState, worstPct, counts: { total1h, priv1h } };
  }

  if (worstPct >= META_POLICY.throttlePct || (tokenType === 'user' && total1h >= 160)) {
    return { allowed: true, mode: 'throttle', retryAfterMs: 0, reason: `أولوية الخاص (${Math.round(worstPct)}%)`, appState, accState, worstPct, isHotProbe, isSoftProbe, counts: { total1h, priv1h } };
  }
  if (worstPct >= META_POLICY.softPacePct) {
    return { allowed: true, mode: 'soft_pace', retryAfterMs: 0, reason: '', appState, accState, worstPct, isHotProbe, isSoftProbe, counts: { total1h, priv1h } };
  }

  return { allowed: true, mode: isSoftProbe ? 'soft_probe' : 'normal', retryAfterMs: 0, reason: '', appState, accState, worstPct, isHotProbe, isSoftProbe, counts: { total1h, priv1h } };
}

/**
 * Persist updated Meta usage headers & rate-limit state + record API call event.
 * Optimized to ZERO extra SELECT queries (uses atomic SQLite ON CONFLICT arithmetic)
 * and batches daily metrics into invocation budget to stay well under D1 Free 50-query cap!
 */
async function persistMetaTelemetry(env, { accountId, metaAppKey = 'primary', endpoint, kind, status, ok, parsedHeaders, errorInfo, forcePersistApp = false }, budget = null) {
  if (!env?.DB) return;
  const now = Date.now();
  const appScope = normalizeAppScope(metaAppKey);
  const stmts = [];

  // 1. Log exact Meta API call event for rolling 1h/24h analytics (scope stores appScope so per-app rollups are exact!)
  stmts.push(
    env.DB.prepare(
      `INSERT INTO api_call_events (scope, account_id, endpoint, kind, status_code, ok, ts)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).bind(appScope, String(accountId || ''), String(endpoint || ''), String(kind || 'other'), Number(status || 0), ok ? 1 : 0, now)
  );

  // 2. Update App-Level Rate Limit State for THIS specific Meta App (isolated per Meta App!)
  // Optimization: skip redundant app-state write on routine comment_reply when usage < 60% (unless probing to clear post-pause backoff!)
  const au = parsedHeaders?.appUsage || null;
  const isAppErr = !!(errorInfo?.isRateLimit && errorInfo.scopeKind === 'app');
  const shouldPersistApp = isAppErr
    || forcePersistApp
    || (kind === 'comment_reply'
      ? (au && au.maxPct >= 60)
      : (au && (au.maxPct >= 1 || kind === 'private_reply' || kind === 'probe')));
  if (shouldPersistApp) {
    const effAu = au || (isAppErr
      ? { call_count: 100, total_cputime: 0, total_time: 0, maxPct: 100 }
      : { call_count: 0, total_cputime: 0, total_time: 0, maxPct: 0 });
    const isAppBlock = isAppErr || effAu.maxPct >= META_POLICY.hardPausePct;
    // Smart Never-Hit-100% Cooldown:
    // - 95%-97%: pause at least 5 min so Meta's rolling 60m window cools before 1 gentle probe
    // - 98%+ or #4 error: pause at least 10 min so we NEVER step 98% -> 100% every 2 minutes!
    const minPauseMs = (isAppErr || effAu.maxPct >= 98) ? 600000 : 300000;
    const waitMs = isAppBlock
      ? Math.max(minPauseMs, computeBackoffMs({ backoffLevel: 0, estimatedRegainMin: parsedHeaders?.estimatedRegainMin || 0, retryAfterSec: parsedHeaders?.retryAfterSec || 0, baseSec: 300 }))
      : 0;
    stmts.push(
      env.DB.prepare(
        `INSERT INTO rate_limit_state
          (scope, call_count_pct, cpu_pct, total_time_pct, estimated_regain_min, blocked_until, block_reason, backoff_level, last_header_json, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(scope) DO UPDATE SET
           call_count_pct = excluded.call_count_pct,
           cpu_pct = excluded.cpu_pct,
           total_time_pct = excluded.total_time_pct,
           estimated_regain_min = excluded.estimated_regain_min,
           blocked_until = CASE WHEN excluded.blocked_until > 0 THEN MAX(rate_limit_state.blocked_until, excluded.blocked_until) ELSE 0 END,
           block_reason = excluded.block_reason,
           backoff_level = CASE WHEN excluded.blocked_until > 0 THEN MIN(7, rate_limit_state.backoff_level + 1) ELSE 0 END,
           last_header_json = excluded.last_header_json,
           updated_at = excluded.updated_at`
      ).bind(
        appScope,
        effAu.call_count, effAu.total_cputime, effAu.total_time,
        Number(parsedHeaders?.estimatedRegainMin || 0),
        isAppBlock ? now + waitMs : 0,
        isAppBlock ? (errorInfo?.reason || `استهلاك التطبيق ${Math.round(effAu.maxPct)}%`) : '',
        isAppBlock ? 1 : 0,
        JSON.stringify(effAu),
        now
      )
    );
  }

  // 3. Update Per-Account Rate Limit State from X-Business-Use-Case-Usage or Account Rate Limit Error
  const bu = parsedHeaders?.bucUsage || null;
  const isAccErr = !!(errorInfo?.isRateLimit && errorInfo.scopeKind === 'account');
  if (accountId && (isAccErr || (bu && (bu.maxPct >= 40 || kind === 'private_reply')))) {
    const accScope = `account:${accountId}`;
    const effBu = bu || { call_count: 100, total_cputime: 0, total_time: 0, estimated_time_to_regain_access: 5, maxPct: 100 };
    const isAccBlock = isAccErr || effBu.maxPct >= META_POLICY.hardPausePct || (effBu.estimated_time_to_regain_access || 0) > 0;
    const waitMs = isAccBlock
      ? computeBackoffMs({ backoffLevel: 0, estimatedRegainMin: effBu.estimated_time_to_regain_access || 0, retryAfterSec: parsedHeaders?.retryAfterSec || 0, baseSec: 60 })
      : 0;
    stmts.push(
      env.DB.prepare(
        `INSERT INTO rate_limit_state
          (scope, call_count_pct, cpu_pct, total_time_pct, estimated_regain_min, blocked_until, block_reason, backoff_level, last_header_json, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(scope) DO UPDATE SET
           call_count_pct = excluded.call_count_pct,
           cpu_pct = excluded.cpu_pct,
           total_time_pct = excluded.total_time_pct,
           estimated_regain_min = excluded.estimated_regain_min,
           blocked_until = CASE WHEN excluded.blocked_until > 0 THEN MAX(rate_limit_state.blocked_until, excluded.blocked_until) ELSE 0 END,
           block_reason = excluded.block_reason,
           backoff_level = CASE WHEN excluded.blocked_until > 0 THEN MIN(7, rate_limit_state.backoff_level + 1) ELSE 0 END,
           last_header_json = excluded.last_header_json,
           updated_at = excluded.updated_at`
      ).bind(
        accScope,
        effBu.call_count, effBu.total_cputime, effBu.total_time,
        Number(effBu.estimated_time_to_regain_access || 0),
        isAccBlock ? now + waitMs : 0,
        isAccBlock ? (errorInfo?.reason || `استهلاك الحساب ${Math.round(effBu.maxPct)}%`) : '',
        isAccBlock ? 1 : 0,
        JSON.stringify(effBu),
        now
      )
    );
  }

  if (stmts.length) {
    await env.DB.batch(stmts);
    if (budget) budget.useQuery(0, stmts.length, stmts.length);
  }

  // 4. Accumulate into budget if present (flushed in 1 single query at end of invocation!), else persist immediately
  const isDmKind = kind === 'private_reply' || kind === 'dm_postback' || kind === 'dm_story_reply' || kind === 'dm_keyword_reply' || kind === 'dm_followup' || kind === 'dm_manual';
  if (budget) {
    budget.metaCalls += 1;
    if (isDmKind) budget.metaPrivateReplies += 1;
    if (kind === 'comment_reply') budget.metaCommentReplies += 1;
    if (kind === 'profile') budget.metaProfileCalls += 1;
    if (!ok) budget.metaErrors += 1;
    if (errorInfo?.isRateLimit) budget.metaRateLimits += 1;
  } else {
    await recordDailyMetrics(env, {
      metaCalls: 1,
      metaPrivateReplies: isDmKind ? 1 : 0,
      metaCommentReplies: kind === 'comment_reply' ? 1 : 0,
      metaProfileCalls: kind === 'profile' ? 1 : 0,
      metaErrors: ok ? 0 : 1,
      metaRateLimits: errorInfo?.isRateLimit ? 1 : 0
    });
  }
}

/**
 * Unified Adaptive Meta Graph API Fetcher
 * Used across EVERY Meta API call (private replies, comment replies, profiles, sync, OAuth checks).
 */
export async function metaApiFetch(env, {
  url,
  method = 'GET',
  headers = {},
  body = undefined,
  accountId = '',
  metaAppKey = 'primary',
  endpoint = '',
  kind = 'other',
  accountMaxPerHour = 700,
  tokenType = 'page',
  bypassGate = false,
  forcePersistApp = false,
  budget = null
}) {
  if (budget && !budget.canFetch(1)) {
    const err = new Error('SUBREQUEST_BUDGET_REACHED');
    err.isBudgetExhausted = true;
    err.retryable = true;
    throw err;
  }

  if (!bypassGate) {
    const gate = await checkRateGate(env, { accountId, metaAppKey, kind, accountMaxPerHour, tokenType }, budget);
    if (!gate.allowed) {
      const err = new Error(gate.reason || 'META_RATE_LIMIT_GATED');
      err.isRateLimit = true;
      err.scopeKind = gate.mode.includes('app') ? 'app' : 'account';
      err.retryAfterMs = gate.retryAfterMs || 60000;
      err.gated = true;
      throw err;
    }
  }

  if (budget) budget.useFetch(1);
  let res;
  try {
    res = await fetch(url, { method, headers, body });
  } catch (netErr) {
    await persistMetaTelemetry(env, {
      accountId, metaAppKey, endpoint, kind, status: 0, ok: false,
      parsedHeaders: null,
      errorInfo: { isRateLimit: false, transient: true, reason: netErr.message }
    }, budget);
    const err = new Error(`فشل الاتصال بـ Meta: ${netErr.message}`);
    err.transient = true;
    err.retryable = true;
    throw err;
  }

  const parsedHeaders = parseMetaUsageHeaders(res.headers);
  const data = await res.json().catch(() => ({}));
  const hasErr = !res.ok || !!data?.error;

  if (hasErr) {
    const errInfo = classifyMetaError(res.status, data?.error || {}, parsedHeaders);
    await persistMetaTelemetry(env, {
      accountId, metaAppKey, endpoint, kind, status: res.status, ok: false,
      parsedHeaders, errorInfo: errInfo, forcePersistApp
    }, budget);

    const err = new Error(errInfo.message);
    err.isRateLimit = errInfo.isRateLimit;
    err.scopeKind = errInfo.scopeKind;
    err.code = errInfo.code;
    err.subcode = errInfo.subcode;
    err.retryable = errInfo.retryable;
    err.transient = !!errInfo.transient;
    err.policyError = !!errInfo.policyError;
    err.userTokenAlert = !!errInfo.userTokenAlert;
    err.retryAfterMs = errInfo.isRateLimit
      ? computeBackoffMs({ estimatedRegainMin: parsedHeaders.estimatedRegainMin, retryAfterSec: parsedHeaders.retryAfterSec })
      : (errInfo.transient ? computeBackoffMs({ baseSec: 20, maxSec: 600 }) : 0);
    err.usage = parsedHeaders;
    throw err;
  }

  await persistMetaTelemetry(env, {
    accountId, metaAppKey, endpoint, kind, status: res.status, ok: true,
    parsedHeaders, errorInfo: null, forcePersistApp
  }, budget);

  return {
    data,
    usage: parsedHeaders,
    nearLimit: parsedHeaders.maxPct >= META_POLICY.throttlePct,
    softPace: parsedHeaders.maxPct >= META_POLICY.softPacePct
  };
}

/**
 * Fetch active blocked scopes AND per-account max eligible priority so Cron:
 * 1) Never lets a blocked Meta App / Account head-of-line block healthy accounts in SQL!
 * 2) Never wastes Cron slots or D1 writes pulling Priority 3/4 jobs before pressure cools down (<65% / <50%)!
 */
export async function getBlockedScopes(env, accounts = [], budget = null) {
  if (!env?.DB) return { appBlocked: false, blockedAppKeys: [], blockedAccountIds: [], maxPriorityByAccount: {} };
  await ensureRelationalSchema(env, budget);
  const now = Date.now();
  const res = await env.DB.prepare(
    `SELECT scope, call_count_pct, cpu_pct, total_time_pct, blocked_until, backoff_level, updated_at FROM rate_limit_state`
  ).all();
  if (budget) budget.useQuery(res?.results?.length || 1, 0, 1);

  const stateByScope = new Map((res?.results || []).map(r => [String(r.scope || ''), r]));
  const blockedAppKeys = new Set();
  const blockedAccountIds = new Set();
  const probingAccountIds = new Set();

  const SOFT_PROBE_DELAY_MS = 15 * 60 * 1000;
  const HOT_PROBE_WINDOW_MS = 60 * 60 * 1000;
  const getProbeStage = (st) => {
    if (!st) return 'none';
    const ageMs = now - Number(st.updated_at || 0);
    if (ageMs >= HOT_PROBE_WINDOW_MS) return 'none';
    const rawPct = Math.max(Number(st.call_count_pct || 0), Number(st.cpu_pct || 0), Number(st.total_time_pct || 0));
    const expiredHot = Number(st.blocked_until || 0) <= now && Number(st.backoff_level || 0) > 0 && rawPct >= META_POLICY.hardPausePct;
    if (!expiredHot) return 'none';
    return ageMs < SOFT_PROBE_DELAY_MS ? 'hot' : 'soft';
  };

  const getFreshPct = (st) => {
    if (!st) return 0;
    const wasBlockedAndExpired = Number(st.blocked_until || 0) <= now && Number(st.backoff_level || 0) > 0;
    if (wasBlockedAndExpired) return 0;
    if ((now - Number(st.updated_at || 0)) >= 15 * 60 * 1000) return 0;
    return Math.max(Number(st.call_count_pct || 0), Number(st.cpu_pct || 0), Number(st.total_time_pct || 0));
  };

  for (const r of res?.results || []) {
    const sc = String(r.scope || '');
    const isBlocked = Number(r.blocked_until || 0) > now || getFreshPct(r) >= META_POLICY.hardPausePct;
    if (!isBlocked) continue;
    if (sc === 'app') {
      blockedAppKeys.add('primary');
    } else if (sc.startsWith('app:')) {
      blockedAppKeys.add(sc.slice('app:'.length));
    } else if (sc.startsWith('account:')) {
      blockedAccountIds.add(sc.slice('account:'.length));
    }
  }

  const maxPriorityByAccount = {};
  for (const acc of accounts || []) {
    const key = String(acc.metaAppKey || 'primary').toLowerCase();
    if (blockedAppKeys.has(key)) blockedAccountIds.add(acc.id);
    const appScope = normalizeAppScope(key);
    const appSt = stateByScope.get(appScope);
    const accSt = stateByScope.get(`account:${acc.id}`);
    const appPct = getFreshPct(appSt);
    const accPct = getFreshPct(accSt);
    const appStage = getProbeStage(appSt);
    const accStage = getProbeStage(accSt);
    const hotProbe = appStage === 'hot' || accStage === 'hot';
    const softProbe = !hotProbe && (appStage === 'soft' || accStage === 'soft');
    if (hotProbe || softProbe) probingAccountIds.add(acc.id);
    const worstPct = Math.max(appPct, accPct, hotProbe ? META_POLICY.throttlePct : 0);
    if (worstPct >= META_POLICY.softPacePct) {
      maxPriorityByAccount[acc.id] = 2; // Skip claiming Priority 3 & 4 until < 65% (also during post-95% single-job probe!)
    } else if (worstPct >= 50) {
      maxPriorityByAccount[acc.id] = 3; // Skip claiming Priority 4 until < 50%
    } else {
      maxPriorityByAccount[acc.id] = 4; // Calm: all priorities 1-4 eligible
    }
  }
  const allAccountsBlocked = (accounts || []).length > 0 && (accounts || []).every(a => blockedAccountIds.has(a.id));
  return {
    appBlocked: allAccountsBlocked || ((accounts || []).length === 0 && blockedAppKeys.has('primary')),
    blockedAppKeys: [...blockedAppKeys],
    blockedAccountIds: [...blockedAccountIds],
    probingAccountIds: [...probingAccountIds],
    maxPriorityByAccount
  };
}

/**
 * Build full live Usage & Limits telemetry payload for Settings -> Usage & Limits (zero secrets!).
 */
export async function buildUsageAndLimitsReport(env, db, budget = null) {
  const now = Date.now();
  const oneHrAgo = now - 3600 * 1000;
  const today = new Date(now).toISOString().slice(0, 10);

  let rateStates = [];
  let accHourCounts = [];
  let appScopeHourCounts = [];
  let appHourTotals = { total: 0, priv: 0, cmt: 0, prof: 0, errs: 0 };
  let dailyRow = null;
  let storageBytes = 0;
  let tableCounts = { inboxThreads: 0, inboxMessages: 0, contacts: 0, logs: 0, dedup: 0, cache: 0 };
  let queueSummary = {
    pending: 0,
    processing: 0,
    failed: 0,
    expired: 0,
    done24h: 0,
    nextRunAt: 0,
    byAccount: {},
    byPriority: { directDm: 0, newComments: 0, deferredPublic: 0, repeatJobs: 0 },
    items: []
  };

  if (env?.DB) {
    await ensureRelationalSchema(env, budget);
    const [rStates, rAccHr, rAppHr, rScopeHr, rDaily, rStoreSz, rCounts, rQStatus, rQAcc, rQPriority, rQItems] = await env.DB.batch([
      env.DB.prepare(`SELECT * FROM rate_limit_state`),
      env.DB.prepare(
        `SELECT account_id,
                COUNT(*) AS calls_1h,
                SUM(CASE WHEN kind IN ('private_reply', 'dm_story_reply', 'dm_keyword_reply', 'dm_postback', 'dm_followup') THEN 1 ELSE 0 END) AS priv_1h,
                SUM(CASE WHEN kind = 'comment_reply' THEN 1 ELSE 0 END) AS cmt_1h,
                SUM(CASE WHEN kind = 'profile' THEN 1 ELSE 0 END) AS prof_1h,
                SUM(CASE WHEN ok = 0 THEN 1 ELSE 0 END) AS errs_1h
         FROM api_call_events WHERE ts > ? GROUP BY account_id`
      ).bind(oneHrAgo),
      env.DB.prepare(
        `SELECT COUNT(*) AS total,
                SUM(CASE WHEN kind IN ('private_reply', 'dm_story_reply', 'dm_keyword_reply', 'dm_postback', 'dm_followup') THEN 1 ELSE 0 END) AS priv,
                SUM(CASE WHEN kind = 'comment_reply' THEN 1 ELSE 0 END) AS cmt,
                SUM(CASE WHEN kind = 'profile' THEN 1 ELSE 0 END) AS prof,
                SUM(CASE WHEN ok = 0 THEN 1 ELSE 0 END) AS errs
         FROM api_call_events WHERE ts > ?`
      ).bind(oneHrAgo),
      env.DB.prepare(
        `SELECT scope, COUNT(*) AS total,
                SUM(CASE WHEN kind IN ('private_reply', 'dm_story_reply', 'dm_keyword_reply', 'dm_postback', 'dm_followup') THEN 1 ELSE 0 END) AS priv,
                SUM(CASE WHEN kind = 'profile' THEN 1 ELSE 0 END) AS prof,
                SUM(CASE WHEN ok = 0 THEN 1 ELSE 0 END) AS errs
         FROM api_call_events WHERE ts > ? GROUP BY scope`
      ).bind(oneHrAgo),
      env.DB.prepare(`SELECT * FROM cf_daily_metrics WHERE date = ?`).bind(today),
      env.DB.prepare(`SELECT SUM(length(v)) AS total_bytes FROM rf_store`),
      env.DB.prepare(
        `SELECT
           (SELECT COUNT(*) FROM inbox_threads) AS threads,
           (SELECT COUNT(*) FROM inbox_messages) AS msgs,
           (SELECT COUNT(*) FROM contacts_tbl) AS contacts,
           (SELECT COUNT(*) FROM activity_logs) AS logs,
           (SELECT COUNT(*) FROM event_dedup) AS dedup,
           (SELECT COUNT(*) FROM meta_user_cache) AS cache`
      ),
      env.DB.prepare(
        `SELECT status, COUNT(*) AS cnt, MIN(next_run_at) AS next_at
         FROM delivery_queue
         WHERE status IN ('pending', 'processing', 'failed', 'expired') OR (status = 'done' AND updated_at > ?)
         GROUP BY status`
      ).bind(now - 24 * 3600 * 1000),
      env.DB.prepare(`SELECT account_id, COUNT(*) AS cnt FROM delivery_queue WHERE status IN ('pending', 'processing') GROUP BY account_id`),
      env.DB.prepare(
        `SELECT account_id, comment_id, priority, dm_done, public_reply_done, COUNT(*) AS cnt
         FROM delivery_queue
         WHERE status IN ('pending', 'processing')
         GROUP BY account_id, (CASE WHEN comment_id LIKE 'dm:%' THEN 1 ELSE 0 END), priority, dm_done, public_reply_done`
      ),
      env.DB.prepare(
        `SELECT id, comment_id, username, account_id, comment_text, automation_name, priority, dm_done, public_reply_done, next_run_at, last_error, status
         FROM delivery_queue
         WHERE status IN ('pending', 'processing')
         ORDER BY priority ASC, comment_created_at ASC, created_at ASC
         LIMIT 15`
      )
    ]);
    if (budget) budget.useQuery(40, 0, 11);

    rateStates = rStates?.results || [];
    accHourCounts = rAccHr?.results || [];
    appScopeHourCounts = rScopeHr?.results || [];
    const ahr = rAppHr?.results?.[0] || {};
    appHourTotals = {
      total: Number(ahr.total || 0),
      priv: Number(ahr.priv || 0),
      cmt: Number(ahr.cmt || 0),
      prof: Number(ahr.prof || 0),
      errs: Number(ahr.errs || 0)
    };
    dailyRow = rDaily?.results?.[0] || null;
    storageBytes = Number(rStoreSz?.results?.[0]?.total_bytes || 0);
    const tc = rCounts?.results?.[0] || {};
    tableCounts = {
      inboxThreads: Number(tc.threads || 0),
      inboxMessages: Number(tc.msgs || 0),
      contacts: Number(tc.contacts || 0),
      logs: Number(tc.logs || 0),
      dedup: Number(tc.dedup || 0),
      cache: Number(tc.cache || 0)
    };
    // Approximate relational bytes on top of rf_store
    storageBytes += (tableCounts.inboxMessages * 220) + (tableCounts.contacts * 280) + (tableCounts.logs * 260) + (tableCounts.dedup * 64) + (tableCounts.cache * 130);

    for (const r of rQStatus?.results || []) {
      if (r.status === 'pending') { queueSummary.pending = Number(r.cnt || 0); queueSummary.nextRunAt = Number(r.next_at || 0); }
      else if (r.status === 'processing') queueSummary.processing = Number(r.cnt || 0);
      else if (r.status === 'failed') queueSummary.failed = Number(r.cnt || 0);
      else if (r.status === 'expired') queueSummary.expired = Number(r.cnt || 0);
      else if (r.status === 'done') queueSummary.done24h = Number(r.cnt || 0);
    }
    for (const r of rQAcc?.results || []) {
      queueSummary.byAccount[r.account_id] = Number(r.cnt || 0);
    }
    const accToAppKey = new Map((db.accounts || []).map(a => [a.id, a.metaAppKey || 'primary']));
    queueSummary.byApp = {};
    for (const r of rQPriority?.results || []) {
      const cnt = Number(r.cnt || 0);
      const pr = Number(r.priority || 2);
      const isDirect = String(r.comment_id || '').startsWith('dm:');
      const aKey = accToAppKey.get(r.account_id) || 'primary';
      if (!queueSummary.byApp[aKey]) queueSummary.byApp[aKey] = { directDm: 0, newComments: 0, deferredPublic: 0, repeatJobs: 0, total: 0 };
      queueSummary.byApp[aKey].total += cnt;
      if (pr >= 4) {
        queueSummary.byPriority.repeatJobs += cnt;
        queueSummary.byApp[aKey].repeatJobs += cnt;
      } else if (pr === 3 || (Number(r.dm_done || 0) === 1 && Number(r.public_reply_done || 0) === 0)) {
        queueSummary.byPriority.deferredPublic += cnt;
        queueSummary.byApp[aKey].deferredPublic += cnt;
      } else if (pr === 1 || isDirect) {
        queueSummary.byPriority.directDm += cnt;
        queueSummary.byApp[aKey].directDm += cnt;
      } else {
        queueSummary.byPriority.newComments += cnt;
        queueSummary.byApp[aKey].newComments += cnt;
      }
    }
    queueSummary.items = (rQItems?.results || []).map(r => ({
      id: r.id,
      username: r.username || 'user',
      accountId: r.account_id || '',
      metaAppKey: accToAppKey.get(r.account_id) || 'primary',
      isDirectDm: String(r.comment_id || '').startsWith('dm:'),
      commentText: String(r.comment_text || '').slice(0, 80),
      automationName: r.automation_name || '',
      priority: Number(r.priority || 1),
      dmDone: Number(r.dm_done || 0) === 1,
      publicReplyDone: Number(r.public_reply_done || 0) === 1,
      nextRunAt: Number(r.next_run_at || 0),
      lastError: r.last_error || '',
      status: r.status || 'pending'
    }));
  }

  const stateByScope = new Map(rateStates.map(s => [s.scope, s]));
  const hrByAcc = new Map(accHourCounts.map(c => [c.account_id, c]));
  const hrByScope = new Map(appScopeHourCounts.map(c => [c.scope, c]));
  const appSt = stateByScope.get('app') || null;
  const maxDmsPerHour = Math.min(META_POLICY.privateReplyHourlyCeiling, Math.max(50, Number(db.settings?.maxDmsPerHour || 700)));

  // Build configured Meta Apps list (Primary + any secondary isolated apps)
  const rawApps = [];
  if (db.settings?.metaAppId) {
    rawApps.push({ key: 'primary', label: 'تطبيق ميتا الرئيسي', appId: db.settings.metaAppId, hasSecret: !!db.settings.appSecret });
  }
  for (const ma of db.settings?.metaApps || []) {
    if (!ma?.key || ma.key === 'primary') continue;
    rawApps.push({ key: ma.key, label: ma.label || ma.key, appId: ma.appId || '', hasSecret: !!ma.appSecret });
  }
  const appLabelMap = new Map(rawApps.map(a => [a.key, a.label]));

  const USAGE_WINDOW_MS = 60 * 60 * 1000;
  const isFreshUsage = (st) => !!(st && (Number(st.blocked_until || 0) > now || (now - Number(st.updated_at || 0)) < USAGE_WINDOW_MS));

  const metaAppsReport = rawApps.map(ma => {
    const scope = normalizeAppScope(ma.key);
    const st = stateByScope.get(scope) || null;
    const hr = hrByScope.get(scope) || {};
    const bUntil = Number(st?.blocked_until || 0) > now ? Number(st.blocked_until) : 0;
    const fresh = isFreshUsage(st);
    const callCountPct = fresh ? Number(st?.call_count_pct || 0) : 0;
    const cpuPct = fresh ? Number(st?.cpu_pct || 0) : 0;
    const totalTimePct = fresh ? Number(st?.total_time_pct || 0) : 0;
    const maxPct = Math.max(callCountPct, cpuPct, totalTimePct);
    const assigned = (db.accounts || []).filter(a => (a.metaAppKey || 'primary') === ma.key).map(a => a.handle || a.name);
    const appTrafficPct = Math.min(100, Math.round(bUntil ? Math.max(maxPct, 95) : maxPct));
    const appTrafficMode = (bUntil || appTrafficPct >= META_POLICY.hardPausePct)
      ? 'full_queue'
      : (appTrafficPct >= META_POLICY.throttlePct ? 'dm_priority' : 'normal');
    const appQueue = (queueSummary.byApp && queueSummary.byApp[ma.key]) || { directDm: 0, newComments: 0, deferredPublic: 0, repeatJobs: 0, total: 0 };
    return {
      key: ma.key,
      label: ma.label,
      appId: ma.appId,
      hasSecret: ma.hasSecret,
      assignedAccounts: assigned,
      callCountPct,
      cpuPct,
      totalTimePct,
      maxPct,
      trafficPct: appTrafficPct,
      trafficMode: appTrafficMode,
      queue: appQueue,
      calls1h: Number(hr.total || 0),
      privateReplies1h: Number(hr.priv || 0),
      profileCalls1h: Number(hr.prof || 0),
      errors1h: Number(hr.errs || 0),
      blockedUntil: bUntil,
      blockReason: bUntil ? (st?.block_reason || '') : '',
      updatedAt: Number(st?.updated_at || 0)
    };
  });

  const accounts = (db.accounts || []).map(acc => {
    const st = stateByScope.get(`account:${acc.id}`) || null;
    const hr = hrByAcc.get(acc.id) || {};
    const calls1h = Number(hr.calls_1h || 0);
    const priv1h = Number(hr.priv_1h || 0);
    const cmt1h = Number(hr.cmt_1h || 0);
    const prof1h = Number(hr.prof_1h || 0);
    const errs1h = Number(hr.errs_1h || 0);
    const blockedUntil = Number(st?.blocked_until || 0);
    const isBlocked = blockedUntil > now;
    const fresh = isFreshUsage(st);
    const bucCallPct = fresh ? Number(st?.call_count_pct || 0) : 0;
    const bucCpuPct = fresh ? Number(st?.cpu_pct || 0) : 0;
    const bucTimePct = fresh ? Number(st?.total_time_pct || 0) : 0;
    const maxPct = Math.max(bucCallPct, bucCpuPct, bucTimePct);
    const queued = queueSummary.byAccount[acc.id] || 0;
    const effectiveCap = acc.platform === 'instagram' ? maxDmsPerHour : Math.max(200, maxDmsPerHour);
    const estDrainMin = queued > 0 ? Math.max(2, Math.ceil(queued / 4) * 2) : 0;
    const metaAppKey = acc.metaAppKey || 'primary';

    return {
      id: acc.id,
      name: acc.name || acc.handle,
      handle: acc.handle || '',
      platform: acc.platform || 'instagram',
      metaAppKey,
      metaAppLabel: appLabelMap.get(metaAppKey) || 'التطبيق الرئيسي',
      connectedVia: acc.connectedVia || 'simulator',
      hasToken: !!acc.accessToken, // NEVER expose token string!
      tokenType: acc.tokenType || (acc.pageId || acc.platform === 'facebook' ? 'page' : 'unknown'),
      tokenCheckedAt: acc.tokenCheckedAt || '',
      preferredDmTemplate: acc.preferredDmTemplate || (acc.platform === 'instagram' ? 'generic' : 'button'),
      webhookSubscribed: !!acc.webhookSubscribed,
      calls1h,
      privateReplies1h: priv1h,
      commentReplies1h: cmt1h,
      profileCalls1h: prof1h,
      errors1h: errs1h,
      privateReplyCap: effectiveCap,
      officialPrivateReplyCap: META_POLICY.privateReplyHourlyCeiling,
      bucUsage: {
        callCountPct: bucCallPct,
        cpuPct: bucCpuPct,
        totalTimePct: bucTimePct,
        maxPct,
        estimatedRegainMin: fresh ? Number(st?.estimated_regain_min || 0) : 0,
        updatedAt: Number(st?.updated_at || 0)
      },
      queued,
      estDrainMin,
      status: isBlocked ? 'blocked' : (maxPct >= META_POLICY.throttlePct ? 'throttled' : (acc.connectedVia === 'oauth' ? 'healthy' : 'disconnected')),
      blockedUntil: isBlocked ? blockedUntil : 0,
      blockReason: isBlocked ? (st?.block_reason || 'تقييد مؤقت') : ''
    };
  });

  // Compute ETA for total queue (Cron runs every 2 min, ~4 jobs/run strictly within CF Free 50 D1 queries & 50 subrequests!)
  const totalQueued = queueSummary.pending + queueSummary.processing;
  const cronJobsPerRun = 6;
  const estTotalDrainMin = totalQueued > 0 ? Math.max(2, Math.ceil(totalQueued / cronJobsPerRun) * 2) : 0;

  const appBlockedUntil = Number(appSt?.blocked_until || 0) > now ? Number(appSt.blocked_until) : 0;
  const appFresh = isFreshUsage(appSt);
  const appCallPct = appFresh ? Number(appSt?.call_count_pct || 0) : 0;
  const appCpuPct = appFresh ? Number(appSt?.cpu_pct || 0) : 0;
  const appTimePct = appFresh ? Number(appSt?.total_time_pct || 0) : 0;
  const appUsage = {
    callCountPct: appCallPct,
    cpuPct: appCpuPct,
    totalTimePct: appTimePct,
    maxPct: Math.max(appCallPct, appCpuPct, appTimePct),
    blockedUntil: appBlockedUntil,
    blockReason: appBlockedUntil ? (appSt?.block_reason || '') : '',
    updatedAt: Number(appSt?.updated_at || 0),
    calls1h: appHourTotals.total,
    privateReplies1h: appHourTotals.priv,
    commentReplies1h: appHourTotals.cmt,
    profileCalls1h: appHourTotals.prof,
    errors1h: appHourTotals.errs
  };

  // Build actionable Arabic alerts across ALL configured Meta Apps (Primary + Gaming + any secondary apps!)
  const alerts = [];
  const appsToAlert = metaAppsReport.length
    ? metaAppsReport
    : [{ key: 'primary', label: 'التطبيق الرئيسي', blockedUntil: appBlockedUntil, blockReason: appUsage.blockReason, maxPct: appUsage.maxPct }];
  for (const ma of appsToAlert) {
    if (ma.blockedUntil > now) {
      alerts.push({
        level: 'danger',
        text: `${ma.label} في تهدئة مؤقتة (${ma.blockReason || `ضغط ${Math.round(ma.maxPct)}%`}) — يستأنف الفحص التلقائي خلال ${Math.max(1, Math.ceil((ma.blockedUntil - now) / 60000))} دقيقة.`
      });
    } else if (ma.maxPct >= META_POLICY.hardPausePct) {
      alerts.push({
        level: 'danger',
        text: `${ma.label} وصل ${Math.round(ma.maxPct)}% — وضع الطابور الكامل نشط (كل التفاعلات محفوظة وتتفرغ تلقائيًا عند الهدوء).`
      });
    } else if (ma.maxPct >= META_POLICY.throttlePct) {
      alerts.push({
        level: 'warn',
        text: `${ma.label} وصل ${Math.round(ma.maxPct)}% — تم تفعيل أولوية الخاص وتأجيل الرد على الكومنت للهدوء.`
      });
    }
  }
  for (const a of accounts) {
    if (a.status === 'blocked') {
      alerts.push({ level: 'danger', text: `الحساب ${a.handle} في تقييد مؤقت (${a.blockReason}) — يستأنف خلال ${Math.max(1, Math.ceil((a.blockedUntil - now) / 60000))} دقيقة، وباقي الحسابات شغالة طبيعي.` });
    } else if (a.connectedVia === 'oauth' && a.tokenType === 'user') {
      alerts.push({ level: 'warn', text: `الحساب ${a.handle} يعمل بـ User Token بدل Page Token — ده بيحسبه ضمن حد 200 طلب/ساعة للتطبيق؛ يُنصح بإعادة ربطه بصفحة فيسبوك.` });
    } else if (a.privateReplies1h >= Math.round(a.privateReplyCap * 0.8)) {
      alerts.push({ level: 'warn', text: `الحساب ${a.handle} استهلك ${a.privateReplies1h} من ${a.privateReplyCap} رد خاص هذه الساعة.` });
    }
  }
  const cfWorkerToday = Number(dailyRow?.worker_requests || db.dailyRequests?.count || 0);
  const cfD1WritesToday = Number(dailyRow?.d1_writes || 0);
  const cfD1ReadsToday = Number(dailyRow?.d1_reads || 0);
  if (cfD1WritesToday >= 75000) {
    alerts.push({ level: 'warn', text: `كتابة قاعدة البيانات اليوم وصلت ${cfD1WritesToday.toLocaleString()} من 100,000 صف مجاني.` });
  }
  if (cfWorkerToday >= 75000) {
    alerts.push({ level: 'warn', text: `طلبات السيرفر اليوم وصلت ${cfWorkerToday.toLocaleString()} من 100,000 طلب مجاني.` });
  }

  // Compute overall live Traffic Protection Mode across apps & accounts for the Visual Traffic Monitor!
  const peakAppPct = metaAppsReport.reduce((m, a) => Math.max(m, Number(a.maxPct || 0)), Number(appUsage.maxPct || 0));
  const anyBlocked = !!appBlockedUntil || metaAppsReport.some(a => !!a.blockedUntil) || accounts.some(a => a.status === 'blocked');
  const trafficPct = Math.min(100, Math.round(anyBlocked ? Math.max(peakAppPct, 95) : peakAppPct));
  const trafficMode = (anyBlocked || trafficPct >= META_POLICY.hardPausePct)
    ? 'full_queue'
    : (trafficPct >= META_POLICY.throttlePct ? 'dm_priority' : 'normal');

  return {
    generatedAt: new Date(now).toISOString(),
    meta: {
      app: appUsage,
      apps: metaAppsReport,
      accounts,
      traffic: {
        mode: trafficMode,
        peakPct: trafficPct,
        dmPriorityThresholdPct: META_POLICY.throttlePct,
        fullQueueThresholdPct: META_POLICY.hardPausePct,
        publicBackfillResumePct: META_POLICY.softPacePct,
        repeatResumePct: 50
      },
      policy: {
        privateReplyCeilingPerHour: META_POLICY.privateReplyHourlyCeiling,
        privateReplyWindowDays: 7,
        messagingWindowHours: 24,
        appLevelFormula: '200 × عدد المستخدمين النشطين / ساعة (للـ User Tokens وبعض نقاط IG)'
      }
    },
    queue: {
      ...queueSummary,
      totalActive: totalQueued,
      estDrainMin: estTotalDrainMin,
      cronIntervalMin: 2,
      maxBatchPerCron: cronJobsPerRun
    },
    cloudflare: {
      date: today,
      plan: 'Cloudflare Free Plan ($0/month)',
      measurementNote: 'أرقام الطلبات والكتابة مقاسة فعليًا داخل Worker، وأرقام قراءة صفوف D1 وحجم التخزين تقديرية قريبة من الفعلي.',
      workerRequests: { used: cfWorkerToday, limit: 100000, measured: true },
      webhookRequests: Number(dailyRow?.webhook_requests || 0),
      cronRuns: Number(dailyRow?.cron_runs || 0),
      d1RowReads: { used: cfD1ReadsToday, limit: 5000000, measured: false },
      d1RowWrites: { used: cfD1WritesToday, limit: 100000, measured: true },
      kvWrites: { used: Number(dailyRow?.kv_ops || 0), limit: 1000, measured: true },
      storageBytes: { used: storageBytes, limit: 500 * 1024 * 1024, measured: false },
      metaCallsToday: Math.max(Number(dailyRow?.meta_calls || 0), appHourTotals.total),
      metaPrivateRepliesToday: Math.max(Number(dailyRow?.meta_private_replies || 0), appHourTotals.priv),
      metaCommentRepliesToday: Math.max(Number(dailyRow?.meta_comment_replies || 0), appHourTotals.cmt),
      metaProfileCallsToday: Math.max(Number(dailyRow?.meta_profile_calls || 0), appHourTotals.prof),
      metaErrorsToday: Math.max(Number(dailyRow?.meta_errors || 0), appHourTotals.errs),
      metaRateLimitsToday: Number(dailyRow?.meta_rate_limits || 0),
      tableCounts
    },
    alerts
  };
}
