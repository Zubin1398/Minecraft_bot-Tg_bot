const mineflayer = require('mineflayer');
const { Bot, InputFile } = require('grammy');
const { createCanvas } = require('@napi-rs/canvas');
const fs = require('fs');
const path = require('path');
const { loadConfig } = require('./lib/config');
const proxy = require('./lib/proxy');
const kickInfo = require('./lib/kick');
const mapData = require('./lib/map');
const { detect, createThrottle, describe, windowText, alertMessage, maskText } = require('./lib/captcha');

// ================= НАСТРОЙКИ =================
// Всё в config.json рядом с bot.js (образец — config.example.json, поля описаны в README).
let CFG;
try {
  CFG = loadConfig();
} catch (e) {
  console.error('Конфиг:', e.message);
  process.exit(1);
}
// =============================================

let bot = null;
let menuWin = null;         // окно, открытое правым кликом (компас и т.п.)
let chestWin = null;        // контейнер, открытый через /chest
let pendingWindowKind = null; // какое окно ждём: 'menu' | 'chest'
let manualClose = false;    // true — отключились сами, переподключаться не надо
let reconnectTimer = null;
let reconnectDelay = CFG.reconnect.initialDelayMs; // растёт до reconnect.maxDelayMs
let lastKick = null;
let activeLogin = null;
let liveMaps = null;
let spawned = false; // бот вошёл в мир (spawn)
let receivedGameMessage = false; // сервер уже писал боту в чат: значит, он подключён
let loggedIn = false; // бот прошёл вход на сервер (лобби или мир - неважно)
let heldMapCache = null; // последняя отправленная карта: не дублируем 64 КБ в каждом опросе // карты, которые сервер прислал в этом соединении: Map(mapId -> состояние) // авто-логин текущего соединения (для капчи)        // последняя причина кика — для /kick

// botInfo задан заранее: без него грамmY не обрабатывает апдейты (и это делает обработчики тестируемыми)
const tg = new Bot(CFG.tgToken, { botInfo: { id: 0, is_bot: true, first_name: 'mc-tg-bot', username: 'mc_tg_bot' } });

function isOwner(ctx) {
  return isOwnerId(ctx.from?.id);
}

// ============ ДОСТУП ============
// owner — владелец из config.json, user — из telegram.users.
// trustUsers = true делает пользователей равными владельцу: кого добавить, решает
// владелец, он же сам настраивает конфиг. trustUsers = false — пользователи только играют.
function hasAllRights() {
  return CFG.trustUsers === true;
}

function isOwnerId(id) {
  return id != null && CFG.ownerIds.includes(Number(id));
}

function isTrustedId(id) {
  return id != null && CFG.userIds.includes(Number(id)) && hasAllRights();
}

// Есть доступ к боту вообще (любая роль)
function isUserId(id) {
  return isOwnerId(id) || (id != null && CFG.userIds.includes(Number(id)));
}

// 'owner' — всё, 'user' — только игра (когда trustUsers = false)
function roleOf(id) {
  if (isOwnerId(id)) return 'owner';
  if (isTrustedId(id)) return 'owner';
  if (id != null && CFG.userIds.includes(Number(id))) return 'user';
  return null;
}

function requireRole(ctx, role) {
  const who = roleOf(ctx.from?.id);
  if (who === 'owner') return true;
  if (role === 'user' && who === 'user') return true;
  if (!who) return false;
  // известный пользователь пытается сделать то, что только владельцу
  if (ctx.message) noteOwnerOnly(ctx);
  return false;
}
function roleDeniedText(ctx) {
  const who = roleOf(ctx.from?.id);
  if (!who) return 'Нет доступа. Твой Telegram id: ' + (ctx.from?.id ?? '?') + ' — попроси владельца добавить его в config.json.';
  if (who === 'user') return 'Это действие доступно только владельцу: сейчас trustUsers = false.';
  return 'Это действие доступно только владельцу бота.';
}

function noteOwnerOnly(ctx) {
  try {
    ctx.reply('⛔ ' + roleDeniedText(ctx));
  } catch (e) {
    // ignore
  }
}

// Получатели ленты: кик, перезаход, вход и капча. При trustUsers пользователи получают всё,
// во всех остальных случаях — только эти сообщения, без флуда игрового чата.
function notifyAll(text) {
  const shared = isUserNotice(text);
  for (const id of CFG.ownerIds) sendTo(id, text);
  if (!shared && !hasAllRights()) return;
  for (const id of CFG.userIds) {
    if (!isUserId(id)) continue;
    sendTo(id, text);
  }
}

// Одна точка отправки текста: api.raw — метод без кеша шорткатов grammY
function sendTo(id, text) {
  return tg.api.raw.sendMessage({ chat_id: id, text }).catch(() => {});
}

function isUserNotice(text) {
  // Кик, перезаход, вход на сервер и капча — общие; чат и окна — только владельцу.
  const body = String(text || '');
  return ['Кик с сервера', 'Кик:', 'Перезахожу на сервер', 'Зашёл на сервер', 'Похоже, сервер просит']
    .some(prefix => body.includes(prefix));
}

// Кто заказал действие — чтобы ответить автором действия, а не всем
function actorName(ctx) {
  const u = ctx.from;
  if (!u) return '?';
  const name = [u.first_name, u.last_name].filter(Boolean).join(' ') || u.username || String(u.id);
  return roleOf(u.id) === 'owner' ? `${name} (владелец)` : name;
}

function mcReady() {
  return bot && bot.entity;
}

function clearWindows() {
  menuWin = null;
  chestWin = null;
  pendingWindowKind = null;
}

function clearReconnect() {
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
}

function scheduleReconnect() {
  if (!CFG.reconnect.enabled || manualClose || reconnectTimer) return;
  const delay = reconnectDelay;
  reconnectDelay = Math.min(reconnectDelay * 2, CFG.reconnect.maxDelayMs);
  console.log(`Переподключение через ${delay / 1000} с...`);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    if (bot || manualClose) return;
    try {
      connect();
    } catch (e) {
      console.error('reconnect error:', e.message);
      scheduleReconnect();
    }
  }, delay);
}

function connect() {
  manualClose = false;
  clearReconnect();

  const old = bot;
  const options = {
    host: CFG.host,
    port: CFG.port,
    username: CFG.nick,
    version: CFG.version,
    auth: CFG.auth,
  };
  if (CFG.proxy.enabled) {
    // minecraft-protocol не умеет agent для игрового сокета — подменяем connect целиком
    options.connect = proxy.makeConnect({ host: CFG.host, port: CFG.port, proxyUrl: CFG.proxy.url });
    console.log(`Подключение через прокси ${CFG.proxy.url}`);
  }
  const b = mineflayer.createBot(options);
  // Важно: сначала присваиваем новый инстанс, потом гасим старый.
  // Обработчики старого увидят bot !== b и не тронут новый бот.
  bot = b;
  wire(b);
  if (old) { try { old.quit(); } catch {} }
  return CFG.proxy.enabled ? 'Подключаюсь через прокси...' : 'Подключаюсь...';
}

// рендер текста кика через prismarine-chat с реестром текущей версии
function makeRenderer(b) {
  try {
    return b.registry ? kickInfo.createRenderer(b.registry) : null;
  } catch (e) {
    console.error('kick renderer:', e.message);
    return null;
  }
}

function wire(b) {
  let wasKicked = false;
  const render = makeRenderer(b);
  const detectCaptcha = makeCaptchaDetector(b);

  b.once('login', () => {
    reconnectDelay = CFG.reconnect.initialDelayMs;
  });

  // Авто-логин: команду входа отправляем после входа в мир (spawn), а не на этапе логина:
  // многие серверы ещё не готовы принять чат раньше. Выключается в конфиге (minecraft.autoLogin).
  const login = makeLoginHelper(b);
  activeLogin = login;

  b.once('spawn', () => {
    if (bot !== b) return;
    // ждём, пока сервер сам попросит авторизоваться; таймер - только страховка
    login.start();
  });
  b.on('end', () => {
    if (bot === b) { spawned = false; receivedGameMessage = false; loggedIn = false; }
    login.cancel();
    if (activeLogin === login) activeLogin = null;
  });

  spawned = false;
  receivedGameMessage = false;
  b.once('spawn', () => {
    if (bot !== b) return;
    spawned = true;
    console.log('Спавн: бот в мире, entity =', !!(b.entity && b.entity.position), '| позиция =', b.entity && b.entity.position ? b.entity.position.toString() : 'нет');
    notifyAll('✅ Зашёл на сервер');
    guiChat('зашёл на сервер', 'system');
  });

  b.on('chat', (username, message) => {
    notifyAll(`🎮 <${username}> ${message}`);
    guiChat(`<${username}> ${message}`, 'chat');
  });

  // --- капча: всё, что сервер показывает на экране ---
  // системный чат (в т.ч. overlay) и action bar приходят через 'message'/'messagestr',
  // титул и субтитр — через 'title'. Игровой чат проверяем отдельно.
  b.on('message', (msg, position) => {
    if (position === 'chat') return;
    detectCaptcha({ source: position || 'chat', message: msg });
  });
  b.on('messagestr', (msg, position) => {
    // BotFilter и кик-сообщения приходят ДО входа в мир - это не «мы в игре»
    if (bot === b && msg && !/botfilter|ботфильтр|пройти проверку|bot filter/i.test(String(msg))) {
      receivedGameMessage = true;
    }
    if (position === 'chat') return;
    detectCaptcha({ source: position || 'chat', text: msg });
    login.onMessage(msg);
  });
  b.on('title', (msg, type) => {
    detectCaptcha({ source: type === 'subtitle' ? 'subtitle' : 'title', text: msg });
  });
  b.on('chat', (username, message) => {
    detectCaptcha({ source: 'chat', text: message });
  });
  // запасная ветка: тот же титул, но сырым пакетом (NBT-компонент)
  if (b._client) {
    b._client.on('set_title_text', (packet) => detectCaptcha({ source: 'title', packet }));
    b._client.on('set_title_subtitle', (packet) => detectCaptcha({ source: 'subtitle', packet }));
    b._client.on('action_bar', (packet) => detectCaptcha({ source: 'actionbar', packet }));
  }

  b.on('kicked', (reason, loggedIn) => {
    const info = kickInfo.describeKick(reason, render);
    console.log('Кикнут:', info.text || '(без текста)', info.raw !== info.text ? info.raw : '');
    if (bot !== b) return;   // кик старого инстанса не показываем
    wasKicked = true;
    lastKick = {
      time: new Date(),
      text: info.text,
      raw: info.raw,
      hint: kickInfo.hint(info.text),
      stage: loggedIn ? 'игра' : 'вход',
    };
    notifyAll(kickInfo.formatKick(lastKick));
    guiChat(kickInfo.formatKick(lastKick), 'error');
    detectCaptcha({ source: 'system', text: info.text });
  });

  b.on('error', (e) => console.error('MC error:', e.message));

  b.on('end', (reason) => {
    if (bot !== b) return;      // это старый инстанс — новый не трогаем
    bot = null;
    clearWindows();
    stopStream();
    stopAutoClick();
    stopCaptcha();
    console.log('Отключился от мира:', reason || '');
    if (manualClose) return;    // отключились командой — ответ уже отправлен
    // после кика причину уже прислали, иначе показываем причину обрыва
    const why = wasKicked ? '' : kickInfo.describeEnd(reason);
    notifyAll(`🔄 Перезахожу на сервер${why ? ` (${why})` : ''}`);
    scheduleReconnect();
  });


  // --- карта в руке: ловим пиксели и обновляем, когда меняется предмет в руке
  liveMaps = new Map();
  heldMapCache = null;
  if (b._client) {
    b._client.on('map', (packet) => {
      if (bot !== b || !packet) return;
      const id = Number(packet.itemDamage ?? packet.mapId ?? 0);
      const state = mapData.applyPacket(liveMaps.get(id) || mapData.newMapState(id), packet);
      liveMaps.set(id, state);
    });
  }

  b.on('windowOpen', (window) => {
    const kind = pendingWindowKind || 'menu';
    pendingWindowKind = null;
    if (kind === 'chest') chestWin = window; else menuWin = window;
    const items = (window.containerItems ? window.containerItems() : [])
      .map(i => `слот ${i.slot}: ${i.name} ×${i.count}`).join('\n');
    notifyAll(`📂 Открылось окно (${kind === 'chest' ? 'сундук' : 'меню'}):\n${items || 'пусто'}`);
    // в окне капчи часто лежит картинка/кнопки — проверяем текст окна
    detectCaptcha({ source: 'window', win: window });
  });

  b.on('windowClose', (window) => {
    if (menuWin === window) menuWin = null;
    if (chestWin === window) chestWin = null;
    notifyAll('📂 Окно закрыто');
  });
}

