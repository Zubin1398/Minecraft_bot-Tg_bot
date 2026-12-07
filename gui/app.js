'use strict';

// ---------- транспорт: локальный мост на 127.0.0.1 (gui/bridge.js) ----------
const GUI_KEY = '__GUI_KEY__';

async function api(name, arg) {
  const isWrite = ['saveConfig', 'command', 'send', 'checkProxy'].includes(name);
  const body = isWrite ? JSON.stringify(arg || {}) : '{}';
  const res = await fetch(`/api/${name}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-gui-key': GUI_KEY },
    body,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.ok) throw new Error(data.message || `HTTP ${res.status}`);
  return data.result;
}

// ---------- утилиты ----------
const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

function esc(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

function toast(text, kind) {
  const el = document.createElement('div');
  el.className = 'toast' + (kind ? ` is-${kind}` : '');
  el.textContent = text;
  $('#toasts').appendChild(el);
  setTimeout(() => el.remove(), 3800);
}

function splitIds(value) {
  return String(value || '')
    .split(/[,\s;]+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .map(Number);
}

// ---------- команды на пульте ----------
// group - заголовок секции, cmd - команда внутри бота, kind: momentary - держать только пока нажата,
// training - предпросмотр (выполнение по bot.js, которого ещё нет в этом клиенте).
const COMMANDS = [
  { group: 'Сервер', items: [
    { label: '/connect' },
    { label: '/disconnect' },
    { label: '/pos' },
  ]},
  { group: 'Игра', items: [
    { label: '/chat ' },
    { label: '/captcha ' },
    { label: '/autoclick on' },
    { label: '/autoclick off', kind: 'momentary' },
  ]},
  { group: 'Смотреть', items: [
    { label: '/screen' },
    { label: '/inv' },
    { label: '/menu' },
    { label: '/kick' },
    { label: '/whoami' },
  ]},
  { group: 'Окна и инвентарь', items: [
    { label: '/compass' },
    { label: '/chest' },
    { label: '/panel' },
    { label: '/menupanel' },
  ]},
];

const NOTES = {
  '/chat ': 'после клика набери текст и нажми Отправить под логом',
  '/captcha ': 'после клика набери ответ капчи и нажми Отправить',
  '/autoclick off': 'переключатель: выключает автоудары',
};

let S = { running: false, config: null };
let currentTab = 'dashboard';
let configReady = false; // пока конфиг не прочитан, автосохранение не запускаем: иначе затрём файл пустой формой
let logTimer = null;
let commandChannel = null;

function providerFromConfig(cfg) {
  const host = cfg && cfg.minecraft ? cfg.minecraft.host : '';
  return host ? `http://${host}` : '';
}

function renderCommands() {
  const wrap = $('#commandGroups');
  wrap.innerHTML = COMMANDS.map((grp) => `
    <div class="cmd-group">
      <div class="cmd-group-title">${esc(grp.group)}</div>
      <div class="cmd-row">
        ${grp.items.map((it) => {
          const hint = it.text ? ` title="${esc(it.text)}"` : '';
          const cls = it.kind ? ` is-${it.kind}` : '';
          return `<button class="cmd${cls}" type="button" data-cmd="${esc(it.label)}"${hint}>${esc(it.label.trim() || it.label)}</button>`;
        }).join('')}
      </div>
    </div>`).join('');
  const training = COMMANDS.flatMap((g) => g.items).filter((i) => i.kind === 'training').length;
  $('#cmdHint').textContent = training
    ? `${training} команд помечены и ждут своей очереди`
    : 'Клик выполняет команду внутри бота, без Telegram';
}

function setButtons() {
  const run = S.running;
  $('#btnStart').disabled = run;
  $('#btnStop').disabled = !run;
  $('#btnRestart').disabled = !run;
  const pill = $('#statusPill');
  pill.classList.remove('is-online', 'is-stopped', 'is-busy');
  if (S.busy) {
    pill.classList.add('is-busy');
    $('.pill-text').textContent = S.busy;
  } else if (run) {
    pill.classList.add('is-online');
    $('.pill-text').textContent = 'Работает';
  } else {
    pill.classList.add('is-stopped');
    $('.pill-text').textContent = 'Выключен';
  }
}

function renderStatus() {
  setButtons();
  const detail = $('#statusDetail');
  const who = $('#whoLine');
  const cfg = S.config || {};
  const owners = ((cfg.telegram && cfg.telegram.owners) || []).filter((id) => Number(id) > 0);
  const users = ((cfg.telegram && cfg.telegram.users) || []).filter((id) => Number(id) > 0);
  if (S.busy) {
    detail.textContent = S.busy;
  } else if (S.running) {
    const since = S.startedAt ? new Date(S.startedAt) : null;
    detail.textContent = since ? `Бот в игре. Запущен в ${since.toLocaleTimeString('ru-RU')}.` : 'Бот в игре.';
  } else {
    detail.textContent = 'Бот остановлен, Minecraft не подключён.';
  }
  who.innerHTML = [
    `Сервер <b>${esc((cfg.minecraft && cfg.minecraft.host) || '-')}</b>`,
    owners.length ? `Владельцев <b>${owners.length}</b>` : '<b class="is-warn">Владелец не задан</b>',
    `Пользователей <b>${users.length}</b>`,
    cfg.telegram && cfg.telegram.trustUsers ? 'доверенные' : 'только игра',
  ].join('  ·  ');
  $('#navCount').textContent = COMMANDS.flatMap((g) => g.items).length;
  $('#logState').textContent = S.logAt ? `читается, ${S.logAt}` : '';
}

function setBusy(text) {
  S.busy = text || null;
  renderStatus();
}

// ---------- данные ----------
async function refresh() {
  try {
    const st = await api('status');
    const cfg = await api('config');
    S = { ...S, ...st, config: (cfg && cfg.config) || cfg };
  } catch (e) {
    S.error = e.message;
  }
  renderStatus();
}

// ---------- действия ----------
async function startBot() {
  setBusy('Запускаю…');
  try {
    const res = await api('start');
    toast(res.message || 'Бот запущен', 'ok');
    await refresh();
    await loadConfig();
    startLog();
  } catch (e) {
    toast(`Не запустился: ${e.message}`, 'error');
  } finally {
    setBusy(null);
  }
}

async function stopBot() {
  setBusy('Останавливаю…');
  try {
    const res = await api('stop');
    toast(res.message || 'Бот остановлен');
    await refresh();
  } catch (e) {
    toast(`Не остановился: ${e.message}`, 'error');
  } finally {
    setBusy(null);
  }
}

async function restartBot() {
  setBusy('Перезапускаю…');
  try {
    const res = await api('restart');
    toast(res.message || 'Бот перезапущен', 'ok');
    await refresh();
    startLog();
  } catch (e) {
    toast(`Не перезапустился: ${e.message}`, 'error');
  } finally {
    setBusy(null);
  }
}

function needCommand(name) {
  return { name };
}

async function runCommand(cmd) {
  if (cmd.kind === 'training') {
    toast(`«${cmd.label}» ещё не подключена к пульту`, 'error');
    return;
  }
  if (cmd.name === 'chat' || cmd.name === 'captcha') {
    const placeholder = cmd.name === 'chat' ? 'Что написать в чат Minecraft?' : 'Ответ для капчи';
    const arg = window.prompt(placeholder, '');
    if (!arg || !arg.trim()) return;
    await sendToBot(cmd.name, arg.trim());
    return;
  }
  await sendToBot(cmd.name);
}

async function sendToBot(name, arg) {
  if (!S.running && name !== 'kick' && name !== 'whoami') {
    toast('Сначала запусти бота', 'error');
    return;
  }
  try {
    const res = await api('command', { name, arg });
    if (res && res.ok === false) toast(res.message || 'Бот не ответил', 'error');
    else toast((res && res.message) || `${name}: выполнено`, 'ok');
    loadLog();
  } catch (e) {
    toast(`Не выполнилось: ${e.message}`, 'error');
  }
}

// ---------- лог ----------
function colorize(line) {
  if (/\b(err|error|ошибк|не удалось|failed)\b/i.test(line)) return 'l-err';
  if (/\b(кик|warn|предупрежд|retry|таймаут)\b/i.test(line)) return 'l-warn';
  if (/\b(зашёл|подключ|ok|готов|включены|выключены)\b/i.test(line)) return 'l-ok';
  return '';
}

async function loadLog() {
  try {
    const data = await api('log');
    const guiLines = String(data.gui || '').split(/\r?\n/).filter((l) => l.trim());
    const botLines = String(data.bot || '')
      .split(/\r?\n/)
      .filter((l) => l.trim() && !/DeprecationWarning|trace-deprecation|punycode/.test(l))
      .slice(-160);
    const merged = [...guiLines.slice(-60), ...botLines.map((l) => `· ${l}`)];
    const box = $('#log');
    const near = box.scrollHeight - box.scrollTop - box.clientHeight < 60;
    box.innerHTML = merged
      .map((l) => {
        const cls = colorize(l);
        return `<span class="${cls}">${esc(l)}</span>`;
      })
      .join('\n');
    if (near) box.scrollTop = box.scrollHeight;
    S.logAt = new Date().toLocaleTimeString('ru-RU');
  } catch (e) {
    // лог может быть ещё пуст - не мешаем
  }
}

function startLog() {
  if (logTimer) return;
  loadLog();
  logTimer = setInterval(loadLog, 2000);
}

// ---------- создание бота ----------
$('#btnBotFather').addEventListener('click', async () => {
  const mark = '@BotFather';
  openInTelegram(mark, 'https://t.me/BotFather');
});

$('#btnUserInfo').addEventListener('click', async () => {
  openInTelegram('@userinfobot', 'https://t.me/userinfobot');
});

async function openInTelegram(who, url) {
  const cfg = S.config || {};
  const token = cfg.telegram && cfg.telegram.token;
  if (who === '@BotFather' && token && $('#tokenInClip').checked) {
    try {
      await navigator.clipboard.writeText(token);
      toast('Токен скопирован - вставь его в чат @BotFather командой /token');
    } catch (e) {
      toast('Браузер не разрешил буфер обмена', 'error');
    }
  }
  if (who === '@userinfobot') {
    toast('Открой @userinfobot и нажми Start - он ответит твоим id');
  }
  webbrowserOpen(url);
}

function webbrowserOpen(url) {
  window.open(url, '_blank', 'noopener');
}

// ---------- отправка сообщения ----------
async function fillSendTargets() {
  const sel = $('#sendTo');
  const cfg = S.config || {};
  const owners = (cfg.telegram && cfg.telegram.owners) || [];
  const users = (cfg.telegram && cfg.telegram.users) || [];
  const opts = [
    ...owners.map((id) => `<option value="${id}">Владелец ${id}</option>`),
    ...users.map((id) => `<option value="${id}">Пользователь ${id}</option>`),
  ];
  sel.innerHTML = opts.length ? opts.join('') : '<option value="">нет id в конфиге</option>';
  sel.disabled = !opts.length;
}

$('#sendText').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') $('#btnSend').click();
});

