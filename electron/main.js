const { app, BrowserWindow, Tray, Menu, nativeImage, ipcMain, screen, shell, globalShortcut } = require('electron');
const path = require('path');
const { spawn } = require('child_process');
const http = require('http');

app.commandLine.appendSwitch('no-sandbox');
// 3D model-viewer 依赖 WebGL；不能禁用 GPU，否则模型会加载但无法渲染。

let mainWindow;
let compactWindow;
let tray;
let serverProcess;
let compactMode = false;
const settingsFile = path.join(app.getPath('userData'), 'settings.json');
let settings = { alwaysOnTop: false };

function loadSettings() {
  try { settings = { ...settings, ...JSON.parse(require('fs').readFileSync(settingsFile, 'utf8')) }; } catch {}
}

function saveSettings() {
  require('fs').mkdirSync(path.dirname(settingsFile), { recursive: true });
  require('fs').writeFileSync(settingsFile, JSON.stringify(settings, null, 2), 'utf8');
}

function setAlwaysOnTop(value) {
  settings.alwaysOnTop = Boolean(value);
  if (mainWindow) mainWindow.setAlwaysOnTop(settings.alwaysOnTop);
  saveSettings();
  if (tray) createTrayMenu();
}

// 渐变时长（毫秒）。淡出 + 淡入各 140ms，交叉约 280ms：
// 快到不拖沓，又足够让人眼看出"柔和地隐去 / 浮出来"，而不是"啪一下"。
const FADE_MS = 140;
const FADE_STEP_MS = 16; // 约 60fps

// 悬浮窗尺寸与边距（离屏幕右下角多少像素）
const COMPACT_W = 360;
const COMPACT_H = 400;
const COMPACT_MARGIN = 20;

// 把窗口不透明度在 duration 内从 from 平滑过渡到 to。
//
// 关键：必须逐帧 setOpacity，不能直接跳。直接跳到 0 就是"啪一下没了"，
// 正是要避免的突兀感。缓动函数用 easeInOutQuad（两端慢、中间快），
// 比线性更接近自然的光学淡入淡出。
function fadeOpacity(win, from, to, duration = FADE_MS) {
  return new Promise((resolve) => {
    if (!win || win.isDestroyed()) return resolve();
    if (process.platform !== 'darwin' && process.platform !== 'win32') return resolve();
    const steps = Math.max(1, Math.round(duration / FADE_STEP_MS));
    let i = 0;
    try { win.setOpacity(from); } catch { return resolve(); }
    const timer = setInterval(() => {
      if (!win || win.isDestroyed()) { clearInterval(timer); return resolve(); }
      i += 1;
      const t = i / steps;
      const eased = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
      try { win.setOpacity(Math.min(1, Math.max(0, from + (to - from) * eased))); } catch { clearInterval(timer); return resolve(); }
      if (i >= steps) { clearInterval(timer); resolve(); }
    }, FADE_STEP_MS);
  });
}

// 悬浮窗里只有机器人本体，没有聊天面板（body.compact .chat 是 display:none），
// 所以它是一个纯展示窗口，丢聊天记录也无所谓 —— 记录全在主窗里活着。
function createCompactWindow() {
  if (compactWindow && !compactWindow.isDestroyed()) return compactWindow;

  compactWindow = new BrowserWindow({
    width: COMPACT_W,
    height: COMPACT_H,
    // 尺寸从一开始就是小窗，这是透明能生效的前提（见 setCompactMode 注释）。
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false,
    resizable: false,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    // 千万不要加 skipTaskbar: true。
    // macOS 的 Dock 图标是按"整个 App"算的，不是按窗口。悬浮窗一旦被标记为
    // 不参与 Dock，主窗又被 hide()，系统就认为这个 App 已经没有窗口了，
    // 于是把 Dock 图标整个收掉 —— 实测 dock.isVisible 从 true 变 false，
    // 而且切回完整窗口后也不会自己回来。用户看到的就是"程序还在，图标没了"。
    // skipTaskbar 只在 Windows 任务栏有意义，macOS 上纯属副作用。
    alwaysOnTop: true,
    roundedCorners: false,
    title: '3D 智能聊天助手',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: path.join(__dirname, 'preload.js')
    }
  });

  // 悬浮窗始终置顶，且不允许被其它窗口盖住（避免点一下就沉下去找不回来）
  compactWindow.setAlwaysOnTop(true, 'floating');
  compactWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });

  compactWindow.loadURL('http://127.0.0.1:3000/?mode=compact');
  // 注意：这里**不能**在 ready-to-show 里 showInactive()。
  // 那样窗口会在主窗还在淡出的中途、以不透明度 1 突然蹦出来 —— 用户看到的是
  // 两个窗口短暂叠在一起（深色大窗 + 悬浮窗）。
  // 显示时机完全交给 setCompactMode，由它保证"主窗先彻底消失，再淡入悬浮窗"。
  // 悬浮窗是无边框的，页面里 body.compact 又把工具栏/聊天区全藏了，
  // 所以它身上没有任何按钮能退回完整窗口。给一个右键菜单兜底，
  // 否则用户切进去就只能靠托盘图标才能出来。
  compactWindow.webContents.on('context-menu', () => {
    Menu.buildFromTemplate([
      { label: '还原成聊天窗口', click: () => setCompactMode(false) },
      { type: 'separator' },
      { label: '退出', click: () => { app.isQuitting = true; app.quit(); } }
    ]).popup({ window: compactWindow });
  });
  compactWindow.on('closed', () => { compactWindow = null; });
  return compactWindow;
}

