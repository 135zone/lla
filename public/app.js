'use strict';

/* ================================================================== */
/* helpers                                                             */
/* ================================================================== */

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const num = (v) => (typeof v === 'number' && isFinite(v) ? v : null);

function fmtBytes(n, digits = 1) {
  if (n === null || n === undefined || !isFinite(n)) return '—';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  let v = Math.abs(n);
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return (n < 0 ? '-' : '') + (i === 0 ? v.toFixed(0) : v.toFixed(digits)) + ' ' + units[i];
}

function fmtNum(n, digits = 0) {
  if (n === null || n === undefined || !isFinite(n)) return '—';
  return Number(n).toLocaleString('zh-CN', { maximumFractionDigits: digits, minimumFractionDigits: digits });
}

function fmtCtx(n) {
  if (!n) return '—';
  if (n >= 1024 * 1024) return (n / 1024 / 1024).toFixed(0) + 'M';
  if (n >= 1024) return (n % 1024 === 0 ? n / 1024 : (n / 1024).toFixed(1)) + 'K';
  return String(n);
}

function fmtParams(n) {
  if (!n) return '—';
  if (n >= 1e12) return (n / 1e12).toFixed(1).replace(/\.0$/, '') + 'T';
  if (n >= 1e9) return (n / 1e9).toFixed(1).replace(/\.0$/, '') + 'B';
  if (n >= 1e6) return (n / 1e6).toFixed(0) + 'M';
  return fmtNum(n);
}

function fmtUptime(s) {
  if (s === null || s === undefined) return '—';
  s = Math.round(s);
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  if (d) return `${d} 天 ${h} 小时`;
  if (h) return `${h} 小时 ${m} 分`;
  if (m) return `${m} 分 ${sec} 秒`;
  return `${sec} 秒`;
}

function fmtTime(ts) {
  if (!ts) return '—';
  const d = new Date(ts > 1e12 ? ts : ts * 1000);
  if (isNaN(d.getTime())) return '—';
  return d.toLocaleTimeString('zh-CN', { hour12: false });
}

function pct(part, total) {
  if (part === null || total === null || !total) return null;
  return Math.max(0, Math.min(100, (part / total) * 100));
}

function barHtml(ratio, cls = '') {
  const p = ratio === null || ratio === undefined ? 0 : Math.max(0, Math.min(100, ratio));
  const tone = p > 90 ? 'bad' : p > 70 ? 'warn' : '';
  return `<div class="bar ${tone} ${cls}"><i style="width:${p.toFixed(1)}%"></i></div>`;
}

/* ================================================================== */
/* state                                                               */
/* ================================================================== */

const S = {
  endpoint: localStorage.getItem('ld.endpoint') || 'http://127.0.0.1:8080',
  apiKey: localStorage.getItem('ld.apikey') || '',
  kind: null,
  connected: false,
  endpoints: {},
  data: null,
  history: [],
  sys: null,
  strataLocal: null,
  modelFiles: null,
  tab: 'overview',
  polling: 5000,
  timer: null,
  chartsBuilt: false,
  chat: {
    messages: [], model: '', streaming: false, abort: null, lastStats: null,
    modelList: [],
  },
};

const POLL_PATHS = ['/health', '/props', '/v1/status', '/v1/telemetry', '/v1/models', '/slots', '/metrics'];
const FULL_PATHS = ['/api/native/runtime', '/api/native/telemetry', '/api/native/components', '/api/native/models', '/api/native/profile'];

/* ================================================================== */
/* network                                                             */
/* ================================================================== */

function baseUrl() {
  return S.endpoint.trim().replace(/\/+$/, '').replace(/\/v1$/, '');
}

function proxyUrl(p, base = baseUrl()) {
  return `/api/proxy?base=${encodeURIComponent(base)}&path=${encodeURIComponent(p)}&key=${encodeURIComponent(S.apiKey)}`;
}

async function probe(p, base) {
  const t0 = performance.now();
  try {
    const r = await fetch(proxyUrl(p, base), { headers: { Accept: '*/*' } });
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* not json */ }
    return { path: p, ok: r.ok, status: r.status, ms: Math.round(performance.now() - t0), text, json, bytes: text.length };
  } catch (e) {
    return { path: p, ok: false, status: 0, ms: Math.round(performance.now() - t0), text: '', json: null, bytes: 0, error: String(e) };
  }
}

async function getLocal(url) {
  try {
    const r = await fetch(url);
    if (!r.ok) return null;
    return await r.json();
  } catch { return null; }
}

/* ================================================================== */
/* polling                                                             */
/* ================================================================== */

async function poll(full = false) {
  const base = baseUrl();
  if (!base) return;
  const paths = full ? POLL_PATHS.concat(FULL_PATHS) : POLL_PATHS.slice();
  const results = await Promise.all(paths.map((p) => probe(p, base)));

  const map = {};
  for (const r of results) map[r.path] = r;
  S.endpoints = map;

  // classify backend
  const status = map['/v1/status'] && map['/v1/status'].json;
  const props = map['/props'] && map['/props'].json;
  let kind = null;
  if (status && status.service === 'strata') kind = 'strata';
  else if (props && (props.model_path || props.default_generation_settings || props.build_info)) kind = 'llamacpp';
  else if (map['/v1/models'] && map['/v1/models'].ok) kind = 'openai';
  else if (map['/health'] && map['/health'].ok) kind = 'llamacpp';

  S.kind = kind;
  S.connected = !!kind;
  S.data = normalize(map, kind);
  pushHistory(S.data);
  renderAll();
  $('lastUpdate').textContent = '更新于 ' + new Date().toLocaleTimeString('zh-CN', { hour12: false });
}

function startPolling() {
  stopPolling();
  if (S.polling > 0) S.timer = setInterval(() => { if (!document.hidden) poll(false); }, S.polling);
}
function stopPolling() { if (S.timer) clearInterval(S.timer); S.timer = null; }

async function refreshSystem() {
  S.sys = await getLocal('/api/system');
  if (S.tab === 'deploy' || S.tab === 'overview') renderAll();
}

async function refreshStrataLocal() {
  S.strataLocal = await getLocal('/api/strata');
}

async function refreshModelFiles(extraDir) {
  const q = extraDir ? `?dir=${encodeURIComponent(extraDir)}` : '';
  S.modelFiles = await getLocal('/api/models-files' + q);
}

/* ================================================================== */
/* normalization                                                       */
/* ================================================================== */

function parseProm(text) {
  const out = {};
  if (!text) return out;
  for (const line of text.split(/\r?\n/)) {
    if (!line || line.startsWith('#')) continue;
    const m = line.match(/^([a-zA-Z_:][a-zA-Z0-9_:]*)(\{[^}]*\})?\s+([^\s]+)/);
    if (!m) continue;
    const val = Number(m[3]);
    if (!isFinite(val)) continue;
    out[m[1]] = (out[m[1]] || 0) + val;
  }
  return out;
}

function promPick(m, name) {
  if (m[name] !== undefined) return m[name];
  if (m['llamacpp:' + name] !== undefined) return m['llamacpp:' + name];
  const k = Object.keys(m).find((x) => x.endsWith(':' + name) || x === name);
  return k ? m[k] : null;
}

