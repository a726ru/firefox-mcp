#!/usr/bin/env node
/**
 * v1.6.0 — удалённый режим firefox-mcp: служба на сервере (VPS), браузер — на любом ПК.
 *
 *   [cardmp / скрипты на VPS] --HTTP 127.0.0.1:8766 (Bearer API-токен)--> [server/remote.js]
 *   [server/remote.js] <--WebSocket 127.0.0.1:8765 ← nginx wss://cardmp.ru/fxbridge/ws ← (токен расширения)-- [Firefox на ПК]
 *
 * Расширение само подключается к серверу (исходящее соединение с ПК — роутер и NAT не мешают) и первым сообщением
 * присылает {type:"hello", token}. Без верного токена — отказ; чужое подключение не вытесняет настоящее.
 *
 * HTTP API (только 127.0.0.1, только с API-токеном):
 *   GET  /status  → {connected, extension:{version,label,since}, version}
 *   POST /action  {action, params, timeoutMs} → {ok, result} | {ok:false, error}
 * Закрыто для API (личные данные на ПК): cookies, localStorage/sessionStorage, история, закладки, загрузки, поиск по
 * браузеру, загрузка файлов с диска ПК.
 *
 * Настройки — переменные окружения (файл /etc/fxbridge.env у службы systemd):
 *   FXB_EXT_TOKEN  — токен расширения (обязателен), FXB_API_TOKEN — токен API (обязателен),
 *   FXB_WS_PORT=8765, FXB_API_PORT=8766, FXB_HOST=127.0.0.1.
 */
import http from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { ExtensionBridge, sameToken } from "./bridge.js";

export const VERSION = "1.6.0";
export const DENIED_ACTIONS = new Set([
  "get_cookies", "set_cookie", "delete_cookie",
  "get_storage", "set_storage", "delete_storage",
  "get_history", "get_bookmarks", "get_downloads", "download_url",
  "search_browser", "upload_file",
]);
const MAX_BODY = 1024 * 1024;
const MAX_TIMEOUT = 180000;

function json(res, code, data) {
  const body = JSON.stringify(data);
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error("Body too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

/**
 * @param {{extToken: string, apiToken: string, host?: string, wsPort?: number, apiPort?: number}} opts
 */
export async function startRemote(opts) {
  const host = opts.host || "127.0.0.1";
  if (!opts.extToken || opts.extToken.length < 24 || !opts.apiToken || opts.apiToken.length < 24) {
    throw new Error("FXB_EXT_TOKEN и FXB_API_TOKEN обязательны (не короче 24 символов)");
  }
  const bridge = new ExtensionBridge({ host, port: opts.wsPort || 8765, token: opts.extToken });
  await bridge.start();

  const api = http.createServer(async (req, res) => {
    const auth = String(req.headers.authorization || "");
    const tok = auth.startsWith("Bearer ") ? auth.slice(7) : "";
    if (!sameToken(tok, opts.apiToken)) {
      json(res, 401, { ok: false, error: "Unauthorized" });
      return;
    }
    const url = new URL(req.url || "/", "http://localhost");
    if (req.method === "GET" && url.pathname === "/status") {
      json(res, 200, { ok: true, version: VERSION, connected: bridge.isConnected(), extension: bridge.clientInfo });
      return;
    }
    if (req.method === "POST" && url.pathname === "/action") {
      let body;
      try {
        body = JSON.parse(await readBody(req));
      } catch {
        json(res, 400, { ok: false, error: "Bad JSON" });
        return;
      }
      const action = String(body.action || "");
      if (!/^[a-z_]{2,40}$/.test(action)) {
        json(res, 400, { ok: false, error: "Bad action" });
        return;
      }
      if (DENIED_ACTIONS.has(action)) {
        json(res, 403, { ok: false, error: `Действие «${action}» закрыто для удалённого API (личные данные ПК)` });
        return;
      }
      const timeout = Math.min(Math.max(Number(body.timeoutMs) || 30000, 1000), MAX_TIMEOUT);
      try {
        const result = await bridge.request(action, body.params && typeof body.params === "object" ? body.params : {}, timeout);
        json(res, 200, { ok: true, result });
      } catch (err) {
        json(res, 200, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }
    json(res, 404, { ok: false, error: "Not found" });
  });

  await new Promise((resolve, reject) => {
    api.once("error", reject);
    api.listen(opts.apiPort || 8766, host, resolve);
  });
  console.error(`[firefox-mcp] remote API on http://${host}:${opts.apiPort || 8766}, version ${VERSION}`);

  return {
    bridge,
    api,
    async close() {
      await new Promise((r) => api.close(() => r()));
      await bridge.close();
    },
  };
}

const isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const env = process.env;
  startRemote({
    extToken: env.FXB_EXT_TOKEN || "",
    apiToken: env.FXB_API_TOKEN || "",
    host: env.FXB_HOST || "127.0.0.1",
    wsPort: Number.parseInt(env.FXB_WS_PORT || "8765", 10),
    apiPort: Number.parseInt(env.FXB_API_PORT || "8766", 10),
  })
    .then((srv) => {
      const stop = async () => {
        await srv.close();
        process.exit(0);
      };
      process.on("SIGINT", stop);
      process.on("SIGTERM", stop);
    })
    .catch((err) => {
      console.error(`[firefox-mcp] remote: ${err instanceof Error ? err.message : err}`);
      process.exit(1);
    });
}
