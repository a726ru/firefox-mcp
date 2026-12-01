#!/usr/bin/env node
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { ExtensionBridge } from "./bridge.js";

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");

/**
 * Persistent Silero TTS worker so PyTorch + model stay warm in memory (zero cold-start delay).
 */
class SileroWorker {
  constructor() {
    this.proc = null;
    this.ready = false;
    this.readyPromise = null;
    this.pending = new Map();
  }

  ensureStarted() {
    if (this.proc && !this.proc.killed) {
      return this.readyPromise;
    }
    const pythonBin = process.env.FIREFOX_MCP_TTS_PYTHON || "/home/pc/translator-venv/bin/python";
    const sileroScript = path.join(ROOT_DIR, "scripts", "silero_speak.py");

    this.ready = false;
    this.proc = spawn(pythonBin, [sileroScript, "--worker"], {
      stdio: ["pipe", "pipe", "pipe"],
    });

    let resolveReady;
    let rejectReady;
    this.readyPromise = new Promise((res, rej) => {
      resolveReady = res;
      rejectReady = rej;
    });

    const rl = readline.createInterface({ input: this.proc.stdout });
    rl.on("line", (line) => {
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      if (msg.ready) {
        this.ready = true;
        resolveReady();
        return;
      }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject, timer } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        clearTimeout(timer);
        if (msg.ok) resolve();
        else reject(new Error(msg.error || "Silero synthesis failed"));
      }
    });

    this.proc.on("exit", () => {
      if (!this.ready) rejectReady(new Error("Silero worker exited before ready"));
      for (const { reject, timer } of this.pending.values()) {
        clearTimeout(timer);
        reject(new Error("Silero worker exited"));
      }
      this.pending.clear();
      this.proc = null;
      this.ready = false;
    });

    this.proc.on("error", (err) => {
      if (!this.ready) rejectReady(err);
    });

    return this.readyPromise;
  }

  async synthesize(outPath, text, speaker = "xenia", timeoutMs = 25000) {
    await this.ensureStarted();
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error("Silero synthesis timed out"));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.proc.stdin.write(JSON.stringify({ id, out: outPath, text, speaker }) + "\n");
    });
  }

  close() {
    if (this.proc && !this.proc.killed) {
      this.proc.kill("SIGTERM");
      this.proc = null;
    }
  }
}

const sileroWorker = new SileroWorker();

function parsePort(argv) {
  const portFlagIdx = argv.indexOf("--port");
  if (portFlagIdx !== -1 && argv[portFlagIdx + 1]) {
    const parsed = Number.parseInt(argv[portFlagIdx + 1], 10);
    if (!Number.isNaN(parsed) && parsed > 0 && parsed < 65536) {
      return parsed;
    }
  }
  const envPort = Number.parseInt(process.env.FIREFOX_MCP_PORT || "8765", 10);
  return Number.isNaN(envPort) ? 8765 : envPort;
}

const port = parsePort(process.argv);
const bridge = new ExtensionBridge({ host: "127.0.0.1", port });

const server = new McpServer({
  name: "firefox-mcp",
  version: "1.1.0",
});

/**
 * Helper to format tool results consistently and surface extension errors cleanly.
 */
async function runAction(action, params = {}, timeoutMs = 15000) {
  try {
    const result = await bridge.request(action, params, timeoutMs);
    return {
      content: [
        {
          type: "text",
          text: typeof result === "string" ? result : JSON.stringify(result, null, 2),
        },
      ],
    };
  } catch (err) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: `Error (${action}): ${err instanceof Error ? err.message : String(err)}`,
        },
      ],
    };
  }
}

server.tool(
  "list_tabs",
  "List all open tabs in Firefox with their tabId, title, url, and active state.",
  {},
  async () => runAction("list_tabs")
);

server.tool(
  "switch_tab",
  "Focus and activate a specific Firefox tab by its tabId.",
  {
    tabId: z.number().int().describe("Numeric ID of the tab to activate"),
  },
  async ({ tabId }) => runAction("switch_tab", { tabId })
);

server.tool(
  "open_tab",
  "Open a new tab in Firefox with the specified URL.",
  {
    url: z.string().url().describe("URL to open in the new tab"),
    active: z.boolean().optional().default(true).describe("Whether to focus the new tab"),
  },
  async ({ url, active }) => runAction("open_tab", { url, active }, 30000)
);

