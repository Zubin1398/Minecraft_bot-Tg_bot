'use strict';
// Причина кика от сервера. С 1.20.3 сервер присылает её NBT-компонентом (на 1.21.11 —
// полем anonymousNbt), и mineflayer отдаёт пакет как есть: строкой, JSON-строкой или
// объектом {type:'compound', value:{...}}. Поэтому текст достаём здесь.

// Рендер через prismarine-chat: понимает и NBT, и JSON, и translate-ключи.
function createRenderer(registry) {
  const ChatMessage = require('prismarine-chat')(registry);
  return (reason) => ChatMessage.fromNotch(reason).toString();
}

// Запасной разбор NBT/JSON-компонента, если prismarine-chat недоступен или не справился
function plainText(node) {
  if (node == null) return '';
  if (typeof node === 'string') return node;
  if (typeof node === 'number' || typeof node === 'boolean') return String(node);
  if (Array.isArray(node)) return node.map(plainText).join('');
  if (typeof node !== 'object') return '';
  if (node.type === 'string' && typeof node.value === 'string') return node.value;
  if (node.type === 'compound' && node.value && typeof node.value === 'object') return plainText(node.value);
  if (node.type === 'list' && node.value && Array.isArray(node.value.value)) {
    return node.value.value.map(plainText).join('');
  }
  let out = '';
  if (typeof node.text === 'string') out += node.text;
  else if (node.text && typeof node.text === 'object') out += plainText(node.text);
  if (typeof node.translate === 'string') out += node.translate;
  if (Array.isArray(node.with)) out += node.with.map(plainText).join('');
  else if (node.with && typeof node.with === 'object') out += plainText(node.with);
  if (Array.isArray(node.extra)) out += node.extra.map(plainText).join('');
  else if (node.extra && typeof node.extra === 'object') out += plainText(node.extra);
  return out;
}

function rawText(reason) {
  if (reason == null) return '';
  if (typeof reason === 'string') return reason;
  if (Buffer.isBuffer(reason)) return reason.toString('utf8');
  if (typeof reason === 'number' || typeof reason === 'boolean') return String(reason);
  try {
    return JSON.stringify(reason);
  } catch (e) {
    return '';
  }
}

// { text — человекочитаемо, raw — сырой ответ сервера }
function describeKick(reason, render) {
  let text = '';
  if (render) {
    try {
      text = String(render(reason) || '').trim();
    } catch (e) {
      text = '';
    }
  }
  if (!text) text = plainText(reason).trim();
  const raw = rawText(reason);
  // если объект не разобрали ни одним способом — показываем сырой JSON
  if (!text && raw && raw !== '{}') text = raw;
  return { text, raw };
}

// Частые причины кика -> подсказка, что делать
const HINTS = [
  [/already (logged|connected|online)|duplicate login|уже (зашёл|в игре|онлайн)|ник занят/i,
    'под этим ником уже кто-то в игре — смени minecraft.nick'],
  [/not authenticated|not logged in|please (log ?in|\/login)|авториз|войдите|залогиньтесь|введите пароль/i,
    'не прошёл вход — проверь minecraft.password и loginCommand'],
  [/invalid session|failed to verify|bad login|сессия недействительна/i,
    'сервер не принял сессию — он ждёт лицензионный вход (auth: offline не подойдёт)'],
  [/you are banned|banned|забанен|бан от|blacklist|чёрный список/i,
    'бан или чёрный список'],
  [/whitelist|белый список|не в списке/i,
    'нет в whitelist сервера'],
  [/server is full|server ?busy|полон|переполнен/i,
    'сервер заполнен — подожди слот'],
  [/restart|shutting down|рестарт|перезагруз|технические работы|maintenance/i,
    'сервер перезагружается или на техработах'],
  [/timed out|timeout|таймаут|afk|неактив/i,
    'таймаут или AFK-кик'],
  [/kicked by an operator|кикнут оператором|кикнут администратором|кикнут админом/i,
    'кик от администратора'],
  [/flying|hacking|cheat|читы|античит|suspicious/i,
    'античит заподозрил неладное — притормози автоудары'],
];

function hint(text) {
  const source = String(text || '');
  for (const [re, message] of HINTS) {
    if (re.test(source)) return message;
  }
  return '';
}

// Причины, которые mineflayer пишет в событие 'end'
const END_REASONS = {
  'disconnect.quitting': 'выход по команде',
  'disconnect.genericReason': 'сервер разорвал соединение',
  'disconnect.timeout': 'таймаут',
  'disconnect.kicked': 'кик',
  timeout: 'таймаут: сервер не ответил',
  error: 'ошибка соединения',
  kicked: 'кик',
  loginTimeout: 'таймаут входа',
};

function describeEnd(reason) {
  if (!reason) return '';
  if (typeof reason === 'object') return rawText(reason);
  if (reason === 'socketClosed') return 'сервер закрыл соединение';
  return END_REASONS[reason] || String(reason);
}

function formatKick(info) {
  if (!info) return '🚫 Кик: данных нет';
  const lines = [info.text ? `🚫 Кик с сервера: ${info.text}` : '🚫 Кик с сервера (сервер не прислал текст)'];
  if (info.stage === 'вход') lines.push('📍 Кик на этапе входа — чаще всего версия, прокси или ник');
  if (info.hint) lines.push(`🧩 Похоже: ${info.hint}`);
  return lines.join('\n');
}

function formatKickReport(info) {
  if (!info) return 'Киков ещё не было.';
  const lines = [
    `🚫 Последний кик: ${info.time.toLocaleString('ru-RU')}`,
    `Причина: ${info.text || '(пусто)'}`,
  ];
  if (info.stage) lines.push(`Этап: ${info.stage === 'вход' ? 'до входа в игру' : 'в игре'}`);
  if (info.hint) lines.push(`Похоже: ${info.hint}`);
  if (info.raw && info.raw !== info.text) lines.push(`Сырой ответ сервера: ${info.raw}`);
  return lines.join('\n');
}

module.exports = {
  createRenderer,
  describeKick,
  describeEnd,
  hint,
  formatKick,
  formatKickReport,
  plainText,
  rawText,
};