// ---------- капча ----------
let captchaHistory = [];
let captchaHits = 0;
let lastCaptcha = null;
let lastCaptchaAnswer = null;
let captchaThrottle = null;

// Похоже ли сообщение сервера на запрос команды входа ("Введите /login <пароль>", "Авторизуйтесь")
function looksLikeLoginPrompt(text) {
  const t = String(text || '').toLowerCase();
  if (!t.trim()) return false;
  const cmd = (CFG.loginCmd || '').trim();
  if (cmd) {
    const first = cmd.split(/\s+/)[0].toLowerCase(); // /login или /l
    if (first && t.includes(first)) return true;
  }
  return /(authentication|authoriz|login|log in|\/login|\/l\b|пароль|password|залогин|авториз|войд|вход)/i.test(t);
}

// Авто-логин: ждёт запрос сервера, не шлёт команду под капчу.
function makeLoginHelper(b) {
  const st = { done: false, prompted: false, captchaAt: 0, timer: null };
  const ready = () => bot === b && mcReady();

  const send = (why) => {
    st.done = true; // не шлём повторно, пока ждём таймер
    setTimeout(() => {
      if (!ready()) { st.done = false; return; }
      b.chat(CFG.loginCmd);
      guiChat(`авто-логин: ${CFG.loginCmd} (${why})`, 'bot');
      console.log('Авто-логин:', why);
    }, CFG.autoLoginDelayMs);
  };

  return {
    // экран показал капчу - команду входа не шлём
    captchaSeen() {
      st.captchaAt = Date.now();
    },
    // сервер написал что-то в чат: возможно, это просьба авторизоваться
    onMessage(text) {
      if (st.done || !CFG.autoLogin || !CFG.loginCmd) return;
      if (st.captchaAt && Date.now() - st.captchaAt < CFG.autoLoginWaitCaptchaMs) return;
      if (!looksLikeLoginPrompt(text)) return;
      st.prompted = true;
      send('сервер запросил вход');
    },
    // после spawn: ждём запрос; если сервер просит ввод молча - по таймеру
    start() {
      if (!CFG.autoLogin || !CFG.loginCmd) return;
      if (CFG.autoLoginPromptMs > 0) {
        st.timer = setTimeout(() => {
          if (st.done || !ready()) return;
          if (st.captchaAt && Date.now() - st.captchaAt < CFG.autoLoginWaitCaptchaMs) return;
          send('таймер: сервер не прислал запрос');
        }, CFG.autoLoginPromptMs);
      }
    },
    cancel() {
      if (st.timer) clearTimeout(st.timer);
      st.done = true;
    },
    get done() { return st.done; },
  };
}

function makeCaptchaDetector(b) {
  if (!CFG.captcha.enabled) return () => {};
  const throttle = createThrottle({
    throttleMs: CFG.captcha.throttleMs,
    cooldownMs: CFG.captcha.cooldownMs,
  });
  captchaThrottle = throttle;

  return ({ source, message, text, packet, win }) => {
    let flat = '';
    if (win) flat = windowText(win);
    else if (text !== undefined) flat = String(text || '');
    else if (message !== undefined) flat = describe(message, b.registry);
    else if (packet) flat = describe(packet.text || packet.content || packet, b.registry);
    const result = detect(flat, source, CFG.captcha);
    if (!result.hit) return;
    if (!throttle(flat)) return;
    captchaHits++;
    lastCaptcha = { time: new Date(), ...result };
    if (activeLogin) activeLogin.captchaSeen();
    rememberCaptcha(result);
    notifyCaptcha(result);
  };
}

function rememberCaptcha(result) {
  const line = `[${new Date().toLocaleTimeString('ru-RU')}] ${result.label}: ${maskText(result.text, 160)}`;
  captchaHistory.push(line);
  const size = Math.max(5, CFG.captcha.historySize || 40);
  if (captchaHistory.length > size) captchaHistory = captchaHistory.slice(-size);
}

function notifyCaptcha(result) {
  const info = { ...result, history: captchaHistory.slice(-8) };
  const text = alertMessage(info);
  // капчу проходят все; переизбыток фото бережём лимитами Telegram
  const ids = [...new Set([...CFG.ownerIds, ...CFG.userIds])].filter(id => isUserId(id));
  ids.forEach(async (id) => {
    try {
      const buf = drawScreenBuffer();
      await tg.api.sendPhoto(id, new InputFile(buf.data, buf.name), { caption: text });
    } catch (e) {
      console.error('captcha alert:', e?.message || e);
      tg.api.raw.sendMessage({ chat_id: id, text }).catch(() => {});
    }
  });
}

function stopCaptcha() {
  captchaThrottle = null;
}

// Кадр для проверки капчи: окно капчи (сундук/меню), иначе мир с хотбаром
function drawScreenBuffer() {
  if (menuWin) {
    const buf = drawMenuFrame(menuWin);
    if (buf) return { data: buf, name: 'captcha-menu.png' };
  }
  if (chestWin) {
    const buf = drawMenuFrame(chestWin);
    if (buf) return { data: buf, name: 'captcha-chest.png' };
  }
  return { data: drawWorldScreen(), name: 'captcha-world.png' };
}

function disconnect() {
  if (!bot) return 'Я и не был в игре.';
  manualClose = true;
  clearReconnect();
  clearWindows();
  stopStream();
  stopAutoClick();
  stopCaptcha();
  try { bot.quit(); } catch {}
  bot = null;
  return 'Вышел из игры.';
}

// ============ СТРИМ ЭКРАНА ============
let streamInterval = null;
const SCREEN_MS = CFG.stream.intervalMs; // 15 кадров/мин при 4000 мс: чаще упирается в лимиты Telegram (429)

// Геометрия кадров. Одна и та же для отрисовки и для /clickat.
const WORLD_W = 720, WORLD_H = 400;
const HB_S = 52, HB_GAP = 4;
const HB_BX = (WORLD_W - 9 * (HB_S + HB_GAP)) / 2;
const HB_BY = WORLD_H - HB_S - 14;

const MENU_W = 720, MENU_X0 = 10, MENU_Y0 = 30, MENU_S = 64, MENU_GAP = 6, MENU_COLS = 9;

function menuRows(win) {
  const size = win ? win.inventoryStart : 0;
  return Math.max(1, Math.ceil(size / MENU_COLS));
}
function menuHeight(win) {
  return MENU_Y0 + menuRows(win) * (MENU_S + MENU_GAP) + 10;
}

