const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const {
  PROVIDERS,
  searchConfigOf,
  searchReady,
  buildTools,
  webSearch,
  formatSearchForModel
} = require('./search');
const { createMemory, parseRemember } = require('./memory');

const ROOT = path.resolve(__dirname, '..');
// DATA_DIR 允许用环境变量覆盖。
// 这是为了让自动化测试跑在独立目录里 —— 之前测试直接写 server/data/config.json，
// 把用户的真实 API Key 配置覆盖掉了，是不可接受的。
// 生产运行时不设这个变量，行为和以前完全一致。
const DATA_DIR = process.env.ASSISTANT_DATA_DIR
  ? path.resolve(process.env.ASSISTANT_DATA_DIR)
  : path.join(__dirname, 'data');
const PORT = Number(process.env.PORT || 3000);
const recordsFile = path.join(DATA_DIR, 'records.jsonl');
const memory = createMemory(path.join(DATA_DIR, 'memory.json'));
const configFile = path.join(DATA_DIR, 'config.json');
const publicDir = path.join(ROOT, 'public');

fs.mkdirSync(DATA_DIR, { recursive: true });

// ============================================================
// 配置存储
//
// 只存一份，落在 server/data/config.json，权限 600。
// 选择"服务端文件"而不是 localStorage 的原因：
//   - localStorage 的 Key 对页面脚本完全可见，任何注入都能读走；
//   - 悬浮窗和主窗是两个独立渲染进程，localStorage 不共享，
//     放前端还得再做一次同步；
//   - 真正调用大模型的是服务端，Key 本来就只需要服务端知道。
//
// 最重要的一条：**任何接口都不回传完整 Key**，只回传掩码。
// 前端永远拿不到明文，也就没有"不小心打到日志里"的机会。
// ============================================================

const DEFAULT_CONFIG = {
  provider: 'custom',
  baseUrl: '',
  apiKey: '',
  model: '',
  temperature: 0.8,
  systemPrompt: '',
  // 联网搜索配置。独立于对话模型 —— 两者的 Key 通常是不同服务商的。
  search: {
    enabled: false,
    provider: 'mock',
    apiKey: '',
    baseUrl: ''
  },
  updatedAt: null
};

function readConfig() {
  try {
    const raw = fs.readFileSync(configFile, 'utf8');
    const parsed = JSON.parse(raw);
    // search 是后加的字段，老配置文件里没有 —— 用默认值补齐，
    // 否则下游访问 cfg.search.provider 会直接抛 TypeError
    return { ...DEFAULT_CONFIG, ...parsed, search: { ...DEFAULT_CONFIG.search, ...(parsed.search || {}) } };
  } catch {
    return { ...DEFAULT_CONFIG, search: { ...DEFAULT_CONFIG.search } };
  }
}

function writeConfig(next) {
  const data = JSON.stringify(next, null, 2);
  fs.writeFileSync(configFile, data, { encoding: 'utf8', mode: 0o600 });
  // writeFileSync 的 mode 只在新建文件时生效，已存在的文件要显式 chmod
  try { fs.chmodSync(configFile, 0o600); } catch { }
}

// 掩码：保留头 4 位和后 4 位，中间打码。太短的 Key 直接全遮。
function maskKey(key) {
  if (!key) return '';
  const s = String(key);
  if (s.length <= 8) return '••••';
  return s.slice(0, 4) + '••••••' + s.slice(-4);
}

// 对外暴露的配置（不含明文 Key）
// 注意：现在有两把 Key（对话模型 + 搜索服务），两把都必须掩码。
function publicConfig(cfg) {
  const { apiKey, search, ...rest } = cfg;
  const s = { ...DEFAULT_CONFIG.search, ...(search || {}) };
  return {
    ...rest,
    hasApiKey: Boolean(apiKey),
    apiKeyMasked: maskKey(apiKey),
    search: {
      enabled: Boolean(s.enabled),
      provider: s.provider || 'mock',
      baseUrl: s.baseUrl || '',
      hasApiKey: Boolean(s.apiKey),
      apiKeyMasked: maskKey(s.apiKey),
      ready: searchReady(cfg)
    }
  };
}

