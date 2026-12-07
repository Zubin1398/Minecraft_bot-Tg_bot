'use strict';
// Вкладка «Бот»: живой чат, инвентарь как в Minecraft, карта в руке, скриншоты.
// Важно: всё, что нужно на загрузке ($ и API_KEY), объявлено в самом начале.

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

const API_KEY = '__GUI_KEY__';

let lastLive = null; // последние данные бота
let lastHeldMap = null; // последний полный кадр карты

async function api(name, arg) {
  const isWrite = ['command', 'shot', 'shotDelete', 'saveConfig', 'send'].includes(name);
  const res = await fetch(`/api/${name}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-gui-key': API_KEY },
    body: isWrite ? JSON.stringify(arg || {}) : '{}',
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.ok) throw new Error(data.message || `HTTP ${res.status}`);
  return data.result;
}

function esc(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

// ---------- чат ----------
const chatEl = $('#chat');
let lastChatCount = -1;
let lastChatRows = []; // последняя порция сообщений с сервера
let seenChat = new Set();

function chatTime(t) {
  try { return new Date(t).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' }); } catch (e) { return ''; }
}

function renderChat(rows) {
  lastChatRows = rows;
  const near = chatEl.scrollHeight - chatEl.scrollTop - chatEl.clientHeight < 60;
  let changed = rows.length !== lastChatCount;
  const frag = document.createDocumentFragment();
  for (const row of rows.slice(-200)) {
    const key = `${row.t}:${row.text}`;
    if (seenChat.has(key)) continue;
    seenChat.add(key);
    changed = true;
    const div = document.createElement('div');
    div.className = `chat-message is-${row.kind || 'chat'}`;
    const t = document.createElement('span');
    t.className = 't';
    t.textContent = chatTime(row.t);
    div.appendChild(t);
    div.appendChild(document.createTextNode(row.text));
    frag.appendChild(div);
  }
  if (!rows.length && lastChatCount !== 0) {
    chatEl.innerHTML = '<div class="chat-message is-empty">Сообщений пока нет - запусти бота и зайди на сервер</div>';
    lastChatCount = 0;
    return;
  }
  if (!changed) return;
  if (chatEl.querySelector('.is-empty')) chatEl.innerHTML = '';
  chatEl.appendChild(frag);
  lastChatCount = rows.length;
  if (near) chatEl.scrollTop = chatEl.scrollHeight;
}

function appendLocal(text, kind = 'bot') {
  const div = document.createElement('div');
  div.className = `chat-message is-${kind}`;
  const t = document.createElement('span');
  t.className = 't';
  t.textContent = chatTime(Date.now());
  div.appendChild(t);
  div.appendChild(document.createTextNode(text));
  chatEl.appendChild(div);
  chatEl.scrollTop = chatEl.scrollHeight;
  seenChat.add(`${Date.now()}:${text}`);
}

$('#btnClearChat').addEventListener('click', () => {
  chatEl.innerHTML = '';
  // запоминаем всё, что уже пришло: повторно эти строки в чат не добавятся
  seenChat = new Set((lastChatRows || []).map((r) => `${r.t}:${r.text}`));
  lastChatCount = (lastChatRows || []).length;
  if (!lastChatCount) {
    chatEl.innerHTML = '<div class="chat-message is-empty">Чат очищен</div>';
  }
});

$('#commandForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const input = $('#commandInput');
  const text = input.value.trim();
  if (!text) return;
  appendLocal(`> ${text}`, 'bot');
  input.value = '';
  try {
    const res = await api('command', { name: 'chat', arg: text });
    const inner = res && res.result && typeof res.result === 'object' ? res.result : res;
    if (inner && inner.ok === false) appendLocal(inner.message || 'бот не принял команду', 'error');
  } catch (err) {
    appendLocal(err.message, 'error');
  }
});

// ---------- карта в руке ----------
// Пиксели приходят base64 (4 байта на точку); рисуем 128x128 и растягиваем без сглаживания.
function drawHeldMap(heldMap) {
  const card = document.getElementById('mapCard');
  const canvas = document.getElementById('mapCanvas');
  if (!card || !canvas) return;
  if (!heldMap) {
    card.hidden = true;
    return;
  }
  card.hidden = false;
  const g = canvas.getContext('2d');
  g.clearRect(0, 0, canvas.width, canvas.height);

  if (heldMap.empty || !heldMap.rgba) {
    g.fillStyle = '#8b8b8b';
    g.fillRect(0, 0, canvas.width, canvas.height);
    g.fillStyle = '#3f3f3f';
    g.font = 'bold 14px Arial';
    g.textAlign = 'center';
    g.fillText('карта ещё не открывалась', canvas.width / 2, canvas.height / 2);
    g.textAlign = 'left';
    document.getElementById('mapHint').textContent = 'нет данных';
    document.getElementById('mapMeta').textContent = 'Сервер ещё не присылал изображение этой карты. Подержите карту в руке и пройдитесь - сервер дослает пиксели.';
    return;
  }

  const raw = atob(heldMap.rgba);
  const width = heldMap.width || 128;
  const height = heldMap.height || 128;
  const img = g.createImageData(width, height);
  for (let i = 0, p = 0; i < raw.length && p < img.data.length; i += 4, p += 4) {
    img.data[p] = raw.charCodeAt(i);
    img.data[p + 1] = raw.charCodeAt(i + 1);
    img.data[p + 2] = raw.charCodeAt(i + 2);
    img.data[p + 3] = raw.charCodeAt(i + 3);
  }
  const off = document.createElement('canvas');
  off.width = width;
  off.height = height;
  off.getContext('2d').putImageData(img, 0, 0);
  g.imageSmoothingEnabled = false;
  g.drawImage(off, 0, 0, canvas.width, canvas.height);

  document.getElementById('mapHint').textContent = `карта #${heldMap.id ?? '?'}`;
  const when = heldMap.updatedAt ? new Date(heldMap.updatedAt).toLocaleTimeString('ru-RU') : '-';
  document.getElementById('mapMeta').textContent =
    `id ${heldMap.id ?? '?'}  ·  масштаб ${heldMap.scale ?? '?'}  ·  обновлено ${when}${heldMap.locked ? '  ·  закрыта на замок' : ''}`;
}

const mapCanvasEl = document.getElementById('mapCanvas');
const mapZoomBtn = document.getElementById('btnMapZoom');
if (mapCanvasEl) {
  const toggleZoom = () => mapCanvasEl.classList.toggle('is-zoom');
  mapCanvasEl.addEventListener('click', toggleZoom);
  if (mapZoomBtn) mapZoomBtn.addEventListener('click', toggleZoom);
}

// Пояснение под плашкой, если бот не в игре
function whyNotPlaying(live, running) {
  if (!running) return '-';
  if (!live || !live.connected) return 'нет ответа от бота';
  if (live.loggedIn && !live.spawned) return 'в игре (лобби): ждём мира';
  if (live.spawned) return 'в мире, но без сущности (модифицированный сервер/прокси)';
  if (live.gotMessage) return 'сообщения идут, спавн не пришёл';
  return 'подключается…';
}

// ---------- статус ----------
function renderStatus(live) {
  const pill = $('#statusPill');
  const cfg = window.__CFG || null;

  const running = !!(live && (live.running || live.connected));
  const playing = !!(live && live.playing);
  const mapToShow = live && live.heldMap && (live.heldMap.rgba || live.heldMap.unchanged) ? live.heldMap : lastHeldMap;

  if (playing) {
    pill.textContent = 'В игре';
    pill.className = 'status-pill is-on';
    $('#botName').textContent = 'Бот: ' + (live.username || (cfg && cfg.minecraft.nick) || '-');
    $('#botHost').textContent = (cfg ? cfg.minecraft.host + ':' + cfg.minecraft.port : '') + '  ·  ' + (live.version || '');
    $('#hp').textContent = Math.round(live.health ?? 0) + '/' + (live.maxHealth || 20);
    $('#food').textContent = Math.round(live.food ?? 0) + '/' + (live.maxFood || 20);
    $('#xp').textContent = String(live.xp ?? 0);
    $('#xyz').textContent = live.xyz
      ? 'XYZ ' + live.xyz.x + ', ' + live.xyz.y + ', ' + live.xyz.z
      : (live.spawned ? 'в мире, позиция не пришла' : 'лобби');
  } else {
    pill.textContent = running ? 'Запущен, вне игры' : 'Выключен';
    pill.className = 'status-pill is-off';
    $('#botName').textContent = 'Бот: ' + ((cfg && cfg.minecraft.nick) || (live && live.username) || '-');
    $('#botHost').textContent = cfg ? cfg.minecraft.host + ':' + cfg.minecraft.port : '-';
    $('#hp').textContent = '-';
    $('#food').textContent = '-';
    $('#xp').textContent = '-';
    $('#xyz').textContent = whyNotPlaying(live, running);
  }

  // карта не зависит от «в игре»: показываем кадр, если он уже есть
  drawHeldMap(mapToShow);

  $('#botFooter').textContent = playing
    ? 'Клик по слоту - действие со слотом, правый клик - в руку, Shift+клик - выбросить. Данные раз в 2 с.'
    : running
      ? 'Бот запущен и подключается к серверу. Инвентарь и карта появятся, как только бот будет в мире.'
      : 'Бот выключен: нажмите «Запустить бота» на вкладке «Пульт».';
}

// ---------- скриншоты ----------
const shotsEl = $('#shots');
const lightbox = $('#lightbox');
const lightboxImg = $('#lightboxImg');
if (lightboxImg) lightboxImg.removeAttribute('src');

async function loadShots() {
  try {
    const list = await api('shots');
    shotsEl.innerHTML = '';
    if (!Array.isArray(list) || !list.length) {
      const empty = document.createElement('div');
      empty.className = 'shots-empty';
      empty.textContent = 'Скриншотов пока нет. Нажмите «Сделать скриншот» - сохраним текущий экран бота.';
      shotsEl.appendChild(empty);
      $('#shotsHint').textContent = '0';
      return;
    }
    $('#shotsHint').textContent = String(list.length);
    for (const shot of list.slice().reverse()) {
      const card = document.createElement('div');
      card.className = 'shot';
      const img = document.createElement('img');
      img.src = shot.url;
      img.alt = 'Скриншот ' + shot.name;
      img.loading = 'lazy';
      const meta = document.createElement('div');
      meta.className = 'shot-meta';
      const left = document.createElement('span');
      left.textContent = shot.time || '';
      const right = document.createElement('span');
      right.textContent = shot.size || '';
      meta.appendChild(left);
      meta.appendChild(right);
      const del = document.createElement('button');
      del.className = 'shot-del';
      del.type = 'button';
      del.textContent = '×';
      del.title = 'Удалить скриншот';
      del.addEventListener('click', async (e) => {
        e.stopPropagation();
        try {
          await api('shotDelete', { name: shot.name });
          loadShots();
          appendLocal('скриншот удалён', 'system');
        } catch (err) {
          appendLocal(err.message, 'error');
        }
      });
      card.appendChild(img);
      card.appendChild(meta);
      card.appendChild(del);
      card.addEventListener('click', () => {
        lightboxImg.src = shot.url;
        lightbox.hidden = false;
        lightbox.classList.add('is-open');
      });
      shotsEl.appendChild(card);
    }
  } catch (e) {
    $('#shotsHint').textContent = '-';
  }
}

async function makeShot() {
  const btn = $('#btnShot');
  btn.disabled = true;
  btn.textContent = 'Снимаю…';
  try {
    const res = await api('shot');
    if (res && res.ok === false) throw new Error(res.message || 'не удалось');
    appendLocal('скриншот сохранён', 'system');
    await loadShots();
  } catch (e) {
    appendLocal(`скриншот не сделан: ${e.message}`, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Сделать скриншот';
  }
}

$('#btnShot').addEventListener('click', makeShot);

function closeLightbox() {
  lightbox.hidden = true;
  lightbox.classList.remove('is-open');
  lightboxImg.removeAttribute('src');
}
$('#lightboxClose').addEventListener('click', closeLightbox);
lightbox.addEventListener('click', (e) => { if (e.target === lightbox) closeLightbox(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeLightbox(); });

// ---------- инвентарь ----------
const iconCache = new Map();

function baseName(name) {
  return String(name || '').replace(/^minecraft:/, '');
}

function colorFor(name) {
  let h = 0;
  for (const ch of baseName(name)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return `hsl(${h % 360}, 45%, 38%)`;
}

function makeSlot(item, index, opts = {}) {
  const slot = document.createElement('div');
  slot.className = 'mc-slot';
  slot.tabIndex = 0;
  slot.setAttribute('role', 'button');
  if (item) slot.dataset.slot = String(item.slot);
  if (opts.spot) slot.dataset.spot = opts.spot;
  if (!item) {
    slot.classList.add('is-empty');
    slot.setAttribute('aria-label', 'Пустой слот');
    return slot;
  }
  const name = baseName(item.name);
  const display = item.display || name;
  const fallback = document.createElement('div');
  fallback.className = 'fallback';
  fallback.style.background = colorFor(name);
  fallback.textContent = display.slice(0, 2);
  slot.appendChild(fallback);

  const attachIcon = (url) => {
    const img = document.createElement('img');
    img.alt = display;
    img.src = url;
    img.onload = () => { fallback.style.display = 'none'; };
    slot.appendChild(img);
  };
  if (iconCache.has(name)) {
    const url = iconCache.get(name);
    if (url) attachIcon(url);
  } else {
    iconCache.set(name, null);
    api('icon', { name, version: lastLive ? lastLive.version : undefined })
      .then((r) => {
        if (r && r.ok) { iconCache.set(name, r.url); attachIcon(r.url); }
      })
      .catch(() => {});
  }

  if (item.count > 1) {
    const c = document.createElement('span');
    c.className = 'count';
    c.textContent = item.count;
    slot.appendChild(c);
  }
  if (opts.label) {
    const idx = document.createElement('span');
    idx.className = 'num';
    idx.textContent = opts.label;
    slot.appendChild(idx);
  }

  slot.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (pendingMove && slot.dataset.spot !== pendingMove.spot) dweMoveTo(item.slot);
    else if (e.shiftKey) dweAction(item.slot, 'dropslot');
    else dweOpenMenu(slot, item);
  });
  slot.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    e.stopPropagation();
    dweHideMenu();
    dweCancelMove();
    dweAction(item.slot, 'equipslot');
  });
  slot.addEventListener('mouseenter', () => showTooltip(slot, { display, name, count: item.count, slot: item.slot }));
  slot.addEventListener('focus', () => showTooltip(slot, { display, name, count: item.count, slot: item.slot }));
  slot.addEventListener('mouseleave', hideTooltip);
  slot.addEventListener('blur', hideTooltip);
  return slot;
}

