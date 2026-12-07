'use strict';
// SOCKS5 (RFC 1928 + RFC 1929 для логина/пароля) поверх net.
// Отдельный модуль: пакет socks не тянем — нужны только CONNECT и понятные ошибки.

const net = require('net');

const REPLY_CODES = {
  0x01: 'общий сбой прокси',
  0x02: 'соединение запрещено правилами прокси',
  0x03: 'сеть недоступна',
  0x04: 'хост недоступен',
  0x05: 'соединение отклонено хостом',
  0x06: 'время ожидания истекло',
  0x07: 'команда не поддерживается',
  0x08: 'тип адреса не поддерживается',
};

const STEP_TIMEOUT_MS = 15000;

function buildGreeting(withAuth) {
  // VER(5) NMETHODS, METHODS: 0 = без авторизации, 2 = логин/пароль
  return withAuth ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00]);
}

function buildUserPass(user, pass) {
  const u = Buffer.from(user, 'utf8');
  const p = Buffer.from(pass, 'utf8');
  if (u.length > 255) throw new Error('SOCKS5: логин длиннее 255 байт');
  if (p.length > 255) throw new Error('SOCKS5: пароль длиннее 255 байт');
  return Buffer.concat([Buffer.from([0x01, u.length]), u, Buffer.from([p.length]), p]);
}

// ATYP: 1 = IPv4, 3 = домен, 4 = IPv6; PORT по сети
function buildConnect(host, port) {
  const portBuf = Buffer.alloc(2);
  portBuf.writeUInt16BE(port, 0);
  const ip = net.isIP(host);
  if (ip === 4) {
    const parts = host.split('.').map(Number);
    return Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x01]), Buffer.from(parts), portBuf]);
  }
  if (ip === 6) {
    const groups = expandIPv6(host);
    const bytes = Buffer.alloc(16);
    groups.forEach((g, i) => bytes.writeUInt16BE(g, i * 2));
    return Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x04]), bytes, portBuf]);
  }
  const name = Buffer.from(host, 'utf8');
  if (name.length > 255) throw new Error('SOCKS5: имя хоста длиннее 255 байт');
  return Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x03, name.length]), name, portBuf]);
}

// '::1', '2001:db8::1' -> 8 групп по 16 бит
function expandIPv6(host) {
  const text = host.toLowerCase();
  const [head, tail] = text.includes('::') ? text.split('::') : [text, null];
  const left = head ? head.split(':').filter(Boolean) : [];
  const right = tail ? tail.split(':').filter(Boolean) : [];
  const fill = 8 - left.length - right.length;
  return [...left, ...Array(Math.max(0, fill)).fill('0'), ...right].map(g => parseInt(g, 16));
}

const wait = (ms) => new Promise(r => setTimeout(r, ms));

// Читает ровно n байт. Сокет держим в паузе и берём данные сами: pause()/resume()
// внутри слушателя 'data' переотдаёт поток этому же слушателю и зацикливает его.
async function readExactly(socket, n) {
  const deadline = Date.now() + STEP_TIMEOUT_MS;
  socket.pause();
  const parts = [];
  let size = 0;
  while (size < n) {
    const chunk = socket.read();
    if (chunk) {
      parts.push(chunk);
      size += chunk.length;
      continue;
    }
    if (socket.destroyed || socket.readableEnded) throw new Error('SOCKS5: прокси закрыл соединение');
    if (Date.now() > deadline) throw new Error(`SOCKS5: нет ответа за ${STEP_TIMEOUT_MS} мс`);
    await wait(5);
  }
  const all = parts.length === 1 ? parts[0] : Buffer.concat(parts);
  if (all.length > n) socket.unshift(all.subarray(n));
  return all.subarray(0, n);
}

// Разбор ответа на приветствие: либо разочарование 0xFF, либо выбранный метод
async function negotiate(socket, offered) {
  const first = await readExactly(socket, 2);
  if (first[0] !== 0x05) throw new Error(`SOCKS5: неверная версия в ответе: ${first[0]}`);
  const method = first[1];
  if (method === 0xff) throw new Error('SOCKS5: прокси не предложил подходящий способ авторизации');
  if (offered && method !== 0x02) throw new Error('SOCKS5: прокси не запросил логин/пароль, хотя они заданы');
  if (!offered && method !== 0x00) throw new Error(`SOCKS5: прокси выбрал неподдерживаемый метод ${method}`);
  return { method };
}

// Ответ на CONNECT: VER REP RSV ATYP BND.ADDR BND.PORT
async function readConnectReply(socket) {
  const head = await readExactly(socket, 4);
  if (head[0] !== 0x05) throw new Error(`SOCKS5: неверная версия в ответе: ${head[0]}`);
  const code = head[1];
  const atyp = head[3];
  let addrLen;
  if (atyp === 0x01) addrLen = 4;
  else if (atyp === 0x04) addrLen = 16;
  else if (atyp === 0x03) {
    const len = await readExactly(socket, 1);
    addrLen = len[0];
  } else {
    throw new Error(`SOCKS5: неизвестный тип адреса в ответе: ${atyp}`);
  }
  if (addrLen) await readExactly(socket, addrLen);
  await readExactly(socket, 2);
  if (code !== 0x00) {
    throw new Error(`SOCKS5: прокси отказал (код ${code}${REPLY_CODES[code] ? `: ${REPLY_CODES[code]}` : ''})`);
  }
}

// Полное рукопожатие SOCKS5. Возвращает сокет в паузе: читать его будет владелец.
async function socksConnect({ host: proxyHost, port: proxyPort, user, pass, targetHost, targetPort }) {
  const socket = net.connect({ host: proxyHost, port: proxyPort });
  socket.setNoDelay(true);
  try {
    await new Promise((resolve, reject) => {
      const onOk = () => { socket.removeListener('error', onErr); resolve(); };
      const onErr = (e) => { socket.removeListener('connect', onOk); reject(e); };
      socket.once('connect', onOk);
      socket.once('error', onErr);
    });

    // 1. приветствие
    socket.write(buildGreeting(!!user));
    const { method } = await negotiate(socket, !!user);

    // 2. логин/пароль
    if (method === 0x02) {
      socket.write(buildUserPass(user, pass || ''));
      const auth = await readExactly(socket, 2);
      if (auth[1] !== 0x00) throw new Error('SOCKS5: прокси не принял логин/пароль');
    }

    // 3. CONNECT
    socket.write(buildConnect(targetHost, targetPort));
    await readConnectReply(socket);

    socket.pause();
    return socket;
  } catch (e) {
    socket.destroy();
    throw e;
  }
}

module.exports = { socksConnect, buildGreeting, buildUserPass, buildConnect, readConnectReply, readExactly, negotiate, expandIPv6, REPLY_CODES };