server.tool(
  "close_tab",
  "Close a Firefox tab by its tabId.",
  {
    tabId: z.number().int().describe("Numeric ID of the tab to close"),
  },
  async ({ tabId }) => runAction("close_tab", { tabId })
);

server.tool(
  "navigate",
  "Navigate the active tab (or a specific tabId) to a URL and wait for it to finish loading.",
  {
    url: z.string().url().describe("Destination URL"),
    tabId: z.number().int().optional().describe("Optional tabId; defaults to the active tab"),
  },
  async ({ url, tabId }) => runAction("navigate", { url, tabId }, 30000)
);

server.tool(
  "get_page_content",
  "Extract readable text (or clean Markdown), metadata, and interactive elements (buttons, inputs, links with CSS selectors) from the current or specified tab.",
  {
    tabId: z.number().int().optional().describe("Optional tabId; defaults to the active tab"),
    format: z
      .enum(["text", "markdown"])
      .optional()
      .default("text")
      .describe("Output format: 'text' (innerText) or 'markdown' (clean main-content Markdown)"),
    includeElements: z
      .boolean()
      .optional()
      .default(true)
      .describe("Include interactive elements with CSS selectors"),
    maxTextLength: z
      .number()
      .int()
      .min(500)
      .max(100000)
      .optional()
      .default(20000)
      .describe("Maximum number of characters of page text to return"),
  },
  async ({ tabId, format, includeElements, maxTextLength }) =>
    runAction("get_page_content", { tabId, format, includeElements, maxTextLength })
);

server.tool(
  "click_element",
  "Click an element on the page using a CSS selector.",
  {
    selector: z.string().min(1).describe("CSS selector of the element to click"),
    tabId: z.number().int().optional().describe("Optional tabId; defaults to the active tab"),
  },
  async ({ selector, tabId }) => runAction("click_element", { selector, tabId })
);

server.tool(
  "fill_input",
  "Fill an input, textarea, or select element on the page and dispatch input/change events.",
  {
    selector: z.string().min(1).describe("CSS selector of the input/textarea/select element"),
    value: z.string().describe("Value to set"),
    submit: z.boolean().optional().default(false).describe("Press Enter / submit form after filling"),
    tabId: z.number().int().optional().describe("Optional tabId; defaults to the active tab"),
  },
  async ({ selector, value, submit, tabId }) =>
    runAction("fill_input", { selector, value, submit, tabId })
);

server.tool(
  "scroll_page",
  "Scroll the page up, down, to top/bottom, or by a pixel offset.",
  {
    direction: z
      .enum(["down", "up", "top", "bottom"])
      .optional()
      .default("down")
      .describe("Scroll direction"),
    pixels: z
      .number()
      .int()
      .optional()
      .default(600)
      .describe("Number of pixels for 'up' or 'down'"),
    tabId: z.number().int().optional().describe("Optional tabId; defaults to the active tab"),
  },
  async ({ direction, pixels, tabId }) => runAction("scroll_page", { direction, pixels, tabId })
);

server.tool(
  "take_screenshot",
  "Capture a PNG screenshot of the visible area, full page, or a specific element of a Firefox tab.",
  {
    tabId: z.number().int().optional().describe("Optional tabId (will be focused if capturing visible viewport)"),
    fullPage: z.boolean().optional().default(false).describe("Capture the entire scrollable page"),
    selector: z.string().optional().describe("Optional CSS selector of a specific element to capture"),
  },
  async ({ tabId, fullPage, selector }) => {
    try {
      const result = await bridge.request("take_screenshot", { tabId, fullPage, selector }, 20000);
      return {
        content: [
          {
            type: "image",
            data: result.base64,
            mimeType: result.mimeType || "image/png",
          },
        ],
      };
    } catch (err) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: `Error (take_screenshot): ${err instanceof Error ? err.message : String(err)}`,
          },
        ],
      };
    }
  }
);

server.tool(
  "execute_js",
  "Execute JavaScript code in the context of the page and return the JSON-serialized result. Requires 'Allow page interaction' to be enabled in the extension popup.",
  {
    code: z.string().min(1).describe("JavaScript expression or function body to evaluate"),
    tabId: z.number().int().optional().describe("Optional tabId; defaults to the active tab"),
  },
  async ({ code, tabId }) => runAction("execute_js", { code, tabId })
);

