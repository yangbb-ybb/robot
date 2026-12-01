const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('desktop', {
  getAlwaysOnTop: () => ipcRenderer.invoke('window:get-always-on-top'),
  setAlwaysOnTop: (value) => ipcRenderer.invoke('window:set-always-on-top', Boolean(value)),
  getMode: () => ipcRenderer.invoke('window:get-mode'),
  setMode: (value) => ipcRenderer.invoke('window:set-mode', Boolean(value)),
  onModeChanged: (callback) => ipcRenderer.on('window:mode-changed', (_event, mode) => callback(mode)),
  // 在系统浏览器打开外部链接（搜索结果的来源页）。
  // 必须走主进程：渲染进程 sandbox 下不能自己开外部链接。
  openExternal: (url) => ipcRenderer.invoke('shell:open-external', String(url))
});
