'use strict';
// Проверки конфига, прокси и плана автоударов. Запуск: npm test

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { EventEmitter } = require('node:events');

const { loadConfig, buildLoginCommand } = require('../lib/config');
const proxy = require('../lib/proxy');

const tmp = (name, content) => {
  const file = path.join(os.tmpdir(), `mc-tg-bot-${name}-${process.pid}.json`);
  fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
  return file;
};
const baseConfig = {
  telegram: { token: '1:abc', owners: [7] },
  minecraft: { host: 'mc.example.net', port: 25565, nick: 'nick', password: 'pw' },
};

test('config: файл + значения по умолчанию', () => {
  const cfg = loadConfig(tmp('ok', baseConfig), {});
  assert.strictEqual(cfg.tgToken, '1:abc');
  assert.deepStrictEqual(cfg.ownerIds, [7]);
  assert.strictEqual(cfg.host, 'mc.example.net');
  assert.strictEqual(cfg.nick, 'nick');
  assert.strictEqual(cfg.loginCmd, '/login pw', 'пароль подставлен в шаблон');
  assert.strictEqual(cfg.autoclick.intervalMs, 900);
  assert.strictEqual(cfg.autoclick.aimHits, 3);
  assert.strictEqual(cfg.proxy.enabled, false, 'по умолчанию без прокси');
});

test('config: env перекрывает файл и приводит типы', () => {
  const cfg = loadConfig(tmp('env', baseConfig), {
    MC_NICK: 'fromenv', MC_PORT: '25566', TG_OWNERS: '1, 2 ,3', MC_PASSWORD: 'newpw',
  });
  assert.strictEqual(cfg.nick, 'fromenv');
  assert.strictEqual(cfg.port, 25566);
  assert.deepStrictEqual(cfg.ownerIds, [1, 2, 3]);
  assert.strictEqual(cfg.loginCmd, '/login newpw');
});

test('config: MC_PROXY включает прокси', () => {
  const cfg = loadConfig(tmp('proxy', baseConfig), { MC_PROXY: 'http://127.0.0.1:8080' });
  assert.strictEqual(cfg.proxy.enabled, true);
  assert.strictEqual(cfg.proxy.url, 'http://127.0.0.1:8080');
});

test('config: понятные ошибки', () => {
  assert.throws(() => loadConfig(tmp('notoken', { telegram: { owners: [1] } }), {}), /telegram\.token/);
  assert.throws(() => loadConfig(tmp('noowners', { telegram: { token: 'x' } }), {}), /telegram\.owners/);
  assert.throws(
    () => loadConfig(tmp('badproxy', { ...baseConfig, proxy: { enabled: true, url: '' } }), {}),
    /proxy\.url/,
  );
  assert.throws(() => loadConfig(tmp('badjson', '{ token: '), {}), /JSON/);
  assert.throws(
    () => loadConfig(tmp('aimhits', { ...baseConfig, autoclick: { aimHits: -1 } }), {}),
    /aimHits/,
  );
});

test('config: команда входа собирается из шаблона', () => {
  assert.strictEqual(buildLoginCommand({ loginCommand: '/login {password}', password: 'p' }), '/login p');
  assert.strictEqual(buildLoginCommand({ loginCommand: '/l {password}', password: 'p' }), '/l p');
  assert.strictEqual(buildLoginCommand({ loginCommand: '', password: 'p' }), '', 'пусто — не логинимся');
  assert.strictEqual(buildLoginCommand({ loginCommand: '/auth', password: '' }), '/auth');
  assert.throws(() => buildLoginCommand({ loginCommand: '/login {password}', password: '' }), /password/);
});