function normSlotsLlama(slotsRaw, ctx) {
  const arr = Array.isArray(slotsRaw) ? slotsRaw : (slotsRaw && Array.isArray(slotsRaw.slots) ? slotsRaw.slots : []);
  return arr.map((s, i) => ({
    id: s.id ?? i,
    state: s.state || (s.is_processing ? 'processing' : 'idle'),
    ctx: num(s.n_ctx) ?? ctx,
    held: Array.isArray(s.tokens) ? s.tokens.length : (num(s.n_past) ?? null),
    promptRead: num(s.n_prompt_tokens) ?? null,
    generated: num(s.n_decoded) ?? null,
    tokS: null,
    elapsed: null,
    raw: s,
  }));
}

function normSlotsStrata(list) {
  return (list || []).map((s, i) => ({
    id: s.slot ?? i,
    group: s.group,
    state: s.state || 'idle',
    ctx: null,
    held: num(s.held_tokens),
    promptTokens: num(s.prompt_tokens),
    promptRead: num(s.prompt_read),
    generated: num(s.generated),
    tokS: num(s.tok_s),
    elapsed: num(s.elapsed_s),
  }));
}

function normalize(ep, kind) {
  const d = {
    backend: kind,
    backendLabel: kind === 'strata' ? 'Strata' : kind === 'llamacpp' ? 'llama.cpp' : kind === 'openai' ? 'OpenAI 兼容' : '未连接',
    version: null,
    uptimeS: null,
    model: { id: null, path: null, loaded: null, context: null, vision: null },
    slots: { requested: null, effective: null, active: null, occupied: null, queued: null, waiting: null, list: [] },
    rates: { answer: null, prefill: null },
    kv: { ratio: null, tokens: null },
    totals: { requests: null, promptTokens: null, outputTokens: null },
    devices: [],
    ram: null,
    recent: [],
    activity: [],
    lastTimings: null,
    admission: null,
    sampledAt: Date.now(),
  };

  if (kind === 'strata') {
    const status = (ep['/v1/status'] && ep['/v1/status'].json) || {};
    const tel = (ep['/v1/telemetry'] && ep['/v1/telemetry'].json) || null;
    const sm = (ep['/metrics'] && ep['/metrics'].json) || null;

    d.version = status.engine || null;
    d.uptimeS = num(status.uptime_s) ?? (num(status.started) ? Math.round(Date.now() / 1000 - status.started) : null);
    d.model = {
      id: status.model || null,
      path: null,
      loaded: typeof status.loaded === 'boolean' ? status.loaded : null,
      context: num(status.cache_max_tokens),
      vision: status.vision ? !!status.vision.enabled : null,
    };
    if (status.concurrency) {
      d.slots.requested = num(status.concurrency.requested);
      d.slots.effective = num(status.concurrency.serving);
    }
    d.lastTimings = status.last_timings || null;

    if (tel) {
      if (tel.model) {
        d.model.id = tel.model.id ?? d.model.id;
        d.model.loaded = typeof tel.model.loaded === 'boolean' ? tel.model.loaded : d.model.loaded;
        d.model.context = num(tel.model.context) ?? d.model.context;
        if (typeof tel.model.vision === 'boolean') d.model.vision = tel.model.vision;
      }
      const w = tel.work || {};
      d.slots.requested = num(w.slots_requested) ?? d.slots.requested;
      d.slots.effective = num(w.slots_effective) ?? d.slots.effective;
      d.slots.active = num(w.active);
      d.slots.occupied = num(w.occupied_slots);
      d.slots.queued = num(w.queued);
      d.slots.waiting = num(w.waiting);
      d.slots.list = normSlotsStrata(w.slots);
      d.rates.answer = num(tel.rates && tel.rates.answer_tok_s);
      d.rates.prefill = num(tel.rates && tel.rates.prefill_tok_s);
      d.devices = (tel.devices || []).map((g) => ({
        index: g.index, name: g.name, util: num(g.util), memUsed: num(g.mem_used), memTotal: num(g.mem_total),
        temp: num(g.temp), power: num(g.power),
      }));
      d.ram = tel.ram && (tel.ram.total || tel.ram.used) ? { used: num(tel.ram.used), total: num(tel.ram.total) } : null;
      d.totals = {
        requests: num(tel.totals && tel.totals.requests),
        promptTokens: num(tel.totals && tel.totals.prompt_tokens),
        outputTokens: num(tel.totals && tel.totals.output_tokens),
      };
      d.recent = tel.recent || [];
      d.activity = (tel.activity && tel.activity.events) || [];
      d.admission = {
        limit: num(w.admission_limit), reserved: num(w.admission_reserved), maxQueue: num(w.max_queue),
        rejected: num(w.admission_rejected), timeouts: num(w.queue_timeouts),
      };
      d.instance = tel.instance || null;
      d.topology = tel.topology || null;
    }

    if (sm) {
      const live = sm.live || {};
      if (d.rates.answer === null) d.rates.answer = num(live.tok_s);
      if (d.rates.prefill === null) d.rates.prefill = num(live.prefill_tok_s_mean);
      if (!d.slots.active) d.slots.active = num(live.running) ?? (live.state && live.state !== 'idle' ? 1 : 0);
      if (d.slots.queued === null) d.slots.queued = num(live.queued);
      if (!d.ram && sm.hardware) d.ram = { used: num(sm.hardware.ram_used), total: num(sm.hardware.ram_total) };
      if (!d.devices.length && sm.hardware && Array.isArray(sm.hardware.gpus)) {
        d.devices = sm.hardware.gpus.map((g, i) => ({
          index: g.index ?? i, name: g.name, util: num(g.util), memUsed: num(g.mem_used), memTotal: num(g.mem_total),
          temp: num(g.temp), power: num(g.power),
        }));
      }
    }

    // KV 占用：最大活跃槽位 held / context
    let held = null;
    for (const s of d.slots.list) if (s.held !== null && (held === null || s.held > held)) held = s.held;
    if (held !== null && d.model.context) d.kv.ratio = (held / d.model.context) * 100;
  } else if (kind === 'llamacpp' || kind === 'openai') {
    const props = (ep['/props'] && ep['/props'].json) || {};
    const models = (ep['/v1/models'] && ep['/v1/models'].json) || {};
    const data = Array.isArray(models.data) ? models.data : [];
    const gen = props.default_generation_settings || {};
    const m = parseProm((ep['/metrics'] && ep['/metrics'].text) || '');
    const meta = data[0] && data[0].meta ? data[0].meta : {};

    d.version = props.build_info || null;
    d.model = {
      id: (data[0] && data[0].id) || props.model_alias || (props.model_path ? String(props.model_path).split(/[\\/]/).pop() : null),
      path: props.model_path || null,
      loaded: ep['/health'] ? ep['/health'].ok : true,
      context: num(gen.n_ctx) ?? num(props.n_ctx) ?? num(meta.n_ctx_train) ?? null,
      vision: props.modalities ? !!props.modalities.vision : (meta.vision !== undefined ? !!meta.vision : null),
    };
    d.slots.requested = num(props.total_slots);
    d.slots.effective = num(props.total_slots);
    d.slots.list = normSlotsLlama(ep['/slots'] && ep['/slots'].json, d.model.context);
    d.slots.occupied = d.slots.list.filter((s) => s.state !== 'idle').length;
    d.slots.active = num(promPick(m, 'requests_processing'));
    d.slots.queued = num(promPick(m, 'requests_deferred'));
    d.slots.waiting = d.slots.queued;
    d.rates.answer = num(promPick(m, 'predicted_tokens_seconds'));
    d.rates.prefill = num(promPick(m, 'prompt_tokens_seconds'));
    const kvRatio = num(promPick(m, 'kv_cache_usage_ratio'));
    d.kv.ratio = kvRatio === null ? null : Math.max(0, Math.min(1, kvRatio)) * 100;
    d.kv.tokens = num(promPick(m, 'kv_cache_tokens'));
    d.totals.promptTokens = num(promPick(m, 'prompt_tokens_total'));
    d.totals.outputTokens = num(promPick(m, 'tokens_predicted_total'));
    d.totals.decodeCount = num(promPick(m, 'n_decode_total'));
    d.meta = meta;
    d.chatTemplate = typeof props.chat_template === 'string' ? props.chat_template.length : null;
    d.generationSettings = gen;
  }

  return d;
}

