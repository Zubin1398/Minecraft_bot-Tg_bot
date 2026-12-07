'use strict';
// Локальный мост между браузером и ботом. Без нативных модулей и без прав администратора.
//
// Сервер на 127.0.0.1, каждый запрос обязан нести случайный ключ из config.json
// (telegram.guiKey). Если ключа нет - генерируется и сохраняется при первом запуске.
// Ключ вшивается в index.html при отдаче, поэтому обычная вкладка браузера без доступа к конфигу его не узнает.

const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { loadConfig } = require('../lib/config');
const { readSavedWindow } = require('./window');
const kick = require('../lib/kick');
const minecraftVersionsList = (() => {
  try {
    return require('minecraft-data').supportedVersions.pc.slice().reverse();
  } catch (e) {
    return [];
  }
})();

const ROOT = path.join(__dirname, '..');
const CONFIG = path.join(ROOT, 'config.json');
const EXAMPLE = path.join(ROOT, 'config.example.json');
const IPC = path.join(__dirname, '.ipc');
const INBOX = path.join(IPC, 'inbox');
const OUT = path.join(IPC, 'out.log');
const CHAT = path.join(IPC, 'chat.log');
const SHOTS = path.join(IPC, 'shots');
const LOGS = path.join(ROOT, 'logs');
const BOT_LOG = path.join(LOGS, 'bot.log');
const PORT = Number(process.env.GUI_PORT || 7431);

let child = null;
let stopping = false;
let lastExit = null;

function ensureDirs() {
  fs.mkdirSync(INBOX, { recursive: true });
  fs.mkdirSync(LOGS, { recursive: true });
}

function readConfigFile() {
  if (!fs.existsSync(CONFIG)) {
    if (!fs.existsSync(EXAMPLE)) throw new Error('нет config.json и config.example.json');
    return { config: JSON.parse(fs.readFileSync(EXAMPLE, 'utf8')), created: true, versions: minecraftVersionsList };
  }
  const text = fs.readFileSync(CONFIG, 'utf8');
  try {
    return { config: JSON.parse(text), created: false, versions: minecraftVersionsList };
  } catch (e) {
    throw new Error(`config.json: некорректный JSON - ${e.message}`);
  }
}

// версии, которые знает minecraft-data: бот точно умеет с ними работать
function minecraftVersions() {
  try {
    const data = require('minecraft-data');
    return data.supportedVersions.pc.slice().reverse();
  } catch (e) {
    return [];
  }
}

function writeConfigFile(raw) {
  if (!raw || typeof raw !== 'object') throw new Error('конфиг должен быть объектом');
  // структуру проверяем здесь: иначе виноватый раздел ломает loadConfig невнятной ошибкой
  for (const section of ['telegram', 'minecraft', 'proxy', 'autoclick', 'stream', 'reconnect', 'captcha']) {
    const value = raw[section];
    if (value === undefined || value === null) continue;
    if (typeof value !== 'object' || Array.isArray(value)) throw new Error(`раздел "${section}" должен быть объектом`);
  }
  const tmp = path.join(ROOT, `.config.check-${process.pid}.json`);
  fs.writeFileSync(tmp, JSON.stringify(raw, null, 2) + '\n');
  try {
    loadConfig(tmp, {});
  } finally {
    fs.unlinkSync(tmp);
  }
  if (fs.existsSync(CONFIG)) fs.copyFileSync(CONFIG, path.join(ROOT, 'config.backup.json'));
  fs.writeFileSync(CONFIG, JSON.stringify(raw, null, 2) + '\n');
  return readConfigFile().config;
}

function guiKey() {
  const { config } = readConfigFile();
  const existing = config.telegram && config.telegram.guiKey;
  if (existing && String(existing).length >= 16) return String(existing);
  const key = crypto.randomBytes(24).toString('hex');
  config.telegram = { ...(config.telegram || {}), guiKey: key };
  writeConfigFile(config);
  return key;
}

function tail(file, lines = 400) {
  try {
    return fs.readFileSync(file, 'utf8').split(/\r?\n/).slice(-lines).join('\n');
  } catch (e) {
    return '';
  }
}

