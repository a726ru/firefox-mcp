// v1.6: удалённый режим — сервер на VPS (wss://…/fxbridge/ws) и токен; пусто — как раньше, ws://127.0.0.1:port.
// В удалённом режиме кабинеты продавцов закрыты всегда (HARD_BLOCK), а allowOnly ограничивает сайты.
// v1.6.1: общий выключатель «Включено» (enabled) — выключено: никаких подключений и попыток переподключения, сайты
// никто не открывает. Расширение — не VPN и не прокси: трафик страниц идёт через обычный интернет этого ПК.
const HARD_BLOCK = [
  "seller.wildberries.ru",
  "seller-auth.wildberries.ru",
  "seller-services.wildberries.ru",
  "seller-weekly-report.wildberries.ru",
  "seller.ozon.ru",
  "partner.market.yandex.ru",
  "pro.avito.ru",
];
const DEFAULT_SETTINGS = {
  enabled: true,
  port: 8765,
  serverUrl: "",
  token: "",
  label: "",
  allowOnly: [],
  allowInteraction: true,
  allowJs: true,
  humanMode: false,
  showCursor: true,
  maskSecrets: true,
  blockedDomains: [
    "online.sberbank.ru",
    "id.tbank.ru",
    "tbank.ru",
    "vtb.ru",
    "alfabank.ru",
    "gosuslugi.ru",
    "mail.google.com",
    "mail.yandex.ru",
    "e.mail.ru",
  ],
};

let settings = { ...DEFAULT_SETTINGS };
let socket = null;
let reconnectTimer = null;
let pingTimer = null;
const actionLogs = [];

// Network request ring buffer
const MAX_NETWORK_LOGS = 300;
const MAX_BODY_BYTES = 32768;
const networkLogs = [];
const pendingRequests = new Map();

function recordNetworkEntry(entry) {
  networkLogs.push(entry);
  if (networkLogs.length > MAX_NETWORK_LOGS) {
    networkLogs.shift();
  }
}

function extractRequestBodyText(reqBody) {
  if (!reqBody) return undefined;
  if (reqBody.formData) {
    return JSON.stringify(reqBody.formData).slice(0, 8192);
  }
  if (Array.isArray(reqBody.raw) && reqBody.raw.length > 0) {
    try {
      const dec = new TextDecoder("utf-8", { fatal: false });
      return reqBody.raw
        .map((part) => (part.bytes ? dec.decode(part.bytes) : ""))
        .join("")
        .slice(0, 8192);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

if (browser.webRequest) {
  browser.webRequest.onBeforeRequest.addListener(
    (details) => {
      const entry = {
        requestId: details.requestId,
        tabId: details.tabId,
        url: details.url,
        method: details.method,
        type: details.type,
        startTime: details.timeStamp,
        timestamp: new Date().toISOString(),
        requestBody: extractRequestBodyText(details.requestBody),
        responseBody: undefined,
        responseHeaders: undefined,
      };
      pendingRequests.set(details.requestId, entry);

      // Passively tee XHR/fetch response bodies in Firefox without altering the stream
      if (
        details.type === "xmlhttprequest" &&
        typeof browser.webRequest.filterResponseData === "function" &&
        !isDomainBlocked(details.url)
      ) {
        try {
          const filter = browser.webRequest.filterResponseData(details.requestId);
          const chunks = [];
          let totalBytes = 0;
          filter.ondata = (event) => {
            filter.write(event.data);
            if (totalBytes < MAX_BODY_BYTES) {
              const slice = event.data.slice(0, MAX_BODY_BYTES - totalBytes);
              chunks.push(new Uint8Array(slice));
              totalBytes += slice.byteLength;
            }
          };
          filter.onstop = () => {
            filter.disconnect();
            if (chunks.length > 0) {
              try {
                const combined = new Uint8Array(totalBytes);
                let offset = 0;
                for (const c of chunks) {
                  combined.set(c, offset);
                  offset += c.byteLength;
                }
                const text = new TextDecoder("utf-8", { fatal: false }).decode(combined);
                // Store only printable/text payloads (skip binary blobs)
                if (!/[\x00-\x08\x0E-\x1F]/.test(text.slice(0, 200))) {
                  entry.responseBody = text;
                }
              } catch {
                // ignore decode errors
              }
            }
          };
          filter.onerror = () => {
            try {
              filter.disconnect();
            } catch {
              // ignore
            }
          };
        } catch {
          // ignore if filterResponseData is unavailable for this request
        }
      }
    },
    { urls: ["<all_urls>"] },
    ["requestBody"]
  );

  browser.webRequest.onHeadersReceived.addListener(
    (details) => {
      const pending = pendingRequests.get(details.requestId);
      if (pending && Array.isArray(details.responseHeaders)) {
        const hdrs = {};
        for (const h of details.responseHeaders) {
          const k = (h.name || "").toLowerCase();
          if (k === "content-type" || k === "set-cookie" || k === "location" || k === "cache-control") {
            hdrs[k] = k === "set-cookie" && settings.maskSecrets ? "•••" : h.value;
          }
        }
        pending.responseHeaders = hdrs;
      }
    },
    { urls: ["<all_urls>"] },
    ["responseHeaders"]
  );

  browser.webRequest.onCompleted.addListener(
    (details) => {
      const pending = pendingRequests.get(details.requestId);
      pendingRequests.delete(details.requestId);
      recordNetworkEntry({
        tabId: details.tabId,
        url: details.url,
        method: details.method,
        type: details.type,
        statusCode: details.statusCode,
        fromCache: details.fromCache,
        timestamp: pending ? pending.timestamp : new Date().toISOString(),
        durationMs: pending ? Math.round(details.timeStamp - pending.startTime) : undefined,
        requestBody: pending ? pending.requestBody : undefined,
        responseBody: pending ? pending.responseBody : undefined,
        responseHeaders: pending ? pending.responseHeaders : undefined,
      });
    },
    { urls: ["<all_urls>"] }
  );

  browser.webRequest.onErrorOccurred.addListener(
    (details) => {
      const pending = pendingRequests.get(details.requestId);
      pendingRequests.delete(details.requestId);
      recordNetworkEntry({
        tabId: details.tabId,
        url: details.url,
        method: details.method,
        type: details.type,
        error: details.error,
        timestamp: pending ? pending.timestamp : new Date().toISOString(),
        durationMs: pending ? Math.round(details.timeStamp - pending.startTime) : undefined,
        requestBody: pending ? pending.requestBody : undefined,
      });
    },
    { urls: ["<all_urls>"] }
  );
}

function addLog(action, status, detail = "") {
  actionLogs.unshift({
    time: new Date().toLocaleTimeString(),
    action,
    status,
    detail,
  });
  if (actionLogs.length > 30) {
    actionLogs.length = 30;
  }
}

function updateBadge(connected) {
  const off = settings.enabled === false;
  browser.browserAction.setBadgeText({ text: off ? "" : connected ? "ON" : "OFF" });
  browser.browserAction.setBadgeBackgroundColor({
    color: connected ? "#16a34a" : "#64748b",
  });
}

function disconnect() {
  clearTimers();
  if (socket) {
    try {
      socket.onclose = null;
      socket.close();
    } catch {
      // ignore
    }
    socket = null;
  }
  updateBadge(false);
}

async function loadSettings() {
  const stored = await browser.storage.local.get(DEFAULT_SETTINGS);
  settings = { ...DEFAULT_SETTINGS, ...stored };
}

function clearTimers() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (pingTimer) {
    clearInterval(pingTimer);
    pingTimer = null;
  }
}

function scheduleReconnect() {
  if (reconnectTimer || settings.enabled === false) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connect();
  }, 2500);
}

function connect() {
  clearTimers();
  if (socket) {
    try {
      socket.onclose = null;
      socket.close();
    } catch {
      // ignore
    }
    socket = null;
  }

  if (settings.enabled === false) {
    updateBadge(false);
    return;
  }
  const remote = String(settings.serverUrl || "").trim();
  if (remote && !/^wss:\/\//i.test(remote)) {
    addLog("connect", "error", "Адрес сервера должен начинаться с wss://");
    updateBadge(false);
    return;
  }
  const url = remote || `ws://127.0.0.1:${settings.port}`;
  try {
    socket = new WebSocket(url);
  } catch {
    updateBadge(false);
    scheduleReconnect();
    return;
  }

  socket.onopen = () => {
    const manifest = browser.runtime.getManifest();
    socket.send(JSON.stringify({ type: "hello", token: settings.token || "", version: manifest.version, label: settings.label || "" }));
    updateBadge(true);
    addLog("connect", "ok", remote ? remote.replace(/\?.*$/, "") : url);
    pingTimer = setInterval(() => {
      if (socket && socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({ type: "ping" }));
      }
    }, 20000);
  };

  socket.onmessage = async (event) => {
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch {
      return;
    }

    if (msg.type === "pong" || !msg.id || !msg.action) {
      return;
    }

    try {
      const result = await handleAction(msg.action, msg.params || {});
      addLog(msg.action, "ok");
      socket.send(JSON.stringify({ id: msg.id, ok: true, result }));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      addLog(msg.action, "error", message);
      socket.send(JSON.stringify({ id: msg.id, ok: false, error: message }));
    }
  };

  socket.onclose = (ev) => {
    if (ev && ev.code === 4401) addLog("connect", "error", "Сервер не принял токен — проверьте токен в меню");
    updateBadge(false);
    clearTimers();
    scheduleReconnect();
  };

  socket.onerror = () => {
    updateBadge(false);
  };
}

function requireInteraction() {
  if (!settings.allowInteraction) {
    throw new Error("Page interaction is disabled in Firefox MCP Bridge popup settings");
  }
}

