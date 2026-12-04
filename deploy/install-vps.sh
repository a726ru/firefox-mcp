#!/usr/bin/env bash
# v1.6.0 — установка firefox-mcp (удалённый режим) на VPS. Запускать от root из папки клона:
#   git clone https://github.com/a726ru/firefox-mcp.git /tmp/firefox-mcp && cd /tmp/firefox-mcp && sudo bash deploy/install-vps.sh
# Параметры (переменные окружения): SITE=/etc/nginx/sites-available/cardmp  DOMAIN=cardmp.ru
#   APP_ENV=/etc/wb-card-cloner.env (туда допишутся FXB_API_URL и FXB_API_TOKEN для cardmp, если их нет)
# Что делает: пользователь fxbridge, код в /opt/fxbridge, зависимости, /etc/fxbridge.env со случайными токенами (0600),
# служба fxbridge, include в nginx (с проверкой nginx -t и откатом). Повторный запуск — обновит код, токены сохранит.
set -euo pipefail
SRC="$(cd "$(dirname "$0")/.." && pwd)"
SITE="${SITE:-/etc/nginx/sites-available/cardmp}"
DOMAIN="${DOMAIN:-cardmp.ru}"
APP_ENV="${APP_ENV:-/etc/wb-card-cloner.env}"
[ "$(id -u)" = 0 ] || { echo "Нужен root: sudo bash deploy/install-vps.sh"; exit 1; }
command -v node >/dev/null || { echo "Нет node (нужен 18+)"; exit 1; }
command -v npm >/dev/null || { echo "Нет npm"; exit 1; }

id fxbridge >/dev/null 2>&1 || useradd --system --no-create-home --shell /usr/sbin/nologin fxbridge
mkdir -p /opt/fxbridge
cp -r "$SRC/server" "$SRC/package.json" "$SRC/package-lock.json" /opt/fxbridge/
(cd /opt/fxbridge && npm ci --omit=dev --no-audit --no-fund >/dev/null)
chown -R root:fxbridge /opt/fxbridge && chmod -R o-rwx /opt/fxbridge

NEW_EXT=0
if [ ! -f /etc/fxbridge.env ]; then
  umask 077
  EXT="$(openssl rand -hex 24)"; API="$(openssl rand -hex 24)"
  printf 'FXB_EXT_TOKEN=%s\nFXB_API_TOKEN=%s\nFXB_HOST=127.0.0.1\nFXB_WS_PORT=8765\nFXB_API_PORT=8766\n' "$EXT" "$API" > /etc/fxbridge.env
  chown root:fxbridge /etc/fxbridge.env; chmod 640 /etc/fxbridge.env
  NEW_EXT=1
fi
API="$(grep '^FXB_API_TOKEN=' /etc/fxbridge.env | cut -d= -f2-)"
if [ -f "$APP_ENV" ] && ! grep -q '^FXB_API_TOKEN=' "$APP_ENV"; then
  cp -a "$APP_ENV" "$APP_ENV.bak-fxbridge"
  printf '\nFXB_API_URL=http://127.0.0.1:8766\nFXB_API_TOKEN=%s\n' "$API" >> "$APP_ENV"
  echo "• В $APP_ENV добавлены FXB_API_URL и FXB_API_TOKEN (подхватятся при следующем перезапуске cardmp)."
fi

cp "$SRC/deploy/fxbridge.service" /etc/systemd/system/fxbridge.service
systemctl daemon-reload
systemctl enable --now fxbridge >/dev/null
systemctl restart fxbridge

mkdir -p /etc/nginx/snippets
cp "$SRC/deploy/fxbridge-nginx.conf" /etc/nginx/snippets/fxbridge.conf
if ! grep -q 'snippets/fxbridge.conf' "$SITE"; then
  cp -a "$SITE" "$SITE.bak-fxbridge"
  # в первый server { … } с server_name нужного домена (это блок 443 с сертификатом)
  awk -v d="$DOMAIN" 'BEGIN{done=0} {print} (!done && $0 ~ "server_name" && index($0, d)) {print "    include /etc/nginx/snippets/fxbridge.conf;"; done=1}' "$SITE.bak-fxbridge" > "$SITE"
fi
if nginx -t 2>/dev/null; then
  systemctl reload nginx
else
  echo "nginx -t не прошёл — возвращаю прежний конфиг"; [ -f "$SITE.bak-fxbridge" ] && cp -a "$SITE.bak-fxbridge" "$SITE"; nginx -t; exit 1
fi

sleep 1
systemctl is-active --quiet fxbridge && echo "✓ служба fxbridge работает" || { journalctl -u fxbridge -n 20 --no-pager; exit 1; }
echo
echo "Адрес для расширения: wss://$DOMAIN/fxbridge/ws"
if [ "$NEW_EXT" = 1 ]; then
  echo "Токен расширения (вставить в меню расширения на ПК; больше не покажется, хранится в /etc/fxbridge.env):"
  grep '^FXB_EXT_TOKEN=' /etc/fxbridge.env | cut -d= -f2-
else
  echo "Токен расширения не менялся (sudo grep FXB_EXT_TOKEN /etc/fxbridge.env)."
fi
