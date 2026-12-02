import {
  state, setMood, showBubble, updateBond, pose, statusEl,
  greet, pat, smile, toggleSit, rest, MOOD_LABEL, setSpin
} from '../stage/stage.js';
import { settingsApi } from '../settings/settings.js';

const messages = document.querySelector('#messages');
const input = document.querySelector('#input');

const add = (text, who) => {
  // 连续相同内容合并成一条，避免反复点同一个按钮堆出一堵墙。
  // pending（"正在思考…"）是临时占位，不参与合并。
  const last = messages.lastElementChild;
  if (who && !who.includes('pending') && last && last.dataset.text === text) {
    const n = Number(last.dataset.count || 1) + 1;
    last.dataset.count = n;
    last.textContent = `${text} ×${n}`;
    messages.scrollTop = messages.scrollHeight;
    return last;
  }
  const el = document.createElement('div');
  el.className = `message ${who}`;
  el.textContent = text;
  el.dataset.text = text;
  messages.appendChild(el);
  // 动作叙述只保留最近 40 条，真正的对话不限制
  if (who === 'log') {
    const logs = messages.querySelectorAll('.message.log');
    if (logs.length > 40) logs[0].remove();
  }
  messages.scrollTop = messages.scrollHeight;
  return el;
};

// 搜索结果旁注：默认收起，点开看每条结果的标题、摘要和链接。
// 这样"她到底查到了什么"是可验证的，而不是只能相信她。
const addSearchNote = (calls) => {
  const queries = [...new Set(calls.map(t => t.query).filter(Boolean))];
  const total = calls.reduce((n, t) => n + (t.count || 0), 0);
  const slowest = Math.max(0, ...calls.map(t => t.latency || 0));

  const wrap = document.createElement('div');
  wrap.className = 'message log search-note';

  const head = document.createElement('div');
  head.className = 'sn-head';
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'sn-toggle';
  btn.textContent = `联网查了：${queries.join('、') || '相关资料'}（${total} 条结果）`;
  const meta = document.createElement('span');
  meta.className = 'sn-meta';
  meta.textContent = `· ${slowest}ms · 点击查看原始结果`;
  head.append(btn, meta);

  const body = document.createElement('div');
  body.className = 'sn-body';

  for (const call of calls) {
    const items = call.results || [];
    if (!items.length) {
      const p = document.createElement('div');
      p.className = 'sn-empty';
      p.textContent = `「${call.query}」没有返回结果`;
      body.appendChild(p);
      continue;
    }
    for (const r of items) {
      const item = document.createElement('div');
      item.className = 'sn-item';
      const t = document.createElement('div');
      t.className = 'sn-title';
      t.textContent = r.title || '(无标题)';
      item.appendChild(t);
      if (r.content) {
        const c = document.createElement('div');
        c.className = 'sn-text';
        c.textContent = r.content;
        item.appendChild(c);
      }
      if (r.url) {
        // 链接点了在系统浏览器打开 —— 用户想核实来源时最直接的路径。
        // 优先用主进程的 openExternal（渲染进程受 sandbox 限制，不能直接开外部链接）。
        const u = document.createElement('a');
        u.className = 'sn-url';
        u.href = r.url;
        u.textContent = r.url;
        u.title = r.url;
        u.addEventListener('click', (e) => {
          if (window.desktop && window.desktop.openExternal) {
            e.preventDefault();
            window.desktop.openExternal(r.url);
          }
        });
        item.appendChild(u);
      }
      body.appendChild(item);
    }
  }

  btn.addEventListener('click', () => {
    const open = wrap.classList.toggle('open');
    meta.textContent = open ? '· 点击收起' : `· ${slowest}ms · 点击查看原始结果`;
  });

  wrap.append(head, body);
  messages.appendChild(wrap);
  messages.scrollTop = messages.scrollHeight;
  return wrap;
};

const setBusy = (value, mood) => {
  state.busy = value;
  if (value && mood) setMood(mood);
  if (!value) setMood(state.sleeping ? 'sleepy' : 'idle');
  // 发送键进入忙碌态，避免连点重复提交
  const send = document.querySelector('.send-btn');
  if (send) {
    send.disabled = Boolean(value);
    const lbl = send.lastChild;
    if (lbl && lbl.nodeType === 3) lbl.textContent = value ? ' 思考中…' : ' 发送';
  }
};

export function collectHistory(limit = 20) {
  const out = [];
  for (const el of messages.querySelectorAll('.message')) {
    if (el.classList.contains('log') || el.classList.contains('pending')) continue;
    const content = (el.dataset.text || el.textContent || '').trim();
    if (!content) continue;
    const role = el.classList.contains('user') ? 'user' : 'assistant';
    out.push({ role, content });
  }
  return out.slice(-limit);
}

export async function restoreMemory() {

  try {
    const res = await fetch('/api/memory');
    const data = await res.json();
    const turns = Array.isArray(data.turns) ? data.turns : [];
    if (!turns.length) {
      add('你好，我是你的 3D 智能助手。你可以输入一个想法，我会先接收并记录。', 'assistant');
      return;
    }
    for (const turn of turns.slice(-16)) {
      if (turn.role !== 'user' && turn.role !== 'assistant') continue;
      add(String(turn.content || ''), turn.role);
    }
    const facts = Array.isArray(data.facts) ? data.facts : [];
    if (facts.length) add(`我还记得 ${facts.length} 件你让我记住的事。`, 'log');
  } catch {
    add('你好，我是你的 3D 智能助手。你可以输入一个想法，我会先接收并记录。', 'assistant');
  }
}

