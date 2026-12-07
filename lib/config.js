'use strict';
// Конфиг: config.json рядом с bot.js (быстрое редактирование) + переменные окружения.
// Переменные окружения перекрывают файл — удобно для хостинга.

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');

const DEFAULTS = {
  telegram: { token: '', owners: [], users: [], trustUsers: true, guiKey: '' },
  minecraft: {
    host: 'localhost',
    port: 25565,
    nick: 'bot',
    version: '1.21.11',
    auth: 'offline',
    password: '',
    loginCommand: '/login {password}',
    // отправлять команду входа, когда сервер её запросит (в чате появится login/пароль) или
    // по таймеру, если сервер просит ввод молча
    autoLogin: true,
    autoLoginPromptMs: 8000,
    autoLoginDelayMs: 400,
    autoLoginWaitCaptchaMs: 20000,
  },
  proxy: { enabled: false, url: '' },
  autoclick: { intervalMs: 900, aimHits: 3, range: 3.5, jitterPct: 15 },
  stream: { intervalMs: 4000 },
  reconnect: { enabled: true, initialDelayMs: 5000, maxDelayMs: 60000 },
  captcha: {
    enabled: true,
    keywords: [
      'капча', 'капчу', 'captcha', 'botfilter', 'bot filter', 'не робот', 'вы не робот', 'я не робот', 'робот', 'бот',
      'номер с картинки', 'номер на картинке', 'цифры с картинки', 'код с картинки', 'введите номер', 'введите код',
    ],
    ignore: ['пример капчи'],
    throttleMs: 15000,
    cooldownMs: 60000,
    historySize: 40,
  },
};

// ENV -> путь в конфиге и тип значения
const ENV_MAP = {
  TG_TOKEN: ['telegram.token', 'str'],
  TG_OWNERS: ['telegram.owners', 'list'],
  TG_USERS: ['telegram.users', 'list'],
  MC_HOST: ['minecraft.host', 'str'],
  MC_PORT: ['minecraft.port', 'int'],
  MC_NICK: ['minecraft.nick', 'str'],
  MC_VERSION: ['minecraft.version', 'str'],
  MC_AUTH: ['minecraft.auth', 'str'],
  MC_PASSWORD: ['minecraft.password', 'str'],
  MC_LOGIN: ['minecraft.loginCommand', 'str'],
  MC_PROXY: ['proxy.url', 'str'],
};

function merge(base, extra) {
  const out = Array.isArray(base) ? base.slice() : { ...base };
  for (const [key, value] of Object.entries(extra || {})) {
    const deep = value && typeof value === 'object' && !Array.isArray(value) &&
      base[key] && typeof base[key] === 'object' && !Array.isArray(base[key]);
    out[key] = deep ? merge(base[key], value) : value;
  }
  return out;
}

function setPath(obj, dotted, value) {
  const keys = dotted.split('.');
  let cur = obj;
  for (const key of keys.slice(0, -1)) {
    if (!cur[key] || typeof cur[key] !== 'object') cur[key] = {};
    cur = cur[key];
  }
  cur[keys[keys.length - 1]] = value;
}

function cast(raw, type) {
  const text = String(raw).trim();
  if (type === 'int') return Number.parseInt(text, 10);
  if (type === 'float') return Number.parseFloat(text);
  if (type === 'list') return text.split(',').map(s => s.trim()).filter(Boolean);
  return text;
}

function applyEnv(cfg, env) {
  for (const [name, [dotted, type]] of Object.entries(ENV_MAP)) {
    if (env[name] === undefined || env[name] === '') continue;
    setPath(cfg, dotted, cast(env[name], type));
  }
  if (env.MC_PROXY) cfg.proxy.enabled = true;
  return cfg;
}

// 'команда входа' из шаблона: '/login {password}' + пароль → '/login секрет'
function buildLoginCommand(mc) {
  const template = (mc.loginCommand || '').trim();
  if (!template) return '';
  if (!template.includes('{password}')) return template;
  if (!mc.password) throw new Error('minecraft.password пустой, а в loginCommand есть {password}');
  return template.replace(/\{password\}/g, mc.password);
}