function pushHistory(d) {
  if (!S.connected) return;
  const sys = S.sys;
  const gpuUtil = d.devices.length ? d.devices[0].util : (sys && sys.gpus && sys.gpus[0] ? sys.gpus[0].util : null);
  let vramPct = null;
  if (d.devices.length && d.devices[0].memTotal) vramPct = pct(d.devices[0].memUsed, d.devices[0].memTotal);
  else if (sys && sys.gpus && sys.gpus[0] && sys.gpus[0].memTotal) vramPct = null;
  let ramPct = null;
  if (d.ram && d.ram.total) ramPct = pct(d.ram.used, d.ram.total);
  else if (sys && sys.mem) ramPct = pct(sys.mem.used, sys.mem.total);

  S.history.push({
    t: Date.now(),
    tokS: d.rates.answer,
    kv: d.kv.ratio,
    gpu: gpuUtil,
    vram: vramPct,
    ram: ramPct,
  });
  if (S.history.length > 90) S.history.shift();
}

/* ================================================================== */
/* rendering                                                           */
/* ================================================================== */

function renderAll() {
  const pill = $('connPill');
  if (S.connected) {
    pill.className = 'pill on';
    pill.innerHTML = `<i></i><span>${esc(S.data.backendLabel)} · 已连接</span>`;
  } else {
    pill.className = 'pill off';
    pill.innerHTML = '<i></i><span>未连接</span>';
  }

  $('emptyState').classList.toggle('hidden', S.connected);
  $('overviewBody').classList.toggle('hidden', !S.connected);

  if (S.tab === 'overview') renderOverview();
  if (S.tab === 'chat') renderChatModels();
  if (S.tab === 'models') renderModels();
  if (S.tab === 'deploy') renderDeploy();
  if (S.tab === 'raw') renderRaw();
}

function statCard(cls, label, value, sub, bar) {
  return `<div class="stat ${cls}">
    <div class="stat-label">${esc(label)}</div>
    <div class="stat-value">${value}</div>
    ${sub ? `<div class="stat-sub">${sub}</div>` : ''}
    ${bar || ''}
  </div>`;
}

function renderOverview() {
  const d = S.data;
  const sys = S.sys;
  const m = d.model;

  /* ---- stat cards ---- */
  const kv = d.kv.ratio;
  const gpu0 = d.devices[0] || (sys && sys.gpus && sys.gpus.find((g) => g.memTotal)) || (sys && sys.gpus && sys.gpus[0]) || null;
  const vramPct = gpu0 && gpu0.memTotal ? pct(gpu0.memUsed, gpu0.memTotal) : null;
  const ramUsed = d.ram ? d.ram.used : (sys ? sys.mem.used : null);
  const ramTotal = d.ram ? d.ram.total : (sys ? sys.mem.total : null);
  const ramPct = pct(ramUsed, ramTotal);

  const backendSub = [d.version ? esc(d.version) : null, d.uptimeS !== null ? '运行 ' + fmtUptime(d.uptimeS) : null].filter(Boolean).join(' · ') || '服务在线';
  const lastCard = d.totals.requests !== null
    ? statCard('b2', '累计请求', fmtNum(d.totals.requests), d.totals.outputTokens !== null ? `输出 ${fmtNum(d.totals.outputTokens)} tok` : '')
    : statCard('b2', '累计输出', d.totals.outputTokens !== null ? fmtNum(d.totals.outputTokens) : '—',
      d.totals.decodeCount !== null ? `decode ${fmtNum(d.totals.decodeCount)} 次` : (d.slots.active !== null ? `进行中 ${fmtNum(d.slots.active)}` : ''));

  const cards = [
    statCard('', '后端', esc(d.backendLabel), backendSub),
    statCard('b2', '模型', `<span title="${esc(m.id || '')}" style="font-size:15px">${esc(m.id || '—')}</span>`,
      m.loaded === false ? '<span class="tag warn">未加载</span>' : (m.path ? esc(String(m.path).split(/[\\/]/).pop()) : (m.vision ? '支持视觉' : '已加载'))),
    statCard('b3', '上下文', fmtCtx(m.context), `槽位 ${fmtNum(d.slots.requested)} 请求 / ${fmtNum(d.slots.effective)} 生效`),
    statCard('b4', '生成速度', d.rates.answer !== null ? fmtNum(d.rates.answer, 1) + ' <small style="font-size:12px;color:var(--muted)">t/s</small>' : '—',
      d.rates.prefill !== null ? `prefill ${fmtNum(d.rates.prefill, 1)} t/s` : ''),
    statCard('b5', 'KV 缓存', kv !== null ? fmtNum(kv, 1) + '%' : '—',
      d.kv.tokens !== null ? `${fmtNum(d.kv.tokens)} tokens` : '槽位上下文占用', kv !== null ? barHtml(kv) : ''),
    statCard('b6', '显存', vramPct !== null ? fmtNum(vramPct, 0) + '%' : (gpu0 && gpu0.memTotal ? fmtBytes(gpu0.memTotal) : '—'),
      gpu0 && gpu0.memTotal ? `${gpu0.memUsed !== null && gpu0.memUsed !== undefined ? fmtBytes(gpu0.memUsed) : '—'} / ${fmtBytes(gpu0.memTotal)}` : (gpu0 ? esc(gpu0.name) : '无 GPU 数据'),
      vramPct !== null ? barHtml(vramPct) : ''),
    statCard('', '内存', ramPct !== null ? fmtNum(ramPct, 0) + '%' : '—',
      ramTotal ? `${fmtBytes(ramUsed)} / ${fmtBytes(ramTotal)}` : '', ramPct !== null ? barHtml(ramPct) : ''),
    lastCard,
  ];
  $('statGrid').innerHTML = cards.join('');

  /* ---- runtime ---- */
  const items = [];
  const add = (k, v) => items.push(`<div class="item"><div class="k">${k}</div><div class="v">${v}</div></div>`);
  add('状态', m.loaded === false ? '<span class="tag warn">未加载</span>' : '<span class="tag ok">运行中</span>');
  if (d.slots.active !== null) add('进行中请求', fmtNum(d.slots.active));
  if (d.slots.occupied !== null) add('占用槽位', fmtNum(d.slots.occupied));
  if (d.slots.queued !== null) add('排队', fmtNum(d.slots.queued));
  if (d.slots.waiting !== null && d.slots.waiting !== d.slots.queued) add('等待', fmtNum(d.slots.waiting));
  if (d.totals.promptTokens !== null) add('输入 tokens', fmtNum(d.totals.promptTokens));
  if (d.totals.outputTokens !== null) add('输出 tokens', fmtNum(d.totals.outputTokens));
  if (d.lastTimings) {
    const lt = d.lastTimings;
    if (lt.prompt_ms !== undefined) add('上次 prompt', fmtNum(lt.prompt_ms, 0) + ' ms');
    if (lt.predicted_ms !== undefined) add('上次 decode', fmtNum(lt.predicted_ms, 0) + ' ms');
    if (lt.prompt_n !== undefined) add('上次输入', fmtNum(lt.prompt_n) + ' tok');
    if (lt.predicted_n !== undefined) add('上次输出', fmtNum(lt.predicted_n) + ' tok');
  }
  if (d.admission && d.admission.limit !== null) add('准入上限', `${fmtNum(d.admission.reserved)} / ${fmtNum(d.admission.limit)}`);
  if (m.vision !== null) add('视觉输入', m.vision ? '支持' : '不支持');
  if (d.meta && d.meta.n_params) add('参数量', fmtParams(d.meta.n_params));
  $('runtimeBody').innerHTML = `<div class="kv-grid">${items.join('')}</div>`;
  $('runtimeHint').textContent = d.backend === 'strata' ? '/v1/telemetry + /v1/status' : '/props + /slots + /metrics';

  /* ---- hardware ---- */
  renderHardware();

  /* ---- slots ---- */
  renderSlots();

  /* ---- charts ---- */
  ensureCharts();
  updateCharts();

  /* ---- recent ---- */
  renderRecent();

  /* ---- activity ---- */
  renderActivity();
}