function drawWorldScreen(data) {
  const W = WORLD_W, H = WORLD_H;
  // данные можно передать извне (скриншот в пульте), иначе берём у живого бота
  const src = data && Array.isArray(data.slots)
    ? { slots: data.slots, health: data.health, food: data.food, xp: data.xp, xyz: data.xyz, username: data.username }
    : bot && bot.inventory
      ? { slots: bot.inventory.slots, health: bot.health, food: bot.food, xp: bot.experience && bot.experience.level, xyz: bot.entity && bot.entity.position }
      : { slots: [] };
  const canvas = createCanvas(W, H);
  const g = canvas.getContext('2d');
  g.fillStyle = '#87ceeb';
  g.fillRect(0, 0, W, H);

  g.fillStyle = '#5b8c3a';
  g.fillRect(0, H * 0.62, W, H * 0.38);

  g.strokeStyle = '#ffffff';
  g.lineWidth = 2;
  g.beginPath();
  g.moveTo(W / 2 - 12, H / 2); g.lineTo(W / 2 + 12, H / 2);
  g.moveTo(W / 2, H / 2 - 12); g.lineTo(W / 2, H / 2 + 12);
  g.stroke();

  for (let i = 0; i < 9; i++) {
    const n = 36 + i;
    const item = src.slots[n];
    const x = HB_BX + i * (HB_S + HB_GAP);
    g.fillStyle = '#2b2b2b';
    g.fillRect(x, HB_BY, HB_S, HB_S);
    g.strokeStyle = '#ffffff';
    g.strokeRect(x + 0.5, HB_BY + 0.5, HB_S - 1, HB_S - 1);
    if (item) {
      let h = 0;
      for (const ch of item.name) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
      g.fillStyle = `hsl(${h % 360}, 45%, 40%)`;
      g.fillRect(x + 4, HB_BY + 4, HB_S - 8, HB_S - 8);
      g.fillStyle = '#ffffff';
      g.font = 'bold 10px Arial';
      g.fillText(item.name.slice(0, 6), x + 4, HB_BY + HB_S / 2);
      g.fillText('x' + item.count, x + 4, HB_BY + HB_S / 2 + 12);
    }
    g.fillStyle = '#dddddd';
    g.font = 'bold 12px Arial';
    g.fillText(String(i + 1), x + HB_S - 14, HB_BY + 16);
  }
  return canvas.toBuffer('image/png');
}

// кадр открытого окна (меню компаса / сундук) — реальные слоты контейнера.
// Раскладка по it.slot, а не по порядковому номеру: у серверных меню бывают дырки.
function drawMenuFrame(win) {
  if (!win) return null;
  const size = win.inventoryStart;
  if (!win.containerItems().length) return null;
  const W = MENU_W, H = menuHeight(win);
  const canvas = createCanvas(W, H);
  const g = canvas.getContext('2d');
  g.fillStyle = '#1e1e1e';
  g.fillRect(0, 0, W, H);
  g.fillStyle = '#cccccc';
  g.font = 'bold 16px Arial';
  g.fillText(win === chestWin ? 'СУНДУК (клик = /cclick N)' : 'МЕНЮ СЕРВЕРА (клик = /mclick N)', 10, 20);

  for (let slot = 0; slot < size; slot++) {
    const col = slot % MENU_COLS, row = Math.floor(slot / MENU_COLS);
    const x = MENU_X0 + col * (MENU_S + MENU_GAP);
    const y = MENU_Y0 + row * (MENU_S + MENU_GAP);
    const it = win.slots[slot];
    g.fillStyle = '#2b2b2b';
    g.fillRect(x, y, MENU_S, MENU_S);
    g.strokeStyle = it ? '#ffffff' : '#555555';
    g.strokeRect(x + 0.5, y + 0.5, MENU_S - 1, MENU_S - 1);
    if (it) {
      let h = 0;
      for (const ch of it.name) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
      g.fillStyle = `hsl(${h % 360}, 45%, 40%)`;
      g.fillRect(x + 4, y + 4, MENU_S - 8, MENU_S - 8);
      g.fillStyle = '#ffffff';
      g.font = 'bold 10px Arial';
      g.fillText(it.name.slice(0, 8), x + 4, y + MENU_S / 2);
      g.fillText('x' + it.count, x + 4, y + MENU_S / 2 + 12);
    }
    g.fillStyle = '#dddddd';
    g.font = 'bold 11px Arial';
    g.fillText(String(slot), x + MENU_S - 18, y + 14);
  }
  return canvas.toBuffer('image/png');
}

// --- попадание точки кадра в слот (общая геометрия с отрисовкой) ---
function hotbarSlotAt(x, y) {
  const px = x * WORLD_W, py = y * WORLD_H;
  if (py < HB_BY || py > HB_BY + HB_S) return null;
  const i = Math.floor((px - HB_BX) / (HB_S + HB_GAP));
  if (i < 0 || i > 8) return null;
  return 36 + i;
}

function menuSlotAt(x, y, win) {
  const px = x * MENU_W, py = y * menuHeight(win);
  if (py < MENU_Y0) return null;
  const col = Math.floor((px - MENU_X0) / (MENU_S + MENU_GAP));
  const row = Math.floor((py - MENU_Y0) / (MENU_S + MENU_GAP));
  if (col < 0 || col >= MENU_COLS || row < 0) return null;
  const slot = row * MENU_COLS + col;
  return slot < (win ? win.inventoryStart : 0) ? slot : null;
}

function reportSendError(e) {
  const retry = e?.parameters?.retry_after ?? e?.error?.parameters?.retry_after;
  if (retry) {
    console.error(`Telegram flood-лимит: пауза ${retry} с, стрим выключаю.`);
    stopStream();
    notifyAll(`⏸ Telegram просит подождать ${retry} с. Стрим остановлен — включи снова /stream on.`);
  } else {
    console.error('telegram send error:', e?.message || e);
  }
}

function stopStream() {
  if (streamInterval) { clearInterval(streamInterval); streamInterval = null; }
}

function pushScreen() {
  if (!mcReady()) return;
  let photo;
  if (menuWin) {
    const buf = drawMenuFrame(menuWin);
    if (!buf) return;
    photo = new InputFile(buf, 'menu.png');
  } else {
    photo = new InputFile(drawWorldScreen(), 'stream.png');
  }
  CFG.ownerIds.forEach(id => tg.api.sendPhoto(id, photo).catch(reportSendError)); // стрим — только владельцам
}

// ============ АВТОУДАРЫ ============
// Первые aimHits ударов — с наведением на моба, дальше простые взмахи без наведения.
// Интервал с разбросом: ровный метроном ловится античитом легче, чем живой ритм.
const AUTO = CFG.autoclick;
let autoClickOn = false;
let autoClickTimer = null;
let autoClickBusy = false;
let autoClickHits = 0;

// 'aim' — наводиться на моба, 'swing' — просто взмах
function hitPlan(hitIndex, aimHits) {
  return hitIndex < aimHits ? 'aim' : 'swing';
}

// интервал удара с разбросом jitterPct процентов
function nextDelay(baseMs, jitterPct, rand = Math.random) {
  if (!jitterPct) return baseMs;
  const span = baseMs * jitterPct / 100;
  return Math.round(baseMs - span + rand() * span * 2);
}

function findAttackTarget() {
  if (!mcReady()) return null;
  return bot.nearestEntity(e =>
    e && e !== bot.entity && e.type === 'mob' && e.position &&
    e.position.distanceTo(bot.entity.position) <= AUTO.range);
}

async function doHit() {
  if (!mcReady() || autoClickBusy) return;
  autoClickBusy = true;
  try {
    const target = hitPlan(autoClickHits, AUTO.aimHits) === 'aim' ? findAttackTarget() : null;
    if (target) {
      await bot.lookAt(target.position.offset(0, (target.height || 1.6) * 0.9, 0), true);
      bot.attack(target);
    } else {
      bot.swingArm('right'); // взмах без наведения: сервер всё равно видит клик
    }
    autoClickHits++;
  } catch (e) {
    console.error('autoclick error:', e.message);
  } finally {
    autoClickBusy = false;
  }
}

async function autoClickLoop() {
  if (!autoClickOn) return;
  await doHit();
  if (!autoClickOn) return;
  autoClickTimer = setTimeout(autoClickLoop, nextDelay(AUTO.intervalMs, AUTO.jitterPct));
}

function startAutoClick() {
  if (autoClickOn) return false;
  autoClickOn = true;
  autoClickHits = 0;
  autoClickTimer = setTimeout(autoClickLoop, 0);
  return true;
}

function stopAutoClick() {
  if (!autoClickOn) return false;
  autoClickOn = false;
  if (autoClickTimer) { clearTimeout(autoClickTimer); autoClickTimer = null; }
  autoClickBusy = false;
  return true;
}

// ============ КНОПКИ ============
// Текст кнопки = команда (плюс эмодзи), callback_data = 'cmd:<команда>'.
const KB_LAYOUT = [
  ['/connect', '/disconnect'],
  ['/compass', '/menu', '/menupanel'],
  ['/autoclick on', '/autoclick off'],
  ['/captcha', '/captcha test'],
  ['/screen', '/stream on', '/stream off'],
  ['/inv', '/invphoto', '/pos'],
  ['/chest', '/chestpanel', '/chestclose'],
  ['/panel', '/mode equip', '/mode click'],
  ['/buttons'],
];

const EMOJI = {
  '/connect': '🟢', '/disconnect': '🔴',
  '/compass': '🧭', '/menu': '📂', '/menupanel': '🎛',
  '/autoclick on': '⚔️', '/autoclick off': '🛑',
  '/captcha': '🧩', '/captcha test': '🤖',
  '/screen': '🖥', '/stream on': '🎬', '/stream off': '⏹',
  '/inv': '🎒', '/invphoto': '📸', '/pos': '📍',
  '/chest': '📦', '/chestpanel': '🧰', '/chestclose': '🔒',
  '/panel': '🕹', '/mode equip': '✋', '/mode click': '👆',
  '/buttons': '🔁',
};

function keyboard() {
  return {
    inline_keyboard: KB_LAYOUT.map(row => row.map(cmd => ({
      text: `${EMOJI[cmd] || '▫️'} ${cmd}`,
      callback_data: `cmd:${cmd}`,
    }))),
  };
}

// нажатие кнопки превращаем в обычное сообщение с командой — срабатывает тот же
// обработчик, что и для текста (и все проверки isOwner внутри него)
async function dispatchCommand(ctx, data) {
  const cmd = data.slice('cmd:'.length);
  const msg = ctx.callbackQuery.message;
  if (!msg) return ctx.answerCallbackQuery('Сообщение устарело, отправь /buttons заново');
  const token = cmd.split(/\s+/)[0];
  await ctx.answerCallbackQuery(cmd);
  await tg.handleUpdate({
    update_id: ctx.update.update_id,
    message: {
      message_id: msg.message_id,
      date: Math.floor(Date.now() / 1000),
      chat: msg.chat,
      from: ctx.callbackQuery.from,
      text: cmd,
      entities: [{ type: 'bot_command', offset: 0, length: token.length }],
    },
  });
}