$('#btnSend').addEventListener('click', async () => {
  const chatId = Number($('#sendTo').value);
  const text = $('#sendText').value.trim();
  if (!chatId) return toast('Сначала впиши владельца в конфиге', 'error');
  if (!text) return toast('Пустое сообщение', 'error');
  try {
    const res = await api('send', { chatId, text });
    toast(res.message || 'Отправлено', 'ok');
    $('#sendText').value = '';
  } catch (e) {
    toast(`Не отправилось: ${e.message}`, 'error');
  }
});

// ---------- быстрая строка ----------
let quickMode = 'chat';

$('#quickNote');
$$('.seg').forEach((b) => b.addEventListener('click', () => {
  quickMode = b.dataset.send;
  $$('.seg').forEach((x) => x.classList.toggle('is-active', x === b));
  $('#quickText').placeholder = quickMode === 'chat' ? 'Что написать в чат Minecraft' : 'Что отправить в Telegram';
  $('#quickNote').textContent = quickMode === 'chat'
    ? 'Текст уходит в игровой чат от имени бота - нужен запущенный бот и вход на сервер.'
    : 'Отправляется владельцам и пользователям из config.json через Bot API.';
}));

async function quickSend() {
  const text = $('#quickText').value.trim();
  if (!text) return toast('Пустое сообщение', 'error');
  if (quickMode === 'chat') {
    if (!S.running) return toast('Сначала запусти бота', 'error');
    try {
      const res = await api('command', { name: 'chat', arg: text });
      toast((res && res.message) || 'Отправлено в чат Minecraft', 'ok');
      $('#quickText').value = '';
    } catch (e) {
      toast(`Не отправилось: ${e.message}`, 'error');
    }
    return;
  }
  const cfg = S.config || {};
  const all = [...((cfg.telegram && cfg.telegram.owners) || []), ...((cfg.telegram && cfg.telegram.users) || [])]
    .filter((id) => Number(id) > 0);
  const chosen = Number($('#sendTo').value);
  const ids = chosen ? [chosen] : all;
  if (!ids.length) return toast('В конфиге нет ни одного Telegram id', 'error');
  for (const chatId of ids) {
    try {
      await api('send', { chatId, text });
    } catch (e) {
      toast(`${chatId}: ${e.message}`, 'error');
    }
  }
  toast(ids.length === 1 ? 'Отправлено' : `Отправлено: ${ids.length} адресам`, 'ok');
  $('#quickText').value = '';
}