server.tool(
  "go_back",
  "Navigate back in the browser history for the active or specified tab.",
  {
    tabId: z.number().int().optional().describe("Optional tabId; defaults to the active tab"),
  },
  async ({ tabId }) => runAction("go_back", { tabId })
);

server.tool(
  "go_forward",
  "Navigate forward in the browser history for the active or specified tab.",
  {
    tabId: z.number().int().optional().describe("Optional tabId; defaults to the active tab"),
  },
  async ({ tabId }) => runAction("go_forward", { tabId })
);

server.tool(
  "reload",
  "Reload the active or specified tab, optionally bypassing the cache.",
  {
    bypassCache: z.boolean().optional().default(false).describe("Reload bypassing the browser cache"),
    tabId: z.number().int().optional().describe("Optional tabId; defaults to the active tab"),
  },
  async ({ bypassCache, tabId }) => runAction("reload", { bypassCache, tabId }, 30000)
);

server.tool(
  "find_elements",
  "Find DOM elements on the page by CSS selector, text query, and/or ARIA role, returning their selectors and bounding boxes.",
  {
    selector: z.string().optional().describe("Optional CSS selector to filter elements"),
    query: z.string().optional().describe("Optional case-insensitive text/label/placeholder substring to match"),
    role: z.string().optional().describe("Optional ARIA role attribute to match"),
    limit: z.number().int().min(1).max(200).optional().default(50).describe("Maximum number of elements to return"),
    tabId: z.number().int().optional().describe("Optional tabId; defaults to the active tab"),
  },
  async ({ selector, query, role, limit, tabId }) =>
    runAction("find_elements", { selector, query, role, limit, tabId })
);

server.tool(
  "get_page_html",
  "Get the outerHTML or innerHTML of the document or a specific element matched by CSS selector.",
  {
    selector: z.string().optional().describe("Optional CSS selector; defaults to the whole document"),
    outer: z.boolean().optional().default(true).describe("Return outerHTML (true) or innerHTML (false)"),
    maxLength: z
      .number()
      .int()
      .min(500)
      .max(200000)
      .optional()
      .default(50000)
      .describe("Maximum number of characters of HTML to return"),
    tabId: z.number().int().optional().describe("Optional tabId; defaults to the active tab"),
  },
  async ({ selector, outer, maxLength, tabId }) =>
    runAction("get_page_html", { selector, outer, maxLength, tabId })
);

server.tool(
  "wait_for_selector",
  "Wait until an element matching a CSS selector reaches the desired state (visible, hidden, or attached).",
  {
    selector: z.string().min(1).describe("CSS selector to wait for"),
    state: z
      .enum(["visible", "hidden", "attached"])
      .optional()
      .default("visible")
      .describe("Target element state"),
    timeoutMs: z
      .number()
      .int()
      .min(100)
      .max(60000)
      .optional()
      .default(10000)
      .describe("Timeout in milliseconds"),
    tabId: z.number().int().optional().describe("Optional tabId; defaults to the active tab"),
  },
  async ({ selector, state, timeoutMs, tabId }) =>
    runAction("wait_for_selector", { selector, state, timeoutMs, tabId }, Math.max(15000, timeoutMs + 5000))
);

server.tool(
  "click_at",
  "Click at specific viewport (x, y) pixel coordinates.",
  {
    x: z.number().describe("Viewport X coordinate in pixels"),
    y: z.number().describe("Viewport Y coordinate in pixels"),
    button: z.enum(["left", "middle", "right"]).optional().default("left").describe("Mouse button"),
    clickCount: z
      .number()
      .int()
      .min(1)
      .max(2)
      .optional()
      .default(1)
      .describe("1 for single click, 2 for double click"),
    tabId: z.number().int().optional().describe("Optional tabId; defaults to the active tab"),
  },
  async ({ x, y, button, clickCount, tabId }) =>
    runAction("click_at", { x, y, button, clickCount, tabId })
);

