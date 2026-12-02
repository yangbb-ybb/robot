import { statusEl } from '../stage/stage.js';

export const settingsApi = {};

const settingsPage = document.querySelector('#settingsPage');
const settingsNote = document.querySelector('#settingsNote');
const settingsTitle = document.querySelector('#settingsTitle');
const settingsBack = document.querySelector('#settingsBack');
const settingsFoot = document.querySelector('#settingsFoot');
const cfgBaseUrl = document.querySelector('#cfgBaseUrl');
const cfgApiKey = document.querySelector('#cfgApiKey');
const cfgModel = document.querySelector('#cfgModel');
const cfgTemp = document.querySelector('#cfgTemp');
const cfgTempVal = document.querySelector('#cfgTempVal');
const keyHint = document.querySelector('#keyHint');
const presetChips = document.querySelector('#presetChips');
const personaState = document.querySelector('#personaState');
const fillDefaultPersona = document.querySelector('#fillDefaultPersona');
const cfgPersona = document.querySelector('#cfgPersona');

// ---- 联网搜索 ----
const cfgSearchEnabled = document.querySelector('#cfgSearchEnabled');
const cfgSearchProvider = document.querySelector('#cfgSearchProvider');
const cfgSearchKey = document.querySelector('#cfgSearchKey');
const cfgSearchBase = document.querySelector('#cfgSearchBase');
const searchFields = document.querySelector('#searchFields');
const searchKeyField = document.querySelector('#searchKeyField');
const searchBaseField = document.querySelector('#searchBaseField');
const providerHint = document.querySelector('#providerHint');
const searchKeyHint = document.querySelector('#searchKeyHint');
const searchStateText = document.querySelector('#searchStateText');
const searchTestState = document.querySelector('#searchTestState');

let searchHasKey = false;   // 服务端是否已存了搜索 Key
let searchKeyCleared = false;

const PROVIDER_INFO = {
  mock: { hint: '不联网，返回固定样例。用来确认整条链路能跑通 —— 选它也能让她"查"，但内容是假的。', needsKey: false },
  tavily: { hint: '专为 AI 设计，返回内容已含正文摘要，最适合直接喂给模型。有免费额度。', needsKey: true },
  serper: { hint: '基于 Google 结果，覆盖广。只返回标题和摘要，正文要再抓。', needsKey: true },
  bocha: { hint: '国内可直连，中文内容质量较好。', needsKey: true }
};

// 根据服务商切换字段可见性和提示文案
const syncSearchFields = () => {
  const on = cfgSearchEnabled.checked;
  searchFields.hidden = !on;
  const p = cfgSearchProvider.value;
  const info = PROVIDER_INFO[p] || PROVIDER_INFO.mock;

  providerHint.textContent = info.hint;
  searchKeyField.hidden = !info.needsKey;
  searchBaseField.hidden = p === 'mock';

  if (info.needsKey) {
    if (searchHasKey && !searchKeyCleared) {
      cfgSearchKey.placeholder = '已保存（留空不修改）';
      searchKeyHint.textContent = '已保存搜索 Key。留空表示不修改，重新输入则覆盖。';
      searchKeyHint.className = 'hint ok';
    } else {
      cfgSearchKey.placeholder = '粘贴搜索服务的 Key';
      searchKeyHint.textContent = '搜索服务的 Key 和对话模型的 Key 是两回事，需要单独申请。';
      searchKeyHint.className = 'hint';
    }
  }

  searchStateText.textContent = on
    ? `已开启 · 当前用 ${cfgSearchProvider.options[cfgSearchProvider.selectedIndex].textContent}`
    : '关闭时她的知识只有训练数据';
  searchStateText.className = 'switch-hint' + (on ? ' on' : '');
};

const fillSearchForm = (config) => {
  const s = (config && config.search) || {};
  cfgSearchEnabled.checked = Boolean(s.enabled);
  const p = s.provider || 'mock';
  if (PROVIDER_INFO[p]) cfgSearchProvider.value = p;
  cfgSearchBase.value = s.baseUrl || '';
  searchHasKey = Boolean(s.hasApiKey);
  searchKeyCleared = false;
  cfgSearchKey.value = '';
  searchTestState.textContent = '';
  syncSearchFields();
};