// ============ КОМАНДЫ ============
tg.command('start', (ctx) => {
  // Владельцы: всё. Пользователи: игра и капча. Управление ботом — только владелец.
  if (!requireRole(ctx, 'user')) {
    return ctx.reply(
      '👋 Это бот-помощник для сервера Minecraft.\n' +
      'Твой Telegram id: ' + (ctx.from?.id ?? '?') + '.\n' +
      '— Если доступа нет: передай id владельцу, он добавит тебя в config.json → telegram.users.\n' +
      '— Если ты пользователь, а команды недоступны: включи telegram.trustUsers (владелец).',
    );
  }
  return ctx.reply(
    '/connect — зайти в мир\n/disconnect — выйти\n/compass — взять компас и открыть меню\n/screen — кадр мира с хотбаром (или открытого окна)\n/stream on|off — автосъёмка каждые 4 с (когда открыто окно — шлёт его слоты)\n/autoclick on|off — удары каждые ~0.9 с: первые N с наведением на моба, дальше без наведения (N в конфиге)\n/clickat X Y — клик по слоту в точке кадра (0..1): по хотбару или по слоту открытого окна\n/hotbar N — нажать клавишу 1–9 (слот 36–44)\n/inv — инвентарь\n/chat текст — написать в чат\n/pos — координаты\n/slot N — что в слоте\n/equip N — взять в руку\n/click N — клик по слоту инвентаря (окно должно быть закрыто)\n/drop N — выбросить\n/chest — открыть сундук\n/cclick N — клик по слоту сундука\n/chestclose — закрыть сундук\n/panel — панель хотбара\n/chestpanel — панель сундука\n/mode — режим панели\n/invphoto — фото инвентаря\n/chestphoto — фото сундука\n/menu — содержимое меню компаса\n/mclick N — клик по слоту меню\n/menupanel — кнопки меню\n/buttons — кнопки управления (можно не печатать команды)\n/whoami — моя роль и текущий trustUsers\n/kick — причина последнего кика\n/captcha [ответ] — последняя капча + кадр; с ответом — отправить его в чат',
    { reply_markup: keyboard() },
  );
});

tg.command('buttons', (ctx) => {
  if (!requireRole(ctx, 'user')) return;
  return ctx.reply('Кнопки управления — нажми, чтобы выполнить команду:', { reply_markup: keyboard() });
});

tg.command('whoami', (ctx) => {
  const who = roleOf(ctx.from?.id);
  if (!who) {
    return ctx.reply('Доступа нет. Твой Telegram id: ' + (ctx.from?.id ?? '?') + ' — передай его владельцу.');
  }
  const lines = [
    `Ты: ${actorName(ctx)}`,
    `Роль: ${who === 'owner' ? 'владелец (все команды)' : 'пользователь (только игра)'}`,
    `trustUsers: ${CFG.trustUsers ? 'true — пользователи имеют права владельца' : 'false — пользователи только играют'}`,
    `Владельцы: ${CFG.ownerIds.join(', ') || '—'}`,
    `Пользователи: ${CFG.userIds.join(', ') || '—'}`,
  ];
  return ctx.reply(lines.join('\n'));
});

// ============ КАПЧА ============
// Как ответ уходит в Minecraft:
//   /captcha 4821      -> 4821        (просто ответ в чат)
//   /captcha /reg 4821 -> /reg 4821   (со слэшем — отправится как команда)
// Слэш не добавляется автоматически: сервер, ждущий «введите код», получил бы «/4821»,
// а это команда, а не ответ. Имя отправителя видно только в Telegram — в игру текст идёт как есть.
function captchaOutput(answer) {
  const text = String(answer || '').trim();
  return text;
}

tg.command('captcha', async (ctx) => {
  if (!requireRole(ctx, 'user')) return;
  const answer = captchaOutput(ctx.match ? String(ctx.match) : '');
  if (!answer) {
    if (!lastCaptcha) return ctx.reply('Капч ещё не было. Проверить вручную: /captcha test');
    const msg = alertMessage({ ...lastCaptcha, history: captchaHistory.slice(-8) }) +
      (lastCaptchaAnswer ? `\n\nПоследний ответ: ${lastCaptchaAnswer.text}` : '');
    const buf = drawScreenBuffer();
    return ctx.replyWithPhoto(new InputFile(buf.data, buf.name), { caption: msg });
  }
  try {
    if (!mcReady()) return ctx.reply('Бот не в игре. Напиши /connect');
    bot.chat(answer);
    lastCaptchaAnswer = { time: new Date(), answer, text: maskText(answer, 120), by: actorName(ctx) };
    const mode = answer.startsWith('/') ? 'отправлено как команда со слэшем' : 'отправлено как обычный текст';
    return ctx.reply(`📨 От ${actorName(ctx)} → в чат Minecraft: ${maskText(answer, 160)} (${mode})`);
  } catch (e) {
    console.error('captcha error:', e.message);
    return ctx.reply('Не удалось отправить ответ: ' + e.message);
  }
});

tg.command('kick', (ctx) => {
  if (!requireRole(ctx, 'user')) return;
  return ctx.reply(kickInfo.formatKickReport(lastKick));
});

tg.command('autoclick', async (ctx) => {
  if (!requireRole(ctx, 'owner')) return;
  const arg = (ctx.message.text.trim().split(/\s+/)[1] || '').toLowerCase();
  const modeText = AUTO.aimHits > 0
    ? `первые ${AUTO.aimHits} удар(а/ов) — с наведением на моба (до ${AUTO.range} блоков), дальше просто взмахи`
    : 'только взмахи, без наведения';

  if (arg === 'on' || (!arg && !autoClickOn)) {
    if (!mcReady()) return ctx.reply('Бот не в игре. Напиши /connect');
    if (autoClickOn) return ctx.reply('⚔️ Автоудары уже включены.');
    startAutoClick();
    return ctx.reply(`⚔️ Автоудары включены: каждые ~${AUTO.intervalMs / 1000} с (±${AUTO.jitterPct}%), ${modeText}.`);
  }
  if (arg === 'off' || (!arg && autoClickOn)) {
    const wasOn = stopAutoClick();
    return ctx.reply(wasOn ? `🛑 Автоудары выключены. Всего ударов: ${autoClickHits}` : 'Автоудары и так выключены.');
  }
  return ctx.reply('Формат: /autoclick on | off (без аргумента — переключить)');
});

tg.command('connect', (ctx) => {
  if (!requireRole(ctx, 'owner')) return;
  try {
    return ctx.reply(connect());
  } catch (e) {
    console.error('connect error:', e.message);
    return ctx.reply('Не удалось подключиться: ' + e.message);
  }
});
tg.command('disconnect', (ctx) => (requireRole(ctx, 'owner') ? ctx.reply(disconnect()) : undefined));

tg.command('inv', async (ctx) => {
  if (!requireRole(ctx, 'user')) return;
  try {
    if (!mcReady()) return ctx.reply('Бот не в игре. Напиши /connect');
    const items = bot.inventory.items();
    if (!items.length) return ctx.reply('Инвентарь пуст 📦');
    await ctx.reply('🎒 Инвентарь:\n' + items.map(i => `${i.name} ×${i.count}`).join('\n'));
  } catch (e) {
    console.error('inv error:', e.message);
    await ctx.reply('Не удалось получить инвентарь.');
  }
});

tg.command('chat', async (ctx) => {
  if (!requireRole(ctx, 'user')) return;
  try {
    if (!mcReady()) return ctx.reply('Бот не в игре. Напиши /connect');
    const text = ctx.message.text.slice(5).trim();
    if (!text) return ctx.reply('Формат: /chat текст');
    bot.chat(text);
    await ctx.reply(`Отправлено от ${actorName(ctx)} ✅`);
  } catch (e) {
    console.error('chat error:', e.message);
    await ctx.reply('Не удалось отправить сообщение.');
  }
});

tg.command('pos', async (ctx) => {
  if (!requireRole(ctx, 'user')) return;
  try {
    if (!mcReady()) return ctx.reply('Бот не в игре. Напиши /connect');
    const p = bot.entity.position;
    await ctx.reply(`📍 X: ${p.x.toFixed(0)}, Y: ${p.y.toFixed(0)}, Z: ${p.z.toFixed(0)}`);
  } catch (e) {
    console.error('pos error:', e.message);
    await ctx.reply('Не удалось получить координаты.');
  }
});

// ============ ЭКРАН / СТРИМ / КЛИКЕР / ХОТБАР ============
tg.command('screen', async (ctx) => {
  if (!requireRole(ctx, 'owner')) return;
  try {
    if (!mcReady()) return ctx.reply('Бот не в игре. Напиши /connect');
    let photo, caption;
    if (menuWin) {
      const buf = drawMenuFrame(menuWin);
      if (!buf) return ctx.reply('Окно открыто, но пусто — нечего показать.');
      photo = new InputFile(buf, 'menu.png');
      caption = '🖥 Открытое окно. Цифра в углу слота = его номер. Клик: /clickat X Y или /cclick | /mclick N';
    } else {
      photo = new InputFile(drawWorldScreen(), 'screen.png');
      caption = '🖥 Мир + хотбар. Слоты 36–44 = клавиши 1–9. Клик: /clickat X Y (0..1)';
    }
    await ctx.replyWithPhoto(photo, { caption });
  } catch (e) {
    console.error('screen error:', e.message);
    await ctx.reply('Не удалось снять экран.');
  }
});

tg.command('stream', async (ctx) => {
  if (!requireRole(ctx, 'owner')) return;
  const arg = (ctx.message.text.trim().split(/\s+/)[1] || '').toLowerCase();
  if (arg === 'on') {
    stopStream();
    streamInterval = setInterval(pushScreen, SCREEN_MS);
    await ctx.reply(`Стрим включён: кадр каждые ${SCREEN_MS / 1000} с. Если открыто окно — шлёт его слоты.`);
  } else if (arg === 'off') {
    stopStream();
    await ctx.reply('Стрим выключен.');
  } else {
    await ctx.reply('Формат: /stream on  |  /stream off');
  }
});

