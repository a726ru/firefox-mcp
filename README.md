# Firefox MCP Bridge

Локальное клиентское приложение (MCP-сервер + расширение для Firefox), которое позволяет **любому ИИ-клиенту с поддержкой Model Context Protocol** (Claude Desktop, Claude Code, Cursor, Antigravity, Windsurf и др.) читать страницы и управлять браузером Firefox на Linux Ubuntu.

## Архитектура

```text
[Любой ИИ-клиент (MCP)] <--(stdio)--> [server/index.js] <--(WebSocket ws://127.0.0.1:8765)--> [Firefox Extension]
```

## Возможности (MCP Tools)

- `list_tabs` — список всех открытых вкладок (`tabId`, `title`, `url`, `active`)
- `switch_tab` — переключиться на вкладку по `tabId`
- `open_tab` — открыть новую вкладку с URL
- `close_tab` — закрыть вкладку
- `navigate` — перейти по URL в текущей или указанной вкладке
- `get_page_content` — извлечь текст страницы и интерактивные элементы (кнопки, поля ввода, ссылки с CSS-селекторами)
- `click_element` — кликнуть по элементу по CSS-селектору
- `fill_input` — заполнить поле ввода / textarea / select (с поддержкой React/Vue и опцией отправки формы)
- `scroll_page` — прокрутка страницы (`up`, `down`, `top`, `bottom`)
- `take_screenshot` — PNG-скриншот видимой области вкладки
- `execute_js` — выполнение JavaScript в контексте страницы (можно отключить в попапе расширения)

## Быстрый старт на Ubuntu Linux

### 1. Клонирование и установка

Требуется **Node.js 18+**.

```bash
git clone <URL_ВАШЕГО_РЕПОЗИТОРИЯ> firefox-mcp
cd firefox-mcp
chmod +x install.sh
./install.sh
```

Скрипт установит зависимости, соберёт `dist/firefox-mcp.xpi` (если установлен `zip`) и выведет готовый JSON-конфиг с вашим точным путём.

### 2. Подключение к ИИ-клиенту (MCP)

Добавьте блок в настройки вашего MCP-клиента (например, `claude_desktop_config.json`, Cursor MCP, Antigravity MCP):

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

Если нужно сменить порт WebSocket (по умолчанию `8765`):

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

**Вариант A (обычный Firefox — для локальной разработки и теста):**
1. Откройте в Firefox `about:debugging#/runtime/this-firefox`
2. Нажмите **«Загрузить временное дополнение…»** (`Load Temporary Add-on...`)
3. Выберите файл `extension/manifest.json`

**Вариант B (постоянная установка через `.xpi` в Firefox Developer Edition / Nightly / ESR):**
1. В `about:config` установите `xpinstall.signatures.required` = `false`
2. Перетащите файл `dist/firefox-mcp.xpi` в окно Firefox (или установите через `about:addons` -> «Установить дополнение из файла…»).

### 4. Проверка и безопасность

На панели инструментов Firefox появится иконка **Firefox MCP Bridge**:
- Зелёный бейдж `ON` — расширение подключено к локальному MCP-серверу.
- Серый бейдж `OFF` — сервер ещё не запущен (расширение автоматически переподключится, когда ИИ-клиент запустит MCP-сервер).
- В окне расширения можно в один клик отключить **Allow page interaction** (режим «только чтение») или **Allow JavaScript execution**, а также посмотреть лог последних действий ИИ.

## Тестирование

```bash
npm test
```
