'use strict';
// Причина кика: NBT-компонент (1.20.3+), JSON-строка, обычная строка, мусор.

const test = require('node:test');
const assert = require('node:assert');
const minecraftData = require('minecraft-data');
const kick = require('../lib/kick');

const registry = minecraftData('1.21.11');
const render = kick.createRenderer(registry);

const nbt = (value) => ({ type: 'compound', value });

test('kick: обычная строка', () => {
  const info = kick.describeKick('Server closed', render);
  assert.strictEqual(info.text, 'Server closed');
  assert.strictEqual(info.raw, 'Server closed');
});

test('kick: NBT-компонент с текстом (формат 1.20.3+)', () => {
  const info = kick.describeKick(nbt({ text: { type: 'string', value: 'Вы кикнуты админом' } }), render);
  assert.strictEqual(info.text, 'Вы кикнуты админом');
  assert.match(info.raw, /compound/, 'сырой ответ сохраняется');
});

test('kick: NBT с translate разворачивается в текст', () => {
  const info = kick.describeKick(nbt({ translate: { type: 'string', value: 'multiplayer.disconnect.kicked' } }), render);
  assert.strictEqual(info.text, 'Kicked by an operator');
  assert.strictEqual(info.hint, undefined, 'hint считает formatKick');
});

test('kick: NBT с extra собирается в одну строку', () => {
  const reason = nbt({
    text: { type: 'string', value: 'Kicked: ' },
    extra: {
      type: 'list',
      value: {
        type: 'compound',
        value: [
          { text: { type: 'string', value: 'you are ' } },
          { text: { type: 'string', value: 'afk' } },
        ],
      },
    },
  });
  assert.strictEqual(kick.describeKick(reason, render).text, 'Kicked: you are afk');
});

test('kick: JSON-строка', () => {
  assert.strictEqual(kick.describeKick('{"text":"json reason"}', render).text, 'json reason');
});

test('kick: пусто и мусор', () => {
  assert.deepStrictEqual(kick.describeKick(null, render), { text: '', raw: '' });
  assert.deepStrictEqual(kick.describeKick(undefined, render), { text: '', raw: '' });
  const junk = kick.describeKick({ foo: 'bar' }, render);
  assert.match(junk.text, /foo/, 'непонятный объект показывается сырым JSON');
});

test('kick: работает без рендера (запасной разбор NBT)', () => {
  const reason = nbt({ text: { type: 'string', value: 'fallback text' } });
  assert.strictEqual(kick.describeKick(reason, null).text, 'fallback text');
});

test('kick: подсказки по частым причинам', () => {
  assert.match(kick.hint('You are already logged in!'), /ник/);
  assert.match(kick.hint('Please login with /login'), /minecraft\.password/);
  assert.match(kick.hint('You are banned from this server'), /бан|чёрный/);
  assert.match(kick.hint('Server is full'), /заполнен/);
  assert.match(kick.hint('Kicked by an operator'), /администратор/);
  assert.strictEqual(kick.hint('какой-то уникальный текст'), '');
  assert.strictEqual(kick.hint(''), '');
});

test('kick: причины обрыва соединения', () => {
  assert.match(kick.describeEnd('timeout'), /таймаут/);
  assert.match(kick.describeEnd('socketClosed'), /закрыл/);
  assert.strictEqual(kick.describeEnd(null), '');
  assert.strictEqual(kick.describeEnd('что-то своё'), 'что-то своё');
});

test('kick: сообщение в Telegram и отчёт /kick', () => {
  assert.match(kick.formatKick(null), /данных нет/);
  const info = { time: new Date(), text: 'Server closed', raw: 'Server closed', hint: '' };
  assert.match(kick.formatKick(info), /🚫 Кик с сервера: Server closed/);
  assert.match(kick.formatKick({ ...info, text: '', hint: 'таймаут' }), /🧩 Похоже: таймаут/);
  assert.match(kick.formatKickReport(null), /не было/);
  const report = kick.formatKickReport({ ...info, text: 'Вы кикнуты', raw: '{"text":"Вы кикнуты"}' });
  assert.match(report, /Причина: Вы кикнуты/);
  assert.match(report, /Сырой ответ сервера/);
  assert.doesNotMatch(kick.formatKickReport(info), /Сырой/, 'без повтора, когда raw == text');
});

test('kick: кик до входа в игру помечается отдельно', () => {
  const info = { time: new Date(), text: 'Unknown protocol version', raw: 'Unknown protocol version', hint: '', stage: 'вход' };
  assert.match(kick.formatKick(info), /этапе входа/);
  assert.match(kick.formatKickReport(info), /до входа в игру/);
  const inGame = { ...info, stage: 'игра' };
  assert.doesNotMatch(kick.formatKick(inGame), /этапе входа/);
  assert.match(kick.formatKickReport(inGame), /Этап: в игре/);
});
