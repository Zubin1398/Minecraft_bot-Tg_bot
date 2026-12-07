// Защита от повторов: элементы, где работает выбор режима (seg), не должны ломать вкладки.
const fs = require('fs');

const app = fs.readFileSync('gui/app.js', 'utf8');
const html = fs.readFileSync('gui/index.html', 'utf8');

const problems = [];

// 1) $() возвращает один элемент; .forEach/.map/.filter у него нет
app.split(/\r?\n/).forEach((line, i) => {
  // $$ — это querySelectorAll (список), $(...) — один элемент и массивных методов не имеет
  if (/(?<!\$)\$\('[^']*'\)\.(forEach|map|filter|find|reduce|some|every)\(/.test(line)) {
    problems.push(`строка ${i + 1}: $() с методом массива -> ${line.trim()}`);
  }
});

// 2) все id, к которым обращаются обработчики, должны быть в разметке
const ids = [...app.matchAll(/\$\('#([a-zA-Z0-9]+)'\)/g)].map((m) => m[1]);
for (const id of new Set(ids)) {
  if (!html.includes(`id="${id}"`)) problems.push(`нет элемента #${id} в index.html`);
}

// 3) .seg-кнопки существуют, если на них навешиваются обработчики
if (app.includes(".seg')") && !html.includes('class="seg')) {
  problems.push('.seg-кнопок нет в разметке, а обработчик навешивается');
}

// 4) overlay-элементы: [hidden] обязан побеждать любой display из CSS -
// иначе .lightbox с display:flex перекрывает весь экран и клики не проходят
const cssFiles = ['gui/style.css', 'gui/bot/bot.css'];
for (const f of cssFiles) {
  const css = fs.readFileSync(f, 'utf8');
  if (/display:\s*flex/.test(css) && !css.includes('[hidden] { display: none !important; }')) {
    problems.push(`${f}: нужно правило [hidden] { display: none !important; } (есть display:flex)`);
  }
}

// 4) вкладка «Бот» должна иметь контейнер и пункт меню
for (const [what, needle] of [['вкладка #tab-bot', 'id="tab-bot"'], ['пункт меню Бот', 'data-tab="bot"'], ['iframe бота', 'id="botFrame"']]) {
  if (!html.includes(needle)) problems.push(`нет ${what}`);
}

// 5) вкладка «Бот» (отдельная страница) содержит окно карты в руке
const botHtml = fs.readFileSync('gui/bot/bot.html', 'utf8');
if (!botHtml.includes('id="mapCanvas"')) problems.push('в gui/bot/bot.html нет окна карты (#mapCanvas)');
if (!botHtml.includes('id="mapCard"')) problems.push('в gui/bot/bot.html нет карточки карты (#mapCard)');

// 6) все id, к которым обращается bot.js, должны быть в bot.html (иначе страница ломается на загрузке)
const botJs = fs.readFileSync('gui/bot/bot.js', 'utf8');
const usedIds = [...botJs.matchAll(/\$\('#([a-zA-Z0-9]+)'\)/g)].map((m) => m[1]);
for (const id of new Set(usedIds)) {
  if (!botHtml.includes('id="' + id + '"')) problems.push('bot.js обращается к #' + id + ', а в gui/bot/bot.html его нет');
}

if (problems.length) {
  console.log('ПРОБЛЕМЫ:\n' + problems.join('\n'));
  process.exit(1);
}
console.log('интерфейс пульта: проверки пройдены');
