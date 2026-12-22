/**
 * Kiana-DSHphone —— 给「DSH 手机端」提供稳定、免扫码接口的 DSH 插件。
 *
 * 为什么需要它：
 *   - DSH 的登录令牌每次启动随机生成、不落盘，重启后手机就得重新扫码；
 *   - DSH 自己的接口是内部 RPC（typert gateway），协议重、变化快，手机端不该直接实现它。
 *
 * 本插件跑在 DSH Host 进程里，直接调用 ctx.sessionController / ctx.modelController /
 * ctx.agentPresets 这些内部服务，对外只暴露一组固定的 JSON 接口，鉴权用一把
 * 存在硬盘上的长期「设备钥匙」。电脑重启、令牌轮换，手机都不用重新配对。
 *
 * 接口（全部需要 X-Dsh-Key 请求头或 ?key=）：
 *   GET  /m/ping
 *   GET  /m/sessions
 *   POST /m/sessions                       { cwd, agentPreset?, provider?, model?, reasoningEffort? }
 *   GET  /m/sessions/:id/events?maxMessages=&beforeSeq=&throughSeq=
 *   POST /m/sessions/:id/prompt            { text, mode?: 'queue' | 'steer' }
 *   POST /m/sessions/:id/cancel
 *   GET  /m/state?id=
 *   GET  /m/agents
 *   GET  /m/models
 *   GET  /m/dirs?path=
 *   GET  /m/pair                           仅本机可开，显示设备钥匙与局域网地址
 *
 * DSH 自身 Web 服务内的同源接口（供设置页卡片读取，不暴露给公网 8788）：
 *   GET  /kiana-dshphone/pair               返回内网地址、穿透地址、端口、钥匙与二维码 SVG
 */
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import QRCode from 'qrcode';

export const name = 'kiana-dshphone';
export const inject = ['webServer'];

const VERSION = 2;
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

function normalizeConfig(raw) {
  const cfg = raw ?? {};
  const port = Number.parseInt(String(cfg.port ?? 8788), 10);
  return {
    enabled: cfg.enabled !== false,
    host: typeof cfg.host === 'string' && cfg.host.length > 0 ? cfg.host : '0.0.0.0',
    port: Number.isInteger(port) && port > 0 && port < 65536 ? port : 8788,
    // 钥匙目录沿用旧名 dsh-mobile，避免改名后已配对手机钥匙失效。
    keyFile: typeof cfg.keyFile === 'string' && cfg.keyFile.length > 0
      ? cfg.keyFile
      : path.join(os.homedir(), '.dsh', 'dsh-mobile', 'device-key'),
    tunnelHost: typeof cfg.tunnelHost === 'string' ? cfg.tunnelHost.trim() : ''
  };
}

function loadOrCreateKey(file) {
  try {
    const existing = fs.readFileSync(file, 'utf8').trim();
    if (existing.length >= 16) return existing;
  } catch {
    /* 文件不存在，下面创建 */
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const key = randomBytes(24).toString('hex');
  fs.writeFileSync(file, `${key}\n`, { mode: 0o600 });
  return key;
}

function isLoopback(req) {
  return LOOPBACK.has(req.socket?.remoteAddress ?? '');
}

function checkKey(req, url, key) {
  const provided = req.headers['x-dsh-key'] ?? url.searchParams.get('key') ?? '';
  const a = Buffer.from(String(provided));
  const b = Buffer.from(key);
  if (a.length !== b.length || a.length === 0) return false;
  return timingSafeEqual(a, b);
}

function sendJson(res, status, value) {
  if (res.writableEnded) return;
  const body = JSON.stringify(value);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body)
  });
  res.end(body);
}

function sendHtml(res, status, html) {
  if (res.writableEnded) return;
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
  res.end(html);
}

