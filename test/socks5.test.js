'use strict';
// SOCKS5: сборка байтов и настоящее рукопожатие с локальным SOCKS5-сервером.

const test = require('node:test');
const assert = require('node:assert');
const net = require('node:net');
const socks5 = require('../lib/socks5');
const proxy = require('../lib/proxy');

// Мини-сервер SOCKS5: только CONNECT, опционально логин/пароль.
// Сокет разбирается через опрос буфера: так нет гонки между 'data' и 'pipe'.
async function startSocksServer({ requireAuth = false, replyCode = 0 } = {}) {
  const target = net.createServer((sock) => { sock.on('error', () => {}); sock.pipe(sock); });
  await new Promise(r => target.listen(0, '127.0.0.1', r));
  const targetPort = target.address().port;

  const server = net.createServer(async (client) => {
    client.on('error', () => {});
    try {
      // 1. приветствие: VER NMETHODS METHODS...
      let ver = -1;
      let methods = null;
      let deadline = Date.now() + 5000;
      while (methods === null) {
        if (Date.now() > deadline) throw new Error('greeting timeout');
        if (client.readableLength < 2) { await wait(10); continue; }
        const head = client.read(2);
        ver = head[0];
        methods = await readN(client, head[1]);
      }
      assert.strictEqual(ver, 0x05);
      if (requireAuth) {
        if (![...methods].includes(0x02)) throw new Error('no auth method offered');
        client.write(Buffer.from([0x05, 0x02]));
        // 2. логин/пароль
        const authHead = await readN(client, 2);
        await readN(client, authHead[1]);
        const plen = await readN(client, 1);
        await readN(client, plen[0]);
        client.write(Buffer.from([0x01, 0x00]));
      } else {
        client.write(Buffer.from([0x05, 0x00]));
      }
      // 3. CONNECT
      const [, , , atyp] = await readN(client, 4);
      let host;
      if (atyp === 0x01) host = [...await readN(client, 4)].join('.');
      else if (atyp === 0x03) {
        const len = await readN(client, 1);
        host = (await readN(client, len[0])).toString();
      } else if (atyp === 0x04) { await readN(client, 16); host = '::1'; }
      else throw new Error('bad atyp');
      const port = (await readN(client, 2)).readUInt16BE(0);
      client.write(Buffer.from([0x05, replyCode, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
      if (replyCode !== 0) { client.end(); return; }
      // пауза: readN на клиенте шлёт pause(), иначе до pipe данные теряются
      client.pause();
      const upstream = net.connect(port, host === 'localhost' ? '127.0.0.1' : host, () => {
        client.pipe(upstream);
        upstream.pipe(client);
      });
      upstream.on('error', () => client.destroy());
    } catch (e) {
      client.destroy();
    }
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));

  return {
    url: `socks5://127.0.0.1:${server.address().port}`,
    targetPort,
    close: () => {
      if (server.closeAllConnections) server.closeAllConnections();
      server.close();
      target.close();
    },
  };
}

function wait(ms) {
  return new Promise(r => setTimeout(r, ms));
}

// Читает ровно n байт: из буфера или дожидаясь данных
async function readN(socket, n) {
  if (n === 0) return Buffer.alloc(0);
  const deadline = Date.now() + 5000;
  while (socket.readableLength < n) {
    if (Date.now() > deadline) throw new Error('read timeout');
    await wait(10);
  }
  return socket.read(n);
}

function echo(socket, text) {
  return new Promise((resolve, reject) => {
    socket.once('data', (d) => resolve(d.toString()));
    socket.once('error', reject);
    socket.write(text);
  });
}

test('socks5: сборка приветствия и логина', () => {
  assert.deepStrictEqual([...socks5.buildGreeting(false)], [0x05, 0x01, 0x00]);
  assert.deepStrictEqual([...socks5.buildGreeting(true)], [0x05, 0x02, 0x00, 0x02]);
  assert.deepStrictEqual([...socks5.buildUserPass('u', 'p')], [0x01, 1, 0x75, 1, 0x70]);
  assert.throws(() => socks5.buildUserPass('x'.repeat(256), 'p'), /255/);
});

test('socks5: CONNECT-пакет для IPv4, домена и IPv6', () => {
  const v4 = socks5.buildConnect('127.0.0.1', 25565);
  assert.deepStrictEqual([...v4], [0x05, 0x01, 0x00, 0x01, 127, 0, 0, 1, 0x63, 0xdd]);

  const dom = socks5.buildConnect('mc.example.net', 25565);
  assert.deepStrictEqual([...dom.subarray(0, 5)], [0x05, 0x01, 0x00, 0x03, 14]);
  assert.strictEqual(dom.subarray(5, 19).toString(), 'mc.example.net');
  assert.strictEqual(dom.readUInt16BE(19), 25565);

  const v6 = socks5.buildConnect('2001:db8::1', 80);
  assert.deepStrictEqual([...v6.subarray(0, 4)], [0x05, 0x01, 0x00, 0x04]);
  assert.deepStrictEqual([...socks5.expandIPv6('2001:db8::1')], [0x2001, 0xdb8, 0, 0, 0, 0, 0, 1]);
  assert.deepStrictEqual([...socks5.expandIPv6('::1')], [0, 0, 0, 0, 0, 0, 0, 1]);
});

test('socks5: туннель без авторизации', async () => {
  const s = await startSocksServer();
  try {
    const socket = await proxy.createTunnel(s.url, '127.0.0.1', s.targetPort);
    socket.resume(); // как это делает minecraft-protocol при setSocket
    assert.strictEqual(await echo(socket, 'ping'), 'ping');
    socket.destroy();
  } finally {
    s.close();
  }
});

test('socks5: туннель с логином/паролем', async () => {
  const s = await startSocksServer({ requireAuth: true });
  try {
    const url = s.url.replace('socks5://', 'socks5h://user:pass@');
    const socket = await proxy.createTunnel(url, '127.0.0.1', s.targetPort);
    socket.resume();
    assert.strictEqual(await echo(socket, 'hi'), 'hi');
    socket.destroy();
  } finally {
    s.close();
  }
});

test('socks5: отказ прокси (код ответа) приводится к ошибке', async () => {
  const s = await startSocksServer({ replyCode: 0x05 });
  try {
    await assert.rejects(() => proxy.createTunnel(s.url, '127.0.0.1', s.targetPort), /код 5: соединение отклонено/);
  } finally {
    s.close();
  }
});

test('socks5: прокси не принимает логин/пароль', async () => {
  const s = await startSocksServer({ requireAuth: false });
  try {
    // клиент с логином, прокси без авторизации: прокси выберет метод 0x00
    const url = s.url.replace('socks5://', 'socks5://user:pass@');
    await assert.rejects(() => proxy.createTunnel(url, '127.0.0.1', s.targetPort), /не запросил логин/);
  } finally {
    s.close();
  }
});

test('socks5h: SRV не резолвится локально (DNS у прокси)', async () => {
  const targets = await proxy.resolveTarget('mc.example.net', 25565, true);
  assert.deepStrictEqual(targets, { host: 'mc.example.net', port: 25565 });
});