function hostMatches(host, list) {
  for (const raw of list || []) {
    const dom = String(raw || "").trim().toLowerCase();
    if (dom && (host === dom || host.endsWith(`.${dom}`))) return true;
  }
  return false;
}

function isDomainBlocked(url) {
  if (url && settings.serverUrl) {
    try {
      const u = new URL(url);
      const host = u.hostname.toLowerCase();
      if (u.protocol === "http:" || u.protocol === "https:") {
        if (hostMatches(host, HARD_BLOCK)) return host;
        if (Array.isArray(settings.allowOnly) && settings.allowOnly.length && !hostMatches(host, settings.allowOnly)) {
          return host;
        }
      }
    } catch {
      // ignore
    }
  }
  if (!url || !Array.isArray(settings.blockedDomains) || settings.blockedDomains.length === 0) {
    return null;
  }
  try {
    const host = new URL(url).hostname.toLowerCase();
    for (const raw of settings.blockedDomains) {
      const dom = String(raw || "").trim().toLowerCase();
      if (!dom) continue;
      if (host === dom || host.endsWith(`.${dom}`)) {
        return host;
      }
    }
  } catch {
    return null;
  }
  return null;
}

function assertDomainAllowed(url) {
  const blocked = isDomainBlocked(url);
  if (blocked) {
    throw new Error(`Access blocked by privacy policy for domain: ${blocked}`);
  }
}

function maskSecretsInText(str) {
  if (!settings.maskSecrets || typeof str !== "string" || !str) return str;
  return str
    .replace(/\b(sk-[A-Za-z0-9_-]{16,})\b/g, "sk-•••")
    .replace(/\b(gh[pousr]_[A-Za-z0-9]{20,})\b/g, "gh_•••")
    .replace(/\b(Bearer\s+)[A-Za-z0-9._-]{16,}\b/gi, "$1•••")
    .replace(/\b(eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/g, "jwt_•••")
    .replace(/\b(AKIA[0-9A-Z]{16})\b/g, "AKIA•••");
}

function maskDeep(val) {
  if (!settings.maskSecrets) return val;
  if (typeof val === "string") return maskSecretsInText(val);
  if (Array.isArray(val)) return val.map(maskDeep);
  if (val && typeof val === "object") {
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      out[k] = maskDeep(v);
    }
    return out;
  }
  return val;
}

async function resolveTab(tabId) {
  const tab =
    typeof tabId === "number"
      ? await browser.tabs.get(tabId)
      : (await browser.tabs.query({ active: true, currentWindow: true }))[0];
  if (!tab) {
    throw new Error("No active tab found");
  }
  assertDomainAllowed(tab.url);
  return tab;
}

function waitForTabComplete(tabId, timeoutMs = 25000) {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      browser.tabs.onUpdated.removeListener(onUpdated);
      clearTimeout(timer);
      resolve();
    };

    const onUpdated = (updatedId, info) => {
      if (updatedId === tabId && info.status === "complete") {
        finish();
      }
    };

    const timer = setTimeout(finish, timeoutMs);
    browser.tabs.onUpdated.addListener(onUpdated);
  });
}

async function runInTab(tabId, fn, args = []) {
  const serializedArgs = JSON.stringify(args);
  const code = `(${fn.toString()})(...${serializedArgs})`;
  const results = await browser.tabs.executeScript(tabId, { code });
  return results ? results[0] : null;
}

/**
 * Shared in-page helper code injected into runInTab calls that need CSS selectors or visibility checks.
 */
function pageDomHelpers() {
  function getCssSelector(el) {
    if (el.id && /^[A-Za-z_][\w-]*$/.test(el.id)) {
      return `#${CSS.escape(el.id)}`;
    }
    const testId = el.getAttribute("data-testid");
    if (testId) {
      return `[data-testid="${CSS.escape(testId)}"]`;
    }
    const name = el.getAttribute("name");
    if (name && document.querySelectorAll(`[name="${CSS.escape(name)}"]`).length === 1) {
      return `${el.tagName.toLowerCase()}[name="${CSS.escape(name)}"]`;
    }
    const parts = [];
    let current = el;
    while (current && current.nodeType === Node.ELEMENT_NODE && current !== document.body) {
      let selector = current.tagName.toLowerCase();
      const parent = current.parentElement;
      if (parent) {
        const siblings = Array.from(parent.children).filter(
          (c) => c.tagName === current.tagName
        );
        if (siblings.length > 1) {
          selector += `:nth-of-type(${siblings.indexOf(current) + 1})`;
        }
      }
      parts.unshift(selector);
      if (current.id && /^[A-Za-z_][\w-]*$/.test(current.id)) {
        parts[0] = `#${CSS.escape(current.id)}`;
        break;
      }
      current = parent;
    }
    return parts.join(" > ");
  }

  function isVisible(el) {
    const rect = el.getBoundingClientRect();
    const style = window.getComputedStyle(el);
    return (
      rect.width > 0 &&
      rect.height > 0 &&
      style.visibility !== "hidden" &&
      style.display !== "none"
    );
  }

  return { getCssSelector, isVisible };
}

/**
 * Shared in-page helper for human-like mouse trajectories, delays, and typing cadence.
 */
function humanDomHelpers() {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const rand = (min, max) => min + Math.random() * (max - min);

  function getOverlayCursor(show) {
    if (!show || !document.body) return null;
    let el = document.getElementById("__firefox_mcp_cursor");
    if (!el) {
      el = document.createElement("div");
      el.id = "__firefox_mcp_cursor";
      el.style.cssText = [
        "position:fixed",
        "left:0",
        "top:0",
        "width:16px",
        "height:16px",
        "border-radius:50%",
        "background:rgba(124,58,237,0.85)",
        "border:2px solid #ffffff",
        "box-shadow:0 0 12px rgba(124,58,237,0.85)",
        "pointer-events:none",
        "z-index:2147483647",
        "transform:translate(-50%,-50%) scale(1)",
        "transition:opacity 0.25s ease,transform 0.1s ease",
        "opacity:0",
      ].join(";");
      document.body.appendChild(el);
    }
    clearTimeout(window.__firefoxMcpCursorHideTimer);
    el.style.opacity = "1";
    return el;
  }

  function scheduleFade(cursorEl) {
    if (!cursorEl) return;
    clearTimeout(window.__firefoxMcpCursorHideTimer);
    window.__firefoxMcpCursorHideTimer = setTimeout(() => {
      cursorEl.style.opacity = "0";
    }, 1800);
  }

  function spawnClickRipple(x, y) {
    if (!document.body) return;
    const ring = document.createElement("div");
    ring.style.cssText = [
      "position:fixed",
      `left:${x}px`,
      `top:${y}px`,
      "width:12px",
      "height:12px",
      "border-radius:50%",
      "border:2px solid rgba(124,58,237,0.95)",
      "pointer-events:none",
      "z-index:2147483647",
      "transform:translate(-50%,-50%) scale(1)",
      "opacity:0.95",
      "transition:transform 0.35s ease-out,opacity 0.35s ease-out",
    ].join(";");
    document.body.appendChild(ring);
    requestAnimationFrame(() => {
      ring.style.transform = "translate(-50%,-50%) scale(3)";
      ring.style.opacity = "0";
    });
    setTimeout(() => ring.remove(), 380);
  }

  function pickPointInRect(rect) {
    const padX = Math.max(2, rect.width * 0.2);
    const padY = Math.max(2, rect.height * 0.2);
    const x = rect.left + rand(padX, Math.max(padX + 1, rect.width - padX));
    const y = rect.top + rand(padY, Math.max(padY + 1, rect.height - padY));
    return { x: Math.round(x), y: Math.round(y) };
  }

  async function bezierMove(targetX, targetY, showCursor = true) {
    const cur = window.__firefoxMcpCursor || {
      x: Math.round(window.innerWidth * rand(0.3, 0.7)),
      y: Math.round(window.innerHeight * rand(0.3, 0.7)),
    };
    const x0 = cur.x;
    const y0 = cur.y;
    const dx = targetX - x0;
    const dy = targetY - y0;
    const dist = Math.hypot(dx, dy);
    const steps = Math.min(20, Math.max(6, Math.round(dist / 35)));

    const cp1x = x0 + dx * rand(0.2, 0.45) + rand(-40, 40);
    const cp1y = y0 + dy * rand(0.2, 0.45) + rand(-40, 40);
    const cp2x = x0 + dx * rand(0.55, 0.85) + rand(-25, 25);
    const cp2y = y0 + dy * rand(0.55, 0.85) + rand(-25, 25);

    const overlay = getOverlayCursor(showCursor);

    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      const u = 1 - t;
      const x = Math.round(u * u * u * x0 + 3 * u * u * t * cp1x + 3 * u * t * t * cp2x + t * t * t * targetX);
      const y = Math.round(u * u * u * y0 + 3 * u * u * t * cp1y + 3 * u * t * t * cp2y + t * t * t * targetY);
      if (overlay) {
        overlay.style.left = `${x}px`;
        overlay.style.top = `${y}px`;
      }
      const el = document.elementFromPoint(x, y) || document.body;
      const opts = { bubbles: true, cancelable: true, view: window, clientX: x, clientY: y };
      el.dispatchEvent(new PointerEvent("pointermove", opts));
      el.dispatchEvent(new MouseEvent("mousemove", opts));
      window.__firefoxMcpCursor = { x, y };
      await sleep(rand(8, 22));
    }
    scheduleFade(overlay);
  }

  async function humanClick(el, point, button = 0, clickCount = 1, showCursor = true) {
    await bezierMove(point.x, point.y, showCursor);
    const overlay = getOverlayCursor(showCursor);
    if (overlay) {
      overlay.style.transform = "translate(-50%,-50%) scale(0.75)";
      spawnClickRipple(point.x, point.y);
    }
    const opts = {
      bubbles: true,
      cancelable: true,
      view: window,
      clientX: point.x,
      clientY: point.y,
      button,
    };
    el.dispatchEvent(new PointerEvent("pointerover", opts));
    el.dispatchEvent(new MouseEvent("mouseover", opts));
    el.dispatchEvent(new PointerEvent("pointerdown", opts));
    el.dispatchEvent(new MouseEvent("mousedown", opts));
    await sleep(rand(40, 110));
    if (overlay) {
      overlay.style.transform = "translate(-50%,-50%) scale(1)";
      scheduleFade(overlay);
    }
    el.dispatchEvent(new PointerEvent("pointerup", opts));
    el.dispatchEvent(new MouseEvent("mouseup", opts));
    if (button === 2) {
      el.dispatchEvent(new MouseEvent("contextmenu", opts));
    } else {
      el.dispatchEvent(new MouseEvent("click", { ...opts, detail: 1 }));
      if (clickCount === 2) {
        await sleep(rand(60, 130));
        if (overlay) spawnClickRipple(point.x, point.y);
        el.dispatchEvent(new MouseEvent("click", { ...opts, detail: 2 }));
        el.dispatchEvent(new MouseEvent("dblclick", { ...opts, detail: 2 }));
      }
    }
  }

  return { sleep, rand, pickPointInRect, bezierMove, humanClick };
}