async function slotAction(slot, action, arg) {
  if (!lastLive || !lastLive.playing) return;
  try {
    const res = await api('command', { name: action, arg: String(slot) });
    const inner = res && res.result && typeof res.result === 'object' ? res.result : res;
    if (inner && inner.ok === false) return appendLocal(inner.message || 'бот не принял действие', 'error');
    appendLocal((inner && inner.message) || `${action} ${slot}`, 'bot');
    setTimeout(tick, 400);
  } catch (e) {
    appendLocal(e.message, 'error');
  }
}

// ---------- меню слота ----------
const slotMenu = $('#slotMenu');
let menuItem = null;
let menuSpot = null;
let pendingMove = null;

function dweHideMenu() {
  if (slotMenu) { slotMenu.hidden = true; slotMenu.classList.remove('is-open'); }
  document.querySelectorAll('.mc-slot.is-selected').forEach((s) => s.classList.remove('is-selected'));
}

function dweCancelMove() {
  pendingMove = null;
  document.querySelectorAll('.mc-slot.is-selected').forEach((s) => s.classList.remove('is-selected'));
}

function dweOpenMenu(slotEl, item) {
  dweCancelMove();
  menuItem = item;
  menuSpot = slotEl.dataset.spot || null;
  $('#slotMenuTitle').textContent = `Слот ${item.slot}: ${item.display || item.name} ×${item.count}`;
  slotMenu.hidden = false;
  slotMenu.classList.add('is-open');
  slotEl.classList.add('is-selected');

  const r = slotEl.getBoundingClientRect();
  const mw = 220;
  const mh = slotMenu.offsetHeight || 190;
  let left = r.right + 8;
  let top = r.top;
  if (left + mw > window.innerWidth - 8) left = r.left - mw - 8;
  if (left < 8) left = 8;
  if (top + mh > window.innerHeight - 8) top = window.innerHeight - mh - 8;
  if (top < 8) top = 8;
  slotMenu.style.left = `${left}px`;
  slotMenu.style.top = `${top}px`;

  const held = lastLive && lastLive.held;
  const inHand = !!held && String(held.name).replace(/^minecraft:/, '') === String(item.name).replace(/^minecraft:/, '');
  const useBtn = slotMenu.querySelector('[data-act="use"]');
  if (useBtn) {
    useBtn.disabled = !inHand;
    useBtn.title = inHand ? 'Правый клик предметом в руке' : 'Сначала возьмите предмет в руку';
  }
}

