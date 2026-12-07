'use strict';
// Обнаружение капчи по тексту из чата/action bar/титула/окна.

const test = require('node:test');
const assert = require('node:assert');
const minecraftData = require('minecraft-data');
const captcha = require('../lib/captcha');

const registry = minecraftData('1.21.11');
const OPTS = {
  keywords: ['капча', 'капчу', 'captcha', 'не робот', 'вы не робот', 'робот', 'бот'],
  ignore: ['пример капчи'],
  throttleMs: 15000,
  cooldownMs: 60000,
};

const check = (text, source = 'system', opts = OPTS) => captcha.detect(text, source, opts);

test('капча: ключевые слова из чата, action bar, титула', () => {
  assert.deepStrictEqual(
    { hit: check('Пожалуйста, введите капчу').hit, keyword: check('Пожалуйста, введите капчу').keyword },
    { hit: true, keyword: 'капчу' },
  );
  const bar = check('Вы не робот? Введите код', 'actionbar');
  assert.strictEqual(bar.hit, true);
  assert.strictEqual(bar.keyword, 'не робот');
  assert.match(bar.label, /action bar/);
  assert.strictEqual(check('CAPTCHA code', 'title').hit, true);
  assert.strictEqual(check('Напишите бот', 'chat').hit, true);
});

test('капча: обычный текст не срабатывает', () => {
  assert.strictEqual(check('<Steve> привет').hit, false);
  assert.strictEqual(check('Добро пожаловать на сервер').hit, false);
  assert.strictEqual(check('').hit, false);
});

test('капча: «не робот» не двойное срабатывание и не ловит фразу через ignore', () => {
  const hit = check('Вы не робот');
  assert.strictEqual(hit.keyword, 'не робот');
  assert.strictEqual(check('Пример капчи: 1234').hit, false, 'ignore выключает проверку');
});

test('капча: рендер NBT и JSON', () => {
  const nbt = { type: 'compound', value: { text: { type: 'string', value: 'Введите капчу' } } };
  assert.match(captcha.describe(nbt, registry), /Введите капчу/);
  assert.match(captcha.describe('{"text":"Введите капчу"}', registry), /Введите капчу/);
  assert.strictEqual(captcha.describe('plain', registry), 'plain');
});

test('капча: текст окна — заголовок и предметы', () => {
  const win = {
    title: 'Проверка',
    type: 'minecraft:generic_9x1',
    slots: [{ name: 'paper', displayName: 'Нажмите, если не робот' }, null],
  };
  const flat = captcha.windowText(win);
  assert.match(flat, /Проверка/);
  assert.match(flat, /не робот/);
  assert.strictEqual(check(flat, 'window').hit, true);
});

test('капча: ограничитель отправок', () => {
  let now = 1_000_000_000;
  const throttle = captcha.createThrottle({ throttleMs: 10000, cooldownMs: 60000 }, () => now);
  assert.strictEqual(throttle('капча 1'), true, 'первое срабатывание');
  assert.strictEqual(throttle('капча 1'), false, 'слишком часто');
  now += 10000;
  assert.strictEqual(throttle('капча 1'), false, 'тот же текст — ещё кулдаун');
  now += 10000;
  assert.strictEqual(throttle('капча 2'), true, 'другое сообщение после throttleMs');
  now += 60000;
  assert.strictEqual(throttle('капча 2'), true, 'тот же текст после кулдауна');
});

test('капча: сообщение в Telegram', () => {
  const msg = captcha.alertMessage({
    keyword: 'капча', source: 'actionbar', label: '📢 action bar', text: 'Введите капчу', history: ['· старый текст'],
  });
  assert.match(msg, /Похоже, сервер просит пройти капчу/);
  assert.match(msg, /📢 action bar/);
  assert.match(msg, /«капча»/);
  assert.match(msg, /\/captcha ответ/);
  assert.match(msg, /старый текст/);
});