$('#btnQuickSend').addEventListener('click', quickSend);
$('#quickText').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') quickSend();
});

// ---------- заголовок окна ----------
// Окно приложения рисует свои системные кнопки: свою панель не дублируем,
// а по запомненному размеру окна догоняем масштаб Edge, чтобы интерфейс не выглядел мелким.
(function fitWindow() {
  const titlebar = $('#titlebar');
  if (titlebar) titlebar.remove();
  const saved = document.documentElement.dataset.win || '';
  const m = /^(\d+)x(\d+)$/.exec(saved);
  if (!m) return;
  const savedW = Number(m[1]);
  const current = window.innerWidth;
  if (savedW > 400 && current > 400) {
    const zoom = Math.max(0.75, Math.min(1.6, savedW / current));
    document.body.style.zoom = zoom.toFixed(3);
  }
})();

// ---------- конфиг ----------
let minecraftVersions = ['1.21.11', '1.21.10', '1.21.9', '1.21.8', '1.21.6', '1.21.5', '1.21.4', '1.21.3', '1.21.1', '1.21', '1.20.6', '1.20.4', '1.20.1'];

function renderVersion(value) {
  const sel = $('#cfgVersion');
  const list = minecraftVersions.includes(value) || !value ? minecraftVersions : [value, ...minecraftVersions];
  sel.innerHTML = list.map((v) => `<option value="${v}"${v === value ? ' selected' : ''}>${v}</option>`).join('');
}