server.tool(
  "hover_element",
  "Scroll an element into view and dispatch hover/pointer/mouse events on it.",
  {
    selector: z.string().min(1).describe("CSS selector of the element to hover"),
    tabId: z.number().int().optional().describe("Optional tabId; defaults to the active tab"),
  },
  async ({ selector, tabId }) => runAction("hover_element", { selector, tabId })
);

server.tool(
  "select_option",
  "Select an option in a <select> element by value, visible label, or zero-based index.",
  {
    selector: z.string().min(1).describe("CSS selector of the <select> element"),
    value: z.string().optional().describe("Option value attribute to select"),
    label: z.string().optional().describe("Visible option text/label to select"),
    index: z.number().int().min(0).optional().describe("Zero-based option index to select"),
    tabId: z.number().int().optional().describe("Optional tabId; defaults to the active tab"),
  },
  async ({ selector, value, label, index, tabId }) =>
    runAction("select_option", { selector, value, label, index, tabId })
);

server.tool(
  "press_key",
  "Dispatch a keyboard key press (keydown/keypress/keyup) on a target element or the currently focused element.",
  {
    key: z.string().min(1).describe("Key name (e.g. 'Enter', 'Escape', 'Tab', 'a')"),
    modifiers: z
      .array(z.enum(["Control", "Shift", "Alt", "Meta"]))
      .optional()
      .default([])
      .describe("Optional modifier keys"),
    selector: z
      .string()
      .optional()
      .describe("Optional CSS selector to focus before pressing the key; defaults to activeElement"),
    tabId: z.number().int().optional().describe("Optional tabId; defaults to the active tab"),
  },
  async ({ key, modifiers, selector, tabId }) =>
    runAction("press_key", { key, modifiers, selector, tabId })
);

server.tool(
  "get_console_logs",
  "Read captured console logs and uncaught page errors from the tab (optionally installing the console hook if missing).",
  {
    installHook: z
      .boolean()
      .optional()
      .default(true)
      .describe("Install console/error hook if not already installed on the page"),
    clear: z.boolean().optional().default(false).describe("Clear captured logs after reading"),
    tabId: z.number().int().optional().describe("Optional tabId; defaults to the active tab"),
  },
  async ({ installHook, clear, tabId }) =>
    runAction("get_console_logs", { installHook, clear, tabId })
);

server.tool(
  "get_network_requests",
  "Read recent network requests captured by the extension (optionally including headers, request/response bodies, or exporting to a JSON file).",
  {
    limit: z.number().int().min(1).max(500).optional().default(50).describe("Maximum number of requests to return"),
    urlFilter: z.string().optional().describe("Optional case-insensitive URL substring filter"),
    typeFilter: z
      .string()
      .optional()
      .describe("Optional resource type filter (e.g. 'xmlhttprequest', 'websocket', 'main_frame', 'script')"),
    includeHeaders: z.boolean().optional().default(false).describe("Include captured response headers"),
    includeBodies: z
      .boolean()
      .optional()
      .default(false)
      .describe("Include captured requestBody and XHR/fetch responseBody (up to 32 KB)"),
    saveToFile: z
      .string()
      .optional()
      .describe("Optional local file path to export the full captured JSON instead of returning all payloads in chat"),
    clear: z.boolean().optional().default(false).describe("Clear captured network logs after reading"),
    tabId: z.number().int().optional().describe("Optional tabId to filter requests by"),
  },
  async ({ limit, urlFilter, typeFilter, includeHeaders, includeBodies, saveToFile, clear, tabId }) => {
    try {
      const result = await bridge.request(
        "get_network_requests",
        { limit, urlFilter, typeFilter, includeHeaders, includeBodies, clear, tabId },
        15000
      );
      if (saveToFile) {
        await fs.mkdir(path.dirname(saveToFile), { recursive: true });
        await fs.writeFile(saveToFile, JSON.stringify(result, null, 2), "utf8");
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ savedTo: saveToFile, count: result.count }, null, 2),
            },
          ],
        };
      }
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    } catch (err) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: `Error (get_network_requests): ${err instanceof Error ? err.message : String(err)}`,
          },
        ],
      };
    }
  }
);