// Каждый запуск пульта - с чистого листа: старые логи не мешают и не путают.
function clearLogs() {
  ensureDirs();
  for (const file of [BOT_LOG, OUT, CHAT, path.join(LOGS, 'gui.log'), path.join(LOGS, 'gui.err.log')]) {
    try {
      if (fs.existsSync(file)) fs.truncateSync(file, 0);
    } catch (e) {
      // файл занят ботом - не критично, допишем позже
    }
  }
}

function status() {
  const running = !!child;
  return {
    running,
    startedAt: running && child.startedAt ? child.startedAt : null,
    lastExit,
  };
}

function startBot() {
  if (child) return { ok: true, message: 'Бот уже запущен', status: status() };
  ensureDirs();
  const log = fs.createWriteStream(BOT_LOG, { flags: 'a' });
  try { fs.writeFileSync(OUT, ''); } catch (e) { /* ignore */ }
  log.write(`\n===== запуск ${new Date().toLocaleString('ru-RU')} =====\n`);
  const proc = spawn(process.execPath, ['--no-deprecation', path.join(ROOT, 'bot.js')], {
    cwd: ROOT,
    env: { ...process.env, BOT_CONFIG: CONFIG },
    windowsHide: true,
  });
  proc.startedAt = Date.now();
  child = proc;
  stopping = false;
  proc.stdout.on('data', (d) => log.write(d));
  proc.stderr.on('data', (d) => log.write(d));
  proc.on('exit', (code) => {
    lastExit = { at: Date.now(), code, stoppedByUser: stopping };
    log.write(`===== бот завершился, код ${code} =====\n`);
    child = null;
    stopping = false;
  });
  return { ok: true, message: 'Бот запущен', status: status() };
}

async function stopBot() {
  if (!child) return { ok: true, message: 'Бот уже остановлен', status: status() };
  const proc = child;
  stopping = true;
  try { proc.stdin.write('stop\n'); } catch (e) { /* ignore */ }
  const exited = await new Promise((resolve) => {
    const t = setTimeout(() => resolve(false), 5000);
    proc.once('exit', () => { clearTimeout(t); resolve(true); });
  });
  if (!exited) {
    try { proc.kill(); } catch (e) { /* ignore */ }
  }
  return { ok: true, message: 'Бот остановлен', status: status() };
}

async function restartBot() {
  await stopBot();
  return startBot();
}

// Команда через файл-канал: кладём .cmd, ждём нашу строку в out.log
function sendCommand(name, arg, timeoutMs = 8000) {
  ensureDirs();
  const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const text = arg ? `${name} ${arg}` : name;
  const outBefore = tail(OUT, 4000);
  fs.writeFileSync(path.join(INBOX, `${id}.cmd`), text + '\n');
  const started = Date.now();
  return new Promise((resolve) => {
    const timer = setInterval(() => {
      const now = tail(OUT, 4000);
      const fresh = now.split(/\r?\n/).filter((l) => !outBefore.includes(l));
      const hit = fresh.find((l) => / (ok|err) /.test(l) && l.includes(` ${text} `));
      if (hit) {
        clearInterval(timer);
        const kind = hit.includes(' err ') ? 'error' : 'ok';
        const msg = hit.slice(hit.indexOf(' → ') + 3);
        resolve({ ok: kind === 'ok', message: msg });
        return;
      }
      if (Date.now() - started > timeoutMs) {
        clearInterval(timer);
        const runningNow = status().running;
        resolve({
          ok: false,
          message: runningNow
            ? 'Бот не ответил: запущен ли /connect?'
            : 'Бот не запущен - жми «Запустить бота»',
        });
      }
    }, 150);
  });
}