function fillConfigForm(cfg) {
  const tg = cfg.telegram || {};  const mc = cfg.minecraft || {};
  const auto = cfg.autoclick || {};
  const cap = cfg.captcha || {};
  $('#cfgToken').value = tg.token || '';
  $('#cfgOwners').value = (tg.owners || []).join(', ');
  $('#cfgUsers').value = (tg.users || []).join(', ');
  $('#cfgTrust').checked = tg.trustUsers !== false;

  $('#cfgHost').value = mc.host || '';
  $('#cfgPort').value = mc.port || 25565;
  renderVersion(mc.version || '1.21.11');
  $('#cfgNick').value = mc.nick || '';
  $('#cfgPassword').value = mc.password || '';
  $('#cfgLogin').value = mc.loginCommand || '';
  $('#cfgAuth').value = mc.auth || 'offline';
  $('#cfgAutoLogin').checked = mc.autoLogin !== false;

  const proxy = cfg.proxy || {};
  $('#cfgProxyOn').checked = !!proxy.enabled;
  $('#cfgProxyUrl').value = proxy.url || '';

  $('#cfgAimInterval').value = auto.intervalMs ?? 900;
  $('#cfgAimHits').value = auto.aimHits ?? 3;
  $('#cfgJitter').value = auto.jitterPct ?? 15;
  $('#cfgStream').value = (cfg.stream && cfg.stream.intervalMs) || 4000;
  $('#cfgReconnect').value = (cfg.reconnect && cfg.reconnect.initialDelayMs) || 5000;
  $('#cfgCaptcha').checked = cap.enabled !== false;
  $('#cfgKeywords').value = (cap.keywords || []).join(', ');

  updateLoginPreview();
  updateProxyState();
  fillSendTargets();
  renderUserChips();
}

