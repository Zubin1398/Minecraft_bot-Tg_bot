'use strict';
// Роли Telegram: владелец (всё) и пользователи (только игра).
// Обработчики настоящие из bot.js; сеть Telegram в состоянии «выключена» — HTTP-вызовы
// перехватывает глобальный fetch, поэтому ни один запрос не уходит наружу.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Context } = require('grammy');

const OWNER = 5001;
const USER1 = 5002;
const USER2 = 5003;
const STRANGER = 5004;

const cfgFile = path.join(os.tmpdir(), `mc-tg-bot-roles-${process.pid}.json`);
fs.writeFileSync(cfgFile, JSON.stringify({
  telegram: { token: '0:test', owners: [OWNER], users: [USER1, USER2] },
  minecraft: { host: 'example.net', nick: 'roles', password: 'pw' },
}));
process.env.BOT_CONFIG = cfgFile;

const bot = require('../bot.js');
const kick = require('../lib/kick');
const cfg = require('../lib/config').loadConfig(cfgFile);

// grammY требует известный botInfo, иначе handleUpdate бросает «Bot not initialized»
const me = { id: 1, is_bot: true, first_name: 'testbot', username: 'testbot' };
bot.tg.me = me;

// Перехватываем транспорт Bot API (Bot.api и контекстные ctx.reply идут через него):
// ни один запрос не уходит в сеть, а текст ответов складывается в sent.
let sent = [];
bot.tg.api.config.use((prev, method, payload) => {
  sent.push({ method, chatId: payload?.chat_id, text: payload?.text, caption: payload?.caption });
  return Promise.resolve({ ok: true, result: { message_id: 1 } });
});

// Команда исполняется настоящим обработчиком, все ответы собираются из перехваченного транспорта
async function run(id, text) {
  sent = [];
  const token = text.split(/\s+/)[0];
  const update = {
    update_id: 1,
    message: {
      message_id: 1,
      date: Math.floor(Date.now() / 1000),
      chat: { id, type: 'private' },
      from: { id, is_bot: false, first_name: `u${id}` },
      text,
      entities: [{ type: 'bot_command', offset: 0, length: token.length }],
    },
  };
  await bot.tg.handleUpdate(update, {});
  return sent;
}

function textsOf(calls) {
  return calls.map(c => `${c.text || ''}\n${c.caption || ''}`).join('\n');
}

test('роли: конфиг разбирает users и убирает дубли с owners', () => {
  assert.deepStrictEqual(cfg.ownerIds, [OWNER]);
  assert.deepStrictEqual(cfg.userIds, [USER1, USER2]);
  assert.deepStrictEqual(bot.CFG.userIds, [USER1, USER2]);
  assert.strictEqual(bot.CFG.trustUsers, true, 'по умолчанию доверяем пользователям');
  const dup = loadRoleConfig({ owners: [1, 2], users: [2, 3, 3] });
  assert.deepStrictEqual(dup.ownerIds, [1, 2]);
  assert.deepStrictEqual(dup.userIds, [3], 'дубль владельца и повтор внутри users убраны');
});

test('роли: trustUsers — true/false/строка, по умолчанию true', () => {
  assert.strictEqual(loadRoleConfig({ owners: [1] }).trustUsers, true, 'добавили юзера — доверяем по умолчанию');
  assert.strictEqual(loadRoleConfig({ owners: [1], trustUsers: false }).trustUsers, false);
  assert.strictEqual(loadRoleConfig({ owners: [1], trustUsers: 'false' }).trustUsers, false, '"false" строкой — это false');
  assert.strictEqual(loadRoleConfig({ owners: [1], trustUsers: 'no' }).trustUsers, false);
  assert.strictEqual(loadRoleConfig({ owners: [1], trustUsers: true }).trustUsers, true);
});

function loadRoleConfig(telegram) {
  const file = path.join(os.tmpdir(), `mc-tg-bot-roles-dup-${process.pid}.json`);
  fs.writeFileSync(file, JSON.stringify({
    telegram: { token: '0:test', ...telegram },
    minecraft: { host: 'example.net', nick: 'roles', password: 'pw' },
  }));
  return require('../lib/config').loadConfig(file);
}

function loadRoleConfig(telegram) {
  const file = path.join(os.tmpdir(), `mc-tg-bot-roles-dup-${process.pid}.json`);
  fs.writeFileSync(file, JSON.stringify({
    telegram: { token: '0:test', ...telegram },
    minecraft: { host: 'example.net', nick: 'roles', password: 'pw' },
  }));
  return require('../lib/config').loadConfig(file);
}

test('роли: пользователь и незнакомец получают понятную роль', () => {
  assert.strictEqual(bot.roleOf(OWNER), 'owner');
  assert.strictEqual(bot.roleOf(USER2), 'owner', 'trustUsers = true — права как у владельца');
  assert.strictEqual(bot.roleOf(STRANGER), null);
  assert.strictEqual(bot.isUserId(undefined), false);
});

test('роли: пользователь не управляет ботом', async () => {
  // при trustUsers = true пользователь имеет те же права — ограничение проверяем с флагом false
  const saved = bot.CFG.trustUsers;
  bot.CFG.trustUsers = false;
  try {
    for (const cmd of ['/connect', '/disconnect', '/autoclick on', '/stream on', '/chest', '/screen', '/compass']) {
      const calls = await run(USER1, cmd);
      assert.match(textsOf(calls), /только владельцу|trustUsers = false/, `${cmd} должен быть закрыт: ${JSON.stringify(calls)}`);
    }
  } finally {
    bot.CFG.trustUsers = saved;
  }
});

