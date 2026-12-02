import {
  pin, mode, pose, controls,
  COMPACT_MAX_WIDTH, applyCameraLayout, markExplicitNormal
} from '../stage/stage.js';

export function bindWindow() {
// 按钮状态不靠文字长度变化来表达（"置顶：关"→"置顶：开"会让按钮宽度跳），
// 改用 aria-pressed 驱动配色 + 圆点，文字固定。
const updatePinLabel = (value) => {
  pin.setAttribute('aria-pressed', value ? 'true' : 'false');
  pin.title = value ? '已置顶 · 点击取消' : '让窗口始终显示在最前面';
};
const chatOnlyBtn = document.querySelector('#chatOnly');
const applyChatOnly = (on) => {
  document.body.classList.toggle('chat-only', on);
  chatOnlyBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
  chatOnlyBtn.title = on ? '显示左侧机器人' : '收起左侧机器人，只留聊天';
  try { localStorage.setItem('assistant-chat-only', on ? '1' : '0'); } catch {}
  requestAnimationFrame(() => pose('resize'));
};
try { applyChatOnly(localStorage.getItem('assistant-chat-only') === '1'); } catch {}
chatOnlyBtn.addEventListener('click', () => {
  applyChatOnly(!document.body.classList.contains('chat-only'));
});

const updateModeLabel = (value) => {
  const lbl = document.querySelector('#modeLabel');
  if (lbl) lbl.textContent = value ? '还原' : '悬浮';
  mode.setAttribute('aria-pressed', value ? 'true' : 'false');
  mode.title = value ? '还原成聊天窗口' : '切换到桌面角落的悬浮机器人模式';
};

const applyMode = (modeName) => {
  const compact = modeName === 'compact';
  document.body.classList.toggle('compact', compact);
  // 退出悬浮时把 <head> 那段的 boot 标记也撤掉。
  // 那段为了抢首帧用了 !important 内联样式，留着不放的话，
  // 一旦这个窗口要显示完整界面，背景会被它死死按在透明上。
  if (!compact) document.documentElement.classList.remove('compact-boot');
  updateModeLabel(compact);
  applyCameraLayout(compact);
  // 等窗口尺寸和 CSS 完成一轮布局后再同步 renderer，避免 UI 与模型错一拍。
  requestAnimationFrame(() => requestAnimationFrame(() => {
    pose('resize');
    controls.update();
  }));
};

if (window.desktop) {
  window.desktop.getAlwaysOnTop().then(updatePinLabel);
  // 初始同步。这里有三条信息源，优先级从高到低：
  //
  // 1) URL 上的 ?mode=compact —— 悬浮窗专用。
  //    悬浮窗是一个独立窗口，主进程在它加载前就知道它是什么模式。
  //    带上这个参数，页面第一帧就能是透明紧凑布局，不会先画出深色
  //    卡片再变透明（那就是用户看到的"闪一下"）。
  // 2) 窗口宽度 —— 硬事实。窄窗不可能是完整聊天布局。
  // 3) 主进程状态 —— 兜底。
  const urlCompact = new URLSearchParams(location.search).get('mode') === 'compact';
  window.desktop.getMode().then((value) => {
    const byWidth = window.innerWidth <= COMPACT_MAX_WIDTH;
    applyMode(urlCompact || byWidth || value ? 'compact' : 'normal');
  });
  // 状态以 aria-pressed 为准，不用文字内容判断（文字已固定成"置顶"）
  pin.addEventListener('click', async () => {
    const on = pin.getAttribute('aria-pressed') === 'true';
    updatePinLabel(await window.desktop.setAlwaysOnTop(!on));
  });
  // 切换模式。这里是"先有背景色、再消失"的真正修复点。
  //
  // 原来的写法是：
  //   await setMode(...)  ← 等主进程把窗口缩完
  //   然后才 applyMode    ← 这时才把页面变透明
  // 于是窗口已经缩成 360×400 了，页面还停在深色卡片布局上，
  // 用户在"缩小那一刻"看到的就是一整块深色，等下一帧才消失。
  //
  // 现在把顺序倒过来：先切样式（同步，立即生效），再让主进程缩窗口。
  // 缩小的时候页面已经是透明紧凑布局，深色根本来不及露出来。
  //
  // 而且缩小方向上样式只可能是"变透明"，先切一定不会更差；
  // 主进程返回后再用真实返回值校正一次，防止预判出错。
  mode.addEventListener('click', async () => {
    const target = !document.body.classList.contains('compact');
    // 记下用户意图。点"还原"时窗口还没放大（页面仍是 360 宽），
    // 必须立刻置位，否则宽度自愈会把这几十毫秒的窄窗误判成"该悬浮"。
    markExplicitNormal(!target);
    // 1. 先切样式：缩小方向立刻变透明，不等任何人
    applyMode(target ? 'compact' : 'normal');
    // 2. 再让主进程改窗口几何
    const value = await window.desktop.setMode(target);
    // 3. 用真实结果校正（正常情况下与 target 一致，这里只是兜底）
    markExplicitNormal(!value);
    applyMode(value ? 'compact' : 'normal');
  });
  // 主进程广播（托盘菜单等）同样是显式指令，以它为准并更新意图标记
  window.desktop.onModeChanged((modeName) => {
    markExplicitNormal(modeName !== 'compact');
    applyMode(modeName);
  });
}
}