server.tool(
  "get_cookies",
  "Read browser cookies for a URL, domain, or the active/specified tab.",
  {
    url: z.string().url().optional().describe("Optional URL to get cookies for; defaults to the tab URL"),
    domain: z.string().optional().describe("Optional domain filter"),
    name: z.string().optional().describe("Optional cookie name filter"),
    tabId: z.number().int().optional().describe("Optional tabId; used to infer URL if url/domain are omitted"),
  },
  async ({ url, domain, name, tabId }) => runAction("get_cookies", { url, domain, name, tabId })
);

server.tool(
  "set_cookie",
  "Create or update a browser cookie.",
  {
    url: z.string().url().describe("URL associated with the cookie"),
    name: z.string().min(1).describe("Cookie name"),
    value: z.string().describe("Cookie value"),
    domain: z.string().optional().describe("Optional cookie domain"),
    path: z.string().optional().default("/").describe("Cookie path"),
    secure: z.boolean().optional().describe("Secure flag"),
    httpOnly: z.boolean().optional().describe("HttpOnly flag"),
    expirationDate: z.number().optional().describe("Expiration timestamp in seconds since Unix epoch"),
  },
  async ({ url, name, value, domain, path, secure, httpOnly, expirationDate }) =>
    runAction("set_cookie", { url, name, value, domain, path, secure, httpOnly, expirationDate })
);

server.tool(
  "delete_cookie",
  "Delete a browser cookie by URL and name.",
  {
    url: z.string().url().describe("URL associated with the cookie"),
    name: z.string().min(1).describe("Cookie name"),
  },
  async ({ url, name }) => runAction("delete_cookie", { url, name })
);

server.tool(
  "get_storage",
  "Read localStorage and/or sessionStorage from the active or specified tab.",
  {
    type: z.enum(["local", "session", "both"]).optional().default("both").describe("Which Web Storage to read"),
    tabId: z.number().int().optional().describe("Optional tabId; defaults to the active tab"),
  },
  async ({ type, tabId }) => runAction("get_storage", { type, tabId })
);

server.tool(
  "set_storage",
  "Set a key/value pair in localStorage or sessionStorage of the active or specified tab.",
  {
    key: z.string().min(1).describe("Storage key"),
    value: z.string().describe("Storage value"),
    type: z.enum(["local", "session"]).optional().default("local").describe("Target Web Storage"),
    tabId: z.number().int().optional().describe("Optional tabId; defaults to the active tab"),
  },
  async ({ key, value, type, tabId }) => runAction("set_storage", { key, value, type, tabId })
);

server.tool(
  "delete_storage",
  "Remove a key or clear all entries in localStorage or sessionStorage.",
  {
    key: z.string().optional().describe("Storage key to remove (omit if clearAll is true)"),
    clearAll: z.boolean().optional().default(false).describe("Clear the entire storage"),
    type: z.enum(["local", "session"]).optional().default("local").describe("Target Web Storage"),
    tabId: z.number().int().optional().describe("Optional tabId; defaults to the active tab"),
  },
  async ({ key, clearAll, type, tabId }) => runAction("delete_storage", { key, clearAll, type, tabId })
);

server.tool(
  "drag_and_drop",
  "Drag an element matched by sourceSelector and drop it onto targetSelector.",
  {
    sourceSelector: z.string().min(1).describe("CSS selector of the draggable source element"),
    targetSelector: z.string().min(1).describe("CSS selector of the drop target element"),
    tabId: z.number().int().optional().describe("Optional tabId; defaults to the active tab"),
  },
  async ({ sourceSelector, targetSelector, tabId }) =>
    runAction("drag_and_drop", { sourceSelector, targetSelector, tabId })
);

server.tool(
  "upload_file",
  "Attach a local file from disk to an <input type='file'> element on the page.",
  {
    selector: z.string().min(1).describe("CSS selector of the <input type='file'> element"),
    filePath: z.string().min(1).describe("Absolute path to the local file to upload"),
    mimeType: z.string().optional().describe("Optional MIME type override"),
    tabId: z.number().int().optional().describe("Optional tabId; defaults to the active tab"),
  },
  async ({ selector, filePath, mimeType, tabId }) => {
    try {
      const buf = await fs.readFile(filePath);
      const filename = path.basename(filePath);
      const base64 = buf.toString("base64");
      return await runAction("upload_file", { selector, filename, mimeType, base64, tabId }, 30000);
    } catch (err) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: `Error (upload_file): ${err instanceof Error ? err.message : String(err)}`,
          },
        ],
      };
    }
  }
);