function dweAction(slot, action, arg) {
  return slotAction(slot, action, arg);
}

function dweStartMove(from) {
  pendingMove = { from, spot: menuSpot };
  dweHideMenu();
  const el = menuSpot ? document.querySelector(`.mc-slot[data-spot="${menuSpot}"]`) : null;
  if (el) el.classList.add('is-selected');
  appendLocal(`перемещение: слот ${from} -> программа ждёт слот назначения`, 'bot');
}

async function dweMoveTo(targetSlot) {
  const from = pendingMove && pendingMove.from;
  pendingMove = null;
  document.querySelectorAll('.mc-slot.is-selected').forEach((s) => s.classList.remove('is-selected'));
  if (from == null || from === targetSlot) return;
  try {
    const res = await api('command', { name: 'move', arg: `${from} ${targetSlot}` });
    const inner = res && res.result && typeof res.result === 'object' ? res.result : res;
    if (inner && inner.ok === false) return appendLocal(inner.message || 'не удалось переместить', 'error');
    appendLocal((inner && inner.message) || `переместил ${from} -> ${targetSlot}`, 'bot');
    setTimeout(tick, 500);
  } catch (e) {
    appendLocal(e.message, 'error');
  }
}

if (slotMenu) {
  slotMenu.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-act]');
    if (!btn || !menuItem) return;
    const act = btn.dataset.act;
    const slot = menuItem.slot;
    dweHideMenu();
    if (act === 'move') return dweStartMove(slot);
    dweAction(slot, act);
  });
}