function collectConfig() {
  const base = S.config ? JSON.parse(JSON.stringify(S.config)) : {};
  const tg = base.telegram || {};
  const mc = base.minecraft || {};
  base.telegram = {
    ...tg,
    token: $('#cfgToken').value.trim(),
    owners: splitIds($('#cfgOwners').value),
    users: splitIds($('#cfgUsers').value),
    trustUsers: $('#cfgTrust').checked,
  };
  base.minecraft = {
    ...mc,
    host: $('#cfgHost').value.trim(),
    port: Number($('#cfgPort').value) || 25565,
    version: $('#cfgVersion').value,
    nick: $('#cfgNick').value.trim(),
    password: $('#cfgPassword').value,
    loginCommand: $('#cfgLogin').value.trim(),
    auth: $('#cfgAuth').value,
    autoLogin: $('#cfgAutoLogin').checked,
  };
  base.proxy = {
    ...(base.proxy || {}),
    enabled: $('#cfgProxyOn').checked,
    url: $('#cfgProxyUrl').value.trim(),
  };
  base.autoclick = {
    ...(base.autoclick || {}),
    intervalMs: Number($('#cfgAimInterval').value) || 900,
    aimHits: Math.max(0, Number($('#cfgAimHits').value) || 0),
    jitterPct: Math.max(0, Math.min(50, Number($('#cfgJitter').value) || 0)),
  };
  base.stream = { ...(base.stream || {}), intervalMs: Math.max(1000, Number($('#cfgStream').value) || 4000) };
  base.reconnect = { ...(base.reconnect || {}), initialDelayMs: Math.max(1000, Number($('#cfgReconnect').value) || 5000) };
  const keywords = String($('#cfgKeywords').value)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  base.captcha = {
    ...(base.captcha || {}),
    enabled: $('#cfgCaptcha').checked,
    keywords: keywords.length ? keywords : ['капча', 'captcha', 'робот'],
  };
  return base;
}

function updateLoginPreview() {
  const login = $('#cfgLogin').value.trim();
  const pw = $('#cfgPassword').value;
  const el = $('#loginPreview');
  el.classList.remove('is-warn');
  if (!login) {
    el.textContent = 'Команда входа пустая - бот не будет логиниться.';
    return;
  }
  if (login.includes('{password}') && !pw) {
    el.textContent = 'В команде есть {password}, но пароль пустой - сохранение не пройдёт.';
    el.classList.add('is-warn');
    return;
  }
  el.textContent = `В игру уйдёт: ${login.replace(/\{password\}/g, pw ? '••••••' : '{password}')}`;
}

function updateProxyState() {
  $('#cfgProxyUrl').disabled = !$('#cfgProxyOn').checked;
}

// Несохранённые правки не теряются при обновлении страницы: держим их в localStorage
const DRAFT_KEY = 'mc-tg-bot:draft';
let draftTimer = null;

function configFieldIds() {
  return [
    'cfgToken', 'cfgOwners', 'cfgUsers', 'cfgTrust',
    'cfgHost', 'cfgPort', 'cfgVersion', 'cfgNick', 'cfgPassword', 'cfgLogin', 'cfgAuth', 'cfgAutoLogin',
    'cfgProxyOn', 'cfgProxyUrl',
    'cfgAimInterval', 'cfgAimHits', 'cfgJitter', 'cfgStream', 'cfgReconnect',
    'cfgCaptcha', 'cfgKeywords',
  ];
}

function readFormDraft() {
  const draft = {};
  for (const id of configFieldIds()) {
    const el = document.getElementById(id);
    if (!el) continue;
    draft[id] = el.type === 'checkbox' ? el.checked : el.value;
  }
  return draft;
}

function saveDraft() {
  if (draftTimer) clearTimeout(draftTimer);
  draftTimer = setTimeout(() => {
    try { localStorage.setItem(DRAFT_KEY, JSON.stringify(readFormDraft())); } catch (e) { /* приватный режим */ }
  }, 250);
}

