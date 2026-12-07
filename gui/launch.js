'use strict';
// Пульт: поднимает локальный мост, открывает окно приложения, при выходе останавливает бота.
//   node gui/launch.js            открыть окно (Edge/Chrome в режиме --app)
//   node gui/launch.js --browser  открыть в обычном браузере
//   node gui/launch.js --serve    только мост, без окна (для ручной отладки)

const path = require('path');
const os = require('os');
const fs = require('fs');
const { spawn } = require('child_process');
const bridge = require('./bridge');
const { windowArgs, rememberWindow, readSavedWindow, windowRectByTitle, writeSavedWindow } = require('./window');

const args = process.argv.slice(2);

function findChromium() {
  const candidates = [
    path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
  ];
  return candidates.find((p) => p && fs.existsSync(p)) || null;
}

// pid процесса Edge, который держит окно пульта (в режиме --app это дочерний процесс)
function findWindowPid(titlePart) {
  try {
    const out = require('child_process').execFileSync('powershell', ['-NoProfile', '-Command',
      `Get-Process | Where-Object { $_.MainWindowTitle -like '*${titlePart}*' -and $_.MainWindowHandle -ne 0 } | Select-Object -First 1 -ExpandProperty Id`],
    { encoding: 'utf8', timeout: 4000, windowsHide: true }).trim();
    const pid = Number(out);
    return Number.isFinite(pid) && pid > 0 ? pid : 0;
  } catch (e) {
    return 0;
  }
}

function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return false;
  }
}

// Масштаб Windows (1.25 при 125%, 1.5 при 150%). На нём Edge увеличивает --window-size.
function displayScale() {
  try {
    const ps = 'Add-Type -TypeDefinition @\'\nusing System; using System.Runtime.InteropServices;\npublic class D { [DllImport("user32.dll")] public static extern uint GetDpiForSystem(); }\n\'@; [D]::GetDpiForSystem() / 96';
    const out = Number(require('child_process').execFileSync('powershell', ['-NoProfile', '-Command', ps], { encoding: 'utf8', timeout: 4000, windowsHide: true }).trim());
    if (Number.isFinite(out) && out >= 1 && out <= 4) return out;
  } catch (e) {
    // не узнали масштаб - считаем 100%
  }
  return 1;
}

function openWindow(url) {
  const exe = findChromium();
  if (!exe) {
    spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' }).unref();
    return null;
  }
  const profile = path.join(os.tmpdir(), 'mc-tg-mtgui-v2');
  const saved = readSavedWindow();
  // Edge умножает на масштаб DPI и размер, и позицию: переводим оба в DIP (делим на масштаб).
  const scale = displayScale();
  const dipSaved = saved ? { width: Math.round(saved.width / scale), height: Math.round(saved.height / scale), x: Math.round(saved.x / scale), y: Math.round(saved.y / scale) } : null;
  const proc = spawn(exe, [
    `--app=${url}`,
    `--user-data-dir=${profile}`,
    ...windowArgs(dipSaved),
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-features=msEdgeSidebarV2,msEdgeSigninPromo',
  ], { stdio: 'ignore' });
  // окно в режиме --app живёт в дочернем процессе Edge: следим за его геометрией,
  // сохраняем при каждом изменении и в момент закрытия
  return { proc, watch: rememberWindow(proc) };
}

// Один пульт на машине: если мост с прошлого запуска ещё жив, он держит бота,
// и его надо погасить - иначе два пульта будут спорить за лог и за бота.
const PID_FILE = path.join(__dirname, '.ipc', 'launch.pid');

async function killStaleBridge() {
  if (process.platform !== 'win32') return;
  let pid = 0;
  try {
    pid = Number(fs.readFileSync(PID_FILE, 'utf8').trim());
  } catch (e) {
    return; // прошлого запуска нет
  }
  if (!pid || pid === process.pid) return;
  try {
    process.kill(pid, 0); // процесс жив?
  } catch (e) {
    return; // уже завершился
  }
  const { spawnSync } = require('child_process');
  const res = spawnSync('powershell', ['-NoProfile', '-Command', `Stop-Process -Id ${pid} -Force -ErrorAction SilentlyContinue`], {
    timeout: 5000, windowsHide: true, encoding: 'utf8',
  });
  if (process.env.GUI_DEBUG) console.log('kill stale', pid, 'status', res.status, 'err', (res.stderr || '').trim());
  // дать старой сессии дописать и закрыть файлы
  await new Promise((r) => setTimeout(r, 400));
}

async function boot() {
  // старт пульта: гасим бота от прошлой сессии, закрываем старый пульт (если жив),
  // только потом чистим логи и открываем окно
  await bridge.stopBot();
  await killStaleBridge();
  bridge.clearLogs();
  // порт слушаем последним: если мост с прошлого запуска не успел закрыться - понятная ошибка
  await new Promise((resolve, reject) => {
    bridge.server.once('error', reject);
    bridge.server.listen(bridge.PORT, '127.0.0.1', resolve);
  });
  try { fs.writeFileSync(PID_FILE, String(process.pid)); } catch (e) { /* ignore */ }
  const url = `http://127.0.0.1:${bridge.PORT}/`;
  console.log(`mc-tg-bot GUI: ${url}`);
  if (args.includes('--browser')) {
    spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' }).unref();
    return;
  }
  const opened = openWindow(url);
  if (!opened) return;
  const { proc, watch } = opened;

  // окно закрыли: последняя геометрия уже в window.json (следит rememberWindow),
  // гасим бота и выходим - пульт без окна не нужен
  let closing = false;
  let windowPid = 0;
  const bye = async () => {
    if (closing) return;
    closing = true;
    // последние известные размер и положение - в файл, теперь точно
    const last = watch && watch.read();
    if (last) writeSavedWindow(last);
    try { await bridge.stopBot(); } catch (e) { /* ignore */ }
    process.exit(0);
  };

  // окно ещё грузится: даём ему появиться (у процесса Edge), потом следим за закрытием
  const windowWatch = setInterval(() => {
    if (!windowPid) {
      windowPid = findWindowPid('mc-tg-bot');
      return;
    }
    if (!processAlive(windowPid)) {
      bye();
    }
  }, 1500);
  if (windowWatch.unref) windowWatch.unref();

  proc.on('exit', () => {
    // лончер Edge завершился; окно может жить дальше - решает опрос выше
  });
  process.on('SIGINT', bye);
  process.on('SIGTERM', bye);
}

boot().catch((e) => {
  console.error('mc-tg-bot GUI не запустился:', e.message);
  process.exit(1);
});