document.addEventListener('click', (e) => {
  if (!slotMenu || slotMenu.hidden) return;
  if (slotMenu.contains(e.target)) return;
  dweHideMenu();
});
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  dweHideMenu();
  if (pendingMove) { dweCancelMove(); appendLocal('перемещение отменено', 'system'); }
});

// ---------- тултип ----------
const tooltip = document.getElementById('tooltip');

function showTooltip(anchor, info) {
  tooltip.innerHTML = '';
  const n = document.createElement('div');
  n.className = 'tt-name';
  n.textContent = info.display;
  const id = document.createElement('div');
  id.className = 'tt-id';
  id.textContent = info.name;
  tooltip.appendChild(n);
  tooltip.appendChild(id);
  if (info.count > 1) {
    const c = document.createElement('div');
    c.className = 'tt-row';
    c.textContent = `Количество: ${info.count}`;
    tooltip.appendChild(c);
  }
  const s = document.createElement('div');
  s.className = 'tt-row';
  s.textContent = `Слот ${info.slot}`;
  tooltip.appendChild(s);
  tooltip.hidden = false;
  const r = anchor.getBoundingClientRect();
  const tr = tooltip.getBoundingClientRect();
  let left = r.left + r.width / 2 - tr.width / 2;
  let top = r.top - tr.height - 8;
  if (top < 8) top = r.bottom + 8;
  left = Math.max(8, Math.min(left, window.innerWidth - tr.width - 8));
  tooltip.style.left = `${left}px`;
  tooltip.style.top = `${top}px`;
}

