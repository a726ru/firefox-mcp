const dot = document.getElementById("dot");
const statusText = document.getElementById("statusText");
const portInput = document.getElementById("portInput");
const savePortBtn = document.getElementById("savePortBtn");
const allowInteraction = document.getElementById("allowInteraction");
const allowJs = document.getElementById("allowJs");
const humanMode = document.getElementById("humanMode");
const showCursor = document.getElementById("showCursor");
const maskSecrets = document.getElementById("maskSecrets");
const blockedDomainsInput = document.getElementById("blockedDomainsInput");
const saveDomainsBtn = document.getElementById("saveDomainsBtn");
const logsEl = document.getElementById("logs");

function render(state) {
  dot.classList.toggle("connected", state.connected);
  statusText.textContent = state.connected ? "Подключено" : "Отключено";

  portInput.value = state.settings.port;
  allowInteraction.checked = Boolean(state.settings.allowInteraction);
  allowJs.checked = Boolean(state.settings.allowJs);
  humanMode.checked = Boolean(state.settings.humanMode);
  showCursor.checked = state.settings.showCursor !== false;
  maskSecrets.checked = state.settings.maskSecrets !== false;
  if (document.activeElement !== blockedDomainsInput && Array.isArray(state.settings.blockedDomains)) {
    blockedDomainsInput.value = state.settings.blockedDomains.join(", ");
  }

  if (!state.logs || state.logs.length === 0) {
    logsEl.textContent = "Пока нет активности.";
    return;
  }

  logsEl.innerHTML = "";
  for (const item of state.logs) {
    const div = document.createElement("div");
    div.className = "log-item";

    const timeSpan = document.createElement("span");
    timeSpan.textContent = `${item.time} `;

    const actionEl = document.createElement("strong");
    actionEl.className = item.status === "ok" ? "log-ok" : "log-err";
    actionEl.textContent = item.action;

    div.appendChild(timeSpan);
    div.appendChild(actionEl);

    if (item.detail) {
      const detailSpan = document.createElement("span");
      detailSpan.textContent = ` — ${item.detail}`;
      div.appendChild(detailSpan);
    }

    logsEl.appendChild(div);
  }
}

async function refresh() {
  const state = await browser.runtime.sendMessage({ type: "get_status" });
  render(state);
}

savePortBtn.addEventListener("click", async () => {
  const port = Number.parseInt(portInput.value, 10);
  if (Number.isNaN(port) || port < 1 || port > 65535) return;
  await browser.runtime.sendMessage({
    type: "update_settings",
    settings: { port },
    reconnect: true,
  });
  setTimeout(refresh, 300);
});

allowInteraction.addEventListener("change", async () => {
  await browser.runtime.sendMessage({
    type: "update_settings",
    settings: { allowInteraction: allowInteraction.checked },
  });
});

allowJs.addEventListener("change", async () => {
  await browser.runtime.sendMessage({
    type: "update_settings",
    settings: { allowJs: allowJs.checked },
  });
});

humanMode.addEventListener("change", async () => {
  await browser.runtime.sendMessage({
    type: "update_settings",
    settings: { humanMode: humanMode.checked },
  });
});

showCursor.addEventListener("change", async () => {
  await browser.runtime.sendMessage({
    type: "update_settings",
    settings: { showCursor: showCursor.checked },
  });
});

maskSecrets.addEventListener("change", async () => {
  await browser.runtime.sendMessage({
    type: "update_settings",
    settings: { maskSecrets: maskSecrets.checked },
  });
});

saveDomainsBtn.addEventListener("click", async () => {
  const list = blockedDomainsInput.value
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  await browser.runtime.sendMessage({
    type: "update_settings",
    settings: { blockedDomains: list },
  });
  refresh();
});

refresh();
setInterval(refresh, 1500);
