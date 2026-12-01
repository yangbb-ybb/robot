// 联网搜索（function calling）端到端测试
//
// 重要：测试跑在独立的数据目录里（ASSISTANT_DATA_DIR），
// 绝不读写 server/data/config.json —— 那是用户的真实配置。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const ROOT = '/Users/qidianyun/Documents/company/games';
const TEST_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'assistant-test-'));
const BASE = 'http://127.0.0.1:3100';
const MOCK = 'http://127.0.0.1:4999';
const TOOL_LOG = '/tmp/tool_mock.log';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const check = (n, c, e = '') => {
  if (c) { pass++; console.log(`  ✅ ${n}${e ? ' — ' + e : ''}`); } else { fail++; console.log(`  ❌ ${n}${e ? ' — ' + e : ''}`); }
};

const api = async (url, opts = {}) => {
  const res = await fetch(BASE + url, opts);
  let body = null;
  try { body = await res.json(); } catch { }
  return { status: res.status, body };
};
const post = (url, payload) => api(url, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload)
});

const ENV = { ...process.env, ASSISTANT_DATA_DIR: TEST_DATA, PORT: '3100', ELECTRON_RUN_AS_NODE: '1' };
delete ENV.NODE_OPTIONS;

let mock, srv;
const cleanup = () => {
  try { mock && mock.kill('SIGKILL'); } catch { }
  try { srv && srv.kill('SIGKILL'); } catch { }
  try { fs.rmSync(TEST_DATA, { recursive: true, force: true }); } catch { }
};

const waitHealthy = async () => {
  for (let i = 0; i < 70; i++) {
    try { const r = await fetch(BASE + '/api/health'); if (r.ok) return true; } catch { }
    await sleep(150);
  }
  return false;
};