tg.command('clickat', async (ctx) => {
  if (!requireRole(ctx, 'owner')) return;
  try {
    if (!mcReady()) return ctx.reply('Бот не в игре. Напиши /connect');
    const parts = ctx.message.text.trim().split(/\s+/);
    const x = parseFloat(parts[1]);
    const y = parseFloat(parts[2]);
    if (isNaN(x) || isNaN(y) || x < 0 || x > 1 || y < 0 || y > 1)
      return ctx.reply('Формат: /clickat X Y (дробные 0..1, напр. /clickat 0.5 0.5 — центр)');

    if (menuWin) {
      const slot = menuSlotAt(x, y, menuWin);
      if (slot === null) return ctx.reply('Мимо слотов окна. Открой /screen — цифра в углу слота и есть его номер.');
      await bot.simpleClick.leftMouse(slot);
      const item = menuWin.slots[slot];
      return ctx.reply(`Клик по слоту ${slot} окна ✅` + (item ? ` (${item.name} ×${item.count})` : ' (пусто)'));
    }

    const slot = hotbarSlotAt(x, y);
    if (slot === null) {
      bot.activateItem();
      return ctx.reply(`Точка (${x.toFixed(2)}, ${y.toFixed(2)}) вне слотов — правый клик предметом в руке.`);
    }
    bot.setQuickBarSlot(slot - 36);
    const item = bot.inventory.slots[slot];
    return ctx.reply(`Выбрана клавиша ${slot - 35} (слот ${slot}) ✅` + (item ? ` — ${item.name} ×${item.count}` : ' (пусто)'));
  } catch (e) {
    console.error('clickat error:', e.message);
    await ctx.reply('Не удалось кликнуть: ' + e.message);
  }
});

tg.command('hotbar', async (ctx) => {
  if (!requireRole(ctx, 'owner')) return;
  try {
    if (!mcReady()) return ctx.reply('Бот не в игре. Напиши /connect');
    const n = parseInt(ctx.message.text.trim().split(/\s+/)[1]);
    if (isNaN(n) || n < 1 || n > 9) return ctx.reply('Формат: /hotbar число 1–9');
    bot.setQuickBarSlot(n - 1);
    const item = bot.inventory.slots[36 + n - 1];
    await ctx.reply(`Хотбар: нажата клавиша ${n}` + (item ? ` — ${item.name} ×${item.count}` : ' (пустой слот)'));
  } catch (e) {
    console.error('hotbar error:', e.message);
    await ctx.reply('Не удалось переключить хотбар.');
  }
});

// ============ СЛОТЫ ОБЫЧНОГО ИНВЕНТАРЯ ============
tg.command('slot', async (ctx) => {
  if (!requireRole(ctx, 'user')) return;
  try {
    if (!mcReady()) return ctx.reply('Бот не в игре. Напиши /connect');
    const n = parseInt(ctx.message.text.trim().split(/\s+/)[1]);
    if (isNaN(n) || n < 0 || n > 45) return ctx.reply('Формат: /slot число (0–45)');
    const item = bot.inventory.slots[n];
    await ctx.reply(item ? `Слот ${n}: ${item.name} ×${item.count}` : `Слот ${n}: пусто`);
  } catch (e) {
    console.error('slot error:', e.message);
    await ctx.reply('Не удалось посмотреть слот.');
  }
});

tg.command('equip', async (ctx) => {
  if (!requireRole(ctx, 'user')) return;
  try {
    if (!mcReady()) return ctx.reply('Бот не в игре. Напиши /connect');
    const n = parseInt(ctx.message.text.trim().split(/\s+/)[1]);
    if (isNaN(n) || n < 0 || n > 45) return ctx.reply('Формат: /equip число (0–45)');
    const item = bot.inventory.slots[n];
    if (!item) return ctx.reply(`Слот ${n} пустой — брать нечего.`);
    await bot.equip(item, 'hand');
    await ctx.reply(`Взял в руку: ${item.name} ×${item.count}`);
  } catch (e) {
    console.error('equip error:', e.message);
    await ctx.reply('Не удалось взять предмет.');
  }
});

tg.command('click', async (ctx) => {
  if (!requireRole(ctx, 'user')) return;
  try {
    if (!mcReady()) return ctx.reply('Бот не в игре. Напиши /connect');
    if (bot.currentWindow) return ctx.reply('Открыто окно — клик уйдёт в него, а не в инвентарь. Используй /cclick N или /mclick N (либо /chestclose).');
    const n = parseInt(ctx.message.text.trim().split(/\s+/)[1]);
    if (isNaN(n) || n < 0 || n > 45) return ctx.reply('Формат: /click число (0–45)');
    await bot.simpleClick.leftMouse(n);
    await ctx.reply(`Кликнул по слоту ${n} ✅`);
  } catch (e) {
    console.error('click error:', e.message);
    await ctx.reply('Не удалось кликнуть по слоту.');
  }
});

tg.command('drop', async (ctx) => {
  if (!requireRole(ctx, 'user')) return;
  try {
    if (!mcReady()) return ctx.reply('Бот не в игре. Напиши /connect');
    const n = parseInt(ctx.message.text.trim().split(/\s+/)[1]);
    if (isNaN(n) || n < 0 || n > 45) return ctx.reply('Формат: /drop число (0–45)');
    const item = bot.inventory.slots[n];
    if (!item) return ctx.reply(`Слот ${n} пустой — выбрасывать нечего.`);
    await bot.tossStack(item);
    await ctx.reply(`Выбросил ${item.name} ×${item.count} 🗑️`);
  } catch (e) {
    console.error('drop error:', e.message);
    await ctx.reply('Не удалось выбросить предметы.');
  }
});

// ============ СУНДУК ============
const CHEST_BLOCKS = ['chest', 'trapped_chest', 'barrel'];

tg.command('chest', async (ctx) => {
  if (!requireRole(ctx, 'owner')) return;
  try {
    if (!mcReady()) return ctx.reply('Бот не в игре. Напиши /connect');
    // matching принимает id блоков или функцию; строки-имена не матчатся никогда (block.type — число)
    const block = bot.findBlock({ matching: b => CHEST_BLOCKS.includes(b.name), maxDistance: 4 });
    if (!block) return ctx.reply('Сундук не найден рядом (до 4 блоков).');
    pendingWindowKind = 'chest';
    const win = await bot.openContainer(block);
    pendingWindowKind = null;
    chestWin = win;
    const items = win.containerItems()
      .map(i => `слот ${i.slot}: ${i.name} ×${i.count}`).join('\n');
    await ctx.reply(items ? `Сундук открыт:\n${items}` : 'Сундук открыт, но пуст.');
  } catch (e) {
    pendingWindowKind = null;
    console.error('chest error:', e.message);
    await ctx.reply('Не удалось открыть сундук: ' + e.message);
  }
});

tg.command('cclick', async (ctx) => {
  if (!requireRole(ctx, 'owner')) return;
  try {
    if (!chestWin) return ctx.reply('Сначала открой сундук командой /chest');
    const n = parseInt(ctx.message.text.trim().split(/\s+/)[1]);
    const max = chestWin.slots.length - 1;
    if (isNaN(n) || n < 0 || n > max) return ctx.reply(`Формат: /cclick число (0–${max})`);
    // simpleClick есть только у bot, у Window его нет; клик идёт в bot.currentWindow
    await bot.simpleClick.leftMouse(n);
    const item = chestWin.slots[n];
    await ctx.reply(`Кликнул по слоту ${n} ✅` + (item ? ` (там: ${item.name} ×${item.count})` : ''));
  } catch (e) {
    console.error('cclick error:', e.message);
    await ctx.reply('Не удалось кликнуть по сундуку: ' + e.message);
  }
});

tg.command('chestclose', async (ctx) => {
  if (!requireRole(ctx, 'owner')) return;
  try {
    if (chestWin) { chestWin.close(); chestWin = null; }
    await ctx.reply('Сундук закрыт.');
  } catch (e) {
    await ctx.reply('Не удалось закрыть сундук.');
  }
});

// ============ ФОТО ИНВЕНТАРЯ ============
function drawSlot(g, x, y, item, S, n) {
  g.fillStyle = '#2b2b2b';
  g.fillRect(x, y, S, S);
  g.strokeStyle = '#555555';
  g.strokeRect(x + 0.5, y + 0.5, S - 1, S - 1);
  if (item) {
    let h = 0;
    for (const ch of item.name) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    g.fillStyle = `hsl(${h % 360}, 45%, 40%)`;
    g.fillRect(x + 4, y + 4, S - 8, S - 8);
    g.fillStyle = '#ffffff';
    g.font = 'bold 10px Arial';
    const label = item.name.length > 9 ? item.name.slice(0, 8) + '…' : item.name;
    g.fillText(label, x + 4, y + S / 2 - 6);
    g.fillText('x' + item.count, x + 4, y + S / 2 + 12);
  }
  g.fillStyle = '#dddddd';
  g.font = 'bold 10px Arial';
  g.fillText(String(n), x + S - 16, y + 11);
}

function drawInvPhoto(chestWinArg) {
  const S = 64, GAP = 6, cols = 9;
  const rows = [];
  // inventoryStart — реальное число слотов контейнера: containerItems() отфильтрован и длиной не является
  if (chestWinArg) rows.push({ title: 'СУНДУК', from: 0, size: chestWinArg.inventoryStart });
  rows.push({ title: 'ИНВЕНТАРЬ', from: 9, size: 27 });
  rows.push({ title: 'ХОТБАР', from: 36, size: 9 });
  const height = 10 + rows.reduce((a, r) => a + 26 + Math.ceil(r.size / cols) * (S + GAP), 10);
  const canvas = createCanvas(cols * (S + GAP) + GAP, height);
  const g = canvas.getContext('2d');
  g.fillStyle = '#1e1e1e';
  g.fillRect(0, 0, canvas.width, canvas.height);
  let y = 10;
  const src = chestWinArg ? chestWinArg.slots : null;
  for (const r of rows) {
    g.fillStyle = '#cccccc';
    g.font = 'bold 16px Arial';
    g.fillText(r.title, GAP, y + 16);
    y += 26;
    for (let i = 0; i < r.size; i++) {
      const col = i % cols, rowI = Math.floor(i / cols);
      const n = r.from + i;
      const item = src ? src[n] : bot.inventory.slots[n];
      drawSlot(g, GAP + col * (S + GAP), y + rowI * (S + GAP), item, S, n);
    }
    y += Math.ceil(r.size / cols) * (S + GAP);
  }
  return canvas.toBuffer('image/png');
}

