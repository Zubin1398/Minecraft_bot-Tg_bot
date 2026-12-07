// Проверки без запуска Telegram и без Minecraft: геометрия кадра, отрисовка PNG,
// формат InputFile, кнопки, конфиг, прокси, план автоударов. Запуск: npm test
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { EventEmitter } = require('node:events');

// Свой конфиг, чтобы тесты не зависели от реального config.json
const TEST_CONFIG = path.join(os.tmpdir(), `mc-tg-bot-test-${process.pid}.json`);
fs.writeFileSync(TEST_CONFIG, JSON.stringify({
  telegram: { token: '0:test', owners: [1] },
  minecraft: { host: 'example.net', port: 25565, nick: 'testbot', version: '1.21.11', password: 'secret' },
}));
process.env.BOT_CONFIG = TEST_CONFIG;

const test = require('node:test');
const assert = require('node:assert');
const { InputFile } = require('grammy');
const bot = require('./bot.js');
const { loadConfig } = require('./lib/config');
const proxy = require('./lib/proxy');

const { hotbarSlotAt, menuSlotAt, drawWorldScreen, drawMenuFrame, worldGeom } = bot;
const { WORLD_W, WORLD_H, HB_S, HB_GAP, HB_BX, HB_BY } = worldGeom;

function pngSize(buf) {
  assert.ok(Buffer.isBuffer(buf), 'ожидался Buffer');
  assert.deepStrictEqual([...buf.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47], 'нет PNG-подписи');
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

// геометрия меню из bot.js: MENU_X0=10, MENU_Y0=30, MENU_S=64, MENU_GAP=6, cols=9
function menuPoint(col, row, height) {
  return [(10 + col * 70 + 32) / 720, (30 + row * 70 + 32) / height];
}

test('хотбар: точка кадра превращается в слот 36–44', () => {
  const midY = (HB_BY + HB_S / 2) / WORLD_H;
  for (let i = 0; i < 9; i++) {
    const x = (HB_BX + i * (HB_S + HB_GAP) + HB_S / 2) / WORLD_W;
    assert.strictEqual(hotbarSlotAt(x, midY), 36 + i, `слот ${i}`);
  }
  assert.strictEqual(hotbarSlotAt(0.5, 0.1), null, 'верх кадра — не слот');
  assert.strictEqual(hotbarSlotAt(0.01, midY), null, 'левее хотбара — не слот');
});

test('меню: точка кадра превращается в номер слота по сетке 9x3', () => {
  const win = { inventoryStart: 27 };
  const height = 30 + 3 * 70 + 10; // menuHeight()
  for (const [col, row] of [[0, 0], [4, 1], [8, 2]]) {
    const [x, y] = menuPoint(col, row, height);
    assert.strictEqual(menuSlotAt(x, y, win), row * 9 + col);
  }
  const h9 = 30 + 1 * 70 + 10; // menuHeight() для контейнера на 9 слотов
  const [x0, y0] = menuPoint(0, 0, h9);
  assert.strictEqual(menuSlotAt(x0, y0, { inventoryStart: 9 }), 0);
  assert.strictEqual(menuSlotAt(x0, 0.95, { inventoryStart: 9 }), null, 'за пределами контейнера');
});

test('кадр мира рисуется в PNG нужного размера', () => {
  const size = pngSize(drawWorldScreen());
  assert.deepStrictEqual(size, { width: WORLD_W, height: WORLD_H });
});

test('кадр меню раскладывает слоты по it.slot и нумерует их', () => {
  const slots = new Array(27).fill(null);
  slots[3] = { name: 'diamond', count: 5, slot: 3 };
  slots[20] = { name: 'emerald', count: 2, slot: 20 };
  const win = {
    inventoryStart: 27,
    slots,
    containerItems: () => slots.filter(Boolean),
  };
  const size = pngSize(drawMenuFrame(win));
  assert.deepStrictEqual(size, { width: 720, height: 250 }, '3 ряда по 9 слотов');
  assert.strictEqual(drawMenuFrame({ inventoryStart: 27, slots, containerItems: () => [] }), null, 'пустое окно — null');
});

test('автоудары: первые aimHits — с наведением, дальше без', () => {
  const plan = (hits, aim) => Array.from({ length: hits }, (_, i) => bot.hitPlan(i, aim));
  assert.deepStrictEqual(plan(5, 3), ['aim', 'aim', 'aim', 'swing', 'swing']);
  assert.deepStrictEqual(plan(2, 3), ['aim', 'aim'], 'меньше aimHits — все с наведением');
  assert.deepStrictEqual(plan(3, 0), ['swing', 'swing', 'swing'], 'aimHits=0 — только взмахи');
});

test('автоудары: интервал с разбросом не выходит за пределы', () => {
  assert.strictEqual(bot.nextDelay(900, 0), 900, 'без разброса — ровно интервал');
  assert.strictEqual(bot.nextDelay(900, 15, () => 0), 765, 'нижняя граница');
  assert.strictEqual(bot.nextDelay(900, 15, () => 0.5), 900, 'середина');
  assert.strictEqual(bot.nextDelay(900, 15, () => 0.999999), 1035, 'верхняя граница');
  for (let i = 0; i < 100; i++) {
    const d = bot.nextDelay(900, 15);
    assert.ok(d >= 765 && d <= 1035, `интервал вне диапазона: ${d}`);
  }
});

test('InputFile: буфер первым аргументом, имя вторым', async () => {
  const raw = await new InputFile(Buffer.from([1, 2, 3]), 'menu.png').toRaw();
  assert.ok(Buffer.isBuffer(raw), 'буфер должен уходить как есть (переиспользуемый)');
  assert.strictEqual(raw.length, 3);
});

test('кнопки: текст = команда, callback_data влезает в лимит Telegram', () => {
  const { inline_keyboard } = bot.keyboard();
  assert.ok(inline_keyboard.length > 0);
  for (const row of inline_keyboard) {
    for (const btn of row) {
      const cmd = btn.callback_data.replace(/^cmd:/, '');
      assert.ok(cmd.startsWith('/'), `callback_data без команды: ${btn.callback_data}`);
      assert.ok(btn.text.includes(cmd), `текст "${btn.text}" не содержит команду ${cmd}`);
      assert.ok(Buffer.byteLength(btn.callback_data) <= 64, `callback_data длиннее 64 байт: ${btn.callback_data}`);
    }
  }
  assert.ok(inline_keyboard.every(row => row.length <= 3), 'не больше 3 кнопок в ряд — иначе текст обрежется');
});

test('кнопки: у каждой есть обработчик команды в bot.js', () => {
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, 'bot.js'), 'utf8');
  const registered = new Set((src.match(/tg\.command\('([a-z]+)'/g) || [])
    .map(s => s.slice("tg.command('".length, -1)));
  for (const cmd of bot.KB_LAYOUT.flat()) {
    const name = cmd.split(/\s+/)[0].slice(1);
    assert.ok(registered.has(name), `кнопка ${cmd}: команда /${name} не зарегистрирована`);
  }
});

