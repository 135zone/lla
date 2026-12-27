#!/usr/bin/env node
'use strict';
/**
 * LocalDeck — local LLM deployment console for llama.cpp server + Strata.
 * Zero dependencies. Node >= 18.
 *
 *   node server.js            -> http://127.0.0.1:8790
 *   PORT=9000 node server.js
 */

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFile } = require('child_process');

const PORT = Number(process.env.PORT || 8790);
const HOST = process.env.HOST || '127.0.0.1';
const PUBLIC_DIR = path.join(__dirname, 'public');
const VERSION = '1.0.0';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

/* ------------------------------------------------------------------ */
/* small helpers                                                       */
/* ------------------------------------------------------------------ */

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function httpGet(target, opts = {}) {
  return new Promise((resolve) => {
    let u;
    try { u = new URL(target); } catch { return resolve({ ok: false, error: 'bad url' }); }
    const mod = u.protocol === 'https:' ? https : http;
    const started = Date.now();
    const req = mod.request(u, {
      method: opts.method || 'GET',
      headers: opts.headers || {},
      timeout: opts.timeout || 5000,
    }, (res) => {
      const chunks = [];
      let size = 0;
      res.on('data', (c) => {
        size += c.length;
        if (size <= (opts.maxBytes || 8 * 1024 * 1024)) chunks.push(c);
      });
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* not json */ }
        resolve({ ok: true, status: res.statusCode, headers: res.headers, text, json, ms: Date.now() - started, bytes: size });
      });
    });
    req.on('timeout', () => { req.destroy(new Error('timeout')); });
    req.on('error', (e) => resolve({ ok: false, error: String(e && e.message || e), ms: Date.now() - started }));
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

function psJson(script, timeout = 9000) {
  return new Promise((resolve) => {
    const enc = Buffer.from(script, 'utf16le').toString('base64');
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', enc],
      { timeout, maxBuffer: 16 * 1024 * 1024, windowsHide: true },
      (err, stdout) => {
        if (err) return resolve(null);
        const t = String(stdout || '').trim();
        if (!t) return resolve(null);
        try { resolve(JSON.parse(t)); } catch { resolve(null); }
      });
  });
}

/* ------------------------------------------------------------------ */
/* system info (host, gpu, processes, disks)                           */
/* ------------------------------------------------------------------ */

const cache = { gpu: { at: 0, v: null }, proc: { at: 0, v: null }, disk: { at: 0, v: null }, models: { at: 0, sig: '', v: null } };

async function getGpu() {
  if (Date.now() - cache.gpu.at < 30000) return cache.gpu.v;
  // try nvidia-smi first (richer data), then CIM
  const out = await new Promise((resolve) => {
    execFile('nvidia-smi', ['--query-gpu=index,name,memory.used,memory.total,utilization.gpu,temperature.gpu,power.draw', '--format=csv,noheader,nounits'],
      { timeout: 4000, windowsHide: true }, (err, stdout) => {
        if (err) return resolve(null);
        const rows = String(stdout).trim().split(/\r?\n/).filter(Boolean).map((line) => {
          const p = line.split(',').map((s) => s.trim());
          return {
            index: Number(p[0]) || 0, name: p[1] || 'NVIDIA GPU',
            memUsed: Number(p[2]) * 1024 * 1024, memTotal: Number(p[3]) * 1024 * 1024,
            util: Number(p[4]), temp: Number(p[5]), power: Number(p[6]), source: 'nvidia-smi',
          };
        });
        resolve(rows);
      });
  });
  if (out && out.length) { cache.gpu = { at: Date.now(), v: out }; return out; }

  const raw = await psJson(
    "[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-CimInstance Win32_VideoController | Select-Object Name,AdapterRAM,DriverVersion | ConvertTo-Json -Compress",
    8000
  );
  let list = raw ? (Array.isArray(raw) ? raw : [raw]) : [];
  list = list.filter((g) => !/OrayIdd|IddDriver|Basic Display|Virtual|Parsec|Remote Display/i.test(String(g.Name || '')));
  list = list.map((g, i) => ({
    index: i, name: g.Name || 'GPU',
    memUsed: null, memTotal: g.AdapterRAM || null,
    util: null, temp: null, power: null, driver: g.DriverVersion || null, source: 'cim',
  }));
  cache.gpu = { at: Date.now(), v: list };
  return list;
}

