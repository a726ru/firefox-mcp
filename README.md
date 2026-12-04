# MCP Browser Bridge (`firefox-mcp`)

Локальный MCP-сервер + расширение для Firefox, которые позволяют **любому ИИ-клиенту с поддержкой Model Context Protocol** (Antigravity, Claude Desktop, Claude Code, Cursor, Windsurf и др.) читать страницы, отлаживать сеть/консоль и управлять браузером Firefox.

## Архитектура

```text
[ИИ-клиент (MCP)] <--(stdio)--> [server/index.js] <--(WebSocket ws://127.0.0.1:8765)--> [MCP Browser Bridge (Firefox)]
```

* Расширение в Firefox запускается как клиент и каждые 2.5 секунды пробует подключиться к `ws://127.0.0.1:8765`.
* Локальный сервер `server/index.js` автоматически запускается вашим ИИ-клиентом при старте сессии.
* При желании управлять браузером на другом ПК используйте обратный SSH-туннель (`ssh -N -R 8765:127.0.0.1:8765 user@other-pc`).

## Выключатель (v1.6.1)

В меню расширения сверху — «Включено». Выключено: расширение не подключается ни к локальному, ни к удалённому серверу,
не переподключается и ничего не открывает; значок без надписи. Расширение — не VPN и не прокси: страницы открываются
через обычный интернет этого компьютера, адрес (IP) не меняется.

## Удалённый режим (v1.6): сервер на VPS, браузер на любом ПК

```text
[cardmp и скрипты на VPS] --HTTP 127.0.0.1:8766, API-токен--> [server/remote.js] <--wss://cardmp.ru/fxbridge/ws, токен расширения-- [Firefox на ПК]
```

* Расширение само подключается к серверу (исходящее соединение — роутер и NAT не мешают) и первым сообщением
  присылает токен. Без верного токена — отказ, настоящее подключение не вытесняется.
* HTTP API (`GET /status`, `POST /action {action, params, timeoutMs}`) слушает только 127.0.0.1 и требует API-токен.
  Cookies, storage, история, закладки, загрузки, поиск по браузеру и загрузка файлов с ПК через API закрыты.
* В удалённом режиме кабинеты продавцов WB / Ozon / Маркета / Авито закрыты всегда; список «Разрешённые сайты»
  ограничивает браузер нужными сайтами (например, `wildberries.ru, 1688.com, taobao.com`).
* Используйте **отдельный профиль Firefox** с отдельными аккаунтами (покупатель WB, 1688) — не кабинет продавца.

**Установка на VPS** (root, один раз; повторный запуск обновляет код и сохраняет токены):

```bash
git clone https://github.com/a726ru/firefox-mcp.git /tmp/firefox-mcp && cd /tmp/firefox-mcp && sudo bash deploy/install-vps.sh
```

Скрипт создаёт пользователя `fxbridge`, ставит код в `/opt/fxbridge`, пишет `/etc/fxbridge.env` со случайными токенами,
включает службу `fxbridge`, добавляет `include /etc/nginx/snippets/fxbridge.conf;` в сайт (с проверкой `nginx -t` и
откатом) и печатает адрес и токен для расширения. **На ПК:** меню расширения → «Удалённый сервер» → адрес
`wss://cardmp.ru/fxbridge/ws`, токен, название ПК, разрешённые сайты → «Сохранить и подключить».

## Возможности (45 MCP-инструментов)

### Вкладки, окна и навигация
* `list_tabs`, `switch_tab`, `open_tab`, `close_tab`
* `list_windows`, `resize_window` (`normal`, `minimized`, `maximized`, `fullscreen`)
* `navigate`, `go_back`, `go_forward`, `reload` (с опцией `bypassCache`)

### Чтение DOM, Ref-снапшоты и пакетные сценарии
* `get_page_snapshot` — компактный Accessibility/Ref-снимок видимых заголовков и интерактивных элементов (`[e12] button "Отправить"`) с пагинацией (`offset`, `limit`); короткие ссылки `e12` / `@e12` работают напрямую в `click_element`, `fill_input`, `hover_element`, `select_option`, `highlight_element`
* `get_page_content` — текст или чистый Markdown (`format: "markdown"`), метаданные и интерактивные элементы
* `get_page_html` — `outerHTML` / `innerHTML` документа или конкретного элемента
* `find_elements` — поиск по CSS-селектору, тексту и/или ARIA-роли с координатами (`rect`)
* `wait_for_selector` — ожидание состояния элемента (`visible`, `hidden`, `attached`)
* `browser_scenario` — пакетное выполнение цепочки шагов (`navigate`, `click`, `fill`, `select`, `press_key`, `scroll`, `wait`, `extract_markdown`, `extract_js`) за один вызов, включая фоновый режим (`background: true`)

### Взаимодействие со страницей
* `click_element`, `click_at` (включая `left`/`middle`/`right` и двойной клик)
* `hover_element`, `fill_input`, `select_option`, `press_key` (с модификаторами)
* `scroll_page` (`up`, `down`, `top`, `bottom` или по селектору)
* `drag_and_drop` — перетаскивание (`sourceSelector` → `targetSelector`)
* `upload_file` — загрузка локального файла с диска в `<input type="file">`
* `execute_js` — выполнение JS в контексте страницы (отключается в меню расширения)