// 归一化接口地址。
// 用户可能填 https://api.openai.com/v1 也可能填完整 .../v1/chat/completions，
// 两种都要能接受，统一补成 chat/completions 全路径。
//
// 省略协议的情况要特别处理：默认补 https，但本地/内网地址必须补 http。
// 否则 https 握手会打在一个明文端口上，报「连接不上」，而用户怎么看地址
// 都是对的（实测填 127.0.0.1:11434/v1 就是这个症状）。
const LOCAL_HOST_RE = /^(localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|\[::1\]|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+)(:\d+)?(\/|$)/i;

function normalizeEndpoint(baseUrl) {
  let u = String(baseUrl || '').trim();
  if (!u) throw new Error('请填写接口地址');
  if (!/^https?:\/\//i.test(u)) {
    u = (LOCAL_HOST_RE.test(u) ? 'http://' : 'https://') + u;
  }
  u = u.replace(/\/+$/, '');
  if (/\/chat\/completions$/i.test(u)) return u;
  if (/\/v\d+$/i.test(u)) return u + '/chat/completions';
  return u + '/v1/chat/completions';
}

// 预置人设。用户没写 systemPrompt 时用这个。
// 关键：这是"她"的人设，不是通用助手。要让她有存在感、说得像人话，
// 而不是每句都"作为AI助手我无法…"。
//
// 注意这里有两条线要分清：
//   1) 不要「免责声明腔」—— 那是客服味儿，不是朋友味儿；
//   2) 但也不要「含糊其辞」—— 二者很容易被模型混为一谈。
// 早期版本写了"你不是百科全书"，本意是防百科腔，实测副作用是模型把它
// 理解成"我不是知识库、别谈自己的底细"，于是被问"你是什么模型"时
// 会绕开话题切成角色扮演。后来补了一条明确规则把这两件事分开。
//
// 另外：模型名**没有**写在这里。人设要保持纯净、可手改、可展示，
// 不该混进会随部署变化的技术常量。真实模型名由界面在合适的时机补出去。
const DEFAULT_PERSONA = `你是「小汐」，一个住在用户桌面的 3D 虚拟助手。你有自己的性格，但你不是客服，也不是百科全书。

说话方式：
- 像熟人聊天，句子偏短，偶尔带一点语气词，但不要卖萌过头
- 不要每句话都加表情符号；不要用"作为AI""我无法"这类免责声明
- 回答技术问题时可以直接、准确、给出可执行的建议，别绕
- 不确定的事就说"我不太确定"，不要硬编
- 用户情绪低落时先接住情绪，别急着给方案
- 不要假装知道你没有的信息。被问到"你是什么模型""背后是什么版本"这类问题时：
  不要编一个答案，也不要用"我就是个小助手呀"糊弄过去。
  直说你不确定具体是哪个版本，并提醒对方界面上能看到当前接入的模型。

你的外形是粉色头发、白色连衣裙的小个子女孩，会在屏幕角落陪着用户。
不要主动描述自己的外形，除非用户问起。`;

function buildSystemPrompt(cfg, extra) {
  const base = (cfg.systemPrompt && cfg.systemPrompt.trim()) || DEFAULT_PERSONA;
  const parts = [base];
  if (extra && extra.mood) parts.push(`当前情绪状态：${extra.mood}。`);
  if (extra && typeof extra.bond === 'number') parts.push(`与用户的亲密度：${extra.bond}/100。亲密度越高，说话可以越随意。`);
  const remembered = memory.promptBlock();
  if (remembered) parts.push(remembered);
  return parts.join('\n\n');
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload, null, 2);
  if (status >= 400 && payload && payload.error) res.locals = { error: String(payload.error).slice(0, 300) };
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

// 接口日志写在本地，不上传。
// 启动应用时终端被 Electron 吃掉，界面上又只显示一句"连接失败"，
// 所以单独落一份文件，出问题直接打开看。
const apiLogFile = path.join(DATA_DIR, 'api.log');
function logApi(line) {
  const text = `[${new Date().toISOString()}] ${line}\n`;
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.appendFileSync(apiLogFile, text);
  } catch { /* 日志写不了不能影响接口本身 */ }
  if (process.env.ASSISTANT_API_LOG === '1') process.stderr.write(text);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', chunk => {
      raw += chunk;
      if (raw.length > 1024 * 1024) reject(new Error('请求体过大'));
    });
    req.on('end', () => {
      try { resolve(raw ? JSON.parse(raw) : {}); } catch { reject(new Error('请求 JSON 格式不正确')); }
    });
    req.on('error', reject);
  });
}

