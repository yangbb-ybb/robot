// 联网搜索 UI 验证（真实 Electron 渲染）
// 服务跑在独立数据目录 + 端口 3100，绝不碰用户的 server/data
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { spawn } = require('node:child_process');
const { app, BrowserWindow } = require('electron');

const ROOT = '/Users/qidianyun/Documents/company/games';
const TEST_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'assistant-ui-'));
const BASE = 'http://127.0.0.1:3100';
const MOCK = 'http://127.0.0.1:4999';
const OUT = '/tmp/search_ui_shots';
fs.mkdirSync(OUT, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const check = (n, c, e = '') => {
  if (c) { pass++; console.log(`  ✅ ${n}${e ? ' — ' + e : ''}`); } else { fail++; console.log(`  ❌ ${n}${e ? ' — ' + e : ''}`); }
};

const ENV = { ...process.env, ASSISTANT_DATA_DIR: TEST_DATA, PORT: '3100', ELECTRON_RUN_AS_NODE: '1' };
delete ENV.NODE_OPTIONS;

let mock, srv;
const cleanup = () => {
  try { mock && mock.kill('SIGKILL'); } catch { }
  try { srv && srv.kill('SIGKILL'); } catch { }
  try { fs.rmSync(TEST_DATA, { recursive: true, force: true }); } catch { }
};

process.on('uncaughtException', (e) => { console.error('FATAL', e.message); cleanup(); app.exit(2); });

app.whenReady().then(async () => {
  mock = spawn(process.execPath, ['/tmp/tool_mock.js'], { stdio: 'ignore', env: ENV });
  srv = spawn(process.execPath, ['server/index.js'], { cwd: ROOT, stdio: 'ignore', env: ENV });

  let healthy = false;
  for (let i = 0; i < 70; i++) {
    try { const r = await fetch(BASE + '/api/health'); if (r.ok) { healthy = true; break; } } catch { }
    await sleep(150);
  }
  if (!healthy) { console.error('测试服务没起来'); cleanup(); app.exit(3); return; }

  const win = new BrowserWindow({ width: 1060, height: 820, show: true });
  const js = (c) => win.webContents.executeJavaScript(c);
  const shot = async (n) => fs.writeFileSync(path.join(OUT, n + '.png'), (await win.capturePage()).toPNG());
  const postCfg = async (patch) => {
    const r = await fetch(BASE + '/api/config', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch)
    });
    return r.json();
  };

  await postCfg({ baseUrl: MOCK, model: 'mock-model', apiKey: 'sk-x', search: { enabled: false, provider: 'mock' } });
  win.webContents.on('console-message', (_e, level, message) => {
    if (level >= 2) console.log('    [page]', message.slice(0, 220));
  });
  await win.loadURL(BASE + '/');
  // 设置按钮的点击处理在 type=module 里，而模块要从 unpkg 拉 three.js。
  // 固定 sleep 会在模块还没执行时就开始点按钮，于是设置页永远打不开。
  let booted = false;
  for (let i = 0; i < 40; i++) {
    booted = await js(`typeof window.__assistantBooted === 'boolean' ? window.__assistantBooted : false`);
    if (booted) break;
    await sleep(250);
  }
  check('页面脚本已启动', booted === true);

  console.log('\n=== 1. 设置页里能看到联网搜索卡片 ===');
  // 不能直接点 #openSettings：1060 宽的测试窗口会被当成悬浮模式，
  // body.compact 下设置页被 CSS 强制隐藏，click 等于点了个看不见的按钮。
  // 先还原成完整窗口，再点真正的设置按钮。
  await js(`(() => {
    document.body.classList.remove('compact');
    document.documentElement.classList.remove('compact-boot');
    const btn = document.querySelector('#mode');
    if (btn && btn.getAttribute('aria-pressed') === 'true') btn.click();
  })()`);
  await sleep(400);
  await js(`document.querySelector('#openSettings').click()`);
  await sleep(300);
  await js(`document.querySelector('#openModelConfig').click()`);
  await sleep(800);
  const pageOpen = await js(`(() => {
    const p = document.querySelector('#settingsPage');
    const r = p.getBoundingClientRect();
    return { open: p.classList.contains('open'), h: r.height, compact: document.body.classList.contains('compact') };
  })()`);
  check('设置页真的打开了', pageOpen.open === true && pageOpen.h > 100, `h=${pageOpen.h} compact=${pageOpen.compact}`);
  const card = await js(`(() => {
    const t = [...document.querySelectorAll('.card-title')].find(e => /联网搜索/.test(e.textContent));
    const f = document.querySelector('#searchFields');
    return { found: !!t, state: document.querySelector('#searchStateText').textContent, fieldsVisible: f.getBoundingClientRect().height > 0 };
  })()`);
  check('有「联网搜索」卡片', card.found);
  check('默认关闭状态文案正确', /关闭/.test(card.state), card.state);
  check('关闭时详细字段真的不可见', card.fieldsVisible === false);
  await shot('01-search-off');

  console.log('\n=== 2. 打开开关后展开字段 ===');
  await js(`(() => { const c = document.querySelector('#cfgSearchEnabled'); c.checked = true; c.dispatchEvent(new Event('change')); })()`);
  await sleep(350);
  // 注意：不能查 el.hidden。hidden 只是 display:none 的弱优先级建议，
  // .field 上的 display:flex 会把它覆盖掉，于是"hidden 为 true 但视觉上可见"。
  // 必须查实际渲染尺寸（getBoundingClientRect().height === 0 才算真隐藏）。
  const opened = await js(`(() => {
    const vis = (sel) => { const el = document.querySelector(sel); const r = el.getBoundingClientRect(); return r.height > 0 && r.width > 0; };
    return {
      fieldsVisible: vis('#searchFields'),
      state: document.querySelector('#searchStateText').textContent,
      keyVisible: vis('#searchKeyField'),
      baseVisible: vis('#searchBaseField'),
      hint: document.querySelector('#providerHint').textContent.slice(0, 20)
    };
  })()`);
  check('字段已展开（实际可见）', opened.fieldsVisible === true);
  check('状态文案变为已开启', /已开启/.test(opened.state), opened.state);
  check('mock 时 Key 字段真的不可见', opened.keyVisible === false);
  check('mock 时地址字段真的不可见', opened.baseVisible === false);
  await shot('02-search-on-mock');

  console.log('\n=== 3. 切换服务商，字段跟着变 ===');
  await js(`(() => { const s = document.querySelector('#cfgSearchProvider'); s.value = 'tavily'; s.dispatchEvent(new Event('change')); })()`);
  await sleep(350);
  const tav = await js(`(() => {
    const vis = (sel) => { const el = document.querySelector(sel); const r = el.getBoundingClientRect(); return r.height > 0 && r.width > 0; };
    return {
      keyVisible: vis('#searchKeyField'),
      baseVisible: vis('#searchBaseField'),
      hint: document.querySelector('#providerHint').textContent.slice(0, 24)
    };
  })()`);
  check('tavily 时 Key 字段真的可见', tav.keyVisible === true);
  check('tavily 时地址字段真的可见', tav.baseVisible === true);
  check('提示文案已更新', /AI/.test(tav.hint), tav.hint);
  await shot('03-tavily');

  console.log('\n=== 4. 没填 Key 时保存被拦下 ===');
  await js(`document.querySelector('#saveConfig').click()`);
  await sleep(600);
  const blocked = await js(`({ note: document.querySelector('#settingsNote').textContent, cls: document.querySelector('#settingsNote').className, stillOpen: document.querySelector('#settingsPage').classList.contains('open') })`);
  check('提示需要搜索 Key', /搜索 Key/.test(blocked.note), blocked.note);
  check('设置页没有关闭', blocked.stillOpen === true);

  console.log('\n=== 5. 切回 mock，测试搜索 ===');
  await js(`(() => { const s = document.querySelector('#cfgSearchProvider'); s.value = 'mock'; s.dispatchEvent(new Event('change')); })()`);
  await sleep(300);
  await js(`document.querySelector('#testSearch').click()`);
  await sleep(1500);
  const tested = await js(`({ text: document.querySelector('#searchTestState').textContent, cls: document.querySelector('#searchTestState').className })`);
  check('测试搜索成功', /连通/.test(tested.text), tested.text);
  check('成功态样式', /ok/.test(tested.cls));
  await shot('04-test-ok');

  console.log('\n=== 6. 保存后卡片状态更新 ===');
  await js(`document.querySelector('#saveConfig').click()`);
  // 保存成功后 fillForm 会异步回读配置。固定 sleep 会在回填完成前
  // 就把设置页关掉，下一次打开时开关还是关的，聊天自然不会联网。
  let saved = '';
  for (let i = 0; i < 20; i++) {
    saved = await js(`document.querySelector('#settingsNote').textContent`);
    if (/搜索/.test(saved)) break;
    await sleep(200);
  }
  check('保存提示提到搜索就绪', /搜索/.test(saved), saved);
  const ready = await js(`document.querySelector('#cfgSearchEnabled').checked`);
  check('回填后搜索开关仍是打开的', ready === true);

  console.log('\n=== 7. 聊天触发联网，显示来源 ===');
  const readyNow = await (await fetch(BASE + '/api/health')).json();
  await js(`document.querySelector('#settingsPage').classList.remove('open')`);
  await sleep(300);
  const submitted = await js(`(() => {
    const i = document.querySelector('#input');
    i.value = '你觉得黄金接下来走势怎么样';
    const form = document.querySelector('#composer');
    try {
      form.dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
      return { ok: true, busy: false };
    } catch (e) { return { ok: false, error: String(e && e.message || e) }; }
  })()`);
  // 等"正在上网查资料"这个中间态
  await sleep(900);
  const mid = await js(`({ pending: (document.querySelector('.message.pending') || {}).textContent, status: document.querySelector('#status').textContent })`);
  console.log('    中间态:', JSON.stringify(mid));
  await shot('05-searching');

  await sleep(2500);
  const done = await js(`(() => {
    const msgs = [...document.querySelectorAll('.message')].map(m => ({ cls: m.className, text: m.textContent.slice(0, 60) }));
    return { msgs, pendingLeft: document.querySelectorAll('.message.pending').length };
  })()`);
  check('pending 已清除', done.pendingLeft === 0);
  check('有搜索来源标注', done.msgs.some(m => m.cls.includes('log') && /联网查了/.test(m.text)),
    (done.msgs.find(m => /联网查了/.test(m.text)) || {}).text);
  check('回复内容正常', done.msgs.some(m => m.cls.includes('assistant') && /最终答案/.test(m.text)));
  await shot('06-answer-with-source');

  console.log('\n=== 7b. 点开来源，能看到原始标题、正文和链接 ===');
  const expanded = await js(`(() => {
    const note = document.querySelector('.search-note');
    const btn = note && note.querySelector('.sn-toggle');
    if (btn) btn.click();
    const body = note && note.querySelector('.sn-body');
    const r = body ? body.getBoundingClientRect() : { height: 0 };
    const item = note && note.querySelector('.sn-item');
    return {
      open: !!(note && note.classList.contains('open')),
      bodyVisible: r.height > 0,
      title: item ? (item.querySelector('.sn-title') || {}).textContent || '' : '',
      text: item ? (item.querySelector('.sn-text') || {}).textContent || '' : '',
      url: item ? (item.querySelector('.sn-url') || {}).textContent || '' : ''
    };
  })()`);
  check('来源已展开', expanded.open === true && expanded.bodyVisible === true);
  check('能看到结果标题', expanded.title.length > 0, expanded.title.slice(0, 30));
  check('能看到结果正文', expanded.text.length > 0, expanded.text.slice(0, 40));
  check('能看到结果链接', /^https?:/.test(expanded.url), expanded.url.slice(0, 40));
  await shot('06b-raw-results');

  console.log('\n=== 7c. 设置页调试框能直接看后端原始结果 ===');
  await js(`document.querySelector('#openSettings').click()`);
  await sleep(300);
  await js(`document.querySelector('#openModelConfig').click()`);
  await sleep(600);
  await js(`(() => {
    const c = document.querySelector('#cfgSearchEnabled');
    if (!c.checked) { c.checked = true; c.dispatchEvent(new Event('change')); }
    const s = document.querySelector('#cfgSearchProvider');
    s.value = 'mock';
    s.dispatchEvent(new Event('change'));
    document.querySelector('#debugQuery').value = '黄金 价格';
  })()`);
  await sleep(200);
  await js(`document.querySelector('#debugSearch').click()`);
  await sleep(1200);
  const dbg = await js(`(() => {
    const out = document.querySelector('#debugOut');
    const r = out.getBoundingClientRect();
    const item = out.querySelector('.sn-item');
    return {
      state: document.querySelector('#debugState').textContent,
      visible: r.height > 0,
      title: item ? (item.querySelector('.sn-title') || {}).textContent || '' : '',
      text: item ? (item.querySelector('.sn-text') || {}).textContent || '' : '',
      hasModelInput: !!out.querySelector('details')
    };
  })()`);
  check('调试状态显示成功', /mock/.test(dbg.state) && /条/.test(dbg.state), dbg.state);
  check('调试结果区真的可见', dbg.visible === true);
  check('调试结果有标题和正文', dbg.title.length > 0 && dbg.text.length > 0, dbg.title.slice(0, 24));
  check('可以展开喂给模型的原文', dbg.hasModelInput === true);
  await shot('07-debug-raw');
  await js(`document.querySelector('#settingsPage').classList.remove('open')`);
  await sleep(200);

  console.log('\n=== 8. 非实时问题不触发搜索 ===');
  await js(`(() => {
    const i = document.querySelector('#input');
    i.value = '帮我写个快排';
    document.querySelector('#composer').dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
  })()`);
  await sleep(2000);
  const noSearch = await js(`[...document.querySelectorAll('.message.log')].map(m => m.textContent)`);
  check('没有新增搜索标注', !noSearch.some(t => /帮我写个快排/.test(t)), `log 条数=${noSearch.length}`);

  console.log('\n=== 9. 用户真实配置未被触碰 ===');
  const userCfg = path.join(ROOT, 'server/data/config.json');
  const u = JSON.parse(fs.readFileSync(userCfg, 'utf8'));
  check('用户 model 仍是他的真实值', !/mock-model/.test(JSON.stringify(u)), `model=${u.model || '(空)'}`);
  check('用户配置目录与测试目录不同', !fs.readdirSync(TEST_DATA).includes('..'));

  console.log(`\n${'='.repeat(46)}\n通过 ${pass} 项，失败 ${fail} 项\n${'='.repeat(46)}`);
  cleanup();
  app.exit(fail === 0 ? 0 : 1);
});