function positionCompactWindow() {
  if (!compactWindow || compactWindow.isDestroyed()) return;
  const workArea = screen.getPrimaryDisplay().workArea;
  compactWindow.setPosition(
    workArea.x + workArea.width - COMPACT_W - COMPACT_MARGIN,
    workArea.y + workArea.height - COMPACT_H - COMPACT_MARGIN
  );
}

function setCompactMode(value) {
  compactMode = Boolean(value);
  if (!mainWindow) return compactMode;

  // ============================================================
  // 为什么是"两个窗口"而不是"一个窗口改尺寸"（这段别删，是踩了血的）
  //
  // 老做法是把主窗口 setSize 缩成 360×400。实测发现：transparent:true 的
  // 窗口一旦被 setSize 缩小，Chromium 合成层就不再重新应用透明，整窗被
  // 涂成 #12151a 的深色卡片。那个深色不在 DOM 里 —— 把 body.innerHTML
  // 换成 <div>TEST</div> 它都还在，页面所有元素（含 canvas 四角）alpha
  // 全是 0。试过无效：setBackgroundColor、setHasShadow、hide→setSize→show、
  // invalidate()、color-scheme、去掉 titleBarStyle/visualEffectState/
  // trafficLightPosition、改 webPreferences。
  //
  // 唯一"看起来"有效的是缩完再 webContents.reload()，但实测 4 轮里只成功
  // 2 轮（50%），而且 reload 会清空聊天记录（记录只存在 DOM 里）。
  //
  // 真正的规律是：窗口"直接以小尺寸创建" → 透明正常；
  //              "从大尺寸 setSize 缩小" → 深色。
  //
  // 所以现在改用独立悬浮窗：它天生就是 360×400，走的是那条 100% 透明的
  // 路径。主窗则永远不 setSize、更不 reload —— 透明一直有效，聊天记录
  // 一直活着。切换只是"一个淡出隐藏、另一个淡入显示"，干净对称。
  // ============================================================

  if (compactMode) {
    const win = createCompactWindow();
    positionCompactWindow();
    if (process.platform === 'darwin' && mainWindow.setWindowButtonVisibility) {
      mainWindow.setWindowButtonVisibility(false);
    }

    // ============================================================
    // 顺序是关键，这里是"第一次切换会闪一下"的根治点。
    //
    // 错误顺序（之前）：
    //   主窗淡出 → mainWindow.hide() → 再等悬浮窗页面就绪 → 淡入
    // 第一次切换时悬浮窗要新建 + 加载页面，实测耗时约 155ms。而主窗淡出
    // 只要 140ms，hide() 之后悬浮窗还没上屏 —— 屏幕上有 **96ms 什么都没有**。
    // 第二次切换悬浮窗已存在，这段空窗就变成 0ms 了，所以只有第一次闪。
    //
    // 正确顺序（现在）：
    //   ① 悬浮窗以 opacity=0 先上屏（用户看不见，但窗口开始合成）
    //   ② 等它真的画出来
    //   ③ 才淡出主窗、hide
    //   ④ 最后淡入悬浮窗
    // 主窗会一直留在屏幕上直到悬浮窗就绪，所以**永远没有空窗**。
    // 悬浮窗在 opacity=0 期间虽然可见但完全透明，不会和主窗叠出脏画面。
    // ============================================================
    const EPS = 0.01;

    // ① 预热：以全透明状态把悬浮窗请上屏
    const warmUp = () => {
      if (!compactWindow || compactWindow.isDestroyed()) return;
      compactWindow.webContents.send('window:mode-changed', 'compact');
      // 顺序不能反：先 opacity=0 再 show，否则会有一帧以 opacity=1 露出来
      compactWindow.setOpacity(0);
      compactWindow.showInactive();
    };

    // ② 真正开始切换：主窗淡出 → hide → 悬浮窗淡入
    const doSwitch = () => {
      if (!mainWindow || mainWindow.isDestroyed()) return;
      fadeOpacity(mainWindow, 1, 0).then(() => {
        if (!mainWindow || mainWindow.isDestroyed()) return;
        mainWindow.hide();
        // 主窗一藏，系统会认为这个 App 没窗口了，把 Dock 图标收掉。
        // 必须显式要回来，否则切到机器人模式就找不到入口了。
        // dock.show() 是异步的，稍后再补一次，防止被 hide() 的收尾盖掉。
        if (process.platform === 'darwin' && app.dock) {
          app.dock.show();
          setTimeout(() => { if (!app.isQuitting && app.dock) app.dock.show(); }, 300);
        }
        if (compactWindow && !compactWindow.isDestroyed()) {
          fadeOpacity(compactWindow, compactWindow.getOpacity(), 1);
        }
      });
    };

    // 等悬浮窗"已经在屏幕上"再动手。
    // 首次创建时窗口还没上屏，用 show 事件 + 页面首帧双重确认；
    // 已经存在的情况下直接进入下一拍。
    if (!win.isVisible()) {
      warmUp();
      let started = false;
      const start = () => {
        if (started) return;
        started = true;
        // 再给一拍让窗口真正被合成器接管，否则会抓到"还没上屏"的瞬间
        setTimeout(doSwitch, 50);
      };
      // 就绪信号用 dom-ready，不要用 did-finish-load。
      // 这个页面在 did-finish-load 之前会加载 3D 模型（几 MB 的 glb），
      // 实测用 did-finish-load 会让整个切换卡在"主窗还亮着"的状态约 2.8 秒
      // —— 用户点了按钮，看上去两秒多没反应，比闪一下更难受。
      // dom-ready 时 DOM 和首帧布局已经就绪，配合窗口 opacity=0 预热，
      // 足够保证淡入时画的是真内容而不是空窗。
      let painted = false;
      let shown = false;
      const check = () => { if (painted && shown) start(); };
      win.once('show', () => { shown = true; check(); });
      const markPainted = () => { painted = true; check(); };
      if (win.webContents.isLoading()) {
        win.webContents.once('dom-ready', markPainted);
      } else {
        markPainted();
      }
      // 兜底：1.5s 内必须完成，绝不让用户觉得点了没反应
      setTimeout(start, 1500);
    } else {
      // 悬浮窗已经就绪（第二次及以后），走最短路径
      warmUp();
      setTimeout(doSwitch, 50);
    }
  } else {
    if (process.platform === 'darwin' && mainWindow.setWindowButtonVisibility) {
      mainWindow.setWindowButtonVisibility(true);
    }
    // 还原：淡出悬浮窗 → 主窗淡入。主窗缩回原尺寸的动作根本不存在，
    // 因为它从来没被改过，直接 show 就是原来那块 1180×760。
    //
    // 还原方向也是同样的思路，反过来：
    // ① 主窗先以 opacity=0 上屏（用户看不见，但已经在合成）
    // ② 再淡出悬浮窗、hide 它
    // ③ 最后淡入主窗
    // 这样"悬浮窗消失"和"主窗出现"之间也不会出现空窗。
    const warmUpMain = () => {
      if (!mainWindow || mainWindow.isDestroyed()) return;
      mainWindow.setOpacity(0);
      mainWindow.showInactive();
      mainWindow.webContents.send('window:mode-changed', 'normal');
    };

    const doBack = () => {
      if (!mainWindow || mainWindow.isDestroyed()) return;
      if (process.platform === 'darwin' && app.dock) app.dock.show();
      fadeOpacity(mainWindow, mainWindow.getOpacity(), 1).then(() => {
        if (!mainWindow || mainWindow.isDestroyed()) return;
        mainWindow.setOpacity(1);
        mainWindow.focus();
      });
    };

    if (compactWindow && !compactWindow.isDestroyed()) {
      // 主窗先隐形上屏，再让悬浮窗淡出，最后主窗淡入
      if (!mainWindow.isVisible()) {
        warmUpMain();
        setTimeout(() => {
          fadeOpacity(compactWindow, compactWindow.getOpacity(), 0).then(() => {
            if (compactWindow && !compactWindow.isDestroyed()) compactWindow.hide();
            doBack();
          });
        }, 50);
      } else {
        // 主窗已经可见（异常路径），直接交接
        fadeOpacity(compactWindow, compactWindow.getOpacity(), 0).then(() => {
          if (compactWindow && !compactWindow.isDestroyed()) compactWindow.hide();
          doBack();
        });
      }
    } else {
      warmUpMain();
      setTimeout(doBack, 50);
    }
  }
  createTrayMenu();
  return compactMode;
}

