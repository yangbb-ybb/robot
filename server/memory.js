const fs = require('fs');
const path = require('path');

// 本机记忆。不上传、不进配置文件。
// 两样东西：
//   turns  最近的对话，用来在重新打开后接着聊
//   facts  用户明确说「记住」的事，比整段对话更不容易被挤掉
const MAX_TURNS = 24;
const MAX_FACTS = 30;

function createMemory(file) {
  const load = () => {
    try {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      return {
        turns: Array.isArray(data.turns) ? data.turns : [],
        facts: Array.isArray(data.facts) ? data.facts : []
      };
    } catch {
      return { turns: [], facts: [] };
    }
  };

  const save = (data) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmp, file);
  };

  return {
    load,
    recentTurns(limit = 16) {
      return load().turns.slice(-limit);
    },
    facts() {
      return load().facts;
    },
    appendTurn(role, content) {
      const text = String(content || '').trim().slice(0, 2000);
      if (!text || (role !== 'user' && role !== 'assistant')) return;
      const data = load();
      data.turns.push({ role, content: text, at: new Date().toISOString() });
      data.turns = data.turns.slice(-MAX_TURNS);
      save(data);
    },
    remember(text) {
      const fact = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 80);
      if (fact.length < 2) throw new Error('要记住的内容太短');
      const data = load();
      const key = fact.toLowerCase();
      data.facts = data.facts.filter((item) => item.text.toLowerCase() !== key);
      data.facts.push({ text: fact, at: new Date().toISOString() });
      data.facts = data.facts.slice(-MAX_FACTS);
      save(data);
      return fact;
    },
    forget(text) {
      const query = String(text || '').trim().toLowerCase();
      const data = load();
      const before = data.facts.length;
      data.facts = query
        ? data.facts.filter((item) => !item.text.toLowerCase().includes(query))
        : [];
      save(data);
      return before - data.facts.length;
    },
    promptBlock() {
      const facts = load().facts;
      if (!facts.length) return '';
      return [
        '你记得关于用户的这些事。这是用户明确让你记住的，回答相关问题时要用上，但不要没问就逐条复述：',
        ...facts.map((item) => `- ${item.text}`)
      ].join('\n');
    }
  };
}

// 只认整句都是在下指令的说法，避免把「记得我们上次说的」误当成写入。
function parseRemember(text) {
  const raw = String(text || '').trim();
  let matched = raw.match(/^(?:请)?(?:帮我)?记住[:：\s]+(.{2,80})$/);
  if (matched) return { action: 'add', text: matched[1].trim() };
  matched = raw.match(/^(?:请)?忘掉[:：\s]+(.{1,80})$/);
  if (matched) return { action: 'forget', text: matched[1].trim() };
  if (/^(?:你记得什么|你记住了什么|我的记忆)$/.test(raw)) return { action: 'list' };
  return null;
}

module.exports = { createMemory, parseRemember };