function hideTooltip() {
  tooltip.hidden = true;
}

// ---------- отрисовка инвентаря ----------
function renderInventory(live) {
  const cont = $('#mcContainer');
  const inv = $('#mcInv');
  const hot = $('#mcHotbar');
  const sep = $('#mcSep');
  const title = $('#mcTitle');
  cont.innerHTML = '';
  inv.innerHTML = '';
  hot.innerHTML = '';

  if (!live || !live.connected) {
    cont.hidden = true;
    sep.hidden = true;
    title.textContent = 'Инвентарь';
    $('#guiHint').textContent = live && live.running ? 'бот подключён, инвентарь пуст' : 'бот выключен';
    for (let i = 0; i < 27; i++) inv.appendChild(makeSlot(null, i, { spot: 'inv-' + i }));
    for (let i = 0; i < 9; i++) hot.appendChild(makeSlot(null, i, { spot: 'hot-' + i }));
    return;
  }

  const bySlot = new Map();
  for (const it of live.inventory || []) bySlot.set(it.slot, it);

  const win = live.window;
  if (win && Array.isArray(win.container)) {
    const size = win.slots || win.container.length;
    const rows = Math.max(1, Math.ceil(size / 9));
    const map = new Map();
    for (const it of win.container) map.set(it.slot, it);
    title.textContent = String(win.title || 'Контейнер').slice(0, 48);
    cont.hidden = false;
    sep.hidden = false;
    for (let i = 0; i < rows * 9; i++) cont.appendChild(makeSlot(map.get(i) || null, i, { spot: 'cont-' + i }));
    $('#guiHint').textContent = win.container.length + ' предмет(ов) в контейнере';
  } else {
    cont.hidden = true;
    sep.hidden = true;
    title.textContent = 'Инвентарь';
    const used = (live.inventory || []).filter((i) => i.slot >= 9 && i.slot < 46).length;
    $('#guiHint').textContent = used + ' предмет(ов)';
  }

  for (let i = 0; i < 27; i++) inv.appendChild(makeSlot(bySlot.get(9 + i) || null, i, { spot: 'inv-' + i }));
  for (let i = 0; i < 9; i++) hot.appendChild(makeSlot(bySlot.get(36 + i) || null, i, { spot: 'hot-' + i }));
}

