# Первый запуск из релиза

1. Скачайте папку целиком (или клонируйте репозиторий).
2. Скопируйте `config.example.json` в `config.json` и заполните:
   - `telegram.token` - токен от @BotFather;
   - `telegram.owners` - ваш Telegram id;
   - `minecraft.host`, `nick`, `password`.
3. Установите зависимости: `npm install`
4. Запустите:
   - `gui.bat` - пульт (GUI) и бот из него;
   - или `npm start` - бот без GUI в консоли.
5. Проверка: `npm test`

Полная документация - в README.md.
