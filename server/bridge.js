import { WebSocketServer, WebSocket } from "ws";
import { randomUUID } from "node:crypto";

/**
 * WebSocket bridge between the local MCP server and the Firefox WebExtension.
 */
export class ExtensionBridge {
  /**
   * @param {object} options
   * @param {string} [options.host="127.0.0.1"]
   * @param {number} [options.port=8765]
   */
  constructor({ host = "127.0.0.1", port = 8765 } = {}) {
    this.host = host;
    this.port = port;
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
        if (this.client && this.client.readyState === WebSocket.OPEN) {
          console.error("[firefox-mcp] Replacing previous extension connection");
          this.client.close(1000, "Replaced by new connection");
        }

        this.client = ws;
        console.error("[firefox-mcp] Firefox extension connected");

        ws.on("message", (raw) => {
          this._handleMessage(raw.toString("utf8"));
        });

        ws.on("close", () => {
          if (this.client === ws) {
            this.client = null;
          }
          console.error("[firefox-mcp] Firefox extension disconnected");
          this._rejectAllPending("Firefox extension disconnected");
        });

        ws.on("error", (err) => {
          console.error(`[firefox-mcp] Extension socket error: ${err.message}`);
        });
      });
    });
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
          `Firefox extension is not connected on ws://${this.host}:${this.port}. ` +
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