server.tool(
  "get_history",
  "Search Firefox browsing history.",
  {
    query: z.string().optional().default("").describe("Search query string (empty returns recent history)"),
    maxResults: z.number().int().min(1).max(200).optional().default(50).describe("Maximum number of entries"),
    startTime: z.number().optional().describe("Optional start timestamp in ms since Unix epoch"),
  },
  async ({ query, maxResults, startTime }) => runAction("get_history", { query, maxResults, startTime })
);

server.tool(
  "get_bookmarks",
  "Search or list recent Firefox bookmarks.",
  {
    query: z.string().optional().describe("Optional search query; omit to return recent bookmarks"),
    maxResults: z.number().int().min(1).max(200).optional().default(50).describe("Maximum number of bookmarks"),
  },
  async ({ query, maxResults }) => runAction("get_bookmarks", { query, maxResults })
);

server.tool(
  "get_downloads",
  "List recent Firefox downloads with status and file paths.",
  {
    limit: z.number().int().min(1).max(100).optional().default(30).describe("Maximum number of downloads"),
  },
  async ({ limit }) => runAction("get_downloads", { limit })
);

server.tool(
  "download_url",
  "Start downloading a file from a URL in Firefox.",
  {
    url: z.string().url().describe("URL to download"),
    filename: z.string().optional().describe("Optional relative filename inside the Downloads folder"),
  },
  async ({ url, filename }) => runAction("download_url", { url, filename })
);

server.tool(
  "list_windows",
  "List all open Firefox browser windows with dimensions, state, and focus.",
  {},
  async () => runAction("list_windows")
);

server.tool(
  "resize_window",
  "Resize or change the state (normal, minimized, maximized, fullscreen) of a Firefox window.",
  {
    windowId: z.number().int().optional().describe("Optional windowId; defaults to the current window"),
    width: z.number().int().min(200).optional().describe("Target window width in pixels"),
    height: z.number().int().min(200).optional().describe("Target window height in pixels"),
    state: z.enum(["normal", "minimized", "maximized", "fullscreen"]).optional().describe("Window state"),
  },
  async ({ windowId, width, height, state }) =>
    runAction("resize_window", { windowId, width, height, state })
);

server.tool(
  "highlight_element",
  "Smoothly scroll to an element, trace around it with the visual cursor like a teacher's pointer, and highlight it with a glowing frame.",
  {
    selector: z.string().min(1).describe("CSS selector of the element to highlight"),
    label: z.string().optional().describe("Optional short label shown above the highlight frame"),
    durationMs: z
      .number()
      .int()
      .min(300)
      .max(15000)
      .optional()
      .default(3000)
      .describe("How long the highlight frame stays visible in ms"),
    tabId: z.number().int().optional().describe("Optional tabId; defaults to the active tab"),
  },
  async ({ selector, label, durationMs, tabId }) =>
    runAction("highlight_element", { selector, label, durationMs, tabId }, 15000)
);

server.tool(
  "set_human_mode",
  "Enable or disable human-like behavior mode (Bezier mouse curves, randomized click offsets, natural typing cadence, smooth scrolling).",
  {
    enabled: z.boolean().describe("True to enable human-like behavior, false for instant automation"),
    showCursor: z.boolean().optional().describe("Optional: show visual cursor highlight and click ripple on page"),
  },
  async ({ enabled, showCursor }) => runAction("set_human_mode", { enabled, showCursor })
);

