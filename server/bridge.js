import { WebSocketServer, WebSocket } from "ws";
import { randomUUID, timingSafeEqual, createHash } from "node:crypto";

/** Сравнение токенов за постоянное время (через sha256, чтобы длины совпадали). */
export function sameToken(a, b) {
  const ha = createHash("sha256").update(String(a ?? "")).digest();
  const hb = createHash("sha256").update(String(b ?? "")).digest();
  return timingSafeEqual(ha, hb);
}

/**
 * WebSocket bridge between the local MCP server and the Firefox WebExtension.
 */
export class ExtensionBridge {
  /**
   * @param {object} options
   * @param {string} [options.host="127.0.0.1"]
   * @param {number} [options.port=8765]
   * @param {string} [options.token] — v1.6: удалённый режим. Если задан, расширение обязано первым сообщением прислать
   *   {type:"hello", token}; без верного токена соединение закрывается (4401), прежнее подключение не вытесняется.
   */
  constructor({ host = "127.0.0.1", port = 8765, token = "" } = {}) {
    this.host = host;
    this.port = port;
    this.token = token || "";
    /** @type {{version?: string, label?: string, since?: string} | null} */
    this.clientInfo = null;
    /** @type {WebSocketServer | null} */
    this.wss = null;
    /** @type {WebSocket | null} */
    this.client = null;
    /** @type {Map<string, { resolve: Function, reject: Function, timer: NodeJS.Timeout }>} */
    this.pending = new Map();
  }

  /**
   * Start listening for the Firefox extension WebSocket connection.
   * @returns {Promise<void>}
   */
  start() {
    return new Promise((resolve, reject) => {
      this.wss = new WebSocketServer({ host: this.host, port: this.port });

      this.wss.once("listening", () => {
        console.error(`[firefox-mcp] WebSocket bridge listening on ws://${this.host}:${this.port}`);
        resolve();
      });

      this.wss.once("error", (err) => {
        console.error(`[firefox-mcp] WebSocket server error: ${err.message}`);
        reject(err);
      });

      this.wss.on("connection", (ws) => {
        ws.authed = !this.token;
        if (this.token) {
          ws.authTimer = setTimeout(() => {
            if (!ws.authed) ws.close(4401, "Auth timeout");
          }, 5000);
        } else {
          this._adopt(ws, null);
        }

        ws.on("message", (raw) => {
          const text = raw.toString("utf8");
          if (!ws.authed) {
            this._handleHello(ws, text);
            return;
          }
          if (ws !== this.client) return;
          this._handleMessage(text);
        });

        ws.on("close", () => {
          clearTimeout(ws.authTimer);
          if (this.client === ws) {
            this.client = null;
            this.clientInfo = null;
            console.error("[firefox-mcp] Firefox extension disconnected");
            this._rejectAllPending("Firefox extension disconnected");
          }
        });

        ws.on("error", (err) => {
          console.error(`[firefox-mcp] Extension socket error: ${err.message}`);
        });
      });
    });
  }

  /** Принять расширение как текущее (после проверки токена в удалённом режиме). */
  _adopt(ws, hello) {
    if (this.client && this.client !== ws && this.client.readyState === WebSocket.OPEN) {
      console.error("[firefox-mcp] Replacing previous extension connection");
      this.client.close(1000, "Replaced by new connection");
    }
    this.client = ws;
    this.clientInfo = {
      version: hello ? String(hello.version || "").slice(0, 20) : "",
      label: hello ? String(hello.label || "").slice(0, 60) : "",
      since: new Date().toISOString(),
    };
    console.error(`[firefox-mcp] Firefox extension connected${this.clientInfo.label ? ` (${this.clientInfo.label})` : ""}`);
  }

  _handleHello(ws, text) {
    let msg = null;
    try {
      msg = JSON.parse(text);
    } catch {
      // ignore
    }
    if (!msg || msg.type !== "hello" || !sameToken(msg.token, this.token)) {
      console.error("[firefox-mcp] Rejected extension: wrong or missing token");
      clearTimeout(ws.authTimer);
      ws.close(4401, "Unauthorized");
      return;
    }
    clearTimeout(ws.authTimer);
    ws.authed = true;
    this._adopt(ws, msg);
    ws.send(JSON.stringify({ type: "welcome" }));
  }

  /**
   * @returns {boolean}
   */
  isConnected() {
    return Boolean(this.client && this.client.readyState === WebSocket.OPEN);
  }

  /**
   * Send an action request to the Firefox extension and await its response.
   * @param {string} action
   * @param {Record<string, unknown>} [params={}]
   * @param {number} [timeoutMs=15000]
   * @returns {Promise<any>}
   */
  request(action, params = {}, timeoutMs = 15000) {
    if (!this.isConnected()) {
      return Promise.reject(
        new Error(
          this.token
            ? "Браузер не подключён к серверу: включите ПК с Firefox и проверьте в меню расширения адрес сервера и токен."
            : `Firefox extension is not connected on ws://${this.host}:${this.port}. ` +
              "Open Firefox, ensure the Firefox MCP extension is loaded, and check its popup status."
        )
      );
    }

    const id = randomUUID();
    const payload = JSON.stringify({ id, action, params });

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Timed out waiting for Firefox extension response to "${action}" (${timeoutMs}ms)`));
      }, timeoutMs);

      this.pending.set(id, { resolve, reject, timer });

      this.client.send(payload, (err) => {
        if (err) {
          clearTimeout(timer);
          this.pending.delete(id);
          reject(err);
        }
      });
    });
  }

  /**
   * @param {string} text
   */
  _handleMessage(text) {
    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      console.error("[firefox-mcp] Received invalid JSON from extension");
      return;
    }

    if (msg.type === "hello") {
      // локальный режим без токена: приветствие расширения — только для подписи
      if (this.clientInfo) {
        this.clientInfo.version = String(msg.version || "").slice(0, 20);
        this.clientInfo.label = String(msg.label || "").slice(0, 60);
      }
      return;
    }

    if (msg.type === "ping") {
      if (this.isConnected()) {
        this.client.send(JSON.stringify({ type: "pong" }));
      }
      return;
    }

    if (!msg.id || !this.pending.has(msg.id)) {
      return;
    }

    const entry = this.pending.get(msg.id);
    this.pending.delete(msg.id);
    clearTimeout(entry.timer);

    if (msg.ok) {
      entry.resolve(msg.result);
    } else {
      entry.reject(new Error(msg.error || "Unknown extension error"));
    }
  }

  /**
   * @param {string} reason
   */
  _rejectAllPending(reason) {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
      this.pending.delete(id);
    }
  }

  /**
   * Close the WebSocket server and any active extension socket.
   * @returns {Promise<void>}
   */
  close() {
    this._rejectAllPending("Server shutting down");
    return new Promise((resolve) => {
      if (!this.wss) {
        resolve();
        return;
      }
      if (this.client && this.client.readyState === WebSocket.OPEN) {
        this.client.close(1000, "Server shutting down");
      }
      this.wss.close(() => resolve());
    });
  }
}
