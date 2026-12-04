// v1.6.0 — удалённый режим: токен расширения, HTTP API с токеном, закрытые действия, вытеснение подключений.
import test from "node:test";
import assert from "node:assert/strict";
import { WebSocket } from "ws";
import { startRemote, DENIED_ACTIONS } from "../server/remote.js";

const EXT = "e".repeat(32);
const API = "a".repeat(32);
const WS_PORT = 18775;
const API_PORT = 18776;

function connectExt(token, label = "test-pc", reply = true) {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${WS_PORT}`);
    ws.on("open", () => {
      if (token !== null) ws.send(JSON.stringify({ type: "hello", token, version: "1.6.0", label }));
    });
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === "welcome") resolve({ ws, ok: true });
      if (reply && msg.id && msg.action) {
        const result = msg.action === "navigate" ? { url: msg.params.url, label } : { echo: msg.action };
        ws.send(JSON.stringify({ id: msg.id, ok: true, result }));
      }
    });
    ws.on("close", (code) => resolve({ ws, ok: false, code }));
  });
}

async function api(path, { method = "GET", body, token = API } = {}) {
  const r = await fetch(`http://127.0.0.1:${API_PORT}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, json: await r.json() };
}

test("remote mode", async (t) => {
  await assert.rejects(startRemote({ extToken: "short", apiToken: API, wsPort: WS_PORT, apiPort: API_PORT }), /обязательны/);
  const srv = await startRemote({ extToken: EXT, apiToken: API, wsPort: WS_PORT, apiPort: API_PORT });
  t.after(() => srv.close());

  // API без токена — 401
  assert.equal((await api("/status", { token: "nope" })).status, 401);
  let s = await api("/status");
  assert.equal(s.json.connected, false);

  // неверный токен расширения — закрыто 4401
  const bad = await connectExt("wrong");
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 4401);

  // без приветствия — закрыто по таймауту (5 с)
  const silent = await connectExt(null);
  assert.equal(silent.code, 4401);

  // верный токен — подключено, подпись видна
  const good = await connectExt(EXT, "home-pc");
  assert.equal(good.ok, true);
  s = await api("/status");
  assert.equal(s.json.connected, true);
  assert.equal(s.json.extension.label, "home-pc");

  // чужое подключение с неверным токеном не вытесняет настоящее
  const intruder = await connectExt("wrong-again");
  assert.equal(intruder.code, 4401);
  assert.equal((await api("/status")).json.connected, true);

  // действие проходит до расширения и обратно
  const r = await api("/action", { method: "POST", body: { action: "navigate", params: { url: "https://www.wildberries.ru/" } } });
  assert.equal(r.json.ok, true);
  assert.equal(r.json.result.url, "https://www.wildberries.ru/");

  // личные данные ПК закрыты
  for (const a of ["get_cookies", "get_history", "upload_file"]) {
    assert.ok(DENIED_ACTIONS.has(a));
    assert.equal((await api("/action", { method: "POST", body: { action: a } })).status, 403);
  }
  assert.equal((await api("/action", { method: "POST", body: { action: "../x" } })).status, 400);

  // новое верное подключение вытесняет старое
  const second = await connectExt(EXT, "office-pc");
  assert.equal(second.ok, true);
  await new Promise((res) => setTimeout(res, 100));
  assert.equal(good.ws.readyState, WebSocket.CLOSED);
  assert.equal((await api("/status")).json.extension.label, "office-pc");

  // расширение отключилось — понятная ошибка
  second.ws.close();
  await new Promise((res) => setTimeout(res, 100));
  const off = await api("/action", { method: "POST", body: { action: "list_tabs" } });
  assert.equal(off.json.ok, false);
  assert.match(off.json.error, /Браузер не подключён/);
});
