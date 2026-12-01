import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_PATH = path.resolve(__dirname, "../server/index.js");
const TEST_PORT = 18765;

test("MCP server + WebSocket bridge end-to-end", async (t) => {
  const transport = new StdioClientTransport({
    command: "node",
    args: [SERVER_PATH, "--port", String(TEST_PORT)],
  });

  const client = new Client({ name: "e2e-test-client", version: "1.0.0" });
  await client.connect(transport);

  t.after(async () => {
    await client.close();
  });

  // 1. Verify all expected tools are registered
  const { tools } = await client.listTools();
  const names = tools.map((tool) => tool.name).sort();
  assert.deepEqual(names, [
    "browser_scenario",
    "click_at",
    "click_element",
    "close_tab",
    "delete_cookie",
    "delete_storage",
    "download_url",
    "drag_and_drop",
    "execute_js",
    "fill_input",
    "find_elements",
    "get_bookmarks",
    "get_console_logs",
    "get_cookies",
    "get_downloads",
    "get_history",
    "get_network_requests",
    "get_page_content",
    "get_page_html",
    "get_page_snapshot",
    "get_storage",
    "go_back",
    "go_forward",
    "highlight_element",
    "hover_element",
    "list_scripts",
    "list_tabs",
    "list_windows",
    "navigate",
    "open_tab",
    "play_tour",
    "press_key",
    "reload",
    "resize_window",
    "scroll_page",
    "search_browser",
    "search_scripts",
    "select_option",
    "set_cookie",
    "set_human_mode",
    "set_storage",
    "speak",
    "switch_tab",
    "take_screenshot",
    "upload_file",
    "wait_for_selector",
  ]);

  // 2. Calling a tool without an extension connected returns a clean error
  const disconnectedRes = await client.callTool({ name: "list_tabs", arguments: {} });
  assert.equal(disconnectedRes.isError, true);
  assert.match(disconnectedRes.content[0].text, /not connected/i);

  // 3. Connect a mock Firefox extension over WebSocket
  const ws = new WebSocket(`ws://127.0.0.1:${TEST_PORT}`);
  await new Promise((resolve, reject) => {
    ws.once("open", resolve);
    ws.once("error", reject);
  });

  t.after(() => {
    if (ws.readyState === WebSocket.OPEN) {
      ws.close();
    }
  });

  ws.on("message", (raw) => {
    const req = JSON.parse(raw.toString("utf8"));
    if (req.action === "list_tabs") {
      ws.send(
        JSON.stringify({
          id: req.id,
          ok: true,
          result: [{ tabId: 1, title: "Example", url: "https://example.com", active: true }],
        })
      );
    } else if (req.action === "get_page_content") {
      ws.send(
        JSON.stringify({
          id: req.id,
          ok: true,
          result: { title: "Example", url: "https://example.com", text: "Hello", elements: [] },
        })
      );
    } else if (req.action === "take_screenshot") {
      ws.send(
        JSON.stringify({
          id: req.id,
          ok: true,
          result: { mimeType: "image/png", base64: "iVBORw0KGgo=", tabId: 1 },
        })
      );
    }
  });

  // 4. Verify list_tabs
  const tabsRes = await client.callTool({ name: "list_tabs", arguments: {} });
  assert.equal(tabsRes.isError, undefined);
  const tabs = JSON.parse(tabsRes.content[0].text);
  assert.equal(tabs[0].url, "https://example.com");

  // 5. Verify get_page_content
  const pageRes = await client.callTool({
    name: "get_page_content",
    arguments: { includeElements: false },
  });
  assert.equal(pageRes.isError, undefined);
  const page = JSON.parse(pageRes.content[0].text);
  assert.equal(page.text, "Hello");

  // 6. Verify take_screenshot returns an image content block
  const shotRes = await client.callTool({ name: "take_screenshot", arguments: {} });
  assert.equal(shotRes.isError, undefined);
  assert.equal(shotRes.content[0].type, "image");
  assert.equal(shotRes.content[0].mimeType, "image/png");
  assert.equal(shotRes.content[0].data, "iVBORw0KGgo=");
});