function startBackend() {
  return new Promise((resolve, reject) => {
    serverProcess = spawn(process.execPath, [path.join(__dirname, '..', 'server', 'index.js')], {
      cwd: path.join(__dirname, '..'),
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      stdio: ['ignore', 'inherit', 'inherit']
    });
    const startedAt = Date.now();
    const check = () => {
      const request = http.get('http://127.0.0.1:3000/api/health', (response) => {
        response.resume();
        if (response.statusCode === 200) return resolve();
        retry();
      });
      request.on('error', retry);
      request.setTimeout(500, () => { request.destroy(); retry(); });
    };
    const retry = () => {
      if (Date.now() - startedAt > 10000) return reject(new Error('后端启动超时'));
      setTimeout(check, 100);
    };
    serverProcess.once('error', reject);
    check();
  });
}

// ============================================================
// 后端看门狗
//
// 原来 startBackend() 只在启动时跑一次。后端一旦退出（崩溃、被外部 kill、
// 端口被占），前端页面就永久 `Failed to fetch` —— 因为页面是普通的
// http://127.0.0.1:3000，没有重连逻辑，只能重启整个应用才能恢复。
// 实测踩到过：调试时从外部 kill 掉 3000 端口，用户的聊天窗口就此失联。
//
// 现在监听子进程退出，自动重启。限制连续重启次数，避免端口被别的程序
// 长期占用时变成无限重启风暴。
// ============================================================
let backendRestarts = 0;
const MAX_BACKEND_RESTARTS = 5;