function renderHardware() {
  const d = S.data;
  const sys = S.sys;
  let html = '';

  const devs = d.devices.length ? d.devices : (sys && sys.gpus ? sys.gpus : []);
  const fromServer = d.devices.length > 0;
  if (devs.length) {
    for (const g of devs) {
      const vram = g.memTotal ? pct(g.memUsed, g.memTotal) : null;
      html += `<div class="dev">
        <div class="dev-head">
          <span class="dev-name">${esc(g.name || 'GPU')}</span>
          <span class="muted small">${fromServer ? '服务端上报' : '系统查询'}</span>
        </div>
        <div class="dev-row">
          <div class="dev-metric">
            <div class="k"><span>利用率</span><span>${g.util !== null && g.util !== undefined ? fmtNum(g.util, 0) + '%' : '—'}</span></div>
            ${barHtml(g.util ?? 0)}
          </div>
          <div class="dev-metric">
            <div class="k"><span>显存</span><span>${g.memTotal ? (g.memUsed !== null && g.memUsed !== undefined ? fmtBytes(g.memUsed) : '—') + ' / ' + fmtBytes(g.memTotal) : '—'}</span></div>
            ${barHtml(vram ?? 0)}
          </div>
        </div>
        ${(g.temp !== null && g.temp !== undefined) || (g.power !== null && g.power !== undefined) ? `<div class="dev-row">
          <div class="dev-metric"><div class="k"><span>温度</span><span>${g.temp !== null && g.temp !== undefined ? fmtNum(g.temp, 0) + ' °C' : '—'}</span></div></div>
          <div class="dev-metric"><div class="k"><span>功耗</span><span>${g.power !== null && g.power !== undefined ? fmtNum(g.power, 0) + ' W' : '—'}</span></div></div>
        </div>` : ''}
      </div>`;
    }
  } else {
    html += '<div class="notice">没有 GPU 数据</div>';
  }

  const ramUsed = d.ram ? d.ram.used : (sys ? sys.mem.used : null);
  const ramTotal = d.ram ? d.ram.total : (sys ? sys.mem.total : null);
  const ramPct = pct(ramUsed, ramTotal);
  if (ramTotal) {
    html += `<div class="dev">
      <div class="dev-head"><span class="dev-name">系统内存</span><span class="muted small">${fmtBytes(ramUsed)} / ${fmtBytes(ramTotal)}</span></div>
      ${barHtml(ramPct ?? 0, 'big')}
    </div>`;
  }

  if (sys) {
    html += `<div class="kv-grid" style="margin-top:10px">
      <div class="item"><div class="k">CPU</div><div class="v" style="font-size:12.5px">${esc(sys.cpu.model)}</div></div>
      <div class="item"><div class="k">核心 / 线程</div><div class="v">${sys.cpu.cores}</div></div>
      <div class="item"><div class="k">主机</div><div class="v" style="font-size:12.5px">${esc(sys.host)}</div></div>
      <div class="item"><div class="k">系统</div><div class="v" style="font-size:12.5px">${esc(sys.platform)} ${esc(sys.release)}</div></div>
    </div>`;
  }

  $('hwBody').innerHTML = html;
  $('hwHint').textContent = fromServer ? '来自服务端 telemetry' : '来自主机查询';
}

function renderSlots() {
  const d = S.data;
  const list = d.slots.list || [];
  const hint = $('slotHint');
  hint.textContent = `${list.length} 个槽位`;

  if (!list.length) {
    $('slotBody').innerHTML = `<div class="notice">服务端没有返回槽位信息（${d.backend === 'llamacpp' ? 'GET /slots 为空或不可用' : 'telemetry.work.slots 为空'}）</div>`;
    return;
  }
  const rows = list.map((s) => {
    const heldPct = s.held !== null && s.ctx ? pct(s.held, s.ctx) : null;
    const stateCls = s.state === 'idle' ? '' : 'ok';
    return `<tr>
      <td>#${esc(s.id)}${s.group !== undefined && s.group !== null ? ` <span class="muted small">G${esc(s.group)}</span>` : ''}</td>
      <td><span class="tag ${stateCls}">${esc(s.state)}</span></td>
      <td>${s.held !== null ? fmtNum(s.held) : '—'}${s.ctx ? ` / ${fmtCtx(s.ctx)}` : ''}${heldPct !== null ? barHtml(heldPct) : ''}</td>
      <td class="num">${s.generated !== null && s.generated !== undefined ? fmtNum(s.generated) : '—'}</td>
      <td class="num">${s.tokS !== null && s.tokS !== undefined ? fmtNum(s.tokS, 1) + ' t/s' : '—'}</td>
      <td class="num">${s.elapsed !== null && s.elapsed !== undefined ? fmtNum(s.elapsed, 1) + ' s' : '—'}</td>
    </tr>`;
  }).join('');

  $('slotBody').innerHTML = `<table>
    <thead><tr><th>槽位</th><th>状态</th><th>上下文占用</th><th class="num">已生成</th><th class="num">速度</th><th class="num">耗时</th></tr></thead>
    <tbody>${rows}</tbody>
  </table>`;
}

