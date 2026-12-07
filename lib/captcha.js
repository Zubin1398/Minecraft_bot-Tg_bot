'use strict';
// Обнаружение капчи в том, что сервер показывает игроку: системный чат, action bar,
// титул/субтитр, сообщение в окне. Для бота всё это приходит в одном клиенте, поэтому
// отдельного mixin не нужно — mineflayer отдаёт эти пакеты событиями.

const ChatMessage = require('prismarine-chat');

const SOURCE_LABELS = {
  chat: '💬 чат',
  system: '💬 системный чат',
  game_info: '💬 чат (overlay)',
  actionbar: '📢 action bar',
  title: '🖼 титул',
  subtitle: '🖼 субтитр',
  window: '📂 окно',
  container: '📂 окно',
  bossbar: '📊 боссбар',
};

function label(source) {
  return SOURCE_LABELS[source] || `💬 ${source}`;
}

// Текст из объекта Windows-подобного окна: заголовок + названия предметов + NBT name/display/lore
function windowText(win) {
  if (!win) return '';
  const parts = [win.title, win.type];
  for (const item of win.slots || []) {
    if (!item) continue;
    parts.push(item.name, item.displayName);
    const custom = item.customName || (item.nbt && item.nbt.value && item.nbt.value.display && item.nbt.value.display.value && item.nbt.value.display.value.Name);
    if (custom) parts.push(describe(custom, item.registry));
  }
  return parts.filter(Boolean).map(p => (typeof p === 'string' ? p : describe(p))).join(' \n ');
}

// Компонент (строка/JSON/NBT) -> плоский текст
function describe(message, registry) {
  if (message == null) return '';
  if (typeof message === 'string') return message;
  if (typeof message === 'number' || typeof message === 'boolean') return String(message);
  if (typeof message.toString === 'function' && message.constructor && message.constructor.name === 'ChatMessage') {
    return message.toString();
  }
  if (registry) {
    try {
      return ChatMessage(registry).fromNotch(message).toString();
    } catch (e) {
      // ниже — запасной разбор
    }
  }
  try {
    return JSON.stringify(message);
  } catch (e) {
    return '';
  }
}

function normalize(text) {
  return String(text || '').toLowerCase().replace(/\s+/g, ' ');
}

// Заглушает гонки: 'не робот' не должно считаться срабатыванием по слову 'робот'
function blankPhrases(text, phrases) {
  let out = `${text}`;
  for (const phrase of phrases) {
    const needle = normalize(phrase);
    if (!needle) continue;
    out = out.split(needle).join(' ');
  }
  return out;
}

// { hit: true, keyword, source, label, text } или { hit: false }
function detect(rawText, source, options = {}) {
  const text = String(rawText || '').trim();
  const keywords = (options.keywords || []).filter(Boolean);
  const ignore = options.ignore || [];
  // пустой текст проверяем тоже: строка «бот»/«captcha» может быть полностью отрисована
  if (!keywords.length) return { hit: false };
  const lower = normalize(text);
  if (ignore.some(phrase => phrase && lower.includes(normalize(phrase)))) return { hit: false };

  const negative = keywords.filter(k => /не\s+робот/i.test(k));
  const positive = keywords.filter(k => !/не\s+робот/i.test(k));

  // сначала точные фразы вроде «не робот» — они длиннее и сильнее
  for (const keyword of negative) {
    if (lower.includes(normalize(keyword))) {
      return { hit: true, keyword, source, label: label(source), text };
    }
  }
  const masked = normalize(blankPhrases(lower, negative));
  for (const keyword of positive) {
    if (masked.includes(normalize(keyword))) {
      return { hit: true, keyword, source, label: label(source), text };
    }
  }
  return { hit: false };
}

// Ограничитель отправок: не чаще throttleMs, повторное срабатывание того же текста — не чаще cooldownMs
function createThrottle({ throttleMs = 15000, cooldownMs = 60000 } = {}, now = () => Date.now()) {
  let lastAny = 0;
  let lastSame = 0;
  let lastText = '';
  return (text) => {
    const t = now();
    if (t - lastAny < throttleMs) return false;
    const key = normalize(text);
    const same = key === lastText;
    if (same && t - lastSame < cooldownMs) return false;
    lastAny = t;
    lastText = key;
    lastSame = t;
    return true;
  };
}

function maskText(text, max = 280) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

function alertMessage(info) {
  const lines = [
    '🧩 Похоже, сервер просит пройти капчу',
    `Источник: ${info.label || label(info.source)}`,
    `Слово: «${info.keyword}»`,
    `Текст: ${maskText(info.text)}`,
  ];
  if (info.history?.length) {
    lines.push('', 'Последние сообщения:', ...info.history.map(line => `· ${maskText(line, 160)}`));
  }
  lines.push('', 'Что делать:', '1) посмотри кадр ниже — что на экране', '2) пройди капчу вручную и паролем: /captcha ответ', '3) если капчу надо решать в окне — /chest и /chestpanel');
  return lines.join('\n');
}

module.exports = { detect, createThrottle, describe, windowText, alertMessage, label, maskText, normalize };
