import { escapeHtml } from "./pages";

const NONCE_VALUE_RE = /'nonce-([A-Za-z0-9+/=_-]+)'/;

function extractCspNonce(cspHeader?: string | null): string | null {
  if (!cspHeader) return null;
  let scriptSrc: string | null = null;
  let defaultSrc: string | null = null;
  for (const rawDirective of cspHeader.split(";")) {
    const directive = rawDirective.trim();
    if (!directive) continue;
    const spaceIdx = directive.search(/\s/);
    if (spaceIdx === -1) continue;
    const name = directive.slice(0, spaceIdx).toLowerCase();
    const value = directive.slice(spaceIdx + 1);
    if (name === "script-src" && scriptSrc === null) scriptSrc = value;
    else if (name === "default-src" && defaultSrc === null) defaultSrc = value;
  }
  const effective = scriptSrc ?? defaultSrc;
  if (!effective) return null;
  const match = effective.match(NONCE_VALUE_RE);
  return match ? match[1] : null;
}

/**
 * Injects the same-origin lifecycle watchdog script into code-server's top-level HTML
 * before VS Code's own scripts load so `window.WebSocket` can be wrapped before any
 * workbench reconnect loop starts. Preserves the response's CSP script nonce when present.
 */
export function injectCodeWatchdog(html: string, cspHeader?: string | null): string {
  let nonce = extractCspNonce(cspHeader);
  if (!nonce) {
    const headMatch = html.match(/<head(?:\s[^>]*)?>([\s\S]*?)<\/head>/i);
    const scope = headMatch ? headMatch[1] : html;
    const nonceMatch = scope.match(/<script\b[^>]*\snonce="([A-Za-z0-9+/=_-]+)"/i);
    nonce = nonceMatch ? nonceMatch[1] : null;
  }
  const nonceAttr = nonce ? ` nonce="${escapeHtml(nonce)}"` : "";
  const tag = `<script${nonceAttr} src="/__af/code/watchdog.js"></script>`;
  if (/<head(?:\s[^>]*)?>/i.test(html)) {
    return html.replace(/<head(?:\s[^>]*)?>/i, (m) => `${m}${tag}`);
  }
  if (/<script\b/i.test(html)) {
    return html.replace(/<script\b/i, `${tag}<script`);
  }
  return `${tag}${html}`;
}

/**
 * Browser-side lifecycle watchdog for code-server.
 *
 * Talks directly to the live Durable Object (`GET /__af/code/status`) so it stays alive
 * after the container (and in-container af-sandbox-ttl extension host) shuts down:
 * - On planned stop (`parked === true`): updates the bottom-rail chip from spinning
 *   "Saving & stopping..." to static amber "Sandbox: Asleep", suppresses further
 *   same-origin WebSocket reconnects, hides VS Code's reconnect modal, and displays
 *   a dark Sleep screen with the exact reason and a Wake button.
 * - On transient/unplanned disconnects (`parked !== true` or status unreachable):
 *   leaves WebSocket behavior untouched so VS Code reconnects normally.
 */
