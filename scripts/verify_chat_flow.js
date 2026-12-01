// 完整聊天链路的真实 UI 验证：
//   未配置 → 发消息 → 自动弹设置页 → 填好保存 → 回来再发 → 拿到真实回复
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { spawn } = require('node:child_process');
const { app, BrowserWindow } = require('electron');

// 自包含：自己拉起 mock 上游和后端，并跑在独立数据目录。
// 原来这个脚本依赖外部先起服务，结果每次跑都改写用户的 server/data/config.json。
const ROOT = '/Users/qidianyun/Documents/company/games';
const TEST_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'assistant-chatflow-'));
const TEST_ENV = { ...process.env, ELECTRON_RUN_AS_NODE: '1', ASSISTANT_DATA_DIR: TEST_DATA };
delete TEST_ENV.NODE_OPTIONS;
let mockProc, srvProc;
const stopServices = () => {
  try { mockProc && mockProc.kill('SIGKILL'); } catch { }
  try { srvProc && srvProc.kill('SIGKILL'); } catch { }
  try { fs.rmSync(TEST_DATA, { recursive: true, force: true }); } catch { }
};

const OUT = '/tmp/chat_shots';
fs.mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const check = (n, c, e = '') => {
  if (c) { pass++; console.log(`  ✅ ${n}${e ? ' — ' + e : ''}`); } else { fail++; console.log(`  ❌ ${n}${e ? ' — ' + e : ''}`); }
};
process.on('uncaughtException', (e) => { console.error('FATAL', e.message); stopServices(); app.exit(2); });

async function send(js, text) {
  await js(`(() => {
    const i = document.querySelector('#input');
    i.value = ${JSON.stringify(text)};
    document.querySelector('#composer').dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
  })()`);
}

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
  const js = (c) => win.webContents.executeJavaScript(c);
  const shot = async (n) => fs.writeFileSync(path.join(OUT, n + '.png'), (await win.capturePage()).toPNG());

  console.log('\n=== 1. 未配置时的界面状态 ===');
  const s0 = await js(`document.querySelector('#status').textContent`);
  check('底部提示"模型未配置"', /未配置/.test(s0), s0);

  console.log('\n=== 2. 未配置时发消息 ===');
  await send(js, '你能帮我做什么');
  await sleep(1600);
  const r1 = await js(`(() => {
    const msgs = [...document.querySelectorAll('.message')].map(m => ({ cls: m.className, text: m.textContent.slice(0, 60) }));
    return {
      msgs,
      pendingLeft: document.querySelectorAll('.message.pending').length,
      settingsOpen: document.querySelector('#settingsPage').classList.contains('open'),
      bubble: document.querySelector('#bubble').textContent
    };
  })()`);
  console.log('   ', JSON.stringify(r1, null, 1));
  check('用户消息已上屏', r1.msgs.some(m => m.cls.includes('user') && m.text.includes('你能帮我做什么')));
  check('pending 占位已清除', r1.pendingLeft === 0);
  check('收到未配置引导语', r1.msgs.some(m => m.cls.includes('assistant') && /接上大脑/.test(m.text)), (r1.msgs.find(m => /接上大脑/.test(m.text)) || {}).text);
  check('自动打开了设置页', r1.settingsOpen === true);
  await shot('01-unconfigured');

  console.log('\n=== 3. 在设置页完成配置 ===');
  await js(`(() => {
    document.querySelector('#cfgBaseUrl').value = 'http://127.0.0.1:4999';
    document.querySelector('#cfgModel').value = 'mock-model';
    document.querySelector('#cfgApiKey').value = 'sk-good-key-123';
  })()`);
  await js(`document.querySelector('#saveConfig').click()`);
  // 等设置页自己关，不要盲等固定毫秒 —— 保存后有一次回填渲染，
  // 固定 sleep 会让这条断言时通过时不通过。
  let closed = false;
  for (let i = 0; i < 40; i++) {
    closed = await js(`!document.querySelector('#settingsPage').classList.contains('open')`);
    if (closed) break;
    await sleep(100);
  }
  check('保存后设置页已关闭', closed);

  console.log('\n=== 4. 再发一条，走真实模型 ===');
  await send(js, '你好，正式介绍一下自己');
  await sleep(2200);
  const r2 = await js(`(() => {
    const msgs = [...document.querySelectorAll('.message')].map(m => ({ cls: m.className, text: m.textContent.slice(0, 80) }));
    return { msgs, status: document.querySelector('#status').textContent, bond: document.querySelector('#bondText').textContent };
  })()`);
  console.log('   ', JSON.stringify(r2, null, 1));
  check('拿到模型回复', r2.msgs.some(m => /收到「你好，正式介绍一下自己」/.test(m.text)), (r2.msgs.slice(-1)[0] || {}).text);
  check('状态显示模型名', /mock-model/.test(r2.status), r2.status);
  check('亲和度已增加', /Lv\./.test(r2.bond), r2.bond);
  await shot('02-chat-ok');

  console.log('\n=== 5. 多轮上下文 ===');
  await send(js, '刚才我问了什么');
  await sleep(1800);
  const r3 = await js(`[...document.querySelectorAll('.message')].map(m => m.textContent.slice(0, 120))`);
  const lastReply = r3.slice(-1)[0] || '';
  console.log('   最后一轮回复:', lastReply);
  // mock 会回显 messages 条数，用来确认历史确实带上了
  const histCount = Number((lastReply.match(/历史=(\d+)条/) || [])[1] || 0);
  check('历史条数随轮次增长（>=6）', histCount >= 6, `历史=${histCount} 条`);

  console.log('\n=== 6. 悬浮模式下设置页不可见 ===');
  await js(`document.body.classList.add('compact')`);
  await sleep(300);
  const vis = await js(`getComputedStyle(document.querySelector('#settingsPage')).display`);
  check('compact 下设置页 display:none', vis === 'none', vis);
  await js(`document.body.classList.remove('compact')`);

  console.log(`\n${'='.repeat(46)}\n通过 ${pass} 项，失败 ${fail} 项\n${'='.repeat(46)}`);
  stopServices();
  app.exit(fail === 0 ? 0 : 1);
});