async function getProcesses() {
  if (Date.now() - cache.proc.at < 6000) return cache.proc.v;
  const raw = await psJson(
    "[Console]::OutputEncoding=[Text.Encoding]::UTF8; " +
    "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.Name -notmatch '^(powershell|pwsh|cmd|conhost|WindowsTerminal)\\.exe$' -and $_.CommandLine -match '(?i)(llama|strata|ollama|kobold|lm.?studio|vllm|sglang|text-generation|llamacpp)' } | " +
    "Select-Object ProcessId,Name,CommandLine,WorkingSetSize | ConvertTo-Json -Compress",
    9000
  );
  let list = raw ? (Array.isArray(raw) ? raw : [raw]) : [];
  list = list.map((p) => ({
    pid: p.ProcessId, name: p.Name, cmd: p.CommandLine || '', memMb: Math.round((p.WorkingSetSize || 0) / 1048576),
  }));
  cache.proc = { at: Date.now(), v: list };
  return list;
}

function getDisks() {
  if (Date.now() - cache.disk.at < 15000) return cache.disk.v;
  const out = [];
  for (const letter of 'CDEFGHIJKLMNOPQRSTUVWXYZ') {
    const root = letter + ':\\';
    try {
      if (!fs.existsSync(root)) continue;
      const st = fs.statfsSync(root);
      const total = st.blocks * st.bsize;
      const free = st.bavail * st.bsize;
      out.push({ drive: letter + ':', total, free, used: total - free });
    } catch { /* skip */ }
  }
  cache.disk = { at: Date.now(), v: out };
  return out;
}

async function getSystem() {
  const cpus = os.cpus();
  const memTotal = os.totalmem();
  const memFree = os.freemem();
  const [gpus, procs] = await Promise.all([getGpu(), getProcesses()]);
  return {
    host: os.hostname(),
    platform: os.platform(),
    release: os.release(),
    arch: os.arch(),
    uptime: Math.round(os.uptime()),
    node: process.version,
    cpu: {
      model: (cpus[0] && cpus[0].model) || 'unknown',
      cores: cpus.length,
      speedMhz: (cpus[0] && cpus[0].speed) || null,
      load1: os.loadavg()[0],
    },
    mem: { total: memTotal, free: memFree, used: memTotal - memFree },
    gpus: gpus || [],
    processes: procs || [],
    disks: getDisks(),
    scanTime: new Date().toISOString(),
  };
}

/* ------------------------------------------------------------------ */
/* port scan                                                           */
/* ------------------------------------------------------------------ */

const SCAN_PORTS = [8080, 8081, 8082, 8090, 8095, 8000, 8001, 8002, 1234, 11434, 5000, 5001, 3000, 7860, 8888, 9997, 9000, 7000];

async function classifyPort(port) {
  const base = `http://127.0.0.1:${port}`;
  const [props, status, models, tags] = await Promise.all([
    httpGet(base + '/props', { timeout: 900, maxBytes: 256 * 1024 }),
    httpGet(base + '/v1/status', { timeout: 900, maxBytes: 256 * 1024 }),
    httpGet(base + '/v1/models', { timeout: 900, maxBytes: 256 * 1024 }),
    httpGet(base + '/api/tags', { timeout: 900, maxBytes: 256 * 1024 }),
  ]);
  const alive = props.ok || status.ok || models.ok || tags.ok;
  if (!alive) return null;
  let kind = null, label = null, model = null;

  if (status.ok && status.json && status.json.service === 'strata') {
    kind = 'strata'; label = 'Strata'; model = status.json.model || null;
  } else if (props.ok && props.json && (props.json.model_path || props.json.default_generation_settings || props.json.build_info)) {
    kind = 'llamacpp'; label = 'llama.cpp'; model = props.json.model_alias || (props.json.model_path ? path.basename(props.json.model_path) : null);
  } else if (tags.ok && tags.json && Array.isArray(tags.json.models)) {
    kind = 'ollama'; label = 'Ollama';
  } else if (models.ok && models.json && Array.isArray(models.json.data)) {
    kind = 'openai'; label = 'OpenAI 兼容'; model = models.json.data[0] && models.json.data[0].id;
  } else if (props.ok) {
    kind = 'llamacpp'; label = 'llama.cpp';
  }
  if (!kind) return null;
  return { port, url: base, kind, label, model };
}