function renderRecent() {
  const d = S.data;
  const list = d.recent || [];
  $('recentHint').textContent = list.length ? `${list.length} 条` : '';
  if (!list.length) {
    $('recentBody').innerHTML = `<div class="notice">${d.backend === 'strata' ? '暂无已完成请求' : 'llama.cpp 不提供请求历史，这里只有 Strata 才有'}</div>`;
    return;
  }
  const rows = list.slice(0, 20).map((r) => {
    const finish = r.finish || r.outcome || '';
    const cls = /stop|complete|ok/i.test(String(finish)) ? 'ok' : (finish ? 'bad' : '');
    return `<tr>
      <td class="muted mono">${esc(String(r.id || '').slice(0, 8))}</td>
      <td>${fmtTime(r.time)}</td>
      <td class="num">${r.prompt_tokens !== null && r.prompt_tokens !== undefined ? fmtNum(r.prompt_tokens) : '—'}</td>
      <td class="num">${r.output_tokens !== null && r.output_tokens !== undefined ? fmtNum(r.output_tokens) : '—'}</td>
      <td class="num">${r.duration_s !== null && r.duration_s !== undefined ? fmtNum(r.duration_s, 2) + 's' : '—'}</td>
      <td class="num">${r.first_engine_token_s !== null && r.first_engine_token_s !== undefined ? fmtNum(r.first_engine_token_s, 2) + 's' : '—'}</td>
      <td>${finish ? `<span class="tag ${cls}">${esc(finish)}</span>` : '—'}</td>
    </tr>`;
  }).join('');
  $('recentBody').innerHTML = `<table>
    <thead><tr><th>ID</th><th>时间</th><th class="num">输入</th><th class="num">输出</th><th class="num">耗时</th><th class="num">首 token</th><th>结果</th></tr></thead>
    <tbody>${rows}</tbody>
  </table>`;
}

function renderActivity() {
  const d = S.data;
  const list = d.activity || [];
  $('activityHint').textContent = list.length ? `${list.length} 条` : '';
  if (!list.length) {
    $('activityBody').innerHTML = '<div class="notice">暂无活动记录</div>';
    return;
  }
  const rows = list.slice(-40).reverse().map((e) => {
    const ev = String(e.event || e.kind || e.outcome || '');
    const cls = /fail|error|cancel|abort/i.test(ev) ? 'bad' : (/first|done|complete|finish/i.test(ev) ? 'ok' : '');
    return `<div class="log-row">
      <span class="t">${fmtTime(e.time || e.at)}</span>
      <span class="ev ${cls}">${esc(ev)}</span>
      <span class="muted">${esc(String(e.request_id || e.id || '').slice(0, 12))}${e.outcome ? ' · ' + esc(e.outcome) : ''}</span>
    </div>`;
  }).join('');
  $('activityBody').innerHTML = rows;
}

/* ================================================================== */
/* charts                                                              */
/* ================================================================== */

const CHART_DEFS = [
  { key: 'tokS', label: '生成速度', unit: 't/s', color: '#2dd4bf', fmt: (v) => fmtNum(v, 1) },
  { key: 'kv', label: 'KV 缓存', unit: '%', color: '#38bdf8', fmt: (v) => fmtNum(v, 1), max: 100 },
  { key: 'vram', label: '显存', unit: '%', color: '#fb923c', fmt: (v) => fmtNum(v, 0), max: 100 },
  { key: 'ram', label: '内存', unit: '%', color: '#a78bfa', fmt: (v) => fmtNum(v, 0), max: 100 },
];

function ensureCharts() {
  if (S.chartsBuilt) return;
  $('charts').innerHTML = CHART_DEFS.map((c) => `
    <div class="chart-box">
      <div class="chart-top"><span>${c.label}</span><b id="chv-${c.key}">—</b></div>
      <canvas id="chc-${c.key}"></canvas>
    </div>`).join('');
  S.chartsBuilt = true;
}

function drawSpark(canvas, values, color, maxHint) {
  if (!canvas) return;
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth || 220, h = canvas.clientHeight || 56;
  canvas.width = w * dpr; canvas.height = h * dpr;
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);

  const vals = values.map((v) => (v === null || v === undefined || !isFinite(v) ? null : v));
  const present = vals.filter((v) => v !== null);
  if (!present.length) {
    ctx.strokeStyle = '#1d2a3a'; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(0, h - 2); ctx.lineTo(w, h - 2); ctx.stroke();
    return;
  }
  const max = Math.max(maxHint || 0, ...present, 0.0001) * 1.15;
  const n = vals.length;
  const stepX = n > 1 ? w / (n - 1) : w;

  // grid lines
  ctx.strokeStyle = 'rgba(29,42,58,.7)'; ctx.lineWidth = 1;
  for (let i = 1; i <= 2; i++) {
    const y = (h / 3) * i;
    ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke();
  }

  // build path segments (break on null)
  ctx.beginPath();
  let started = false;
  let lastX = 0, lastY = h;
  vals.forEach((v, i) => {
    if (v === null) { started = false; return; }
    const x = i * stepX;
    const y = h - 2 - (v / max) * (h - 6);
    if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
    lastX = x; lastY = y;
  });
  ctx.strokeStyle = color; ctx.lineWidth = 1.6; ctx.lineJoin = 'round'; ctx.stroke();

  // fill under line
  ctx.lineTo(lastX, h); ctx.lineTo(0, h); ctx.closePath();
  const grad = ctx.createLinearGradient(0, 0, 0, h);
  grad.addColorStop(0, color + '55');
  grad.addColorStop(1, color + '00');
  ctx.fillStyle = grad; ctx.fill();

  // last point
  ctx.beginPath(); ctx.arc(lastX, lastY, 2.5, 0, Math.PI * 2); ctx.fillStyle = color; ctx.fill();
}

function updateCharts() {
  for (const c of CHART_DEFS) {
    const vals = S.history.map((h) => h[c.key]);
    const last = vals.length ? vals[vals.length - 1] : null;
    const el = $('chv-' + c.key);
    if (el) el.textContent = last === null || last === undefined ? '—' : c.fmt(last) + (c.unit === '%' ? '%' : ' ' + c.unit);
    drawSpark($('chc-' + c.key), vals, c.color, c.max);
  }
}

/* ================================================================== */
/* tabs                                                                */
/* ================================================================== */

