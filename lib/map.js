'use strict';
// Карта Minecraft: копим изменения из пакета map и отдаём пиксели странице.
// В 1.21.11 пакет шлёт buffer цветов (1 байт на пиксель - ID палитры base*4+shade).

// Базовая палитра карт: 62 цвета (ID = base, оттенки x180 / x220 / x255 / x135).
// Сверено с таблицей Minecraft Map item format и с официальной формулой shade.
const BASE_COLORS = [
  [0, 0, 0], [127, 178, 56], [247, 233, 163], [199, 199, 199], [255, 0, 0], [160, 160, 255], [167, 167, 167], [0, 124, 0],
  [255, 255, 255], [164, 168, 184], [151, 109, 77], [112, 112, 112], [64, 64, 255], [143, 119, 72], [255, 252, 245], [216, 127, 51],
  [178, 76, 216], [102, 153, 216], [229, 229, 51], [127, 204, 25], [242, 127, 165], [76, 76, 76], [153, 153, 153], [76, 127, 153],
  [127, 63, 178], [51, 76, 178], [102, 76, 51], [102, 127, 51], [153, 51, 51], [25, 25, 25], [250, 238, 77], [92, 219, 213],
  [74, 128, 255], [0, 217, 58], [129, 86, 49], [112, 2, 0], [209, 177, 161], [159, 82, 36], [149, 87, 108], [112, 108, 138],
  [186, 133, 36], [103, 117, 53], [160, 77, 78], [57, 41, 35], [135, 107, 98], [87, 92, 92], [122, 73, 88], [76, 62, 92],
  [76, 50, 35], [76, 82, 42], [142, 60, 46], [37, 22, 16], [189, 48, 49], [148, 63, 97], [92, 25, 29], [22, 126, 134],
  [58, 142, 140], [86, 44, 62], [20, 180, 133], [100, 100, 100], [216, 175, 147], [127, 167, 150],
];

const SHADES = [180, 220, 255, 135];

// Готовая палитра из 256 цветов: индекс = base * 4 + shade (RGBA)
const PALETTE = (() => {
  const out = new Uint32Array(256);
  for (let base = 0; base < BASE_COLORS.length; base++) {
    const [r, g, b] = BASE_COLORS[base];
    for (let shade = 0; shade < 4; shade++) {
      const m = SHADES[shade];
      const rr = Math.floor((r * m) / 255);
      const gg = Math.floor((g * m) / 255);
      const bb = Math.floor((b * m) / 255);
      const alpha = base === 0 ? 0 : 255;
      out[base * 4 + shade] = ((alpha << 24) | (bb << 16) | (gg << 8) | rr) >>> 0;
    }
  }
  return out;
})();

function newMapState(id) {
  return {
    id: Number(id) || 0,
    scale: 0,
    locked: false,
    width: 128,
    height: 128,
    colors: new Uint32Array(128 * 128),
    updatedAt: 0,
  };
}

// Накладываем пакет map на состояние. Работает и с RGBA (1.21.5+), и с палитрой.
function applyPacket(map, packet) {
  const state = map || newMapState(packet && (packet.itemDamage ?? packet.mapId));
  if (!state || !packet) return state;
  if (Number.isFinite(packet.scale)) state.scale = packet.scale;
  if (typeof packet.locked === 'boolean') state.locked = packet.locked;
  const cols = Number(packet.columns) || 0;
  const rows = Number(packet.rows) || 0;
  const data = packet.data;
  if (cols <= 0 || rows <= 0 || !data) return state;

  const perPixel = data.length / (cols * rows) >= 4 ? 4 : 1;
  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < cols; col++) {
      const px = (packet.x | 0) + col;
      const py = (packet.y | 0) + row;
      if (px < 0 || py < 0 || px >= 128 || py >= 128) continue;
      if (perPixel === 4) {
        const o = (row * cols + col) * 4;
        const alpha = data[o + 3];
        state.colors[py * 128 + px] = ((alpha << 24) | (data[o + 2] << 16) | (data[o + 1] << 8) | data[o]) >>> 0;
      } else {
        const id = data[row * cols + col];
        state.colors[py * 128 + px] = PALETTE[id] || 0;
      }
    }
  }
  state.updatedAt = Date.now();
  return state;
}

// Что отдаём странице: размеры, масштаб, время и base64 цветов (по 4 байта на пиксель)
function toPayload(state) {
  if (!state) return null;
  const buf = Buffer.alloc(state.colors.length * 4);
  for (let i = 0; i < state.colors.length; i++) buf.writeUInt32LE(state.colors[i], i * 4);
  return {
    id: state.id,
    scale: state.scale,
    locked: state.locked,
    width: state.width,
    height: state.height,
    updatedAt: state.updatedAt,
    pixels: state.colors.length,
    rgba: buf.toString('base64'),
  };
}

module.exports = { newMapState, applyPacket, toPayload, PALETTE, BASE_COLORS };