tg.command('invphoto', async (ctx) => {
  if (!requireRole(ctx, 'owner')) return;
  try {
    if (!mcReady()) return ctx.reply('Бот не в игре. Напиши /connect');
    const photo = new InputFile(drawInvPhoto(null), 'inv.png');
    await ctx.replyWithPhoto(photo, { caption: '🎒 Инвентарь. Число в углу слота — номер для /slot, /equip, /click, /drop' });
  } catch (e) {
    console.error('invphoto error:', e.message);
    await ctx.reply('Не удалось нарисовать инвентарь: ' + e.message);
  }
});

tg.command('chestphoto', async (ctx) => {
  if (!requireRole(ctx, 'owner')) return;
  try {
    if (!chestWin) return ctx.reply('Сначала открой сундук командой /chest');
    const photo = new InputFile(drawInvPhoto(chestWin), 'chest.png');
    await ctx.replyWithPhoto(photo, { caption: '📦 Сундук. Число в углу — номер для /cclick' });
  } catch (e) {
    console.error('chestphoto error:', e.message);
    await ctx.reply('Не удалось нарисовать сундук: ' + e.message);
  }
});

// ============ ПАНЕЛЬ С КНОПКАМИ ============
let panelMode = 'equip';

tg.command('mode', async (ctx) => {
  if (!requireRole(ctx, 'owner')) return;
  const m = (ctx.message.text.trim().split(/\s+/)[1] || '').toLowerCase();
  if (!['equip', 'click', 'drop'].includes(m)) return ctx.reply('Формат: /mode equip | click | drop');
  panelMode = m;
  await ctx.reply(`Режим панели: ${m === 'equip' ? 'взять в руку' : m === 'click' ? 'клик по слоту' : 'выбросить'}`);
});

function slotButton(item, n, prefix) {
  return {
    text: item ? `${item.name.slice(0, 8)} x${item.count}` : `• ${n}`,
    callback_data: `${prefix}${n}`,
  };
}

function buildPanel(slots, from, size, prefix) {
  const rows = [];
  for (let i = 0; i < size; i += 9) {
    rows.push(Array.from({ length: Math.min(9, size - i) }, (_, j) =>
      slotButton(slots[from + i + j], from + i + j, prefix)));
  }
  return rows;
}

let panelView = 'hotbar'; // 'hotbar' | 'inv'

function panelMarkup() {
  const inv = panelView === 'inv';
  const rows = buildPanel(bot.inventory.slots, inv ? 9 : 36, inv ? 27 : 9, 'sl_');
  rows.push([{
    text: inv ? '⬅️ Хотбар' : '➡️ Ещё слоты',
    callback_data: inv ? 'sl_panel' : 'sl_more',
  }]);
  return { inline_keyboard: rows };
}

// кнопки сундука и меню — свои префиксы (cs_ / mc_), иначе клик уходил в инвентарь игрока
function chestPanelMarkup() {
  const rows = buildPanel(chestWin.slots, 0, chestWin.inventoryStart, 'cs_');
  rows.push([{ text: '⬅️ Хотбар', callback_data: 'sl_panel' }]);
  return { inline_keyboard: rows };
}

function menuPanelMarkup() {
  return { inline_keyboard: buildPanel(menuWin.slots, 0, menuWin.inventoryStart, 'mc_') };
}

tg.command('panel', async (ctx) => {
  if (!requireRole(ctx, 'owner')) return;
  if (!mcReady()) return ctx.reply('Бот не в игре. Напиши /connect');
  const m = panelMode === 'equip' ? 'взять в руку' : panelMode === 'click' ? 'клик' : 'выбросить';
  await ctx.reply(`🎛 Инвентарь (режим: ${m})`, { reply_markup: panelMarkup() });
});

tg.command('chestpanel', async (ctx) => {
  if (!requireRole(ctx, 'owner')) return;
  if (!chestWin) return ctx.reply('Сначала открой сундук командой /chest');
  await ctx.reply('📦 Сундук (кнопка = клик по слоту сундука)', { reply_markup: chestPanelMarkup() });
});

// ============ ОБРАБОТКА НАЖАТИЙ КНОПОК ============
tg.on('callback_query', async (ctx) => {
  if (!requireRole(ctx, 'user')) return ctx.answerCallbackQuery(roleDeniedText(ctx));
  const data = ctx.callbackQuery.data;
  try {
    if (data.startsWith('cmd:')) return await dispatchCommand(ctx, data);
    if (data.startsWith('mc_')) {
      if (!menuWin) return ctx.answerCallbackQuery('Меню закрыто, открой заново: /compass');
      const n = parseInt(data.slice(3));
      if (!(n >= 0 && n < menuWin.inventoryStart)) return ctx.answerCallbackQuery('Нет такого слота');
      await bot.simpleClick.leftMouse(n);
      const item = menuWin.slots[n];
      await ctx.answerCallbackQuery(item ? `Клик: ${item.name} x${item.count}` : 'Клик по пустому слоту');
      try { await ctx.editMessageReplyMarkup({ reply_markup: menuPanelMarkup() }); } catch {}
      return;
    }
    if (data === 'sl_more') {
      if (!mcReady()) return ctx.answerCallbackQuery('Бот не в игре');
      panelView = 'inv';
      await ctx.editMessageReplyMarkup({ reply_markup: panelMarkup() });
      return ctx.answerCallbackQuery('Основной инвентарь');
    }
    if (data === 'sl_panel') {
      if (!mcReady()) return ctx.answerCallbackQuery('Бот не в игре');
      panelView = 'hotbar';
      await ctx.editMessageReplyMarkup({ reply_markup: panelMarkup() });
      return ctx.answerCallbackQuery('Хотбар');
    }
    if (data.startsWith('cs_')) {
      if (!chestWin) return ctx.answerCallbackQuery('Сундук закрыт, открой заново: /chest');
      const n = parseInt(data.slice(3));
      if (!(n >= 0 && n < chestWin.slots.length)) return ctx.answerCallbackQuery('Нет такого слота');
      await bot.simpleClick.leftMouse(n);
      const item = chestWin.slots[n];
      await ctx.answerCallbackQuery(item ? `Клик: ${item.name} x${item.count}` : 'Клик по пустому слоту');
      try { await ctx.editMessageReplyMarkup({ reply_markup: chestPanelMarkup() }); } catch {}
      return;
    }
    if (data.startsWith('sl_')) {
      if (!mcReady()) return ctx.answerCallbackQuery('Бот не в игре');
      const n = parseInt(data.slice(3));
      const item = bot.inventory.slots[n];
      if (panelMode === 'equip') {
        if (!item) return ctx.answerCallbackQuery(`Слот ${n} пустой`);
        await bot.equip(item, 'hand');
        await ctx.answerCallbackQuery(`Взял в руку: ${item.name} x${item.count}`);
      } else if (panelMode === 'click') {
        if (bot.currentWindow) return ctx.answerCallbackQuery('Открыто окно — клик уйдёт в него. Закрой окно.');
        await bot.simpleClick.leftMouse(n);
        await ctx.answerCallbackQuery(`Клик по слоту ${n}`);
      } else {
        if (!item) return ctx.answerCallbackQuery(`Слот ${n} пустой`);
        await bot.tossStack(item);
        await ctx.answerCallbackQuery(`Выбросил: ${item.name} x${item.count}`);
      }
      try { await ctx.editMessageReplyMarkup({ reply_markup: panelMarkup() }); } catch {}
      return;
    }
    ctx.answerCallbackQuery();
  } catch (e) {
    console.error('panel callback error:', e.message);
    try { ctx.answerCallbackQuery('Ошибка: ' + e.message.slice(0, 40)); } catch {}
  }
});

// ============ КОМПАС-МЕНЮ ============
tg.command('compass', async (ctx) => {
  if (!requireRole(ctx, 'owner')) return;
  try {
    if (!mcReady()) return ctx.reply('Бот не в игре. Напиши /connect');
    const item = bot.inventory.items().find(i => i.name.includes('compass'));
    if (!item) return ctx.reply('Компаса нет в инвентаре.');
    await bot.equip(item, 'hand');      // без await активация шла раньше, чем предмет в руке
    await bot.waitForTicks(3);          // дать серверу 3 тика положить в руку
    pendingWindowKind = 'menu';
    bot.activateItem();                 // правый клик — сервер открывает меню
    // если сервер окно так и не прислал, не помечаем следующее окно как меню
    setTimeout(() => { if (pendingWindowKind === 'menu') pendingWindowKind = null; }, 5000);
    await ctx.reply('Кликнул компасом, жду меню... (/menu, /menupanel)');
  } catch (e) {
    pendingWindowKind = null;
    console.error('compass error:', e.message);
    await ctx.reply('Не удалось использовать компас: ' + e.message);
  }
});

tg.command('menu', async (ctx) => {
  if (!requireRole(ctx, 'owner')) return;
  if (!menuWin) return ctx.reply('Меню не открыто. Сначала /compass');
  const items = menuWin.containerItems()
    .map(i => `слот ${i.slot}: ${i.name} ×${i.count}`).join('\n');
  await ctx.reply(items ? `📂 Меню:\n${items}` : 'Меню открыто, но пусто.');
});