// Как sendCommand, но отдаёт и сырые данные, если бот ответил JSON (например live)
function sendCommandRaw(name, arg, timeoutMs = 8000) {
  ensureDirs();
  const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const text = arg ? `${name} ${arg}` : name;
  const outBefore = tail(OUT, 4000);
  fs.writeFileSync(path.join(INBOX, `${id}.cmd`), text + '\n');
  const started = Date.now();
  return new Promise((resolve) => {
    const timer = setInterval(() => {
      const now = tail(OUT, 4000);
      const fresh = now.split(/\r?\n/).filter((l) => !outBefore.includes(l));
      const hit = fresh.find((l) => / (ok|err) /.test(l) && l.includes(` ${text} `));
      if (hit) {
        clearInterval(timer);
        const ok = !hit.includes(' err ');
        const body = hit.slice(hit.indexOf(' → ') + 3);
        let data = null;
        try { data = body.trim().startsWith('{') ? JSON.parse(body) : null; } catch (e) { data = null; }
        resolve({ ok, message: data ? (data.playing ? 'бот в игре' : 'бот не в игре') : body, data, raw: body });
        return;
      }
      if (Date.now() - started > timeoutMs) {
        clearInterval(timer);
        resolve({ ok: false, message: 'бот не ответил', data: null });
      }
    }, 120);
  });
}

