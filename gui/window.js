'use strict';
// Окно пульта запоминает размер и позицию между запусками в gui/.ipc/window.json.
//
// Edge в режиме --app форкается: spawn() отдаёт короткоживущий процесс-лаунчер, а окно
// принадлежит дочернему. Поэтому окно ищем по заголовку (MainWindowTitle), а не по pid.

const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const WIN_FILE = path.join(__dirname, '.ipc', 'window.json');
const DEFAULT_WINDOW = { width: 1180, height: 800 };
const MIN = { width: 700, height: 480 };

function readSavedWindow(file = WIN_FILE) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!data) return null;
    if (!(data.width >= MIN.width && data.height >= MIN.height)) return null;
    if (!Number.isFinite(data.x) || !Number.isFinite(data.y)) return null;
    return { width: Math.round(data.width), height: Math.round(data.height), x: Math.round(data.x), y: Math.round(data.y) };
  } catch (e) {
    return null;
  }
}

function writeSavedWindow(rect, file = WIN_FILE) {
  if (!rect) return false;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(rect) + '\n');
    return true;
  } catch (e) {
    return false;
  }
}

// Аргументы Edge: прошлые размер и позиция, если они есть, иначе значения по умолчанию
function windowArgs(saved, defaults = DEFAULT_WINDOW) {
  const ok = saved && saved.width >= MIN.width && saved.height >= MIN.height;
  const rect = ok ? saved : defaults;
  const args = [`--window-size=${Math.round(rect.width)},${Math.round(rect.height)}`];
  if (ok && Number.isFinite(saved.x) && Number.isFinite(saved.y)) {
    args.push(`--window-position=${Math.round(saved.x)},${Math.round(saved.y)}`);
  }
  return args;
}

// Геометрия главного окна процесса (по заголовку): процесс Edge держит окно в дочернем pid
function windowRectByTitle(titlePart = 'mc-tg-bot') {
  const ps = [
    // окно пульта ищем среди процессов Edge с нашим профилем: там --app и заголовок mc-tg-bot
    "$process = Get-CimInstance Win32_Process -Filter \"name='msedge.exe'\" -ErrorAction SilentlyContinue | ForEach-Object {",
    '  $hp = Get-Process -Id $_.ProcessId -ErrorAction SilentlyContinue;',
    "  if ($hp -and $hp.MainWindowHandle -ne 0 -and $hp.MainWindowTitle -like '*" + titlePart + "*') { $hp }",
    '} | Select-Object -First 1',
    'if (-not $process) { return }',
    "Add-Type -TypeDefinition @'",
    'using System; using System.Runtime.InteropServices;',
    'public class W { [StructLayout(LayoutKind.Sequential)] public struct R { public int l, t, r, b; }',
    '  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, ref R r);',
    '  public static string Get(IntPtr h) { R r = new R(); if (!GetWindowRect(h, ref r)) return "";',
    '    return (r.r - r.l) + " " + (r.b - r.t) + " " + r.l + " " + r.t; } }',
    "'@",
    '[W]::Get($process.MainWindowHandle)',
  ].join('\n');
  try {
    const out = execFileSync('powershell', ['-NoProfile', '-Command', ps], {
      encoding: 'utf8', timeout: 5000, windowsHide: true,
    }).trim().split(/\s+/).map(Number);
    if (out.length !== 4 || !out.every((n) => Number.isFinite(n))) return null;
    const [width, height, x, y] = out;
    if (width < MIN.width || height < MIN.height) return null;
    return { width, height, x, y };
  } catch (e) {
    return null;
  }
}

// Закрыл окно - запоминаем. Write-Through .bat убивает пульт сразу после закрытия окна,
// поэтому сохраняем ещё и по опросу раз в пару секунд, пока окно живо.
function rememberWindow(win, titlePart = 'mc-tg-bot') {
  let last = null;
  let stopped = false;
  const remember = () => {
    if (stopped) return;
    const rect = windowRectByTitle(titlePart);
    if (rect) {
      last = rect;
      writeSavedWindow(rect);
    }
  };

  if (win && typeof win.once === 'function') {
    win.once('exit', () => {
      // окно исчезло: последнее состояние уже в файле, выходим из цикла
      stopped = true;
      clearInterval(timer);
      remember();
    });
  }

  const timer = setInterval(() => {
    const rect = windowRectByTitle(titlePart);
    if (!rect) {
      // окно закрыли раньше, чем сработал 'exit'
      stopped = true;
      clearInterval(timer);
      return;
    }
    if (!last || rect.width !== last.width || rect.height !== last.height || rect.x !== last.x || rect.y !== last.y) {
      last = rect;
      writeSavedWindow(rect);
    }
  }, 2000);
  if (timer.unref) timer.unref();

  return { read: () => last };
}

module.exports = { WIN_FILE, DEFAULT_WINDOW, MIN, readSavedWindow, writeSavedWindow, windowArgs, windowRectByTitle, rememberWindow };