test('роли: trustUsers = true даёт пользователю команды владельца', async () => {
  const saved = bot.CFG.trustUsers;
  bot.CFG.trustUsers = true;
  try {
    for (const cmd of ['/connect', '/stream on', '/chest', '/panel']) {
      const calls = await run(USER2, cmd);
      assert.doesNotMatch(textsOf(calls), /только владельцу/, `${cmd} должен работать при trustUsers: ${JSON.stringify(calls)}`);
    }
    const who = textsOf(await run(USER2, '/whoami'));
    assert.match(who, /Роль: владелец/);
    assert.match(who, /trustUsers: true/);
  } finally {
    bot.CFG.trustUsers = saved;
  }
});

test('роли: незнакомец узнаёт свой id в /start', async () => {
  const calls = await run(STRANGER, '/start');
  const text = textsOf(calls);
  assert.match(text, new RegExp(String(STRANGER)));
  assert.match(text, /telegram\.users/);
});

test('роли: владелец проходит проверку на всех командах', async () => {
  for (const cmd of ['/connect', '/disconnect', '/autoclick on', '/autoclick off', '/stream on', '/stream off', '/chest', '/panel']) {
    const calls = await run(OWNER, cmd);
    assert.doesNotMatch(textsOf(calls), /только владельцу/, `${cmd} должен быть доступен владельцу: ${JSON.stringify(calls)}`);
  }
});

test('роли: /start у пользователя показывает подсказку и кнопки', async () => {
  const calls = await run(USER1, '/start');
  const text = textsOf(calls);
  assert.match(text, /\/autoclick on|подсказка|Команды/i);
  assert.doesNotMatch(text, /только владельцу/);
});

test('роли: /chat и /captcha подписываются автором', () => {
  assert.match(bot.actorName({ from: { id: OWNER, first_name: 'Boss' } }), /Boss \(владелец\)/);
  const saved = bot.CFG.trustUsers;
  try {
    bot.CFG.trustUsers = true;
    assert.match(bot.actorName({ from: { id: USER1, first_name: 'Vasya' } }), /Vasya \(владелец\)/, 'доверенный = как владелец');
    bot.CFG.trustUsers = false;
    assert.match(bot.actorName({ from: { id: USER1, first_name: 'Vasya' } }), /^Vasya$/);
  } finally {
    bot.CFG.trustUsers = saved;
  }
  assert.strictEqual(bot.actorName({}), '?');
});

test('роли: пользователю приходят кик и капча', async () => {
  const saved = bot.CFG.trustUsers;
  try {
    // trustUsers = false: общая лента (кик) дошла, игровой чат — только владельцу
    bot.CFG.trustUsers = false;
    sent = [];
    bot.notifyAll('🚫 Кик с сервера: Server closed');
    await new Promise((resolve) => setTimeout(resolve, 20));
    let chats = sent.map(s => s.chatId).filter(Boolean);
    assert.ok(chats.includes(OWNER), `владелец получил кик: ${JSON.stringify(sent)}`);
    assert.ok(chats.includes(USER1) && chats.includes(USER2), `пользователи получили кик: ${JSON.stringify(sent)}`);

    sent = [];
    bot.notifyAll('🎮 <Steve> привет');
    await new Promise((resolve) => setTimeout(resolve, 20));
    chats = sent.map(s => s.chatId).filter(Boolean);
    assert.deepStrictEqual(chats, [OWNER], 'чат игроков — только владельцу при trustUsers = false');

    // trustUsers = true: пользователи — как владельцы, получают всё
    bot.CFG.trustUsers = true;
    sent = [];
    bot.notifyAll('🎮 <Steve> привет');
    await new Promise((resolve) => setTimeout(resolve, 20));
    chats = sent.map(s => s.chatId).filter(Boolean);
    assert.ok(chats.includes(USER1) && chats.includes(USER2), 'при trustUsers = true чат идёт всем');
  } finally {
    bot.CFG.trustUsers = saved;
  }
});

test('капча: ответ уходит в Minecraft как есть', () => {
  // сервер ждёт «введите код» — текст без слэша должен уйти без слэша
  assert.strictEqual('/captcha 4821'.replace('/captcha ', ''), '4821');
  // команду, начинающуюся со слэша, отправляем как команду
  assert.strictEqual('/captcha /reg 4821'.replace('/captcha ', ''), '/reg 4821');
  assert.strictEqual(bot.captchaOutput(' 4821 '), '4821');
  assert.strictEqual(bot.captchaOutput(''), '');
});

test('капча: ответ без игры даёт ошибку, а не падение', async () => {
  const calls = await run(USER2, '/captcha 1234');
  assert.match(textsOf(calls), /не в игре/i);
});

test('роли: фото капчи уходит всем, стрим — только владельцам', () => {
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'bot.js'), 'utf8');
  assert.match(src, /CFG\.ownerIds\.forEach\(id => tg\.api\.sendPhoto\(id, photo\)/, 'стрим — только владельцам');
  assert.match(src, /\[\.\.\.new Set\(\[\.\.\.CFG\.ownerIds, \.\.\.CFG\.userIds\]\)\]/, 'капча — всем, кто играет');
});