async function sendTelegram(chatId, text) {
  const { config } = readConfigFile();
  const id = Number(chatId);
  if (!Number.isInteger(id) || id <= 0) return { ok: false, message: 'некорректный chat id' };
  const body = String(text || '').trim();
  if (!body) return { ok: false, message: 'пустое сообщение' };
  try {
    const res = await fetch(`https://api.telegram.org/bot${config.telegram.token}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: id, text: body }),
      signal: AbortSignal.timeout(10000),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) return { ok: false, message: `Telegram: ${data.description || res.status}` };
    return { ok: true, message: 'Отправлено' };
  } catch (e) {
    return { ok: false, message: `сеть: ${e.message}` };
  }
}

// Проверка прокси до настоящего адреса Minecraft: CONNECT/SOCKS5-туннель + TCP до сервера.
// Адрес прокси и сервер берутся из формы - сохранять конфиг заранее не нужно.
async function checkProxy(proxyUrl, targetHost, targetPort) {
  const url = String(proxyUrl || '').trim();
  if (!url) {
    console.error('[proxy] пустой адрес в запросе:', JSON.stringify(proxyUrl));
    return { ok: false, detail: 'адрес прокси пустой - поле выше пустое или не заполнилось' };
  }
  let proxy;
  try {
    proxy = require('../lib/proxy').parseProxyUrl(url);
  } catch (e) {
    return { ok: false, detail: e.message };
  }
  let cfg = {};
  try { cfg = readConfigFile().config.minecraft || {}; } catch (e) { /* ignore */ }
  const host = String(targetHost || cfg.host || '').trim();
  const port = Number(targetPort || cfg.port || 25565);
  if (!host) return { ok: false, detail: 'в конфиге нет сервера Minecraft - нечего проверять' };
  const started = Date.now();
  let socket;
  try {
    socket = await Promise.race([
      require('../lib/proxy').createTunnel(url, host, port),
      new Promise((_, reject) => setTimeout(() => reject(new Error('таймаут 12 с')), 12000)),
    ]);
    const ms = Date.now() - started;
    socket.destroy();
    const kind = proxy.kind === 'socks5' ? 'SOCKS5' : 'HTTP CONNECT';
    return { ok: true, detail: `${kind} ${proxy.host}:${proxy.port} → ${host}:${port} за ${ms} мс` };
  } catch (e) {
    if (socket) socket.destroy();
    return { ok: false, detail: e.message };
  }
}


// ---------------- иконки предметов ----------------
// mcasset.cloud отдаёт готовые 16x16 PNG по пути textures/item/<name>.png или textures/block/<name>.png.
// Скачиваем один раз, кешируем на диске и отдаём странице как /icon/<name>.png.
const ICONS = path.join(IPC, 'icons');
const ASSET_HOST = 'https://assets.mcasset.cloud';
// версии, для которых на mcasset.cloud точно есть файлы
const ASSET_VERSION = {
  '1.21.11': '1.21.4', '1.21.10': '1.21.4', '1.21.9': '1.21.4', '1.21.8': '1.21.4', '1.21.6': '1.21.4',
  '1.21.5': '1.21.4', '1.21.4': '1.21.4', '1.21.3': '1.21.1', '1.21.1': '1.21.1', '1.21': '1.21.1',
  '1.20.6': '1.20.6', '1.20.4': '1.20.1', '1.20.1': '1.20.1',
};

function iconNames(name) {
  // в различных версиях предметы переименовывали: пробуем типовые варианты
  const base = String(name || '').toLowerCase().replace(/^minecraft:/, '');
  const variants = [base];
  if (base.endsWith('_pickaxe') || base.endsWith('_sword') || base.endsWith('_axe') || base.endsWith('_shovel') || base.endsWith('_hoe')) {
    variants.push(base.replace(/_(wooden|stone|iron|golden|diamond|netherite)_/, (m, m1) => ({ wooden: 'wood', golden: 'gold', stone: 'stone', iron: 'iron', diamond: 'diamond', netherite: 'netherite' }[m1]) + '_'));
  }
  return [...new Set(variants)];
}

async function downloadIcon(name, version) {
  const v = ASSET_VERSION[version] || '1.21.4';
  for (const candidate of iconNames(name)) {
    for (const kind of ['item', 'block']) {
      const url = `${ASSET_HOST}/${v}/assets/minecraft/textures/${kind}/${candidate}.png`;
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(12000) });
        if (!res.ok) continue;
        const buf = Buffer.from(await res.arrayBuffer());
        // PNG начинается с 89 50 4E 47; HTML-страница 404 - нет
        if (buf.length < 60 || buf[0] !== 0x89 || buf[1] !== 0x50) continue;
        return buf;
      } catch (e) {
        // пробуем следующий вариант
      }
    }
  }
  return null;
}

async function itemIcon(name, version) {
  const safe = String(name || '').toLowerCase().replace(/^minecraft:/, '').replace(/[^a-z0-9_]/g, '');
  if (!safe) return { ok: false, message: 'пустое имя предмета' };
  fs.mkdirSync(ICONS, { recursive: true });
  const file = path.join(ICONS, `${safe}.png`);
  if (fs.existsSync(file) && fs.statSync(file).size > 60) return { ok: true, url: `/icon/${safe}.png`, cached: true };
  const buf = await downloadIcon(safe, version);
  if (!buf) return { ok: false, message: 'иконка не найдена на mcasset.cloud' };
  fs.writeFileSync(file, buf);
  return { ok: true, url: `/icon/${safe}.png`, cached: false };
}


// ---------------- скриншоты ----------------
// Графики мира mineflayer не даёт, поэтому снимаем то, что бот видит: кадр мира с хотбаром
// или открытое окно (меню/сундук). Кладём в gui/.ipc/shots и отдаём как /shot/<file>.
function shotList() {
  try {
    fs.mkdirSync(SHOTS, { recursive: true });
    let statFn = null;
    if (!shotList.loaded) {
      // отрисовка кадра живёт в bot.js; грузим модуль один раз
      try {
        const botModule = require(path.join(ROOT, 'bot.js'));
        statFn = typeof botModule.renderShot === 'function' ? botModule.renderShot : null;
      } catch (e) {
        statFn = null;
      }
      shotList.render = statFn;
      shotList.loaded = true;
    }
    return fs.readdirSync(SHOTS)
      .filter((f) => f.endsWith('.png'))
      .map((name) => {
        const st = fs.statSync(path.join(SHOTS, name));
        return {
          name,
          url: `/shot/${name}`,
          time: st.mtime.toLocaleString('ru-RU'),
          size: `${Math.round(st.size / 1024)} КБ`,
          mtime: st.mtimeMs,
        };
      })
      .sort((a, b) => a.mtime - b.mtime);
  } catch (e) {
    return [];
  }
}

async function makeShot() {
  if (!child) return { ok: false, message: 'бот не запущен' };
  // просим у бота данные и рисуем кадр тем же кодом, что и в Telegram
  const live = await sendCommandRaw('live', null, 3500);
  const data = live && live.data ? live.data : { playing: false };
  let png;
  try {
    // bot.js отдаёт готовую отрисовку кадра (canvas), Telegram-код переиспользуется
    const render = shotList.render;
    if (typeof render !== 'function') throw new Error('модуль отрисовки недоступен');
    png = render(data);
  } catch (e) {
    return { ok: false, message: `не удалось нарисовать кадр: ${e.message}` };
  }
  fs.mkdirSync(SHOTS, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const name = `shot-${stamp}.png`;
  fs.writeFileSync(path.join(SHOTS, name), png);
  return { ok: true, name, url: `/shot/${name}` };
}

function deleteShot(name) {
  const safe = path.basename(String(name || ''));
  if (!safe.endsWith('.png')) return { ok: false, message: 'только png' };
  const file = path.join(SHOTS, safe);
  if (!fs.existsSync(file)) return { ok: false, message: 'нет файла' };
  fs.unlinkSync(file);
  return { ok: true, name: safe };
}

// ---------------- HTTP ----------------
function json(res, code, payload) {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(payload));
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);

  // GET /api/test-proxy?url=...&host=...&port=... - проверка из адресной строки или теста
  if (url.pathname === '/api/test-proxy' && url.searchParams.get('url') !== null) {
    const key = url.searchParams.get('key') || '';
    if (key !== guiKey()) return json(res, 401, { ok: false, message: 'нет доступа' });
    const result = await checkProxy(url.searchParams.get('url'), url.searchParams.get('host'), url.searchParams.get('port'));
    return json(res, 200, { ok: true, result });
  }
  if (url.pathname.startsWith('/api/')) {
    const key = guiKey();
    if (req.headers['x-gui-key'] !== key) return json(res, 401, { ok: false, message: 'нет доступа' });
    const name = url.pathname.slice(5);
    let payload = {};
    if (req.method === 'POST') {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      try { payload = raw ? JSON.parse(raw) : {}; } catch (e) { return json(res, 400, { ok: false, message: 'плохой JSON' }); }
    }
    try {
      let result;
      switch (name) {
        case 'status': result = status(); break;
        case 'state': result = { ...status(), config: readConfigFile().config }; break;
        case 'config': result = readConfigFile(); break;
        case 'saveConfig': {
          // принимаем только настоящий объект: null, строка, массив - нет
          const isObject = (v) => v && typeof v === 'object' && !Array.isArray(v);
          const asked = payload && payload.config;
          let body;
          if (isObject(asked)) body = asked;
          else if (isObject(payload) && !('config' in payload)) body = payload;
          else body = null;
          if (!body) {
            const text = asked === null ? 'в конфиге нет данных' : 'конфиг должен быть объектом';
            return json(res, 400, { ok: false, message: text });
          }
          try {
            result = { ok: true, config: writeConfigFile(body), message: 'Конфиг сохранён' };
          } catch (e) {
            console.log('[saveConfig] отказ:', e.message, '| получено:', JSON.stringify(payload).slice(0, 200));
            return json(res, 400, { ok: false, message: e.message });
          }
          break;
        }
        case 'start':
          if (child) return json(res, 400, { ok: false, message: 'Бот уже запущен' });
          result = startBot(); break;
        case 'stop': result = await stopBot(); break;
        case 'restart': result = await restartBot(); break;
        case 'log':
          result = {
            bot: tail(BOT_LOG, 500),
            gui: tail(OUT, 200),
            kick: kick.formatKickReport(null),
          };
          break;
        case 'command': result = await sendCommand(payload.name, payload.arg); break;
        case 'live': {
          // 'light' - быстрый опрос статуса без инвентаря и карты
          const mode = payload && payload.light ? 'light' : null;
          const any = await sendCommandRaw(mode ? 'live' : 'live', mode || null, 2500);
          if (any && any.data) {
            result = { ...any.data, running: !!child, stale: false };
          } else {
            // бот запущен, но не ответил (например, ещё грузится) - это не «выключен»
            result = { playing: false, connected: false, running: !!child, stale: true };
          }
          break;
        }
        case 'shots': result = shotList(); break;
        case 'shot': result = await makeShot(); break;
        case 'shotDelete': result = deleteShot(payload.name); break;
        case 'chat': {
          // история чата из канала бота: одна строка = одно сообщение
          const rows = tail(CHAT, 300).split(/\r?\n/).filter(Boolean).slice(-150);
          result = rows.map((line) => {
            try { return JSON.parse(line); } catch (e) { return { t: 0, kind: 'chat', text: line }; }
          });
          break;
        }
        case 'send': result = await sendTelegram(payload.chatId, payload.text); break;
        case 'icon': {
          // иконка предмета с mcasset.cloud: скачиваем кроп из атласа и кешируем на диске
          result = await itemIcon(String(payload.name || ''), String(payload.version || '1.21.11'));
          break;
        }
        case 'checkProxy':
          console.log('[proxy] запрос:', JSON.stringify({ url: payload.url, host: payload.host, port: payload.port }));
          result = await checkProxy(payload.url, payload.host, payload.port);
          console.log('[proxy] ответ:', JSON.stringify(result));
          break;
        default: return json(res, 404, { ok: false, message: `нет метода ${name}` });
      }
      return json(res, 200, { ok: true, result });
    } catch (e) {
      return json(res, 400, { ok: false, message: e.message });
    }
  }

  // вкладка «Бот»: страница, скрипт и стили внутри iframe, ключ подставлен
  if (url.pathname.startsWith('/bot/')) {
    const name = url.pathname.slice(5).replace(/[^a-z0-9._-]/gi, '');
    const botFile = path.join(__dirname, 'bot', name || 'bot.html');
    if (!fs.existsSync(botFile)) return res.writeHead(404).end();
    const stamp = fs.statSync(botFile).mtimeMs.toString(36);
    let body = fs.readFileSync(botFile);
    if (/\.(html|js)$/.test(name)) {
      body = body.toString('utf8').split('__GUI_KEY__').join(guiKey()).split('__VER__').join(stamp);
    }
    const type = name.endsWith('.css') ? 'text/css' : name.endsWith('.js') ? 'text/javascript' : 'text/html';
    res.writeHead(200, { 'content-type': `${type}; charset=utf-8`, 'cache-control': 'no-store' });
    return res.end(body);
  }
  if (url.pathname.startsWith('/shot/')) {
    const name = path.basename(url.pathname.slice(6));
    const file = path.join(SHOTS, name);
    if (!name.endsWith('.png') || !fs.existsSync(file)) return res.writeHead(404).end();
    res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' });
    return res.end(fs.readFileSync(file));
  }
  if (url.pathname.startsWith('/icon/')) {
    const name = url.pathname.slice(6).replace(/[^a-z0-9_.]/g, '');
    const iconFile = path.join(ICONS, name);
    if (!fs.existsSync(iconFile)) return res.writeHead(404).end();
    res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'public, max-age=86400' });
    return res.end(fs.readFileSync(iconFile));
  }
  const file = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
  const full = path.join(__dirname, file);
  if (!full.startsWith(__dirname)) return res.writeHead(403).end();
  try {
    let body = fs.readFileSync(full);
    if (file === 'index.html' || file === 'app.js') {
      // единая версия страницы и скрипта: старый app.js в кеше браузера не должен ломать логику
      const stamp = fs.statSync(full).mtimeMs.toString(36);
      body = body.toString('utf8').split('__GUI_KEY__').join(guiKey()).split('__VER__').join(stamp);
      res.setHeader('cache-control', 'no-store');
    }
    if (file === 'index.html') {
      // размер прошлого окна: по нему прячем собственный заголовок и догоняем масштаб Edge
      const saved = readSavedWindow();
      if (saved) body = body.toString('utf8').replace('__WIN_SIZE__', `${saved.width}x${saved.height}`);
      else body = body.toString('utf8').replace('__WIN_SIZE__', '');
    }
    const type = file.endsWith('.css') ? 'text/css' : file.endsWith('.js') ? 'text/javascript' : 'text/html';
    res.writeHead(200, { 'content-type': `${type}; charset=utf-8`, 'cache-control': 'no-store' });
    res.end(body);
  } catch (e) {
    res.writeHead(404).end('not found');
  }
});

module.exports = { server, PORT, startBot, stopBot, restartBot, sendCommand, sendTelegram, status, guiKey, clearLogs };