server.tool(
  "speak",
  "Speak a voiceover narration aloud (using local Silero neural TTS) and optionally display on-screen subtitles in the active Firefox tab.",
  {
    text: z.string().min(1).describe("Text to speak aloud"),
    voice: z
      .enum(["xenia", "baya", "kseniya", "aidar", "eugene"])
      .optional()
      .default("xenia")
      .describe("Silero Russian speaker voice"),
    showCaption: z.boolean().optional().default(true).describe("Show floating subtitle banner on the page while speaking"),
    tabId: z.number().int().optional().describe("Optional tabId for the subtitle banner"),
  },
  async ({ text, voice, showCaption, tabId }) => {
    const showCap = async (captionText) => {
      if (!showCaption || !bridge.isConnected()) return;
      await bridge.request("show_caption", { text: captionText, tabId }, 5000).catch(() => {});
    };

    const tmpFile = path.join(os.tmpdir(), `firefox-mcp-tts-${Date.now()}-${Math.random().toString(36).slice(2)}.wav`);

    try {
      let engine = "silero";
      try {
        await sileroWorker.synthesize(tmpFile, text, voice);
        await showCap(text);
        try {
          await execFileAsync("mpv", ["--no-video", "--really-quiet", tmpFile], { timeout: 60000 });
        } catch {
          await execFileAsync("aplay", ["-q", tmpFile], { timeout: 60000 });
        }
      } catch {
        engine = "spd-say";
        await showCap(text);
        await execFileAsync("spd-say", ["-w", "-l", "ru", text], { timeout: 60000 });
      }
      return {
        content: [{ type: "text", text: JSON.stringify({ spoken: true, engine, voice, text }, null, 2) }],
      };
    } catch (err) {
      return {
        isError: true,
        content: [{ type: "text", text: `Error (speak): ${err instanceof Error ? err.message : String(err)}` }],
      };
    } finally {
      await showCap("");
      await fs.unlink(tmpFile).catch(() => {});
    }
  }
);

server.tool(
  "play_tour",
  "Pre-synthesize all voiceover steps first, then play a seamless guided presentation (scroll + cursor highlight + subtitles + voice) with zero pauses between steps.",
  {
    steps: z
      .array(
        z.object({
          selector: z.string().optional().describe("Optional CSS selector to scroll to and highlight"),
          label: z.string().optional().describe("Optional label above highlight box"),
          text: z.string().min(1).describe("Narration text for this step"),
        })
      )
      .min(1)
      .max(20)
      .describe("Ordered list of presentation steps"),
    voice: z
      .enum(["xenia", "baya", "kseniya", "aidar", "eugene"])
      .optional()
      .default("xenia")
      .describe("Silero Russian speaker voice"),
    tabId: z.number().int().optional().describe("Optional tabId; defaults to the active tab"),
  },
  async ({ steps, voice, tabId }) => {
    const tmpFiles = [];
    const showCap = async (captionText) => {
      if (!bridge.isConnected()) return;
      await bridge.request("show_caption", { text: captionText, tabId }, 5000).catch(() => {});
    };

    try {
      // Phase 1: pre-synthesize all audio clips first so playback has zero pauses
      for (let i = 0; i < steps.length; i++) {
        const tmpFile = path.join(
          os.tmpdir(),
          `firefox-mcp-tour-${Date.now()}-${i}-${Math.random().toString(36).slice(2)}.wav`
        );
        tmpFiles.push(tmpFile);
        await sileroWorker.synthesize(tmpFile, steps[i].text, voice);
      }

      // Phase 2: execute each step back-to-back seamlessly
      for (let i = 0; i < steps.length; i++) {
        const step = steps[i];
        const audioFile = tmpFiles[i];

        const playPromise = (async () => {
          await showCap(step.text);
          try {
            await execFileAsync("mpv", ["--no-video", "--really-quiet", audioFile], { timeout: 60000 });
          } catch {
            await execFileAsync("aplay", ["-q", audioFile], { timeout: 60000 });
          }
        })();

        const highlightPromise = step.selector && bridge.isConnected()
          ? bridge
              .request(
                "highlight_element",
                { selector: step.selector, label: step.label, durationMs: 6500, tabId },
                15000
              )
              .catch(() => {})
          : Promise.resolve();

        await Promise.all([playPromise, highlightPromise]);
      }

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({ played: true, steps: steps.length, voice }, null, 2),
          },
        ],
      };
    } catch (err) {
      return {
        isError: true,
        content: [{ type: "text", text: `Error (play_tour): ${err instanceof Error ? err.message : String(err)}` }],
      };
    } finally {
      await showCap("");
      await Promise.all(tmpFiles.map((f) => fs.unlink(f).catch(() => {})));
    }
  }
);