function watchBackend() {
  if (!serverProcess) return;
  serverProcess.once('exit', (code, signal) => {
    if (app.isQuitting) return;
    backendRestarts += 1;
    if (backendRestarts > MAX_BACKEND_RESTARTS) {
      console.error(`[backend] 已重启 ${MAX_BACKEND_RESTARTS} 次仍退出，停止重试（code=${code}, signal=${signal}）`);
      return;
    }
    console.error(`[backend] 意外退出（code=${code}, signal=${signal}），1 秒后重启（第 ${backendRestarts} 次）`);
    setTimeout(() => {
      if (app.isQuitting) return;
      startBackend()
        .then(() => {
          watchBackend();
          // 后端回来后让页面自己刷新一次，否则页面还停在断连状态
          if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.reload();
        })
        .catch((error) => console.error('[backend] 重启失败:', error.message));
    }, 1000);
  });
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1180,
    height: 760,
    minWidth: 860,
    minHeight: 620,
    show: false,
    alwaysOnTop: settings.alwaysOnTop,
    title: '3D 智能聊天助手',
    // 窗口底色永远保持全透明，运行期间不要用 setBackgroundColor 改它。
    // 正常模式的深色由页面 body 自己铺，窗口底色被完全盖住，设成深色没有收益；
    // 反而在切到悬浮窗时会残留一瞬，表现为"缩小时先整块变深，过一下才消失"。
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false,
    // 使用隐藏标题栏，让页面自己的顶部栏覆盖整个窗口，避免 macOS 原生透明标题区露出桌面。
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 14, y: 10 },
    visualEffectState: 'active',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: path.join(__dirname, 'preload.js')
    }
  });

  mainWindow.loadURL('http://127.0.0.1:3000/');
  // 本地看报错：Option+Command+I（Windows 是 Ctrl+Shift+I）。
  // 页面脚本的报错、接口返回都在这里，不用再猜界面上那一句"连接失败"。
  mainWindow.webContents.on('before-input-event', (_event, input) => {
    const key = (input.key || '').toLowerCase();
    const mac = input.meta && input.alt && key === 'i';
    const win = input.control && input.shift && key === 'i';
    if (input.type === 'keyDown' && (mac || win)) mainWindow.webContents.toggleDevTools();
  });
  if (process.platform === 'darwin' && mainWindow.setWindowButtonVisibility) mainWindow.setWindowButtonVisibility(true);
  mainWindow.once('ready-to-show', () => mainWindow.show());
  // 点击窗口左上角关闭按钮时真正退出，避免用户以为已经退出但进程仍驻留。
  mainWindow.on('close', () => {
    if (!app.isQuitting) {
      app.isQuitting = true;
      app.quit();
    }
  });
}