function readBody(req, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(Object.assign(new Error('请求体过大'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(Object.assign(new Error('请求体不是合法 JSON'), { statusCode: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function errorPayload(error) {
  const code = error && typeof error === 'object' ? error.code : undefined;
  if (typeof code === 'string' && code.includes('/')) {
    return {
      status: 400,
      body: { ok: false, error: { code, message: error.message ?? String(error), details: error.details } }
    };
  }
  const status = Number.isInteger(error?.statusCode) ? error.statusCode : 500;
  return { status, body: { ok: false, error: { code: 'mobile/internal', message: error?.message ?? String(error) } } };
}

function requireService(service, serviceName) {
  if (service === undefined || service === null) {
    throw Object.assign(new Error(`服务 ${serviceName} 尚未就绪`), { statusCode: 503, code: 'mobile/service-unavailable' });
  }
  return service;
}

function intParam(url, key) {
  const raw = url.searchParams.get(key);
  if (raw === null || raw === '') return undefined;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) ? n : undefined;
}

function listDrives() {
  if (process.platform !== 'win32') return ['/'];
  const drives = [];
  for (let c = 65; c <= 90; c += 1) {
    const drive = `${String.fromCharCode(c)}:\\`;
    try {
      if (fs.existsSync(drive)) drives.push(drive);
    } catch {
      /* 忽略无权限的盘符 */
    }
  }
  return drives;
}

function lanAddresses() {
  const result = [];
  const interfaces = os.networkInterfaces();
  for (const name of Object.keys(interfaces)) {
    for (const info of interfaces[name] ?? []) {
      if (info.family !== 'IPv4' || info.internal) continue;
      result.push({ name, address: info.address });
    }
  }
  return result;
}

function isTunnelEntry(entry) {
  return /^(et_|easytier|tap|tun)/i.test(entry.name) || entry.address.startsWith('10.144.');
}

function isPrivateLanEntry(entry) {
  if (isTunnelEntry(entry)) return false;
  return entry.address.startsWith('192.168.')
    || /^172\.(1[6-9]|2\d|3[01])\./.test(entry.address)
    || entry.address.startsWith('10.');
}

function pickPairAddresses(options) {
  const entries = lanAddresses();
  const tunnel = options.tunnelHost.length > 0
    ? { name: 'configured', address: options.tunnelHost }
    : entries.find(isTunnelEntry) ?? null;
  const lan = entries.find(isPrivateLanEntry) ?? entries.find((entry) => entry !== tunnel) ?? null;
  return {
    lan: lan?.address ?? '',
    tunnel: tunnel?.address ?? ''
  };
}

function parseAuthority(authority) {
  try {
    return new URL(`http://${authority}`);
  } catch {
    return undefined;
  }
}

function isLoopbackHostname(hostname) {
  if (hostname === 'localhost' || hostname === '[::1]') return true;
  const parts = hostname.split('.');
  return parts.length === 4
    && parts[0] === '127'
    && parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255);
}

function canonicalAuthority(entry, entryUrl) {
  const port = entryUrl.port !== '' ? entryUrl.port : new URL(`https://${entry}`).port;
  return port === '' ? entryUrl.hostname : `${entryUrl.hostname}:${port}`;
}

function trustedAuthorities(ctx) {
  const startup = ctx.get?.('webStartup');
  if (startup !== undefined && startup !== null) return startup.trustedHosts ?? [];
  const runtime = ctx.get?.('webRuntime');
  if (runtime !== undefined && runtime !== null) return runtime.trustedHosts ?? [];
  return [];
}

function isTrustedApiRequest(req, trustedHosts) {
  const host = typeof req.headers.host === 'string' ? req.headers.host : undefined;
  if (host === undefined) return false;
  const hostUrl = parseAuthority(host);
  if (hostUrl === undefined) return false;
  if (!isLoopbackHostname(hostUrl.hostname)) {
    const trusted = trustedHosts.some((entry) => {
      const entryUrl = parseAuthority(String(entry));
      if (entryUrl === undefined) return false;
      const canonical = canonicalAuthority(String(entry), entryUrl);
      return canonical === hostUrl.hostname ? entryUrl.hostname === hostUrl.hostname : entryUrl.host === hostUrl.host;
    });
    if (!trusted) return false;
  }
  if (req.headers['sec-fetch-site'] === 'cross-site') return false;
  const origin = req.headers.origin;
  if (origin === undefined) return true;
  try {
    return new URL(origin).host === hostUrl.host;
  } catch {
    return false;
  }
}

async function pairInfo(ctx, key, options) {
  const addresses = pickPairAddresses(options);
  const payload = {
    app: 'dshphone',
    v: 1,
    lan: addresses.lan,
    tunnel: addresses.tunnel,
    port: options.port,
    key
  };
  const qrSvg = await QRCode.toString(JSON.stringify(payload), {
    type: 'svg',
    errorCorrectionLevel: 'M',
    margin: 2,
    width: 320,
    color: { dark: '#0f172a', light: '#ffffff' }
  });
  return { ok: true, ...payload, qrSvg };
}

function escapeHtml(text) {
  return String(text)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function pairPage(key, options) {
  const addresses = lanAddresses();
  const rows = addresses.length === 0
    ? '<li>没有找到局域网地址</li>'
    : addresses.map((item) => `<li><b>${escapeHtml(item.address)}:${options.port}</b>（${escapeHtml(item.name)}）</li>`).join('');
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Kiana-DSHphone · 连接信息</title>
<style>
  body{margin:0;font-family:-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;background:#f7f8fa;color:#111827;display:flex;justify-content:center}
  main{width:100%;max-width:560px;padding:28px 20px 40px}
  h1{font-size:20px;margin:0 0 6px}
  p{color:#6b7280;font-size:13px;line-height:1.7;margin:0 0 16px}
  .card{background:#fff;border-radius:16px;padding:18px;box-shadow:0 2px 12px rgba(15,23,42,.06);margin-bottom:14px}
  code{display:block;word-break:break-all;font-size:14px;line-height:1.6;background:#f3f4f6;border-radius:10px;padding:10px;color:#111827}
  ul{padding-left:18px;color:#374151;font-size:14px;line-height:1.9;margin:6px 0 0}
  .warn{margin-top:14px;background:#fffbeb;color:#b45309;border-radius:10px;padding:10px 12px;font-size:12px;line-height:1.7}
</style></head>
<body><main>
  <h1>Kiana-DSHphone · 连接信息</h1>
  <p>手机装好 DSHphone 后，推荐在 DSH 设置 → Kiana-DSHphone 卡片里直接扫码，地址和钥匙会自动填入；也可以在这里复制后手动填写，保存一次永久有效。手机端还没装 App？去华为应用市场搜索「DSHphone」安装。</p>
  <div class="card"><b>设备钥匙</b><code>${escapeHtml(key)}</code></div>
  <div class="card"><b>电脑地址（端口 ${options.port}）</b><ul>${rows}</ul>
    <p style="margin:10px 0 0">人在外面时填 EasyTier 的虚拟 IP，端口不变。</p></div>
  <div class="warn">这把钥匙等同于电脑上 DSH 的控制权，不要截图发人。</div>
</main></body></html>`;
}

function workspaceInfo(ctx) {
  try {
    const registry = ctx.get('workspaceRegistry');
    if (!registry || typeof registry.list !== 'function') {
      return { workspaces: [], archived: [], pinned: [] };
    }
    const list = registry.list() ?? [];
    const workspaces = list.map((w) => ({
      id: String(w.id),
      path: w.path ?? '',
      title: w.title ?? '',
      sessionIds: (w.sessionIds ?? []).map((id) => String(id))
    }));
    const archived = (registry.archivedSessionIds ?? []).map((id) => String(id));
    const pinned = (registry.pinnedSessionIds ?? []).map((id) => String(id));
    return { workspaces, archived, pinned };
  } catch {
    return { workspaces: [], archived: [], pinned: [] };
  }
}

async function handle(req, res, ctx, options, key) {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const pathname = url.pathname.replace(/\/+$/, '') || '/';
  const method = (req.method ?? 'GET').toUpperCase();

  if (method === 'OPTIONS') {
    res.writeHead(204, {
      'access-control-allow-origin': '*',
      'access-control-allow-headers': 'content-type, x-dsh-key',
      'access-control-allow-methods': 'GET, POST, OPTIONS'
    });
    res.end();
    return;
  }

  if (pathname === '/m/pair' && method === 'GET') {
    if (!isLoopback(req)) {
      sendJson(res, 403, { ok: false, error: { code: 'mobile/loopback-only', message: `请在电脑本机打开 http://127.0.0.1:${options.port}/m/pair` } });
      return;
    }
    sendHtml(res, 200, pairPage(key, options));
    return;
  }

  if (!checkKey(req, url, key)) {
    sendJson(res, 401, { ok: false, error: { code: 'mobile/unauthorized', message: '缺少或错误的设备钥匙（X-Dsh-Key）' } });
    return;
  }

  if (pathname === '/m/ping' && method === 'GET') {
    sendJson(res, 200, { ok: true, name: 'kiana-dshphone', version: VERSION, time: Date.now() });
    return;
  }

  const ac = new AbortController();
  res.on('close', () => {
    if (!res.writableEnded) ac.abort();
  });
  const signal = ac.signal;

  const sc = () => requireService(ctx.get('sessionController'), 'sessionController');

  if (pathname === '/m/sessions' && method === 'GET') {
    const value = await sc().list({}, signal);
    const info = workspaceInfo(ctx);
    const workspaceBySession = new Map();
    for (const ws of info.workspaces) {
      for (const sid of ws.sessionIds) {
        if (!workspaceBySession.has(sid)) workspaceBySession.set(sid, ws);
      }
    }
    const archivedSet = new Set(info.archived);
    const pinnedSet = new Set(info.pinned);
    const items = (value?.items ?? []).map((row) => {
      const id = String(row.sessionId);
      const ws = workspaceBySession.get(id);
      return {
        id,
        title: row.projections?.values?.title ?? '',
        cwd: row.cwd ?? '',
        updatedAt: row.updatedAt ?? 0,
        running: row.running === true,
        blank: row.blank === true,
        agentAvailable: row.agentAvailable === true,
        parentSessionId: row.parentSessionId,
        origin: row.origin,
        archived: archivedSet.has(id),
        pinned: pinnedSet.has(id),
        workspaceId: ws?.id,
        workspaceTitle: ws?.title,
        workspacePath: ws?.path
      };
    });
    items.sort((a, b) => b.updatedAt - a.updatedAt);
    sendJson(res, 200, {
      ok: true,
      items,
      workspaces: info.workspaces,
      archivedSessionIds: info.archived,
      pinnedSessionIds: info.pinned
    });
    return;
  }

  if (pathname === '/m/sessions' && method === 'POST') {
    const body = await readBody(req);
    const request = {};
    request.cwd = typeof body.cwd === 'string' && body.cwd.trim().length > 0 ? body.cwd.trim() : os.homedir();
    if (typeof body.agentPreset === 'string' && body.agentPreset.length > 0) request.agentPreset = body.agentPreset;
    const created = await sc().create(request);
    let selected = null;
    const warnings = [];
    if (typeof body.provider === 'string' && body.provider.length > 0
      && typeof body.model === 'string' && body.model.length > 0) {
      try {
        const selection = {
          sessionId: created.sessionId,
          provider: body.provider,
          model: body.model,
          ...(typeof body.reasoningEffort === 'string' && body.reasoningEffort.length > 0
            ? { reasoningEffort: body.reasoningEffort }
            : {})
        };
        const value = await sc().selectModel(selection);
        selected = value?.selected ?? null;
      } catch (error) {
        warnings.push(`模型选择失败：${error?.message ?? String(error)}`);
      }
    }
    sendJson(res, 200, {
      ok: true,
      sessionId: created.sessionId,
      agentPreset: created.agentPreset ?? null,
      selected,
      warnings
    });
    return;
  }

  const mEvents = pathname.match(/^\/m\/sessions\/([^/]+)\/events$/);
  if (mEvents && method === 'GET') {
    const sessionId = decodeURIComponent(mEvents[1]);
    const request = { address: { kind: 'session', sessionId } };
    const maxMessages = intParam(url, 'maxMessages');
    if (maxMessages !== undefined) request.maxMessages = maxMessages;
    const beforeSeq = intParam(url, 'beforeSeq');
    if (beforeSeq !== undefined) request.beforeSeq = beforeSeq;
    const throughSeq = intParam(url, 'throughSeq');
    if (throughSeq !== undefined) request.throughSeq = throughSeq;
    const page = await sc().events(request, signal);
    sendJson(res, 200, {
      ok: true,
      cursor: page?.cursor ?? null,
      hasMore: page?.hasMore === true,
      records: page?.records ?? []
    });
    return;
  }

  const mPrompt = pathname.match(/^\/m\/sessions\/([^/]+)\/prompt$/);
  if (mPrompt && method === 'POST') {
    const sessionId = decodeURIComponent(mPrompt[1]);
    const body = await readBody(req);
    const text = typeof body.text === 'string' ? body.text : '';
    if (text.trim().length === 0) {
      sendJson(res, 400, { ok: false, error: { code: 'mobile/empty-prompt', message: 'text 不能为空' } });
      return;
    }
    const mode = body.mode === 'steer' ? 'steer' : 'queue';
    const value = await sc().prompt({
      requestId: randomUUID(),
      sessionId,
      mode,
      content: [{ type: 'text', text }]
    }, signal);
    sendJson(res, 200, { ok: true, accepted: value?.accepted === true });
    return;
  }

  const mCancel = pathname.match(/^\/m\/sessions\/([^/]+)\/cancel$/);
  if (mCancel && method === 'POST') {
    const sessionId = decodeURIComponent(mCancel[1]);
    const value = await sc().cancel({ sessionId });
    sendJson(res, 200, { ok: true, accepted: value?.accepted === true });
    return;
  }

  if (pathname === '/m/state' && method === 'GET') {
    const sessionId = url.searchParams.get('id') ?? '';
    if (sessionId.length === 0) {
      sendJson(res, 400, { ok: false, error: { code: 'mobile/missing-id', message: '缺少 id 参数' } });
      return;
    }
    const state = await sc().state({ sessionId }, signal);
    sendJson(res, 200, { ok: true, state });
    return;
  }

  if (pathname === '/m/agents' && method === 'GET') {
    const registry = requireService(ctx.get('agentPresets'), 'agentPresets');
    const presets = await registry.list();
    const items = (presets ?? []).map((preset) => ({
      id: preset.id,
      name: preset.name ?? preset.id,
      description: preset.description ?? '',
      order: preset.order ?? 0,
      broken: preset.broken ?? null
    }));
    items.sort((a, b) => a.order - b.order);
    sendJson(res, 200, { ok: true, items });
    return;
  }

  if (pathname === '/m/models' && method === 'GET') {
    const controller = requireService(ctx.get('modelController'), 'modelController');
    const catalog = await controller.catalog();
    sendJson(res, 200, { ok: true, catalog });
    return;
  }

  if (pathname === '/m/dirs' && method === 'GET') {
    const raw = url.searchParams.get('path');
    const target = raw !== null && raw.trim().length > 0 ? path.resolve(raw) : os.homedir();
    let stat;
    try {
      stat = fs.statSync(target);
    } catch {
      sendJson(res, 400, { ok: false, error: { code: 'mobile/no-such-dir', message: `目录不存在：${target}` } });
      return;
    }
    if (!stat.isDirectory()) {
      sendJson(res, 400, { ok: false, error: { code: 'mobile/not-a-dir', message: `不是目录：${target}` } });
      return;
    }
    const dirs = fs.readdirSync(target, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== 'node_modules')
      .map((entry) => ({ name: entry.name, path: path.join(target, entry.name) }))
      .sort((a, b) => a.name.localeCompare(b.name));
    const parent = path.dirname(target);
    sendJson(res, 200, {
      ok: true,
      path: target,
      parent: parent === target ? null : parent,
      dirs,
      roots: listDrives()
    });
    return;
  }

  sendJson(res, 404, { ok: false, error: { code: 'mobile/not-found', message: `未知接口：${method} ${pathname}` } });
}

export function apply(ctx, config) {
  const options = normalizeConfig(config);
  const log = (message) => {
    const line = `[Kiana-DSHphone] ${message}`;
    try {
      ctx.logger?.info?.(line);
    } catch {
      /* logger 不可用就只走 console */
    }
    console.info(line);
  };

  if (!options.enabled) {
    log('已禁用（enabled: false）');
    return;
  }

  let key;
  try {
    key = loadOrCreateKey(options.keyFile);
  } catch (error) {
    log(`设备钥匙读写失败：${error?.message ?? String(error)}`);
    return;
  }

  // DSH 设置页同源接口：只给宿主 Web 页面读配对信息，不经过公网 8788 鉴权层。
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/kiana-dshphone/pair',
    handler: async (req, res) => {
      if ((req.method ?? 'GET').toUpperCase() !== 'GET') {
        sendJson(res, 405, { ok: false, error: { code: 'mobile/method-not-allowed', message: '仅支持 GET' } });
        return;
      }
      if (!isTrustedApiRequest(req, trustedAuthorities(ctx))) {
        sendJson(res, 403, { ok: false, error: { code: 'mobile/forbidden', message: '仅允许 DSH 本机页面访问' } });
        return;
      }
      try {
        sendJson(res, 200, await pairInfo(ctx, key, options));
      } catch (error) {
        log(`生成配对信息失败：${error?.message ?? String(error)}`);
        sendJson(res, 500, { ok: false, error: { code: 'mobile/pair-failed', message: '生成配对二维码失败' } });
      }
    }
  }), 'kiana-dshphone: settings pairing API');

  ctx.effect(() => {
    const server = http.createServer((req, res) => {
      handle(req, res, ctx, options, key).catch((error) => {
        const { status, body } = errorPayload(error);
        sendJson(res, status, body);
      });
    });
    server.on('error', (error) => log(`HTTP 服务出错：${error?.message ?? String(error)}`));
    server.listen(options.port, options.host, () => {
      log(`监听 ${options.host}:${options.port}，设备钥匙文件 ${options.keyFile}`);
      log(`本机查看钥匙与地址：http://127.0.0.1:${options.port}/m/pair`);
    });
    return () => {
      try {
        server.close();
      } catch {
        /* 已关闭 */
      }
    };
  }, 'kiana-dshphone: http server');
}
