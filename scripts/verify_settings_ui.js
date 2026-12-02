// 设置页交互回归：点预设、填人设、测试连接、保存、清空 Key
// 全部在真实 Electron 渲染进程里跑，断言打到 DOM 和网络两端。
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { spawn } = require('node:child_process');
const { app, BrowserWindow } = require('electron');

// 自包含 + 数据隔离：自己拉起 mock 上游和后端，跑在临时目录里。
// 绝不读写 server/data/config.json —— 那是用户的真实配置。
const ROOT = '/Users/qidianyun/Documents/company/games';
const TEST_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'assistant-setui-'));
const TEST_ENV = { ...process.env, ELECTRON_RUN_AS_NODE: '1', ASSISTANT_DATA_DIR: TEST_DATA };
delete TEST_ENV.NODE_OPTIONS;

let mockProc, srvProc;
const stopServices = () => {
  try { mockProc && mockProc.kill('SIGKILL'); } catch { }
  try { srvProc && srvProc.kill('SIGKILL'); } catch { }
  try { fs.rmSync(TEST_DATA, { recursive: true, force: true }); } catch { }
};

const OUT = '/tmp/settings_shots2';
fs.mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let pass = 0, fail = 0;
const check = (name, cond, extra = '') => {
  if (cond) { pass++; console.log(`  ✅ ${name}${extra ? ' — ' + extra : ''}`); }
  else { fail++; console.log(`  ❌ ${name}${extra ? ' — ' + extra : ''}`); }
};

process.on('uncaughtException', (e) => { console.error('FATAL', e.message); stopServices(); app.exit(2); });