test('proxy: разбор адреса', () => {
  assert.deepStrictEqual(proxy.parseProxyUrl('http://127.0.0.1:8080'), {
    kind: 'http', protocol: 'http:', host: '127.0.0.1', port: 8080, auth: null,
  });
  assert.deepStrictEqual(proxy.parseProxyUrl('1.2.3.4:3128'), {
    kind: 'http', protocol: 'http:', host: '1.2.3.4', port: 3128, auth: null,
  });
  assert.deepStrictEqual(proxy.parseProxyUrl('https://user:p%40ss@proxy.local:8443'), {
    kind: 'http', protocol: 'https:', host: 'proxy.local', port: 8443, auth: 'user:p@ss',
  });
  assert.deepStrictEqual(proxy.parseProxyUrl('socks5://127.0.0.1:1080'), {
    kind: 'socks5', protocol: 'socks5:', host: '127.0.0.1', port: 1080, auth: null,
  });
  assert.deepStrictEqual(proxy.parseProxyUrl('socks5h://u:p@10.0.0.1'), {
    kind: 'socks5', protocol: 'socks5h:', host: '10.0.0.1', port: 1080, auth: 'u:p',
  }, 'порт по умолчанию для SOCKS5 — 1080');
  assert.throws(() => proxy.parseProxyUrl('ftp://127.0.0.1:21'), /socks5:\/\/ или socks5h:\/\//);
  assert.throws(() => proxy.parseProxyUrl(''), /пустой/);
});

// локальный HTTP CONNECT-прокси + эхо-сервер: настоящая проверка туннеля
async function startProxy({ requireAuth = false } = {}) {
  const target = net.createServer((sock) => { sock.on('error', () => {}); sock.pipe(sock); });
  await new Promise(r => target.listen(0, '127.0.0.1', r));
  const targetPort = target.address().port;

  const server = net.createServer((client) => {
    client.on('error', () => {});
    let buffer = Buffer.alloc(0);
    const onData = (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      const end = buffer.indexOf('\r\n\r\n');
      if (end === -1) return;
      client.removeListener('data', onData);
      const head = buffer.subarray(0, end).toString('latin1');
      const rest = buffer.subarray(end + 4);
      if (requireAuth && !/proxy-authorization: basic /i.test(head)) {
        client.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n');
        return;
      }
      const match = /^CONNECT (\S+):(\d+) /.exec(head);
      if (!match) { client.end('HTTP/1.1 400 Bad Request\r\n\r\n'); return; }
      const upstream = net.connect(Number(match[2]), match[1], () => {
        client.write('HTTP/1.1 200 Connection established\r\n\r\n');
        if (rest.length) upstream.write(rest);
        client.pipe(upstream);
        upstream.pipe(client);
      });
      upstream.on('error', () => client.destroy());
    };
    client.on('data', onData);
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));

  return {
    url: `http://127.0.0.1:${server.address().port}`,
    targetPort,
    close: () => { server.close(); target.close(); },
  };
}

test('proxy: туннель через HTTP CONNECT', async () => {
  const p = await startProxy();
  try {
    const socket = await proxy.createTunnel(p.url, '127.0.0.1', p.targetPort);
    const echo = await new Promise((resolve, reject) => {
      socket.once('data', (d) => resolve(d.toString()));
      socket.once('error', reject);
      socket.write('ping');
    });
    assert.strictEqual(echo, 'ping');
    socket.destroy();
  } finally {
    p.close();
  }
});

test('proxy: отказ 407 приводится к ошибке', async () => {
  const p = await startProxy({ requireAuth: true });
  try {
    await assert.rejects(() => proxy.createTunnel(p.url, '127.0.0.1', p.targetPort), /407/);
  } finally {
    p.close();
  }
});

test('proxy: makeConnect подменяет сокет и шлёт connect', async () => {
  const p = await startProxy();
  try {
    const client = Object.assign(new EventEmitter(), {
      socket: null,
      setSocket(sock) { this.socket = sock; },
    });
    let connects = 0;
    client.on('connect', () => { connects++; });
    proxy.makeConnect({ host: '127.0.0.1', port: p.targetPort, proxyUrl: p.url })(client);
    await new Promise((resolve) => client.once('connect', resolve));
    assert.ok(client.socket, 'сокет должен быть установлен');
    assert.strictEqual(connects, 1);
    client.socket.destroy();
  } finally {
    p.close();
  }
});

test('proxy: ошибка прокси уходит в client error', async () => {
  const client = Object.assign(new EventEmitter(), {
    socket: null,
    setSocket(sock) { this.socket = sock; },
  });
  const errors = [];
  client.on('error', (e) => errors.push(e.message));
  proxy.makeConnect({ host: '127.0.0.1', port: 1, proxyUrl: 'http://127.0.0.1:1' })(client);
  await new Promise(r => setTimeout(r, 300));
  assert.strictEqual(client.socket, null, 'сокет не должен устанавливаться');
  assert.ok(errors.length === 1, `ожидалась ошибка, получено: ${errors.join('; ')}`);
});
