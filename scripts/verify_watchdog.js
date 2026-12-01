// 端到端验证后端看门狗：用真实入口 `electron .` 启动应用，
// 从外部杀掉 3000 端口，观察是否自动重启并恢复健康。
const { spawn, execSync } = require('node:child_process');
const http = require('node:http');
const fs = require('node:fs');

const ROOT = '/Users/qidianyun/Documents/company/games';
const LOG = '/tmp/watchdog_e2e.log';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const healthy = () => new Promise((resolve) => {
  const req = http.get('http://127.0.0.1:3000/api/health', (res) => { res.resume(); resolve(res.statusCode === 200); });
  req.on('error', () => resolve(false));
  req.setTimeout(600, () => { req.destroy(); resolve(false); });
});

const waitHealthy = async (limit = 80) => {
  for (let i = 0; i < limit; i++) { if (await healthy()) return true; await sleep(150); }
  return false;
};

(async () => {
  let pass = 0, fail = 0;
  const check = (n, c, e = '') => {
    if (c) { pass++; console.log(`  ✅ ${n}${e ? ' — ' + e : ''}`); } else { fail++; console.log(`  ❌ ${n}${e ? ' — ' + e : ''}`); }
  };

  // 确保端口干净
  try { execSync('lsof -ti:3000 -sTCP:LISTEN | xargs kill -9', { stdio: 'ignore' }); } catch { }
  await sleep(500);

  fs.writeFileSync(LOG, '');
  const out = fs.openSync(LOG, 'a');
  const appProc = spawn(ROOT + '/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron', ['.'], {
    cwd: ROOT,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined },
    stdio: ['ignore', out, out],
    detached: true   // 独立进程组，方便整组回收
  });
  delete process.env.ELECTRON_RUN_AS_NODE;

  try {
    console.log('\n=== 1. 应用启动，后端就绪 ===');
    check('后端已就绪', await waitHealthy(100));

    console.log('\n=== 2. 从外部杀掉后端 ===');
    try { execSync('lsof -ti:3000 -sTCP:LISTEN | xargs kill -9', { stdio: 'ignore' }); } catch { }
    await sleep(700);
    check('后端已确认死亡', (await healthy()) === false);

    console.log('\n=== 3. 看门狗自动恢复 ===');
    const back = await waitHealthy(120);
    check('后端自动重启成功', back);

    if (back) {
      console.log('\n=== 4. 恢复后接口可用 ===');
      const r = await fetch('http://127.0.0.1:3000/api/chat', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: '恢复测试' })
      });
      const d = await r.json();
      check('聊天接口正常响应', r.ok && typeof d.reply === 'string', `status=${d.status || 'n/a'}`);
    }

    const log = fs.readFileSync(LOG, 'utf8');
    check('日志中出现重启记录', /意外退出|重启/.test(log), (log.match(/\[backend\][^\n]*/) || [''])[0]);
  } finally {
    // 只杀自己 spawn 的那个进程树。
    // 千万别用 pkill -f 'games/node_modules/electron' —— 本脚本自己就是
    // 通过 Electron 跑的，那个模式会连自己一起杀掉（退出码 137）。
    try { process.kill(-appProc.pid, 'SIGTERM'); } catch { }
    try { appProc.kill('SIGTERM'); } catch { }
    await sleep(900);
    try { execSync('lsof -ti:3000 -sTCP:LISTEN | xargs kill -9', { stdio: 'ignore' }); } catch { }
    console.log(`\n${'='.repeat(46)}\n通过 ${pass} 项，失败 ${fail} 项\n${'='.repeat(46)}`);
    process.exit(fail === 0 ? 0 : 1);
  }
})();