function applyDraft(draft) {
  if (!draft) return false;
  let applied = 0;
  for (const [id, value] of Object.entries(draft)) {
    const el = document.getElementById(id);
    if (!el) continue;
    if (el.type === 'checkbox') el.checked = Boolean(value);
    else el.value = value;
    applied++;
  }
  updateLoginPreview();
  updateProxyState();
  return applied > 0;
}

function clearDraft() {
  try { localStorage.removeItem(DRAFT_KEY); } catch (e) { /* ignore */ }
}

async function loadConfig() {
  try {
    const data = await api('config');
    if (data && Array.isArray(data.versions) && data.versions.length) minecraftVersions = data.versions;
    const cfg = (data && data.config) || data;
    S.config = cfg;
    fillConfigForm(cfg);
    let draft = null;
    try { draft = JSON.parse(localStorage.getItem(DRAFT_KEY) || 'null'); } catch (e) { draft = null; }
    configReady = true;
    if (draft && applyDraft(draft)) toast('Восстановлены несохранённые правки конфига');
  } catch (e) {
    toast(`Конфиг не прочитан: ${e.message}`, 'error');
  }
}

// Граница 1 км: любой ответ с ошибкой - только в лог, не модалкой
window.addEventListener('error', (e) => {
  console.error(e.message);
  toast(`Ошибка интерфейса: ${e.message}`, 'error');
});
window.addEventListener('unhandledrejection', (e) => {
  console.error(e.reason);
});

async function saveConfig() {
  const cfg = collectConfig();
  try {
    // мост ждёт { config: {...} }: так явно видно, что именно сохраняем
    const saved = await api('saveConfig', { config: cfg });
    S.config = saved;
    fillConfigForm(saved);
    clearDraft();
    toast('Конфиг сохранён. Изменения применятся после перезапуска.', 'ok');
    await refresh();
  } catch (e) {
    toast(`Не сохранилось: ${e.message}`, 'error');
  }
}

// ---------- вкладки ----------
// Ушёл с «Конфига» в другую вкладку - молча сохраняем, чтобы правки не потерялись.
function autosaveOnLeave(next) {
  const leavingConfig = currentTab === 'config' && next !== 'config';
  currentTab = next;
  if (!leavingConfig) return;
  if (!configReady || !S.config) return; // форма ещё не заполнена - сохранять нечего
  const cfg = collectConfig();
  api('saveConfig', { config: cfg })
    .then((saved) => {
      S.config = saved;
      clearDraft();
      toast('Конфиг сохранён автоматически', 'ok');
    })
    .catch((e) => toast(`Автосохранение не удалось: ${e.message}`, 'error'));
}

function showTab(name) {
  autosaveOnLeave(name);
  $$('#nav .nav-item').forEach((b) => b.classList.toggle('is-active', b.dataset.tab === name));
  $$('.tab').forEach((t) => t.classList.toggle('is-active', t.id === `tab-${name}`));
  if (name === 'dashboard') startLog();
  // вкладка «Бот» - отдельная страница в iframe: подгружаем при первом открытии
  if (name === 'bot') {
    const frame = $('#botFrame');
    if (frame && !frame.src) frame.src = '/bot/bot.html';
    if (frame) frame.focus();
  }
}

$('#nav').addEventListener('click', (e) => {
  const btn = e.target.closest('.nav-item');
  if (btn) showTab(btn.dataset.tab);
});

// ---------- обработчики ----------
$('#btnStart').addEventListener('click', startBot);
$('#btnStop').addEventListener('click', stopBot);
$('#btnRestart').addEventListener('click', restartBot);