// «Обновить» - сразу перезапросить данные, не ждать 2 секунды
function refreshNow() {
  const btn = document.getElementById('btnInvRefresh');
  if (btn) btn.disabled = true;
  tick().finally(() => {
    if (btn) { btn.disabled = false; }
  });
}
const invRefreshBtn = document.getElementById('btnInvRefresh');
if (invRefreshBtn) invRefreshBtn.addEventListener('click', refreshNow);

// ---------- цикл ----------
let firstLive = true;

async function tick() {
  try {
    const live = await api('live');
    // карта приходит целиком только при изменении; при пометке unchanged берём прошлый кадр
    if (live && live.heldMap) {
      if (live.heldMap.rgba) lastHeldMap = live.heldMap;
      else if (live.heldMap.unchanged && lastHeldMap && lastHeldMap.id === live.heldMap.id) live.heldMap = lastHeldMap;
    } else {
      // карты в руке нет или кадр устарел - окно карты нужно спрятать
      lastHeldMap = null;
      if (live) delete live.heldMap;
    }
    lastLive = live;
    renderStatus(live);
    renderInventory(live);
    const rows = await api('chat');
    renderChat(Array.isArray(rows) ? rows : []);
    firstLive = false;
  } catch (e) {
    if (firstLive) {
      renderStatus(null);
      renderInventory(null);
      firstLive = false;
    }
  }
}

// конфиг нужен шапке: берём из моста, затем стартуем цикл
fetch('/api/config', {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-gui-key': API_KEY },
  body: '{}',
})
  .then((r) => r.json())
  .then((d) => { window.__CFG = d && d.result ? d.result.config : null; })
  .catch(() => {})
  .finally(() => {
    tick();
    loadShots();
  });

setInterval(tick, 2000);
setInterval(loadShots, 5000);
