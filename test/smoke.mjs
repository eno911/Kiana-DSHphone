/**
 * 冒烟测试：用假的 ctx 与假服务启动插件，验证路由、鉴权与参数映射。
 * 不碰真实 DSH，运行：node test/smoke.mjs
 */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { apply } from '../lib/index.js';

const calls = [];
const fakeSessionController = {
  async list() {
    calls.push(['list']);
    return {
      items: [
        { sessionId: 's-old', updatedAt: 100, running: false, blank: false, cwd: 'G:\\proj\\a', projections: { values: { title: '旧会话' } } },
        { sessionId: 's-new', updatedAt: 200, running: true, blank: false, cwd: 'G:\\proj\\b', projections: { values: { title: '新会话' } } }
      ]
    };
  },
  async events(request) {
    calls.push(['events', request]);
    return { cursor: 42, hasMore: true, records: [{ type: 'event', event: { type: 'user/message', seq: 41, time: 1, data: {} } }] };
  },
  async prompt(request) {
    calls.push(['prompt', request]);
    return { accepted: true };
  },
  cancel(request) {
    calls.push(['cancel', request]);
    return { accepted: true };
  },
  async create(request) {
    calls.push(['create', request]);
    return { sessionId: 's-created', agentPreset: request.agentPreset ?? 'default' };
  },
  async selectModel(request) {
    calls.push(['selectModel', request]);
    return { selected: { provider: request.provider, model: request.model } };
  },
  async state(request) {
    calls.push(['state', request]);
    return { cursor: 7, active: true, running: true, queue: null, pendingInput: [] };
  }
};

const fakeAgentPresets = {
  async list() {
    return [
      { id: 'default', name: '默认', description: '标准编码代理', order: 2 },
      { id: 'plan', name: '计划', description: '只读规划', order: 1 }
    ];
  }
};

const fakeModelController = {
  async catalog() {
    return { default: { provider: 'deepseek', model: 'deepseek-chat' }, routableProviders: ['deepseek'], groups: [{ id: 'deepseek', name: 'DeepSeek', models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }] }], failures: [] };
  }
};

const services = {
  sessionController: fakeSessionController,
  agentPresets: fakeAgentPresets,
  modelController: fakeModelController
};

const disposers = [];
const ctx = {
  logger: { info() {} },
  get(name) {
    return services[name];
  },
  webServer: {
    register() { /* 同源配对接口：测试里只需不报错 */ }
  },
  effect(fn) {
    const dispose = fn();
    if (typeof dispose === 'function') disposers.push(dispose);
  }
};

const port = 18788;
// 测试钥匙运行时生成，用完即删；仓库不需要携带任何固定钥匙文件。
const key = randomBytes(32).toString('hex');
const keyFile = path.join(os.tmpdir(), `kiana-dshphone-smoke-${process.pid}.key`);
fs.writeFileSync(keyFile, key, 'utf8');
apply(ctx, { enabled: true, host: '127.0.0.1', port, keyFile });
await new Promise((resolve) => setTimeout(resolve, 150));

const base = `http://127.0.0.1:${port}`;
const auth = { 'x-dsh-key': key, 'content-type': 'application/json' };

const get = async (path, headers = auth) => {
  const res = await fetch(base + path, { headers });
  return { status: res.status, body: await res.json() };
};
const post = async (path, payload) => {
  const res = await fetch(base + path, { method: 'POST', headers: auth, body: JSON.stringify(payload) });
  return { status: res.status, body: await res.json() };
};

try {
  let r = await get('/m/ping');
  assert.equal(r.status, 200);
  assert.equal(r.body.ok, true);

  r = await get('/m/ping', {});
  assert.equal(r.status, 401);
  assert.equal(r.body.error.code, 'mobile/unauthorized');

  r = await get('/m/sessions');
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.items.map((x) => x.id), ['s-new', 's-old']);
  assert.equal(r.body.items[0].title, '新会话');
  assert.equal(r.body.items[0].running, true);

  r = await get('/m/sessions/s-new/events?maxMessages=30&beforeSeq=50');
  assert.equal(r.status, 200);
  assert.equal(r.body.cursor, 42);
  assert.equal(r.body.records.length, 1);
  const eventsCall = calls.find((c) => c[0] === 'events')[1];
  assert.deepEqual(eventsCall, { address: { kind: 'session', sessionId: 's-new' }, maxMessages: 30, beforeSeq: 50 });

  r = await post('/m/sessions/s-new/prompt', { text: '你好' });
  assert.equal(r.status, 200);
  assert.equal(r.body.accepted, true);
  const promptCall = calls.find((c) => c[0] === 'prompt')[1];
  assert.equal(promptCall.sessionId, 's-new');
  assert.equal(promptCall.mode, 'queue');
  assert.equal(promptCall.content[0].text, '你好');
  assert.ok(typeof promptCall.requestId === 'string' && promptCall.requestId.length > 10);

  r = await post('/m/sessions/s-new/prompt', { text: '   ' });
  assert.equal(r.status, 400);
  assert.equal(r.body.error.code, 'mobile/empty-prompt');

  r = await post('/m/sessions/s-new/cancel', {});
  assert.equal(r.body.accepted, true);

  r = await post('/m/sessions', { cwd: 'G:\\proj\\c', agentPreset: 'plan', provider: 'deepseek', model: 'deepseek-chat' });
  assert.equal(r.status, 200);
  assert.equal(r.body.sessionId, 's-created');
  assert.deepEqual(calls.find((c) => c[0] === 'create')[1], { cwd: 'G:\\proj\\c', agentPreset: 'plan' });
  assert.equal(calls.find((c) => c[0] === 'selectModel')[1].model, 'deepseek-chat');

  r = await get('/m/agents');
  assert.deepEqual(r.body.items.map((x) => x.id), ['plan', 'default']);

  r = await get('/m/models');
  assert.equal(r.body.catalog.groups[0].models[0].id, 'deepseek-chat');

  r = await get('/m/state?id=s-new');
  assert.equal(r.body.state.running, true);

  r = await get('/m/dirs');
  assert.equal(r.status, 200);
  assert.ok(typeof r.body.path === 'string');

  r = await get('/m/nope');
  assert.equal(r.status, 404);

  console.log('smoke: all assertions passed');
} finally {
  for (const dispose of disposers) dispose();
  try { fs.unlinkSync(keyFile); } catch { /* 临时文件可能已被清理 */ }
}