async function handleAction(action, params) {
  switch (action) {
    case "list_tabs": {
      const tabs = await browser.tabs.query({});
      return tabs.map((t) => ({
        tabId: t.id,
        windowId: t.windowId,
        active: t.active,
        title: t.title,
        url: t.url,
      }));
    }

    case "switch_tab": {
      const tab = await browser.tabs.update(params.tabId, { active: true });
      await browser.windows.update(tab.windowId, { focused: true });
      return { tabId: tab.id, title: tab.title, url: tab.url };
    }

    case "open_tab": {
      assertDomainAllowed(params.url);
      const tab = await browser.tabs.create({
        url: params.url,
        active: params.active !== false,
      });
      await waitForTabComplete(tab.id);
      const updated = await browser.tabs.get(tab.id);
      return { tabId: updated.id, title: updated.title, url: updated.url };
    }

    case "close_tab": {
      await browser.tabs.remove(params.tabId);
      return { closed: params.tabId };
    }

    case "navigate": {
      assertDomainAllowed(params.url);
      const tab = await resolveTab(params.tabId);
      const waitPromise = waitForTabComplete(tab.id);
      await browser.tabs.update(tab.id, { url: params.url });
      await waitPromise;
      const updated = await browser.tabs.get(tab.id);
      return { tabId: updated.id, title: updated.title, url: updated.url };
    }

    case "go_back": {
      const tab = await resolveTab(params.tabId);
      const waitPromise = waitForTabComplete(tab.id, 10000);
      await browser.tabs.goBack(tab.id);
      await waitPromise;
      const updated = await browser.tabs.get(tab.id);
      return { tabId: updated.id, title: updated.title, url: updated.url };
    }

    case "go_forward": {
      const tab = await resolveTab(params.tabId);
      const waitPromise = waitForTabComplete(tab.id, 10000);
      await browser.tabs.goForward(tab.id);
      await waitPromise;
      const updated = await browser.tabs.get(tab.id);
      return { tabId: updated.id, title: updated.title, url: updated.url };
    }

    case "reload": {
      const tab = await resolveTab(params.tabId);
      const waitPromise = waitForTabComplete(tab.id);
      await browser.tabs.reload(tab.id, { bypassCache: Boolean(params.bypassCache) });
      await waitPromise;
      const updated = await browser.tabs.get(tab.id);
      return { tabId: updated.id, title: updated.title, url: updated.url };
    }

    case "get_page_content": {
      const tab = await resolveTab(params.tabId);
      const includeElements = params.includeElements !== false;
      const maxTextLength = params.maxTextLength || 20000;
      const format = params.format === "markdown" ? "markdown" : "text";
      const doMask = settings.maskSecrets !== false;

      const res = await runInTab(
        tab.id,
        (incEl, maxLen, fmt, maskInputs, helperSource) => {
          const { getCssSelector, isVisible } = new Function(`return (${helperSource})()`)();

          function extractMarkdown() {
            const root =
              document.querySelector("main, article, [role='main']") || document.body;
            if (!root) return "";
            const skipTags = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "SVG", "NAV", "FOOTER", "ASIDE"]);
            const lines = [];
            const walk = (node) => {
              if (!node || node.nodeType !== Node.ELEMENT_NODE) return;
              if (skipTags.has(node.tagName) || node.getAttribute("aria-hidden") === "true") return;
              const tag = node.tagName;
              if (/^H[1-4]$/.test(tag)) {
                const t = (node.innerText || "").replace(/\s+/g, " ").trim();
                if (t) lines.push(`${"#".repeat(Number(tag[1]))} ${t}`);
                return;
              }
              if (tag === "LI") {
                const t = (node.innerText || "").replace(/\s+/g, " ").trim();
                if (t) lines.push(`- ${t}`);
                return;
              }
              if (tag === "PRE" || tag === "CODE") {
                const t = (node.innerText || "").trim();
                if (t && tag === "PRE") {
                  lines.push("```\n" + t + "\n```");
                  return;
                }
              }
              if (tag === "P" || tag === "BLOCKQUOTE") {
                const t = (node.innerText || "").replace(/\s+/g, " ").trim();
                if (t) lines.push(t);
                return;
              }
              if (tag === "A" && node.href) {
                const t = (node.innerText || "").replace(/\s+/g, " ").trim();
                if (t) lines.push(`[${t}](${node.href})`);
                return;
              }
              for (const child of node.children) {
                walk(child);
              }
            };
            walk(root);
            return lines.join("\n\n").replace(/\n{3,}/g, "\n\n").trim();
          }

          const rawText = fmt === "markdown" ? extractMarkdown() : ((document.body && document.body.innerText) || "");
          const text = rawText.slice(0, maxLen);

          let elements = [];
          if (incEl) {
            const nodes = document.querySelectorAll(
              'a[href], button, input, textarea, select, [contenteditable="true"], [role="button"], [role="link"], [role="textbox"], [role="checkbox"], [role="menuitem"], [role="tab"]'
            );
            for (const el of nodes) {
              if (!isVisible(el)) continue;
              if (elements.length >= 150) break;
              const tag = el.tagName.toLowerCase();
              const inputType = (el.getAttribute("type") || "").toLowerCase();
              const autoComplete = (el.getAttribute("autocomplete") || "").toLowerCase();
              const isSensitive =
                inputType === "password" ||
                /one-time-code|cc-number|cc-csc|current-password|new-password/.test(autoComplete);
              const rect = el.getBoundingClientRect();
              const rawLabel =
                maskInputs && isSensitive && el.value
                  ? "•••"
                  : el.innerText ||
                    el.value ||
                    el.getAttribute("aria-label") ||
                    el.getAttribute("placeholder") ||
                    el.getAttribute("title") ||
                    "";
              const labelText = rawLabel.replace(/\s+/g, " ").trim().slice(0, 100);

              elements.push({
                tag,
                type: el.getAttribute("type") || undefined,
                role: el.getAttribute("role") || undefined,
                text: labelText || undefined,
                href: tag === "a" ? el.href : undefined,
                disabled: el.disabled || el.getAttribute("aria-disabled") === "true" || undefined,
                checked: typeof el.checked === "boolean" ? el.checked : undefined,
                rect: {
                  x: Math.round(rect.left + rect.width / 2),
                  y: Math.round(rect.top + rect.height / 2),
                  width: Math.round(rect.width),
                  height: Math.round(rect.height),
                },
                selector: getCssSelector(el),
              });
            }
          }

          return {
            title: document.title,
            url: window.location.href,
            format: fmt,
            viewport: {
              width: window.innerWidth,
              height: window.innerHeight,
              scrollX: window.scrollX,
              scrollY: window.scrollY,
              scrollWidth: document.documentElement.scrollWidth,
              scrollHeight: document.documentElement.scrollHeight,
              devicePixelRatio: window.devicePixelRatio || 1,
            },
            textLength: rawText.length,
            truncated: rawText.length > maxLen,
            text,
            elements,
          };
        },
        [includeElements, maxTextLength, format, doMask, pageDomHelpers.toString()]
      );
      return maskDeep(res);
    }

    case "find_elements": {
      const tab = await resolveTab(params.tabId);
      const limit = params.limit || 50;
      return await runInTab(
        tab.id,
        (selector, query, role, maxItems, helperSource) => {
          const { getCssSelector, isVisible } = new Function(`return (${helperSource})()`)();
          const candidates = selector
            ? Array.from(document.querySelectorAll(selector))
            : Array.from(document.querySelectorAll("*"));
          const needle = query ? query.toLowerCase() : null;
          const results = [];

          for (const el of candidates) {
            if (results.length >= maxItems) break;
            if (role && el.getAttribute("role") !== role) continue;

            const text = (
              el.innerText ||
              el.value ||
              el.getAttribute("aria-label") ||
              el.getAttribute("placeholder") ||
              el.getAttribute("title") ||
              ""
            )
              .replace(/\s+/g, " ")
              .trim();

            if (needle) {
              // Avoid matching huge parent containers when searching by text unless they have direct text
              if (!text.toLowerCase().includes(needle)) continue;
              if (!selector && el.children.length > 0) {
                const childMatches = Array.from(el.children).some((c) =>
                  (c.innerText || "").toLowerCase().includes(needle)
                );
                if (childMatches) continue;
              }
            }

            const rect = el.getBoundingClientRect();
            results.push({
              tag: el.tagName.toLowerCase(),
              visible: isVisible(el),
              text: text.slice(0, 150) || undefined,
              role: el.getAttribute("role") || undefined,
              href: el.tagName === "A" ? el.href : undefined,
              rect: {
                x: Math.round(rect.left + rect.width / 2),
                y: Math.round(rect.top + rect.height / 2),
                width: Math.round(rect.width),
                height: Math.round(rect.height),
              },
              selector: getCssSelector(el),
            });
          }

          return { count: results.length, elements: results };
        },
        [params.selector || null, params.query || null, params.role || null, limit, pageDomHelpers.toString()]
      );
    }

    case "get_page_html": {
      const tab = await resolveTab(params.tabId);
      const maxLength = params.maxLength || 50000;
      return await runInTab(
        tab.id,
        (selector, outer, maxLen) => {
          const target = selector ? document.querySelector(selector) : document.documentElement;
          if (!target) {
            throw new Error(`Element not found for selector: ${selector}`);
          }
          const html = outer !== false ? target.outerHTML : target.innerHTML;
          return {
            length: html.length,
            truncated: html.length > maxLen,
            html: html.slice(0, maxLen),
          };
        },
        [params.selector || null, params.outer !== false, maxLength]
      );
    }

    case "wait_for_selector": {
      const tab = await resolveTab(params.tabId);
      const state = params.state || "visible";
      const timeoutMs = params.timeoutMs || 10000;
      const deadline = Date.now() + timeoutMs;

      while (Date.now() < deadline) {
        const matched = await runInTab(
          tab.id,
          (selector, targetState) => {
            const el = document.querySelector(selector);
            if (targetState === "hidden") {
              if (!el) return true;
              const rect = el.getBoundingClientRect();
              const style = window.getComputedStyle(el);
              return rect.width === 0 || rect.height === 0 || style.visibility === "hidden" || style.display === "none";
            }
            if (!el) return false;
            if (targetState === "attached") return true;
            const rect = el.getBoundingClientRect();
            const style = window.getComputedStyle(el);
            return rect.width > 0 && rect.height > 0 && style.visibility !== "hidden" && style.display !== "none";
          },
          [params.selector, state]
        );
        if (matched) {
          return { found: true, selector: params.selector, state };
        }
        await new Promise((r) => setTimeout(r, 200));
      }
      throw new Error(`Timed out after ${timeoutMs}ms waiting for selector "${params.selector}" (${state})`);
    }

    case "click_element": {
      requireInteraction();
      const tab = await resolveTab(params.tabId);
      const isHuman = Boolean(settings.humanMode);
      const showCursor = settings.showCursor !== false;
      return await runInTab(
        tab.id,
        async (selector, human, helperSrc, showVis) => {
          const refM = /^@?(e\d+)$/i.exec(String(selector).trim());
          const el = refM
            ? document.querySelector(`[data-mcp-ref="${refM[1].toLowerCase()}"]`)
            : document.querySelector(selector);
          if (!el) {
            throw new Error(`Element not found for selector: ${selector}`);
          }
          if (!human) {
            el.scrollIntoView({ behavior: "instant", block: "center" });
            el.click();
            return { clicked: selector, tag: el.tagName.toLowerCase() };
          }
          const { sleep, rand, pickPointInRect, humanClick } = new Function(`return (${helperSrc})()`)();
          el.scrollIntoView({ behavior: "smooth", block: "center" });
          await sleep(rand(180, 380));
          const pt = pickPointInRect(el.getBoundingClientRect());
          await humanClick(el, pt, 0, 1, showVis);
          return { clicked: selector, tag: el.tagName.toLowerCase(), human: true, point: pt };
        },
        [params.selector, isHuman, isHuman ? humanDomHelpers.toString() : "", showCursor]
      );
    }

    case "click_at": {
      requireInteraction();
      const tab = await resolveTab(params.tabId);
      const isHuman = Boolean(settings.humanMode);
      const showCursor = settings.showCursor !== false;
      return await runInTab(
        tab.id,
        async (x, y, button, clickCount, human, helperSrc, showVis) => {
          const el = document.elementFromPoint(x, y);
          if (!el) {
            throw new Error(`No element found at coordinates (${x}, ${y})`);
          }
          const btnCode = button === "right" ? 2 : button === "middle" ? 1 : 0;
          if (human) {
            const { humanClick, rand } = new Function(`return (${helperSrc})()`)();
            const pt = {
              x: Math.round(x + rand(-2, 2)),
              y: Math.round(y + rand(-2, 2)),
            };
            await humanClick(el, pt, btnCode, clickCount, showVis);
            return {
              x: pt.x,
              y: pt.y,
              button,
              clickCount,
              human: true,
              tag: el.tagName.toLowerCase(),
              text: (el.innerText || "").trim().slice(0, 80) || undefined,
            };
          }
          const opts = {
            bubbles: true,
            cancelable: true,
            view: window,
            clientX: x,
            clientY: y,
            button: btnCode,
          };
          el.dispatchEvent(new PointerEvent("pointerdown", opts));
          el.dispatchEvent(new MouseEvent("mousedown", opts));
          el.dispatchEvent(new PointerEvent("pointerup", opts));
          el.dispatchEvent(new MouseEvent("mouseup", opts));
          if (btnCode === 2) {
            el.dispatchEvent(new MouseEvent("contextmenu", opts));
          } else {
            el.dispatchEvent(new MouseEvent("click", { ...opts, detail: 1 }));
            if (clickCount === 2) {
              el.dispatchEvent(new MouseEvent("click", { ...opts, detail: 2 }));
              el.dispatchEvent(new MouseEvent("dblclick", { ...opts, detail: 2 }));
            }
          }
          return {
            x,
            y,
            button,
            clickCount,
            tag: el.tagName.toLowerCase(),
            text: (el.innerText || "").trim().slice(0, 80) || undefined,
          };
        },
        [params.x, params.y, params.button || "left", params.clickCount || 1, isHuman, isHuman ? humanDomHelpers.toString() : "", showCursor]
      );
    }

    case "hover_element": {
      requireInteraction();
      const tab = await resolveTab(params.tabId);
      const isHuman = Boolean(settings.humanMode);
      const showCursor = settings.showCursor !== false;
      return await runInTab(
        tab.id,
        async (selector, human, helperSrc, showVis) => {
          const refM = /^@?(e\d+)$/i.exec(String(selector).trim());
          const el = refM
            ? document.querySelector(`[data-mcp-ref="${refM[1].toLowerCase()}"]`)
            : document.querySelector(selector);
          if (!el) {
            throw new Error(`Element not found for selector: ${selector}`);
          }
          if (human) {
            const { sleep, rand, pickPointInRect, bezierMove } = new Function(`return (${helperSrc})()`)();
            el.scrollIntoView({ behavior: "smooth", block: "center" });
            await sleep(rand(150, 320));
            const pt = pickPointInRect(el.getBoundingClientRect());
            await bezierMove(pt.x, pt.y, showVis);
            const opts = { bubbles: true, cancelable: true, view: window, clientX: pt.x, clientY: pt.y };
            el.dispatchEvent(new PointerEvent("pointerover", opts));
            el.dispatchEvent(new PointerEvent("pointerenter", { ...opts, bubbles: false }));
            el.dispatchEvent(new MouseEvent("mouseover", opts));
            el.dispatchEvent(new MouseEvent("mouseenter", { ...opts, bubbles: false }));
            return { hovered: selector, tag: el.tagName.toLowerCase(), human: true };
          }
          el.scrollIntoView({ behavior: "instant", block: "center" });
          const rect = el.getBoundingClientRect();
          const opts = {
            bubbles: true,
            cancelable: true,
            view: window,
            clientX: rect.left + rect.width / 2,
            clientY: rect.top + rect.height / 2,
          };
          el.dispatchEvent(new PointerEvent("pointerover", opts));
          el.dispatchEvent(new PointerEvent("pointerenter", { ...opts, bubbles: false }));
          el.dispatchEvent(new MouseEvent("mouseover", opts));
          el.dispatchEvent(new MouseEvent("mouseenter", { ...opts, bubbles: false }));
          el.dispatchEvent(new MouseEvent("mousemove", opts));
          return { hovered: selector, tag: el.tagName.toLowerCase() };
        },
        [params.selector, isHuman, isHuman ? humanDomHelpers.toString() : "", showCursor]
      );
    }

    case "fill_input": {
      requireInteraction();
      const tab = await resolveTab(params.tabId);
      const isHuman = Boolean(settings.humanMode);
      const showCursor = settings.showCursor !== false;
      return await runInTab(
        tab.id,
        async (selector, value, submit, human, helperSrc, showVis) => {
          const refM = /^@?(e\d+)$/i.exec(String(selector).trim());
          const el = refM
            ? document.querySelector(`[data-mcp-ref="${refM[1].toLowerCase()}"]`)
            : document.querySelector(selector);
          if (!el) {
            throw new Error(`Element not found for selector: ${selector}`);
          }
          el.scrollIntoView({ behavior: human ? "smooth" : "instant", block: "center" });
          if (human) {
            const { sleep, rand, pickPointInRect, humanClick } = new Function(`return (${helperSrc})()`)();
            await sleep(rand(150, 320));
            await humanClick(el, pickPointInRect(el.getBoundingClientRect()), 0, 1, showVis);
            await sleep(rand(80, 180));
          }
          el.focus();

          const setNativeValue = (target, val) => {
            const proto =
              target.tagName === "TEXTAREA"
                ? window.HTMLTextAreaElement.prototype
                : target.tagName === "SELECT"
                ? window.HTMLSelectElement.prototype
                : window.HTMLInputElement.prototype;
            const descriptor = Object.getOwnPropertyDescriptor(proto, "value");
            if (descriptor && descriptor.set) {
              descriptor.set.call(target, val);
            } else {
              target.value = val;
            }
          };

          if (el.isContentEditable) {
            if (human) {
              const { sleep, rand } = new Function(`return (${helperSrc})()`)();
              el.textContent = "";
              for (const ch of value) {
                el.dispatchEvent(new KeyboardEvent("keydown", { key: ch, bubbles: true }));
                el.textContent += ch;
                el.dispatchEvent(new InputEvent("input", { bubbles: true, data: ch, inputType: "insertText" }));
                el.dispatchEvent(new KeyboardEvent("keyup", { key: ch, bubbles: true }));
                await sleep(ch === " " || /[.,!?]/.test(ch) ? rand(70, 160) : rand(35, 110));
              }
            } else {
              el.textContent = value;
              el.dispatchEvent(new InputEvent("input", { bubbles: true, data: value, inputType: "insertText" }));
            }
            el.dispatchEvent(new Event("change", { bubbles: true }));
          } else if (el.tagName === "INPUT" && (el.type === "checkbox" || el.type === "radio")) {
            const desired = value === "true" || value === "1" || value === "on";
            if (el.checked !== desired) {
              el.click();
            }
          } else if (human && el.tagName !== "SELECT") {
            const { sleep, rand } = new Function(`return (${helperSrc})()`)();
            setNativeValue(el, "");
            el.dispatchEvent(new Event("input", { bubbles: true }));
            let current = "";
            for (const ch of value) {
              current += ch;
              el.dispatchEvent(new KeyboardEvent("keydown", { key: ch, bubbles: true }));
              setNativeValue(el, current);
              el.dispatchEvent(new InputEvent("input", { bubbles: true, data: ch, inputType: "insertText" }));
              el.dispatchEvent(new KeyboardEvent("keyup", { key: ch, bubbles: true }));
              await sleep(ch === " " || /[.,!?]/.test(ch) ? rand(70, 160) : rand(35, 110));
            }
            el.dispatchEvent(new Event("change", { bubbles: true }));
          } else {
            setNativeValue(el, value);
            el.dispatchEvent(new Event("input", { bubbles: true }));
            el.dispatchEvent(new Event("change", { bubbles: true }));
          }

          if (submit) {
            if (human) {
              const { sleep, rand } = new Function(`return (${helperSrc})()`)();
              await sleep(rand(150, 320));
            }
            el.dispatchEvent(
              new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, bubbles: true })
            );
            el.dispatchEvent(
              new KeyboardEvent("keyup", { key: "Enter", code: "Enter", keyCode: 13, bubbles: true })
            );
            if (el.form && typeof el.form.requestSubmit === "function") {
              el.form.requestSubmit();
            } else if (el.form) {
              el.form.submit();
            }
          }

          return { filled: selector, valueLength: value.length, submitted: Boolean(submit), human };
        },
        [params.selector, params.value, Boolean(params.submit), isHuman, isHuman ? humanDomHelpers.toString() : "", showCursor]
      );
    }

    case "select_option": {
      requireInteraction();
      const tab = await resolveTab(params.tabId);
      return await runInTab(
        tab.id,
        (selector, value, label, index) => {
          const refM = /^@?(e\d+)$/i.exec(String(selector).trim());
          const el = refM
            ? document.querySelector(`[data-mcp-ref="${refM[1].toLowerCase()}"]`)
            : document.querySelector(selector);
          if (!el || el.tagName !== "SELECT") {
            throw new Error(`Select element not found for selector: ${selector}`);
          }
          el.scrollIntoView({ behavior: "instant", block: "center" });
          const options = Array.from(el.options);
          let target = null;
          if (typeof value === "string") {
            target = options.find((o) => o.value === value);
          } else if (typeof label === "string") {
            target = options.find((o) => o.text.trim() === label || o.label === label);
          } else if (typeof index === "number") {
            target = options[index];
          }
          if (!target) {
            throw new Error("Matching option not found in <select>");
          }
          el.value = target.value;
          el.dispatchEvent(new Event("input", { bubbles: true }));
          el.dispatchEvent(new Event("change", { bubbles: true }));
          return { selectedValue: target.value, selectedText: target.text.trim() };
        },
        [params.selector, params.value ?? null, params.label ?? null, params.index ?? null]
      );
    }

    case "press_key": {
      requireInteraction();
      const tab = await resolveTab(params.tabId);
      return await runInTab(
        tab.id,
        (key, modifiers, selector) => {
          const target = selector ? document.querySelector(selector) : document.activeElement || document.body;
          if (!target) {
            throw new Error(`Target element not found for selector: ${selector}`);
          }
          if (selector && typeof target.focus === "function") {
            target.focus();
          }
          const mods = new Set(modifiers || []);
          const opts = {
            key,
            code: key.length === 1 ? `Key${key.toUpperCase()}` : key,
            keyCode: key === "Enter" ? 13 : key === "Escape" ? 27 : key === "Tab" ? 9 : key.charCodeAt(0),
            ctrlKey: mods.has("Control"),
            shiftKey: mods.has("Shift"),
            altKey: mods.has("Alt"),
            metaKey: mods.has("Meta"),
            bubbles: true,
            cancelable: true,
          };
          target.dispatchEvent(new KeyboardEvent("keydown", opts));
          if (key === "Enter" || key.length === 1) {
            target.dispatchEvent(new KeyboardEvent("keypress", opts));
          }
          target.dispatchEvent(new KeyboardEvent("keyup", opts));
          if (key === "Enter" && target.form && typeof target.form.requestSubmit === "function") {
            target.form.requestSubmit();
          }
          return { pressed: key, targetTag: target.tagName.toLowerCase() };
        },
        [params.key, params.modifiers || [], params.selector || null]
      );
    }

    case "scroll_page": {
      requireInteraction();
      const tab = await resolveTab(params.tabId);
      const isHuman = Boolean(settings.humanMode);
      return await runInTab(
        tab.id,
        async (direction, pixels, selector, human) => {
          const behavior = human ? "smooth" : "instant";
          if (selector) {
            const el = document.querySelector(selector);
            if (!el) throw new Error(`Element not found for selector: ${selector}`);
            el.scrollIntoView({ behavior, block: "center" });
          } else if (direction === "top") {
            window.scrollTo({ top: 0, behavior });
          } else if (direction === "bottom") {
            window.scrollTo({ top: document.documentElement.scrollHeight, behavior });
          } else if (direction === "up") {
            window.scrollBy({ top: -Math.abs(pixels), behavior });
          } else {
            window.scrollBy({ top: Math.abs(pixels), behavior });
          }
          if (human) {
            await new Promise((r) => setTimeout(r, 250 + Math.random() * 200));
          }
          return {
            scrollX: window.scrollX,
            scrollY: window.scrollY,
            scrollHeight: document.documentElement.scrollHeight,
            human,
          };
        },
        [params.direction || "down", params.pixels || 600, params.selector || null, isHuman]
      );
    }

    case "take_screenshot": {
      const tab = await resolveTab(params.tabId);
      const fullPage = Boolean(params.fullPage);
      const selector = params.selector;

      if ((fullPage || selector) && typeof browser.tabs.captureTab === "function") {
        const rectInfo = await runInTab(
          tab.id,
          (sel, isFull) => {
            if (sel) {
              const el = document.querySelector(sel);
              if (!el) return { error: `Element not found: ${sel}` };
              el.scrollIntoView({ behavior: "instant", block: "center", inline: "center" });
              const r = el.getBoundingClientRect();
              return {
                rect: {
                  x: Math.max(0, Math.round(r.left + window.scrollX)),
                  y: Math.max(0, Math.round(r.top + window.scrollY)),
                  width: Math.max(1, Math.round(r.width)),
                  height: Math.max(1, Math.round(r.height)),
                },
                width: Math.round(r.width),
                height: Math.round(r.height),
                devicePixelRatio: window.devicePixelRatio || 1,
              };
            }
            if (isFull) {
              const w = Math.max(document.documentElement.scrollWidth, document.body ? document.body.scrollWidth : 0, window.innerWidth);
              const h = Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0, window.innerHeight);
              return {
                rect: { x: 0, y: 0, width: w, height: h },
                width: w,
                height: h,
                devicePixelRatio: window.devicePixelRatio || 1,
              };
            }
            return null;
          },
          [selector || null, fullPage]
        );

        if (rectInfo && rectInfo.error) {
          throw new Error(rectInfo.error);
        }

        const dataUrl = await browser.tabs.captureTab(tab.id, {
          format: "png",
          rect: rectInfo ? rectInfo.rect : undefined,
        });
        const base64 = dataUrl.replace(/^data:image\/png;base64,/, "");
        return {
          mimeType: "image/png",
          base64,
          tabId: tab.id,
          url: tab.url,
          width: rectInfo ? rectInfo.width : undefined,
          height: rectInfo ? rectInfo.height : undefined,
          devicePixelRatio: rectInfo ? rectInfo.devicePixelRatio : undefined,
        };
      }

      if (!tab.active) {
        await browser.tabs.update(tab.id, { active: true });
      }
      const dims = await runInTab(tab.id, () => ({
        width: window.innerWidth,
        height: window.innerHeight,
        devicePixelRatio: window.devicePixelRatio || 1,
      })).catch(() => ({}));

      const dataUrl = await browser.tabs.captureVisibleTab(tab.windowId, { format: "png" });
      const base64 = dataUrl.replace(/^data:image\/png;base64,/, "");
      return {
        mimeType: "image/png",
        base64,
        tabId: tab.id,
        url: tab.url,
        ...dims,
      };
    }

    case "execute_js": {
      if (!settings.allowInteraction || !settings.allowJs) {
        throw new Error("JavaScript execution is disabled in Firefox MCP Bridge popup settings");
      }
      const tab = await resolveTab(params.tabId);
      const result = await runInTab(
        tab.id,
        async (userCode) => {
          let fn;
          try {
            fn = new Function(`return (async () => { return (${userCode}); })()`);
          } catch {
            fn = new Function(`return (async () => { ${userCode} })()`);
          }
          const value = await fn();
          return value === undefined ? null : JSON.parse(JSON.stringify(value));
        },
        [params.code]
      );
      return { result };
    }

    case "get_console_logs": {
      const tab = await resolveTab(params.tabId);
      return await runInTab(
        tab.id,
        (installIfMissing, clearAfter) => {
          const pageWin = window.wrappedJSObject || window;
          if (!pageWin.__firefoxMcpConsoleHooked && installIfMissing) {
            const logs = [];
            pageWin.__firefoxMcpLogs = logs;
            pageWin.__firefoxMcpConsoleHooked = true;
            const pushLog = (level, args) => {
              try {
                const text = Array.from(args)
                  .map((a) => {
                    if (typeof a === "string") return a;
                    try {
                      return JSON.stringify(a);
                    } catch {
                      return String(a);
                    }
                  })
                  .join(" ");
                logs.push({ level, text: text.slice(0, 1000), time: new Date().toISOString() });
                if (logs.length > 200) logs.shift();
              } catch {
                // ignore
              }
            };

            for (const level of ["log", "info", "warn", "error", "debug"]) {
              const orig = pageWin.console[level];
              if (typeof orig === "function") {
                const wrapped = function (...args) {
                  pushLog(level, args);
                  return orig.apply(pageWin.console, args);
                };
                pageWin.console[level] =
                  typeof exportFunction === "function"
                    ? exportFunction(wrapped, pageWin)
                    : wrapped;
              }
            }

            const onErr = (ev) => {
              pushLog("uncaught_error", [ev.message || String(ev.error || "Error")]);
            };
            const onRej = (ev) => {
              pushLog("unhandled_rejection", [String(ev.reason || "Promise rejected")]);
            };
            window.addEventListener("error", onErr);
            window.addEventListener("unhandledrejection", onRej);
          }

          const rawLogs = pageWin.__firefoxMcpLogs ? Array.from(pageWin.__firefoxMcpLogs) : [];
          const out = rawLogs.map((item) => ({
            level: item.level,
            text: item.text,
            time: item.time,
          }));
          if (clearAfter && pageWin.__firefoxMcpLogs) {
            pageWin.__firefoxMcpLogs.length = 0;
          }
          return { hooked: Boolean(pageWin.__firefoxMcpConsoleHooked), count: out.length, logs: out };
        },
        [params.installHook !== false, Boolean(params.clear)]
      );
    }

    case "get_network_requests": {
      const limit = params.limit || 50;
      const includeBodies = Boolean(params.includeBodies);
      const includeHeaders = Boolean(params.includeHeaders);
      let items = networkLogs;
      if (typeof params.tabId === "number") {
        items = items.filter((r) => r.tabId === params.tabId);
      }
      if (params.urlFilter) {
        const needle = params.urlFilter.toLowerCase();
        items = items.filter((r) => r.url.toLowerCase().includes(needle));
      }
      if (params.typeFilter) {
        const tf = params.typeFilter.toLowerCase();
        items = items.filter((r) => (r.type || "").toLowerCase() === tf);
      }
      const sliced = items.slice(-limit).map((r) => {
        const out = {
          tabId: r.tabId,
          url: r.url,
          method: r.method,
          type: r.type,
          statusCode: r.statusCode,
          fromCache: r.fromCache,
          error: r.error,
          timestamp: r.timestamp,
          durationMs: r.durationMs,
        };
        if (includeHeaders && r.responseHeaders) {
          out.responseHeaders = r.responseHeaders;
        }
        if (includeBodies) {
          if (r.requestBody) out.requestBody = r.requestBody;
          if (r.responseBody) out.responseBody = r.responseBody;
        }
        return out;
      });
      if (params.clear) {
        networkLogs.length = 0;
      }
      return maskDeep({ count: sliced.length, requests: sliced });
    }

    case "get_cookies": {
      const query = {};
      if (params.url) {
        query.url = params.url;
      } else if (typeof params.tabId === "number" || !params.domain) {
        const tab = await resolveTab(params.tabId);
        if (tab.url && /^https?:/.test(tab.url)) {
          query.url = tab.url;
        }
      }
      if (params.domain) query.domain = params.domain;
      if (params.name) query.name = params.name;

      const cookies = await browser.cookies.getAll(query);
      return {
        count: cookies.length,
        cookies: cookies.map((c) => ({
          name: c.name,
          value: c.value,
          domain: c.domain,
          path: c.path,
          secure: c.secure,
          httpOnly: c.httpOnly,
          expirationDate: c.expirationDate,
        })),
      };
    }

    case "set_cookie": {
      requireInteraction();
      const cookie = await browser.cookies.set({
        url: params.url,
        name: params.name,
        value: params.value,
        domain: params.domain,
        path: params.path || "/",
        secure: params.secure,
        httpOnly: params.httpOnly,
        expirationDate: params.expirationDate,
      });
      return { set: Boolean(cookie), name: params.name, url: params.url };
    }

    case "delete_cookie": {
      requireInteraction();
      const removed = await browser.cookies.remove({
        url: params.url,
        name: params.name,
      });
      return { removed: Boolean(removed), name: params.name, url: params.url };
    }

    case "get_storage": {
      const tab = await resolveTab(params.tabId);
      const storageType = params.type || "both";
      return await runInTab(
        tab.id,
        (type) => {
          const readStore = (store) => {
            const out = {};
            for (let i = 0; i < store.length; i++) {
              const k = store.key(i);
              out[k] = store.getItem(k);
            }
            return out;
          };
          const res = {};
          if (type === "local" || type === "both") {
            res.localStorage = readStore(window.localStorage);
          }
          if (type === "session" || type === "both") {
            res.sessionStorage = readStore(window.sessionStorage);
          }
          return res;
        },
        [storageType]
      );
    }

    case "set_storage": {
      requireInteraction();
      const tab = await resolveTab(params.tabId);
      const storageType = params.type || "local";
      return await runInTab(
        tab.id,
        (type, key, value) => {
          const store = type === "session" ? window.sessionStorage : window.localStorage;
          store.setItem(key, value);
          return { ok: true, type, key };
        },
        [storageType, params.key, params.value]
      );
    }

    case "delete_storage": {
      requireInteraction();
      const tab = await resolveTab(params.tabId);
      const storageType = params.type || "local";
      return await runInTab(
        tab.id,
        (type, key, clearAll) => {
          const store = type === "session" ? window.sessionStorage : window.localStorage;
          if (clearAll) {
            store.clear();
            return { ok: true, type, cleared: true };
          }
          store.removeItem(key);
          return { ok: true, type, key, deleted: true };
        },
        [storageType, params.key || null, Boolean(params.clearAll)]
      );
    }

    case "drag_and_drop": {
      requireInteraction();
      const tab = await resolveTab(params.tabId);
      return await runInTab(
        tab.id,
        (sourceSelector, targetSelector) => {
          const src = document.querySelector(sourceSelector);
          if (!src) throw new Error(`Source element not found: ${sourceSelector}`);
          const dst = document.querySelector(targetSelector);
          if (!dst) throw new Error(`Target element not found: ${targetSelector}`);

          src.scrollIntoView({ behavior: "instant", block: "center", inline: "center" });
          const sr = src.getBoundingClientRect();
          const dr = dst.getBoundingClientRect();
          const sx = sr.left + sr.width / 2;
          const sy = sr.top + sr.height / 2;
          const dx = dr.left + dr.width / 2;
          const dy = dr.top + dr.height / 2;

          const dataTransfer = new DataTransfer();
          src.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, clientX: sx, clientY: sy }));
          src.dispatchEvent(new DragEvent("dragstart", { bubbles: true, cancelable: true, clientX: sx, clientY: sy, dataTransfer }));
          dst.dispatchEvent(new DragEvent("dragenter", { bubbles: true, cancelable: true, clientX: dx, clientY: dy, dataTransfer }));
          dst.dispatchEvent(new DragEvent("dragover", { bubbles: true, cancelable: true, clientX: dx, clientY: dy, dataTransfer }));
          dst.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, clientX: dx, clientY: dy, dataTransfer }));
          src.dispatchEvent(new DragEvent("dragend", { bubbles: true, cancelable: true, clientX: dx, clientY: dy, dataTransfer }));
          dst.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true, clientX: dx, clientY: dy }));
          return { ok: true, sourceSelector, targetSelector };
        },
        [params.sourceSelector, params.targetSelector]
      );
    }

    case "upload_file": {
      requireInteraction();
      const tab = await resolveTab(params.tabId);
      return await runInTab(
        tab.id,
        (selector, filename, mimeType, base64) => {
          const input = document.querySelector(selector);
          if (!input) throw new Error(`File input not found: ${selector}`);
          const bin = atob(base64);
          const bytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) {
            bytes[i] = bin.charCodeAt(i);
          }
          const file = new File([bytes], filename, { type: mimeType || "application/octet-stream" });
          const dt = new DataTransfer();
          dt.items.add(file);
          input.files = dt.files;
          input.dispatchEvent(new Event("input", { bubbles: true }));
          input.dispatchEvent(new Event("change", { bubbles: true }));
          return { ok: true, selector, filename, size: bytes.length };
        },
        [params.selector, params.filename, params.mimeType || "application/octet-stream", params.base64]
      );
    }

    case "get_history": {
      const query = {
        text: params.query || "",
        maxResults: params.maxResults || 50,
      };
      if (typeof params.startTime === "number") {
        query.startTime = params.startTime;
      }
      const items = await browser.history.search(query);
      return {
        count: items.length,
        items: items.map((h) => ({
          id: h.id,
          url: h.url,
          title: h.title,
          lastVisitTime: h.lastVisitTime,
          visitCount: h.visitCount,
        })),
      };
    }

    case "get_bookmarks": {
      const items = params.query
        ? await browser.bookmarks.search({ query: params.query })
        : await browser.bookmarks.getRecent(params.maxResults || 50);
      const limited = items.slice(0, params.maxResults || 50);
      return {
        count: limited.length,
        bookmarks: limited.map((b) => ({
          id: b.id,
          title: b.title,
          url: b.url,
          type: b.type,
          parentId: b.parentId,
          dateAdded: b.dateAdded,
        })),
      };
    }

    case "get_downloads": {
      const items = await browser.downloads.search({
        limit: params.limit || 30,
        orderBy: ["-startTime"],
      });
      return {
        count: items.length,
        downloads: items.map((d) => ({
          id: d.id,
          filename: d.filename,
          url: d.url,
          state: d.state,
          bytesReceived: d.bytesReceived,
          totalBytes: d.totalBytes,
          startTime: d.startTime,
          endTime: d.endTime,
          error: d.error,
        })),
      };
    }

    case "download_url": {
      requireInteraction();
      const opts = { url: params.url };
      if (params.filename) opts.filename = params.filename;
      const downloadId = await browser.downloads.download(opts);
      return { ok: true, downloadId, url: params.url };
    }

    case "list_windows": {
      const wins = await browser.windows.getAll({ populate: false });
      return wins.map((w) => ({
        windowId: w.id,
        focused: w.focused,
        type: w.type,
        state: w.state,
        width: w.width,
        height: w.height,
        left: w.left,
        top: w.top,
        incognito: w.incognito,
      }));
    }

    case "resize_window": {
      const win =
        typeof params.windowId === "number"
          ? await browser.windows.get(params.windowId)
          : await browser.windows.getCurrent();
      const updateInfo = {};
      if (params.state) updateInfo.state = params.state;
      if (typeof params.width === "number") updateInfo.width = params.width;
      if (typeof params.height === "number") updateInfo.height = params.height;
      const updated = await browser.windows.update(win.id, updateInfo);
      return {
        windowId: updated.id,
        state: updated.state,
        width: updated.width,
        height: updated.height,
      };
    }

    case "set_human_mode": {
      settings.humanMode = Boolean(params.enabled);
      if (typeof params.showCursor === "boolean") {
        settings.showCursor = params.showCursor;
      }
      await browser.storage.local.set({
        humanMode: settings.humanMode,
        showCursor: settings.showCursor,
      });
      return { humanMode: settings.humanMode, showCursor: settings.showCursor };
    }

    case "show_caption": {
      const tab = await resolveTab(params.tabId);
      const text = typeof params.text === "string" ? params.text : "";
      return await runInTab(
        tab.id,
        (captionText) => {
          let el = document.getElementById("__firefox_mcp_caption");
          if (!captionText) {
            if (el) el.style.opacity = "0";
            return { visible: false };
          }
          if (!el && document.body) {
            el = document.createElement("div");
            el.id = "__firefox_mcp_caption";
            el.style.cssText = [
              "position:fixed",
              "left:50%",
              "bottom:28px",
              "transform:translateX(-50%)",
              "max-width:72vw",
              "padding:12px 20px",
              "border-radius:12px",
              "background:rgba(15,23,42,0.92)",
              "color:#f8fafc",
              "border:1px solid rgba(124,58,237,0.7)",
              "box-shadow:0 10px 30px rgba(0,0,0,0.45)",
              "font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif",
              "font-size:16px",
              "line-height:1.45",
              "text-align:center",
              "pointer-events:none",
              "z-index:2147483647",
              "transition:opacity 0.25s ease",
              "opacity:0",
            ].join(";");
            document.body.appendChild(el);
          }
          if (el) {
            el.textContent = captionText;
            el.style.opacity = "1";
          }
          return { visible: true, length: captionText.length };
        },
        [text]
      );
    }

    case "highlight_element": {
      const tab = await resolveTab(params.tabId);
      const durationMs = params.durationMs || 2500;
      const label = params.label || "";
      return await runInTab(
        tab.id,
        async (selector, durMs, badgeText, helperSrc) => {
          const refM = /^@?(e\d+)$/i.exec(String(selector).trim());
          const el = refM
            ? document.querySelector(`[data-mcp-ref="${refM[1].toLowerCase()}"]`)
            : document.querySelector(selector);
          if (!el) {
            throw new Error(`Element not found for selector: ${selector}`);
          }
          const { sleep, bezierMove } = new Function(`return (${helperSrc})()`)();
          el.scrollIntoView({ behavior: "smooth", block: "center" });
          await sleep(280);

          const rect = el.getBoundingClientRect();
          const pad = 6;
          const left = Math.max(2, Math.round(rect.left - pad));
          const top = Math.max(2, Math.round(rect.top - pad));
          const width = Math.max(12, Math.round(rect.width + pad * 2));
          const height = Math.max(12, Math.round(rect.height + pad * 2));

          // Remove any previous highlight box
          const oldBox = document.getElementById("__firefox_mcp_highlight");
          if (oldBox) oldBox.remove();

          const box = document.createElement("div");
          box.id = "__firefox_mcp_highlight";
          box.style.cssText = [
            "position:fixed",
            `left:${left}px`,
            `top:${top}px`,
            `width:${width}px`,
            `height:${height}px`,
            "border:3px solid #7c3aed",
            "border-radius:10px",
            "background:rgba(124,58,237,0.08)",
            "box-shadow:0 0 20px rgba(124,58,237,0.65)",
            "pointer-events:none",
            "z-index:2147483646",
            "transition:opacity 0.3s ease",
            "opacity:1",
          ].join(";");

          if (badgeText) {
            const tag = document.createElement("div");
            tag.textContent = badgeText;
            tag.style.cssText = [
              "position:absolute",
              "left:0",
              "top:-26px",
              "padding:2px 8px",
              "border-radius:6px",
              "background:#7c3aed",
              "color:#ffffff",
              "font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif",
              "font-size:12px",
              "font-weight:600",
              "white-space:nowrap",
            ].join(";");
            box.appendChild(tag);
          }

          document.body.appendChild(box);

          // Trace around the perimeter like a teacher's pointer
          const corners = [
            [left, top],
            [left + width, top],
            [left + width, top + height],
            [left, top + height],
            [left + Math.round(width / 2), top + Math.round(height / 2)],
          ];
          for (const [cx, cy] of corners) {
            await bezierMove(cx, cy, true);
          }

          setTimeout(() => {
            box.style.opacity = "0";
            setTimeout(() => box.remove(), 320);
          }, durMs);

          return { highlighted: selector, rect: { left, top, width, height }, durationMs: durMs };
        },
        [params.selector, durationMs, label, humanDomHelpers.toString()]
      );
    }

    case "browser_scenario": {
      const steps = Array.isArray(params.steps) ? params.steps : [];
      if (!steps.length) {
        throw new Error("browser_scenario requires at least one step");
      }
      let activeTabId = params.tabId;
      if (typeof activeTabId !== "number" && params.newTabUrl) {
        assertDomainAllowed(params.newTabUrl);
        const created = await handleAction("open_tab", {
          url: params.newTabUrl,
          active: params.background !== true,
        });
        activeTabId = created.tabId;
      } else {
        const t = await resolveTab(activeTabId);
        activeTabId = t.id;
      }

      const stepResults = [];
      for (let i = 0; i < steps.length; i++) {
        const s = steps[i];
        const act = s.action;
        if (act === "navigate") {
          assertDomainAllowed(s.url);
          const r = await handleAction("navigate", { url: s.url, tabId: activeTabId });
          stepResults.push({ step: i + 1, action: act, url: r.url, title: r.title });
        } else if (act === "click") {
          const r = await handleAction("click_element", { selector: s.selector, tabId: activeTabId });
          stepResults.push({ step: i + 1, action: act, ...r });
        } else if (act === "fill") {
          const r = await handleAction("fill_input", {
            selector: s.selector,
            value: s.value || "",
            submit: Boolean(s.submit),
            tabId: activeTabId,
          });
          stepResults.push({ step: i + 1, action: act, ...r });
        } else if (act === "select") {
          const r = await handleAction("select_option", {
            selector: s.selector,
            value: s.value,
            label: s.label,
            index: s.index,
            tabId: activeTabId,
          });
          stepResults.push({ step: i + 1, action: act, ...r });
        } else if (act === "press_key") {
          const r = await handleAction("press_key", {
            key: s.key,
            modifiers: s.modifiers || [],
            selector: s.selector,
            tabId: activeTabId,
          });
          stepResults.push({ step: i + 1, action: act, ...r });
        } else if (act === "scroll") {
          const r = await handleAction("scroll_page", {
            direction: s.direction || "down",
            pixels: s.pixels || 600,
            selector: s.selector,
            tabId: activeTabId,
          });
          stepResults.push({ step: i + 1, action: act, ...r });
        } else if (act === "wait") {
          if (s.selector) {
            const r = await handleAction("wait_for_selector", {
              selector: s.selector,
              state: s.state || "visible",
              timeoutMs: s.timeoutMs || 10000,
              tabId: activeTabId,
            });
            stepResults.push({ step: i + 1, action: act, ...r });
          } else {
            const ms = Math.min(15000, Math.max(50, Number(s.timeoutMs) || 500));
            await new Promise((r) => setTimeout(r, ms));
            stepResults.push({ step: i + 1, action: act, waitedMs: ms });
          }
        } else if (act === "extract_markdown") {
          const r = await handleAction("get_page_content", {
            tabId: activeTabId,
            format: "markdown",
            includeElements: false,
            maxTextLength: s.maxLength || 15000,
          });
          stepResults.push({ step: i + 1, action: act, title: r.title, url: r.url, markdown: r.text });
        } else if (act === "extract_js") {
          const r = await handleAction("execute_js", { code: s.code, tabId: activeTabId });
          stepResults.push({ step: i + 1, action: act, result: maskDeep(r.result) });
        } else {
          throw new Error(`Unsupported scenario step action: ${act}`);
        }
      }

      const finalTab = await browser.tabs.get(activeTabId);
      return maskDeep({
        ok: true,
        tabId: activeTabId,
        url: finalTab.url,
        title: finalTab.title,
        stepsExecuted: stepResults.length,
        results: stepResults,
      });
    }

    case "search_browser": {
      const query = (params.query || "").trim();
      if (!query) throw new Error("search_browser requires a non-empty query");
      const needle = query.toLowerCase();
      const maxResults = params.maxResults || 20;
      const searchTabContent = params.searchTabContent !== false;

      // 1. Search open tabs (title, url, and optionally page innerText)
      const allTabs = await browser.tabs.query({});
      const tabMatches = [];
      for (const t of allTabs) {
        if (isDomainBlocked(t.url)) continue;
        const titleHit = (t.title || "").toLowerCase().includes(needle);
        const urlHit = (t.url || "").toLowerCase().includes(needle);
        let snippet;
        if (searchTabContent && t.url && /^https?:/.test(t.url)) {
          try {
            const hit = await runInTab(
              t.id,
              (q) => {
                const txt = (document.body && document.body.innerText) || "";
                const idx = txt.toLowerCase().indexOf(q);
                if (idx === -1) return null;
                const start = Math.max(0, idx - 60);
                const end = Math.min(txt.length, idx + q.length + 120);
                return txt.slice(start, end).replace(/\s+/g, " ").trim();
              },
              [needle]
            );
            if (hit) snippet = hit;
          } catch {
            // ignore tabs where content script cannot run
          }
        }
        if (titleHit || urlHit || snippet) {
          tabMatches.push({
            tabId: t.id,
            active: t.active,
            title: t.title,
            url: t.url,
            snippet,
          });
        }
      }

      // 2. Search history & bookmarks
      const historyItems = await browser.history.search({ text: query, maxResults });
      const bookmarkItems = await browser.bookmarks.search({ query });

      return maskDeep({
        query,
        tabs: tabMatches.slice(0, maxResults),
        history: historyItems.map((h) => ({
          url: h.url,
          title: h.title,
          lastVisitTime: h.lastVisitTime,
          visitCount: h.visitCount,
        })),
        bookmarks: bookmarkItems.slice(0, maxResults).map((b) => ({
          title: b.title,
          url: b.url,
        })),
      });
    }

    case "get_page_snapshot": {
      const tab = await resolveTab(params.tabId);
      const offset = Math.max(0, Number(params.offset) || 0);
      const limit = Math.min(250, Math.max(10, Number(params.limit) || 100));
      const doMask = settings.maskSecrets !== false;

      const res = await runInTab(
        tab.id,
        (off, lim, maskInputs, helperSource) => {
          const { isVisible } = new Function(`return (${helperSource})()`)();
          const nodes = document.querySelectorAll(
            'h1, h2, h3, a[href], button, input, textarea, select, [contenteditable="true"], [role="button"], [role="link"], [role="textbox"], [role="checkbox"], [role="tab"]'
          );

          const lines = [];
          let refCounter = 0;
          let totalVisible = 0;

          for (const el of nodes) {
            if (!isVisible(el)) continue;
            const tag = el.tagName.toLowerCase();
            if (/^h[1-3]$/.test(tag)) {
              const txt = (el.innerText || "").replace(/\s+/g, " ").trim().slice(0, 120);
              if (!txt) continue;
              totalVisible++;
              if (totalVisible > off && lines.length < lim) {
                lines.push(`heading[${tag[1]}] "${txt}"`);
              }
              continue;
            }

            refCounter++;
            const refId = `e${refCounter}`;
            el.setAttribute("data-mcp-ref", refId);

            totalVisible++;
            if (totalVisible <= off || lines.length >= lim) continue;

            const inputType = (el.getAttribute("type") || "").toLowerCase();
            const autoComplete = (el.getAttribute("autocomplete") || "").toLowerCase();
            const isSensitive =
              inputType === "password" ||
              /one-time-code|cc-number|cc-csc|current-password|new-password/.test(autoComplete);

            const role = el.getAttribute("role") || (tag === "a" ? "link" : tag);
            let label = (
              el.innerText ||
              el.getAttribute("aria-label") ||
              el.getAttribute("placeholder") ||
              el.getAttribute("title") ||
              ""
            )
              .replace(/\s+/g, " ")
              .trim()
              .slice(0, 90);

            const parts = [`[${refId}]`, inputType && tag === "input" ? `${tag}[${inputType}]` : role];
            if (label) parts.push(`"${label}"`);
            if ((tag === "input" || tag === "textarea" || tag === "select") && el.value) {
              const val = maskInputs && isSensitive ? "•••" : String(el.value).replace(/\s+/g, " ").slice(0, 60);
              parts.push(`value="${val}"`);
            }
            if (tag === "a" && el.href) {
              parts.push(`-> ${el.href.slice(0, 120)}`);
            }
            if (el.disabled) parts.push("(disabled)");
            lines.push(parts.join(" "));
          }

          return {
            title: document.title,
            url: window.location.href,
            totalVisible,
            offset: off,
            returned: lines.length,
            hasMore: off + lines.length < totalVisible,
            snapshot: lines.join("\n"),
          };
        },
        [offset, limit, doMask, pageDomHelpers.toString()]
      );
      return maskDeep(res);
    }

    case "list_scripts": {
      const tab = await resolveTab(params.tabId);
      const res = await runInTab(tab.id, () => {
        const scripts = Array.from(document.querySelectorAll("script"));
        return {
          url: window.location.href,
          count: scripts.length,
          scripts: scripts.map((s, idx) => ({
            index: idx,
            src: s.src || undefined,
            type: s.type || undefined,
            async: s.async || undefined,
            defer: s.defer || undefined,
            inlineLength: s.src ? undefined : (s.textContent || "").length,
          })),
        };
      });
      return maskDeep(res);
    }

    case "search_scripts": {
      const tab = await resolveTab(params.tabId);
      const query = (params.query || "").trim();
      if (!query) throw new Error("search_scripts requires a non-empty query");
      const maxMatches = Math.min(50, Math.max(1, Number(params.maxMatches) || 20));
      const includeExternal = params.includeExternal !== false;

      const scriptMeta = await runInTab(
        tab.id,
        (q, maxM) => {
          const needle = q.toLowerCase();
          const scripts = Array.from(document.querySelectorAll("script"));
          const inlineMatches = [];
          const externalUrls = [];

          scripts.forEach((s, idx) => {
            if (s.src) {
              externalUrls.push(s.src);
              return;
            }
            const code = s.textContent || "";
            const low = code.toLowerCase();
            let pos = 0;
            while (inlineMatches.length < maxM) {
              const hit = low.indexOf(needle, pos);
              if (hit === -1) break;
              const start = Math.max(0, hit - 60);
              const end = Math.min(code.length, hit + q.length + 100);
              inlineMatches.push({
                source: `inline#${idx}`,
                offset: hit,
                snippet: code.slice(start, end).replace(/\s+/g, " ").trim(),
              });
              pos = hit + q.length;
            }
          });

          return { inlineMatches, externalUrls };
        },
        [query, maxMatches]
      );

      const matches = [...(scriptMeta.inlineMatches || [])];
      if (includeExternal && matches.length < maxMatches && Array.isArray(scriptMeta.externalUrls)) {
        const needle = query.toLowerCase();
        for (const srcUrl of scriptMeta.externalUrls.slice(0, 25)) {
          if (matches.length >= maxMatches) break;
          if (isDomainBlocked(srcUrl)) continue;
          try {
            const resp = await fetch(srcUrl);
            if (!resp.ok) continue;
            const code = await resp.text();
            const low = code.toLowerCase();
            let pos = 0;
            while (matches.length < maxMatches) {
              const hit = low.indexOf(needle, pos);
              if (hit === -1) break;
              const start = Math.max(0, hit - 60);
              const end = Math.min(code.length, hit + query.length + 100);
              matches.push({
                source: srcUrl,
                offset: hit,
                snippet: code.slice(start, end).replace(/\s+/g, " ").trim(),
              });
              pos = hit + query.length;
            }
          } catch {
            // ignore network/CORS errors on individual external scripts
          }
        }
      }

      return maskDeep({
        query,
        count: matches.length,
        matches,
      });
    }

    default:
      throw new Error(`Unknown action: ${action}`);
  }
}

browser.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg.type === "get_status") {
    sendResponse({
      connected: Boolean(socket && socket.readyState === WebSocket.OPEN),
      settings,
      logs: actionLogs,
    });
    return true;
  }

  if (msg.type === "update_settings") {
    settings = { ...settings, ...msg.settings };
    browser.storage.local.set(settings).then(() => {
      if ("enabled" in msg.settings) {
        addLog("power", "ok", settings.enabled === false ? "выключено" : "включено");
        if (settings.enabled === false) disconnect();
        else connect();
      } else if (msg.reconnect) {
        connect();
      }
      sendResponse({ ok: true, settings });
    });
    return true;
  }

  if (msg.type === "reconnect") {
    connect();
    sendResponse({ ok: true });
    return true;
  }

  return false;
});

loadSettings().then(() => {
  updateBadge(false);
  connect();
});