tg.command('mclick', async (ctx) => {
  if (!requireRole(ctx, 'owner')) return;
  try {
    if (!menuWin) return ctx.reply('Меню не открыто. Сначала /compass');
    const n = parseInt(ctx.message.text.trim().split(/\s+/)[1]);
    const max = menuWin.slots.length - 1;
    if (isNaN(n) || n < 0 || n > max) return ctx.reply(`Формат: /mclick номер_слота (0–${max})`);
    await bot.simpleClick.leftMouse(n);
    const item = menuWin.slots[n];
    await ctx.reply(`Кликнул по слоту меню ${n} ✅` + (item ? ` (${item.name} ×${item.count})` : ''));
  } catch (e) {
    console.error('mclick error:', e.message);
    await ctx.reply('Не удалось кликнуть по меню: ' + e.message);
  }
});

tg.command('menupanel', async (ctx) => {
  if (!requireRole(ctx, 'owner')) return;
  if (!menuWin) return ctx.reply('Меню не открыто. Сначала /compass');
  await ctx.reply('📂 Меню (кнопка = клик по слоту)', { reply_markup: menuPanelMarkup() });
});

// id карты из предмета: компонент map_id (1.20.5+) или metadata (раньше)
function mapIdOf(item) {
  if (!item) return null;
  const comp = item.componentMap && item.componentMap.get ? item.componentMap.get('map_id') : null;
  if (comp) {
    const raw = comp.data && comp.data.value !== undefined ? comp.data.value : comp.data;
    const id = Number(raw);
    if (Number.isFinite(id)) return id;
  }
  if (Number.isFinite(item.metadata)) return item.metadata;
  return null;
}

// Что отдать пульту: карта в руке (RGB-пиксели) или null
function currentHeldMap(heldArg) {
  if (!bot || !liveMaps) return null;
  const held = heldArg || bot.heldItem ||
    (bot.inventory && bot.inventory.slots[bot.QUICK_BAR_START + bot.quickBarSlot]) || null;
  if (!held || held.name !== 'filled_map') return null;
  const id = mapIdOf(held);
  if (id === null) return null;
  const state = liveMaps.get(id);
  if (!state) return { id, empty: true };
  // не шлём 64 КБ на каждый опрос, если карта не менялась
  if (heldMapCache && heldMapCache.id === state.id && heldMapCache.updatedAt === state.updatedAt) {
    return { id: state.id, unchanged: true, updatedAt: state.updatedAt, scale: state.scale };
  }
  const payload = mapData.toPayload(state);
  heldMapCache = { id: payload.id, updatedAt: payload.updatedAt };
  return payload;
}

// ============ Скриншот экрана (пульт) ============// Кадр «как в Minecraft»: фон из камня, затемнение, панели инвентаря и контейнера -
// крупные ячейки (28 px), вставка 3x3, хотбар с обводкой выбранного слота, цифры как в игре.
const SHOT_W = 800, SHOT_H = 500;
const CELL = 28, CELL_GAP = 2;

function itemColor(name) {
  let h = 0;
  for (const ch of String(name)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return `hsl(${h % 360}, 48%, 42%)`;
}

function stoneBackground(g, w, h) {
  let seed = 2024;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  const cell = 6;
  for (let y = 0; y < h; y += cell) {
    for (let x = 0; x < w; x += cell) {
      const v = rnd();
      g.fillStyle = v > 0.62 ? '#7e7e7e' : v > 0.38 ? '#6f6f6f' : v > 0.18 ? '#8a8a8a' : '#666666';
      g.fillRect(x, y, cell, cell);
    }
  }
  g.fillStyle = 'rgba(0, 0, 0, 0.35)';
  g.fillRect(0, 0, w, h);
}

function cellBox(g, x, y, item, selected) {
  g.fillStyle = '#707070';
  g.fillRect(x, y, CELL, CELL);
  g.fillStyle = '#262626';
  g.fillRect(x, y, CELL, CELL);
  g.fillStyle = '#8b8b8b';
  g.fillRect(x + 1, y + 1, CELL - 2, CELL - 2);
  if (item) {
    g.fillStyle = itemColor(item.name || item.display || '?');
    g.fillRect(x + 3, y + 3, CELL - 6, CELL - 6);
    if (item.count > 1) {
      g.fillStyle = '#ffffff';
      g.font = 'bold 15px Arial';
      g.textAlign = 'right';
      g.fillText(String(item.count), x + CELL - 3, y + CELL - 3);
      g.textAlign = 'left';
    }
  }
  g.strokeStyle = selected ? '#ffffff' : 'rgba(255,255,255,0.75)';
  g.lineWidth = selected ? 2 : 1;
  g.strokeRect(x + 0.5, y + 0.5, CELL - 1, CELL - 1);
}

function drawGrid(g, x, y, cols, rows, getItem) {
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      cellBox(g, x + c * (CELL + CELL_GAP), y + r * (CELL + CELL_GAP), getItem(r * cols + c), false);
    }
  }
}

function panel(g, x, y, w, h, title) {
  g.fillStyle = 'rgba(24, 24, 24, 0.82)';
  g.fillRect(x, y, w, h);
  g.strokeStyle = '#c6c6c6';
  g.lineWidth = 2;
  g.strokeRect(x + 1, y + 1, w - 2, h - 2);
  g.fillStyle = '#e6e6e6';
  g.font = 'bold 14px Arial';
  g.fillText(title, x + 10, y + 20);
}

function renderShot(data) {
  const live = data || {};
  const slots = new Array(46).fill(null);
  for (const it of live.inventory || []) if (it.slot >= 0 && it.slot <= 45) slots[it.slot] = it;

  const canvas = createCanvas(SHOT_W, SHOT_H);
  const g = canvas.getContext('2d');
  stoneBackground(g, SHOT_W, SHOT_H);

  const win = live.window;
  const container = win && Array.isArray(win.container) ? win.container : null;
  const map = new Map();
  if (container) for (const it of container) map.set(it.slot, it);

  const gridW = 9 * (CELL + CELL_GAP) - CELL_GAP;
  const pw = gridW + 24;

  if (container) {
    const rows = Math.max(1, Math.ceil((win.slots || container.length) / 9));
    const ph = 40 + rows * (CELL + CELL_GAP) + 14 + 3 * (CELL + CELL_GAP) + 18 + CELL + 14;
    const px = Math.round((SHOT_W - pw) / 2);
    const py = Math.max(46, Math.round((SHOT_H - ph) / 2));
    panel(g, px, py, pw, ph, String(win.title || 'Контейнер').slice(0, 34));
    drawGrid(g, px + 12, py + 32, 9, rows, (i) => map.get(i) || null);
    const invY = py + 32 + rows * (CELL + CELL_GAP) + 14;
    drawGrid(g, px + 12, invY, 9, 3, (i) => slots[9 + i]);
    const hotY = invY + 3 * (CELL + CELL_GAP) + 18;
    for (let c = 0; c < 9; c++) {
      cellBox(g, px + 12 + c * (CELL + CELL_GAP), hotY, slots[36 + c], c === 0);
    }
  } else {
    const ph = 40 + 3 * (CELL + CELL_GAP) + 18 + CELL + 14;
    const px = Math.round((SHOT_W - pw) / 2);
    const py = Math.max(46, Math.round((SHOT_H - ph) / 2));
    panel(g, px, py, pw, ph, 'Инвентарь');
    drawGrid(g, px + 12, py + 32, 9, 3, (i) => slots[9 + i]);
    const hotY = py + 32 + 3 * (CELL + CELL_GAP) + 18;
    for (let c = 0; c < 9; c++) {
      cellBox(g, px + 12 + c * (CELL + CELL_GAP), hotY, slots[36 + c], c === 0);
    }
  }

  // шапка и время
  g.fillStyle = 'rgba(0, 0, 0, 0.6)';
  g.fillRect(8, 8, 360, 26);
  g.fillStyle = '#ffffff';
  g.font = 'bold 14px Arial';
  const p = live.xyz || {};
  const pos = Number.isFinite(p.x) ? `X ${Math.round(p.x)} Y ${Math.round(p.y)} Z ${Math.round(p.z)}` : '';
  g.fillText([live.username || '', pos, Number.isFinite(live.health) ? 'HP ' + live.health : ''].filter(Boolean).join('   ').slice(0, 46), 14, 26);

  g.fillStyle = 'rgba(0, 0, 0, 0.6)';
  g.fillRect(SHOT_W - 170, 8, 162, 26);
  g.fillStyle = '#ffffff';
  g.font = '13px Arial';
  g.textAlign = 'right';
  g.fillText(new Date().toLocaleString('ru-RU'), SHOT_W - 16, 26);
  g.textAlign = 'left';

  return canvas.toBuffer('image/png');
}

// ============ СТРАХОВКА ============
tg.catch((err) => {
  console.error('TG error:', err.error?.message || err.message);
});
process.on('unhandledRejection', (e) => console.error('Необработанная ошибка:', e && e.message));

// ============ МОСТ С ПУЛЬТОМ (GUI) ============
// Пульт кладёт файл-команду в gui/.ipc/inbox; бот исполняет её и удаляет.
// Команды те же, что в Telegram: chat / captcha / connect / disconnect / autoclick on|off / …
const IPC_DIR = path.join(__dirname, 'gui', '.ipc');

// Сообщения чата для вкладки «Бот» в пульте: одна строка = одно сообщение
function guiChat(line, kind = 'chat') {
  try {
    fs.mkdirSync(IPC_DIR, { recursive: true });
    const entry = { t: Date.now(), kind, text: String(line).slice(0, 1000) };
    fs.appendFileSync(path.join(IPC_DIR, 'chat.log'), JSON.stringify(entry) + '\n');
    const file = path.join(IPC_DIR, 'chat.log');
    if (fs.statSync(file).size > 256 * 1024) {
      const keep = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).slice(-300).join('\n');
      fs.writeFileSync(file, keep + '\n');
    }
  } catch (e) {
    // пульт не запущен - не страшно
  }
}

function guiOut(text, kind = 'info') {
  try {
    fs.mkdirSync(IPC_DIR, { recursive: true });
    const line = `[${new Date().toISOString()}] ${kind}: ${String(text).replace(/\s+/g, ' ').slice(0, 2000)}\n`;
    fs.appendFileSync(path.join(IPC_DIR, 'out.log'), line);
    const outLog = path.join(IPC_DIR, 'out.log');
    const size = fs.statSync(outLog).size;
    if (size > 512 * 1024) {
      // оставляем последние 200 строк, чтобы панель лога не распухала
      const keep = fs.readFileSync(outLog, 'utf8').split(/\r?\n/).slice(-200).join('\n');
      fs.writeFileSync(outLog, keep);
    }
  } catch (e) {
    // пульт может быть не запущен — это нормально
  }
}