app.whenReady().then(async () => {
  mockProc = spawn(process.execPath, ['/tmp/mock_upstream.js'], { stdio: 'ignore', env: TEST_ENV });
  srvProc = spawn(process.execPath, ['server/index.js'], { cwd: ROOT, stdio: 'ignore', env: TEST_ENV });
  let up = false;
  for (let i = 0; i < 70; i++) {
    try { const r = await fetch('http://127.0.0.1:3000/api/health'); if (r.ok) { up = true; break; } } catch { }
    await sleep(150);
  }
  if (!up) { console.error('测试服务没起来'); stopServices(); app.exit(3); return; }

  const win = new BrowserWindow({ width: 1000, height: 780, show: true });
  await win.loadURL('http://127.0.0.1:3000/');
  await sleep(2200);
  const js = (code) => win.webContents.executeJavaScript(code);
  const shot = async (name) => fs.writeFileSync(path.join(OUT, name + '.png'), (await win.capturePage()).toPNG());

  console.log('\n=== 1. 齿轮入口 ===');
  const hasBtn = await js(`!!document.querySelector('#openSettings')`);
  check('设置按钮存在', hasBtn);
  await js(`document.querySelector('#openSettings').click()`);
  await sleep(300);
  await js(`document.querySelector('#openModelConfig').click()`);
  await sleep(800);
  check('设置页已打开', await js(`document.querySelector('#settingsPage').classList.contains('open')`));
  await shot('01-open');

  console.log('\n=== 2. 人设状态提示 ===');
  const p1 = await js(`({ text: document.querySelector('#personaState').textContent, btn: document.querySelector('#fillDefaultPersona').textContent })`);
  check('空人设时提示"使用默认"', /默认/.test(p1.text), p1.text);
  check('按钮文案是"填入默认人设"', p1.btn === '填入默认人设', p1.btn);

  await js(`document.querySelector('#fillDefaultPersona').click()`);
  await sleep(250);
  const p2 = await js(`({
    len: document.querySelector('#cfgPersona').value.length,
    text: document.querySelector('#personaState').textContent,
    btn: document.querySelector('#fillDefaultPersona').textContent
  })`);
  check('已填入默认人设文本', p2.len > 100, `${p2.len} 字`);
  check('提示变成"已自定义"', /已自定义/.test(p2.text), p2.text);
  check('按钮变成"还原为默认"', p2.btn === '还原为默认人设', p2.btn);
  await shot('02-persona-filled');

  await js(`document.querySelector('#fillDefaultPersona').click()`);
  await sleep(250);
  const p3 = await js(`({ len: document.querySelector('#cfgPersona').value.length, text: document.querySelector('#personaState').textContent })`);
  check('再点一次清空回默认', p3.len === 0 && /默认/.test(p3.text), `len=${p3.len}`);

  console.log('\n=== 3. 预设套用 ===');
  await js(`document.querySelector('[data-preset="deepseek"]').click()`);
  await sleep(250);
  const pre = await js(`({
    url: document.querySelector('#cfgBaseUrl').value,
    chip: document.querySelector('[data-preset="deepseek"]').getAttribute('aria-pressed'),
    note: document.querySelector('#settingsNote').textContent
  })`);
  check('地址已填 DeepSeek', pre.url === 'https://api.deepseek.com/v1', pre.url);
  check('预设 chip 高亮', pre.chip === 'true');
  check('底部有反馈文案', /DeepSeek/.test(pre.note), pre.note);

  console.log('\n=== 4. 测试连接（错误 Key）===');
  await js(`(() => {
    document.querySelector('#cfgBaseUrl').value = 'http://127.0.0.1:4999';
    document.querySelector('#cfgApiKey').value = 'bad-key';
    document.querySelector('#cfgModel').value = 'mock-model';
  })()`);
  await js(`document.querySelector('#testConfig').click()`);
  await sleep(1200);
  const t1 = await js(`({ note: document.querySelector('#settingsNote').textContent, cls: document.querySelector('#settingsNote').className })`);
  check('提示连接失败', /失败/.test(t1.note), t1.note.slice(0, 50));
  check('错误态样式', /err/.test(t1.cls), t1.cls);
  await shot('03-test-fail');

  console.log('\n=== 5. 测试连接（正确 Key）===');
  await js(`document.querySelector('#cfgApiKey').value = 'sk-good-key-123'`);
  await js(`document.querySelector('#testConfig').click()`);
  await sleep(1200);
  const t2 = await js(`({ note: document.querySelector('#settingsNote').textContent, cls: document.querySelector('#settingsNote').className })`);
  check('提示连接成功', /成功/.test(t2.note), t2.note);
  check('成功态样式', /ok/.test(t2.cls), t2.cls);
  await shot('04-test-ok');

  console.log('\n=== 6. 保存 ===');
  await js(`document.querySelector('#saveConfig').click()`);
  await sleep(1200);
  const sv = await js(`({
    note: document.querySelector('#settingsNote').textContent,
    keyPh: document.querySelector('#cfgApiKey').placeholder,
    keyVal: document.querySelector('#cfgApiKey').value,
    keyHint: document.querySelector('#keyHint').textContent,
    status: document.querySelector('#status').textContent,
    open: document.querySelector('#settingsPage').classList.contains('open')
  })`);
  check('提示已保存', /已保存/.test(sv.note), sv.note);
  check('Key 输入框已清空', sv.keyVal === '');
  check('Key 占位显示掩码', /••••/.test(sv.keyPh), sv.keyPh);
  check('输入框里没有明文 Key', !sv.keyVal.includes('sk-'));
  check('底部状态已更新', /模型已接入/.test(sv.status), sv.status);
  check('保存后自动关闭设置页', sv.open === false);
  await shot('05-after-save');

  console.log('\n=== 7. Esc 关闭 ===');
  await js(`document.querySelector('#openSettings').click()`);
  await sleep(600);
  await js(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
  await sleep(300);
  check('Esc 能关闭设置页', (await js(`document.querySelector('#settingsPage').classList.contains('open')`)) === false);

  console.log('\n=== 8. 窄窗布局（620px，聊天区仍在）===');
  win.setSize(620, 760);
  await sleep(900);
  const narrow = await js(`(() => {
    const btns = [...document.querySelectorAll('.head-actions .icon-btn')];
    const rects = btns.map(b => { const r = b.getBoundingClientRect(); return { id: b.id, y: Math.round(r.y), w: Math.round(r.width), vis: r.width > 0 }; });
    return { rects, visible: rects.filter(r => r.vis).length, sameRow: new Set(rects.filter(r => r.vis).map(r => r.y)).size === 1, compact: document.body.classList.contains('compact') };
  })()`);
  console.log('   ', JSON.stringify(narrow));
  check('620px 时按钮都可见（未进悬浮）', narrow.visible === 3, `可见 ${narrow.visible} 个`);
  check('三个按钮仍在同一行', narrow.sameRow);
  await shot('06-narrow-620');

  console.log('\n=== 9. 收敛：管理台不回落明文 ===');
  const cfg = await js(`fetch('/api/config').then(r => r.json())`);
  check('config 接口无明文 Key', !JSON.stringify(cfg).includes('sk-good-key-123'));
  check('hasApiKey=true', cfg.config.hasApiKey === true);

  console.log(`\n${'='.repeat(46)}\n通过 ${pass} 项，失败 ${fail} 项\n${'='.repeat(46)}`);
  stopServices();
  app.exit(fail === 0 ? 0 : 1);
});