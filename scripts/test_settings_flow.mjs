// 设置页 / 模型接入 端到端验证
// 在脚本内 spawn 服务与 mock 上游，跑完全部断言后自己清理。
// 注意：本机的环境变量里有 ELECTRON_RUN_AS_NODE=1，Node 子进程不需要它，但
// spawn 时显式传 env 更稳。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const BASE = 'http://127.0.0.1:3000';
// 独立测试数据目录：绝不碰 server/data（那是用户的真实配置）
const TEST_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'assistant-cfgtest-'));
const MOCK = 'http://127.0.0.1:4999';
const LOG = '/tmp/mock_upstream.log';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const api = async (url, opts = {}) => {
  const res = await fetch(BASE + url, opts);
  let body = null;
  try { body = await res.json(); } catch { body = null; }
  return { status: res.status, body };
};

const post = (url, payload) =>
  api(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });

let pass = 0, fail = 0;
const check = (name, cond, extra = '') => {
  if (cond) { pass++; console.log(`  ✅ ${name}${extra ? ' — ' + extra : ''}`); }
  else { fail++; console.log(`  ❌ ${name}${extra ? ' — ' + extra : ''}`); }
};

// ---- 启动 mock 上游 ----
fs.writeFileSync(LOG, '');
const mock = spawn(process.execPath, ['/tmp/mock_upstream.js'], { stdio: 'ignore' });

// ---- 启动服务 ----
const server = spawn(process.execPath, ['server/index.js'], {
  cwd: ROOT,
  stdio: ['ignore', 'pipe', 'pipe'],
  env: { ...process.env, ASSISTANT_DATA_DIR: TEST_DATA }
});
let srvLog = '';
server.stdout.on('data', (d) => (srvLog += d));
server.stderr.on('data', (d) => (srvLog += d));

const cleanup = () => {
  try { server.kill('SIGKILL'); } catch {}
  try { mock.kill('SIGKILL'); } catch {}
  try { fs.rmSync(TEST_DATA, { recursive: true, force: true }); } catch {}
};