function validate(cfg) {
  const fail = (msg) => { throw new Error(msg); };
  if (!cfg.telegram.token) fail('telegram.token не заполнен (config.json или TG_TOKEN)');
  if (!Array.isArray(cfg.telegram.owners) || !cfg.telegram.owners.length) {
    fail('telegram.owners не заполнен (config.json или TG_OWNERS)');
  }
  cfg.telegram.owners = cfg.telegram.owners.map(Number);
  if (cfg.telegram.owners.some(id => !Number.isInteger(id) || id <= 0)) {
    fail('telegram.owners должен быть списком числовых Telegram id');
  }
  // пользователи: играют; при trustUsers — те же права, что у владельца
  if (!Array.isArray(cfg.telegram.users)) cfg.telegram.users = [];
  cfg.telegram.users = cfg.telegram.users.map(Number);
  if (cfg.telegram.users.some(id => !Number.isInteger(id) || id <= 0)) {
    fail('telegram.users должен быть списком числовых Telegram id');
  }
  cfg.telegram.users = [...new Set(cfg.telegram.users)].filter(id => !cfg.telegram.owners.includes(id));

  // строки из JSON принимаем как логические, чтобы "false" в кавычках не давал true
  const flag = cfg.telegram.trustUsers;
  if (flag === undefined || flag === null) cfg.telegram.trustUsers = true;
  else if (typeof flag === 'string') cfg.telegram.trustUsers = !['false', '0', 'no', 'off'].includes(flag.trim().toLowerCase());
  else cfg.telegram.trustUsers = Boolean(flag);
  if (!cfg.minecraft.host) fail('minecraft.host не заполнен');
  if (!Number.isInteger(cfg.minecraft.port) || cfg.minecraft.port <= 0) fail('minecraft.port должен быть числом');
  if (!cfg.minecraft.nick) fail('minecraft.nick не заполнен');
  if (!Number.isFinite(cfg.minecraft.autoLoginPromptMs) || cfg.minecraft.autoLoginPromptMs < 0) {
    fail('minecraft.autoLoginPromptMs должен быть >= 0');
  }
  if (!Number.isFinite(cfg.minecraft.autoLoginDelayMs) || cfg.minecraft.autoLoginDelayMs < 0) {
    fail('minecraft.autoLoginDelayMs должен быть >= 0');
  }
  if (!Number.isFinite(cfg.minecraft.autoLoginWaitCaptchaMs) || cfg.minecraft.autoLoginWaitCaptchaMs < 0) {
    fail('minecraft.autoLoginWaitCaptchaMs должен быть >= 0');
  }
  // строки из JSON читаем как логические, чтобы "false" в кавычках не означал true
  const auto = cfg.minecraft.autoLogin;
  if (auto === undefined || auto === null) cfg.minecraft.autoLogin = true;
  else if (typeof auto === 'string') cfg.minecraft.autoLogin = !['false', '0', 'no', 'off'].includes(auto.trim().toLowerCase());
  else cfg.minecraft.autoLogin = Boolean(auto);
  if (cfg.proxy.enabled && !cfg.proxy.url) fail('proxy.enabled = true, но proxy.url пустой');
  if (!Number.isFinite(cfg.autoclick.intervalMs) || cfg.autoclick.intervalMs < 100) {
    fail('autoclick.intervalMs должен быть >= 100');
  }
  if (!Number.isInteger(cfg.autoclick.aimHits) || cfg.autoclick.aimHits < 0) {
    fail('autoclick.aimHits должен быть целым >= 0');
  }
  if (!Number.isFinite(cfg.autoclick.jitterPct) || cfg.autoclick.jitterPct < 0 || cfg.autoclick.jitterPct > 50) {
    fail('autoclick.jitterPct должен быть 0..50');
  }
  if (!Number.isFinite(cfg.stream.intervalMs) || cfg.stream.intervalMs < 1000) {
    fail('stream.intervalMs должен быть >= 1000 (лимиты Telegram)');
  }
  if (cfg.captcha) {
    const c = cfg.captcha;
    if (!Array.isArray(c.keywords) || !c.keywords.length) fail('captcha.keywords должен быть непустым списком');
    if (!Array.isArray(c.ignore)) fail('captcha.ignore должен быть списком (может быть пустым)');
    if (!Number.isFinite(c.throttleMs) || c.throttleMs < 1000) fail('captcha.throttleMs должен быть >= 1000');
    if (!Number.isFinite(c.cooldownMs) || c.cooldownMs < 0) fail('captcha.cooldownMs должен быть >= 0');
  }
  if (cfg.proxy && cfg.proxy.enabled && cfg.proxy.url) {
    // бросает понятную ошибку на неподдерживаемую схему/пустой хост
    require('./proxy').parseProxyUrl(cfg.proxy.url);
  }
}

function loadConfig(file, env = process.env) {
  const filePath = file || env.BOT_CONFIG || path.join(ROOT, 'config.json');
  let raw = {};
  if (fs.existsSync(filePath)) {
    let text;
    try {
      text = fs.readFileSync(filePath, 'utf8');
    } catch (e) {
      throw new Error(`не прочитать ${filePath}: ${e.message}`);
    }
    try {
      raw = JSON.parse(text);
    } catch (e) {
      throw new Error(`${filePath}: некорректный JSON — ${e.message}`);
    }
  }
  // явный null вместо раздела ({"telegram": null}) считаем отсутствующим:
  // merge() с null оставлял null, и валидатор падал невнятной ошибкой
  const cleaned = { ...raw };
  for (const key of Object.keys(cleaned)) if (cleaned[key] === null) delete cleaned[key];
  const cfg = applyEnv(merge(DEFAULTS, cleaned), env);
  validate(cfg);
  // Плоская форма для bot.js
  return {
    tgToken: cfg.telegram.token,
    ownerIds: cfg.telegram.owners,
    userIds: cfg.telegram.users,
    trustUsers: cfg.telegram.trustUsers,
    host: cfg.minecraft.host,
    port: cfg.minecraft.port,
    nick: cfg.minecraft.nick,
    version: cfg.minecraft.version,
    auth: cfg.minecraft.auth || 'offline',
    loginCmd: buildLoginCommand(cfg.minecraft),
    autoLogin: cfg.minecraft.autoLogin,
    autoLoginPromptMs: cfg.minecraft.autoLoginPromptMs,
    autoLoginDelayMs: cfg.minecraft.autoLoginDelayMs,
    autoLoginWaitCaptchaMs: cfg.minecraft.autoLoginWaitCaptchaMs,
    proxy: { enabled: !!cfg.proxy.enabled, url: cfg.proxy.url || '' },
    autoclick: {
      intervalMs: cfg.autoclick.intervalMs,
      aimHits: cfg.autoclick.aimHits,
      range: cfg.autoclick.range,
      jitterPct: cfg.autoclick.jitterPct,
    },
    stream: { intervalMs: cfg.stream.intervalMs },
    reconnect: cfg.reconnect,
    captcha: cfg.captcha,
    configPath: filePath,
  };
}

module.exports = { loadConfig, buildLoginCommand, merge, DEFAULTS };