function switchTab(tab) {
  S.tab = tab;
  document.querySelectorAll('.tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
  document.querySelectorAll('.view').forEach((v) => v.classList.toggle('hidden', v.id !== 'view-' + tab));
  if (tab === 'models') { refreshModelFiles(); refreshStrataLocal(); }
  if (tab === 'deploy') { refreshSystem(); poll(true); }
  if (tab === 'overview') { if (!S.sys) refreshSystem(); }
  if (tab === 'raw') { poll(true); }
  renderAll();
}

/* ================================================================== */
/* models tab                                                          */
/* ================================================================== */

function renderModels() {
  const ep = S.endpoints;
  const modelsJson = ep['/v1/models'] && ep['/v1/models'].json;
  const list = (modelsJson && modelsJson.data) || [];

  if (!list.length) {
    $('modelsApi').innerHTML = `<div class="notice">${S.connected ? '服务没有返回模型列表' : '未连接'}</div>`;
  } else {
    const rows = list.map((m) => {
      const meta = m.meta || {};
      return `<tr>
        <td class="wrap"><b>${esc(m.id)}</b>${m.owned_by ? ` <span class="muted small">${esc(m.owned_by)}</span>` : ''}</td>
        <td>${esc(m.object || '')}</td>
        <td class="num">${meta.n_ctx_train ? fmtCtx(meta.n_ctx_train) : '—'}</td>
        <td class="num">${meta.n_params ? fmtNum(meta.n_params) : '—'}</td>
        <td class="num">${meta.size ? fmtBytes(meta.size) : '—'}</td>
        <td class="num">${m.created ? new Date(m.created * 1000).toLocaleDateString('zh-CN') : '—'}</td>
      </tr>`;
    }).join('');
    $('modelsApi').innerHTML = `<table>
      <thead><tr><th>模型 ID</th><th>类型</th><th class="num">训练上下文</th><th class="num">参数</th><th class="num">大小</th><th class="num">创建</th></tr></thead>
      <tbody>${rows}</tbody></table>`;
  }

  // disk files
  const mf = S.modelFiles;
  if (!mf) {
    $('modelsDisk').innerHTML = '<div class="notice">扫描中…</div>';
  } else if (!mf.files || !mf.files.length) {
    $('modelsDisk').innerHTML = `<div class="notice">没有找到模型文件。已扫描：${esc((mf.dirs || []).join(' · ') || '无目录')}</div>`;
  } else {
    const total = mf.files.reduce((a, f) => a + (f.size || 0), 0);
    const rows = mf.files.slice(0, 80).map((f) => `<tr>
      <td class="wrap"><b>${esc(f.name)}</b><div class="muted small mono">${esc(f.path)}</div></td>
      <td><span class="tag ${f.kind === 'gguf' ? 'accent' : 'purple'}">${esc(f.kind)}</span></td>
      <td class="num">${fmtBytes(f.size)}</td>
      <td class="num">${f.mtime ? new Date(f.mtime).toLocaleDateString('zh-CN') : '—'}</td>
    </tr>`).join('');
    $('modelsDisk').innerHTML = `<div class="muted small" style="margin-bottom:8px">共 ${mf.files.length} 个文件，合计 ${fmtBytes(total)} · 目录：${esc((mf.dirs || []).join(' · '))}</div>
      <table><thead><tr><th>文件</th><th>类型</th><th class="num">大小</th><th class="num">修改时间</th></tr></thead><tbody>${rows}</tbody></table>`;
  }

  // strata local
  const sl = S.strataLocal;
  if (!sl) {
    $('strataLocal').innerHTML = '<div class="notice">读取中…</div>';
  } else if (!sl.installed) {
    $('strataLocal').innerHTML = '<div class="notice">本机没有找到 Strata 安装</div>';
  } else {
    const st = sl.state || {};
    const installed = sl.installedModels || [];
    const serving = st.serving || {};
    let html = `<div class="kv-grid" style="margin-bottom:10px">
      <div class="item"><div class="k">安装目录</div><div class="v" style="font-size:12px">${esc(sl.installDir || '—')}</div></div>
      <div class="item"><div class="k">引导完成</div><div class="v">${st.setup && st.setup.complete ? '<span class="tag ok">是</span>' : '<span class="tag warn">否</span>'}</div></div>
      <div class="item"><div class="k">当前模型</div><div class="v">${esc(st.current || '—')}</div></div>
      <div class="item"><div class="k">已加载</div><div class="v">${esc(st.loaded || '—')}</div></div>
      <div class="item"><div class="k">下载目录</div><div class="v" style="font-size:12px">${esc((sl.host && sl.host.downloadDirectory) || '—')}</div></div>
      <div class="item"><div class="k">API Key</div><div class="v">${serving.apiKey ? '<span class="tag ok">已设置</span>' : '<span class="tag">未设置</span>'}</div></div>
      <div class="item"><div class="k">局域网共享</div><div class="v">${serving.otherDevices ? '开' : '关'}</div></div>
      <div class="item"><div class="k">暂停服务</div><div class="v">${serving.pauseServing ? '是' : '否'}</div></div>
    </div>`;
    if (installed.length) {
      html += `<table><thead><tr><th>已安装模型</th><th>详情</th></tr></thead><tbody>${installed.map((m) => `<tr><td>${esc(m.id)}</td><td class="wrap muted small mono">${esc(JSON.stringify(m).slice(0, 200))}</td></tr>`).join('')}</tbody></table>`;
    } else {
      html += '<div class="notice">Strata 里还没有安装模型（state.installed 为空）</div>';
    }
    for (const dir of (sl.dirs || [])) {
      if (!dir.exists) continue;
      html += `<div class="muted small" style="margin-top:8px">${esc(dir.dir)}：${dir.entries.length ? dir.entries.map((e) => esc(e.name) + (e.size ? ` (${fmtBytes(e.size)})` : '')).join(' · ') : '空'}</div>`;
    }
    $('strataLocal').innerHTML = html;
  }
}

/* ================================================================== */
/* deploy tab                                                          */
/* ================================================================== */

const IMPORTANT_ARGS = /^(-m|--model|-c|--ctx-size|-ngl|--n-gpu-layers|-t|--threads|--port|--host|--api-key|-b|--batch-size|-fa|--flash-attn|--parallel|-np|--slots|--reasoning|--jinja|--chat-template|--temp|--gpu-layers|--device|--split-mode|--cache-type-k|--cache-type-v|--mmproj|--alias|--no-mmap|--mlock|--profile|--serve|--telemetry)/;

function renderDeploy() {
  const sys = S.sys;

  // processes
  if (!sys) {
    $('procBody').innerHTML = '<div class="notice">读取中…</div>';
  } else if (!sys.processes || !sys.processes.length) {
    $('procBody').innerHTML = '<div class="notice">没有发现 llama.cpp / Strata / Ollama 相关进程</div>';
  } else {
    $('procBody').innerHTML = sys.processes.map((p) => {
      const args = splitArgs(p.cmd || '');
      const chips = args.map((a) => {
        const key = a.split('=')[0];
        const cls = IMPORTANT_ARGS.test(key) ? 'imp' : (a.startsWith('-') ? 'key' : '');
        return `<span class="arg ${cls}">${esc(a)}</span>`;
      }).join('');
      return `<div class="proc">
        <div class="proc-head">
          <span class="proc-name">${esc(p.name)}</span>
          <span class="tag accent">PID ${esc(p.pid)}</span>
          <span class="tag">${fmtBytes((p.memMb || 0) * 1048576)}</span>
        </div>
        <div class="args">${chips || '<span class="muted small">（无命令行）</span>'}</div>
      </div>`;
    }).join('');
  }

  // endpoint probe
  const ep = S.endpoints || {};
  const paths = Object.keys(ep).sort((a, b) => a.localeCompare(b));
  if (!paths.length) {
    $('endpointBody').innerHTML = '<div class="notice">未探测</div>';
  } else {
    const rows = paths.map((p) => {
      const r = ep[p];
      const st = r.ok ? '<span class="tag ok">200</span>' : (r.status ? `<span class="tag bad">${r.status}</span>` : '<span class="tag bad">无响应</span>');
      const bytes = r.bytes ? fmtBytes(r.bytes) : '—';
      return `<tr>
        <td class="mono">${esc(p)}</td>
        <td>${st}</td>
        <td class="num">${r.ms} ms</td>
        <td class="num">${bytes}</td>
        <td>${r.ok ? '<span class="tag accent">可用</span>' : '<span class="muted">不可用</span>'}</td>
      </tr>`;
    }).join('');
    $('endpointBody').innerHTML = `<div class="muted small" style="margin-bottom:8px">目标：${esc(baseUrl())}</div>
      <table><thead><tr><th>路径</th><th>状态</th><th class="num">耗时</th><th class="num">大小</th><th>结果</th></tr></thead><tbody>${rows}</tbody></table>`;
  }

  // host
  if (!sys) {
    $('hostBody').innerHTML = '<div class="notice">读取中…</div>';
    $('diskBody').innerHTML = '';
  } else {
    $('hostBody').innerHTML = `<div class="kv-grid">
      <div class="item"><div class="k">主机名</div><div class="v">${esc(sys.host)}</div></div>
      <div class="item"><div class="k">系统</div><div class="v">${esc(sys.platform)} ${esc(sys.release)} (${esc(sys.arch)})</div></div>
      <div class="item"><div class="k">开机时长</div><div class="v">${fmtUptime(sys.uptime)}</div></div>
      <div class="item"><div class="k">CPU</div><div class="v" style="font-size:12.5px">${esc(sys.cpu.model)}</div></div>
      <div class="item"><div class="k">逻辑核心</div><div class="v">${sys.cpu.cores}</div></div>
      <div class="item"><div class="k">内存</div><div class="v">${fmtBytes(sys.mem.used)} / ${fmtBytes(sys.mem.total)}</div></div>
      <div class="item"><div class="k">Node</div><div class="v">${esc(sys.node)}</div></div>
      <div class="item"><div class="k">GPU</div><div class="v" style="font-size:12.5px">${esc((sys.gpus || []).map((g) => g.name).join(' / ') || '—')}</div></div>
    </div>`;
    $('diskBody').innerHTML = (sys.disks || []).map((d) => {
      const p = pct(d.used, d.total);
      return `<div class="dev">
        <div class="dev-head"><span class="dev-name">${esc(d.drive)}</span><span class="muted small">${fmtBytes(d.used)} / ${fmtBytes(d.total)} · 可用 ${fmtBytes(d.free)}</span></div>
        ${barHtml(p, 'big')}
      </div>`;
    }).join('') || '<div class="notice">无磁盘信息</div>';
  }
}

function splitArgs(cmd) {
  const out = [];
  let cur = '', quote = null;
  for (const ch of String(cmd || '')) {
    if (quote) { if (ch === quote) quote = null; else cur += ch; continue; }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (/\s/.test(ch)) { if (cur) { out.push(cur); cur = ''; } continue; }
    cur += ch;
  }
  if (cur) out.push(cur);
  return out;
}

/* ================================================================== */
/* raw tab                                                             */
/* ================================================================== */

function renderRaw() {
  const ep = S.endpoints || {};
  const paths = Object.keys(ep).sort((a, b) => a.localeCompare(b));
  if (!paths.length) { $('rawBody').innerHTML = '<div class="notice">暂无数据</div>'; return; }
  $('rawBody').innerHTML = paths.map((p) => {
    const r = ep[p];
    const body = r.json ? JSON.stringify(r.json, null, 2) : (r.text || r.error || '');
    const st = r.ok ? `<span class="tag ok">${r.status}</span>` : `<span class="tag bad">${r.status || '无响应'}</span>`;
    return `<details class="raw">
      <summary><span class="path">${esc(p)}</span>${st}<span class="muted small">${r.ms} ms · ${fmtBytes(r.bytes || 0)}</span></summary>
      <pre>${esc(body.slice(0, 200000))}</pre>
    </details>`;
  }).join('');
}

/* ================================================================== */
/* chat                                                                */
/* ================================================================== */

function renderChatModels() {
  const sel = $('chatModel');
  const ep = S.endpoints;
  const data = (ep['/v1/models'] && ep['/v1/models'].json && ep['/v1/models'].json.data) || [];
  let ids = data.map((m) => m.id);
  if (!ids.length && S.data && S.data.model && S.data.model.id) ids = [S.data.model.id];
  if (!ids.length) ids = [''];
  const cur = S.chat.model && ids.includes(S.chat.model) ? S.chat.model : ids[0];
  S.chat.model = cur;
  S.chat.modelList = ids;
  sel.innerHTML = ids.map((id) => `<option value="${esc(id)}" ${id === cur ? 'selected' : ''}>${esc(id || '（默认）')}</option>`).join('');
}

function mdToHtml(src) {
  let html = '';
  let last = 0;
  const re = /```([^\n`]*)\n?([\s\S]*?)```/g;
  let m;
  while ((m = re.exec(src))) {
    html += inlineMd(esc(src.slice(last, m.index)));
    html += `<pre><code>${esc(m[2].replace(/\n$/, ''))}</code></pre>`;
    last = re.lastIndex;
  }
  html += inlineMd(esc(src.slice(last)));
  return html;
}

function inlineMd(t) {
  return t
    .replace(/`([^`\n]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
    .replace(/^#{1,4} (.*)$/gm, '<b>$1</b>');
}

function addMsgDom(msg) {
  const log = $('chatLog');
  const empty = $('chatEmpty');
  if (empty) empty.remove();
  const el = document.createElement('div');
  el.className = 'msg ' + msg.role + (msg.error ? ' err' : '');
  el.innerHTML = `<div class="avatar">${msg.role === 'user' ? '你' : 'AI'}</div>
    <div class="body">
      <div class="meta">${msg.role === 'user' ? '你' : '助手'}</div>
      <div class="content"></div>
      <div class="foot"></div>
    </div>`;
  msg.el = el;
  msg.contentEl = el.querySelector('.content');
  msg.footEl = el.querySelector('.foot');
  log.appendChild(el);
  log.scrollTop = log.scrollHeight;
  return el;
}

function paintMsg(msg) {
  if (!msg.contentEl) return;
  let html = '';
  if (msg.reasoning) html += `<div class="reasoning">${esc(msg.reasoning)}</div>`;
  html += mdToHtml(msg.content || '');
  if (msg.pending && !msg.content) html += '<span class="muted">…</span>';
  msg.contentEl.innerHTML = html;
  if (msg.foot) msg.footEl.textContent = msg.foot;
  const log = $('chatLog');
  log.scrollTop = log.scrollHeight;
}

function buildMessages() {
  const out = [];
  const sys = $('chatSystem').value.trim();
  if (sys) out.push({ role: 'system', content: sys });
  for (const m of S.chat.messages) {
    if (m.error || m.pending) continue;
    if (!m.content) continue;
    out.push({ role: m.role, content: m.content });
  }
  return out;
}

async function sendChat() {
  if (S.chat.streaming) return;
  const input = $('chatInput');
  const text = input.value.trim();
  if (!text) return;
  input.value = '';

  const userMsg = { role: 'user', content: text };
  S.chat.messages.push(userMsg);
  addMsgDom(userMsg);
  paintMsg(userMsg);

  const asst = { role: 'assistant', content: '', reasoning: '', pending: true };
  S.chat.messages.push(asst);
  addMsgDom(asst);
  paintMsg(asst);

  const body = {
    model: S.chat.model || '',
    messages: buildMessages(),
    temperature: Number($('chatTemp').value),
    top_p: Number($('chatTopP').value),
    stream: $('chatStream').checked,
  };
  const maxTok = Number($('chatMaxTokens').value);
  if (maxTok > 0) body.max_tokens = maxTok;
  if (body.stream) body.stream_options = { include_usage: true };

  S.chat.streaming = true;
  S.chat.abort = new AbortController();
  $('btnSend').classList.add('hidden');
  $('btnStop').classList.remove('hidden');

  const t0 = performance.now();
  let usage = null;

  try {
    const res = await fetch(proxyUrl('/v1/chat/completions'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: S.chat.abort.signal,
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`HTTP ${res.status} ${errText.slice(0, 500)}`);
    }

    if (!body.stream) {
      const j = await res.json();
      const ch = j.choices && j.choices[0];
      asst.content = (ch && ch.message && ch.message.content) || '';
      if (ch && ch.message && ch.message.reasoning_content) asst.reasoning = ch.message.reasoning_content;
      usage = j.usage || null;
    } else {
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line.startsWith('data:')) continue;
          const payload = line.slice(5).trim();
          if (!payload || payload === '[DONE]') continue;
          let j;
          try { j = JSON.parse(payload); } catch { continue; }
          if (j.usage) usage = j.usage;
          const ch = j.choices && j.choices[0];
          if (!ch) continue;
          const delta = ch.delta || {};
          if (delta.content) asst.content += delta.content;
          if (delta.reasoning_content) asst.reasoning += delta.reasoning_content;
          else if (delta.reasoning) asst.reasoning += delta.reasoning;
          asst.pending = true;
          paintMsg(asst);
        }
      }
    }

    asst.pending = false;
    const elapsed = (performance.now() - t0) / 1000;
    const outTok = usage && usage.completion_tokens ? usage.completion_tokens : null;
    const inTok = usage && usage.prompt_tokens ? usage.prompt_tokens : null;
    const speed = outTok && elapsed ? outTok / elapsed : null;
    const parts = [];
    if (inTok) parts.push(`输入 ${inTok} tok`);
    if (outTok) parts.push(`输出 ${outTok} tok`);
    parts.push(`${elapsed.toFixed(2)} s`);
    if (speed) parts.push(`${speed.toFixed(1)} tok/s`);
    asst.foot = parts.join(' · ');
    S.chat.lastStats = { inTok, outTok, elapsed, speed, model: body.model };
    paintMsg(asst);
    renderChatStats();
  } catch (e) {
    asst.pending = false;
    if (String(e && e.name) === 'AbortError') {
      asst.foot = '已停止';
    } else {
      asst.error = true;
      asst.content = asst.content || '';
      asst.foot = '请求失败：' + String(e.message || e);
      asst.el.classList.add('err');
    }
    paintMsg(asst);
  } finally {
    S.chat.streaming = false;
    S.chat.abort = null;
    $('btnSend').classList.remove('hidden');
    $('btnStop').classList.add('hidden');
  }
}

function renderChatStats() {
  const st = S.chat.lastStats;
  const box = $('chatStats');
  if (!st) { box.innerHTML = '<div class="notice">还没有请求</div>'; return; }
  const rows = [
    ['模型', esc(st.model || '—')],
    ['输入 tokens', st.inTok ? fmtNum(st.inTok) : '—'],
    ['输出 tokens', st.outTok ? fmtNum(st.outTok) : '—'],
    ['总耗时', st.elapsed.toFixed(2) + ' s'],
    ['速度', st.speed ? st.speed.toFixed(1) + ' tok/s' : '—'],
    ['消息数', String(S.chat.messages.length)],
  ];
  box.innerHTML = rows.map(([k, v]) => `<div class="k">${k}</div><div class="v">${v}</div>`).join('');
}

/* ================================================================== */
/* scan                                                                */
/* ================================================================== */

async function doScan(autoConnect = false) {
  const bar = $('scanBar');
  bar.classList.remove('hidden');
  bar.innerHTML = '<span class="muted">正在扫描本机端口…</span>';
  let res = null;
  try { res = await (await fetch('/api/scan')).json(); } catch { res = null; }
  if (!res || !res.found || !res.found.length) {
    bar.innerHTML = `<span class="muted">扫描了 ${res ? res.scanned.length : 0} 个常见端口，没有发现本地 LLM 服务</span>`;
    return;
  }
  bar.innerHTML = `<span class="muted">发现 ${res.found.length} 个服务（${res.ms} ms）：</span>` + res.found.map((f, i) =>
    `<span class="scan-chip" data-url="${esc(f.url)}"><b>${esc(f.label)}</b><span class="kind">${esc(f.url)}${f.model ? ' · ' + esc(f.model) : ''}</span></span>`
  ).join('');
  bar.querySelectorAll('.scan-chip').forEach((chip) => {
    chip.addEventListener('click', () => connectTo(chip.dataset.url));
  });
  if (autoConnect) connectTo(res.found[0].url);
}

async function connectTo(url) {
  S.endpoint = url.replace(/\/+$/, '');
  $('endpoint').value = S.endpoint;
  localStorage.setItem('ld.endpoint', S.endpoint);
  await poll(true);
  startPolling();
  refreshSystem();
  refreshStrataLocal();
  refreshModelFiles();
}

/* ================================================================== */
/* init                                                                */
/* ================================================================== */

function init() {
  $('endpoint').value = S.endpoint;
  $('apikey').value = S.apiKey;
  $('chatStream').checked = true;

  $('endpoint').addEventListener('change', () => {
    S.endpoint = $('endpoint').value.trim();
    localStorage.setItem('ld.endpoint', S.endpoint);
    poll(true);
  });
  $('apikey').addEventListener('change', () => {
    S.apiKey = $('apikey').value.trim();
    localStorage.setItem('ld.apikey', S.apiKey);
    poll(true);
  });
  $('btnConnect').addEventListener('click', () => connectTo($('endpoint').value.trim() || S.endpoint));
  $('btnScan').addEventListener('click', () => doScan(false));
  $('interval').addEventListener('change', () => {
    S.polling = Number($('interval').value);
    startPolling();
  });

  document.querySelectorAll('.tab').forEach((b) => b.addEventListener('click', () => switchTab(b.dataset.tab)));

  $('btnRefreshSys').addEventListener('click', () => { refreshSystem(); poll(true); });
  $('btnModelScan').addEventListener('click', () => refreshModelFiles($('modelDirInput').value.trim() || undefined));
  $('btnCopyRaw').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText($('rawBody').innerText); $('btnCopyRaw').textContent = '已复制'; setTimeout(() => $('btnCopyRaw').textContent = '复制全部', 1200); } catch { /* noop */ }
  });

  // chat
  $('chatModel').addEventListener('change', () => { S.chat.model = $('chatModel').value; });
  $('chatTemp').addEventListener('input', () => { $('tempVal').textContent = $('chatTemp').value; });
  $('chatTopP').addEventListener('input', () => { $('topPVal').textContent = $('chatTopP').value; });
  $('btnSend').addEventListener('click', sendChat);
  $('btnStop').addEventListener('click', () => { if (S.chat.abort) S.chat.abort.abort(); });
  $('btnClear').addEventListener('click', () => {
    S.chat.messages = [];
    $('chatLog').innerHTML = '<div class="chat-empty" id="chatEmpty">发条消息试试。所有请求都走本地 <code>/v1/chat/completions</code>。</div>';
    S.chat.lastStats = null;
    renderChatStats();
  });
  $('chatInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendChat(); }
  });
  $('chatInput').addEventListener('input', () => {
    const t = $('chatInput');
    t.style.height = 'auto';
    t.style.height = Math.min(t.scrollHeight, 200) + 'px';
  });

  renderChatStats();

  // initial
  (async () => {
    await poll(true);
    refreshSystem();
    refreshStrataLocal();
    refreshModelFiles();
    startPolling();
    if (!S.connected) {
      await doScan(true);
    }
    setInterval(() => { if (!document.hidden) refreshSystem(); }, 15000);
  })();
}

document.addEventListener('DOMContentLoaded', init);