cfgSearchEnabled.addEventListener('change', syncSearchFields);
cfgSearchProvider.addEventListener('change', () => {
  // 换服务商时清掉"已保存"的假象 —— 旧 Key 大概率对新服务商无效
  searchHasKey = false;
  searchKeyCleared = false;
  cfgSearchKey.value = '';
  searchTestState.textContent = '';
  syncSearchFields();
});
cfgSearchKey.addEventListener('input', () => {
  searchKeyCleared = false;
});

document.querySelector('#testSearch').addEventListener('click', async (event) => {
  const btn = event.currentTarget;
  if (!cfgSearchEnabled.checked) { searchTestState.textContent = '先打开上面的开关'; searchTestState.className = 'hint err'; return; }
  btn.disabled = true;
  searchTestState.textContent = '正在搜索…';
  searchTestState.className = 'hint busy';
  try {
    const body = { query: '今天 新闻', search: { enabled: true, provider: cfgSearchProvider.value, baseUrl: cfgSearchBase.value.trim() } };
    const typed = cfgSearchKey.value.trim();
    if (typed) body.search.apiKey = typed;
    const res = await fetch('/api/search/test', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    });
    const data = await res.json();
    if (!res.ok || !data.ok) throw new Error(data.error || '搜索失败');
    searchTestState.textContent = `连通 · ${data.latency}ms · 返回 ${data.count} 条`;
    searchTestState.className = 'hint ok';
  } catch (error) {
    searchTestState.textContent = `失败：${error.message}`;
    searchTestState.className = 'hint err';
  } finally {
    btn.disabled = false;
  }
});

/* ---------- 搜索调试 ----------
   直接问后端要原始结果，绕开模型。
   目的很明确：当"她给的答案和你预期不一样"时，能立刻分清是
     (a) 搜索本身就没搜到有用内容，还是
     (b) 内容没问题，是模型理解/表达走偏了。
   这两种情况的修法完全不同，不分开看就只能瞎猜。 */
const debugQuery = document.querySelector('#debugQuery');
const debugState = document.querySelector('#debugState');
const debugOut = document.querySelector('#debugOut');

const renderDebug = (data) => {
  debugOut.textContent = '';
  if (!data.results || !data.results.length) {
    const p = document.createElement('div');
    p.className = 'sn-empty';
    p.textContent = '没有返回任何结果。换一个更具体的关键词试试。';
    debugOut.appendChild(p);
    return;
  }
  for (const r of data.results) {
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
    debugOut.appendChild(item);
  }

  // 折叠展示"真正喂给模型的那段文本"。
  // 如果原始结果看起来不错但她还是答偏了，问题就在这一层或模型身上。
  if (data.modelInput) {
    const details = document.createElement('details');
    const sum = document.createElement('summary');
    sum.textContent = '查看喂给模型的原文';
    sum.style.cssText = 'font-size:11.5px;color:#6f7a89;cursor:pointer;';
    const pre = document.createElement('pre');
    pre.className = 'debug-pre';
    pre.textContent = data.modelInput;
    details.append(sum, pre);
    debugOut.appendChild(details);
  }
};

const runDebugSearch = async () => {
  const q = debugQuery.value.trim();
  if (!q) { debugState.textContent = '先输入关键词'; debugState.className = 'hint err'; return; }
  debugState.textContent = '正在查…';
  debugState.className = 'hint busy';
  debugOut.textContent = '';
  try {
    const body = {
      query: q,
      search: { enabled: true, provider: cfgSearchProvider.value, baseUrl: cfgSearchBase.value.trim() }
    };
    const typed = cfgSearchKey.value.trim();
    if (typed) body.search.apiKey = typed;
    const res = await fetch('/api/search/debug', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    });
    const data = await res.json();
    if (!res.ok || !data.ok) throw new Error(data.error || '搜索失败');
    debugState.textContent = `${data.provider} · ${data.latency}ms · ${data.results.length} 条`;
    debugState.className = 'hint ok';
    renderDebug(data);
  } catch (error) {
    debugState.textContent = `失败：${error.message}`;
    debugState.className = 'hint err';
  }
};