async function scanPorts() {
  const results = await Promise.all(SCAN_PORTS.map((p) => classifyPort(p).catch(() => null)));
  return results.filter(Boolean);
}

/* ------------------------------------------------------------------ */
/* Strata local state (works even when the server is not running)      */
/* ------------------------------------------------------------------ */

function safeReadJson(p) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; }
}

function dirBrief(dir, maxEntries = 60) {
  const out = { dir, exists: false, entries: [], totalSize: 0 };
  try {
    const st = fs.statSync(dir);
    if (!st.isDirectory()) return out;
    out.exists = true;
    const names = fs.readdirSync(dir);
    for (const name of names.slice(0, maxEntries)) {
      try {
        const s = fs.statSync(path.join(dir, name));
        out.entries.push({ name, isDir: s.isDirectory(), size: s.isDirectory() ? null : s.size, mtime: s.mtimeMs });
      } catch { /* skip */ }
    }
  } catch { /* not exists */ }
  return out;
}

function getStrata() {
  const home = os.homedir();
  const dataDir = path.join(home, '.strata', 'data');
  const state = safeReadJson(path.join(dataDir, 'state.json'));
  const host = safeReadJson(path.join(dataDir, 'native-host.json'));
  const installRoots = [
    path.join(process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'Programs', 'Strata'),
  ];
  const installDir = installRoots.find((d) => fs.existsSync(d)) || null;
  const modelDirs = [];
  if (host && host.downloadDirectory) modelDirs.push(host.downloadDirectory);
  modelDirs.push(path.join(home, '.strata', 'models'));
  const dirs = modelDirs.map((d) => dirBrief(d));
  const installed = (state && state.installed) || {};
  return {
    installed: installDir !== null,
    installDir,
    dataDir: fs.existsSync(dataDir) ? dataDir : null,
    state,
    host,
    dirs,
    installedModels: Object.keys(installed).map((k) => ({ id: k, ...(typeof installed[k] === 'object' ? installed[k] : { value: installed[k] }) })),
  };
}

/* ------------------------------------------------------------------ */
/* model files on disk                                                 */
/* ------------------------------------------------------------------ */

function collectScanDirs() {
  const home = os.homedir();
  const dirs = new Set();
  const strata = getStrata();
  if (strata.host && strata.host.downloadDirectory) dirs.add(strata.host.downloadDirectory);
  dirs.add(path.join(home, '.strata', 'models'));
  dirs.add(path.join(home, '.cache', 'llama.cpp'));
  dirs.add(path.join(home, '.lmstudio', 'models'));
  dirs.add(path.join(home, 'models'));
  for (const d of ['D:\\models', 'D:\\llm', 'D:\\ai', 'D:\\az\\xiazai\\models', 'E:\\models']) dirs.add(d);
  return [...dirs].filter((d) => { try { return fs.existsSync(d); } catch { return false; } });
}

function walkModels(root, depth, out, limit) {
  if (out.length >= limit || depth < 0) return;
  let entries;
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    if (out.length >= limit) return;
    if (e.name.startsWith('.') || e.name === 'node_modules' || e.name === '$RECYCLE.BIN' || e.name === 'System Volume Information') continue;
    const full = path.join(root, e.name);
    if (e.isDirectory()) {
      walkModels(full, depth - 1, out, limit);
    } else if (/\.(gguf|ggml|bin|safetensors)$/i.test(e.name)) {
      try {
        const s = fs.statSync(full);
        out.push({ name: e.name, path: full, size: s.size, mtime: s.mtimeMs, kind: /\.gguf$/i.test(e.name) ? 'gguf' : /\.safetensors$/i.test(e.name) ? 'safetensors' : 'bin' });
      } catch { /* skip */ }
    }
  }
}

