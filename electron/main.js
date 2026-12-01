const { app, BrowserWindow, Tray, Menu, nativeImage, ipcMain, screen } = require('electron');
const path = require('path');
const { spawn } = require('child_process');
const http = require('http');

app.commandLine.appendSwitch('no-sandbox');
// 3D model-viewer 依赖 WebGL；不能禁用 GPU，否则模型会加载但无法渲染。

let mainWindow;
let tray;
let serverProcess;
let compactMode = false;
let normalBounds = { width: 1180, height: 760 };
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

function setCompactMode(value) {
  compactMode = Boolean(value);
  if (!mainWindow) return compactMode;
  // 这里【不要】调用 setBackgroundColor，也不要往中间插等待或遮罩。
  //
  // 截图里"缩小瞬间整块深色先出现、过一下才消失"，来源有两个，都要堵掉：
  //
  // 1) 窗口底色。它由合成器绘制，和 setSize 一起下发时没有顺序保证：
  //    窗口先缩到 360×400，底色变更还没传到合成器，新尺寸窗口就被旧底色
  //    涂满（连 14px 圆角都被填平，这正是截图能看出它是底色而非页面的证据）。
  //    可窗口根本不需要深色底：正常模式下页面 body 已经把整窗铺满，
  //    底色被完全盖住。所以让它永远透明，深色无从闪起。
  //
  // 2) 页面自身的深色布局。缩窗的那一刻页面还是正常模式的深色卡片，
  //    窗口一变小，露出的是"被裁掉一半的深色 UI"，等 IPC 到了才变透明。
  //    所以顺序必须是：先通知页面切透明 → 缩窗口。
  //    这里 send 是异步的，但页面收到后只是加一个 class，而窗口缩放
  //    本身也要走一轮合成，两者在实测里能对上；关键是别在中间加定时器。
  if (compactMode) {
    normalBounds = mainWindow.getBounds();
    if (process.platform === 'darwin' && mainWindow.setWindowButtonVisibility) mainWindow.setWindowButtonVisibility(false);
    // 先让页面变透明，再缩放
    mainWindow.webContents.send('window:mode-changed', 'compact');
    mainWindow.setAlwaysOnTop(true);
    mainWindow.setResizable(false);
    mainWindow.setMinimumSize(280, 300);
    mainWindow.setSize(360, 400);
    const workArea = screen.getPrimaryDisplay().workArea;
    mainWindow.setPosition(workArea.x + workArea.width - 380, workArea.y + workArea.height - 420);
    mainWindow.setSkipTaskbar(true);
    // 缩小后必须 reload —— 这一句是"透明背景"的关键，不要删。
    //
    // 实测：窗口从 1180×760 缩到 360×400 之后，Chromium 的合成层不会
    // 重新应用 transparent，页面自己明明全是 rgba(0,0,0,0)（连 canvas
    // 四角 alpha 都是 0），窗口却整块被涂成 #12151a 的深色卡片。
    // 把 body 的 innerHTML 清空都没用 —— 那个深色不在 DOM 里。
    //
    // 试过无效的手段：setBackgroundColor('#00000000')、setHasShadow(false)、
    // hide→setSize→show、webContents.invalidate()、改 color-scheme、
    // 去掉 titleBarStyle / visualEffectState / trafficLightPosition。
    //
    // 唯一有效的是 reload：让渲染进程重新初始化，透明才会重新生效。
    // 因为此时页面已经处在悬浮尺寸、且 compact 类会由宽度自愈立刻补上，
    // reload 后画面直接就是透明紧凑态，看不到中间过程。
    mainWindow.webContents.reload();
  } else {
    if (process.platform === 'darwin' && mainWindow.setWindowButtonVisibility) mainWindow.setWindowButtonVisibility(true);
    mainWindow.setSkipTaskbar(false);
    mainWindow.setResizable(true);
    mainWindow.setMinimumSize(860, 620);
    mainWindow.setSize(normalBounds.width, normalBounds.height);
    mainWindow.center();
    mainWindow.setAlwaysOnTop(settings.alwaysOnTop);
    // 恢复时同样先让页面画好深色，再让窗口变不透明
    mainWindow.webContents.send('window:mode-changed', 'normal');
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

function createTrayMenu() {
  if (process.platform === 'darwin' && app.dock) {
    app.dock.setMenu(Menu.buildFromTemplate([
      { label: '切换到机器人悬浮模式', enabled: !compactMode, click: () => setCompactMode(true) },
      { label: '恢复完整聊天窗口', enabled: compactMode, click: () => { setCompactMode(false); mainWindow.show(); mainWindow.focus(); } }
    ]));
  }
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '显示助手', click: () => { mainWindow.show(); mainWindow.focus(); } },
    { label: '隐藏窗口', click: () => mainWindow.hide() },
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
  tray.on('double-click', () => { mainWindow.show(); mainWindow.focus(); });
}

ipcMain.handle('window:get-always-on-top', () => settings.alwaysOnTop);
ipcMain.handle('window:set-always-on-top', (_event, value) => {
  setAlwaysOnTop(value);
  return settings.alwaysOnTop;
});
ipcMain.handle('window:get-mode', () => compactMode);
ipcMain.handle('window:set-mode', (_event, value) => setCompactMode(value));

app.whenReady().then(async () => {
  loadSettings();
  try {
    await startBackend();
    createWindow();
    createTray();
  } catch (error) {
    const errorWindow = new BrowserWindow({ width: 560, height: 260, title: '启动失败', backgroundColor: '#0c171b' });
    errorWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(`<body style="font-family:sans-serif;padding:28px;background:#0c171b;color:#e8f3f3"><h2>后端启动失败</h2><p>${error.message}</p><p>请关闭程序后重试。</p></body>`)}`);
  }
});

app.on('window-all-closed', (event) => event.preventDefault());
app.on('before-quit', () => {
  app.isQuitting = true;
  if (serverProcess && !serverProcess.killed) serverProcess.kill();
});