try {
  await sleep(1200);

  console.log('\n=== 1. 清空配置 ===');
  const cleared = await post('/api/config', { baseUrl: '', model: '', apiKey: '', systemPrompt: '', temperature: 0.8 });
  check('清空成功', cleared.status === 200 && cleared.body?.ok === true);
  check('hasApiKey 变 false', cleared.body?.config?.hasApiKey === false);

  console.log('\n=== 2. 未配置时聊天 ===');
  const un = await post('/api/chat', { text: '你好', source: 'text', history: [], mood: '待机', bond: 0 });
  check('HTTP 200（不是报错）', un.status === 200, `status=${un.status}`);
  check('status=unconfigured', un.body?.status === 'unconfigured', un.body?.status);
  check('有引导语且提到设置', /设置/.test(un.body?.reply || ''), (un.body?.reply || '').slice(0, 30) + '…');

  console.log('\n=== 3. 测试连接：错误 Key ===');
  const bad = await post('/api/config/test', { baseUrl: MOCK, model: 'mock-model', apiKey: 'wrong-key' });   // 不带 sk- 前缀，mock 才会判 401
  check('返回 400', bad.status === 400, `status=${bad.status}`);
  check('ok=false', bad.body?.ok === false);
  check('错误信息含 401 提示', /401/.test(bad.body?.error || ''), (bad.body?.error || '').slice(0, 50));
  check('错误信息透传上游原文', /Incorrect API key/.test(bad.body?.error || ''));

  console.log('\n=== 4. 测试连接：正确 Key（不保存）===');
  const good = await post('/api/config/test', { baseUrl: MOCK, model: 'mock-model', apiKey: 'sk-good-key-123' });
  check('ok=true', good.body?.ok === true, `latency=${good.body?.latency}ms`);
  check('返回模型名', good.body?.model === 'mock-model');
  check('返回样例文本', typeof good.body?.sample === 'string' && good.body.sample.length > 0, good.body?.sample);
  const cfgAfterTest = await api('/api/config');
  check('测试不会写入配置', cfgAfterTest.body?.config?.hasApiKey === false, `hasApiKey=${cfgAfterTest.body?.config?.hasApiKey}`);

  console.log('\n=== 5. 保存配置 ===');
  const saved = await post('/api/config', {
    baseUrl: MOCK, model: 'mock-model', apiKey: 'sk-good-key-123',
    temperature: 0.75, systemPrompt: ''
  });
  check('保存成功', saved.status === 200 && saved.body?.ok === true);
  check('回传掩码而非明文', /^sk-g••••/.test(saved.body?.config?.apiKeyMasked || ''), saved.body?.config?.apiKeyMasked);
  check('响应体不含明文 Key', !JSON.stringify(saved.body).includes('sk-good-key-123'));
  check('temperature 已存', saved.body?.config?.temperature === 0.75);

  console.log('\n=== 6. 带历史的对话 ===');
  fs.writeFileSync(LOG, '');
  const chat = await post('/api/chat', {
    text: '帮我看看这个项目',
    source: 'text',
    mood: '好奇',
    bond: 3,
    history: [
      { role: 'user', content: '在吗' },
      { role: 'assistant', content: '在的' },
      { role: 'log', content: '她抬起头' }   // 非法 role，应被丢弃
    ]
  });
  check('回复成功', chat.body?.status === 'ok', `latency=${chat.body?.latency}ms`);
  check('回复内容正确', /收到「帮我看看这个项目」/.test(chat.body?.reply || ''), chat.body?.reply);
  await sleep(200);
  const upLog = fs.readFileSync(LOG, 'utf8');
  check('上游收到 system 消息', /"role":"system"/.test(upLog));
  // 直接解析日志里抓到的请求体，比在文本里找数字靠谱。
  // 期望 4 条 = system + 2 条合法历史 + 新消息（role=log 那条应被丢弃）
  const msgLine = (upLog.match(/^messages=(.*)$/m) || [])[1] || '[]';
  let sent = [];
  try { sent = JSON.parse(msgLine); } catch { sent = []; }
  check('上游收到 4 条消息', sent.length === 4, `实际 ${sent.length} 条`);
  check('首条是 system 人设', sent[0]?.role === 'system');
  check('非法 role=log 被丢弃', !sent.some((m) => m.role === 'log'));
  check('最后一条是新消息', sent[sent.length - 1]?.content === '帮我看看这个项目');
  check('历史顺序正确', sent[1]?.content === '在吗' && sent[2]?.content === '在的');
  check('mood 进了 system prompt', /当前情绪状态：好奇/.test(upLog));
  check('bond 进了 system prompt', /亲密度：3\/100/.test(upLog));

  console.log('\n=== 7. 只改其它字段不误清 Key ===');
  const partial = await post('/api/config', { baseUrl: MOCK, model: 'mock-model-2' });
  check('hasApiKey 仍为 true', partial.body?.config?.hasApiKey === true, `hasApiKey=${partial.body?.config?.hasApiKey}`);
  check('model 已更新', partial.body?.config?.model === 'mock-model-2');

  console.log('\n=== 8. 显式清空 Key ===');
  const wipe = await post('/api/config', { apiKey: '' });
  check('hasApiKey 变 false', wipe.body?.config?.hasApiKey === false);
  // 复原成可聊状态，供第 9 步用
  await post('/api/config', { baseUrl: MOCK, model: 'mock-model', apiKey: 'sk-good-key-123', temperature: 0.8 });

  console.log('\n=== 9. 地址归一化 ===');
  for (const [input, label] of [
    [MOCK, '只填 host'],
    [MOCK + '/v1', '填到 /v1'],
    [MOCK + '/v1/chat/completions', '填完整路径'],
    [MOCK.replace('http://', '') + '/v1', '省略协议']
  ]) {
    const r = await post('/api/config/test', { baseUrl: input, model: 'mock-model', apiKey: 'sk-good-key-123' });
    check(label, r.body?.ok === true, r.body?.ok ? 'ok' : r.body?.error);
  }

  console.log('\n=== 10. 配置文件权限 ===');
  const cfgPath = path.join(TEST_DATA, 'config.json');
  const mode = (fs.statSync(cfgPath).mode & 0o777).toString(8);
  check('权限 600', mode === '600', `mode=${mode}`);

  console.log('\n=== 11. 上游 401 透传 ===');
  await post('/api/config', { apiKey: 'bad-key-no-prefix' });
  const badChat = await post('/api/chat', { text: '你好' });
  check('聊天接口返回 502', badChat.status === 502, `status=${badChat.status}`);
  check('错误含 401 提示', /401/.test(badChat.body?.error || ''), (badChat.body?.error || '').slice(0, 40));
  await post('/api/config', { apiKey: 'sk-good-key-123' });

  console.log('\n=== 12. 静态页能被服务端解析 ===');
  const page = await fetch(BASE + '/');
  const html = await page.text();
  check('页面 200', page.status === 200);
  check('设置页 DOM 存在', html.includes('id="settingsPage"'));
  check('设置入口按钮存在', html.includes('id="openSettings"'));
  check('所有 id 唯一', (() => {
    const ids = [...html.matchAll(/id="([^"]+)"/g)].map((m) => m[1]);
    return new Set(ids).size === ids.length;
  })());

  console.log(`\n${'='.repeat(46)}\n通过 ${pass} 项，失败 ${fail} 项\n${'='.repeat(46)}`);
  if (srvLog.trim()) console.log('\n服务端日志:\n' + srvLog.trim());
  process.exitCode = fail === 0 ? 0 : 1;
} catch (error) {
  console.error('测试脚本异常:', error);
  process.exitCode = 2;
} finally {
  cleanup();
}