$('#commandGroups').addEventListener('click', (e) => {
  const btn = e.target.closest('.cmd');
  if (!btn) return;
  const label = btn.dataset.cmd || '';
  const item = COMMANDS.flatMap((g) => g.items).find((i) => i.label === label);
  if (!item) return;
  const name = label.split(/\s+/)[0].replace(/^\//, '');
  runCommand({ ...item, name });
});

$('#btnClearLog').addEventListener('click', () => {
  const box = $('#log');
  box.scrollTop = box.scrollHeight;
});

$('#btnShowToken').addEventListener('click', () => {
  const f = $('#cfgToken');
  f.type = f.type === 'password' ? 'text' : 'password';
  $('#btnShowToken').textContent = f.type === 'password' ? 'Показать' : 'Скрыть';
});

for (const id of configFieldIds()) {
  const el = document.getElementById(id);
  if (!el) continue;
  el.addEventListener('input', saveDraft);
  el.addEventListener('change', saveDraft);
}

$('#btnSave').addEventListener('click', async () => {
  const btn = $('#btnSave');
  btn.disabled = true;
  try {
    await saveConfig();
  } finally {
    btn.disabled = false;
  }
});
// ---------- добавление пользователей ----------
function renderUserChips() {
  const wrap = $('#userChips');
  if (!wrap) return;
  const ids = splitIds($('#cfgUsers').value);
  wrap.innerHTML = ids
    .map((id) => `<span class="chip" data-id="${id}">${id}<button class="chip-x" type="button" title="Убрать" aria-label="Убрать ${id}">×</button></span>`)
    .join('');
}

function addUser() {
  const input = $('#newUserId');
  const raw = input.value.trim();
  if (!/^\d{5,16}$/.test(raw)) return toast('Нужен Telegram id - только цифры', 'error');
  const owners = splitIds($('#cfgOwners').value);
  if (owners.includes(Number(raw))) return toast('Этот id уже владелец', 'error');
  const ids = splitIds($('#cfgUsers').value);
  if (ids.includes(Number(raw))) return toast('Этот пользователь уже добавлен', 'error');
  ids.push(Number(raw));
  $('#cfgUsers').value = ids.join(', ');
  input.value = '';
  renderUserChips();
  toast(`Пользователь ${raw} добавлен - нажми «Сохранить»`, 'ok');
}

$('#btnAddUser').addEventListener('click', addUser);
$('#newUserId').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') addUser();
});
$('#userChips').addEventListener('click', (e) => {
  const btn = e.target.closest('.chip-x');
  if (!btn) return;
  const id = Number(btn.closest('.chip').dataset.id);
  $('#cfgUsers').value = splitIds($('#cfgUsers').value).filter((x) => x !== id).join(', ');
  renderUserChips();
});

// ---------- проверка прокси ----------
$('#btnCheckProxy').addEventListener('click', async () => {
  const url = $('#cfgProxyUrl').value.trim();
  const out = $('#proxyResult');
  const btn = $('#btnCheckProxy');
  if (!url) {
    out.textContent = 'Сначала впиши адрес прокси в поле выше';
    out.className = 'proxy-result is-bad';
    return;
  }
  const host = $('#cfgHost').value.trim();
  const port = Number($('#cfgPort').value) || 25565;
  btn.disabled = true;
  out.textContent = `Проверяю ${url} → ${host || 'сервер не указан'}:${port}…`;
  out.className = 'proxy-result';
  try {
    // мост отвечает { ok, result: { ok, detail } }; вложенный result может не прийти -
    // тогда берём ответ целиком, чтобы не терять текст проверки
    const res = await api('checkProxy', { url, host, port });
    const r = res && res.result ? res.result : (res || {});
    const ok = r.ok !== false;
    const detail = r.detail || r.message || 'нет ответа от прокси';
    out.textContent = ok ? `Работает: ${detail}` : `Не работает: ${detail}`;
    out.className = `proxy-result ${ok ? 'is-ok' : 'is-bad'}`;
    if (ok) {
      $('#cfgProxyOn').checked = true;
      updateProxyState();
    }
  } catch (e) {
    out.textContent = `Не работает: ${e.message}`;
    out.className = 'proxy-result is-bad';
  } finally {
    btn.disabled = false;
  }
});

$('#cfgPassword').addEventListener('input', updateLoginPreview);
$('#cfgLogin').addEventListener('input', updateLoginPreview);
$('#cfgProxyOn').addEventListener('change', updateProxyState);

// ---------- старт ----------
renderCommands();
refresh().then(() => {
  loadConfig();
  startLog();
});
setInterval(refresh, 5000);