function showMainWindow() {
  // 悬浮模式下主窗是隐藏的。此时若要求"显示助手"，必须先退出悬浮模式，
  // 否则会出现主窗和悬浮窗同时存在、两个都以为自己是当前窗口的混乱状态。
  if (compactMode) {
    setCompactMode(false);
    return;
  }
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.show();
  mainWindow.focus();
}

function createTrayMenu() {
  if (process.platform === 'darwin' && app.dock) {
    app.dock.setMenu(Menu.buildFromTemplate([
      { label: '切换到机器人悬浮模式', enabled: !compactMode, click: () => setCompactMode(true) },
      { label: '恢复完整聊天窗口', enabled: compactMode, click: () => setCompactMode(false) }
    ]));
  }
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '显示助手', click: showMainWindow },
    { label: '打开开发者工具', click: () => { if (mainWindow && !mainWindow.isDestroyed()) { mainWindow.show(); mainWindow.webContents.openDevTools({ mode: 'detach' }); } } },
    { label: '隐藏窗口', click: () => { if (mainWindow) mainWindow.hide(); } },
    { type: 'separator' },
    { label: '窗口置顶', type: 'checkbox', checked: settings.alwaysOnTop, click: (item) => setAlwaysOnTop(item.checked) },
    { label: '切换到机器人悬浮模式', enabled: !compactMode, click: () => setCompactMode(true) },
    { label: '恢复完整聊天窗口', enabled: compactMode, click: () => setCompactMode(false) },
    { type: 'separator' },
    { label: '退出', click: () => { app.isQuitting = true; app.quit(); } }
  ]));
}

function createTray() {
  tray = new Tray(nativeImage.createEmpty());
  tray.setToolTip('3D 智能聊天助手');
  createTrayMenu();
  tray.on('double-click', showMainWindow);
}

ipcMain.handle('window:get-always-on-top', () => settings.alwaysOnTop);
ipcMain.handle('window:set-always-on-top', (_event, value) => {
  setAlwaysOnTop(value);
  return settings.alwaysOnTop;
});
ipcMain.handle('window:get-mode', () => compactMode);
ipcMain.handle('window:set-mode', (_event, value) => setCompactMode(value));

// 打开外部链接。只放行 http/https —— 否则页面里任意一段 XSS 就能通过
// file:// 或自定义协议拉起本机程序，这是实打实的提权路径。
ipcMain.handle('shell:open-external', async (_event, url) => {
  try {
    const parsed = new URL(String(url));
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      console.warn('[shell] 拒绝打开非 http(s) 链接:', url);
      return false;
    }
    await shell.openExternal(parsed.href);
    return true;
  } catch {
    return false;
  }
});

app.whenReady().then(async () => {
  loadSettings();
  try {
    await startBackend();
    watchBackend();
    createWindow();
    createTray();
  } catch (error) {
    const errorWindow = new BrowserWindow({ width: 560, height: 260, title: '启动失败', backgroundColor: '#0c171b' });
    errorWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(`<body style="font-family:sans-serif;padding:28px;background:#0c171b;color:#e8f3f3"><h2>后端启动失败</h2><p>${error.message}</p><p>请关闭程序后重试。</p></body>`)}`);
  }
});

// 悬浮模式下主窗是隐藏的，此时点 Dock 图标若不处理就毫无反应，
// 用户会以为程序卡死了。统一走 showMainWindow（它会先退出悬浮模式）。
app.on('activate', () => showMainWindow());

app.on('window-all-closed', (event) => event.preventDefault());
app.on('before-quit', () => {
  app.isQuitting = true;
  if (serverProcess && !serverProcess.killed) serverProcess.kill();
});