function getModelFiles(extraDir) {
  const dirs = collectScanDirs();
  if (extraDir) dirs.push(extraDir);
  const sig = dirs.join('|');
  if (cache.models.sig === sig && Date.now() - cache.models.at < 30000) return cache.models.v;
  const files = [];
  for (const d of dirs) walkModels(d, 3, files, 400);
  files.sort((a, b) => b.size - a.size);
  const v = { dirs, files, scannedAt: new Date().toISOString() };
  cache.models = { at: Date.now(), sig, v };
  return v;
}

/* ------------------------------------------------------------------ */
/* proxy                                                               */
/* ------------------------------------------------------------------ */

function handleProxy(req, res, u) {
  const base = u.searchParams.get('base');
  const p = u.searchParams.get('path') || '/';
  const key = u.searchParams.get('key') || req.headers['x-api-key'] || '';
  if (!base) return sendJson(res, 400, { error: 'missing base' });

  let target;
  try {
    const baseUrl = new URL(base);
    target = new URL(p, baseUrl.origin + '/');
  } catch { return sendJson(res, 400, { error: 'bad base/path' }); }

  const headers = { 'User-Agent': 'LocalDeck/' + VERSION, 'Accept': req.headers['accept'] || '*/*' };
  if (req.headers['content-type']) headers['Content-Type'] = req.headers['content-type'];
  if (key) headers['Authorization'] = 'Bearer ' + key;

  const mod = target.protocol === 'https:' ? https : http;
  const up = mod.request(target, { method: req.method, headers }, (ur) => {
    res.writeHead(ur.statusCode || 502, {
      'Content-Type': ur.headers['content-type'] || 'application/octet-stream',
      'Cache-Control': 'no-store',
      'X-LocalDeck-Upstream': String(ur.statusCode || 0),
    });
    ur.pipe(res);
  });

  up.setTimeout(0);
  up.on('error', (e) => {
    if (!res.headersSent) sendJson(res, 502, { error: 'upstream unreachable', detail: String(e.message || e) });
    else res.end();
  });
  res.on('close', () => { if (!res.writableEnded) { try { up.destroy(); } catch { /* noop */ } } });

  if (req.method === 'GET' || req.method === 'HEAD') {
    up.end();
  } else {
    let size = 0;
    req.on('data', (c) => { size += c.length; if (size > 32 * 1024 * 1024) { up.destroy(); } else up.write(c); });
    req.on('end', () => up.end());
  }
}

/* ------------------------------------------------------------------ */
/* static files                                                        */
/* ------------------------------------------------------------------ */

function serveStatic(req, res, pathname) {
  let rel = decodeURIComponent(pathname === '/' ? '/index.html' : pathname);
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR)) { res.writeHead(403); return res.end('forbidden'); }
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('not found'); }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Content-Length': buf.length,
      'Cache-Control': 'no-cache',
    });
    res.end(buf);
  });
}

/* ------------------------------------------------------------------ */
/* router                                                              */
/* ------------------------------------------------------------------ */

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
  const p = u.pathname;

  try {
    if (p === '/api/health') return sendJson(res, 200, { ok: true, version: VERSION, pid: process.pid });

    if (p === '/api/proxy') return handleProxy(req, res, u);

    if (p === '/api/scan') {
      const t0 = Date.now();
      const found = await scanPorts();
      return sendJson(res, 200, { found, ms: Date.now() - t0, scanned: SCAN_PORTS });
    }

    if (p === '/api/system') return sendJson(res, 200, await getSystem());

    if (p === '/api/strata') return sendJson(res, 200, getStrata());

    if (p === '/api/models-files') {
      const dir = u.searchParams.get('dir') || null;
      return sendJson(res, 200, getModelFiles(dir));
    }

    if (p === '/api/version') return sendJson(res, 200, { version: VERSION });

    if (p.startsWith('/api/')) return sendJson(res, 404, { error: 'unknown endpoint' });

    return serveStatic(req, res, p);
  } catch (e) {
    if (!res.headersSent) sendJson(res, 500, { error: String(e && e.stack || e) });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`LocalDeck v${VERSION} → http://${HOST}:${PORT}`);
  console.log('  llama.cpp:  llama-server -m model.gguf --port 8080');
  console.log('  Strata:     strata serve --port 8080');
});
