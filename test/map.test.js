'use strict';
// Палитра карт: формула оттенков, известные цвета и наложение пакета map.
const test = require('node:test');
const assert = require('node:assert');
const map = require('../lib/map');

const px = (id) => {
  const v = map.PALETTE[id];
  return [v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff];
};

test('карта: палитра совпадает с формулой оттенков', () => {
  // вода (base 12): оттенки x180 / x220 / x255 / x135, проверено по таблице Minecraft
  assert.deepStrictEqual(px(12 * 4 + 0), [45, 45, 180, 255]);
  assert.deepStrictEqual(px(12 * 4 + 1), [55, 55, 220, 255]);
  assert.deepStrictEqual(px(12 * 4 + 2), [64, 64, 255, 255]);
  assert.deepStrictEqual(px(12 * 4 + 3), [33, 33, 135, 255]);
  // трава (base 1) и камень (base 11)
  assert.deepStrictEqual(px(1 * 4 + 2), [127, 178, 56, 255]);
  assert.deepStrictEqual(px(11 * 4 + 2), [112, 112, 112, 255]);
  // прозрачный цвет (base 0)
  assert.strictEqual(px(0)[3], 0);
});

test('карта: пакет раскладывает пиксели по координатам', () => {
  const state = map.newMapState(7);
  // область 2x2 в точке (100, 3): белый камень с разными оттенками
  const data = Buffer.from([11 * 4 + 2, 11 * 4 + 0, 11 * 4 + 1, 11 * 4 + 3]);
  map.applyPacket(state, { itemDamage: 7, scale: 2, locked: false, columns: 2, rows: 2, x: 100, y: 3, data });

  const at = (x, y) => px2(state, x, y);
  const px2 = (st, x, y) => {
    const v = st.colors[y * 128 + x];
    return [v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff];
  };
  assert.deepStrictEqual(at(100, 3), [112, 112, 112, 255]);
  assert.deepStrictEqual(at(101, 3), [79, 79, 79, 255]);
  assert.deepStrictEqual(at(100, 4), [96, 96, 96, 255]);
  assert.deepStrictEqual(at(101, 4), [59, 59, 59, 255]);
  assert.strictEqual(state.scale, 2);
  // соседние пиксели не задеты
  assert.strictEqual(state.colors[3 * 128 + 102], 0);
});

test('карта: повторные пакеты обновляют только свою область', () => {
  const state = map.newMapState(1);
  map.applyPacket(state, { columns: 1, rows: 1, x: 0, y: 0, data: Buffer.from([11 * 4 + 2]) });
  map.applyPacket(state, { columns: 1, rows: 1, x: 127, y: 127, data: Buffer.from([1 * 4 + 2]) });
  assert.deepStrictEqual(px2(state, 0, 0), [112, 112, 112, 255]);
  assert.deepStrictEqual(px2(state, 127, 127), [127, 178, 56, 255]);
});

function px2(st, x, y) {
  const v = st.colors[y * 128 + x];
  return [v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff];
}

test('карта: payload отдаёт 128x128 пикселей одной строкой', () => {
  const state = map.newMapState(3);
  map.applyPacket(state, { columns: 1, rows: 1, x: 0, y: 0, data: Buffer.from([8 * 4 + 2]) });
  const payload = map.toPayload(state);
  assert.strictEqual(payload.id, 3);
  assert.strictEqual(payload.width, 128);
  assert.strictEqual(payload.pixels, 128 * 128);
  const buf = Buffer.from(payload.rgba, 'base64');
  assert.strictEqual(buf.length, 128 * 128 * 4);
  const first = buf.readUInt32LE(0);
  assert.deepStrictEqual([first & 0xff, (first >>> 8) & 0xff, (first >>> 16) & 0xff], [255, 255, 255]);
});