export const CODE_WATCHDOG_JS = String.raw`(() => {
  if (window.__afCodeWatchdog) return;

  const STATUS_URL = "/__af/code/status";
  const WAKE_URL = "/__af/code/wake";
  const NORMAL_POLL_MS = 15000;
  const STOPPING_POLL_MS = 2000;
  const PARKED_POLL_MS = 30000;
  const BG = "#0d1015";
  const FG = "#ececf0";
  const MUTED = "#8b8b93";
  const ACCENT = "#f6821f";

  const NativeWebSocket = window.WebSocket;
  const activeSockets = new Set();
  let plannedStop = false;
  let parkedReason = "idle";
  let overlayDismissed = false;
  let lastStatus = null;
  let blockedReconnects = 0;
  let pollTimer = null;
  let enforceTimer = null;
  let checking = false;

  function isSameOriginWs(url) {
    try {
      const parsed = new URL(String(url), window.location.href);
      return parsed.host === window.location.host;
    } catch {
      return false;
    }
  }

  function createBlockedSocket(url) {
    blockedReconnects += 1;
    const listeners = new Map();
    const stub = {
      url: String(url),
      readyState: 3, // CLOSED
      bufferedAmount: 0,
      extensions: "",
      protocol: "",
      binaryType: "blob",
      onopen: null,
      onmessage: null,
      onerror: null,
      onclose: null,
      CONNECTING: 0,
      OPEN: 1,
      CLOSING: 2,
      CLOSED: 3,
      send() {},
      close() {},
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type).add(fn);
      },
      removeEventListener(type, fn) {
        if (listeners.has(type)) listeners.get(type).delete(fn);
      },
      dispatchEvent() {
        return false;
      },
    };
    return stub;
  }

  function PatchedWebSocket(url, protocols) {
    if (plannedStop && isSameOriginWs(url)) {
      return createBlockedSocket(url);
    }
    const ws =
      protocols !== undefined
        ? new NativeWebSocket(url, protocols)
        : new NativeWebSocket(url);
    if (isSameOriginWs(url)) {
      activeSockets.add(ws);
      const cleanup = () => {
        activeSockets.delete(ws);
      };
      ws.addEventListener("close", () => {
        cleanup();
        if (!plannedStop) void checkStatus("ws-close");
      });
      ws.addEventListener("error", () => {
        if (!plannedStop) void checkStatus("ws-error");
      });
    }
    return ws;
  }

  if (typeof NativeWebSocket === "function") {
    PatchedWebSocket.prototype = NativeWebSocket.prototype;
    PatchedWebSocket.CONNECTING = NativeWebSocket.CONNECTING;
    PatchedWebSocket.OPEN = NativeWebSocket.OPEN;
    PatchedWebSocket.CLOSING = NativeWebSocket.CLOSING;
    PatchedWebSocket.CLOSED = NativeWebSocket.CLOSED;
    window.WebSocket = PatchedWebSocket;
  }

  function findSandboxChip() {
    const items = document.querySelectorAll(".statusbar-item");
    for (const item of items) {
      const text = (item.textContent || "").trim();
      if (/Sandbox:/i.test(text)) return item;
    }
    return null;
  }

  function updateChipToAsleep() {
    const chip = findSandboxChip();
    if (!chip) return;
    chip.style.backgroundColor = "rgba(184, 149, 0, 0.25)";
    chip.style.color = "#cca700";

    const icons = chip.querySelectorAll(".codicon");
    for (const icon of icons) {
      icon.classList.remove("codicon-modifier-spin", "codicon-sync", "codicon-pulse", "codicon-warning", "codicon-error", "codicon-clock");
      icon.classList.add("codicon-circle-slash");
    }

    const label = chip.querySelector(".statusbar-item-label") || chip.querySelector("a") || chip;
    const textNodes = [];
    const walker = document.createTreeWalker(label, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      textNodes.push(walker.currentNode);
    }
    const labelText = " Sandbox: Asleep";
    let replaced = false;
    for (const node of textNodes) {
      if (/Sandbox:/i.test(node.nodeValue || "")) {
        node.nodeValue = labelText;
        replaced = true;
        break;
      }
    }
    if (!replaced) {
      const iconEl = label.querySelector(".codicon");
      if (iconEl) {
        while (iconEl.nextSibling) label.removeChild(iconEl.nextSibling);
        label.appendChild(document.createTextNode(labelText));
      } else {
        label.textContent = "Sandbox: Asleep";
      }
    }

    const tooltip = "Sandbox is saved and asleep. Click to wake.";
    chip.setAttribute("title", tooltip);
    const link = chip.querySelector("a") || chip;
    link.setAttribute("aria-label", tooltip);
    link.setAttribute("title", tooltip);

    if (!chip.dataset.afWatchdogBound) {
      chip.dataset.afWatchdogBound = "1";
      chip.addEventListener(
        "click",
        (ev) => {
          if (!plannedStop) return;
          ev.preventDefault();
          ev.stopPropagation();
          ev.stopImmediatePropagation();
          overlayDismissed = false;
          showOverlay(parkedReason);
        },
        true,
      );
    }
  }

  function hideReconnectDialogs() {
    const dialogs = document.querySelectorAll(".dialog-modal-block, .monaco-dialog-modal-block, .notification-toast");
    for (const el of dialogs) {
      const txt = el.textContent || "";
      if (/Attempting to reconnect|Cannot reconnect|Reconnecting to the remote/i.test(txt)) {
        el.style.display = "none";
      }
    }
  }

  function showOverlay(reason) {
    if (overlayDismissed) return;
    let overlay = document.getElementById("af-sandbox-asleep-overlay");
    if (overlay) {
      overlay.style.display = "grid";
      return;
    }

    overlay = document.createElement("div");
    overlay.id = "af-sandbox-asleep-overlay";
    overlay.setAttribute("role", "dialog");
    overlay.setAttribute("aria-modal", "true");
    Object.assign(overlay.style, {
      position: "fixed",
      inset: "0",
      zIndex: "2147483000",
      display: "grid",
      placeItems: "center",
      padding: "16px",
      boxSizing: "border-box",
      background: "rgba(13, 16, 21, 0.96)",
      color: FG,
      fontFamily: "system-ui, -apple-system, BlinkMacSystemFont, sans-serif",
      fontSize: "16px",
      lineHeight: "1.5",
    });

    const card = document.createElement("main");
    Object.assign(card.style, {
      maxWidth: "32rem",
      width: "100%",
    });

    const heading = document.createElement("h1");
    heading.textContent =
      reason === "idle"
        ? "Your VS Code sandbox went to sleep after inactivity"
        : "Your VS Code sandbox is asleep";
    Object.assign(heading.style, {
      fontSize: "1.25rem",
      margin: "0 0 0.35rem",
      fontWeight: "600",
      color: FG,
    });

    const body = document.createElement("p");
    body.textContent = "Your work was saved. Wake it whenever you're ready to resume.";
    Object.assign(body.style, {
      margin: "0 0 1.25rem",
      color: MUTED,
    });

    const actions = document.createElement("div");
    Object.assign(actions.style, {
      display: "flex",
      gap: "0.75rem",
      alignItems: "center",
      flexWrap: "wrap",
    });

    const wakeBtn = document.createElement("button");
    wakeBtn.type = "button";
    wakeBtn.textContent = "Wake VS Code";
    Object.assign(wakeBtn.style, {
      font: "inherit",
      fontSize: "0.95rem",
      fontWeight: "500",
      padding: "0.6rem 1.2rem",
      minHeight: "44px",
      border: "0",
      borderRadius: "6px",
      background: ACCENT,
      color: "#111",
      cursor: "pointer",
    });

    const viewBtn = document.createElement("button");
    viewBtn.type = "button";
    viewBtn.textContent = "View editor (read-only)";
    Object.assign(viewBtn.style, {
      font: "inherit",
      fontSize: "0.9rem",
      padding: "0.55rem 0.9rem",
      minHeight: "44px",
      border: "1px solid #2c3340",
      borderRadius: "6px",
      background: "transparent",
      color: MUTED,
      cursor: "pointer",
    });

    const errMsg = document.createElement("p");
    Object.assign(errMsg.style, {
      margin: "0.75rem 0 0",
      color: "#f48771",
      fontSize: "0.9rem",
      display: "none",
    });

    wakeBtn.addEventListener("click", async () => {
      wakeBtn.disabled = true;
      wakeBtn.textContent = "Waking VS Code\u2026";
      wakeBtn.style.opacity = "0.75";
      errMsg.style.display = "none";
      try {
        const res = await fetch(WAKE_URL, {
          method: "POST",
          credentials: "same-origin",
        });
        if (!res.ok) {
          throw new Error("Wake failed (HTTP " + res.status + ")");
        }
        window.location.reload();
      } catch (err) {
        wakeBtn.disabled = false;
        wakeBtn.textContent = "Wake VS Code";
        wakeBtn.style.opacity = "1";
        errMsg.textContent = err && err.message ? err.message : "Failed to wake VS Code sandbox.";
        errMsg.style.display = "block";
      }
    });

    viewBtn.addEventListener("click", () => {
      overlayDismissed = true;
      overlay.style.display = "none";
      updateChipToAsleep();
    });

    actions.appendChild(wakeBtn);
    actions.appendChild(viewBtn);
    card.appendChild(heading);
    card.appendChild(body);
    card.appendChild(actions);
    card.appendChild(errMsg);
    overlay.appendChild(card);

    if (document.body) {
      document.body.appendChild(overlay);
    } else {
      document.addEventListener("DOMContentLoaded", () => {
        if (!document.getElementById("af-sandbox-asleep-overlay")) {
          document.body.appendChild(overlay);
        }
      }, { once: true });
    }
  }

  function enterPlannedStop(reason) {
    const firstTime = !plannedStop;
    plannedStop = true;
    parkedReason = reason || "idle";
    window.__afSandboxParked = true;

    try {
      const frames = document.querySelectorAll("iframe");
      for (const frame of frames) {
        try {
          if (frame.contentWindow) {
            frame.contentWindow.postMessage(
              { type: "af-sandbox-parked", parked: true },
              window.location.origin,
            );
          }
        } catch {}
      }
    } catch {}

    if (firstTime) {
      for (const ws of [...activeSockets]) {
        try {
          ws.close(1000, "sandbox-parked");
        } catch {}
      }
      activeSockets.clear();
    }

    updateChipToAsleep();
    hideReconnectDialogs();
    showOverlay(parkedReason);

    if (!enforceTimer) {
      enforceTimer = setInterval(() => {
        if (!plannedStop) return;
        updateChipToAsleep();
        hideReconnectDialogs();
      }, 500);
    }
  }

  function scheduleNextPoll(delayMs) {
    if (pollTimer) clearTimeout(pollTimer);
    pollTimer = setTimeout(() => {
      void checkStatus("poll");
    }, delayMs);
  }

  async function checkStatus() {
    if (checking) return;
    checking = true;
    let nextDelay = plannedStop ? PARKED_POLL_MS : NORMAL_POLL_MS;
    try {
      const res = await fetch(STATUS_URL, {
        method: "GET",
        credentials: "same-origin",
        cache: "no-store",
      });
      if (res && res.ok) {
        const data = await res.json();
        lastStatus = data;
        if (data && data.parked === true) {
          enterPlannedStop(data.parked_reason || "idle");
          nextDelay = PARKED_POLL_MS;
        } else if (plannedStop && data && data.parked === false && data.code_running === true) {
          window.location.reload();
          return;
        } else if (data && data.stopping === true) {
          nextDelay = STOPPING_POLL_MS;
        } else {
          nextDelay = NORMAL_POLL_MS;
        }
      }
    } catch {
      // Transient offline / network error: never enter plannedStop; let VS Code reconnect normally.
    } finally {
      checking = false;
      scheduleNextPoll(nextDelay);
    }
  }

  window.addEventListener("message", (ev) => {
    if (!ev || ev.origin !== window.location.origin) return;
    if (ev.data && ev.data.type === "af-sandbox-parked-query" && ev.source) {
      try {
        ev.source.postMessage(
          { type: "af-sandbox-parked", parked: plannedStop },
          window.location.origin,
        );
      } catch {}
    }
  });

  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) void checkStatus("visibility");
  });
  window.addEventListener("online", () => {
    void checkStatus("online");
  });

  window.__afCodeWatchdog = {
    isPlannedStop: () => plannedStop,
    getParkedReason: () => (plannedStop ? parkedReason : null),
    getBlockedReconnects: () => blockedReconnects,
    getLastStatus: () => lastStatus,
    checkNow: () => checkStatus("manual"),
  };

  scheduleNextPoll(NORMAL_POLL_MS);
  void checkStatus("init");
})();
`;
