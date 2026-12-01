// ============================================================
// 联网搜索工具
//
// 为什么要做成"工具"而不是"每次对话都自动搜"：
//   - 自动搜会让每句话都多几百毫秒、多一次费用，聊天体验直接毁掉；
//   - 什么时候需要实时信息，模型自己判断比我们写规则准得多。
// 所以走标准的 function calling：把工具定义丢给它，它决定调不调。
//
// 支持多家搜索 API，用 provider 区分。各家返回结构差别很大，
// 这里统一归一化成 { title, url, content } 的数组，
// 上层（prompt 拼装、UI 展示）只认这一种结构。
//
// 关键设计：**搜索失败不能让整轮对话失败**。
// 搜不到就把失败原因当成工具结果回给模型，让它自己决定
// 是"说明查不到"还是"改用常识回答"。这比直接 502 好太多。
// ============================================================

const SEARCH_TIMEOUT_MS = 15000;

// 各家搜索服务商。baseUrl 用于自定义网关/代理（国内访问常常需要）。
const PROVIDERS = {
  tavily: {
    label: 'Tavily',
    signup: 'https://tavily.com',
    defaultBase: 'https://api.tavily.com',
    hint: '专为 AI 设计的搜索，返回结果已含正文摘要，最适合直接喂给模型'
  },
  serper: {
    label: 'Serper (Google)',
    signup: 'https://serper.dev',
    defaultBase: 'https://google.serper.dev',
    hint: '基于 Google 结果，覆盖广，只返回标题和摘要'
  },
  bocha: {
    label: '博查 Bocha',
    signup: 'https://bochaai.com',
    defaultBase: 'https://api.bochaai.com',
    hint: '国内可直连，中文内容质量较好'
  },
  mock: {
    label: '本地模拟（测试用）',
    signup: '',
    defaultBase: '',
    hint: '不联网，返回固定样例。用来验证整条工具调用链路是否跑通'
  }
};

function searchConfigOf(cfg) {
  const s = cfg.search || {};
  return {
    provider: s.provider || 'mock',
    apiKey: s.apiKey || '',
    baseUrl: s.baseUrl || '',
    enabled: Boolean(s.enabled)
  };
}

// 是否真的能用：启用 + 有对应配置。
// mock 不需要 Key，其它都要。
function searchReady(cfg) {
  const s = searchConfigOf(cfg);
  if (!s.enabled) return false;
  if (s.provider === 'mock') return true;
  return Boolean(s.apiKey);
}

// 给模型看的工具定义（OpenAI function calling 格式）
function buildTools(cfg) {
  if (!searchReady(cfg)) return [];
  return [{
    type: 'function',
    function: {
      name: 'web_search',
      description: [
        '联网搜索实时信息。当你需要知道"现在"的事情时使用：',
        '最新价格/行情、近期新闻、天气、赛事结果、某个东西的最新版本、',
        '以及任何你的训练数据可能已经过时的内容。',
        '不要用于常识、闲聊、写代码、翻译这类不需要外部信息的问题。'
      ].join(''),
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: '搜索关键词。用自然语言短句效果更好，例如"黄金价格 今日"'
          }
        },
        required: ['query']
      }
    }
  }];
}

// ---------- 各家适配器 ----------

async function runTavily(cfg, query, base) {
  const res = await fetch(`${base}/search`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.apiKey}` },
    body: JSON.stringify({
      query,
      max_results: 5,
      search_depth: 'basic',
      include_answer: true
    }),
    signal: AbortSignal.timeout(SEARCH_TIMEOUT_MS)
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(upstreamError(res.status, data));
  const items = (data && data.results) || [];
  return {
    answer: (data && data.answer) || '',
    results: items.map((r) => ({
      title: String(r.title || '').slice(0, 200),
      url: r.url || '',
      content: String(r.content || '').slice(0, 800)
    }))
  };
}

async function runSerper(cfg, query, base) {
  const res = await fetch(`${base}/search`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-API-KEY': cfg.apiKey },
    body: JSON.stringify({ q: query, num: 5 }),
    signal: AbortSignal.timeout(SEARCH_TIMEOUT_MS)
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(upstreamError(res.status, data));
  const items = (data && (data.organic || data.news)) || [];
  return {
    answer: (data && data.answerBox && (data.answerBox.answer || data.answerBox.snippet)) || '',
    results: items.slice(0, 5).map((r) => ({
      title: String(r.title || '').slice(0, 200),
      url: r.link || '',
      content: String(r.snippet || '').slice(0, 800)
    }))
  };
}

async function runBocha(cfg, query, base) {
  const res = await fetch(`${base}/v1/web-search`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.apiKey}` },
    body: JSON.stringify({ query, count: 5, summary: true }),
    signal: AbortSignal.timeout(SEARCH_TIMEOUT_MS)
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(upstreamError(res.status, data));
  // 博查把结果放在 data.webPages.value
  const items = (data && data.data && data.data.webPages && data.data.webPages.value) || [];
  return {
    answer: '',
    results: items.slice(0, 5).map((r) => ({
      title: String(r.name || '').slice(0, 200),
      url: r.url || '',
      content: String(r.summary || r.snippet || '').slice(0, 800)
    }))
  };
}

