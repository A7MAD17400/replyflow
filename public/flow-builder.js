/**
 * ManyChat-style Interactive Floating Nodes Flow Builder
 */
window.FlowBuilder = (function () {
  let flow = { nodes: [], edges: [] };
  let history = [];
  let redoStack = [];
  let selectedNodeId = null;

  let hoveredNodeId = null;
  let lastSpawnedId = null;
  let isDirty = false;

  function markDirty() {
    isDirty = true;
    const pill = document.getElementById('autosavePill');
    if (pill) {
      pill.classList.remove('saved');
      pill.textContent = 'تغييرات غير محفوظة · اضغط حفظ';
    }
    const saveBtn = document.getElementById('saveAutoBtn');
    if (saveBtn) saveBtn.classList.add('has-unsaved');
  }

  function markSaved() {
    isDirty = false;
    const pill = document.getElementById('autosavePill');
    if (pill) {
      pill.classList.add('saved');
      pill.textContent = 'تم الحفظ ✓';
    }
    const saveBtn = document.getElementById('saveAutoBtn');
    if (saveBtn) saveBtn.classList.remove('has-unsaved');
  }

  function updateHistoryButtons() {
    const uBtn = document.getElementById('undoFlowBtn');
    const rBtn = document.getElementById('redoFlowBtn');
    if (uBtn) uBtn.disabled = history.length === 0;
    if (rBtn) rBtn.disabled = redoStack.length === 0;
  }

  function pushHistory() {
    history.push(JSON.stringify(flow));
    if (history.length > 40) history.shift();
    redoStack = [];
    markDirty();
    updateHistoryButtons();
  }

  function undo() {
    if (!history.length) return;
    redoStack.push(JSON.stringify(flow));
    flow = JSON.parse(history.pop());
    render();
    if (selectedNodeId) {
      const n = flow.nodes.find(x => x.id === selectedNodeId);
      if (n) renderInspector(n); else closeInspector();
    }
    updateHistoryButtons();
  }

  function redo() {
    if (!redoStack.length) return;
    history.push(JSON.stringify(flow));
    flow = JSON.parse(redoStack.pop());
    render();
    if (selectedNodeId) {
      const n = flow.nodes.find(x => x.id === selectedNodeId);
      if (n) renderInspector(n); else closeInspector();
    }
    updateHistoryButtons();
  }
  let zoom = 1;
  let pan = { x: 0, y: 0 };

  let draggingNode = null;
  let dragOffset = { x: 0, y: 0 };
  let isPanning = false;
  let panStart = { x: 0, y: 0 };
  let connectingFrom = null; // { nodeId, port, x, y, moved }
  let tempMousePos = null;
  let magneticTargetNodeId = null; // node hovered while dragging a wire (drop anywhere on node!)
  let invalidTargetHint = null; // { nodeId, reason } when hovering an invalid node while wiring
  let pendingDropContext = null; // { fromNodeId, fromPort, stageX, stageY, insertEdgeId? }
  let justOpenedDropPickerAt = 0;
  let cdpActiveIdx = 0;

  const SUGGESTED_NEXT = {
    trigger: ['opening_dm', 'public_reply'],
    opening_dm: ['follow_gate', 'dm_message'],
    follow_gate: ['dm_message', 'lead_capture'],
    dm_message: ['dm_message', 'delay', 'followup_dm'],
    followup_dm: ['dm_message', 'delay', 'followup_dm'],
    lead_capture: ['dm_message', 'add_tag'],
    delay: ['dm_message', 'opening_dm', 'follow_gate'],
    ab_split: ['dm_message', 'followup_dm']
  };

  // Context-aware valid next steps: Full freedom to chain DM -> DM -> Delay -> DM while blocking illogical early-stage reversals!
  const ALLOWED_NEXT_NODES = {
    trigger: ['public_reply', 'opening_dm', 'follow_gate', 'dm_message', 'dm_card', 'lead_capture', 'delay', 'add_tag', 'ab_split', 'coupon', 'spot_limit', 'webhook_http'],
    public_reply: [],
    opening_dm: ['follow_gate', 'dm_message', 'dm_card', 'lead_capture', 'delay', 'add_tag', 'ab_split', 'coupon', 'spot_limit', 'webhook_http'],
    follow_gate: ['dm_message', 'dm_card', 'lead_capture', 'delay', 'add_tag', 'ab_split', 'coupon', 'spot_limit', 'webhook_http'],
    lead_capture: ['dm_message', 'dm_card', 'followup_dm', 'delay', 'add_tag', 'coupon', 'webhook_http'],
    delay: ['opening_dm', 'follow_gate', 'dm_message', 'dm_card', 'followup_dm', 'lead_capture', 'add_tag', 'webhook_http'],
    add_tag: ['opening_dm', 'follow_gate', 'dm_message', 'dm_card', 'followup_dm', 'lead_capture', 'delay', 'webhook_http'],
    ab_split: ['dm_message', 'dm_card', 'followup_dm', 'coupon', 'webhook_http'],
    coupon: ['dm_message', 'dm_card', 'followup_dm', 'add_tag', 'webhook_http'],
    spot_limit: ['dm_message', 'dm_card', 'followup_dm', 'lead_capture', 'coupon', 'webhook_http'],
    dm_message: ['dm_message', 'dm_card', 'followup_dm', 'delay', 'lead_capture', 'add_tag', 'coupon', 'ab_split', 'webhook_http'],
    dm_card: ['dm_message', 'dm_card', 'followup_dm', 'delay', 'lead_capture', 'add_tag', 'webhook_http'],
    followup_dm: ['dm_message', 'dm_card', 'followup_dm', 'delay', 'add_tag', 'webhook_http'],
    webhook_http: ['dm_message', 'dm_card', 'followup_dm', 'add_tag', 'delay'],
    sticky_note: []
  };

  function getReachableNodeIds(nodes = flow.nodes, edges = flow.edges) {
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

  function wouldCreateCycle(fromId, toId, edges = flow.edges) {
    if (fromId === toId) return true;
    const visited = new Set([toId]);
    const queue = [toId];
    while (queue.length) {
      const cur = queue.shift();
      for (const e of edges || []) {
        if (e.from === cur && e.to) {
          if (e.to === fromId) return true;
          if (!visited.has(e.to)) {
            visited.add(e.to);
            queue.push(e.to);
          }
        }
      }
    }
    return false;
  }

  function getInvalidConnectionReason(fromType, toType) {
    if (toType === 'trigger') return 'ما ينفعش تربط سلك داخل «كومنت جديد» — دي نقطة البداية فقط';
    if (toType === 'sticky_note' || fromType === 'sticky_note') return 'الملاحظات الصفراء للعرض فقط ولا تتربط بأسلاك';
    if (fromType === 'public_reply') return 'الرد على الكومنت خطوة مستقلة — اسحب من «كومنت جديد» لرسائل الـ DM';
    if (toType === 'public_reply') return 'الرد على الكومنت بيتربط من «كومنت جديد» فقط';
    if (toType === 'opening_dm') return 'رسالة البداية (زر ابدأ) لازم تيجي في الأول قبل الفولو ورسالة اللينك';
    if (toType === 'follow_gate') return 'فحص الفولو لازم ييجي قبل رسالة اللينك، مش بعدها';
    if (toType === 'followup_dm' && (fromType === 'trigger' || fromType === 'opening_dm' || fromType === 'follow_gate')) {
      return 'رسالة المتابعة لازم تيجي بعد «رسالة DM ولينك»';
    }
    return 'الترتيب ده غير مسموح في هيكل الفلو';
  }

  function validateConnection(fromNode, toNode, ignoreEdgeId = null) {
    if (!fromNode || !toNode) return { ok: false, reason: 'نود غير صالحة' };
    if (fromNode.id === toNode.id) return { ok: false, reason: 'لا يمكن ربط النود بنفسها' };
    if (toNode.type === 'trigger' || toNode.type === 'sticky_note' || fromNode.type === 'sticky_note' || fromNode.type === 'public_reply') {
      return { ok: false, reason: getInvalidConnectionReason(fromNode.type, toNode.type) };
    }
    const allowed = ALLOWED_NEXT_NODES[fromNode.type] || [];
    if (!allowed.includes(toNode.type)) {
      return { ok: false, reason: getInvalidConnectionReason(fromNode.type, toNode.type) };
    }
    const activeEdges = ignoreEdgeId ? flow.edges.filter(e => e.id !== ignoreEdgeId) : flow.edges;
    if (activeEdges.some(e => e.from === fromNode.id && e.to === toNode.id)) {
      return { ok: false, reason: 'النودين دول مربوطين ببعض بالفعل' };
    }
    if (wouldCreateCycle(fromNode.id, toNode.id, activeEdges)) {
      return { ok: false, reason: 'ممنوع عمل حلقة مغلقة بين النودز' };
    }
    return { ok: true, reason: '' };
  }

  function showWireRuleHint(clientX, clientY, text) {
    let el = document.getElementById('wireRuleHint');
    if (!el) {
      el = document.createElement('div');
      el.id = 'wireRuleHint';
      el.className = 'wire-rule-hint';
      document.body.appendChild(el);
    }
    if (!text) {
      el.classList.remove('visible');
      return;
    }
    el.textContent = `⛔ ${text}`;
    el.style.left = `${Math.min(window.innerWidth - 310, Math.max(12, clientX - 130))}px`;
    el.style.top = `${Math.max(12, clientY - 46)}px`;
    el.classList.add('visible');
  }

  function clearWiringVisuals() {
    document.getElementById('flowCanvas')?.classList.remove('is-wiring');
    document.querySelectorAll('.flow-node.wire-drop-target, .flow-node.wire-drop-invalid, .flow-node.wire-eligible, .flow-node.wire-ineligible').forEach(nEl => {
      nEl.classList.remove('wire-drop-target', 'wire-drop-invalid', 'wire-eligible', 'wire-ineligible');
    });
    showWireRuleHint(0, 0, '');
    magneticTargetNodeId = null;
    invalidTargetHint = null;
  }

  function highlightEligibleTargets(fromNode) {
    document.querySelectorAll('.flow-node').forEach(el => {
      const id = el.dataset.nodeId;
      if (!id || id === fromNode.id) return;
      const target = flow.nodes.find(n => n.id === id);
      if (!target) return;
      const check = validateConnection(fromNode, target);
      el.classList.toggle('wire-eligible', check.ok);
      el.classList.toggle('wire-ineligible', !check.ok);
    });
  }

  function getVisibleCdpItems() {
    return Array.from(document.querySelectorAll('#cdpList .cdp-item')).filter(el => el.style.display !== 'none');
  }

  function highlightCdpIndex(idx) {
    const items = getVisibleCdpItems();
    items.forEach(el => el.classList.remove('kbd-active'));
    if (!items.length) return;
    cdpActiveIdx = ((idx % items.length) + items.length) % items.length;
    items[cdpActiveIdx].classList.add('kbd-active');
    items[cdpActiveIdx].scrollIntoView({ block: 'nearest' });
  }

  function hydrateNodePickerIcons() {
    document.querySelectorAll('#cdpList .cdp-item').forEach(btn => {
      const type = btn.dataset.dropnode;
      const meta = NODE_META[type];
      const tile = btn.querySelector('.cdp-icon-tile');
      if (tile && meta) {
        tile.style.background = `${meta.color}22`;
        tile.style.color = meta.color;
        tile.innerHTML = NODE_ICONS[type] || '';
      }
    });
    document.querySelectorAll('#addStepMenu .step-opt').forEach(btn => {
      const type = btn.dataset.addnode;
      const meta = NODE_META[type];
      const dot = btn.querySelector('.step-dot');
      if (dot && meta) {
        dot.className = 'cdp-icon-tile';
        dot.style.background = `${meta.color}22`;
        dot.style.color = meta.color;
        dot.innerHTML = NODE_ICONS[type] || '';
      }
    });
  }

  function showDropPicker(clientX, clientY, fromNodeId, fromPort, stageX, stageY, insertEdgeId = null) {
    const canvas = document.getElementById('flowCanvas');
    const picker = document.getElementById('canvasDropPicker');
    if (!canvas || !picker) return;
    const rect = canvas.getBoundingClientRect();
    let left = clientX - rect.left - 140;
    let top = clientY - rect.top - 22;
    left = Math.max(12, Math.min(rect.width - 296, left));
    top = Math.max(12, Math.min(rect.height - 410, top));
    picker.style.left = `${left}px`;
    picker.style.top = `${top}px`;
    pendingDropContext = { fromNodeId, fromPort, stageX, stageY, insertEdgeId };
    justOpenedDropPickerAt = Date.now();

    const fromNode = flow.nodes.find(n => n.id === fromNodeId);
    const fromMeta = NODE_META[fromNode?.type];
    const headerEl = document.getElementById('cdpHeaderTitle');
    if (headerEl) {
      headerEl.textContent = insertEdgeId
        ? 'إدراج خطوة في المنتصف'
        : (fromNode ? `بعد: ${fromNode.title || fromMeta?.title || 'الخطوة'}` : 'إضافة خطوة تالية');
    }

    // Filter strictly to logical next steps (and when inserting on an edge A -> B, must validly connect A -> X -> B!)
    let allowedList = ALLOWED_NEXT_NODES[fromNode?.type] || Object.keys(NODE_META);
    if (insertEdgeId) {
      const origEdge = flow.edges.find(ed => ed.id === insertEdgeId);
      const targetNode = origEdge ? flow.nodes.find(n => n.id === origEdge.to) : null;
      if (targetNode) {
        allowedList = allowedList.filter(candType => (ALLOWED_NEXT_NODES[candType] || []).includes(targetNode.type));
      }
    }
    const allowedSet = new Set(allowedList);
    const suggestedTypes = (SUGGESTED_NEXT[fromNode?.type] || ['dm_message', 'followup_dm']).filter(t => allowedSet.has(t));
    const listEl = document.getElementById('cdpList');
    const sugLabel = document.getElementById('cdpSuggestedLabel');
    const coreLabel = listEl?.querySelector('[data-cdp-group="core"]');
    const advLabel = listEl?.querySelector('[data-cdp-group="adv"]');

    if (listEl && sugLabel && coreLabel && advLabel) {
      listEl.querySelectorAll('.cdp-suggest-badge').forEach(b => b.remove());
      const items = Array.from(listEl.querySelectorAll('.cdp-item'));
      let coreVisible = 0;
      let advVisible = 0;
      // Restore original category ordering & mark allowed vs disallowed
      items.forEach(item => {
        const isAllowed = allowedSet.has(item.dataset.dropnode);
        item.dataset.allowed = isAllowed ? '1' : '0';
        item.style.display = isAllowed ? 'flex' : 'none';
        if (item.dataset.cat === 'adv') listEl.appendChild(item);
        else listEl.insertBefore(item, advLabel);
      });
      // Move suggested items right under "مقترح تالي"
      let sugCount = 0;
      suggestedTypes.slice().reverse().forEach(st => {
        const match = items.find(i => i.dataset.dropnode === st && i.dataset.allowed === '1');
        if (match) {
          const b = document.createElement('span');
          b.className = 'cdp-suggest-badge';
          b.textContent = 'مقترح';
          match.appendChild(b);
          listEl.insertBefore(match, coreLabel);
          sugCount++;
        }
      });
      items.forEach(item => {
        if (item.dataset.allowed !== '1' || suggestedTypes.includes(item.dataset.dropnode)) return;
        if (item.dataset.cat === 'adv') advVisible++;
        else coreVisible++;
      });
      sugLabel.style.display = sugCount ? 'block' : 'none';
      coreLabel.style.display = coreVisible ? 'block' : 'none';
      advLabel.style.display = advVisible ? 'block' : 'none';
    }

    const searchEl = document.getElementById('cdpSearchInput');
    if (searchEl) searchEl.value = '';
    picker.classList.add('open');
    highlightCdpIndex(0);
    renderEdges();
    setTimeout(() => searchEl?.focus(), 40);
  }

  function hideDropPicker() {
    if (!pendingDropContext) return;
    pendingDropContext = null;
    document.getElementById('canvasDropPicker')?.classList.remove('open');
    renderEdges();
  }

  const NODE_META = {
    trigger: { color: '#7c3aed', title: 'بداية الأوتوميشن', canDelete: false },
    public_reply: { color: '#38bdf8', title: 'رد على الكومنت', canDelete: true },
    opening_dm: { color: '#818cf8', title: 'رسالة البداية (Start)', canDelete: true },
    follow_gate: { color: '#f59e0b', title: 'فحص الفولو الذكي', canDelete: true },
    lead_capture: { color: '#06b6d4', title: 'جمع واتساب / إيميل', canDelete: true },
    ab_split: { color: '#f43f5e', title: 'اختبار A/B (50/50)', canDelete: true },
    coupon: { color: '#10b981', title: 'كوبون خصم فريد', canDelete: true },
    spot_limit: { color: '#fb923c', title: 'عدّاد محدود (أول X)', canDelete: true },
    webhook_http: { color: '#64748b', title: 'Webhook خارجي (Zapier/Sheets)', canDelete: true },
    dm_card: { color: '#e879f9', title: 'كارت صورة في DM', canDelete: true },
    delay: { color: '#eab308', title: 'تأخير ذكي', canDelete: true },
    add_tag: { color: '#a855f7', title: 'إضافة تاج (CRM)', canDelete: true },
    dm_message: { color: '#ec4899', title: 'رسالة DM ولينك', canDelete: true },
    followup_dm: { color: '#22c55e', title: 'رسالة متابعة', canDelete: true },
    sticky_note: { color: '#facc15', title: 'ملاحظة على اللوحة', canDelete: true }
  };

  const NODE_ICONS = {
    trigger: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg>',
    public_reply: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>',
    opening_dm: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><polygon points="5 3 19 12 5 21 5 3"/></svg>',
    follow_gate: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M16 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="8.5" cy="7" r="4"/><polyline points="17 11 19 13 23 9"/></svg>',
    dm_message: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><line x1="22" y1="2" x2="11" y2="13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/></svg>',
    followup_dm: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><polyline points="9 14 4 9 9 4"/><path d="M20 20v-7a4 4 0 0 0-4-4H4"/></svg>',
    lead_capture: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><rect x="5" y="2" width="14" height="20" rx="2"/><line x1="12" y1="18" x2="12.01" y2="18"/></svg>',
    ab_split: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><polyline points="16 3 21 3 21 8"/><line x1="4" y1="20" x2="21" y2="3"/><polyline points="21 16 21 21 16 21"/><line x1="15" y1="15" x2="21" y2="21"/></svg>',
    coupon: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M20.59 13.41l-7.17 7.17a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82z"/><line x1="7" y1="7" x2="7.01" y2="7"/></svg>',
    spot_limit: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>',
    webhook_http: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/></svg>',
    dm_card: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg>',
    delay: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>',
    add_tag: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M20.59 13.41l-7.17 7.17a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82z"/></svg>',
    sticky_note: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>'
  };

  let compactMode = false;

  const EGYPTIAN_REPLIES_POOL = [
    'بعتلك على الخاص',
    'بص في الخاص',
    'بعتلك في الـ DM',
    'وصلتلك في الخاص',
    'بعتهالك في الخاص',
    'شوف الخاص'
  ];

  function esc(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function getPosts() {
    return ((window.state && window.state.posts) || []).filter(p => p.id !== 'post_all');
  }

  function getLatestPostId(accountId) {
    const posts = getPosts().filter(p => p.id !== 'post_next' && (!accountId || accountId === 'all' || p.accountId === accountId));
    posts.sort((a, b) => {
      const ta = a.timestamp ? Date.parse(a.timestamp) || 0 : 0;
      const tb = b.timestamp ? Date.parse(b.timestamp) || 0 : 0;
      if (tb !== ta) return tb - ta;
      const oa = typeof a.syncOrder === 'number' ? a.syncOrder : 999999;
      const ob = typeof b.syncOrder === 'number' ? b.syncOrder : 999999;
      return oa - ob;
    });
    return posts[0]?.id || getPosts().find(p => p.id !== 'post_next')?.id || 'post_next';
  }

  function applyTransform() {
    const stage = document.getElementById('flowStage');
    if (stage) {
      stage.style.transform = `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`;
    }
    const lbl = document.getElementById('zoomLabel');
    if (lbl) lbl.textContent = `${Math.round(zoom * 100)}%`;
    renderMinimap();
  }

  const storyCacheMap = new Map();

  async function fetchAccountStories(accountId, forceRefresh = false) {
    if (!accountId) return { stories: [] };
    const cached = storyCacheMap.get(accountId);
    if (!forceRefresh && cached && (Date.now() - cached.at) < 45000) return cached.data;
    try {
      const qs = forceRefresh ? '?refresh=1' : '';
      const res = await fetch(`/api/accounts/${encodeURIComponent(accountId)}/stories${qs}`, { credentials: 'same-origin' });
      const data = await res.json();
      storyCacheMap.set(accountId, { at: Date.now(), data });
      return data;
    } catch {
      return { stories: [], error: 'تعذّر تحميل الستوريز النشطة حاليًا' };
    }
  }

  function loadFlow(auto, presetChannel = 'comment') {
    if (auto && auto.flow && Array.isArray(auto.flow.nodes) && auto.flow.nodes.length) {
      flow = JSON.parse(JSON.stringify(auto.flow));
    } else if (presetChannel === 'story_reply') {
      // Clean 2-node Story Reply starter: Trigger (All Active Stories) -> Instant DM + Link (no START button needed!)
      const dft = window.RF_I18N?.defaults ? window.RF_I18N.defaults() : {};
      const igAccs = getAccounts().filter(a => a.platform === 'instagram');
      const filterAcc = window.getActiveAccountFilter?.();
      const filterIsIg = filterAcc && filterAcc !== 'all' && igAccs.some(a => a.id === filterAcc);
      const defaultAccId = filterIsIg ? filterAcc : (igAccs[0]?.id || getAccounts()[0]?.id || 'acc_ig_demo');
      flow = {
        nodes: [
          {
            id: 'node_trigger',
            type: 'trigger',
            title: dft.triggerStoryTitle || 'رد على الستوري',
            x: 840,
            y: 160,
            data: {
              channel: 'story_reply',
              accountId: defaultAccId,
              storyId: 'story_all',
              storyThumb: '',
              storyLabel: '',
              postId: 'post_all',
              postIds: ['post_all'],
              triggerType: 'any',
              matchMode: 'contains',
              keywords: dft.keywords || ['لينك', 'تفاصيل'],
              tagToAdd: dft.storyTag || 'رد ستوري',
              oncePerUser: false
            }
          },
          {
            id: 'node_dm',
            type: 'dm_message',
            title: dft.storyDmTitle || 'رسالة الخاص واللينك',
            x: 480,
            y: 160,
            data: {
              existingFollowerMessage: dft.storyDmMsg || 'اتفضل',
              message: dft.storyDmMsg || 'اتفضل',
              buttons: [
                { id: 'btn_' + Date.now(), type: 'url', label: dft.dmLinkBtn || 'اللينك', value: 'https://example.com', trackClicks: false }
              ]
            }
          }
        ],
        edges: [
          { id: 'e1', from: 'node_trigger', fromPort: 'out', to: 'node_dm' }
        ]
      };
    } else {
      // Modern 4-step pipeline: auto-selects the newest Reel/Post of the active account!
      const dft = window.RF_I18N?.defaults ? window.RF_I18N.defaults() : {};
      const defaultAccId = (window.getActiveAccountFilter?.() && window.getActiveAccountFilter() !== 'all')
        ? window.getActiveAccountFilter()
        : (getAccounts()[0]?.id || 'acc_ig_demo');
      const latestPostId = getLatestPostId(defaultAccId);
      flow = {
        nodes: [
          {
            id: 'node_trigger',
            type: 'trigger',
            title: dft.triggerCommentTitle || 'كومنت جديد',
            x: 1120,
            y: 128,
            data: {
              accountId: defaultAccId,
              postId: latestPostId,
              postIds: [latestPostId],
              triggerType: 'any',
              matchMode: 'contains',
              keywords: dft.keywords || ['لينك', 'تفاصيل'],
              tagToAdd: '',
              oncePerUser: false
            }
          },
          {
            id: 'node_reply',
            type: 'public_reply',
            title: dft.publicReplyTitle || 'رد على الكومنت',
            x: 768,
            y: 24,
            data: {
              delaySec: 1,
              variations: dft.publicReplyVariations || ['بعتلك على الخاص', 'بص في الخاص', 'بعتلك في الـ DM', 'وصلتلك في الخاص']
            }
          },
          {
            id: 'node_opening',
            type: 'opening_dm',
            title: dft.openingTitle || 'رسالة البداية (START)',
            x: 768,
            y: 232,
            data: {
              message: dft.openingMessage || 'أهلاً دوس START 👇',
              subtitle: dft.openingSubtitle || '(لو الرد اتأخر شوية فده بسبب الضغط، هيوصلك تلقائيًا من غير ما تبعت تاني 🙏)',
              buttonText: dft.openingButton || 'START'
            }
          },
          {
            id: 'node_follow',
            type: 'follow_gate',
            title: dft.followTitle || 'فحص الفولو',
            x: 432,
            y: 232,
            data: {
              requestMessage: dft.followRequest || 'ممكن تعمل فولو وترجع تاني؟ 🫡',
              requestSubtitle: dft.followSubtitle || '(بعد الفولو، لو اللينك اتأخر لحظات فده بسبب الضغط وهيوصلك تلقائيًا 🙏)',
              notFollowingMessage: dft.followNotFollowing || 'لسه مش عامل فولو، اعمل فولو وارجع تاني 🫡',
              confirmButtonText: dft.followConfirmBtn || 'عملت فولو',
              showProfileButton: true,
              profileButtonText: dft.followProfileBtn || 'البروفايل',
              autoSendOnFollow: true
            }
          },
          {
            id: 'node_dm',
            type: 'dm_message',
            title: dft.dmTitle || 'إرسال اللينك في DM',
            x: 96,
            y: 216,
            data: {
              existingFollowerMessage: dft.dmExistingMsg || 'اتفضل',
              message: dft.dmNewMsg || 'اتفضل، وما تلغيش الفولو بقى\n😐',
              buttons: [
                { id: 'btn_' + Date.now(), type: 'url', label: dft.dmLinkBtn || 'اللينك', value: 'https://example.com', trackClicks: false }
              ]
            }
          }
        ],
        edges: [
          { id: 'e1', from: 'node_trigger', fromPort: 'out', to: 'node_reply' },
          { id: 'e2', from: 'node_trigger', fromPort: 'out', to: 'node_opening' },
          { id: 'e3', from: 'node_opening', fromPort: 'out', to: 'node_follow' },
          { id: 'e4', from: 'node_follow', fromPort: 'followed', to: 'node_dm' }
        ]
      };
    }

    selectedNodeId = null;
    history = [];
    redoStack = [];
    updateHistoryButtons();
    markSaved();
    closeInspector();
    centerCanvas();
    render();
  }

  function centerCanvas() {
    const canvas = document.getElementById('flowCanvas');
    if (!canvas || !flow.nodes.length) {
      zoom = 1;
      pan = { x: 0, y: 0 };
      applyTransform();
      return;
    }
    const minX = Math.min(...flow.nodes.map(n => n.x));
    const maxX = Math.max(...flow.nodes.map(n => n.x + 266));
    const minY = Math.min(...flow.nodes.map(n => n.y));
    const maxY = Math.max(...flow.nodes.map(n => n.y + 210));

    const cw = canvas.clientWidth || 960;
    const ch = canvas.clientHeight || 580;
    const insOpen = document.getElementById('nodeInspector')?.classList.contains('open');
    const leftSafe = insOpen ? 428 : 92;
    const rightSafe = 36;
    const topSafe = 66;
    const bottomSafe = 74;
    const availW = Math.max(320, cw - leftSafe - rightSafe);
    const availH = Math.max(240, ch - topSafe - bottomSafe);
    const contentW = Math.max(300, maxX - minX + 60);
    const contentH = Math.max(220, maxY - minY + 60);

    zoom = Math.min(1, Math.max(0.46, Math.min(availW / contentW, availH / contentH)));
    const midX = (minX + maxX) / 2;
    const midY = (minY + maxY) / 2;
    pan.x = leftSafe + availW / 2 - midX * zoom;
    pan.y = topSafe + availH / 2 - midY * zoom;
    applyTransform();
  }

  function autoLayout() {
    // True BFS-depth RTL column layout: handles arbitrary DM -> Delay -> DM -> DM chains cleanly without overlap!
    const trig = flow.nodes.find(n => n.type === 'trigger');
    const depthMap = new Map();
    if (trig) {
      depthMap.set(trig.id, 0);
      const q = [trig.id];
      while (q.length) {
        const cur = q.shift();
        const curD = depthMap.get(cur) || 0;
        for (const e of flow.edges) {
          if (e.from === cur && e.to) {
            const nextD = curD + 1;
            if (!depthMap.has(e.to) || nextD > depthMap.get(e.to)) {
              depthMap.set(e.to, nextD);
              q.push(e.to);
            }
          }
        }
      }
    }
    const colsMap = new Map();
    const fallbackDepth = { trigger: 0, public_reply: 1, opening_dm: 1, follow_gate: 2, dm_message: 3, dm_card: 3, followup_dm: 4 };
    flow.nodes.forEach(n => {
      if (n.type === 'sticky_note') return;
      const d = depthMap.has(n.id) ? depthMap.get(n.id) : (fallbackDepth[n.type] ?? 2);
      if (!colsMap.has(d)) colsMap.set(d, []);
      colsMap.get(d).push(n);
    });
    for (const [d, list] of colsMap.entries()) {
      // Put public_reply cleanly at top of depth 1, main DM path underneath
      list.sort((a, b) => (a.type === 'public_reply' ? -1 : b.type === 'public_reply' ? 1 : 0));
      const baseX = 1120 - d * 336;
      const startY = list.length === 1 ? (d === 0 ? 128 : 216) : 24;
      list.forEach((n, idx) => {
        n.x = baseX;
        n.y = startY + idx * 208;
      });
    }
    centerCanvas();
    render();
  }

  function addNode(type) {
    const meta = NODE_META[type];
    if (!meta) return;
    pushHistory();
    const id = `node_${type}_${Date.now().toString(36)}`;
    const dft = window.RF_I18N?.defaults ? window.RF_I18N.defaults() : {};
    const defaults = {
      public_reply: { delaySec: 1, variations: dft.publicReplyVariations || ['بعتلك على الخاص', 'بص في الخاص', 'بعتلك في الـ DM', 'وصلتلك في الخاص'] },
      opening_dm: {
        message: dft.openingMessage || 'أهلاً دوس START 👇',
        subtitle: dft.openingSubtitle || '(لو الرد اتأخر شوية فده بسبب الضغط، هيوصلك تلقائيًا من غير ما تبعت تاني 🙏)',
        buttonText: dft.openingButton || 'START'
      },
      follow_gate: {
        requestMessage: dft.followRequest || 'ممكن تعمل فولو وترجع تاني؟ 🫡',
        requestSubtitle: dft.followSubtitle || '(بعد الفولو، لو اللينك اتأخر لحظات فده بسبب الضغط وهيوصلك تلقائيًا 🙏)',
        notFollowingMessage: dft.followNotFollowing || 'لسه مش عامل فولو، اعمل فولو وارجع تاني 🫡',
        confirmButtonText: dft.followConfirmBtn || 'عملت فولو',
        showProfileButton: true,
        profileButtonText: dft.followProfileBtn || 'البروفايل',
        autoSendOnFollow: true
      },
      lead_capture: {
        field: 'whatsapp',
        promptMessage: dft.leadPrompt || 'ابعتلي رقم الواتساب بتاعك هنا وهبعتلك اللينك',
        thankYouPrefix: dft.leadThankYou || 'تم تسجيل رقمك'
      },
      ab_split: {
        variantBMessage: dft.abVariantB || 'اتفضل اللينك',
        aCount: 0,
        bCount: 0
      },
      coupon: {
        codes: ['SAVE20-A1', 'SAVE20-A2', 'SAVE20-A3', 'SAVE20-A4', 'SAVE20-A5']
      },
      spot_limit: {
        maxSpots: 100,
        usedSpots: 0,
        soldOutMessage: dft.spotSoldOut || 'العدد اكتمل للأسف، هبلغك المرة الجاية'
      },
      webhook_http: {
        url: 'https://hooks.zapier.com/hooks/catch/...'
      },
      dm_card: {
        title: dft.dmCardTitle || 'العنوان',
        subtitle: dft.dmCardSubtitle || 'اتفضل، وما تلغيش الفولو بقى\n😐',
        imageUrl: ''
      },
      sticky_note: {
        text: dft.stickyNoteText || 'ملاحظة على اللوحة'
      },
      delay: { seconds: 3 },
      add_tag: { tag: dft.addTagDefault || 'مهتم' },
      dm_message: {
        existingFollowerMessage: dft.dmExistingMsg || 'اتفضل',
        message: dft.dmNewMsg || 'اتفضل، وما تلغيش الفولو بقى\n😐',
        buttons: [{ id: 'btn_' + Date.now(), type: 'url', label: dft.dmLinkBtn || 'اللينك', value: 'https://example.com', trackClicks: false }]
      },
      followup_dm: {
        mode: 'auto',
        triggerLabel: dft.followupTrigger || 'رد سريع',
        message: dft.followupMsg || 'رسالة إضافية بعد اللينك'
      }
    };

    const node = {
      id,
      type,
      title: meta.title,
      x: 340 + Math.round(Math.random() * 140),
      y: 120 + Math.round(Math.random() * 160),
      data: defaults[type] || {}
    };
    flow.nodes.push(node);
    lastSpawnedId = id;

    // Smart stage-aware auto-connect (inserts Opening DM cleanly BEFORE Follow Gate / DM!)
    const trigger = flow.nodes.find(n => n.type === 'trigger');
    const openingDm = flow.nodes.find(n => n.type === 'opening_dm' && n.id !== id);
    const followGate = flow.nodes.find(n => n.type === 'follow_gate' && n.id !== id);
    const dmMsg = flow.nodes.find(n => n.type === 'dm_message' && n.id !== id);
    if (type === 'public_reply' && trigger) {
      flow.edges.push({ id: 'e_' + Date.now(), from: trigger.id, fromPort: 'out', to: id });
    } else if (type === 'opening_dm' && trigger) {
      // Splice opening_dm between trigger and follow_gate (or dm_message) so the pipeline stays clean!
      const nextTarget = followGate || dmMsg;
      if (nextTarget) {
        const directEdge = flow.edges.find(e => e.from === trigger.id && e.to === nextTarget.id);
        if (directEdge) {
          flow.edges = flow.edges.filter(e => e.id !== directEdge.id);
          flow.edges.push({ id: 'e_' + Date.now() + '_a', from: trigger.id, fromPort: 'out', to: id });
          flow.edges.push({ id: 'e_' + Date.now() + '_b', from: id, fromPort: 'out', to: nextTarget.id });
          node.x = Math.round(((trigger.x + nextTarget.x) / 2) / 16) * 16;
          node.y = nextTarget.y;
        } else {
          flow.edges.push({ id: 'e_' + Date.now(), from: trigger.id, fromPort: 'out', to: id });
        }
      } else {
        flow.edges.push({ id: 'e_' + Date.now(), from: trigger.id, fromPort: 'out', to: id });
      }
    } else if (type === 'follow_gate') {
      const prevNode = openingDm || trigger;
      if (prevNode) {
        const directDm = dmMsg ? flow.edges.find(e => e.from === prevNode.id && e.to === dmMsg.id) : null;
        if (directDm) {
          flow.edges = flow.edges.filter(e => e.id !== directDm.id);
          flow.edges.push({ id: 'e_' + Date.now() + '_a', from: prevNode.id, fromPort: 'out', to: id });
          flow.edges.push({ id: 'e_' + Date.now() + '_b', from: id, fromPort: 'followed', to: dmMsg.id });
        } else {
          flow.edges.push({ id: 'e_' + Date.now(), from: prevNode.id, fromPort: 'out', to: id });
        }
      }
    } else if (type === 'dm_message') {
      if (followGate) {
        flow.edges.push({ id: 'e_' + Date.now(), from: followGate.id, fromPort: 'followed', to: id });
      } else if (openingDm) {
        flow.edges.push({ id: 'e_' + Date.now(), from: openingDm.id, fromPort: 'out', to: id });
      } else if (trigger) {
        flow.edges.push({ id: 'e_' + Date.now(), from: trigger.id, fromPort: 'out', to: id });
      }
    } else if (type === 'followup_dm' && dmMsg) {
      flow.edges.push({ id: 'e_' + Date.now(), from: dmMsg.id, fromPort: 'out', to: id });
    }

    render();
    selectNode(id);
  }

  function deleteNode(id) {
    const node = flow.nodes.find(n => n.id === id);
    if (!node || node.type === 'trigger') return;
    pushHistory();
    flow.nodes = flow.nodes.filter(n => n.id !== id);
    flow.edges = flow.edges.filter(e => e.from !== id && e.to !== id);
    if (selectedNodeId === id) closeInspector();
    render();
  }

  function hasFollowGate() {
    return flow.nodes.some(n => n.type === 'follow_gate');
  }

  function renderNodeBody(node) {
    const d = node.data || {};
    if (node.type === 'trigger') {
      const channel = d.channel || 'comment';
      const acc = getAccounts().find(a => a.id === d.accountId) || getAccounts()[0];
      const kwList = d.keywords || [];
      const extraKw = kwList.length > 4 ? `<span class="node-mini-chip green">+${kwList.length - 4}</span>` : '';

      if (channel === 'story_reply') {
        const isSpecific = d.storyId && d.storyId !== 'story_all';
        const storyTitle = isSpecific ? (d.storyLabel || 'ستوري محددة') : 'كل الستوريز النشطة';
        const hasThumb = !!(isSpecific && d.storyThumb);
        const kws = d.triggerType === 'any'
          ? '<span class="node-mini-chip amber">أي رد على الستوري</span>'
          : kwList.slice(0, 4).map(k => `<span class="node-mini-chip">${esc(k)}</span>`).join('') + extraKw;
        return `
          <div class="node-reel-banner node-story-cover ${hasThumb ? 'has-thumb' : 'is-all'}">
            ${hasThumb
              ? `<img src="${esc(d.storyThumb)}" alt="" />`
              : `<div class="node-story-cover-bg" aria-hidden="true"><svg width="42" height="42" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="6" y="3" width="12" height="18" rx="3"/><line x1="9" y1="6.5" x2="15" y2="6.5"/><circle cx="12" cy="13" r="2.2"/></svg></div>`}
            <div class="node-reel-banner-ov">
              <div class="node-reel-top-row">
                <span class="node-reel-pill is-story">${isSpecific ? 'ستوري محددة' : 'ستوري إنستجرام'}</span>
              </div>
              <div class="node-reel-bottom-meta">
                <small class="handle-ltr node-acc-row">${window.platformLogoSvg ? window.platformLogoSvg('instagram', 13) : ''}${esc(acc?.handle || '@your_account')}</small>
                <strong>${esc(storyTitle)}</strong>
              </div>
            </div>
          </div>
          <div class="node-mini-chips">${kws || '<span class="node-mini-chip">أضف كلمات...</span>'}</div>
          <div style="font-size:10.5px; color:var(--text-3);">يرد فورًا في الخاص · بدون رسالة البداية</div>
        `;
      }

      const fallbackPid = getLatestPostId(d.accountId || getAccounts()[0]?.id);
      const rawIds = Array.isArray(d.postIds) && d.postIds.length ? d.postIds : [d.postId || fallbackPid];
      const selectedIds = rawIds.filter(id => id && id !== 'post_all');
      if (!selectedIds.length) selectedIds.push(fallbackPid);
      const post = getPosts().find(p => p.id === selectedIds[0]);
      const extraPostsCount = selectedIds.length > 1 ? selectedIds.length - 1 : 0;
      const kws = d.triggerType === 'any'
        ? '<span class="node-mini-chip amber">كل الكومنتات على البوست ده</span>'
        : kwList.slice(0, 4).map(k => `<span class="node-mini-chip">${esc(k)}</span>`).join('') + extraKw;
      const typeLabel = post?.id === 'post_next'
        ? 'البوست القادم'
        : post?.type === 'trial_reel'
          ? 'ريل · تريل'
          : post?.type === 'reel'
            ? 'ريل'
            : post?.type === 'carousel'
              ? 'كاروسيل'
              : post?.type === 'video'
                ? 'فيسبوك'
                : 'ريل';
      return `
        <div class="node-reel-banner">
          ${(post?.coverUrl && window.safeHttpUrl?.(post.coverUrl)) ? `<img src="${esc(window.safeHttpUrl(post.coverUrl))}" alt="" />` : ''}
          <div class="node-reel-banner-ov">
            <div class="node-reel-top-row">
              <div style="display:flex; gap:5px; align-items:center;">
                <span class="node-reel-pill">${typeLabel}</span>
                ${extraPostsCount > 0 ? `<span class="node-reel-count-pill">+${extraPostsCount} أخرى</span>` : ''}
              </div>
              <button type="button" class="node-reel-swap-btn" data-open-gallery="${node.id}">تغيير</button>
            </div>
            <div class="node-reel-bottom-meta">
              <small class="handle-ltr node-acc-row">${window.platformLogoSvg ? window.platformLogoSvg(acc?.platform || 'instagram', 13) : ''}${esc(acc?.handle || '@your_account')}</small>
              <strong>${esc(post ? post.title : 'اختر بوست أو ريل')}</strong>
            </div>
          </div>
        </div>
        <div class="node-mini-chips">${kws || '<span class="node-mini-chip">أضف كلمات...</span>'}</div>
        <div style="font-size:10.5px; color:var(--text-3);">الكومنتات فقط · لا يرد على رسائل الـ DM العادية</div>
      `;
    }
    if (node.type === 'public_reply') {
      const first = (d.variations || [])[0] || 'اضغط لكتابة الرد على الكومنت...';
      return `
        <div class="node-preview-text">${esc(first)}</div>
        <div class="node-mini-chips">
          <span class="node-mini-chip">${(d.variations || []).length} صيغ عشوائية</span>
          <span class="node-mini-chip">تأخير ${d.delaySec ?? 1} ث</span>
        </div>
      `;
    }
    if (node.type === 'opening_dm') {
      return `
        <div class="node-preview-text">${esc(d.message || 'أهلاً دوس START 👇')}</div>
        ${d.subtitle ? `<div class="node-preview-sub">${esc(d.subtitle)}</div>` : ''}
        <div class="node-mini-chips">
          <span class="node-mini-chip green">زر: ${esc(d.buttonText || 'START')}</span>
        </div>
      `;
    }
    if (node.type === 'follow_gate') {
      return `
        <div class="node-preview-text">${esc(d.requestMessage || 'اعمل فولو للأكونت الأول...')}</div>
        ${d.requestSubtitle ? `<div class="node-preview-sub">${esc(d.requestSubtitle)}</div>` : ''}
        <div class="node-mini-chips">
          <span class="node-mini-chip green">المتابع يتخطاه فورًا</span>
          <span class="node-mini-chip amber">غير المتابع يطلب فولو</span>
        </div>
        <div class="port-branch-row">
          <span class="branch-dot"></span>
          <span>متابع أو عمل فولو ← ابعت اللينك</span>
        </div>
      `;
    }
    if (node.type === 'lead_capture') {
      return `
        <div class="node-preview-text">${esc(d.promptMessage || 'اطلب رقم الواتساب أو الإيميل...')}</div>
        <div class="node-mini-chips">
          <span class="node-mini-chip green">${d.field === 'email' ? 'حفظ الإيميل في CRM' : 'حفظ الواتساب في CRM'}</span>
        </div>
      `;
    }
    if (node.type === 'delay') {
      return `
        <div class="node-mini-chips">
          <span class="node-mini-chip amber">انتظار ${d.seconds ?? 3} ثواني قبل الخطوة التالية</span>
        </div>
      `;
    }
    if (node.type === 'add_tag') {
      return `
        <div class="node-mini-chips">
          <span class="node-mini-chip">إضافة تاج: ${esc(d.tag || 'عميل VIP')}</span>
        </div>
      `;
    }
    if (node.type === 'ab_split') {
      return `
        <div class="node-preview-text">${esc(d.variantBMessage || 'نسخة B للاختبار...')}</div>
        <div class="node-mini-chips">
          <span class="node-mini-chip">A: ${d.aCount || 0}</span>
          <span class="node-mini-chip green">B: ${d.bCount || 0}</span>
        </div>
      `;
    }
    if (node.type === 'coupon') {
      const rem = Array.isArray(d.codes) ? d.codes.length : String(d.codes || '').split(/\r?\n/).filter(Boolean).length;
      return `<div class="node-mini-chips"><span class="node-mini-chip green">🎟️ متبقي ${rem} كود خصم فريد</span></div>`;
    }
    if (node.type === 'spot_limit') {
      return `<div class="node-mini-chips"><span class="node-mini-chip amber">⏳ تم حجز ${d.usedSpots || 0} من ${d.maxSpots || 100}</span></div>`;
    }
    if (node.type === 'webhook_http') {
      return `<div class="node-preview-text" style="direction:ltr; text-align:left;">${esc(d.url || 'https://...')}</div>`;
    }
    if (node.type === 'dm_card') {
      return `<div class="node-preview-text"><strong>${esc(d.title || 'كارت صورة')}</strong>\n${esc(d.subtitle || '')}</div>`;
    }
    if (node.type === 'sticky_note') {
      return `<div style="font-size:12px; color:#fef08a; white-space:pre-line;">${esc(d.text || 'اكتب ملاحظتك...')}</div>`;
    }
    if (node.type === 'dm_message') {
      const btns = (d.buttons || []).map(b =>
        `<span class="node-mini-chip ${b.type === 'url' ? 'green' : ''}">${esc(b.label || 'زر')}</span>`
      ).join('');
      const showDual = hasFollowGate() && String(d.existingFollowerMessage || '').trim();
      const singleText = d.message || d.existingFollowerMessage || 'اكتب رسالة اللينك...';
      return `
        ${showDual
          ? `<div class="dm-dual-preview"><span class="dm-dual-tag green">متابع من الأول</span><div class="node-preview-text">${esc(d.existingFollowerMessage)}</div>${d.existingFollowerSubtitle ? `<div class="node-preview-sub">${esc(d.existingFollowerSubtitle)}</div>` : ''}</div>
             <div class="dm-dual-preview"><span class="dm-dual-tag amber">عمل فولو جديد</span><div class="node-preview-text">${esc(d.message || 'اكتب رسالة اللينك...')}</div>${d.subtitle ? `<div class="node-preview-sub">${esc(d.subtitle)}</div>` : ''}</div>`
          : `<div class="node-preview-text">${esc(singleText)}</div>${d.subtitle ? `<div class="node-preview-sub">${esc(d.subtitle)}</div>` : ''}`}
        <div class="node-mini-chips">${btns}</div>
      `;
    }
    if (node.type === 'followup_dm') {
      const modeLbl = d.mode === 'on_quick_reply' ? 'بعد زر رد سريع' : 'تلقائي بعد الرسالة';
      return `
        <div class="node-preview-text">${esc(d.message || 'رسالة المتابعة...')}</div>
        <div class="node-mini-chips"><span class="node-mini-chip green">${modeLbl}</span></div>
      `;
    }
    return '';
  }

  function render() {
    const layer = document.getElementById('flowNodesLayer');
    if (!layer) return;
    layer.innerHTML = '';

    const reachableIds = getReachableNodeIds();
    flow.nodes.forEach((node, nodeIdx) => {
      const meta = NODE_META[node.type] || { color: '#7c3aed', title: node.title, canDelete: true };
      const stepNum = node.type === 'sticky_note' ? '' : String(nodeIdx + 1).padStart(2, '0');
      const iconSvg = NODE_ICONS[node.type] || NODE_ICONS.trigger;
      const el = document.createElement('div');
      const isOrphan = node.type !== 'trigger' && node.type !== 'sticky_note' && !reachableIds.has(node.id);
      el.className = `flow-node node-type-${node.type} ${selectedNodeId === node.id ? 'selected' : ''} ${compactMode ? 'compact' : ''} ${isOrphan ? 'orphan' : ''} ${lastSpawnedId === node.id ? 'spawn-pop' : ''}`;
      el.dataset.nodeId = node.id;
      el.style.setProperty('--node-accent', meta.color || '#8b5cf6');
      el.style.left = `${node.x}px`;
      el.style.top = `${node.y}px`;

      const hasIn = node.type !== 'trigger' && node.type !== 'sticky_note';
      const hasOut = node.type !== 'public_reply' && node.type !== 'sticky_note';

      let portsHtml = '';
      if (hasIn) {
        portsHtml += `<div class="node-port port-in" data-port-type="in" data-node="${node.id}" title="مدخل (اسحب إليه للربط)"></div>`;
      }
      if (node.type === 'follow_gate') {
        portsHtml += `<div class="node-port port-followed" data-port-type="out" data-port-name="followed" data-node="${node.id}" title="اسحب لربط نود أو سيبها على الفاضي لإضافة خطوة">+</div>`;
      } else if (hasOut) {
        portsHtml += `<div class="node-port port-out" data-port-type="out" data-port-name="out" data-node="${node.id}" title="اسحب لربط نود أو سيبها على الفاضي لإضافة خطوة">+</div>`;
      }

      const quickBarHtml = meta.canDelete
        ? `<div class="node-quick-bar">
            <button type="button" class="node-qbtn" data-dupnode="${node.id}">نسخ النود</button>
            <button type="button" class="node-qbtn danger" data-del="${node.id}">حذف</button>
          </div>`
        : '';

      el.innerHTML = `
        ${quickBarHtml}
        <div class="node-header" style="--node-accent:${meta.color || '#7c3aed'}">
          <span class="node-title-wrap">
            <span class="node-icon-box" style="background:${meta.color || '#7c3aed'}22; color:${meta.color || '#7c3aed'}">${iconSvg}</span>
            <span class="node-title-text" title="دبل كليك لإعادة التسمية">${esc(node.title || meta.title)}</span>
            ${isOrphan ? '<span class="orphan-pill" title="النود ده مش متوصل بأي سلك">غير موصول</span>' : ''}
          </span>
          ${stepNum ? `<span class="node-step-num">${stepNum}</span>` : ''}
          ${meta.canDelete ? `<button type="button" class="node-del-btn" data-del="${node.id}" title="حذف">✕</button>` : ''}
        </div>
        <div class="node-body">
          ${renderNodeBody(node)}
        </div>
        ${portsHtml}
      `;

      // Path Highlighting on hover (#41)
      el.addEventListener('mouseenter', () => { hoveredNodeId = node.id; renderEdges(); });
      el.addEventListener('mouseleave', () => { if (hoveredNodeId === node.id) { hoveredNodeId = null; renderEdges(); } });

      // Double-click node title for instant inline rename (also triggered by Right-Click -> Rename!)
      const startInlineRename = () => {
        const curSpan = el.querySelector('.node-title-text');
        if (!curSpan) return;
        const inp = document.createElement('input');
        inp.type = 'text';
        inp.className = 'node-title-input';
        inp.value = node.title || meta.title;
        curSpan.replaceWith(inp);
        inp.focus();
        inp.select();
        const commit = () => {
          const val = inp.value.trim();
          if (val && val !== node.title) {
            pushHistory();
            node.title = val;
          }
          render();
        };
        inp.addEventListener('blur', commit);
        inp.addEventListener('keydown', (ke) => {
          if (ke.key === 'Enter') { ke.preventDefault(); inp.blur(); }
          if (ke.key === 'Escape') { inp.value = node.title || meta.title; inp.blur(); }
        });
        inp.addEventListener('pointerdown', (me) => me.stopPropagation());
      };

      const titleSpan = el.querySelector('.node-title-text');
      if (titleSpan) {
        titleSpan.addEventListener('dblclick', (e) => {
          e.stopPropagation();
          startInlineRename();
        });
      }

      // Custom Right-Click Context Menu on Node!
      el.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (!window.openContextMenu) return;
        const outPortName = node.type === 'follow_gate' ? 'followed' : 'out';
        const hasEdges = flow.edges.some(ed => ed.from === node.id || ed.to === node.id);
        const items = [
          { label: 'تعديل الإعدادات', icon: 'edit', onClick: () => selectNode(node.id) },
          { label: 'إعادة تسمية النود', icon: 'rename', onClick: () => startInlineRename() }
        ];
        if (hasOut) {
          items.push({
            label: 'إضافة خطوة بعدها',
            icon: 'plus',
            onClick: () => {
              const pos = getPortCoords(node.id, outPortName, 'out');
              showDropPicker(e.clientX, e.clientY, node.id, outPortName, pos.x - 120, pos.y);
            }
          });
        }
        if (meta.canDelete) {
          items.push({
            label: 'نسخ النود',
            icon: 'copy',
            onClick: () => {
              pushHistory();
              const clone = JSON.parse(JSON.stringify(node));
              clone.id = `node_${node.type}_${Date.now().toString(36)}`;
              clone.x = node.x - 32;
              clone.y = node.y + 48;
              flow.nodes.push(clone);
              render();
              selectNode(clone.id);
            }
          });
        }
        if (hasEdges) {
          items.push({
            label: 'فصل كل الأسلاك المتصلة',
            icon: 'unlink',
            onClick: () => {
              pushHistory();
              flow.edges = flow.edges.filter(ed => ed.from !== node.id && ed.to !== node.id);
              render();
            }
          });
        }
        if (meta.canDelete) {
          items.push({ sep: true });
          items.push({ label: 'حذف النود', icon: 'trash', kbd: 'Del', danger: true, onClick: () => deleteNode(node.id) });
        }
        window.openContextMenu(e.clientX, e.clientY, items);
      });

      // Drag node with tactile lift shadow (Pointer Events: mouse + touch!)
      el.addEventListener('pointerdown', (e) => {
        if ((e.button && e.button !== 0) || e.isPrimary === false) return;
        if (e.target.closest('.node-del-btn') || e.target.closest('.node-port') || e.target.closest('.node-title-input') || e.target.closest('[data-open-gallery]')) return;
        e.stopPropagation();
        const rect = document.getElementById('flowCanvas').getBoundingClientRect();
        const mouseStageX = (e.clientX - rect.left - pan.x) / zoom;
        const mouseStageY = (e.clientY - rect.top - pan.y) / zoom;
        draggingNode = node;
        dragOffset.x = mouseStageX - node.x;
        dragOffset.y = mouseStageY - node.y;
        node._moved = false;
        node._dragStartSnap = JSON.stringify(flow);
        el.classList.add('dragging');
      });

      el.addEventListener('click', (e) => {
        if (e.target.closest('.node-del-btn') || e.target.closest('.node-port')) return;
        e.stopPropagation();
        if (!node._moved) {
          selectNode(node.id);
        }
      });

      el.querySelectorAll('[data-del]').forEach(delBtn => {
        delBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          deleteNode(node.id);
        });
      });

      const dupNodeBtn = el.querySelector('[data-dupnode]');
      if (dupNodeBtn) {
        dupNodeBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          pushHistory();
          const clone = JSON.parse(JSON.stringify(node));
          clone.id = `node_${node.type}_${Date.now().toString(36)}`;
          clone.x = node.x - 32;
          clone.y = node.y + 48;
          flow.nodes.push(clone);
          render();
          selectNode(clone.id);
        });
      }

      // Quick 1-click Multi-Select Reel/Carousel gallery swap directly from the Trigger node card!
      const swapBtn = el.querySelector('[data-open-gallery]');
      if (swapBtn) {
        swapBtn.addEventListener('pointerdown', (e) => e.stopPropagation());
        swapBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          if (window.openMediaGallery) {
            const accId = node.data?.accountId || getAccounts()[0]?.id;
            const rawIds = Array.isArray(node.data?.postIds) && node.data.postIds.length ? node.data.postIds : [node.data?.postId || getLatestPostId(accId)];
            const curIds = rawIds.filter(id => id && id !== 'post_all');
            window.openMediaGallery({
              accountId: accId,
              selectedPostIds: curIds.length ? curIds : [getLatestPostId(accId)],
              multi: true,
              onSelectMulti: (chosenIds) => {
                pushHistory();
                const clean = (chosenIds || []).filter(id => id && id !== 'post_all');
                node.data.postIds = clean.length ? clean : [getLatestPostId(accId)];
                node.data.postId = node.data.postIds[0];
                node.data.channel = 'comment';
                render();
                if (selectedNodeId === node.id) renderInspector(node);
              }
            });
          }
        });
      }

      // Start wiring from unified "+" output port (drag to ANYWHERE on a valid target node OR drop on empty canvas to spawn!)
      el.querySelectorAll('[data-port-type="out"]').forEach(portEl => {
        portEl.addEventListener('pointerdown', (e) => {
          if ((e.button && e.button !== 0) || e.isPrimary === false) return;
          e.stopPropagation();
          hideDropPicker();
          const pos = getPortCoords(node.id, portEl.dataset.portName || 'out', 'out');
          connectingFrom = {
            nodeId: node.id,
            port: portEl.dataset.portName || 'out',
            x: pos.x,
            y: pos.y,
            startClientX: e.clientX,
            startClientY: e.clientY,
            moved: false
          };
          magneticTargetNodeId = null;
          invalidTargetHint = null;
          tempMousePos = { x: pos.x, y: pos.y };
          document.getElementById('flowCanvas')?.classList.add('is-wiring');
          highlightEligibleTargets(node);
        });
      });

      // Drop wiring onto input port (enforces strict stage & cycle rules!)
      el.querySelectorAll('[data-port-type="in"]').forEach(portEl => {
        portEl.addEventListener('pointerup', (e) => {
          e.stopPropagation();
          if (connectingFrom && connectingFrom.nodeId !== node.id) {
            const fromNode = flow.nodes.find(n => n.id === connectingFrom.nodeId);
            const check = validateConnection(fromNode, node);
            if (check.ok) {
              pushHistory();
              flow.edges.push({
                id: 'e_' + Date.now(),
                from: connectingFrom.nodeId,
                fromPort: connectingFrom.port,
                to: node.id
              });
            } else if (check.reason && window.showToast) {
              window.showToast(check.reason, 'error');
            }
          }
          clearWiringVisuals();
          connectingFrom = null;
          tempMousePos = null;
          render();
        });
      });

      layer.appendChild(el);
    });

    lastSpawnedId = null;
    renderEdges();
  }

  function getPortCoords(nodeId, portName, kind) {
    const node = flow.nodes.find(n => n.id === nodeId);
    const el = document.querySelector(`.flow-node[data-node-id="${nodeId}"]`);
    if (!node) return { x: 0, y: 0 };
    const w = el ? el.offsetWidth : 256;
    const h = el ? el.offsetHeight : 140;

    if (kind === 'in') {
      // Stop right at the outer rim of the input port so the arrowhead lands cleanly beside the dot
      return { x: node.x + w + 8, y: node.y + h / 2 };
    }
    if (portName === 'followed') {
      return { x: node.x - 11, y: node.y + h - 27 };
    }
    return { x: node.x - 11, y: node.y + h / 2 };
  }

  function bezierPath(x1, y1, x2, y2) {
    // RTL normal flow: target is to the left of source (x2 < x1)
    if (x2 < x1 - 24) {
      const dx = Math.max(54, Math.min(180, (x1 - x2) * 0.48));
      return `M ${x1} ${y1} C ${x1 - dx} ${y1}, ${x2 + dx} ${y2}, ${x2} ${y2}`;
    }
    // Target is directly below or to the right: smooth S-curve routing around cards without slicing through them
    const midY = (y1 + y2) / 2;
    const bulge = 75;
    return `M ${x1} ${y1} C ${x1 - bulge} ${y1}, ${x1 - bulge} ${midY}, ${(x1 + x2) / 2} ${midY} S ${x2 + bulge} ${y2}, ${x2} ${y2}`;
  }

  function renderEdges() {
    const svg = document.getElementById('flowEdgesSvg');
    if (!svg) return;
    // Crisp SVG arrowhead defs for calm solid directional wires
    svg.innerHTML = `<defs>
      <marker id="arrow-gray" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
        <path d="M 1 1.5 L 8.5 5 L 1 8.5 z" fill="#71717a"/>
      </marker>
      <marker id="arrow-green" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
        <path d="M 1 1.5 L 8.5 5 L 1 8.5 z" fill="#22c55e"/>
      </marker>
    </defs>`;

    flow.edges.forEach(edge => {
      const p1 = getPortCoords(edge.from, edge.fromPort || 'out', 'out');
      const p2 = getPortCoords(edge.to, 'in', 'in');
      const g = document.createElementNS('http://www.w3.org/2000/svg', 'g');
      g.setAttribute('class', 'edge-group');

      const isLit = hoveredNodeId && (edge.from === hoveredNodeId || edge.to === hoveredNodeId);
      const isDim = hoveredNodeId && !isLit;
      const isFollowed = edge.fromPort === 'followed';
      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.setAttribute('d', bezierPath(p1.x, p1.y, p2.x, p2.y));
      path.setAttribute('class', `flow-edge-path ${isFollowed ? 'edge-followed' : ''} ${isLit ? 'edge-lit' : ''} ${isDim ? 'edge-dim' : ''}`);
      path.setAttribute('marker-end', isFollowed ? 'url(#arrow-green)' : 'url(#arrow-gray)');
      const removeEdge = (e) => {
        e.stopPropagation();
        pushHistory();
        flow.edges = flow.edges.filter(ed => ed.id !== edge.id);
        render();
      };
      path.addEventListener('click', removeEdge);
      // Right-Click Context Menu on any Wire (Insert in middle / Disconnect)
      g.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (!window.openContextMenu) return;
        window.openContextMenu(e.clientX, e.clientY, [
          {
            label: 'إدراج خطوة في المنتصف',
            icon: 'plus',
            onClick: () => showDropPicker(e.clientX, e.clientY, edge.from, edge.fromPort || 'out', mx, my, edge.id)
          },
          { sep: true },
          { label: 'حذف السلك', icon: 'trash', danger: true, onClick: () => removeEdge(e) }
        ]);
      });
      g.appendChild(path);

      const mx = (p1.x + p2.x) / 2;
      const my = (p1.y + p2.y) / 2;

      if (edge.fromPort === 'followed') {
        const bg = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
        bg.setAttribute('x', mx - 42);
        bg.setAttribute('y', my - 11);
        bg.setAttribute('width', 84);
        bg.setAttribute('height', 20);
        bg.setAttribute('rx', 10);
        bg.setAttribute('fill', '#0d1a12');
        bg.setAttribute('stroke', '#22c55e');
        bg.setAttribute('stroke-width', '1');
        g.appendChild(bg);

        const lbl = document.createElementNS('http://www.w3.org/2000/svg', 'text');
        lbl.setAttribute('x', mx);
        lbl.setAttribute('y', my + 3);
        lbl.setAttribute('text-anchor', 'middle');
        lbl.setAttribute('class', 'edge-label-pill');
        lbl.textContent = 'بعد الفولو ✓';
        g.appendChild(lbl);

        // Hover disconnect × right beside the green pill
        const delG = document.createElementNS('http://www.w3.org/2000/svg', 'g');
        delG.setAttribute('class', 'edge-del-group');
        delG.addEventListener('click', removeEdge);
        const c = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
        c.setAttribute('cx', mx - 54); c.setAttribute('cy', my - 1); c.setAttribute('r', 9);
        c.setAttribute('fill', '#dc2626');
        const t = document.createElementNS('http://www.w3.org/2000/svg', 'text');
        t.setAttribute('x', mx - 54); t.setAttribute('y', my + 3);
        t.setAttribute('text-anchor', 'middle'); t.setAttribute('fill', '#fff');
        t.setAttribute('font-size', '11'); t.setAttribute('font-weight', '700');
        t.textContent = '×';
        delG.appendChild(c); delG.appendChild(t);
        g.appendChild(delG);
      } else {
        // Explicit hover Mid-Wire Actions: "+" insert node in between & "×" disconnect
        const actG = document.createElementNS('http://www.w3.org/2000/svg', 'g');
        actG.setAttribute('class', 'edge-del-group');

        // Insert "+" button
        const insG = document.createElementNS('http://www.w3.org/2000/svg', 'g');
        insG.addEventListener('click', (e) => {
          e.stopPropagation();
          showDropPicker(e.clientX, e.clientY, edge.from, edge.fromPort || 'out', mx, my, edge.id);
        });
        const ic = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
        ic.setAttribute('cx', mx + 12); ic.setAttribute('cy', my); ic.setAttribute('r', 10);
        ic.setAttribute('fill', '#7c3aed');
        const it = document.createElementNS('http://www.w3.org/2000/svg', 'text');
        it.setAttribute('x', mx + 12); it.setAttribute('y', my + 4);
        it.setAttribute('text-anchor', 'middle'); it.setAttribute('fill', '#fff');
        it.setAttribute('font-size', '13'); it.setAttribute('font-weight', '700');
        it.textContent = '+';
        insG.appendChild(ic); insG.appendChild(it);

        // Disconnect "×" button
        const delG = document.createElementNS('http://www.w3.org/2000/svg', 'g');
        delG.addEventListener('click', removeEdge);
        const c = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
        c.setAttribute('cx', mx - 12); c.setAttribute('cy', my); c.setAttribute('r', 10);
        c.setAttribute('fill', '#dc2626');
        const t = document.createElementNS('http://www.w3.org/2000/svg', 'text');
        t.setAttribute('x', mx - 12); t.setAttribute('y', my + 4);
        t.setAttribute('text-anchor', 'middle'); t.setAttribute('fill', '#fff');
        t.setAttribute('font-size', '11'); t.setAttribute('font-weight', '700');
        t.textContent = '×';
        delG.appendChild(c); delG.appendChild(t);

        actG.appendChild(insG);
        actG.appendChild(delG);
        g.appendChild(actG);
      }
      svg.appendChild(g);
    });

    if (connectingFrom && tempMousePos) {
      const targetPos = magneticTargetNodeId
        ? getPortCoords(magneticTargetNodeId, 'in', 'in')
        : tempMousePos;
      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.setAttribute('d', bezierPath(connectingFrom.x, connectingFrom.y, targetPos.x, targetPos.y));
      path.setAttribute('class', `flow-edge-path edge-temp ${magneticTargetNodeId ? 'edge-snapped' : ''}`);
      svg.appendChild(path);
    } else if (pendingDropContext) {
      // Keep calm preview wire connected from "+" handle to the open drop picker!
      const p1 = getPortCoords(pendingDropContext.fromNodeId, pendingDropContext.fromPort || 'out', 'out');
      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.setAttribute('d', bezierPath(p1.x, p1.y, pendingDropContext.stageX, pendingDropContext.stageY));
      path.setAttribute('class', 'flow-edge-path edge-temp');
      svg.appendChild(path);
    }

    const statsEl = document.getElementById('flowStatsPill');
    if (statsEl) {
      const stepsCount = flow.nodes.filter(n => n.type !== 'sticky_note').length;
      statsEl.textContent = `${stepsCount} خطوات · ${flow.edges.length} روابط`;
    }

    updateFlowHealth();
    renderMinimap();
    renderPhoneDrawer();
  }

  let _lastHealthNodeId = null;
  function isValidHttpUrlFb(raw) {
    const s = String(raw || '').trim();
    if (!s) return false;
    try {
      const u = new URL(s);
      return u.protocol === 'https:' || u.protocol === 'http:';
    } catch { return false; }
  }

  function validateFlow() {
    const errors = [];
    const warnings = [];
    const reachable = getReachableNodeIds();
    const trig = flow.nodes.find(n => n.type === 'trigger');
    if (trig && trig.data?.triggerType !== 'any') {
      const cleanKws = (trig.data?.keywords || []).map(k => String(k || '').trim()).filter(Boolean);
      if (!cleanKws.length) {
        errors.push({ nodeId: trig.id, msg: 'اختر كلمات مفتاحية أو حوّل التريجر لكل الكومنتات' });
      }
    }
    const dmNodes = flow.nodes.filter(n => (n.type === 'dm_message' || n.type === 'dm_card') && reachable.has(n.id));
    if (!dmNodes.length) {
      warnings.push({ nodeId: trig?.id, msg: 'لا توجد خطوة رسالة DM متوصلة' });
    }
    for (const dn of dmNodes) {
      const msgTxt = String(dn.data?.message || dn.data?.title || '').trim();
      const subTxt = String(dn.data?.subtitle || '').trim();
      const exMsgTxt = String(dn.data?.existingFollowerMessage || '').trim();
      const exSubTxt = String(dn.data?.existingFollowerSubtitle || '').trim();
      if (!msgTxt && !exMsgTxt) {
        errors.push({ nodeId: dn.id, msg: 'نص رسالة الـ DM فاضي — اكتب الرسالة قبل الحفظ' });
      }
      if (Array.from(msgTxt).length > 640 || Array.from(exMsgTxt).length > 640) {
        errors.push({ nodeId: dn.id, msg: 'نص رسالة الـ DM أطول من 640 حرف (حد إنستجرام)' });
      } else if ((subTxt && Array.from(msgTxt).length > 80) || (exSubTxt && Array.from(exMsgTxt).length > 80)) {
        errors.push({ nodeId: dn.id, msg: 'عند استخدام سطر ثانوي، العنوان لا يتعدى 80 حرف' });
      }
      const urlBtns = (dn.data?.buttons || []).filter(b => b.type === 'url');
      for (const b of urlBtns) {
        const val = String(b.value || '').trim();
        if (!val) {
          errors.push({ nodeId: dn.id, msg: 'في زر رابط فاضي — اكتب رابط يبدأ بـ https://' });
          break;
        }
        if (!isValidHttpUrlFb(val)) {
          errors.push({ nodeId: dn.id, msg: 'رابط غير صالح — لازم يبدأ بـ https:// أو http://' });
          break;
        }
        if (/example\.com/i.test(val)) {
          warnings.push({ nodeId: dn.id, msg: 'غيّر الرابط التجريبي (example.com) للينك الحقيقي' });
          break;
        }
      }
      const longBtn = (dn.data?.buttons || []).find(b => Array.from(String(b.label || '')).length > 20);
      if (longBtn) {
        errors.push({ nodeId: dn.id, msg: 'نص زر أطول من 20 حرف (حد إنستجرام)' });
      }
    }
    const whNode = flow.nodes.find(n => n.type === 'webhook_http' && reachable.has(n.id));
    if (whNode && whNode.data?.url && !String(whNode.data.url).trim().startsWith('https://')) {
      errors.push({ nodeId: whNode.id, msg: 'رابط الـ Webhook الخارجي لازم يبدأ بـ https://' });
    }
    const disconnected = flow.nodes.find(n => n.type !== 'trigger' && n.type !== 'sticky_note' && !reachable.has(n.id));
    if (disconnected) {
      warnings.push({ nodeId: disconnected.id, msg: `خطوة «${disconnected.title || disconnected.type}» مش متوصلة` });
    }
    return { errors, warnings, all: [...errors, ...warnings] };
  }

  function updateFlowHealth() {
    const pill = document.getElementById('flowHealthPill');
    if (!pill) return;
    const { errors, all: issues } = validateFlow();
    if (!issues.length) {
      _lastHealthNodeId = null;
      pill.className = 'flow-health-pill ok';
      pill.textContent = 'جاهز ✓';
      pill.title = 'كل الخطوات والروابط سليمة وجاهزة للتشغيل';
    } else {
      _lastHealthNodeId = issues[0].nodeId || null;
      pill.className = 'flow-health-pill warn';
      pill.textContent = `تنبيه · ${issues.length}`;
      pill.title = issues.map(i => `• ${i.msg}`).join('\n');
    }
  }

  let phonePreviewAsFollower = false;

  function renderPhoneDrawer() {
    const body = document.getElementById('phoneDrawerBody');
    if (!body) return;
    const trigger = flow.nodes.find(n => n.type === 'trigger');
    const acc = getAccounts().find(a => a.id === trigger?.data?.accountId) || getAccounts()[0];
    const handleEl = document.getElementById('phoneDrawerHandle');
    if (handleEl && acc) handleEl.textContent = acc.handle;
    const avatarChar = String(acc?.handle || 'R').replace(/^@/, '').charAt(0).toUpperCase() || 'R';

    const reachable = getReachableNodeIds();
    const reply = flow.nodes.find(n => n.type === 'public_reply' && reachable.has(n.id));
    const opening = flow.nodes.find(n => n.type === 'opening_dm' && reachable.has(n.id));
    const follow = flow.nodes.find(n => n.type === 'follow_gate' && reachable.has(n.id));
    const lead = flow.nodes.find(n => n.type === 'lead_capture' && reachable.has(n.id));

    const sampleKw = (trigger?.data?.keywords || [])[0] || 'لينك';
    const botBubble = (text, btnsHtml = '', subtitle = '') => `
      <div class="ph-row ph-bot">
        <span class="ph-av">${esc(avatarChar)}</span>
        <div class="ph-bubble ph-bubble-bot" dir="rtl">
          <div class="ph-text">${esc(text)}</div>
          ${subtitle ? `<div class="ph-subtext">${esc(subtitle)}</div>` : ''}
          ${btnsHtml ? `<div class="ph-btns">${btnsHtml}</div>` : ''}
        </div>
      </div>
    `;
    const userBubble = (text) => `
      <div class="ph-row ph-user">
        <div class="ph-bubble ph-bubble-user" dir="rtl">${esc(text)}</div>
      </div>
    `;

    let html = `
      ${follow ? `
        <div class="ph-mode-seg" dir="rtl">
          <button type="button" class="ph-mode-btn ${!phonePreviewAsFollower ? 'active' : ''}" data-phmode="new">زائر جديد (مش عامل فولو)</button>
          <button type="button" class="ph-mode-btn ${phonePreviewAsFollower ? 'active' : ''}" data-phmode="existing">متابع من الأول ✓</button>
        </div>
      ` : ''}
      <div class="phone-ig-thread" dir="ltr">
    `;

    const isStoryFlow = (trigger?.data?.channel || 'comment') === 'story_reply';

    // Context header (Story Reply OR Comment + Public Reply)
    if (isStoryFlow) {
      html += `
        <div class="ph-comment-card" dir="rtl">
          <div class="ph-comment-line"><strong>المتابع رد على الستوري</strong> <span>${esc(sampleKw)}</span></div>
        </div>
      `;
    } else if (reply) {
      const repTxt = (reply.data?.variations || [])[0] || 'بعتلك على الخاص';
      html += `
        <div class="ph-comment-card" dir="rtl">
          <div class="ph-comment-line"><strong>المتابع</strong> <span>${esc(sampleKw)}</span></div>
          <div class="ph-comment-reply"><strong class="handle-ltr">${esc(acc?.handle || '@account')}</strong> <span>${esc(repTxt)}</span></div>
        </div>
      `;
    }
    html += `<div class="ph-sys-note" dir="rtl">بداية محادثة الـ DM (على موبايل المتابع)</div>`;

    if (opening) {
      const txt = (opening.data?.message || 'أهلاً دوس START 👇').replace(/\{username\}/gi, '@omar');
      const sub = (opening.data?.subtitle || '').replace(/\{username\}/gi, '@omar');
      const btnLabel = opening.data?.buttonText || 'START';
      html += botBubble(txt, `<span class="ph-btn">${esc(btnLabel)}</span>`, sub);
      html += userBubble(btnLabel);
    }

    if (follow && !phonePreviewAsFollower) {
      const txt = (follow.data?.requestMessage || 'ممكن تعمل فولو وترجع تاني؟ 🫡').replace(/\{username\}/gi, '@omar');
      const sub = (follow.data?.requestSubtitle || '').replace(/\{username\}/gi, '@omar');
      const profBtn = follow.data?.showProfileButton !== false
        ? `<span class="ph-btn ph-btn-url">${esc(follow.data?.profileButtonText || 'البروفايل')}</span>`
        : '';
      const confirmLbl = follow.data?.confirmButtonText || 'عملت فولو';
      html += `<div class="ph-sys-note" dir="rtl">مش عامل فولو ← يظهرله طلب الفولو</div>`;
      html += botBubble(txt, `${profBtn}<span class="ph-btn">${esc(confirmLbl)}</span>`, sub);
      html += userBubble(confirmLbl);
    } else if (follow && phonePreviewAsFollower) {
      html += `<div class="ph-sys-note" dir="rtl">عامل فولو من الأول ← يتخطى طلب الفولو فورًا</div>`;
    }

    if (lead) {
      const txt = (lead.data?.promptMessage || 'ابعتلي رقم الواتساب').replace(/\{username\}/gi, '@omar');
      html += botBubble(txt);
      html += userBubble(lead.data?.field === 'email' ? 'user@email.com' : '01012345678');
    }

    // Render ALL chained reachable DM nodes in BFS order using the matching message variant!
    const useExistingVariant = !!(follow && phonePreviewAsFollower);
    const dmNodes = [];
    if (trigger) {
      const seen = new Set([trigger.id]);
      const q = [trigger.id];
      while (q.length) {
        const cur = q.shift();
        const n = flow.nodes.find(x => x.id === cur);
        if (n && reachable.has(cur) && (n.type === 'dm_message' || n.type === 'dm_card' || (n.type === 'followup_dm' && n.data?.mode !== 'on_quick_reply'))) {
          dmNodes.push(n);
        }
        flow.edges.forEach(e => {
          if (e.from === cur && e.to && !seen.has(e.to)) { seen.add(e.to); q.push(e.to); }
        });
      }
    }
    dmNodes.forEach((dmNode) => {
      const isExisting = useExistingVariant && String(dmNode.data?.existingFollowerMessage || '').trim();
      const rawTxt = dmNode.type === 'dm_card'
        ? (dmNode.data?.title || dmNode.data?.subtitle || '')
        : (isExisting ? dmNode.data.existingFollowerMessage : (dmNode.data?.message || ''));
      const rawSub = dmNode.type === 'dm_card'
        ? (dmNode.data?.title ? (dmNode.data?.subtitle || '') : '')
        : (isExisting ? (dmNode.data?.existingFollowerSubtitle || '') : (dmNode.data?.subtitle || ''));
      const txt = rawTxt.replace(/\{username\}/gi, '@omar');
      const sub = rawSub.replace(/\{username\}/gi, '@omar');
      const btnsHtml = (dmNode.data?.buttons || []).map(b =>
        `<span class="ph-btn ${b.type === 'url' ? 'ph-btn-url' : ''}">${esc(b.label || 'اللينك')}</span>`
      ).join('');
      html += botBubble(txt, btnsHtml, sub);
    });

    html += '</div>';
    body.innerHTML = html;
    body.querySelectorAll('.ph-mode-btn').forEach(btn => {
      btn.onclick = () => {
        phonePreviewAsFollower = btn.dataset.phmode === 'existing';
        renderPhoneDrawer();
      };
    });
  }

  let minimapBounds = { minX: -500, minY: 0, scale: 0.08, padX: 12, padY: 12 };

  function renderMinimap() {
    const mm = document.getElementById('flowMinimap');
    const canvas = document.getElementById('flowCanvas');
    if (!mm) return;
    if (!flow.nodes.length) { mm.innerHTML = ''; return; }
    const mmW = mm.clientWidth || 156;
    const mmH = mm.clientHeight || 88;

    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    flow.nodes.forEach(n => {
      minX = Math.min(minX, n.x);
      minY = Math.min(minY, n.y);
      maxX = Math.max(maxX, n.x + 256);
      maxY = Math.max(maxY, n.y + 160);
    });
    const spanX = Math.max(600, maxX - minX + 240);
    const spanY = Math.max(400, maxY - minY + 200);
    const scale = Math.min((mmW - 16) / spanX, (mmH - 16) / spanY);
    const originX = minX - 120;
    const originY = minY - 100;
    minimapBounds = { originX, originY, scale };

    const colors = {
      trigger: '#7c3aed',
      public_reply: '#38bdf8',
      opening_dm: '#818cf8',
      follow_gate: '#f59e0b',
      lead_capture: '#06b6d4',
      delay: '#eab308',
      add_tag: '#a855f7',
      dm_message: '#ec4899',
      followup_dm: '#22c55e',
      ab_split: '#f43f5e',
      coupon: '#10b981',
      spot_limit: '#fb923c',
      webhook_http: '#64748b',
      dm_card: '#e879f9',
      sticky_note: '#facc15'
    };

    const dots = flow.nodes.map(n => {
      const lx = Math.max(3, Math.min(mmW - 18, 8 + (n.x - originX) * scale));
      const ly = Math.max(3, Math.min(mmH - 12, 8 + (n.y - originY) * scale));
      const isSel = n.id === selectedNodeId;
      return `<div class="mm-dot ${isSel ? 'active' : ''}" style="left:${lx}px; top:${ly}px; width:${Math.max(10, 256 * scale)}px; height:${Math.max(6, 125 * scale)}px; background:${colors[n.type] || '#6366f1'};"></div>`;
    }).join('');

    let vpHtml = '';
    if (canvas) {
      const cw = canvas.clientWidth || 960;
      const ch = canvas.clientHeight || 580;
      const viewStageX = -pan.x / zoom;
      const viewStageY = -pan.y / zoom;
      const viewStageW = cw / zoom;
      const viewStageH = ch / zoom;
      const vx = Math.max(1, Math.min(mmW - 12, 8 + (viewStageX - originX) * scale));
      const vy = Math.max(1, Math.min(mmH - 10, 8 + (viewStageY - originY) * scale));
      const vw = Math.max(16, Math.min(mmW - 2, viewStageW * scale));
      const vh = Math.max(12, Math.min(mmH - 2, viewStageH * scale));
      vpHtml = `<div class="mm-viewport" style="left:${vx}px; top:${vy}px; width:${vw}px; height:${vh}px;"></div>`;
    }

    mm.innerHTML = dots + vpHtml;
  }

  /* --- NODE INSPECTOR DRAWER --- */
  function selectNode(nodeId) {
    selectedNodeId = nodeId;
    document.querySelectorAll('.flow-node').forEach(el => {
      el.classList.toggle('selected', el.dataset.nodeId === nodeId);
    });
    const node = flow.nodes.find(n => n.id === nodeId);
    if (!node) return;
    const inspector = document.getElementById('nodeInspector');
    inspector.classList.add('open');

    // Keep selected node completely unobstructed (clear of left Inspector 428px, right edge, top/bottom)
    const canvas = document.getElementById('flowCanvas');
    if (canvas) {
      const cw = canvas.clientWidth || 960;
      const ch = canvas.clientHeight || 580;
      const nodeW = 264 * zoom;
      const nodeH = 180 * zoom;
      const sx = node.x * zoom + pan.x;
      const sy = node.y * zoom + pan.y;
      const minLeft = 432;
      const maxRight = cw - 32;
      if (sx < minLeft) {
        pan.x += (minLeft + 18 - sx);
      } else if (sx + nodeW > maxRight) {
        pan.x -= (sx + nodeW - maxRight + 18);
      }
      if (sy < 68) {
        pan.y += (82 - sy);
      } else if (sy + nodeH > ch - 70) {
        pan.y -= (sy + nodeH - (ch - 82));
      }
      applyTransform();
    }
    renderInspector(node);
  }

  function closeInspector() {
    selectedNodeId = null;
    document.querySelectorAll('.flow-node').forEach(el => el.classList.remove('selected'));
    const inspector = document.getElementById('nodeInspector');
    if (inspector) inspector.classList.remove('open');
  }

  function mountTagChipInput(containerEl, opts) {
    if (!containerEl) return;
    let list = Array.isArray(opts.values) ? [...opts.values] : [];
    const isDanger = opts.variant === 'danger';

    const draw = () => {
      containerEl.innerHTML = '';
      const box = document.createElement('div');
      box.className = `rf-chip-box ${isDanger ? 'danger-box' : ''}`;

      list.forEach((word, idx) => {
        const chip = document.createElement('span');
        chip.className = `rf-chip ${isDanger ? 'danger' : ''}`;
        chip.innerHTML = `<span>${esc(word)}</span><button type="button" class="rf-chip-del" title="حذف">×</button>`;
        chip.querySelector('.rf-chip-del').onclick = (e) => {
          e.stopPropagation();
          list.splice(idx, 1);
          opts.onChange([...list]);
          draw();
        };
        box.appendChild(chip);
      });

      const inpWrap = document.createElement('div');
      inpWrap.className = 'rf-chip-input-row';
      const inp = document.createElement('input');
      inp.type = 'text';
      inp.className = 'rf-chip-input';
      inp.placeholder = list.length ? 'أضف كلمة + Enter...' : (opts.placeholder || 'اكتب كلمة واضغط Enter...');
      inp.autocomplete = 'off';

      const addBtn = document.createElement('button');
      addBtn.type = 'button';
      addBtn.className = 'rf-chip-add-btn';
      addBtn.title = 'إضافة الكلمة (Enter)';
      addBtn.textContent = '+';

      const commitWord = (raw) => {
        const parts = String(raw || '').split(/[,،\n]/).map(s => s.trim()).filter(Boolean);
        let added = false;
        parts.forEach(w => {
          if (!list.some(x => x.toLowerCase() === w.toLowerCase())) {
            list.push(w);
            added = true;
          }
        });
        if (added) {
          opts.onChange([...list]);
          draw();
          setTimeout(() => containerEl.querySelector('.rf-chip-input')?.focus(), 10);
        } else {
          inp.value = '';
        }
      };

      inp.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ',' || e.key === '،') {
          e.preventDefault();
          if (inp.value.trim()) commitWord(inp.value);
        } else if (e.key === 'Backspace' && !inp.value && list.length) {
          list.pop();
          opts.onChange([...list]);
          draw();
          setTimeout(() => containerEl.querySelector('.rf-chip-input')?.focus(), 10);
        }
      });

      inp.addEventListener('blur', () => {
        if (inp.value.trim()) commitWord(inp.value);
      });

      addBtn.onclick = (e) => {
        e.stopPropagation();
        if (inp.value.trim()) commitWord(inp.value);
        else inp.focus();
      };

      inpWrap.appendChild(inp);
      inpWrap.appendChild(addBtn);
      box.appendChild(inpWrap);
      box.addEventListener('click', (e) => {
        if (!e.target.closest('button')) inp.focus();
      });
      containerEl.appendChild(box);

      if (Array.isArray(opts.suggestions) && opts.suggestions.length) {
        const remaining = opts.suggestions.filter(s => !list.some(x => x.toLowerCase() === s.toLowerCase()));
        if (remaining.length) {
          const sugRow = document.createElement('div');
          sugRow.className = 'rf-chip-suggestions';
          remaining.forEach(s => {
            const b = document.createElement('button');
            b.type = 'button';
            b.className = 'rf-chip-sug-btn';
            b.textContent = `+ ${s}`;
            b.onclick = () => commitWord(s);
            sugRow.appendChild(b);
          });
          containerEl.appendChild(sugRow);
        }
      }
    };

    draw();
  }

  const NODE_SUBTITLES = {
    trigger: 'يحدد الريل ومتى يبدأ الأوتوميشن',
    public_reply: 'يرد تلقائيًا في التعليقات بصيغ متنوعة',
    opening_dm: 'أول رسالة خاص قبل فحص المتابعة',
    follow_gate: 'يتأكد من المتابعة قبل إرسال الرابط',
    dm_message: 'الرسالة النهائية وأزرار الروابط',
    followup_dm: 'رسالة إضافية بعد الرد أو الرابط',
    lead_capture: 'يجمع الواتساب أو الإيميل في العملاء',
    delay: 'انتظار طبيعي بين الرسائل بالثواني',
    add_tag: 'يضيف تصنيف تلقائي للشخص في العملاء',
    ab_split: 'يقارن نسختين رسالة بنسبة 50/50',
    coupon: 'يبعت كود خصم مختلف لكل متابع',
    spot_limit: 'يحدد أقصى عدد مستفيدين للعرض',
    dm_card: 'بطاقة بصورة وعنوان وأزرار في الخاص',
    webhook_http: 'يرسل البيانات لخدمة خارجية',
    sticky_note: 'ملاحظة تنظيمية لك على اللوحة'
  };

  function renderInspector(node) {
    const meta = NODE_META[node.type] || { color: '#8b5cf6', title: node.title, canDelete: true };
    document.getElementById('inspectorTitle').textContent = node.title || meta.title;
    const icoEl = document.getElementById('inspectorIcon');
    if (icoEl) {
      icoEl.style.background = `${meta.color || '#8b5cf6'}22`;
      icoEl.style.color = meta.color || '#8b5cf6';
      icoEl.innerHTML = NODE_ICONS[node.type] || NODE_ICONS.trigger;
    }
    const subEl = document.getElementById('inspectorSub');
    if (subEl) subEl.textContent = NODE_SUBTITLES[node.type] || '';

    // Wire Inspector Step-Through Footer (Prev / Next / Duplicate / Delete)
    const navNodes = flow.nodes.filter(n => n.type !== 'sticky_note');
    const curIdx = navNodes.findIndex(n => n.id === node.id);
    const posEl = document.getElementById('insStepPos');
    if (posEl) posEl.textContent = curIdx >= 0 ? `${curIdx + 1} / ${navNodes.length}` : '—';
    const prevBtn = document.getElementById('insPrevNodeBtn');
    const nextBtn = document.getElementById('insNextNodeBtn');
    if (prevBtn) {
      prevBtn.disabled = curIdx <= 0;
      prevBtn.onclick = () => curIdx > 0 && selectNode(navNodes[curIdx - 1].id);
    }
    if (nextBtn) {
      nextBtn.disabled = curIdx < 0 || curIdx >= navNodes.length - 1;
      nextBtn.onclick = () => curIdx >= 0 && curIdx < navNodes.length - 1 && selectNode(navNodes[curIdx + 1].id);
    }
    const dupBtn = document.getElementById('insDupNodeBtn');
    const delBtn = document.getElementById('insDelNodeBtn');
    if (dupBtn) {
      dupBtn.style.display = meta.canDelete ? 'inline-flex' : 'none';
      dupBtn.onclick = () => {
        pushHistory();
        const clone = JSON.parse(JSON.stringify(node));
        clone.id = `node_${node.type}_${Date.now().toString(36)}`;
        clone.x = node.x - 32;
        clone.y = node.y + 48;
        flow.nodes.push(clone);
        render();
        selectNode(clone.id);
      };
    }
    if (delBtn) {
      delBtn.style.display = meta.canDelete ? 'inline-flex' : 'none';
      delBtn.onclick = () => deleteNode(node.id);
    }

    const body = document.getElementById('inspectorBody');
    const d = node.data;

    if (node.type === 'trigger') {
      const channel = d.channel || 'comment';
      const isStory = channel === 'story_reply';
      const allAccs = getAccounts();
      const accs = isStory ? allAccs.filter(a => a.platform === 'instagram') : allAccs;
      const selectableAccs = accs.length ? accs : allAccs;
      let currentAccId = d.accountId || selectableAccs[0]?.id || 'acc_ig_demo';
      if (isStory && !selectableAccs.some(a => a.id === currentAccId) && selectableAccs[0]) {
        currentAccId = selectableAccs[0].id;
        d.accountId = currentAccId;
      }
      const accOpts = selectableAccs.map(a => {
        const ico = a.platform === 'facebook' ? 'فيسبوك' : 'إنستجرام';
        return `<option value="${a.id}" ${currentAccId === a.id ? 'selected' : ''}>${esc(a.handle)} (${ico})</option>`;
      }).join('');

      const fallbackPid = getLatestPostId(currentAccId);
      const rawSelIds = Array.isArray(d.postIds) && d.postIds.length ? d.postIds : [d.postId || fallbackPid];
      const selectedIds = rawSelIds.filter(id => id && id !== 'post_all');
      if (!selectedIds.length) selectedIds.push(fallbackPid);
      const selectedPosts = selectedIds.map(pid => getPosts().find(p => p.id === pid)).filter(Boolean);
      const post = selectedPosts[0] || getPosts()[0];
      const tLabel = selectedIds.length > 1
        ? `${selectedIds.length} ريلز / كاروسيل`
        : (post?.id === 'post_next' ? 'البوست القادم' : post?.type === 'trial_reel' ? 'ريل · تريل' : post?.type === 'reel' ? 'ريل' : post?.type === 'carousel' ? 'كاروسيل' : post?.type === 'video' ? 'فيسبوك' : 'ريل');
      const multiListHtml = selectedPosts.length > 1
        ? `<div class="ins-selected-media-list">${selectedPosts.map(sp => `
            <div class="ins-sel-media-row">
              ${(sp.coverUrl && window.safeHttpUrl?.(sp.coverUrl)) ? `<img src="${esc(window.safeHttpUrl(sp.coverUrl))}" alt="" />` : ''}
              <span>${esc(sp.title)}</span>
              <button type="button" class="ins-sel-media-del" data-rmpost="${sp.id}" title="إزالة">×</button>
            </div>
          `).join('')}</div>`
        : '';

      const storyScope = (d.storyId && d.storyId !== 'story_all') ? 'specific' : 'all';

      const targetSectionHtml = isStory ? `
        <div class="form-group">
          <label>أي ستوري يشتغل عليها؟</label>
          <div class="rf-seg-toggle" id="insStoryScopeSeg">
            <button type="button" class="rf-seg-btn ${storyScope === 'all' ? 'active' : ''}" data-sscope="all">كل الستوريز النشطة</button>
            <button type="button" class="rf-seg-btn ${storyScope === 'specific' ? 'active' : ''}" data-sscope="specific">ستوري محددة</button>
          </div>
          <div id="insStoryPickerWrap" style="display:${storyScope === 'specific' ? 'block' : 'none'}; margin-top:10px;">
            <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px;">
              <span class="hint" style="margin:0; font-size:11.5px;">الستوريز المنشورة حاليًا (آخر 24 ساعة)</span>
              <button type="button" class="btn btn-sm btn-ghost" id="insRefreshStoriesBtn" style="padding:3px 9px; font-size:11px;">تحديث</button>
            </div>
            <div id="insStoryPickerGrid" class="story-picker-grid">
              <div class="hint" style="font-size:12px;">جاري تحميل الستوريز النشطة...</div>
            </div>
          </div>
        </div>
      ` : `
        <div class="form-group">
          <label>الريلز أو الكاروسيل المستهدفة <span class="label-sub-hint">تقدر تختار أكتر من واحد</span></label>
          <button type="button" class="inspector-media-picker-btn" id="openTriggerGalleryBtn">
            ${(post?.coverUrl && window.safeHttpUrl?.(post.coverUrl)) ? `<img src="${esc(window.safeHttpUrl(post.coverUrl))}" alt="" />` : ''}
            <div style="min-width:0;">
              <span class="media-type-tag">${tLabel}</span>
              <strong style="display:block; font-size:12.5px; margin-top:3px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${esc(selectedPosts.length > 1 ? `${post?.title} (+${selectedPosts.length - 1} أخرى)` : (post ? post.title : 'اختر بوست أو ريل'))}</strong>
            </div>
            <span class="change-tag">+ اختيار</span>
          </button>
          ${multiListHtml}
        </div>
      `;

      body.innerHTML = `
        <div class="form-group">
          <label>مصدر التفاعل</label>
          <div class="rf-seg-toggle" id="insChannelSeg">
            <button type="button" class="rf-seg-btn ${!isStory ? 'active' : ''}" data-chval="comment">كومنت على ريل / بوست</button>
            <button type="button" class="rf-seg-btn ${isStory ? 'active' : ''}" data-chval="story_reply">رد على الستوري</button>
          </div>
        </div>
        <div class="trigger-scope-note ${isStory ? 'is-story' : ''}">
          ${isStory
            ? 'يشتغل تلقائيًا لما أي شخص يرد على الستوري بتاعتك (نص أو إيموجي) ويبعتله الرسالة واللينك في الخاص فورًا بدون الحاجة لرسالة البداية.'
            : 'يشتغل على <strong>الكومنتات فقط</strong> ثم يبعت رسالة للـ DM — لا يرد على أي شخص يبعتلك رسالة عادية في الخاص.'}
        </div>
        <div class="form-group">
          <label>${isStory ? 'حساب إنستجرام' : 'الحساب'}</label>
          <select class="input" id="insAccId">${accOpts}</select>
        </div>
        ${targetSectionHtml}
        <div class="form-group">
          <label>${isStory ? 'إمتى يرد على رد الستوري؟' : 'إمتى يشتغل على كومنتات البوست ده؟'}</label>
          <div class="rf-seg-toggle" id="insTrigSeg">
            <button type="button" class="rf-seg-btn ${d.triggerType === 'any' ? 'active' : ''}" data-trigval="any">${isStory ? 'أي رد على الستوري' : 'كل الكومنتات'}</button>
            <button type="button" class="rf-seg-btn ${d.triggerType !== 'any' ? 'active' : ''}" data-trigval="keywords">كلمات محددة</button>
          </div>
        </div>
        <div class="form-group" id="insKwWrap" style="display:${d.triggerType === 'any' ? 'none' : 'block'}">
          <label>الكلمات المفتاحية <span class="label-sub-hint">اكتب الكلمة واضغط Enter</span></label>
          <div id="insKeywordsChipMount"></div>
        </div>
        <div class="form-group">
          <label>كلمات مستثناة <span class="label-sub-hint">تجاهل لو فيها الكلمة دي</span></label>
          <div id="insExcludesChipMount"></div>
        </div>
        <div class="form-group">
          <label>تصنيف تلقائي للعميل <span class="label-sub-hint">اختياري — تقدر تسيبه فاضي</span></label>
          <p class="hint" style="margin:0 0 6px; font-size:11.5px;">لو اخترت تصنيف هنا، أي شخص يتفاعل هياخد الملصق ده تلقائيًا في قائمة العملاء عشان تفرزه بسرعة.</p>
          <div class="ins-tag-presets" id="insTagPresets">
            <button type="button" class="ce-preset-chip ${!d.tagToAdd ? 'is-used' : ''}" data-itag="">بدون تصنيف</button>
            <button type="button" class="ce-preset-chip ${d.tagToAdd === 'رد ستوري' ? 'is-used' : ''}" data-itag="رد ستوري">رد ستوري</button>
            <button type="button" class="ce-preset-chip ${d.tagToAdd === 'مهتم بالأفلام' ? 'is-used' : ''}" data-itag="مهتم بالأفلام">مهتم بالأفلام</button>
            <button type="button" class="ce-preset-chip ${d.tagToAdd === 'مهتم بالجيمنج' ? 'is-used' : ''}" data-itag="مهتم بالجيمنج">مهتم بالجيمنج</button>
            <button type="button" class="ce-preset-chip ${d.tagToAdd === 'طلب لينك' ? 'is-used' : ''}" data-itag="طلب لينك">طلب لينك</button>
          </div>
          <input type="text" class="input" id="insTag" value="${esc(d.tagToAdd || '')}" placeholder="أو اكتب تصنيف خاص بيك (اختياري)..." />
        </div>
        <div class="form-group">
          <label>إيقاف تلقائي بتاريخ (اختياري)</label>
          <input type="date" class="input" id="insExpires" value="${esc((d.expiresAt || '').slice(0, 10))}" />
        </div>
        <label class="checkbox-row">
          <input type="checkbox" id="insOnce" ${d.oncePerUser ? 'checked' : ''} />
          <span>الرد مرة واحدة فقط لكل مستخدم</span>
        </label>

        <div class="kw-tester-box">
          <label style="font-size:11.5px; color:var(--text-2); display:block; margin-bottom:5px;">${isStory ? 'اختبر رد على الستوري فورًا:' : 'اختبر جملة كومنت فورًا:'}</label>
          <input type="text" class="input input-sm" style="width:100%;" id="insKwTester" placeholder="${isStory ? 'اكتب أي رد على الستوري هنا وشوف هيطابق ولا لأ...' : 'اكتب أي كومنت هنا وشوف هيطابق ولا لأ...'}" />
          <div id="insKwTesterRes" class="kw-tester-res"></div>
        </div>
      `;

      // Channel Switcher (Comment vs Story Reply)
      body.querySelectorAll('#insChannelSeg .rf-seg-btn').forEach(btn => {
        btn.onclick = () => {
          const nextCh = btn.dataset.chval;
          if ((d.channel || 'comment') === nextCh) return;
          pushHistory();
          d.channel = nextCh;
          if (nextCh === 'story_reply') {
            node.title = 'رد على الستوري';
            d.storyId = d.storyId || 'story_all';
            const igAcc = getAccounts().find(a => a.id === d.accountId && a.platform === 'instagram') || getAccounts().find(a => a.platform === 'instagram');
            if (igAcc) d.accountId = igAcc.id;
          } else {
            node.title = 'كومنت جديد';
            const newestId = getLatestPostId(d.accountId || currentAccId);
            if (!d.postIds?.length || d.postIds[0] === 'post_all') {
              d.postId = newestId;
              d.postIds = [newestId];
            }
          }
          markDirty();
          render();
          renderInspector(node);
        };
      });

      document.getElementById('insAccId').onchange = (e) => {
        d.accountId = e.target.value;
        if (d.channel === 'story_reply') {
          d.storyId = 'story_all';
          d.storyThumb = '';
          d.storyLabel = '';
        } else {
          const newestId = getLatestPostId(d.accountId);
          d.postId = newestId;
          d.postIds = [newestId];
        }
        render();
        renderInspector(node);
      };

      if (isStory) {
        const renderLiveStoriesGrid = async (forceRefresh = false) => {
          const gridEl = document.getElementById('insStoryPickerGrid');
          if (!gridEl) return;
          gridEl.innerHTML = '<div class="hint" style="font-size:12px;">جاري تحميل الستوريز النشطة...</div>';
          const res = await fetchAccountStories(d.accountId || currentAccId, forceRefresh);
          const list = Array.isArray(res?.stories) ? res.stories : [];
          if (!list.length) {
            gridEl.innerHTML = `<div class="story-empty-note">${esc(res?.error || 'مفيش ستوري منشورة على الحساب حاليًا — اختار "كل الستوريز النشطة" عشان يرد تلقائيًا على أي ستوري تنزلها!')}</div>`;
            return;
          }
          gridEl.innerHTML = list.map((st, idx) => {
            const active = String(d.storyId) === String(st.id);
            const rel = st.timestamp ? new Date(st.timestamp).toLocaleTimeString('ar-EG-u-nu-latn', { hour: '2-digit', minute: '2-digit' }) : '';
            return `
              <button type="button" class="story-pick-card ${active ? 'selected' : ''}" data-storypick="${esc(st.id)}" data-sthumb="${esc(st.coverUrl || '')}" data-slabel="${esc(st.label || `ستوري #${idx + 1}`)}">
                ${st.coverUrl ? `<img src="${esc(st.coverUrl)}" alt="" />` : '<div class="story-pick-fallback">ستوري</div>'}
                <div class="story-pick-ov">
                  <span>${esc(st.label || `ستوري #${idx + 1}`)}</span>
                  ${rel ? `<small>${esc(rel)}</small>` : ''}
                </div>
                ${active ? '<span class="story-pick-check">✓</span>' : ''}
              </button>
            `;
          }).join('');
          gridEl.querySelectorAll('[data-storypick]').forEach(sbtn => {
            sbtn.onclick = () => {
              pushHistory();
              d.storyId = sbtn.dataset.storypick;
              d.storyThumb = sbtn.dataset.sthumb || '';
              d.storyLabel = sbtn.dataset.slabel || 'ستوري محددة';
              markDirty();
              render();
              renderLiveStoriesGrid(false);
            };
          });
        };

        body.querySelectorAll('#insStoryScopeSeg .rf-seg-btn').forEach(btn => {
          btn.onclick = () => {
            const sc = btn.dataset.sscope;
            body.querySelectorAll('#insStoryScopeSeg .rf-seg-btn').forEach(b => b.classList.toggle('active', b === btn));
            const wrap = document.getElementById('insStoryPickerWrap');
            if (sc === 'all') {
              d.storyId = 'story_all';
              d.storyThumb = '';
              d.storyLabel = '';
              if (wrap) wrap.style.display = 'none';
              markDirty();
              render();
            } else {
              if (wrap) wrap.style.display = 'block';
              renderLiveStoriesGrid(false);
            }
          };
        });
        document.getElementById('insRefreshStoriesBtn')?.addEventListener('click', () => renderLiveStoriesGrid(true));
        if (storyScope === 'specific') renderLiveStoriesGrid(false);
      } else {
        document.getElementById('openTriggerGalleryBtn')?.addEventListener('click', () => {
          if (window.openMediaGallery) {
            const accId = d.accountId || currentAccId;
            const rawIds = Array.isArray(d.postIds) && d.postIds.length ? d.postIds : [d.postId || getLatestPostId(accId)];
            const curIds = rawIds.filter(id => id && id !== 'post_all');
            window.openMediaGallery({
              accountId: accId,
              selectedPostIds: curIds.length ? curIds : [getLatestPostId(accId)],
              multi: true,
              onSelectMulti: (chosenIds) => {
                pushHistory();
                const clean = (chosenIds || []).filter(id => id && id !== 'post_all');
                d.postIds = clean.length ? clean : [getLatestPostId(accId)];
                d.postId = d.postIds[0];
                d.channel = 'comment';
                render();
                renderInspector(node);
              }
            });
          }
        });
        body.querySelectorAll('[data-rmpost]').forEach(rmBtn => {
          rmBtn.onclick = () => {
            const rmId = rmBtn.dataset.rmpost;
            const next = (d.postIds || [d.postId]).filter(id => id !== rmId && id !== 'post_all');
            pushHistory();
            const fallback = getLatestPostId(d.accountId || currentAccId);
            d.postIds = next.length ? next : [fallback];
            d.postId = d.postIds[0];
            render();
            renderInspector(node);
          };
        });
      }
      document.querySelectorAll('#insTrigSeg .rf-seg-btn').forEach(btn => {
        btn.onclick = () => {
          d.triggerType = btn.dataset.trigval;
          document.querySelectorAll('#insTrigSeg .rf-seg-btn').forEach(b => b.classList.toggle('active', b === btn));
          document.getElementById('insKwWrap').style.display = d.triggerType === 'any' ? 'none' : 'block';
          render();
        };
      });
      mountTagChipInput(document.getElementById('insKeywordsChipMount'), {
        values: d.keywords || [],
        placeholder: 'اكتب كلمة واضغط Enter (مثل: لينك)...',
        suggestions: ['لينك', 'رابط', 'السعر', 'تفاصيل', 'فيلم'],
        onChange: (next) => {
          d.keywords = next;
          render();
        }
      });
      mountTagChipInput(document.getElementById('insExcludesChipMount'), {
        values: d.excludeKeywords || [],
        variant: 'danger',
        placeholder: 'أضف كلمة مستثناة + Enter...',
        suggestions: window.RF_I18N?.isEn() ? ['stop', 'cancel'] : ['بلاش', 'إلغاء'],
        onChange: (next) => {
          d.excludeKeywords = next;
        }
      });
      document.getElementById('insTag').oninput = (e) => {
        d.tagToAdd = e.target.value.trim();
        body.querySelectorAll('#insTagPresets .ce-preset-chip').forEach(b => b.classList.toggle('is-used', b.dataset.itag === d.tagToAdd));
        render();
      };
      body.querySelectorAll('#insTagPresets .ce-preset-chip').forEach(btn => {
        btn.onclick = () => {
          d.tagToAdd = btn.dataset.itag || '';
          const inp = document.getElementById('insTag');
          if (inp) inp.value = d.tagToAdd;
          body.querySelectorAll('#insTagPresets .ce-preset-chip').forEach(b => b.classList.toggle('is-used', b === btn));
          render();
        };
      });
      document.getElementById('insExpires').onchange = (e) => { d.expiresAt = e.target.value ? `${e.target.value}T23:59:59Z` : ''; };
      document.getElementById('insOnce').onchange = (e) => { d.oncePerUser = e.target.checked; render(); };

      // Live Keyword Tester
      const normAr = (t) => String(t || '').trim().toLowerCase().replace(/[أإآ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي');
      document.getElementById('insKwTester').oninput = (e) => {
        const resEl = document.getElementById('insKwTesterRes');
        const txt = normAr(e.target.value);
        if (!txt) { resEl.textContent = ''; return; }
        const ex = (d.excludeKeywords || []).map(normAr).filter(Boolean);
        if (ex.some(w => txt.includes(w))) {
          resEl.className = 'kw-tester-res no';
          resEl.textContent = '✕ تم الاستثناء (يحتوي على كلمة مستثناة)';
          return;
        }
        if (d.triggerType === 'any') {
          resEl.className = 'kw-tester-res ok';
          resEl.textContent = '✓ هيطابق الأوتوميشن فورًا';
          return;
        }
        const kws = (d.keywords || []).map(normAr).filter(Boolean);
        const hit = kws.find(k => txt.includes(k));
        if (hit) {
          resEl.className = 'kw-tester-res ok';
          resEl.textContent = `✓ هيطابق الأوتوميشن (الكلمة: "${hit}")`;
        } else {
          resEl.className = 'kw-tester-res no';
          resEl.textContent = '✕ مش هيطابق — مفيش كلمة مفتاحية في الجملة';
        }
      };
    }

    else if (node.type === 'public_reply') {
      const quickVars = (window.RF_I18N?.defaults?.().quickVars) || ['بعتلك على الخاص', 'بص في الخاص', 'بعتلك في الـ DM', 'وصلتلك في الخاص', 'شوف الرسايل'];
      body.innerHTML = `
        <p class="hint">اكتب أكتر من رد (كل رد في سطر) عشان البرنامج ينوّع بينهم ضد السبام.</p>
        <div class="ins-tag-presets" style="margin-bottom:8px;">
          ${quickVars.map(v => `<button type="button" class="ce-preset-chip" data-addpub="${esc(v)}">+ ${esc(v)}</button>`).join('')}
        </div>
        <div style="margin-bottom:10px;">
          <button type="button" class="btn btn-sm btn-ghost" id="aiGenRepliesBtn">توليد 6 ردود مصرية ذكية</button>
        </div>
        <div class="form-group">
          <label>صيغ الرد على الكومنت <span class="label-sub-hint" id="insPubCount">${(d.variations || []).length} صيغ</span></label>
          <textarea class="input textarea" rows="6" id="insPubVars">${esc((d.variations || []).join('\n'))}</textarea>
        </div>
        <div class="form-group">
          <label>التأخير قبل الرد (بالثواني)</label>
          <input type="number" class="input" min="0" max="60" id="insDelay" value="${d.delaySec ?? 1}" />
        </div>
      `;
      body.querySelectorAll('[data-addpub]').forEach(btn => {
        btn.onclick = () => {
          const val = btn.dataset.addpub;
          d.variations = Array.isArray(d.variations) ? [...d.variations] : [];
          if (!d.variations.includes(val)) d.variations.push(val);
          document.getElementById('insPubVars').value = d.variations.join('\n');
          const cEl = document.getElementById('insPubCount');
          if (cEl) cEl.textContent = `${d.variations.length} صيغ`;
          render();
        };
      });
      document.getElementById('aiGenRepliesBtn').onclick = () => {
        d.variations = [...EGYPTIAN_REPLIES_POOL];
        document.getElementById('insPubVars').value = d.variations.join('\n');
        const cEl = document.getElementById('insPubCount');
        if (cEl) cEl.textContent = `${d.variations.length} صيغ`;
        render();
      };
      document.getElementById('insPubVars').oninput = (e) => {
        d.variations = e.target.value.split('\n').map(s => s.trim()).filter(Boolean);
        const cEl = document.getElementById('insPubCount');
        if (cEl) cEl.textContent = `${d.variations.length} صيغ`;
        render();
      };
      document.getElementById('insDelay').oninput = (e) => {
        d.delaySec = Number(e.target.value || 1);
        render();
      };
    }

    else if (node.type === 'opening_dm') {
      const renderOpenPreview = () => {
        const title = String(d.message || '').trim() || 'أهلاً دوس START 👇';
        const sub = String(d.subtitle || '').trim();
        const btn = String(d.buttonText || 'START').trim() || 'START';
        const titleLen = Array.from(String(d.message || '')).length;
        const subLen = Array.from(sub).length;
        const modeLabel = sub
          ? 'بطاقة بعنوان + سطر أصغر (حد 80 + 80 حرف)'
          : (titleLen > 80 ? 'رسالة طويلة كاملة (لحد 640 حرف)' : 'كارت رسالة + زر');
        return `
          <div class="ig-card-preview-head">
            <span>معاينة شكل الكارت في شات إنستجرام</span>
            <span class="ig-card-mode-pill ${sub ? 'is-sub' : (titleLen > 80 ? 'is-long' : '')}">${modeLabel}</span>
          </div>
          <div class="ig-card-preview-bubble">
            <div class="ig-card-preview-title">${esc(title)}</div>
            ${sub ? `<div class="ig-card-preview-sub">${esc(sub)}</div>` : ''}
            <div class="ig-card-preview-btns"><span class="ig-card-preview-btn">${esc(btn)}</span></div>
          </div>
          ${sub && titleLen > 80 ? '<div class="ins-url-warn" style="margin-top:6px;">تنبيه: مع وجود سطر تاني، العنوان فوق حدّه الأقصى 80 حرف في بطاقة إنستجرام</div>' : ''}
          ${subLen > 80 ? '<div class="ins-url-warn" style="margin-top:6px;">تنبيه: السطر التاني حدّه الأقصى 80 حرف</div>' : ''}
        `;
      };
      const hasSub = !!String(d.subtitle || '').trim();
      const titleLimit = hasSub ? 80 : 640;
      const msgLen = Array.from(String(d.message || '')).length;
      const subLen = Array.from(String(d.subtitle || '')).length;
      const btnLen = Array.from(String(d.buttonText || 'START')).length;
      body.innerHTML = `
        <p class="hint">دي أول رسالة بتوصل في الخاص مع زر البداية. تقدر تكتب <strong>رسالة طويلة كاملة (لحد 640 حرف)</strong> لو سيبت السطر التاني فاضي، أو تقسّمها <strong>عنوان أبيض + سطر تاني أصغر رمادي</strong> تحت العنوان!</p>
        <div class="ig-card-preview-box" id="insOpenPreview">${renderOpenPreview()}</div>
        <div class="form-group">
          <label>العنوان / الرسالة الرئيسية (أبيض عريض) <span class="label-sub-hint ${msgLen > titleLimit ? 'is-warn' : ''}" id="insOpenMsgLen">${msgLen} / ${titleLimit} حرف</span></label>
          <textarea class="input textarea" rows="3" id="insOpenMsg" placeholder="أهلاً دوس START 👇">${esc(d.message || '')}</textarea>
        </div>
        <div class="form-group">
          <label>السطر التاني الأصغر (اختياري — رمادي تحت العنوان) <span class="label-sub-hint ${subLen >= 75 ? 'is-warn' : ''}" id="insOpenSubLen">${subLen} / 80 حرف</span></label>
          <textarea class="input textarea" rows="2" maxlength="80" id="insOpenSub" placeholder="اتركه فاضي لو عايز تكتب رسالة طويلة كاملة فوق (لحد 640 حرف)">${esc(d.subtitle || '')}</textarea>
        </div>
        <div class="form-group">
          <label>نص زر البداية <span class="label-sub-hint ${btnLen >= 18 ? 'is-warn' : ''}" id="insOpenBtnLen">${btnLen} / 20 حرف</span></label>
          <input type="text" class="input" maxlength="20" id="insOpenBtn" value="${esc(d.buttonText || 'START')}" />
        </div>
      `;
      const syncOpen = () => {
        const subNow = String(d.subtitle || '').trim();
        const lim = subNow ? 80 : 640;
        const mLen = Array.from(String(d.message || '')).length;
        const sLen = Array.from(String(d.subtitle || '')).length;
        const mc = document.getElementById('insOpenMsgLen');
        if (mc) { mc.textContent = `${mLen} / ${lim} حرف`; mc.classList.toggle('is-warn', mLen > lim); }
        const sc = document.getElementById('insOpenSubLen');
        if (sc) { sc.textContent = `${sLen} / 80 حرف`; sc.classList.toggle('is-warn', sLen >= 75); }
        const pv = document.getElementById('insOpenPreview');
        if (pv) pv.innerHTML = renderOpenPreview();
        render();
      };
      document.getElementById('insOpenMsg').oninput = (e) => { d.message = e.target.value; syncOpen(); };
      document.getElementById('insOpenSub').oninput = (e) => { d.subtitle = e.target.value; syncOpen(); };
      document.getElementById('insOpenBtn').oninput = (e) => {
        d.buttonText = e.target.value;
        const len = Array.from(d.buttonText).length;
        const c = document.getElementById('insOpenBtnLen');
        if (c) { c.textContent = `${len} / 20 حرف`; c.classList.toggle('is-warn', len >= 18); }
        syncOpen();
      };
    }

    else if (node.type === 'follow_gate') {
      const showProf = d.showProfileButton !== false;
      const renderFgPreview = () => {
        const title = String(d.requestMessage || '').trim() || 'ممكن تعمل فولو وترجع تاني؟ 🫡';
        const sub = String(d.requestSubtitle || '').trim();
        const tLen = Array.from(String(d.requestMessage || '')).length;
        const modeLabel = sub ? 'بطاقة بعنوان + سطر أصغر' : (tLen > 80 ? 'رسالة طويلة (لحد 640 حرف)' : 'كارت رسالة + أزرار');
        const pBtn = d.showProfileButton !== false ? `<span class="ig-card-preview-btn">${esc(d.profileButtonText || 'البروفايل')}</span>` : '';
        const cBtn = `<span class="ig-card-preview-btn">${esc(d.confirmButtonText || 'عملت فولو')}</span>`;
        return `
          <div class="ig-card-preview-head">
            <span>معاينة كارت طلب الفولو</span>
            <span class="ig-card-mode-pill ${sub ? 'is-sub' : (tLen > 80 ? 'is-long' : '')}">${modeLabel}</span>
          </div>
          <div class="ig-card-preview-bubble">
            <div class="ig-card-preview-title">${esc(title)}</div>
            ${sub ? `<div class="ig-card-preview-sub">${esc(sub)}</div>` : ''}
            <div class="ig-card-preview-btns">${pBtn}${cBtn}</div>
          </div>
        `;
      };
      const reqSubLen = Array.from(String(d.requestSubtitle || '')).length;
      const retSubLen = Array.from(String(d.notFollowingSubtitle || '')).length;
      body.innerHTML = `
        <p class="hint">النود ده بيتأكد الأول إن الشخص عامل فولو. لو مش عامل، بيبعتله زر البروفايل + زر تأكيد الفولو، وأول ما يعمل فولو بيبعتله اللينك فورًا!</p>
        <div class="ig-card-preview-box" id="insFgPreview">${renderFgPreview()}</div>
        <div class="form-group">
          <label>العنوان / رسالة طلب الفولو <span class="label-sub-hint" id="insFgReqLen">${Array.from(String(d.requestMessage || '')).length} / ${reqSubLen ? 80 : 640}</span></label>
          <textarea class="input textarea" rows="2" id="insFgReq">${esc(d.requestMessage || '')}</textarea>
        </div>
        <div class="form-group">
          <label>السطر التاني الأصغر لطلب الفولو (اختياري) <span class="label-sub-hint" id="insFgReqSubLen">${reqSubLen} / 80 حرف</span></label>
          <input type="text" class="input" maxlength="80" id="insFgReqSub" value="${esc(d.requestSubtitle || '')}" placeholder="سطر فرعي أصغر تحت العنوان (اختياري)" />
        </div>
        <div class="form-group">
          <label>رسالة لو ضغط الزر وهو لسه ما عملش فولو <span class="label-sub-hint" id="insFgRetLen">${Array.from(String(d.notFollowingMessage || '')).length} / ${retSubLen ? 80 : 640}</span></label>
          <textarea class="input textarea" rows="2" id="insFgRetry">${esc(d.notFollowingMessage || '')}</textarea>
        </div>
        <div class="form-group">
          <label>السطر التاني الأصغر للتنبيه (اختياري) <span class="label-sub-hint" id="insFgRetSubLen">${retSubLen} / 80 حرف</span></label>
          <input type="text" class="input" maxlength="80" id="insFgRetSub" value="${esc(d.notFollowingSubtitle || '')}" placeholder="سطر فرعي أصغر (اختياري)" />
        </div>
        <div class="form-group">
          <label class="checkbox-row">
            <input type="checkbox" id="insFgShowProf" ${showProf ? 'checked' : ''} />
            <span>إظهار زر البروفايل تلقائيًا (بيفتح حسابك على طول)</span>
          </label>
        </div>
        <div class="form-group" id="insFgProfWrap" style="${showProf ? '' : 'display:none;'}">
          <label>نص زر البروفايل <span class="label-sub-hint">حد إنستجرام: 20 حرف</span></label>
          <input type="text" class="input" maxlength="20" id="insFgProfBtn" value="${esc(d.profileButtonText || 'البروفايل')}" />
        </div>
        <div class="form-group">
          <label>نص زر التأكيد <span class="label-sub-hint">حد إنستجرام: 20 حرف</span></label>
          <input type="text" class="input" maxlength="20" id="insFgBtn" value="${esc(d.confirmButtonText || 'عملت فولو')}" />
        </div>
      `;
      const syncFg = () => {
        const rs = Array.from(String(d.requestSubtitle || '')).length;
        const ts = Array.from(String(d.notFollowingSubtitle || '')).length;
        const rEl = document.getElementById('insFgReqLen');
        if (rEl) rEl.textContent = `${Array.from(String(d.requestMessage || '')).length} / ${rs ? 80 : 640}`;
        const rsEl = document.getElementById('insFgReqSubLen');
        if (rsEl) rsEl.textContent = `${rs} / 80 حرف`;
        const rtEl = document.getElementById('insFgRetLen');
        if (rtEl) rtEl.textContent = `${Array.from(String(d.notFollowingMessage || '')).length} / ${ts ? 80 : 640}`;
        const tsEl = document.getElementById('insFgRetSubLen');
        if (tsEl) tsEl.textContent = `${ts} / 80 حرف`;
        const pv = document.getElementById('insFgPreview');
        if (pv) pv.innerHTML = renderFgPreview();
        render();
      };
      document.getElementById('insFgReq').oninput = (e) => { d.requestMessage = e.target.value; syncFg(); };
      document.getElementById('insFgReqSub').oninput = (e) => { d.requestSubtitle = e.target.value; syncFg(); };
      document.getElementById('insFgRetry').oninput = (e) => { d.notFollowingMessage = e.target.value; syncFg(); };
      document.getElementById('insFgRetSub').oninput = (e) => { d.notFollowingSubtitle = e.target.value; syncFg(); };
      document.getElementById('insFgShowProf').onchange = (e) => {
        d.showProfileButton = e.target.checked;
        document.getElementById('insFgProfWrap').style.display = d.showProfileButton ? '' : 'none';
        syncFg();
      };
      document.getElementById('insFgProfBtn').oninput = (e) => { d.profileButtonText = e.target.value; syncFg(); };
      document.getElementById('insFgBtn').oninput = (e) => { d.confirmButtonText = e.target.value; syncFg(); };
    }

    else if (node.type === 'dm_message') {
      d.buttons = d.buttons || [];
      const btnsHtml = d.buttons.map((b, i) => {
        const isPlaceholderUrl = b.type === 'url' && (!String(b.value || '').trim() || /example\.com/i.test(String(b.value || '')));
        const lblLen = Array.from(String(b.label || '')).length;
        return `
        <div class="dm-btn-editor">
          <div class="dm-btn-editor-top">
            <select class="input input-sm" data-bf="type" data-bi="${i}">
              <option value="url" ${b.type === 'url' ? 'selected' : ''}>رابط URL</option>
              <option value="quick_reply" ${b.type === 'quick_reply' ? 'selected' : ''}>رد سريع</option>
            </select>
            <input type="text" class="input input-sm" maxlength="20" data-bf="label" data-bi="${i}" value="${esc(b.label)}" placeholder="نص الزر (حد أقصى 20 حرف)" />
            <button type="button" class="btn btn-sm btn-danger-ghost" data-bdel="${i}">✕</button>
          </div>
          <div class="ins-mini-counter">${lblLen} / 20 حرف للزر</div>
          ${b.type === 'url'
            ? `<div class="ins-url-row">
                 <input type="url" class="input input-sm" dir="ltr" data-bf="value" data-bi="${i}" value="${esc(b.value || '')}" placeholder="https://..." />
                 ${b.value && /^https?:\/\//i.test(b.value) ? `<a href="${esc(b.value)}" target="_blank" rel="noopener noreferrer" class="btn btn-sm btn-ghost" title="تجربة فتح الرابط">↗</a>` : ''}
               </div>
               ${isPlaceholderUrl ? '<div class="ins-url-warn">تنبيه: غيّر الرابط التجريبي ده للينك الحقيقي قبل الحفظ</div>' : ''}
               <label class="checkbox-row" style="font-size:11.5px; color:var(--text-2);">
                 <input type="checkbox" data-btrack="${i}" ${b.trackClicks === true ? 'checked' : ''} />
                 <span>تتبع الضغطات تلقائيًا</span>
               </label>`
            : `<textarea class="input textarea" rows="2" data-bf="followUpMessage" data-bi="${i}" placeholder="رسالة المتابعة...">${esc(b.followUpMessage || '')}</textarea>`
          }
        </div>
      `;
      }).join('');

      const showFollowVariants = hasFollowGate();
      const singleVal = d.message || d.existingFollowerMessage || '';
      const renderDmPreview = () => {
        const t = String(d.message || d.existingFollowerMessage || '').trim() || 'اتفضل اللينك 👇';
        const s = String(d.subtitle || '').trim();
        const tLen = Array.from(t).length;
        const modeLabel = s
          ? 'بطاقة بعنوان + سطر أصغر (80 + 80 حرف)'
          : (tLen > 80 ? 'رسالة طويلة كاملة (زي أوتوبوبليكس · لحد 640 حرف)' : 'كارت رسالة + أزرار');
        const pBtns = (d.buttons || []).slice(0, 3).map(b => `<span class="ig-card-preview-btn">${esc(b.label || 'زر')}</span>`).join('');
        return `
          <div class="ig-card-preview-head">
            <span>معاينة الكارت في شات إنستجرام</span>
            <span class="ig-card-mode-pill ${s ? 'is-sub' : (tLen > 80 ? 'is-long' : '')}">${modeLabel}</span>
          </div>
          <div class="ig-card-preview-bubble">
            <div class="ig-card-preview-title">${esc(t)}</div>
            ${s ? `<div class="ig-card-preview-sub">${esc(s)}</div>` : ''}
            ${pBtns ? `<div class="ig-card-preview-btns">${pBtns}</div>` : ''}
          </div>
        `;
      };
      const exSubLen = Array.from(String(d.existingFollowerSubtitle || '')).length;
      const mainSubLen = Array.from(String(d.subtitle || '')).length;
      body.innerHTML = `
        <div class="ig-card-preview-box" id="insDmPreview">${renderDmPreview()}</div>
        ${showFollowVariants ? `
          <div class="form-group">
            <label>العنوان / الرسالة (لو متابع من الأول) <span class="label-sub-hint" id="insDmExLen">${Array.from(String(d.existingFollowerMessage ?? '')).length} / ${exSubLen ? 80 : 640}</span></label>
            <textarea class="input textarea" rows="2" id="insDmExistingMsg" placeholder="اتفضل">${esc(d.existingFollowerMessage ?? '')}</textarea>
          </div>
          <div class="form-group">
            <label>السطر التاني الأصغر (متابع من الأول · اختياري) <span class="label-sub-hint" id="insDmExSubLen">${exSubLen} / 80 حرف</span></label>
            <input type="text" class="input" maxlength="80" id="insDmExistingSub" value="${esc(d.existingFollowerSubtitle || '')}" placeholder="اتركه فاضي لو الرسالة فوق طويلة (لحد 640 حرف)" />
          </div>
          <div class="form-group">
            <label>العنوان / الرسالة (لو عمل فولو جديد) <span class="label-sub-hint" id="insDmMainLen">${Array.from(String(d.message || '')).length} / ${mainSubLen ? 80 : 640}</span></label>
            <textarea class="input textarea" rows="3" id="insDmMsg" placeholder="اتفضل، وما تلغيش الفولو بقى 😐">${esc(d.message || '')}</textarea>
          </div>
          <div class="form-group">
            <label>السطر التاني الأصغر (فولو جديد · اختياري) <span class="label-sub-hint" id="insDmSubLen">${mainSubLen} / 80 حرف</span></label>
            <input type="text" class="input" maxlength="80" id="insDmSub" value="${esc(d.subtitle || '')}" placeholder="اتركه فاضي لو الرسالة فوق طويلة (لحد 640 حرف)" />
          </div>
        ` : `
          <div class="form-group">
            <label>العنوان / نص الرسالة <span class="label-sub-hint" id="insDmMainLen">${Array.from(String(singleVal)).length} / ${mainSubLen ? 80 : 640}</span></label>
            <textarea class="input textarea" rows="4" id="insDmMsg" placeholder="اكتب رسالة قصيرة أو طويلة كاملة لحد 640 حرف...">${esc(singleVal)}</textarea>
          </div>
          <div class="form-group">
            <label>السطر التاني الأصغر (اختياري — رمادي تحت العنوان) <span class="label-sub-hint" id="insDmSubLen">${mainSubLen} / 80 حرف</span></label>
            <input type="text" class="input" maxlength="80" id="insDmSub" value="${esc(d.subtitle || '')}" placeholder="اتركه فاضي للرسائل الطويلة الكاملة (لحد 640 حرف)" />
          </div>
        `}
        <div class="step-head-row" style="padding-left:0;">
          <label style="margin:0; font-size:13px; color:var(--text-muted);">${showFollowVariants ? 'الأزرار تحت الرسالة (نفس الرابط للاتنين)' : 'الأزرار تحت الرسالة'}</label>
          <button type="button" class="btn btn-sm btn-ghost" id="insAddBtn">+ زر</button>
        </div>
        <div class="dm-buttons-list">${btnsHtml}</div>
      `;

      const syncDm = () => {
        const es = Array.from(String(d.existingFollowerSubtitle || '')).length;
        const ms = Array.from(String(d.subtitle || '')).length;
        const el1 = document.getElementById('insDmExLen');
        if (el1) el1.textContent = `${Array.from(String(d.existingFollowerMessage ?? '')).length} / ${es ? 80 : 640}`;
        const el2 = document.getElementById('insDmExSubLen');
        if (el2) el2.textContent = `${es} / 80 حرف`;
        const el3 = document.getElementById('insDmMainLen');
        if (el3) el3.textContent = `${Array.from(String(d.message || '')).length} / ${ms ? 80 : 640}`;
        const el4 = document.getElementById('insDmSubLen');
        if (el4) el4.textContent = `${ms} / 80 حرف`;
        const pv = document.getElementById('insDmPreview');
        if (pv) pv.innerHTML = renderDmPreview();
        render();
      };

      const exEl = document.getElementById('insDmExistingMsg');
      if (exEl) exEl.oninput = (e) => { d.existingFollowerMessage = e.target.value; syncDm(); };
      const exSubEl = document.getElementById('insDmExistingSub');
      if (exSubEl) exSubEl.oninput = (e) => { d.existingFollowerSubtitle = e.target.value; syncDm(); };
      document.getElementById('insDmMsg').oninput = (e) => {
        d.message = e.target.value;
        if (!showFollowVariants) d.existingFollowerMessage = e.target.value;
        syncDm();
      };
      const dmSubEl = document.getElementById('insDmSub');
      if (dmSubEl) dmSubEl.oninput = (e) => {
        d.subtitle = e.target.value;
        if (!showFollowVariants) d.existingFollowerSubtitle = e.target.value;
        syncDm();
      };
      document.getElementById('insAddBtn').onclick = () => {
        d.buttons.push({ id: 'btn_' + Date.now(), type: 'url', label: (window.RF_I18N?.defaults?.().dmLinkBtn) || 'اللينك', value: 'https://example.com', trackClicks: false });
        markDirty();
        render();
        renderInspector(node);
      };
      body.querySelectorAll('[data-bf]').forEach(inp => {
        const handler = (e) => {
          const i = Number(e.target.dataset.bi);
          const f = e.target.dataset.bf;
          d.buttons[i][f] = e.target.value;
          syncDm();
          if (f === 'type') renderInspector(node);
        };
        inp.oninput = handler;
        inp.onchange = handler;
      });
      body.querySelectorAll('[data-btrack]').forEach(cb => {
        cb.onchange = (e) => {
          d.buttons[Number(cb.dataset.btrack)].trackClicks = e.target.checked;
        };
      });
      body.querySelectorAll('[data-bdel]').forEach(btn => {
        btn.onclick = () => {
          d.buttons.splice(Number(btn.dataset.bdel), 1);
          render();
          renderInspector(node);
        };
      });
    }

    else if (node.type === 'lead_capture') {
      body.innerHTML = `
        <p class="hint">النود ده بيطلب من العميل رقم الواتساب أو الإيميل، ويحفظه تلقائي في جدول المتابعين (CRM)، وبعدها يبعتله اللينك فورًا!</p>
        <div class="form-group">
          <label>البيانات المطلوب جمعها</label>
          <div class="rf-seg-toggle" id="insLeadFieldSeg">
            <button type="button" class="rf-seg-btn ${d.field !== 'email' ? 'active' : ''}" data-leadf="whatsapp">رقم الواتساب</button>
            <button type="button" class="rf-seg-btn ${d.field === 'email' ? 'active' : ''}" data-leadf="email">البريد الإلكتروني</button>
          </div>
        </div>
        <div class="form-group">
          <label>رسالة طلب البيانات</label>
          <textarea class="input textarea" rows="3" id="insLeadPrompt">${esc(d.promptMessage || '')}</textarea>
        </div>
        <div class="form-group">
          <label>رسالة الشكر قبل إرسال اللينك</label>
          <input type="text" class="input" id="insLeadThanks" value="${esc(d.thankYouPrefix || 'تم تسجيل بياناتك ✅')}" />
        </div>
      `;
      document.querySelectorAll('#insLeadFieldSeg .rf-seg-btn').forEach(btn => {
        btn.onclick = () => {
          d.field = btn.dataset.leadf;
          document.querySelectorAll('#insLeadFieldSeg .rf-seg-btn').forEach(b => b.classList.toggle('active', b === btn));
          render();
        };
      });
      document.getElementById('insLeadPrompt').oninput = (e) => { d.promptMessage = e.target.value; render(); };
      document.getElementById('insLeadThanks').oninput = (e) => { d.thankYouPrefix = e.target.value; render(); };
    }

    else if (node.type === 'delay') {
      body.innerHTML = `
        <div class="form-group">
          <label>مدة الانتظار الذكي (بالثواني)</label>
          <input type="number" class="input" min="1" max="300" id="insDelaySec" value="${d.seconds ?? 3}" />
        </div>
      `;
      document.getElementById('insDelaySec').oninput = (e) => { d.seconds = Number(e.target.value || 1); render(); };
    }

    else if (node.type === 'add_tag') {
      const presets = ['عميل مهم', 'مهتم بالأفلام', 'مهتم بالجيمنج', 'طلب إعلان', 'طلب لينك'];
      body.innerHTML = `
        <p class="hint">النود ده بيحط ملصق تصنيف تلقائي على المتابع في صفحة «العملاء» عشان تقدر تفرز الناس بضغطة واحدة بعدين.</p>
        <div class="ins-tag-presets" style="margin-bottom:8px;">
          ${presets.map(p => `<button type="button" class="ce-preset-chip ${d.tag === p ? 'is-used' : ''}" data-atag="${esc(p)}">${esc(p)}</button>`).join('')}
        </div>
        <div class="form-group">
          <label>اسم التصنيف اللي يتضاف للعميل</label>
          <input type="text" class="input" id="insTagName" value="${esc(d.tag || '')}" placeholder="مثال: مهتم بالأفلام" />
        </div>
      `;
      body.querySelectorAll('[data-atag]').forEach(btn => {
        btn.onclick = () => {
          d.tag = btn.dataset.atag;
          document.getElementById('insTagName').value = d.tag;
          body.querySelectorAll('[data-atag]').forEach(b => b.classList.toggle('is-used', b === btn));
          render();
        };
      });
      document.getElementById('insTagName').oninput = (e) => { d.tag = e.target.value.trim(); render(); };
    }

    else if (node.type === 'ab_split') {
      body.innerHTML = `
        <p class="hint">بيقسم المتابعين 50% على رسالة الـ DM الأساسية (A) و 50% على الرسالة البديلة تحت (B) عشان تعرف أنهي رسالة بتجيب ضغطات أكتر!</p>
        <div class="form-group">
          <label>رسالة النسخة البديلة (Variant B)</label>
          <textarea class="input textarea" rows="4" id="insAbMsg">${esc(d.variantBMessage || '')}</textarea>
        </div>
      `;
      document.getElementById('insAbMsg').oninput = (e) => { d.variantBMessage = e.target.value; render(); };
    }

    else if (node.type === 'coupon') {
      const codesTxt = Array.isArray(d.codes) ? d.codes.join('\n') : (d.codes || '');
      body.innerHTML = `
        <p class="hint">كل شخص يوصله كود خصم فريد واحد من القائمة تحت ويتشال أوتوماتيك عشان ما يتكررش. تقدر تستخدم <code>{coupon}</code> في رسالة الـ DM.</p>
        <div class="form-group">
          <label>أكواد الخصم (كل كود في سطر)</label>
          <textarea class="input textarea" rows="6" id="insCoupons">${esc(codesTxt)}</textarea>
        </div>
      `;
      document.getElementById('insCoupons').oninput = (e) => {
        d.codes = e.target.value.split('\n').map(s => s.trim()).filter(Boolean);
        render();
      };
    }

    else if (node.type === 'spot_limit') {
      body.innerHTML = `
        <p class="hint">أول X متابع ياخدوا العرض، وبعدها أي حد يعلق يوصله رسالة "العدد اكتمل".</p>
        <div class="form-group">
          <label>الحد الأقصى للعدد</label>
          <input type="number" class="input" min="1" id="insMaxSpots" value="${d.maxSpots || 100}" />
        </div>
        <div class="form-group">
          <label>رسالة اكتمال العدد</label>
          <textarea class="input textarea" rows="3" id="insSoldOut">${esc(d.soldOutMessage || '')}</textarea>
        </div>
      `;
      document.getElementById('insMaxSpots').oninput = (e) => { d.maxSpots = Number(e.target.value || 100); render(); };
      document.getElementById('insSoldOut').oninput = (e) => { d.soldOutMessage = e.target.value; render(); };
    }

    else if (node.type === 'webhook_http') {
      body.innerHTML = `
        <p class="hint">اربط ReplyFlow بـ Zapier أو Make أو n8n أو Google Sheets — هيبعت بيانات الكومنت والعميل POST JSON فورًا.</p>
        <div class="form-group">
          <label>رابط Webhook الخارجي (URL)</label>
          <input type="url" class="input" id="insWhUrl" value="${esc(d.url || '')}" placeholder="https://hooks.zapier.com/..." />
        </div>
      `;
      document.getElementById('insWhUrl').oninput = (e) => { d.url = e.target.value.trim(); render(); };
    }

    else if (node.type === 'dm_card') {
      body.innerHTML = `
        <div class="form-group">
          <label>عنوان الكارت</label>
          <input type="text" class="input" id="insCardTitle" value="${esc(d.title || '')}" />
        </div>
        <div class="form-group">
          <label>الوصف</label>
          <textarea class="input textarea" rows="3" id="insCardSub">${esc(d.subtitle || '')}</textarea>
        </div>
        <div class="form-group">
          <label>رابط الصورة (Image URL)</label>
          <input type="url" class="input" id="insCardImg" value="${esc(d.imageUrl || '')}" placeholder="https://..." />
        </div>
      `;
      document.getElementById('insCardTitle').oninput = (e) => { d.title = e.target.value; render(); };
      document.getElementById('insCardSub').oninput = (e) => { d.subtitle = e.target.value; render(); };
      document.getElementById('insCardImg').oninput = (e) => { d.imageUrl = e.target.value; render(); };
    }

    else if (node.type === 'sticky_note') {
      body.innerHTML = `
        <div class="form-group">
          <label>نص الملاحظة</label>
          <textarea class="input textarea" rows="5" id="insStickyTxt">${esc(d.text || '')}</textarea>
        </div>
      `;
      document.getElementById('insStickyTxt').oninput = (e) => { d.text = e.target.value; render(); };
    }

    else if (node.type === 'followup_dm') {
      const mode = d.mode || 'auto';
      body.innerHTML = `
        <div class="form-group">
          <label>متى تتبعت رسالة المتابعة؟</label>
          <div class="rf-seg-toggle" id="insFuModeSeg">
            <button type="button" class="rf-seg-btn ${mode !== 'on_quick_reply' ? 'active' : ''}" data-val="auto">تلقائي بعد الرسالة</button>
            <button type="button" class="rf-seg-btn ${mode === 'on_quick_reply' ? 'active' : ''}" data-val="on_quick_reply">بعد زر رد سريع</button>
          </div>
        </div>
        <div class="form-group">
          <label>نص رسالة المتابعة</label>
          <textarea class="input textarea" rows="4" id="insFuMsg">${esc(d.message || '')}</textarea>
        </div>
      `;
      body.querySelectorAll('#insFuModeSeg .rf-seg-btn').forEach(btn => {
        btn.onclick = () => {
          d.mode = btn.dataset.val;
          body.querySelectorAll('#insFuModeSeg .rf-seg-btn').forEach(b => b.classList.toggle('active', b === btn));
          markDirty();
          render();
        };
      });
      document.getElementById('insFuMsg').oninput = (e) => { d.message = e.target.value; markDirty(); render(); };
    }

    // Mark dirty on any edit inside Inspector so real Auto-Save saves changes within 1 second!
    if (!body.dataset.autoSaveBound) {
      body.dataset.autoSaveBound = '1';
      body.addEventListener('input', () => markDirty());
      body.addEventListener('change', () => markDirty());
    }

    // Upgrade any remaining <select> in the inspector into our custom obsidian-glass dropdown!
    window.enhanceAllSelects?.(body);
  }

  /**
   * Export both visual flow AND flat summary fields for dashboard cards & engine
   */
  function getAccounts() {
    return (window.state && window.state.accounts) || [];
  }

  function exportPayload(name, active) {
    const trigger = flow.nodes.find(n => n.type === 'trigger');
    const reply = flow.nodes.find(n => n.type === 'public_reply');
    const opening = flow.nodes.find(n => n.type === 'opening_dm');
    const follow = flow.nodes.find(n => n.type === 'follow_gate');
    const dm = flow.nodes.find(n => n.type === 'dm_message');

    const reachable = getReachableNodeIds();
    const isConnected = (id) => reachable.has(id);

    const expAccId = trigger?.data?.accountId || (getAccounts()[0]?.id || 'acc_ig_demo');
    const expFallbackPid = getLatestPostId(expAccId);
    const expPostIds = (Array.isArray(trigger?.data?.postIds) && trigger.data.postIds.length ? trigger.data.postIds : [trigger?.data?.postId || expFallbackPid]).filter(id => id && id !== 'post_all');
    if (!expPostIds.length) expPostIds.push(expFallbackPid);

    return {
      name,
      active,
      channel: trigger?.data?.channel || 'comment',
      storyId: trigger?.data?.storyId || 'story_all',
      storyThumb: trigger?.data?.storyThumb || '',
      storyLabel: trigger?.data?.storyLabel || '',
      accountId: expAccId,
      postId: expPostIds[0],
      postIds: expPostIds,
      triggerType: trigger?.data?.triggerType || 'any',
      matchMode: trigger?.data?.matchMode || 'contains',
      keywords: trigger?.data?.keywords || [],
      excludeKeywords: trigger?.data?.excludeKeywords || [],
      expiresAt: trigger?.data?.expiresAt || '',
      tagToAdd: trigger?.data?.tagToAdd || '',
      oncePerUser: !!trigger?.data?.oncePerUser,
      delaySec: Number(reply?.data?.delaySec ?? 1),
      publicReply: {
        enabled: !!(reply && isConnected(reply.id)),
        variations: reply?.data?.variations || []
      },
      dmFlow: {
        enabled: !!(dm && isConnected(dm.id)),
        opening: {
          enabled: !!(opening && isConnected(opening.id)),
          message: opening?.data?.message || '',
          subtitle: opening?.data?.subtitle || '',
          buttonText: opening?.data?.buttonText || 'START'
        },
        followGate: {
          enabled: !!(follow && isConnected(follow.id)),
          message: follow?.data?.requestMessage || '',
          subtitle: follow?.data?.requestSubtitle || '',
          notFollowingMessage: follow?.data?.notFollowingMessage || '',
          notFollowingSubtitle: follow?.data?.notFollowingSubtitle || '',
          buttonText: follow?.data?.confirmButtonText || 'عملت فولو',
          showProfileButton: follow?.data?.showProfileButton !== false,
          profileButtonText: follow?.data?.profileButtonText || 'البروفايل',
          autoSendOnFollow: true
        },
        message: dm?.data?.message || dm?.data?.existingFollowerMessage || '',
        subtitle: dm?.data?.subtitle || '',
        existingFollowerMessage: (follow && isConnected(follow.id)) ? (dm?.data?.existingFollowerMessage || '') : '',
        existingFollowerSubtitle: (follow && isConnected(follow.id)) ? (dm?.data?.existingFollowerSubtitle || '') : '',
        buttons: dm?.data?.buttons || []
      },
      flow: JSON.parse(JSON.stringify(flow))
    };
  }

  function initEvents() {
    const canvas = document.getElementById('flowCanvas');
    if (!canvas) return;

    const addMenu = document.getElementById('addStepMenu');
    hydrateNodePickerIcons();

    // Live search filter inside bottom "+ إضافة خطوة" dock menu
    document.getElementById('addStepSearchInput')?.addEventListener('input', (e) => {
      const q = e.target.value.trim().toLowerCase();
      const details = addMenu?.querySelector('.adv-steps-details');
      if (details && q) details.open = true;
      addMenu?.querySelectorAll('.step-opt').forEach(btn => {
        btn.style.display = !q || btn.textContent.toLowerCase().includes(q) ? 'flex' : 'none';
      });
    });

    canvas.addEventListener('pointerdown', (e) => {
      if ((e.button && e.button !== 0) || e.isPrimary === false) return;
      if (e.target.closest('.flow-node') || e.target.closest('.flow-zoom-controls') || e.target.closest('#canvasDropPicker') || e.target.closest('.flow-minimap')) return;
      isPanning = true;
      panStart.x = e.clientX - pan.x;
      panStart.y = e.clientY - pan.y;
      closeInspector();
      hideDropPicker();
    });

    window.addEventListener('pointermove', (e) => {
      if (draggingNode) {
        const rect = canvas.getBoundingClientRect();
        const mx = (e.clientX - rect.left - pan.x) / zoom;
        const my = (e.clientY - rect.top - pan.y) / zoom;
        // Snap-to-grid (16px) for clean alignment
        draggingNode.x = Math.round((mx - dragOffset.x) / 16) * 16;
        draggingNode.y = Math.round((my - dragOffset.y) / 16) * 16;
        draggingNode._moved = true;
        const el = document.querySelector(`.flow-node[data-node-id="${draggingNode.id}"]`);
        if (el) {
          el.style.left = `${draggingNode.x}px`;
          el.style.top = `${draggingNode.y}px`;
        }
        renderEdges();
      } else if (isPanning) {
        pan.x = e.clientX - panStart.x;
        pan.y = e.clientY - panStart.y;
        applyTransform();
      } else if (connectingFrom) {
        if (Math.hypot(e.clientX - connectingFrom.startClientX, e.clientY - connectingFrom.startClientY) > 6) {
          connectingFrom.moved = true;
        }
        const rect = canvas.getBoundingClientRect();
        tempMousePos = {
          x: (e.clientX - rect.left - pan.x) / zoom,
          y: (e.clientY - rect.top - pan.y) / zoom
        };
        // Touch-safe hit testing via elementFromPoint (avoids implicit touch pointer-capture trapping e.target on source port!)
        const underPointer = document.elementFromPoint(e.clientX, e.clientY);
        const hitNodeEl = underPointer?.closest?.('.flow-node') || e.target?.closest?.('.flow-node');
        const hitId = hitNodeEl?.dataset?.nodeId || null;
        const hitNode = hitId ? flow.nodes.find(n => n.id === hitId) : null;
        const fromNode = flow.nodes.find(n => n.id === connectingFrom.nodeId);
        let nextValidId = null;
        let nextInvalid = null;
        if (hitNode && hitNode.id !== connectingFrom.nodeId) {
          const check = validateConnection(fromNode, hitNode);
          if (check.ok) nextValidId = hitNode.id;
          else nextInvalid = { nodeId: hitNode.id, reason: check.reason };
        }
        if (nextValidId !== magneticTargetNodeId) {
          document.querySelectorAll('.flow-node.wire-drop-target').forEach(el => el.classList.remove('wire-drop-target'));
          magneticTargetNodeId = nextValidId;
          if (magneticTargetNodeId) {
            document.querySelector(`.flow-node[data-node-id="${magneticTargetNodeId}"]`)?.classList.add('wire-drop-target');
          }
        }
        if ((nextInvalid?.nodeId || null) !== (invalidTargetHint?.nodeId || null)) {
          document.querySelectorAll('.flow-node.wire-drop-invalid').forEach(el => el.classList.remove('wire-drop-invalid'));
          invalidTargetHint = nextInvalid;
          if (invalidTargetHint) {
            document.querySelector(`.flow-node[data-node-id="${invalidTargetHint.nodeId}"]`)?.classList.add('wire-drop-invalid');
          }
        }
        if (invalidTargetHint) {
          showWireRuleHint(e.clientX, e.clientY, invalidTargetHint.reason);
        } else {
          showWireRuleHint(0, 0, '');
        }
        renderEdges();
      }
    });

    document.getElementById('closeDropPickerBtn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      hideDropPicker();
    });
    document.getElementById('cdpSearchInput')?.addEventListener('input', (e) => {
      const q = e.target.value.trim().toLowerCase();
      document.querySelectorAll('#cdpList .cdp-item').forEach(btn => {
        const isAllowed = btn.dataset.allowed !== '0';
        btn.style.display = isAllowed && (!q || btn.textContent.toLowerCase().includes(q)) ? 'flex' : 'none';
      });
      document.querySelectorAll('#cdpList .cdp-group-label').forEach(lbl => {
        if (q) lbl.style.display = 'none';
      });
      highlightCdpIndex(0);
    });
    document.getElementById('cdpSearchInput')?.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { hideDropPicker(); return; }
      if (e.key === 'ArrowDown') { e.preventDefault(); highlightCdpIndex(cdpActiveIdx + 1); return; }
      if (e.key === 'ArrowUp') { e.preventDefault(); highlightCdpIndex(cdpActiveIdx - 1); return; }
      if (e.key === 'Enter') {
        e.preventDefault();
        const items = getVisibleCdpItems();
        if (items[cdpActiveIdx]) items[cdpActiveIdx].click();
      }
    });
    document.querySelectorAll('[data-dropnode]').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (!pendingDropContext) return;
        const type = btn.dataset.dropnode;
        const ctx = { ...pendingDropContext };
        hideDropPicker();

        // Spawn node right where the wire was dropped (or inserted on an existing wire!) and auto-connect it!
        const prevCount = flow.nodes.length;
        addNode(type);
        if (flow.nodes.length > prevCount) {
          const created = flow.nodes[flow.nodes.length - 1];
          // Remove any auto-guessed edge and connect specifically from the dragged "+" port!
          flow.edges = flow.edges.filter(ed => ed.to !== created.id);
          created.x = Math.round((ctx.stageX - 130) / 16) * 16;
          created.y = Math.round((ctx.stageY - 60) / 16) * 16;
          if (ctx.insertEdgeId) {
            const orig = flow.edges.find(ed => ed.id === ctx.insertEdgeId);
            if (orig) {
              const targetId = orig.to;
              flow.edges = flow.edges.filter(ed => ed.id !== ctx.insertEdgeId);
              flow.edges.push({ id: 'e_' + Date.now() + '_a', from: ctx.fromNodeId, fromPort: ctx.fromPort, to: created.id });
              const outPort = created.type === 'follow_gate' ? 'followed' : 'out';
              flow.edges.push({ id: 'e_' + Date.now() + '_b', from: created.id, fromPort: outPort, to: targetId });
            }
          } else {
            created.x = Math.round((ctx.stageX - 240) / 16) * 16;
            flow.edges.push({
              id: 'e_' + Date.now(),
              from: ctx.fromNodeId,
              fromPort: ctx.fromPort,
              to: created.id
            });
          }
          render();
          selectNode(created.id);
        }
      });
    });

    const finishPointerInteraction = (e) => {
      const isCancelled = e.type === 'pointercancel';
      if (draggingNode) {
        document.querySelector(`.flow-node[data-node-id="${draggingNode.id}"]`)?.classList.remove('dragging');
        if (!isCancelled && draggingNode._moved) {
          if (draggingNode._dragStartSnap) {
            history.push(draggingNode._dragStartSnap);
            if (history.length > 40) history.shift();
            redoStack = [];
            updateHistoryButtons();
          }
          markDirty();
        }
        delete draggingNode._dragStartSnap;
      }
      draggingNode = null;
      isPanning = false;
      if (connectingFrom) {
        if (isCancelled) {
          clearWiringVisuals();
          connectingFrom = null;
          tempMousePos = null;
          renderEdges();
          return;
        }
        if (magneticTargetNodeId) {
          const fromNode = flow.nodes.find(n => n.id === connectingFrom.nodeId);
          const targetNode = flow.nodes.find(n => n.id === magneticTargetNodeId);
          const check = validateConnection(fromNode, targetNode);
          if (check.ok) {
            pushHistory();
            flow.edges.push({
              id: 'e_' + Date.now(),
              from: connectingFrom.nodeId,
              fromPort: connectingFrom.port,
              to: magneticTargetNodeId
            });
          } else if (check.reason && window.showToast) {
            window.showToast(check.reason, 'error');
          }
          clearWiringVisuals();
          connectingFrom = null;
          tempMousePos = null;
          render();
          return;
        }
        if (invalidTargetHint) {
          if (invalidTargetHint.reason && window.showToast) {
            window.showToast(invalidTargetHint.reason, 'error');
          }
          clearWiringVisuals();
          connectingFrom = null;
          tempMousePos = null;
          renderEdges();
          return;
        }
        clearWiringVisuals();
        const dropEl = document.elementFromPoint(e.clientX, e.clientY) || e.target;
        const droppedOnCanvas = dropEl?.closest?.('#flowCanvas') && !dropEl?.closest?.('[data-port-type="in"]');
        if (droppedOnCanvas) {
          const rect = canvas.getBoundingClientRect();
          const dropStageX = connectingFrom.moved
            ? (e.clientX - rect.left - pan.x) / zoom
            : (connectingFrom.x - 110);
          const dropStageY = connectingFrom.moved
            ? (e.clientY - rect.top - pan.y) / zoom
            : connectingFrom.y;
          showDropPicker(e.clientX, e.clientY, connectingFrom.nodeId, connectingFrom.port, dropStageX, dropStageY);
        }
        connectingFrom = null;
        tempMousePos = null;
        renderEdges();
      }
    };
    window.addEventListener('pointerup', finishPointerInteraction);
    window.addEventListener('pointercancel', finishPointerInteraction);

    canvas.addEventListener('click', (e) => {
      addMenu?.classList.remove('open');
      if (e.target.closest('#canvasDropPicker')) return;
      if (Date.now() - justOpenedDropPickerAt < 180) return;
      hideDropPicker();
    });

    // Right-Click Context Menu on Empty Canvas (Add Step Here, Sticky Note, Auto-Layout, Fit, Zen, Preview, Undo/Redo)
    canvas.addEventListener('contextmenu', (e) => {
      if (e.target.closest('.flow-node') || e.target.closest('.edge-group') || e.target.closest('#canvasDropPicker')) return;
      e.preventDefault();
      if (!window.openContextMenu) return;
      const rect = canvas.getBoundingClientRect();
      const stageX = (e.clientX - rect.left - pan.x) / zoom;
      const stageY = (e.clientY - rect.top - pan.y) / zoom;
      const triggerNode = flow.nodes.find(n => n.type === 'trigger');
      window.openContextMenu(e.clientX, e.clientY, [
        {
          label: 'إضافة خطوة هنا',
          icon: 'plus',
          onClick: () => {
            if (triggerNode) {
              showDropPicker(e.clientX, e.clientY, triggerNode.id, 'out', stageX, stageY);
            } else {
              addMenu?.classList.add('open');
            }
          }
        },
        {
          label: 'إضافة ملاحظة صفراء هنا',
          icon: 'note',
          onClick: () => {
            const prev = flow.nodes.length;
            addNode('sticky_note');
            if (flow.nodes.length > prev) {
              const created = flow.nodes[flow.nodes.length - 1];
              created.x = Math.round((stageX - 110) / 16) * 16;
              created.y = Math.round((stageY - 40) / 16) * 16;
              render();
              selectNode(created.id);
            }
          }
        },
        { sep: true },
        { label: 'ترتيب تلقائي للنودز', icon: 'layout', onClick: () => { pushHistory(); autoLayout(); } },
        { label: 'عرض الكل في الشاشة', icon: 'fit', kbd: 'F', onClick: () => centerCanvas() },
        { label: 'معاينة الموبايل', icon: 'phone', onClick: () => { document.getElementById('phoneDrawer')?.classList.toggle('open'); renderPhoneDrawer(); } },
        { label: 'وضع التركيز', icon: 'fit', kbd: 'Z', onClick: () => document.body.classList.toggle('zen-mode') },
        { sep: true },
        { label: 'تراجع', icon: 'undo', kbd: 'Ctrl+Z', disabled: !history.length, onClick: () => undo() },
        { label: 'إعادة', icon: 'undo', kbd: 'Ctrl+Y', disabled: !redoStack.length, onClick: () => redo() }
      ]);
    });

    // Interactive Minimap: click anywhere to pan smoothly to that spot, double-click to fit all!
    const mmEl = document.getElementById('flowMinimap');
    mmEl?.addEventListener('click', (e) => {
      e.stopPropagation();
      const rect = mmEl.getBoundingClientRect();
      const clickX = e.clientX - rect.left - 8;
      const clickY = e.clientY - rect.top - 8;
      const targetStageX = minimapBounds.originX + clickX / (minimapBounds.scale || 0.08);
      const targetStageY = minimapBounds.originY + clickY / (minimapBounds.scale || 0.08);
      const cw = canvas.clientWidth || 960;
      const ch = canvas.clientHeight || 580;
      pan.x = cw / 2 - targetStageX * zoom;
      pan.y = ch / 2 - targetStageY * zoom;
      applyTransform();
      renderMinimap();
    });
    mmEl?.addEventListener('dblclick', (e) => {
      e.stopPropagation();
      centerCanvas();
      renderMinimap();
    });

    function zoomAtPoint(nextZoom, screenX, screenY) {
      const clamped = Math.min(1.6, Math.max(0.4, nextZoom));
      if (clamped === zoom) return;
      const ratio = clamped / zoom;
      pan.x = screenX - (screenX - pan.x) * ratio;
      pan.y = screenY - (screenY - pan.y) * ratio;
      zoom = clamped;
      applyTransform();
    }

    canvas.addEventListener('wheel', (e) => {
      // Allow natural scrolling inside floating menus, pickers, drawers & dropdowns instead of zooming canvas!
      if (e.target.closest('#canvasDropPicker, #addStepMenu, .rf-select-menu, .node-inspector, .phone-drawer')) return;
      e.preventDefault();
      const rect = canvas.getBoundingClientRect();
      const mouseX = e.clientX - rect.left;
      const mouseY = e.clientY - rect.top;
      const factor = e.deltaY < 0 ? 1.1 : 1 / 1.1;
      zoomAtPoint(zoom * factor, mouseX, mouseY);
    }, { passive: false });

    document.getElementById('addStepTrigger')?.addEventListener('click', (e) => {
      e.stopPropagation();
      addMenu?.classList.toggle('open');
    });

    document.querySelectorAll('[data-addnode]').forEach(btn => {
      btn.addEventListener('click', () => {
        addNode(btn.dataset.addnode);
        addMenu?.classList.remove('open');
      });
    });

    document.getElementById('togglePhonePrevBtn')?.addEventListener('click', () => {
      document.getElementById('phoneDrawer')?.classList.toggle('open');
      renderPhoneDrawer();
    });
    document.getElementById('closePhonePrevBtn')?.addEventListener('click', () => {
      document.getElementById('phoneDrawer')?.classList.remove('open');
    });

    document.getElementById('undoFlowBtn')?.addEventListener('click', undo);
    document.getElementById('redoFlowBtn')?.addEventListener('click', redo);
    document.getElementById('compactFlowBtn')?.addEventListener('click', () => {
      compactMode = !compactMode;
      render();
    });
    document.getElementById('findNodeInput')?.addEventListener('input', (e) => {
      const q = e.target.value.trim().toLowerCase();
      if (!q) return;
      const found = flow.nodes.find(n => (n.title || '').toLowerCase().includes(q) || JSON.stringify(n.data || {}).toLowerCase().includes(q));
      if (found) selectNode(found.id);
    });
    document.getElementById('autoLayoutBtn')?.addEventListener('click', () => { pushHistory(); autoLayout(); });
    document.getElementById('closeInspectorBtn')?.addEventListener('click', closeInspector);
    document.getElementById('zoomInBtn')?.addEventListener('click', () => {
      const rect = canvas.getBoundingClientRect();
      zoomAtPoint(zoom * 1.15, rect.width / 2, rect.height / 2);
    });
    document.getElementById('zoomOutBtn')?.addEventListener('click', () => {
      const rect = canvas.getBoundingClientRect();
      zoomAtPoint(zoom / 1.15, rect.width / 2, rect.height / 2);
    });
    document.getElementById('flowHealthPill')?.addEventListener('click', () => {
      if (_lastHealthNodeId) {
        selectNode(_lastHealthNodeId);
      }
    });
    document.getElementById('zoomLabel')?.addEventListener('click', () => {
      zoom = 1;
      const canvasEl = document.getElementById('flowCanvas');
      if (canvasEl && flow.nodes.length) {
        const minX = Math.min(...flow.nodes.map(n => n.x));
        const maxX = Math.max(...flow.nodes.map(n => n.x + 266));
        const minY = Math.min(...flow.nodes.map(n => n.y));
        const maxY = Math.max(...flow.nodes.map(n => n.y + 200));
        pan.x = (canvasEl.clientWidth - (minX + maxX)) / 2;
        pan.y = (canvasEl.clientHeight - (minY + maxY)) / 2;
      }
      applyTransform();
    });
    canvas.addEventListener('dblclick', (e) => {
      if (e.target.closest('.flow-node') || e.target.closest('.flow-zoom-controls') || e.target.closest('#canvasDropPicker') || e.target.closest('.flow-minimap')) return;
      const rect = canvas.getBoundingClientRect();
      const stageX = (e.clientX - rect.left - pan.x) / zoom;
      const stageY = (e.clientY - rect.top - pan.y) / zoom;
      const trig = flow.nodes.find(n => n.type === 'trigger');
      showDropPicker(e.clientX, e.clientY, trig?.id || null, 'out', stageX, stageY);
    });
    document.getElementById('zoomFitBtn')?.addEventListener('click', centerCanvas);
    document.getElementById('zoomResetBtn')?.addEventListener('click', centerCanvas);

    // Keyboard shortcuts (strictly scoped to builder-mode so other views are never hijacked!)
    window.addEventListener('keydown', (e) => {
      const tag = (document.activeElement?.tagName || '').toLowerCase();
      const inEditable = ['input', 'textarea', 'select'].includes(tag) || document.activeElement?.isContentEditable;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        if (document.body.classList.contains('builder-mode')) {
          e.preventDefault();
          document.getElementById('saveAutoBtn')?.click();
        }
        return;
      }
      if (inEditable) return;
      if (e.key === '?' || (e.shiftKey && e.key === '/')) {
        document.getElementById('shortcutsModal')?.classList.toggle('open');
        return;
      }
      if (!document.body.classList.contains('builder-mode')) return;
      if (document.querySelector('.modal-backdrop.open')) return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) redo(); else undo();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') { e.preventDefault(); redo(); return; }
      if (e.key.toLowerCase() === 'f') { centerCanvas(); return; }
      if (e.key.toLowerCase() === 'z') { document.body.classList.toggle('zen-mode'); return; }
      const inInspector = !!document.activeElement?.closest?.('#nodeInspector');
      if ((e.key === 'Delete' || e.key === 'Backspace') && selectedNodeId && !inInspector && tag !== 'button') {
        e.preventDefault();
        deleteNode(selectedNodeId);
      }
    });
    updateHistoryButtons();
  }

  return {
    initEvents,
    loadFlow,
    exportPayload,
    validateFlow,
    focusNode: (id) => {
      if (!id) return;
      const n = flow.nodes.find(x => x.id === id);
      if (n) { selectNode(n.id); }
    },
    centerCanvas,
    refresh: () => render(),
    markDirty,
    markSaved,
    hasUnsaved: () => isDirty
  };
})();