server.tool(
  "browser_scenario",
  "Execute a multi-step browser automation scenario in one MCP call (navigate, click, fill, select, press_key, scroll, wait, extract_markdown, extract_js) without intermediate LLM round-trips.",
  {
    tabId: z.number().int().optional().describe("Optional existing tabId"),
    newTabUrl: z.string().url().optional().describe("Optional URL to open in a new tab if tabId is omitted"),
    background: z
      .boolean()
      .optional()
      .default(true)
      .describe("When opening newTabUrl, run in background without stealing focus (default true)"),
    steps: z
      .array(
        z.object({
          action: z.enum([
            "navigate",
            "click",
            "fill",
            "select",
            "press_key",
            "scroll",
            "wait",
            "extract_markdown",
            "extract_js",
          ]),
          selector: z.string().optional(),
          url: z.string().url().optional(),
          value: z.string().optional(),
          label: z.string().optional(),
          index: z.number().int().optional(),
          submit: z.boolean().optional(),
          key: z.string().optional(),
          modifiers: z.array(z.enum(["Control", "Shift", "Alt", "Meta"])).optional(),
          direction: z.enum(["down", "up", "top", "bottom"]).optional(),
          pixels: z.number().int().optional(),
          state: z.enum(["visible", "hidden", "attached"]).optional(),
          timeoutMs: z.number().int().optional(),
          maxLength: z.number().int().optional(),
          code: z.string().optional(),
        })
      )
      .min(1)
      .max(30)
      .describe("Ordered list of scenario steps"),
  },
  async ({ tabId, newTabUrl, background, steps }) =>
    runAction("browser_scenario", { tabId, newTabUrl, background, steps }, 60000)
);

server.tool(
  "search_browser",
  "Search across all open tabs (title, URL, and page text), browser history, and bookmarks in a single call.",
  {
    query: z.string().min(1).describe("Case-insensitive search query"),
    maxResults: z.number().int().min(1).max(100).optional().default(20).describe("Maximum entries per section"),
    searchTabContent: z
      .boolean()
      .optional()
      .default(true)
      .describe("Also search inside the readable text of open tabs"),
  },
  async ({ query, maxResults, searchTabContent }) =>
    runAction("search_browser", { query, maxResults, searchTabContent }, 20000)
);

server.tool(
  "get_page_snapshot",
  "Get a compact, token-efficient accessibility/ref snapshot of visible headings and interactive elements (e.g. '[e12] button \"Submit\"'). Use the returned ref ('e12') directly in click_element, fill_input, hover_element, select_option, or highlight_element.",
  {
    offset: z.number().int().min(0).optional().default(0).describe("Pagination offset"),
    limit: z.number().int().min(10).max(250).optional().default(100).describe("Maximum number of lines to return"),
    tabId: z.number().int().optional().describe("Optional tabId; defaults to the active tab"),
  },
  async ({ offset, limit, tabId }) => runAction("get_page_snapshot", { offset, limit, tabId })
);

server.tool(
  "list_scripts",
  "List all <script> tags loaded on the page (external src URLs and inline script sizes).",
  {
    tabId: z.number().int().optional().describe("Optional tabId; defaults to the active tab"),
  },
  async ({ tabId }) => runAction("list_scripts", { tabId })
);

server.tool(
  "search_scripts",
  "Search for a substring inside inline and external JavaScript files loaded on the page.",
  {
    query: z.string().min(1).describe("Case-insensitive substring to search in JS code"),
    includeExternal: z
      .boolean()
      .optional()
      .default(true)
      .describe("Also fetch and search external <script src> files"),
    maxMatches: z.number().int().min(1).max(50).optional().default(20).describe("Maximum matches to return"),
    tabId: z.number().int().optional().describe("Optional tabId; defaults to the active tab"),
  },
  async ({ query, includeExternal, maxMatches, tabId }) =>
    runAction("search_scripts", { query, includeExternal, maxMatches, tabId }, 30000)
);

async function main() {
  await bridge.start();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  // Warm up Silero TTS worker in the background so first speak() has minimal delay
  sileroWorker.ensureStarted().catch(() => {});
  console.error("[firefox-mcp] MCP stdio server ready");
}

async function shutdown() {
  sileroWorker.close();
  await bridge.close();
  process.exit(0);
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

main().catch((err) => {
  console.error(`[firefox-mcp] Fatal startup error: ${err instanceof Error ? err.stack : err}`);
  process.exit(1);
});
