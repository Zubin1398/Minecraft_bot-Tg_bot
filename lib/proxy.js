'use strict';
// Подключение к серверу Minecraft через HTTP/HTTPS-прокси (метод CONNECT) или SOCKS5.
// Форматы:
//   http://host:port | http://user:pass@host:port | https://...   (CONNECT, TLS до прокси)
//   socks5://host:port | socks5h://user:pass@host:port            (RFC 1928 + RFC 1929)

const net = require('net');
const tls = require('tls');
const dns = require('dns');
const socks5 = require('./socks5');

const HANDSHAKE_TIMEOUT_MS = 15000;

function schemeOf(text) {
  return (/^([a-z0-9+.-]+):\/\//i.exec(text) || [])[1] || 'http';
}

function parseProxyUrl(url) {
  const text = String(url || '').trim();
  if (!text) throw new Error('адрес прокси пустой');
  const scheme = schemeOf(text).toLowerCase();
  let u;
  try {
    u = new URL(text.includes('://') ? text : `http://${text}`);
  } catch (e) {
    throw new Error(`не разобрать адрес прокси: ${text}`);
  }
  const protocols = { http: 'http:', https: 'https:', socks5: 'socks5:', socks5h: 'socks5h:' };
  if (!protocols[scheme]) {
    throw new Error(`прокси ${scheme}:// не поддерживается: нужен http://, https://, socks5:// или socks5h://`);
  }
  if (!u.hostname) throw new Error(`в адресе прокси нет хоста: ${text}`);
  const isSocks = scheme.startsWith('socks');
  const port = Number(u.port || (isSocks ? 1080 : scheme === 'https' ? 443 : 8080));
  if (!Number.isInteger(port) || port <= 0) throw new Error(`некорректный порт прокси: ${text}`);
  let auth = null;
  if (u.username) {
    auth = `${decodeURIComponent(u.username)}:${decodeURIComponent(u.password || '')}`;
  }
  return { kind: isSocks ? 'socks5' : 'http', protocol: protocols[scheme], host: u.hostname, port, auth };
}

// Читает HTTP-заголовки ответа прокси, возвращает остаток байт после \r\n\r\n
function readHead(socket) {
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0);
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`прокси не ответил за ${HANDSHAKE_TIMEOUT_MS} мс`));
    }, HANDSHAKE_TIMEOUT_MS);

    function cleanup() {
      clearTimeout(timer);
      socket.removeListener('data', onData);
      socket.removeListener('error', onError);
      socket.removeListener('close', onClose);
    }
    function onData(chunk) {
      buffer = Buffer.concat([buffer, chunk]);
      const end = buffer.indexOf('\r\n\r\n');
      if (end === -1) {
        if (buffer.length > 32 * 1024) {
          cleanup();
          reject(new Error('ответ прокси слишком длинный'));
        }
        return;
      }
      cleanup();
      const head = buffer.subarray(0, end).toString('latin1');
      const statusLine = head.split('\r\n')[0];
      const match = /^HTTP\/1\.[01]\s+(\d{3})\s*(.*)$/.exec(statusLine);
      if (!match) {
        reject(new Error(`прокси вернул непонятный ответ: ${statusLine}`));
        return;
      }
      resolve({ statusCode: Number(match[1]), reason: match[2], rest: buffer.subarray(end + 4) });
    }
    function onError(e) {
      cleanup();
      reject(e);
    }
    function onClose() {
      cleanup();
      reject(new Error('прокси закрыл соединение до ответа'));
    }

    socket.on('data', onData);
    socket.once('error', onError);
    socket.once('close', onClose);
  });
}

async function httpTunnel(proxy, host, port) {
  const socket = proxy.protocol === 'https:'
    ? tls.connect({ host: proxy.host, port: proxy.port, servername: proxy.host })
    : net.connect({ host: proxy.host, port: proxy.port });
  socket.setNoDelay(true);

  await new Promise((resolve, reject) => {
    const event = proxy.protocol === 'https:' ? 'secureConnect' : 'connect';
    const onOk = () => { socket.removeListener('error', onErr); resolve(); };
    const onErr = (e) => { socket.removeListener(event, onOk); reject(e); };
    socket.once(event, onOk);
    socket.once('error', onErr);
  });

  const authorization = proxy.auth
    ? `Proxy-Authorization: Basic ${Buffer.from(proxy.auth).toString('base64')}\r\n`
    : '';
  socket.write(
    `CONNECT ${host}:${port} HTTP/1.1\r\n` +
    `Host: ${host}:${port}\r\n` +
    'Proxy-Connection: Keep-Alive\r\n' +
    authorization +
    '\r\n',
  );

  const response = await readHead(socket);
  if (response.statusCode !== 200) {
    socket.destroy();
    throw new Error(`прокси ответил ${response.statusCode}${response.reason ? ` ${response.reason}` : ''}`);
  }
  if (response.rest.length) socket.unshift(response.rest);
  return socket;
}

// Туннель до host:port через прокси (HTTP CONNECT или SOCKS5). Возвращает сокет.
async function createTunnel(proxyUrl, host, port) {
  const proxy = parseProxyUrl(proxyUrl);
  if (proxy.kind === 'socks5') {
    const [user, pass] = proxy.auth ? proxy.auth.split(':') : [undefined, undefined];
    return socks5.socksConnect({
      host: proxy.host,
      port: proxy.port,
      user,
      pass,
      targetHost: host,
      targetPort: port,
    });
  }
  return httpTunnel(proxy, host, port);
}

// SRV как в стандартном minecraft-protocol: _minecraft._tcp.<host>.
// Для socks5:// имя сервера резолвит локально клиент, для socks5h:// — прокси.
async function resolveTarget(host, port, dnsRemote = false) {
  if (dnsRemote || port !== 25565 || net.isIP(host) !== 0 || host === 'localhost') {
    return { host, port };
  }
  try {
    const records = await dns.promises.resolveSrv(`_minecraft._tcp.${host}`);
    if (records && records.length) {
      const best = records.slice().sort((a, b) => a.priority - b.priority)[0];
      return { host: best.name, port: best.port };
    }
  } catch (e) {
    // SRV нет — подключаемся напрямую
  }
  return { host, port };
}

// options.connect для minecraft-protocol: подменяем сокет на туннель
function makeConnect({ host, port, proxyUrl }) {
  const remoteDns = schemeOf(String(proxyUrl || '')).toLowerCase() === 'socks5h';
  return (client) => {
    resolveTarget(host, port, remoteDns)
      .then((target) => createTunnel(proxyUrl, target.host, target.port))
      .then((socket) => {
        client.setSocket(socket);
        // сокет уже подключён, событие 'connect' само не придёт
        client.emit('connect');
      })
      .catch((e) => {
        if (client.listenerCount('error') > 0) client.emit('error', e);
        else console.error('proxy error:', e.message);
      });
  };
}

module.exports = { parseProxyUrl, createTunnel, resolveTarget, makeConnect, readHead };