### Поведенческий режим, визуализация и озвучка
* `set_human_mode` — включение/выключение «человеческого» поведения (`enabled`) и подсветки курсора (`showCursor`):
  * движение курсора по кубической кривой Безье со случайным смещением точки клика;
  * посимвольный ввод текста с неравномерными паузами;
  * плавная прокрутка (`behavior: "smooth"`);
  * визуальный курсор и ripple-анимация клика.
* `highlight_element` — «указка учителя»: прокрутка к элементу, светящаяся рамка с подписью и обводка курсором по периметру
* `speak` — озвучка текста через локальный нейросетевой Silero TTS (с экранными субтитрами `showCaption`)
* `play_tour` — предгенерация всех аудиодорожек и плавный голосовой тур по элементам страницы без пауз

### Скриншоты, сеть и анализ JS
* `take_screenshot` — PNG-скриншот видимой области, всей страницы (`fullPage: true`) или элемента (`selector`)
* `get_console_logs` — чтение логов консоли и необработанных ошибок страницы
* `get_network_requests` — сетевые запросы с фильтрами (`tabId`, `urlFilter`, `typeFilter`), заголовками (`includeHeaders`), телами запросов и XHR/fetch-ответов (`includeBodies`) и экспортом в файл (`saveToFile`)
* `list_scripts`, `search_scripts` — список загруженных `<script>` на странице и поиск по их коду

### Приватность, поиск, Cookies, Storage, история и загрузки
* Встроенное маскирование секретов (`maskSecrets`: пароли/OTP и паттерны `sk-…`, `Bearer …`, `JWT`) и чёрный список доменов (`blockedDomains` — банки, почта, Госуслуги)
* `search_browser` — единый поиск сразу по открытым вкладкам (включая текст страниц), истории и закладкам
* `get_cookies`, `set_cookie`, `delete_cookie`
* `get_storage`, `set_storage`, `delete_storage` (`localStorage` / `sessionStorage`)
* `get_history`, `get_bookmarks`
* `get_downloads`, `download_url`

---

## Быстрый старт на Ubuntu Linux

### 1. Клонирование и установка

Требуется **Node.js 18+**.

```bash
git clone https://github.com/a726ru/firefox-mcp.git
cd firefox-mcp
chmod +x install.sh
./install.sh
```

Скрипт установит зависимости, соберёт `dist/firefox-mcp.xpi` (если установлен `zip`) и выведет готовый JSON-конфиг.

### 2. Подключение к ИИ-клиенту (MCP)

Добавьте блок в настройки вашего MCP-клиента (Antigravity, Cursor, Claude Desktop и т.д.):

```json
{
  "mcpServers": {
    "firefox": {
      "command": "node",
      "args": ["/ПОЛНЫЙ/ПУТЬ/ДО/firefox-mcp/server/index.js"]
    }
  }
}
```

Для смены порта WebSocket (по умолчанию `8765`):

```json
{
  "mcpServers": {
    "firefox": {
      "command": "node",
      "args": ["/ПОЛНЫЙ/ПУТЬ/ДО/firefox-mcp/server/index.js", "--port", "8766"]
    }
  }
}
```

### 3. Установка расширения в Firefox

* **Постоянная установка в обычный Firefox (рекомендуется):**
  1. Подпишите `dist/firefox-mcp.xpi` на [Mozilla Add-ons Developer Hub](https://addons.mozilla.org/developers/addon/submit/distribution) как **Unlisted (личное распространение)**.
  2. Откройте или перетащите подписанный `.xpi` в окно Firefox → **«Добавить»**. Расширение будет запускаться автоматически при каждом старте браузера.
* **Временная установка (для разработки и отладки):**
  1. Откройте `about:debugging#/runtime/this-firefox`.
  2. Нажмите **«Загрузить временное дополнение…»** и выберите `extension/manifest.json`.

### 4. Меню расширения

В правом верхнем углу панели Firefox доступна иконка **MCP Browser Bridge** (на русском языке):
* Статус **Подключено / Отключено** и настройка WS-порта.
* **Разрешить управление страницей** (режим «только чтение» при снятии галочки).
* **Разрешить выполнение JS** (`execute_js`).
* **Поведение человека** и **Показывать подсветку курсора и кликов**.
* **Журнал действий MCP** за текущую сессию.

## Тестирование и сборка

```bash
npm test
npm run package-ext
```

## Шпаргалка по обновлению

* **Если меняли только `server/` (MCP-сервер):**
  Ничего подписывать не нужно — просто перезапустите ИИ-клиент (`agy` / Cursor / Claude).
* **Если меняли `extension/` (само расширение):**
  1. Поднимите `"version"` в `extension/manifest.json` (например, `1.1.0` → `1.1.1`).
  2. Подпишите новую версию одной командой (ключи берутся из локального `.env`):
     ```bash
     npm run sign-ext
     ```
  3. Перетащите новый подписанный `.xpi` из `dist/` в окно Firefox.
* **Если нужен полный релиз на GitHub:**
  ```bash
  git add -A && git commit -m "Release v1.1.1"
  git tag v1.1.1
  git push && git push --tags
  ```
  GitHub Actions сам прогонит тесты и прикрепит `.xpi` к релизу.