// 本地模拟：不联网，返回可预测的假数据。
// 存在的意义是让整条工具调用链路（模型发起调用 → 我们执行 → 回填结果
// → 模型再生成）可以在没有真实搜索 Key 的情况下端到端测通。
async function runMock(cfg, query) {
  await new Promise((r) => setTimeout(r, 120));
  return {
    answer: `（模拟搜索结果，未联网）关于「${query}」的样例数据`,
    results: [
      {
        title: `模拟结果一：${query}`,
        url: 'https://example.com/mock-1',
        content: '这是本地模拟搜索返回的占位内容，用于验证工具调用链路。真实接入后这里会是网页摘要。'
      },
      {
        title: `模拟结果二：${query} 相关资讯`,
        url: 'https://example.com/mock-2',
        content: '你可以把 provider 换成 tavily / serper / bocha 并填入 API Key 来获得真实结果。'
      }
    ]
  };
}

function upstreamError(status, data) {
  const detail = data && data.error
    ? (typeof data.error === 'string' ? data.error : (data.error.message || JSON.stringify(data.error)))
    : '';
  const hint = status === 401 ? '（搜索 API Key 无效）'
    : status === 402 || status === 429 ? '（搜索额度不足或触发限流）' : '';
  return `搜索服务返回 ${status}${hint}${detail ? '：' + String(detail).slice(0, 200) : ''}`;
}

// ---------- 对外入口 ----------

async function webSearch(cfg, query) {
  const s = searchConfigOf(cfg);
  const q = String(query || '').trim();
  if (!q) throw new Error('搜索关键词不能为空');
  if (!searchReady(cfg)) throw new Error('联网搜索未启用或未配置');

  const provider = PROVIDERS[s.provider] ? s.provider : 'mock';
  const base = (s.baseUrl || PROVIDERS[provider].defaultBase || '').replace(/\/+$/, '');
  const started = Date.now();

  let out;
  if (provider === 'mock') out = await runMock(cfg, q);
  else if (provider === 'tavily') out = await runTavily(cfg, q, base);
  else if (provider === 'serper') out = await runSerper(cfg, q, base);
  else if (provider === 'bocha') out = await runBocha(cfg, q, base);
  else throw new Error(`不认识的搜索服务商：${s.provider}`);

  return { ...out, provider, query: q, latency: Date.now() - started };
}

// 把搜索结果压成一段适合塞进 context 的文本。
// 不能直接 JSON.stringify —— 那样 token 浪费严重，而且模型读起来更费劲。
function formatSearchForModel(result) {
  const lines = [`【联网搜索结果】关键词：${result.query}`];
  if (result.answer) lines.push(`\n摘要：${result.answer}`);
  if (!result.results.length) {
    lines.push('\n（没有搜到结果）');
    return lines.join('\n');
  }
  lines.push('');
  result.results.forEach((r, i) => {
    lines.push(`${i + 1}. ${r.title}`);
    if (r.content) lines.push(`   ${r.content}`);
    if (r.url) lines.push(`   来源：${r.url}`);
  });
  lines.push(`\n（共 ${result.results.length} 条，来自 ${result.provider}，耗时 ${result.latency}ms）`);
  return lines.join('\n');
}

module.exports = {
  PROVIDERS,
  searchConfigOf,
  searchReady,
  buildTools,
  webSearch,
  formatSearchForModel
};