// 模型徽标 + 人设改动 的界面验证
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { spawn } = require('node:child_process');
const { app, BrowserWindow } = require('electron');

const ROOT = '/Users/qidianyun/Documents/company/games';
const OUT = '/tmp/badge_shots';
fs.mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const check = (n, c, e = '') => {
  if (c) { pass++; console.log(`  ✅ ${n}${e ? ' — ' + e : ''}`); } else { fail++; console.log(`  ❌ ${n}${e ? ' — ' + e : ''}`); }
};

// 后台进程会被系统回收，所以服务必须在脚本内 spawn
let mock, srv;
// 关键：在 Electron 进程里 process.execPath 是 Electron 二进制本身，
// 不是 node。直接 spawn 它去跑一个普通 node 脚本会起不来（表现就是
// 前几步能通、后面突然 fetch failed，因为服务根本没活着）。
// 必须给它 ELECTRON_RUN_AS_NODE=1，让它按 node 的方式执行。
const TEST_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'assistant-iso-'));
const NODE_ENV = { ...process.env, ELECTRON_RUN_AS_NODE: '1', ASSISTANT_DATA_DIR: TEST_DATA };
delete NODE_ENV.NODE_OPTIONS;
const startServices = () => {
  mock = spawn(process.execPath, ['/tmp/persona_mock.js'], { stdio: 'ignore', env: NODE_ENV });
  srv = spawn(process.execPath, ['server/index.js'], { cwd: ROOT, stdio: 'ignore', env: NODE_ENV });
};
const stopServices = () => {
  try { mock && mock.kill('SIGKILL'); } catch { }
  try { srv && srv.kill('SIGKILL'); } catch { }
};

process.on('uncaughtException', (e) => { console.error('FATAL', e); stopServices(); app.exit(2); });

app.whenReady().then(async () => {
  startServices();
  // 等健康检查真的通，不要盲等固定毫秒 —— 冷启动可能超过 1.4 秒
  const waitHealthy = async () => {
    for (let i = 0; i < 60; i++) {
      try {
        const r = await fetch('http://127.0.0.1:3000/api/health');
        if (r.ok) return true;
      } catch { }
      await sleep(150);
    }
    return false;
  };
  if (!(await waitHealthy())) { console.error('服务没起来'); stopServices(); app.exit(3); return; }
  const win = new BrowserWindow({ width: 1060, height: 780, show: true });
  const js = (c) => win.webContents.executeJavaScript(c);
  const shot = async (n) => fs.writeFileSync(path.join(OUT, n + '.png'), (await win.capturePage()).toPNG());


  // 配置走主进程 fetch，不要用 executeJavaScript 里的 fetch ——
  // 渲染进程的 fetch 会受页面 CSP 约束，偶发 Failed to fetch
  const setCfg = async (patch) => {
    const r = await fetch('http://127.0.0.1:3000/api/config', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch)
    });
    return r.json();
  };

  // 先配好一个可用的模型，再打开页面
  await setCfg({ baseUrl: 'http://127.0.0.1:4999', model: 'deepseek-chat', apiKey: 'sk-test-12345', systemPrompt: '' });

  await win.loadURL('http://127.0.0.1:3000/');
  await sleep(2400);

  console.log('\n=== 1. 徽标显示当前模型 ===');
  const b1 = await js(`(() => {
    const el = document.querySelector('#modelBadge');
    return { hidden: el.hidden, name: document.querySelector('#modelBadgeName').textContent, live: el.classList.contains('live'), title: el.title };
  })()`);
  check('徽标可见', b1.hidden === false);
  check('显示模型名 deepseek-chat', b1.name === 'deepseek-chat', b1.name);
  check('配置完整时是 live 状态（绿点）', b1.live === true);
  console.log('    title:', b1.title);
  await shot('01-badge');

  console.log('\n=== 2. 徽标不破坏 head 布局 ===');
  // 上一版的断言是查 scrollWidth > clientWidth —— 那是错的：
  // .chat-head 用 space-between，子元素被压缩时 scrollWidth 根本不会增长，
  // 于是标题被压成竖排、断言却报通过。现在直接量标题的实际高度和宽度比。
  const lay = await js(`(() => {
    const items = [...document.querySelectorAll('.head-actions > *')].filter(el => el.getBoundingClientRect().width > 0);
    const rects = items.map(el => { const r = el.getBoundingClientRect(); return { id: el.id, y: Math.round(r.y), w: Math.round(r.width) }; });
    const h1 = document.querySelector('.chat-head h1');
    const hr = h1.getBoundingClientRect();
    const cs = getComputedStyle(h1);
    const lineH = parseFloat(cs.lineHeight) || 26;
    return {
      rects,
      sameRow: new Set(rects.map(r => r.y)).size === 1,
      h1W: Math.round(hr.width), h1H: Math.round(hr.height),
      h1Lines: Math.max(1, Math.round(hr.height / lineH)),
      h1Text: h1.textContent,
      chatW: Math.round(document.querySelector('.chat').getBoundingClientRect().width)
    };
  })()`);
  console.log('   ', JSON.stringify(lay));
  check('徽标与三个按钮同处一行', lay.sameRow, lay.rects.map(r => `${r.id}:${r.w}px`).join(' '));
  check('标题只有一行（没被压成竖排）', lay.h1Lines === 1, `高 ${lay.h1H}px，约 ${lay.h1Lines} 行`);
  check('标题宽度足够容纳全文', lay.h1W >= 140, `${lay.h1W}px`);

  console.log('\n=== 3. 长模型名截断 ===');
  await setCfg({ model: 'deepseek-reasoner-preview-2026-extended' });
  await win.reload();
  await sleep(2400);
  const b2 = await js(`(() => {
    const el = document.querySelector('#modelBadge');
    const name = document.querySelector('#modelBadgeName');
    const r = el.getBoundingClientRect();
    return { w: Math.round(r.width), truncated: name.scrollWidth > name.clientWidth + 1, text: name.textContent };
  })()`);
  check('徽标宽度受限（<=150px）', b2.w <= 150, `${b2.w}px`);
  check('长名字被省略号截断', b2.truncated === true);
  await shot('02-long-name');

  console.log('\n=== 4. 点徽标能进设置页 ===');
  await js(`document.querySelector('#modelBadge').click()`);
  await sleep(700);
  check('设置页已打开', await js(`document.querySelector('#settingsPage').classList.contains('open')`));
  await js(`document.querySelector('#closeSettings').click()`);
  await sleep(300);

  console.log('\n=== 5. 未配置时徽标是灰的 ===');
  await setCfg({ apiKey: '' });
  await win.reload();
  await sleep(2300);
  const b3 = await js(`(() => {
    const el = document.querySelector('#modelBadge');
    return { hidden: el.hidden, live: el.classList.contains('live'), title: el.title };
  })()`);
  check('徽标仍可见（告诉用户接的是哪个模型）', b3.hidden === false);
  check('未配置 Key 时不显示绿点', b3.live === false);
  check('title 提示需要完成配置', /尚未填 Key/.test(b3.title), b3.title);
  await shot('03-no-key');

  console.log('\n=== 6. 完全没有模型名时徽标隐藏 ===');
  await setCfg({ model: '' });
  await win.reload();
  await sleep(2300);
  check('徽标隐藏', (await js(`document.querySelector('#modelBadge').hidden`)) === true);

  console.log(`\n${'='.repeat(46)}\n通过 ${pass} 项，失败 ${fail} 项\n${'='.repeat(46)}`);
  stopServices();
  app.exit(fail === 0 ? 0 : 1);
});