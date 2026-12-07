@echo off
chcp 65001 >nul
setlocal
rem Запуск пульта mc-tg-bot: одно окно, без консоли.
rem Требуется Node.js 20+. Всё остальное ставится при первом запуске.
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js не найден. Установи Node.js LTS: https://nodejs.org
  pause
  exit /b 1
)

if not exist "node_modules" (
  echo Первый запуск: устанавливаю зависимости...
  call npm install --omit=dev
  if errorlevel 1 (
    echo npm install не удался.
    pause
    exit /b 1
  )
)

if not exist "config.json" (
  if exist "config.example.json" copy /y "config.example.json" "config.json" >nul
)

if not exist "logs" mkdir "logs" 2>nul

rem абсолютный путь к node.exe: служебные процессы PowerShell не видят PATH целиком
set "NODE_EXE=%ProgramFiles%\nodejs\node.exe"
if exist "%NODE_EXE%" goto run
for %%i in (node.exe) do set "NODE_EXE=%%~$PATH:i"

:run
rem Start-Process запускает пульт скрыто и сразу завершается.
rem Пульт живёт дольше консоли: закрыл окно - пульт остановился сам.
powershell -NoProfile -WindowStyle Hidden -Command "Start-Process -FilePath '%NODE_EXE%' -ArgumentList 'gui/launch.js' -WorkingDirectory '%CD%' -WindowStyle Hidden -RedirectStandardOutput 'logs/gui.log' -RedirectStandardError 'logs/gui.err.log'"

exit /b 0