test('кнопки: нажатие превращается в команду, которую узнаёт фильтр command', async () => {
  const { Context } = require('grammy');
  const sent = [];
  const orig = bot.tg.handleUpdate;
  bot.tg.handleUpdate = async (u) => { sent.push(u); };
  try {
    const ctx = {
      update: { update_id: 42 },
      callbackQuery: { from: { id: 1 }, message: { message_id: 7, chat: { id: 1, type: 'private' } } },
      answerCallbackQuery: async () => {},
    };
    await bot.dispatchCommand(ctx, 'cmd:/autoclick on');
  } finally {
    bot.tg.handleUpdate = orig;
  }
  assert.strictEqual(sent.length, 1, 'должен уйти один синтетический апдейт');
  const update = sent[0];
  assert.strictEqual(update.message.text, '/autoclick on');
  assert.deepStrictEqual(update.message.chat, { id: 1, type: 'private' });
  assert.strictEqual(update.message.from.id, 1);

  const api = bot.tg.api;
  const c = new Context(update, api, { user: { id: 0, is_bot: true, first_name: 'b', username: 'testbot' } });
  assert.ok(Context.has.command('autoclick')(c), 'фильтр command должен узнать /autoclick');
  assert.strictEqual(c.match, 'on', 'аргумент команды должен дойти до обработчика');
});