try {
  fs.writeFileSync(TOOL_LOG, '');
  mock = spawn(process.execPath, ['/tmp/tool_mock.js'], { stdio: 'ignore', env: ENV });
  srv = spawn(process.execPath, ['server/index.js'], { cwd: ROOT, stdio: 'ignore', env: ENV });
  if (!(await waitHealthy())) throw new Error('测试服务没起来');

  console.log(`\n测试数据目录: ${TEST_DATA}`);
  console.log('（与用户的 server/data 完全隔离）\n');

  console.log('=== 1. 默认未启用搜索 ===');
  const c0 = await api('/api/config');
  check('search.enabled = false', c0.body?.config?.search?.enabled === false);
  check('search.ready = false', c0.body?.config?.search?.ready === false);
  const tools0 = await post('/api/search/test', { query: 'x' });
  check('未启用时搜索测试报错', tools0.status === 400, tools0.body?.error);

  console.log('\n=== 2. 服务商清单 ===');
  const prov = await api('/api/search/providers');
  const ids = (prov.body?.providers || []).map(p => p.id);
  check('包含 4 家服务商', ids.length === 4, ids.join(', '));
  check('包含 mock', ids.includes('mock'));
  check('tavily 需要 Key', (prov.body.providers.find(p => p.id === 'tavily') || {}).needsKey === true);
  check('mock 不需要 Key', (prov.body.providers.find(p => p.id === 'mock') || {}).needsKey === false);

  console.log('\n=== 3. 配置对话模型 + 启用 mock 搜索 ===');
  const saved = await post('/api/config', {
    baseUrl: MOCK, model: 'mock-model', apiKey: 'sk-dialog-key',
    search: { enabled: true, provider: 'mock' }
  });
  check('保存成功', saved.status === 200 && saved.body?.ok === true);
  check('search.ready = true', saved.body?.config?.search?.ready === true);
  check('搜索 Key 不回传明文', !JSON.stringify(saved.body).includes('sk-dialog-key'));

  console.log('\n=== 4. 搜索本身可用（mock provider）===');
  const st = await post('/api/search/test', { query: '黄金 价格' });
  check('搜索测试成功', st.body?.ok === true, `耗时 ${st.body?.latency}ms`);
  check('返回 2 条样例', st.body?.count === 2, `count=${st.body?.count}`);
  check('样例含标题', typeof st.body?.sample?.[0]?.title === 'string');

  console.log('\n=== 5. 需要实时信息的问题 → 触发工具调用 ===');
  fs.writeFileSync(TOOL_LOG, '');
  const chat1 = await post('/api/chat', { text: '你觉得黄金接下来走势怎么样' });
  check('对话成功', chat1.body?.status === 'ok', `耗时 ${chat1.body?.latency}ms`);
  check('返回 toolCalls 记录', Array.isArray(chat1.body?.toolCalls) && chat1.body.toolCalls.length === 1,
    JSON.stringify(chat1.body?.toolCalls?.[0]?.query));
  check('工具调用成功', chat1.body?.toolCalls?.[0]?.ok === true);
  check('搜到 2 条结果', chat1.body?.toolCalls?.[0]?.count === 2);
  check('回复里带上了搜索结果', /最终答案/.test(chat1.body?.reply || ''), (chat1.body?.reply || '').slice(0, 50));
  const tc = chat1.body?.toolCalls?.[0] || {};
  check('原始结果带标题', typeof tc.results?.[0]?.title === 'string' && tc.results[0].title.length > 0, tc.results?.[0]?.title);
  check('原始结果带链接', /^https?:/.test(tc.results?.[0]?.url || ''), tc.results?.[0]?.url);
  check('原始结果带正文', typeof tc.results?.[0]?.content === 'string' && tc.results[0].content.length > 0,
    (tc.results?.[0]?.content || '').slice(0, 40));

  console.log('\n=== 5b. 调试接口直接返回原始结果（不经过模型）===');
  const dbg = await post('/api/search/debug', { query: '黄金 价格', search: { enabled: true, provider: 'mock' } });
  check('调试搜索成功', dbg.body?.ok === true, `${dbg.body?.provider} ${dbg.body?.latency}ms`);
  check('调试结果含正文', typeof dbg.body?.results?.[0]?.content === 'string' && dbg.body.results[0].content.length > 0);
  check('带回喂给模型的原文', /联网搜索结果/.test(dbg.body?.modelInput || ''));
  const dbgEmpty = await post('/api/search/debug', { query: '   ' });
  check('空关键词被拒绝', dbgEmpty.status === 400);

  const rounds = fs.readFileSync(TOOL_LOG, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
  console.log('    模型往返轮次:', rounds.map(r => `round${r.round}/tools:${r.hasTools}`).join(' → '));
  check('第 1 轮带 tools', rounds[0]?.hasTools === true);
  check('第 2 轮收到 tool 结果', rounds[1]?.toolResults?.length === 1);
  check('tool 结果含搜索内容', /联网搜索结果/.test(rounds[1]?.toolResults?.[0] || ''));

  console.log('\n=== 6. 不需要实时信息的问题 → 不调用工具 ===');
  fs.writeFileSync(TOOL_LOG, '');
  const chat2 = await post('/api/chat', { text: '帮我写个快排' });
  check('对话成功', chat2.body?.status === 'ok');
  check('没有工具调用', (chat2.body?.toolCalls || []).length === 0);
  check('回复是常识性回答', /常识/.test(chat2.body?.reply || ''), (chat2.body?.reply || '').slice(0, 40));

  console.log('\n=== 7. 搜索失败不影响对话 ===');
  // 把搜索指向一个不存在的端口
  await post('/api/config', { search: { enabled: true, provider: 'tavily', apiKey: 'bad-key', baseUrl: 'http://127.0.0.1:59999' } });
  const chat3 = await post('/api/chat', { text: '黄金价格多少' });
  check('对话仍然成功（不 502）', chat3.body?.status === 'ok', `status=${chat3.body?.status}`);
  check('记录了失败的调用', chat3.body?.toolCalls?.[0]?.ok === false);
  check('错误信息被记录', typeof chat3.body?.toolCalls?.[0]?.error === 'string',
    (chat3.body?.toolCalls?.[0]?.error || '').slice(0, 40));
  check('模型仍然给出了回答', (chat3.body?.reply || '').length > 0, (chat3.body?.reply || '').slice(0, 40));

  console.log('\n=== 8. 关闭搜索后请求体回到原样 ===');
  await post('/api/config', { search: { enabled: false } });
  fs.writeFileSync(TOOL_LOG, '');
  const chat4 = await post('/api/chat', { text: '黄金价格多少' });
  const rounds4 = fs.readFileSync(TOOL_LOG, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
  check('对话成功', chat4.body?.status === 'ok');
  check('请求里完全不带 tools', rounds4.every(r => r.hasTools === false), `${rounds4.length} 轮均无 tools`);
  check('没有工具调用记录', (chat4.body?.toolCalls || []).length === 0);

  console.log('\n=== 9. 测试配置未污染用户数据 ===');
  const userCfg = '/Users/qidianyun/Documents/company/games/server/data/config.json';
  const userRaw = fs.readFileSync(userCfg, 'utf8');
  check('用户 config.json 未被测试修改', !userRaw.includes('mock-model') && !userRaw.includes('sk-dialog-key'),
    `当前 model=${JSON.parse(userRaw).model || '(空)'}`);
  check('测试用了独立目录', fs.existsSync(TEST_DATA));

  console.log(`\n${'='.repeat(46)}\n通过 ${pass} 项，失败 ${fail} 项\n${'='.repeat(46)}`);
  process.exitCode = fail === 0 ? 0 : 1;
} catch (e) {
  console.error('测试异常:', e.message);
  process.exitCode = 2;
} finally {
  cleanup();
}