// Перевод «команды пульта» в действие бота. Возвращает текст для ответа.
async function runGuiCommand(text) {
  const line = String(text || '').trim();
  if (!line) return 'пустая команда';
  const [rawName, ...rest] = line.split(/\s+/);
  const name = rawName.replace(/^\//, '').toLowerCase();
  const arg = line.slice(rawName.length).trim();

  const needGame = () => {
    if (!mcReady()) throw new Error('бот не в игре — сначала /connect');
  };

  switch (name) {
    case 'chat': {
      needGame();
      if (!arg) throw new Error('формат: chat текст');
      bot.chat(arg);
      return `в чат ушло: ${arg}`;
    }
    case 'captcha': {
      needGame();
      if (!arg) throw new Error('формат: captcha ответ');
      bot.chat(captchaOutput(arg));
      lastCaptchaAnswer = { time: new Date(), answer: arg, text: maskText(arg, 120), by: 'пульт' };
      return `ответ капчи отправлен: ${arg}`;
    }
    case 'connect':
      return connect();
    case 'disconnect':
      return disconnect();
    case 'autoclick': {
      if (arg === 'on') {
        needGame();
        if (!autoClickOn) startAutoClick();
        return 'автоудары включены';
      }
      if (arg === 'off') {
        stopAutoClick();
        return 'автоудары выключены';
      }
      return autoClickOn ? 'автоудары включены' : 'автоудары выключены';
    }
    case 'pos': {
      needGame();
      const p = bot.entity.position;
      return `X ${p.x.toFixed(0)} Y ${p.y.toFixed(0)} Z ${p.z.toFixed(0)}`;
    }
    case 'inv': {
      needGame();
      const items = bot.inventory.items();
      return items.length ? items.map(i => `${i.name} ×${i.count}`).join(', ') : 'инвентарь пуст';
    }
    case 'live': {
      // «в игре» = у бота открыто соединение с сервером (сразу после подключения клиента к порту).
      // Лобби или мир - неважно: инвентарь и карта могут быть и в лобби, поэтому мир не ждём.
      const inGame = !!bot;
      const base = {
        connected: !!bot,
        playing: inGame,
        loggedIn,
        entity: !!(bot && bot.entity),
        spawned,
        gotMessage: receivedGameMessage,
        username: bot ? bot.username : null,
        version: bot ? bot.version : null,
        autoClick: autoClickOn,
      };
      // lightweight: только статус (для быстрого опроса), без инвентаря и карты
      if (arg === 'light') return base;
      if (!inGame) return base;
      if (!bot.inventory) return base;
      // entity может отсутствовать (модифицированные пакеты) - тогда координат нет, но инвентарь есть
      const p = bot.entity && bot.entity.position;
      const inventory = [];
      for (let slot = 0; slot < 45; slot++) {
        const it = bot.inventory && bot.inventory.slots[slot];
        if (!it) continue;
        inventory.push({ slot, name: it.name, count: it.count, display: it.displayName || it.name });
      }
      const win = bot.currentWindow;
      const window = win
        ? {
            title: String(win.title || ''),
            container: (win.containerItems ? win.containerItems() : []).map((i) => ({ slot: i.slot, name: i.name, count: i.count, display: i.displayName || i.name })),
            slots: win.inventoryStart,
          }
        : null;
      const held = bot.heldItem || (bot.inventory && bot.inventory.slots[bot.QUICK_BAR_START + bot.quickBarSlot]) || null;
      return {
        ...base,
        status: 'В игре',
        health: Number(bot.health ?? 0),
        maxHealth: 20,
        food: Number(bot.food ?? 0),
        maxFood: 20,
        xp: Number(bot.experience && bot.experience.level || 0),
        xyz: p ? { x: Math.round(p.x), y: Math.round(p.y), z: Math.round(p.z) } : null,
        inventory,
        window,
        held: held ? { name: held.name, count: held.count } : null,
        heldMap: currentHeldMap(held),
        autoclick: autoClickOn,
      };
    }
    case 'kick':
      return lastKick ? `последний кик: ${lastKick.text || '(без текста)'}` : 'киков не было';
    case 'whoami':
      return `владельцы: ${CFG.ownerIds.join(', ')}; пользователи: ${CFG.userIds.join(', ') || '—'}; trustUsers: ${CFG.trustUsers}`;
    case 'slot': {
      needGame();
      const n = Number(arg);
      if (!Number.isInteger(n) || n < 0 || n > 45) throw new Error('формат: slot число (0-45)');
      const item = bot.inventory.slots[n];
      await bot.simpleClick.leftMouse(n);
      return item ? `клик по слоту ${n}: ${item.name} ×${item.count}` : `клик по пустому слоту ${n}`;
    }
    case 'equipslot': {
      needGame();
      const n = Number(arg);
      if (!Number.isInteger(n) || n < 0 || n > 45) throw new Error('формат: equipslot число (0-45)');
      const item = bot.inventory.slots[n];
      if (!item) throw new Error(`слот ${n} пустой`);
      await bot.equip(item, 'hand');
      return `взял в руку: ${item.name} ×${item.count}`;
    }
    case 'dropslot': {
      needGame();
      const n = Number(arg);
      if (!Number.isInteger(n) || n < 0 || n > 45) throw new Error('формат: dropslot число (0-45)');
      const item = bot.inventory.slots[n];
      if (!item) throw new Error(`слот ${n} пустой`);
      await bot.tossStack(item);
      return `выбросил: ${item.name} ×${item.count}`;
    }
    case 'move': {
      needGame();
      const [fromStr, toStr] = String(arg || '').split(/\s+/);
      const from = Number(fromStr);
      const to = Number(toStr);
      if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || from > 45 || to < 0 || to > 45) {
        throw new Error('формат: move откуда куда (0-45)');
      }
      if (from === to) throw new Error('слоты совпадают');
      const item = bot.inventory.slots[from];
      // клик: берём стек в курсор, затем кладём в целевой слот
      await bot.simpleClick.leftMouse(from);
      await bot.waitForTicks(2);
      await bot.simpleClick.leftMouse(to);
      return item ? `переместил ${item.name} ×${item.count}: слот ${from} -> ${to}` : `слот ${from} пуст`;
    }
    case 'use': {
      needGame();
      const n = Number(arg);
      if (Number.isInteger(n) && n >= 0 && n <= 45) {
        const item = bot.inventory.slots[n];
        if (!item) throw new Error(`слот ${n} пустой`);
        await bot.equip(item, 'hand');
        await bot.waitForTicks(2);
      }
      bot.activateItem();
      return `использовал предмет в руке${bot.heldItem ? ': ' + bot.heldItem.name : ''}`;
    }
    case 'say': {
      guiChat(arg, 'bot');
      return arg;
    }
    case 'compass':
    case 'chest':
    case 'panel':
    case 'menupanel':
    case 'menu':
    case 'screen':
      return `«${name}» открывается кнопкой в Telegram: там нужен выбор слота/кадра. Выполни в боте.`;
    default:
      return `команда ${name} не поддерживается пультом`;
  }
}

async function processGuiInbox() {
  let files = [];
  try {
    files = fs.readdirSync(path.join(IPC_DIR, 'inbox')).filter(f => f.endsWith('.cmd')).sort();
  } catch (e) {
    return; // пульта нет
  }
  for (const file of files) {
    const full = path.join(IPC_DIR, 'inbox', file);
    let body = '';
    try {
      body = fs.readFileSync(full, 'utf8');
    } catch (e) {
      continue;
    }
    try {
      fs.unlinkSync(full);
    } catch (e) {
      continue;
    }
    try {
      const result = await runGuiCommand(body);
      guiOut(`ok ${body.trim()} → ${result}`, 'ok');
      if (String(result).startsWith('в чат ушло') || String(result).startsWith('ответ капчи')) {
        notifyAll(`🖥 Пульт → ${body.trim()}`);
      }
    } catch (e) {
      guiOut(`err ${body.trim()} → ${e.message}`, 'err');
    }
  }
}

function startGuiBridge() {
  try {
    fs.mkdirSync(path.join(IPC_DIR, 'inbox'), { recursive: true });
    guiOut('бот запущен, пульт на связи', 'ok');
  } catch (e) {
    console.error('GUI bridge:', e.message);
    return;
  }
  setInterval(() => { processGuiInbox().catch(() => {}); }, 500);
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    if (/^\s*(stop|quit)\b/i.test(chunk)) {
      console.log('Пульт: останавливаю бота по команде');
      stopGuiExit();
    }
  });
  process.stdin.on('error', () => {});
}

async function stopGuiExit() {
  try {
    notifyAll('⏹ Бот остановлен из пульта');
  } catch (e) { /* ignore */ }
  manualClose = true;
  clearReconnect();
  stopStream();
  stopAutoClick();
  if (bot) { try { bot.quit(); } catch (e) { /* ignore */ } }
  try {
    await tg.stop();
  } catch (e) { /* ignore */ }
  process.exit(0);
}

if (require.main === module) {
  console.log('Telegram-бот запущен. Жду команды...');
  startGuiBridge();
  tg.start();
}

// экспорт для проверок (см. npm test)
module.exports = {
  roleOf,
  requireRole,
  notifyAll,
  renderShot,
  drawWorldScreen,
  drawMenuFrame,
  drawInvPhoto,
  isOwnerId,
  isUserId,
  isUserNotice,
  roleDeniedText,
  actorName,
  captchaOutput,
  hotbarSlotAt,
  menuSlotAt,
  drawWorldScreen,
  drawMenuFrame,
  drawInvPhoto,
  keyboard,
  KB_LAYOUT,
  dispatchCommand,
  hitPlan,
  nextDelay,
  tg,
  CFG,
  worldGeom: { WORLD_W, WORLD_H, HB_S, HB_GAP, HB_BX, HB_BY },
};
