# MCP Browser Bridge (`firefox-mcp`)

Локальный MCP-сервер + расширение для Firefox, которые позволяют **любому ИИ-клиенту с поддержкой Model Context Protocol** (Antigravity, Claude Desktop, Claude Code, Cursor, Windsurf и др.) читать страницы, отлаживать сеть/консоль и управлять браузером Firefox.

## Архитектура

```text
[ИИ-клиент (MCP)] <--(stdio)--> [server/index.js] <--(WebSocket ws://127.0.0.1:8765)--> [MCP Browser Bridge (Firefox)]
```

* Расширение в Firefox запускается как клиент и каждые 2.5 секунды пробует подключиться к `ws://127.0.0.1:8765`.
* Локальный сервер `server/index.js` автоматически запускается вашим ИИ-клиентом при старте сессии.
* При желании управлять браузером на другом ПК используйте обратный SSH-туннель (`ssh -N -R 8765:127.0.0.1:8765 user@other-pc`).

## Возможности (38 MCP-инструментов)

### Вкладки, окна и навигация
* `list_tabs`, `switch_tab`, `open_tab`, `close_tab`
* `list_windows`, `resize_window` (`normal`, `minimized`, `maximized`, `fullscreen`)
* `navigate`, `go_back`, `go_forward`, `reload` (с опцией `bypassCache`)

### Чтение DOM и поиск элементов
* `get_page_content` — текст, метаданные и интерактивные элементы с CSS-селекторами
* `get_page_html` — `outerHTML` / `innerHTML` документа или конкретного элемента
* `find_elements` — поиск по CSS-селектору, тексту и/или ARIA-роли с координатами (`rect`)
* `wait_for_selector` — ожидание состояния элемента (`visible`, `hidden`, `attached`)

### Взаимодействие со страницей
* `click_element`, `click_at` (включая `left`/`middle`/`right` и двойной клик)
* `hover_element`, `fill_input`, `select_option`, `press_key` (с модификаторами)
* `scroll_page` (`up`, `down`, `top`, `bottom` или по селектору)
* `drag_and_drop` — перетаскивание (`sourceSelector` → `targetSelector`)
* `upload_file` — загрузка локального файла с диска в `<input type="file">`
* `execute_js` — выполнение JS в контексте страницы (отключается в меню расширения)

### Поведенческий режим и визуализация
* `set_human_mode` — включение/выключение «человеческого» поведения (`enabled`) и подсветки курсора (`showCursor`):
  * движение курсора по кубической кривой Безье со случайным смещением точки клика;
  * посимвольный ввод текста с неравномерными паузами;
  * плавная прокрутка (`behavior: "smooth"`);
  * опциональный визуальный курсор и ripple-анимация клика на странице.

### Скриншоты и отладка
* `take_screenshot` — PNG-скриншот видимой области, всей страницы (`fullPage: true`) или элемента (`selector`)
* `get_console_logs` — чтение логов консоли и необработанных ошибок страницы
* `get_network_requests` — просмотр недавних сетевых запросов (с фильтрацией по `tabId` и `urlFilter`)

### Cookies, Web Storage, история, закладки и загрузки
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