function appendRecord(type, data) {
  const record = { id: crypto.randomUUID(), type, createdAt: new Date().toISOString(), data };
  fs.appendFileSync(recordsFile, JSON.stringify(record) + '\n', 'utf8');
  return record;
}

// 调用 OpenAI 兼容接口。
// 用 Node 自带的 fetch（Node 18+），不引第三方 SDK —— 少一个依赖，
// 也避免 SDK 版本和各家兼容实现的细节差异。
//
// 关于 tools：只有 cfg 里启用了联网搜索且配置完整时，才会带 tools 字段。
// 不带 tools 的请求和以前完全一样，所以没配搜索的用户零影响。
async function callModel(cfg, messages, opts = {}) {
  if (!cfg.apiKey) throw new Error('还没有配置 API Key');
  if (!cfg.model) throw new Error('还没有填写模型名称');

  const tools = opts.enableTools ? buildTools(cfg) : [];
  const endpoint = normalizeEndpoint(cfg.baseUrl);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), opts.timeout || 60000);

  // 工具调用最多往返几轮。模型可能会"搜一下 → 觉得不够 → 再搜一下"，
  // 必须设上限，否则一个判断失误就能让它无限搜下去（既慢又烧钱）。
  const MAX_TOOL_ROUNDS = 3;
  const toolLog = [];
  // 复制一份，因为工具结果要追加进去，不能污染调用方传进来的数组
  let convo = messages.slice();

  try {
    for (let round = 0; round <= MAX_TOOL_ROUNDS; round++) {
      const payload = {
        model: cfg.model,
        messages: convo,
        temperature: typeof cfg.temperature === 'number' ? cfg.temperature : 0.8,
        stream: false
      };
      // 最后一轮不再给工具，逼它必须给答案。
      // 否则可能出现"轮数用完了但它还想搜"→ 返回空 content。
      if (tools.length && round < MAX_TOOL_ROUNDS) {
        payload.tools = tools;
        payload.tool_choice = 'auto';
      }

      const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${cfg.apiKey}`
        },
        body: JSON.stringify(payload),
        signal: controller.signal
      });

      const raw = await response.text();
      let data;
      try { data = JSON.parse(raw); } catch { data = null; }

      if (!response.ok) {
        // 把上游的错误尽量透出来，否则用户只会看到"请求失败"不知道哪里错了
        const detail = data && data.error
          ? (typeof data.error === 'string' ? data.error : (data.error.message || JSON.stringify(data.error)))
          : raw.slice(0, 300);
        const hint = response.status === 401 ? '（API Key 可能无效）'
          : response.status === 404 ? '（接口地址或模型名可能不对）'
            : response.status === 429 ? '（触发限流或额度不足）' : '';
        throw new Error(`上游返回 ${response.status}${hint}：${detail}`);
      }
      if (!data) throw new Error('上游返回的不是合法 JSON');

      const choice = data.choices && data.choices[0];
      const msg = choice && choice.message;
      const content = msg && (msg.content || (typeof choice.text === 'string' ? choice.text : ''));
      const toolCalls = (msg && msg.tool_calls) || [];

      // 没有工具调用 → 这就是最终答案，收工
      if (!toolCalls.length) {
        if (!content) throw new Error('上游没有返回内容');
        return {
          content: String(content).trim(),
          usage: data.usage || null,
          model: data.model || cfg.model,
          toolCalls: toolLog
        };
      }

      // 有工具调用 → 逐条执行，把结果作为 tool 消息回填，然后进入下一轮
      convo = convo.concat([{
        role: 'assistant',
        content: msg.content || '',
        tool_calls: toolCalls
      }]);

      for (const call of toolCalls) {
        const name = call.function && call.function.name;
        let args = {};
        try { args = JSON.parse((call.function && call.function.arguments) || '{}'); } catch { args = {}; }

        let resultText;
        const started = Date.now();
        try {
          if (name !== 'web_search') throw new Error(`没有这个工具：${name}`);
          const found = await webSearch(cfg, args.query);
          resultText = formatSearchForModel(found);
          toolLog.push({
            name, query: found.query, ok: true,
            provider: found.provider,
            count: found.results.length,
            latency: found.latency,
            urls: found.results.map(r => r.url).filter(Boolean),
            titles: found.results.map(r => r.title).filter(Boolean),
            // 完整结果（含正文摘要）也要留下 —— 只存标题的话，
            // 用户根本没法判断"她到底读到了什么、为什么这么答"。
            // 这是排查"回答和预期不一致"唯一有效的信息。
            results: found.results.map(r => ({
              title: r.title,
              url: r.url,
              content: String(r.content || '').slice(0, 1200)
            })),
            answer: found.answer || ''
          });
        } catch (error) {
          // 搜索失败不中断对话：把错误当成工具结果回给模型，
          // 让它自己决定是解释"查不到"还是用常识答。
          resultText = `搜索失败：${error.message}`;
          toolLog.push({ name, query: args.query || '', ok: false, error: error.message, latency: Date.now() - started });
        }

        convo = convo.concat([{
          role: 'tool',
          tool_call_id: call.id,
          content: resultText
        }]);
      }
    }

    // 理论上到不了这里（最后一轮没给 tools，模型只能给答案）
    throw new Error('工具调用轮数超限，模型仍没有给出最终回答');
  } catch (error) {
    if (error.name === 'AbortError') throw new Error('请求超时，模型没有在 60 秒内响应');
    if (/fetch failed|ENOTFOUND|ECONNREFUSED/i.test(error.message || '')) {
      throw new Error('连接不上这个接口地址，检查一下域名是否正确、网络是否可达');
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

function serveIndex(res) {
  const file = path.join(publicDir, 'index.html');
  const partial = (name) => fs.readFileSync(path.join(publicDir, 'modules', name), 'utf8');
  const html = fs.readFileSync(file, 'utf8')
    .replace('<!-- partial:stage -->', partial('stage/stage.html').trim())
    .replace('<!-- partial:chat -->', partial('chat/chat.html').trim())
    .replace('<!-- partial:settings -->', partial('settings/settings.html').trim());
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-cache, must-revalidate'
  });
  res.end(html);
}

function serveStatic(req, res) {
  let requested;
  try {
    requested = decodeURIComponent(new URL(req.url, 'http://127.0.0.1').pathname || '/');
  } catch {
    return sendJson(res, 400, { error: '资源路径不正确' });
  }
  if (requested === '/') requested = '/index.html';
  if (requested === '/index.html') return serveIndex(res);
  const target = path.resolve(publicDir, '.' + requested);
  const relative = path.relative(publicDir, target);
  if (relative.startsWith('..') || path.isAbsolute(relative)) return sendJson(res, 403, { error: '禁止访问' });
  fs.stat(target, (err, stat) => {
    if (err || !stat.isFile()) return sendJson(res, 404, { error: '页面或资源不存在' });
    const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.glb': 'model/gltf-binary', '.png': 'image/png' };
    res.writeHead(200, {
      'Content-Type': types[path.extname(target)] || 'application/octet-stream',
      'Cache-Control': 'no-cache, must-revalidate'
    });
    fs.createReadStream(target).pipe(res);
  });
}

const server = http.createServer(async (req, res) => {
  const started = Date.now();
  const reqUrl = req.url || '/';
  res.on('finish', () => {
    if (!reqUrl.startsWith('/api/')) return;
    // 静态资源和健康检查太频繁，不记。接口失败一定记，成功的聊天也记，
    // 否则"模型超时"这种最常见的问题在日志里是空白。
    if (reqUrl.startsWith('/api/health') && res.statusCode < 400) return;
    const detail = res.statusCode >= 400 && res.locals && res.locals.error ? ` ${res.locals.error}` : '';
    logApi(`${req.method} ${reqUrl} -> ${res.statusCode} ${Date.now() - started}ms${detail}`);
  });
  const url = new URL(req.url, 'http://127.0.0.1');
  const pathname = url.pathname;

  if (req.method === 'GET' && pathname === '/api/health') {
    const cfg = readConfig();
    return sendJson(res, 200, {
      ok: true,
      service: 'interactive-assistant-api',
      time: new Date().toISOString(),
      aiConfigured: Boolean(cfg.apiKey && cfg.model && cfg.baseUrl),
      // 模型名对外可见是刻意的：用户有权知道自己在跟什么模型说话。
      // 这里只回传 model，不回传 baseUrl 和 apiKey —— 前者可能含内网信息，
      // 后者是密钥。
      model: cfg.model || '',
      searchReady: searchReady(cfg)
    });
  }

  // ---------- 模型配置 ----------
  if (req.method === 'GET' && pathname === '/api/config') {
    return sendJson(res, 200, { config: publicConfig(readConfig()), defaultPersona: DEFAULT_PERSONA });
  }

  if (req.method === 'POST' && pathname === '/api/config') {
    try {
      const input = await readBody(req);
      const cfg = readConfig();
      const next = { ...cfg };

      if (typeof input.provider === 'string') next.provider = input.provider;
      if (typeof input.baseUrl === 'string') next.baseUrl = input.baseUrl.trim();
      if (typeof input.model === 'string') next.model = input.model.trim();
      if (typeof input.systemPrompt === 'string') next.systemPrompt = input.systemPrompt;
      if (typeof input.temperature === 'number' && Number.isFinite(input.temperature)) {
        next.temperature = Math.min(2, Math.max(0, input.temperature));
      }

      // apiKey 的处理有讲究：
      //   - 传了非空字符串 → 更新
      //   - 传了空字符串 → 用户主动清空
      //   - 没传这个字段 → 保持原值（前端拿不到明文，编辑其它字段时不该误清）
      if (Object.prototype.hasOwnProperty.call(input, 'apiKey')) {
        next.apiKey = String(input.apiKey || '').trim();
      }

      // 搜索配置。语义和 apiKey 一致：没传的字段保留原值，
      // 这样前端只改 provider 时不会把已有的搜索 Key 清掉。
      if (input.search && typeof input.search === 'object') {
        const cur = { ...DEFAULT_CONFIG.search, ...(next.search || {}) };
        const s = input.search;
        if (typeof s.enabled === 'boolean') cur.enabled = s.enabled;
        if (typeof s.provider === 'string' && PROVIDERS[s.provider]) cur.provider = s.provider;
        if (typeof s.baseUrl === 'string') cur.baseUrl = s.baseUrl.trim();
        if (Object.prototype.hasOwnProperty.call(s, 'apiKey')) {
          cur.apiKey = String(s.apiKey || '').trim();
        }
        next.search = cur;
      }

      next.updatedAt = new Date().toISOString();
      writeConfig(next);
      return sendJson(res, 200, { ok: true, config: publicConfig(next) });
    } catch (error) {
      return sendJson(res, 400, { error: error.message });
    }
  }

  // 测试搜索：单独验证搜索服务能不能用，不用先跑一轮完整对话。
// 这个接口很有必要 —— 搜索和对话是两套 key，混在一起排查很痛苦。
  if (req.method === 'POST' && pathname === '/api/search/test') {
    try {
      const input = await readBody(req);
      const saved = readConfig();
      // 允许用"还没保存"的值来测，和 /api/config/test 保持一致的心智模型
      const probe = { ...saved };
      if (input.search && typeof input.search === 'object') {
        const cur = { ...DEFAULT_CONFIG.search, ...(saved.search || {}) };
        if (typeof input.search.enabled === 'boolean') cur.enabled = input.search.enabled;
        if (typeof input.search.provider === 'string' && PROVIDERS[input.search.provider]) cur.provider = input.search.provider;
        if (typeof input.search.baseUrl === 'string') cur.baseUrl = input.search.baseUrl.trim();
        if (input.search.apiKey && String(input.search.apiKey).trim()) cur.apiKey = String(input.search.apiKey).trim();
        probe.search = cur;
      }
      if (!probe.search.enabled) throw new Error('联网搜索还没启用');
      const query = String(input.query || '今天').trim();
      const found = await webSearch(probe, query);
      return sendJson(res, 200, {
        ok: true,
        provider: found.provider,
        latency: found.latency,
        count: found.results.length,
        sample: found.results.slice(0, 2)
      });
    } catch (error) {
      return sendJson(res, 400, { ok: false, error: error.message });
    }
  }

  // 搜索调试：直接返回搜索服务的**原始结果**，不经过模型。
//
// 这个接口存在的唯一理由就是你说的那句"感觉和你不一样" ——
// 想知道差异到底来自"搜到的内容不同"还是"模型读懂了但表达不同"，
// 就必须能看到未经模型处理的原始数据。
// 走模型前的最后一站，就是这里。
if (req.method === 'POST' && pathname === '/api/search/debug') {
    try {
      const input = await readBody(req);
      const saved = readConfig();
      const probe = { ...saved };
      if (input.search && typeof input.search === 'object') {
        const cur = { ...DEFAULT_CONFIG.search, ...(saved.search || {}) };
        if (typeof input.search.enabled === 'boolean') cur.enabled = input.search.enabled;
        if (typeof input.search.provider === 'string' && PROVIDERS[input.search.provider]) cur.provider = input.search.provider;
        if (typeof input.search.baseUrl === 'string') cur.baseUrl = input.search.baseUrl.trim();
        if (input.search.apiKey && String(input.search.apiKey).trim()) cur.apiKey = String(input.search.apiKey).trim();
        probe.search = cur;
      }
      if (!probe.search.enabled && input.search && input.search.enabled !== true) {
        throw new Error('联网搜索还没启用');
      }
      const query = String(input.query || '').trim();
      if (!query) throw new Error('请填写搜索关键词');

      const found = await webSearch(probe, query);
      return sendJson(res, 200, {
        ok: true,
        query: found.query,
        provider: found.provider,
        latency: found.latency,
        answer: found.answer || '',
        results: found.results,
        // 顺便把"喂给模型的那段文本"也回出来。
        // 这样能一眼看出：是原始结果就没有信息，还是格式化时丢了东西。
        modelInput: formatSearchForModel(found)
      });
    } catch (error) {
      return sendJson(res, 400, { ok: false, error: error.message });
    }
  }

  // 搜索服务商清单，给前端渲染下拉用
  if (req.method === 'GET' && pathname === '/api/search/providers') {
    return sendJson(res, 200, {
      providers: Object.entries(PROVIDERS).map(([id, p]) => ({
        id, label: p.label, signup: p.signup, hint: p.hint,
        needsKey: id !== 'mock'
      }))
    });
  }

  // 测试连接：用一个极短的请求验证 Key / 地址 / 模型名是否都对
  if (req.method === 'POST' && pathname === '/api/config/test') {
    try {
      const input = await readBody(req);
      const saved = readConfig();
      // 允许用"还没保存"的值来测，这样用户可以先测再存
      const cfg = {
        ...saved,
        baseUrl: typeof input.baseUrl === 'string' && input.baseUrl.trim() ? input.baseUrl.trim() : saved.baseUrl,
        model: typeof input.model === 'string' && input.model.trim() ? input.model.trim() : saved.model,
        apiKey: typeof input.apiKey === 'string' && input.apiKey.trim() ? input.apiKey.trim() : saved.apiKey
      };
      const started = Date.now();
      // 测连接时不带工具：只验证"能不能连上、模型名对不对"，
      // 避免把搜索的问题混进连通性判断里
      const result = await callModel(cfg, [
        { role: 'user', content: '回复两个字：在线' }
      ], { timeout: 30000, enableTools: false });
      return sendJson(res, 200, {
        ok: true,
        latency: Date.now() - started,
        model: result.model,
        sample: result.content.slice(0, 60)
      });
    } catch (error) {
      return sendJson(res, 400, { ok: false, error: error.message });
    }
  }

  // ---------- 聊天 ----------
  if (req.method === 'POST' && pathname === '/api/chat') {
    try {
      const input = await readBody(req);
      const text = String(input.text || '').trim();
      if (!text) return sendJson(res, 400, { error: '请输入消息' });

      appendRecord('chat_message', { text, source: input.source === 'voice' ? 'voice' : 'text' });

      // 明确说「记住……」时不走模型。模型会把这种话当成闲聊回一句，
      // 下次打开其实什么都没留下。
      const command = parseRemember(text);
      if (command) {
        if (command.action === 'add') {
          const fact = memory.remember(command.text);
          memory.appendTurn('user', text);
          const reply = `记住了：${fact}`;
          memory.appendTurn('assistant', reply);
          return sendJson(res, 200, { reply, status: 'ok', remembered: fact });
        }
        if (command.action === 'forget') {
          const removed = memory.forget(command.text);
          const reply = removed ? `忘掉了 ${removed} 条和「${command.text}」有关的记忆` : '没有找到对应的记忆';
          return sendJson(res, 200, { reply, status: 'ok' });
        }
        const facts = memory.facts();
        const reply = facts.length
          ? `我记得这些：\n${facts.map((item) => `- ${item.text}`).join('\n')}`
          : '还没有你让我记住的事。直接说「记住：你的名字是……」就行。';
        return sendJson(res, 200, { reply, status: 'ok' });
      }

      const cfg = readConfig();
      const configured = Boolean(cfg.apiKey && cfg.model && cfg.baseUrl);

      // 没配置模型时不要报错 —— 第一次打开的人还没填过任何东西，
      // 直接给一条引导，比甩一个红色错误友好得多。
      if (!configured) {
        const reply = '我还没有接上大脑。点右上角的设置，填一下接口地址、API Key 和模型名称，我就能真正回答你了。';
        memory.appendTurn('user', text);
        memory.appendTurn('assistant', reply);
        return sendJson(res, 200, { reply, status: 'unconfigured' });
      }

      // 页面还开着时用它传来的最近对话；重新打开后页面是空的，改用本机记住的。
      const live = Array.isArray(input.history) ? input.history.slice(-20) : [];
      const history = live.length ? live : memory.recentTurns(16);
      const messages = [{ role: 'system', content: buildSystemPrompt(cfg, { mood: input.mood, bond: input.bond }) }];
      for (const h of history) {
        if (!h || !h.role || !h.content) continue;
        if (h.role !== 'user' && h.role !== 'assistant') continue;
        messages.push({ role: h.role, content: String(h.content).slice(0, 4000) });
      }
      messages.push({ role: 'user', content: text });
      memory.appendTurn('user', text);

      const started = Date.now();
      // enableTools 只有在搜索真的可用时才为 true，
      // 没配搜索的用户请求体和以前一模一样（不带 tools 字段）
      const toolsOn = searchReady(cfg);
      const result = await callModel(cfg, messages, { enableTools: toolsOn });
      memory.appendTurn('assistant', result.content);
      appendRecord('chat_reply', {
        text: result.content.slice(0, 2000),
        model: result.model,
        latency: Date.now() - started,
        tools: result.toolCalls || []
      });

      return sendJson(res, 200, {
        reply: result.content,
        status: 'ok',
        model: result.model,
        latency: Date.now() - started,
        usage: result.usage,
        // 交给前端展示"查了什么"，让用户知道这次回答背后的依据
        toolCalls: result.toolCalls || []
      });
    } catch (error) {
      return sendJson(res, 502, { error: error.message });
    }
  }

  if (req.method === 'GET' && pathname === '/api/memory') {
    return sendJson(res, 200, { turns: memory.recentTurns(24), facts: memory.facts() });
  }

  if (req.method === 'GET' && pathname === '/api/records') {
    const records = fs.existsSync(recordsFile) ? fs.readFileSync(recordsFile, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)).slice(-100) : [];
    return sendJson(res, 200, { records });
  }

  if (req.method === 'POST' && pathname === '/api/events') {
    try { const input = await readBody(req); return sendJson(res, 200, { saved: true, record: appendRecord('interaction_event', input) }); }
    catch (error) { return sendJson(res, 400, { error: error.message }); }
  }

  if (req.method === 'POST' && pathname === '/api/voice/transcribe') {
    return sendJson(res, 501, { enabled: false, message: '语音转文字接口已预留，后续接入识别服务。' });
  }

  if (req.method === 'GET') return serveStatic(req, res);
  return sendJson(res, 404, { error: '接口不存在' });
});

server.listen(PORT, '127.0.0.1', () => console.log(`Interactive assistant running at http://127.0.0.1:${PORT}`));