document.querySelector('#debugSearch').addEventListener('click', runDebugSearch);
debugQuery.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); runDebugSearch(); }
});

// 默认人设文本由服务端下发（服务端才是唯一真相源，改后端不用改前端）
let defaultPersonaText = '';

// 搜索是否可用。聊天提交时用来决定要不要显示"正在上网查"——
// 每轮都去问一次接口太浪费，读到配置后缓存住。
let searchReadyCache = false;

// 只有地址和模型名是"必须重新填"的；Key 只要能保留就不用重填。
let savedHasKey = false;
// Key 输入框的语义：空 = 不修改（沿用已保存的），非空 = 覆盖。
// 但这在"用户想清空 Key"时会很尴尬 —— 所以额外给一个显式开关。
let keyCleared = false;

const PRESETS = {
  openai: { baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
  deepseek: { baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
  moonshot: { baseUrl: 'https://api.moonshot.cn/v1', model: 'moonshot-v1-8k' },
  dashscope: { baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-plus' },
  zhipu: { baseUrl: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-4-flash' },
  ollama: { baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen2.5:7b', noKey: true }
};

const modelBadge = document.querySelector('#modelBadge');
const modelBadgeName = document.querySelector('#modelBadgeName');

// 把当前模型名显示在聊天头。人设里不写模型名，但界面上必须有 ——
// 用户被问"你是什么模型"时，一眼就能在界面上看到答案。
const updateModelBadge = (config) => {
  const name = (config && config.model || '').trim();
  const live = Boolean(config && config.hasApiKey && config.baseUrl && name);
  if (!name) { modelBadge.hidden = true; return; }
  modelBadge.hidden = false;
  modelBadgeName.textContent = name;
  modelBadge.classList.toggle('live', live);
  modelBadge.title = live
    ? `当前接入：${name} · 点击修改`
    : `${name}（尚未填 Key，不可用） · 点击完成配置`;
};

const setNote = (text, kind) => {
  settingsNote.textContent = text;
  settingsNote.className = 'foot-note' + (kind ? ' ' + kind : '');
};

const syncTemp = () => {
  const v = Number(cfgTemp.value);
  cfgTempVal.textContent = v.toFixed(1);
  // 滑轨左侧已填充的比例（--p 供 CSS 渐变使用）
  cfgTemp.style.setProperty('--p', `${(v / 2) * 100}%`);
};

// 人设状态提示：空 = 用默认，有内容 = 自定义。
// 「填入默认人设」按钮在已是自定义内容时改成「还原为默认」，
// 否则用户点了之后没法退回去（清空 Textarea 也能，但太隐晦）。
const syncPersonaState = () => {
  const custom = Boolean(cfgPersona.value.trim());
  fillDefaultPersona.textContent = custom ? '还原为默认人设' : '填入默认人设';
  if (custom) {
    personaState.textContent = `已自定义（${cfgPersona.value.trim().length} 字）`;
    personaState.className = 'hint ok';
  } else {
    personaState.textContent = '当前使用默认人设';
    personaState.className = 'hint';
  }
};

const markPreset = (baseUrl) => {
  let hit = '';
  for (const [name, p] of Object.entries(PRESETS)) {
    if (p.baseUrl === baseUrl) { hit = name; break; }
  }
  for (const chip of presetChips.querySelectorAll('.chip')) {
    chip.setAttribute('aria-pressed', chip.dataset.preset === hit ? 'true' : 'false');
  }
};

const fillForm = (config, defaultPersona) => {
  if (defaultPersona) defaultPersonaText = defaultPersona;
  cfgBaseUrl.value = config.baseUrl || '';
  cfgModel.value = config.model || '';
  cfgTemp.value = String(typeof config.temperature === 'number' ? config.temperature : 0.8);
  syncTemp();

  // 人设输入框保持"空 = 用默认"，不把默认值固化进 value。
  // 否则用户一保存，默认人设就被当成自定义内容存进配置，
  // 以后我们更新默认人设他也拿不到更新了。
  cfgPersona.value = config.systemPrompt || '';
  syncPersonaState();

  savedHasKey = Boolean(config.hasApiKey);
  keyCleared = false;
  cfgApiKey.value = '';
  if (savedHasKey) {
    cfgApiKey.placeholder = config.apiKeyMasked || '已保存';
    keyHint.textContent = `已保存（${config.apiKeyMasked}）。留空表示不修改，重新输入则覆盖。`;
    keyHint.className = 'hint ok';
  } else {
    cfgApiKey.placeholder = 'sk-...';
    keyHint.textContent = 'Key 只存在这台电脑上，页面永远读不到明文。';
    keyHint.className = 'hint';
  }
  markPreset(config.baseUrl || '');
  updateModelBadge(config);
  fillSearchForm(config);
  searchReadyCache = Boolean(config && config.search && config.search.ready);
};

const loadConfig = async () => {
  try {
    const res = await fetch('/api/config');
    const data = await res.json();
    fillForm(data.config || {}, data.defaultPersona);
  } catch (error) {
    setNote(`读取配置失败：${error.message}`, 'err');
  }
};

// 组装提交体。关键点：只有用户真的输入了内容才带 apiKey 字段。
// 服务端逻辑是"没这个字段就保持原值"，所以留空不会误清 Key。
const collectConfig = () => {
  const body = {
    baseUrl: cfgBaseUrl.value.trim(),
    model: cfgModel.value.trim(),
    temperature: Number(cfgTemp.value),
    systemPrompt: cfgPersona.value
  };
  const typed = cfgApiKey.value.trim();
  if (keyCleared) body.apiKey = '';
  else if (typed) body.apiKey = typed;

  // 搜索配置也一起提交。apiKey 同样遵循"没填就不改"。
  const search = {
    enabled: cfgSearchEnabled.checked,
    provider: cfgSearchProvider.value,
    baseUrl: cfgSearchBase.value.trim()
  };
  const searchTyped = cfgSearchKey.value.trim();
  if (searchKeyCleared) search.apiKey = '';
  else if (searchTyped) search.apiKey = searchTyped;
  body.search = search;

  return body;
};

const showSettingsView = (id) => {
  for (const view of settingsPage.querySelectorAll('.settings-view')) {
    view.classList.toggle('active', view.id === id);
  }
  const view = document.querySelector('#' + id);
  settingsTitle.textContent = view?.dataset.title || '设置';
  const atMenu = id === 'settingsMenu';
  settingsBack.hidden = atMenu;
  settingsFoot.hidden = id !== 'modelConfig';
};

const openSettings = async (view = 'settingsMenu') => {
  settingsPage.classList.add('open');
  settingsPage.setAttribute('aria-hidden', 'false');
  showSettingsView(view);
  if (view !== 'modelConfig') return;
  setNote('正在读取配置…', 'busy');
  await loadConfig();
  setNote(savedHasKey ? '已连接模型 · 可以点「测试连接」验证' : '填好后点「测试连接」确认能通，再保存。');
  // 焦点给第一个空字段，省一次点击
  (cfgBaseUrl.value ? (cfgModel.value ? cfgApiKey : cfgModel) : cfgBaseUrl).focus();
};

const closeSettings = () => {
  settingsPage.classList.remove('open');
  settingsPage.setAttribute('aria-hidden', 'true');
  showSettingsView('settingsMenu');
};

document.querySelector('#openSettings').addEventListener('click', () => openSettings('settingsMenu'));
document.querySelector('#openModelConfig').addEventListener('click', () => openSettings('modelConfig'));
document.querySelector('#openAbilityPool').addEventListener('click', () => showSettingsView('abilityPool'));
settingsBack.addEventListener('click', () => showSettingsView('settingsMenu'));
modelBadge.addEventListener('click', () => openSettings('modelConfig'));
document.querySelector('#closeSettings').addEventListener('click', closeSettings);
// Esc 关闭。让这个页面像"抽屉"而不是"另一个世界"。
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && settingsPage.classList.contains('open')) closeSettings();
});

presetChips.addEventListener('click', (event) => {
  const chip = event.target.closest('.chip');
  if (!chip) return;
  const preset = PRESETS[chip.dataset.preset];
  if (!preset) return;
  cfgBaseUrl.value = preset.baseUrl;
  if (!cfgModel.value.trim()) cfgModel.value = preset.model;
  if (preset.noKey) {
    keyHint.textContent = '本地服务通常不需要 Key，留空即可。';
    keyHint.className = 'hint';
  }
  markPreset(preset.baseUrl);
  setNote(`已套用「${chip.textContent}」的地址，补上 Key 和模型名即可。`);
});

cfgBaseUrl.addEventListener('input', () => markPreset(cfgBaseUrl.value.trim()));
cfgTemp.addEventListener('input', syncTemp);
cfgPersona.addEventListener('input', syncPersonaState);

fillDefaultPersona.addEventListener('click', () => {
  if (cfgPersona.value.trim()) {
    // 已是自定义 → 还原为空（空 = 走默认，和"填入默认文本"效果等价，
    // 但不会把默认值固化进配置）
    cfgPersona.value = '';
    setNote('已还原为默认人设');
  } else {
    if (!defaultPersonaText) { setNote('默认人设还没读到，稍后再试', 'err'); return; }
    cfgPersona.value = defaultPersonaText;
    setNote('已填入默认人设，可以在此基础上修改');
  }
  syncPersonaState();
  cfgPersona.focus();
});

document.querySelector('#testConfig').addEventListener('click', async (event) => {
  const btn = event.currentTarget;
  const body = collectConfig();
  if (!body.baseUrl) { setNote('先填接口地址', 'err'); cfgBaseUrl.focus(); return; }
  if (!body.model) { setNote('先填模型名称', 'err'); cfgModel.focus(); return; }
  if (!body.apiKey && !keyCleared && !savedHasKey) { setNote('先填 API Key', 'err'); cfgApiKey.focus(); return; }

  btn.disabled = true;
  setNote('正在连接…', 'busy');
  try {
    const res = await fetch('/api/config/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    const data = await res.json();
    if (!res.ok || !data.ok) throw new Error(data.error || '连接失败');
    setNote(`连接成功 · ${data.latency}ms · ${data.model || body.model} 回应「${data.sample || 'ok'}」`, 'ok');
  } catch (error) {
    setNote(`连接失败：${error.message}`, 'err');
  } finally {
    btn.disabled = false;
  }
});

document.querySelector('#saveConfig').addEventListener('click', async (event) => {
  const btn = event.currentTarget;
  const body = collectConfig();
  if (!body.baseUrl) { setNote('先填接口地址', 'err'); cfgBaseUrl.focus(); return; }
  if (!body.model) { setNote('先填模型名称', 'err'); cfgModel.focus(); return; }
  // 搜索是可选的，开了但没填 Key 就明确拦一下，否则用户会以为开了就能用
  if (body.search.enabled && body.search.provider !== 'mock'
    && !body.search.apiKey && !searchHasKey) {
    setNote(`先填 ${cfgSearchProvider.options[cfgSearchProvider.selectedIndex].textContent} 的搜索 Key`, 'err');
    cfgSearchKey.focus();
    return;
  }

  btn.disabled = true;
  setNote('正在保存…', 'busy');
  try {
    const res = await fetch('/api/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || '保存失败');
    // 用服务端返回的配置回填：这样掩码、updatedAt 都以服务端为准，
    // 避免前端自己猜"现在到底存成什么样了"
    fillForm(data.config || {}, defaultPersonaText);
    const searchOn = data.config?.search?.ready;
    setNote(searchOn ? '已保存 · 模型和联网搜索都已就绪' : '已保存 · 现在可以和她正经聊天了', 'ok');
    statusEl.textContent = '模型已接入';
    // 保存成功顺手退回去，少一次点击。但只在这个页面是从聊天页进来时退，
    // 否则用户可能还想接着改人设。
    setTimeout(() => { if (settingsPage.classList.contains('open')) closeSettings(); }, 620);
  } catch (error) {
    setNote(`保存失败：${error.message}`, 'err');
  } finally {
    btn.disabled = false;
  }
});


settingsApi.updateModelBadge = updateModelBadge;
settingsApi.openSettings = openSettings;
settingsApi.isSearchReady = () => searchReadyCache;
settingsApi.setSearchReady = (value) => { searchReadyCache = value; };