export function bindChat() {
  const { updateModelBadge, openSettings, isSearchReady, setSearchReady } = settingsApi;

(async () => {
  try {
    const res = await fetch('/api/health');
    const data = await res.json();
    setSearchReady(Boolean(data.searchReady));
    statusEl.textContent = data.aiConfigured
      ? '模型已接入 · 语音功能待接入'
      : '模型未配置 · 点右上角齿轮开始';
    // health 里带上 model，徽标就不用等用户点开设置页才显示。
    // 没配置时只显示模型名（灰色），配置完整时才变绿。
    if (data.model) {
      updateModelBadge({ model: data.model, hasApiKey: Boolean(data.aiConfigured), baseUrl: data.aiConfigured ? 'x' : '' });
    }
  } catch {
    statusEl.textContent = '后端未连接';
  }
})();

// 未配置时点齿轮才能进设置页；悬浮窗里没有聊天区，也就没有入口，
// 所以这里不需要额外处理 compact。
document.querySelector('#act-hello').addEventListener('click', greet);
document.querySelector('#act-pat').addEventListener('click', pat);
document.querySelector('#act-smile').addEventListener('click', smile);
document.querySelector('#act-sit').addEventListener('click', toggleSit);
document.querySelector('#act-rest').addEventListener('click', rest);

document.querySelector('#voice').addEventListener('click', () => {
  state.lastActive = Date.now();
  setMood('curious', 2000);
  statusEl.textContent = '语音转文字接口已预留，后续接入';
  add('语音输入功能已预留，当前还不会调用识别服务。', 'assistant');
  showBubble('语音还没接好，先用文字聊吧。');
});

document.querySelector('#composer').addEventListener('submit', async (event) => {
  event.preventDefault();
  const text = input.value.trim();
  if (!text || state.busy) return;
  // 历史必须在 add(text, 'user') **之前**收集。
  // 服务端会把 text 作为最后一条 user 消息追加，如果历史里已经有它，
  // 模型会看到同一句话出现两次 —— 表现就是它开始重复问"你刚说什么"。
  const history = collectHistory(20);
  state.lastActive = Date.now();
  pose('wakeUp');
  add(text, 'user');
  input.value = '';
  setBusy(true, 'thinking');
  pose('thinkPose');
  setSpin(1.6);
  statusEl.textContent = '正在思考…';
  const pending = add('正在思考…', 'assistant pending');
  showBubble('让我想一想。', 8000);
  // 开了联网搜索时，这轮可能要几秒。给个"可能在上网查"的提示，
  // 否则用户会以为卡住了。不是精确状态，但比静止好。
  let searchingTimer = null;
  if (isSearchReady()) {
    searchingTimer = setTimeout(() => {
      if (pending.isConnected) {
        pending.textContent = '正在上网查资料…';
        statusEl.textContent = '联网搜索中…';
      }
    }, 1200);
  }
  try {
    const response = await fetch('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text,
        source: 'text',
        history,
        // 把当下状态一起带过去，她才知道自己现在是开心还是犯困、
        // 跟用户熟到什么程度。这是"角色感"最便宜的来源。
        mood: MOOD_LABEL[state.mood] || '待机',
        bond: Math.min(100, Math.floor(state.bond / 10))
      })
    });
    const data = await response.json();
    if (searchingTimer) clearTimeout(searchingTimer);
    if (!response.ok) throw new Error(data.error || '请求失败');
    pending.remove();
    setSpin(0);
    setBusy(false);

    // 还没填过配置：后端会回一条引导语，而不是报错。
    // 这时不要走"收到回复"的正向反馈（加亲和度、开心表情），
    // 否则用户会以为已经聊上了。
    if (data.status === 'unconfigured') {
      setMood('curious', 2400);
      add(data.reply, 'assistant');
      showBubble('我还没接上大脑呢。', 3200);
      statusEl.textContent = '模型未配置';
      // 直接开设置页，省得用户自己找齿轮
      openSettings();
      return;
    }

    setMood('speaking', 2600);
    pose('happyPose');
    // 嘴型持续时长按回复长度估，最短 1.2s，最长 8s
    pose('speakMouth', Math.min(8000, Math.max(1200, data.reply.length * 90)));
    add(data.reply, 'assistant');
    // 如果这轮真的联网了，把"查了什么"标出来，并且可展开看原始结果。
    // 用户在质疑"你到底查到了什么"时，能点到最底层的数据，
    // 而不是只能看到一个"查了 3 条结果"的结论。
    const used = (data.toolCalls || []).filter(t => t.ok);
    if (used.length) {
      addSearchNote(used);
    } else if ((data.toolCalls || []).length) {
      add('想联网查但没搜到，这次是按已有知识答的', 'log');
    }
    showBubble('说完了，你接着讲。');
    statusEl.textContent = data.model ? `已连接 · ${data.model}` : '后端已连接 · 数据已记录';
    updateBond(5);
  } catch (error) {
    pending.remove();
    setSpin(0);
    setBusy(false);
    setMood('annoyed', 2000);
    pose('shake');
    add(`暂时无法连接后端：${error.message}`, 'assistant');
    statusEl.textContent = '后端连接失败';
  }
});

}
