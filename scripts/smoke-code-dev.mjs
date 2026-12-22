#!/usr/bin/env node
/**
 * Live dev E2E smoke test for OpenVSCode-Server + af-sandbox-ttl using a
 * Cloudflare Access Service Token (dev-only).
 *
 * Usage:
 *   AF_CODE_HOSTNAME=code-dev.example.com \
 *   AF_DEV_ACCESS_CLIENT_ID=<id> \
 *   AF_DEV_ACCESS_CLIENT_SECRET=<secret> \
 *   node scripts/smoke-code-dev.mjs
 */
import { createRequire } from "node:module";

const host = (process.env.AF_CODE_HOSTNAME || process.argv[2] || "").trim().replace(/^https?:\/\//, "").replace(/\/+$/, "");
const clientId = (process.env.AF_DEV_ACCESS_CLIENT_ID || "").trim();
const clientSecret = (process.env.AF_DEV_ACCESS_CLIENT_SECRET || "").trim();

if (!host || !clientId || !clientSecret) {
  console.error("Usage: AF_CODE_HOSTNAME=<host> AF_DEV_ACCESS_CLIENT_ID=<id> AF_DEV_ACCESS_CLIENT_SECRET=<secret> node scripts/smoke-code-dev.mjs");
  process.exit(2);
}

const authHeaders = {
  "CF-Access-Client-Id": clientId,
  "CF-Access-Client-Secret": clientSecret,
};

async function checkStatus() {
  const res = await fetch(`https://${host}/__af/code/status`, { headers: authHeaders });
  const text = await res.text();
  if (!res.ok) throw new Error(`GET /__af/code/status -> HTTP ${res.status}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

let playwright;
try {
  const require = createRequire(import.meta.url);
  playwright = require("playwright");
} catch {
  console.error("playwright is not installed in NODE_PATH; install or set NODE_PATH=/usr/local/lib/node_modules");
  process.exit(2);
}

const statusBefore = await checkStatus();
console.log("status (before):", JSON.stringify(statusBefore));

if (statusBefore.parked) {
  console.log("sandbox is parked; waking via POST /__af/code/wake...");
  const wakeRes = await fetch(`https://${host}/__af/code/wake`, { method: "POST", headers: authHeaders });
  if (!wakeRes.ok) throw new Error(`POST /__af/code/wake -> HTTP ${wakeRes.status}`);
}

const browser = await playwright.chromium.launch({ headless: true });
const context = await browser.newContext({ extraHTTPHeaders: authHeaders });
const page = await context.newPage();

const errors = [];
page.on("pageerror", (err) => errors.push(`pageerror: ${err.message}`));
page.on("console", (msg) => {
  if (msg.type() === "error") {
    const text = msg.text();
    if (/afSandboxTtl|af-sandbox-ttl|command .* not found|CANNOT use API proposal/i.test(text)) {
      errors.push(`console.error: ${text}`);
    }
  }
});

try {
  await page.goto(`https://${host}/?folder=/workspace`, { waitUntil: "domcontentloaded", timeout: 90_000 });

  // Wait for the Sandbox TTL status bar item to render with a countdown.
  const chip = page.locator(".statusbar-item", { hasText: /Sandbox:/ }).first();
  await chip.waitFor({ state: "visible", timeout: 60_000 });
  const chipText = (await chip.textContent())?.trim() || "";
  console.log("status bar chip:", chipText);

  // Click the chip and verify the QuickPick menu opens with expected actions.
  await chip.click();
  const quickInput = page.locator(".quick-input-widget");
  await quickInput.waitFor({ state: "visible", timeout: 10_000 });
  const menuText = (await quickInput.textContent()) || "";
  if (!menuText.includes("Keep awake 1h") || !menuText.includes("Save & Stop")) {
    throw new Error(`QuickPick missing expected items: ${menuText.slice(0, 300)}`);
  }
  console.log("QuickPick menu verified (Keep awake + Save & Stop present)");

  // Verify no VS Code error notification appeared (e.g. "command 'afSandboxTtl.openMenu' not found").
  const notifications = await page.locator(".notification-list-item").allTextContents();
  const badNotifs = notifications.filter((t) => /afSandboxTtl|not found|failed/i.test(t));
  if (badNotifs.length) {
    errors.push(`notification: ${badNotifs.join(" | ")}`);
  }

  if (errors.length) {
    throw new Error(`Errors detected:\n${errors.join("\n")}`);
  }
  console.log("PASS: live code-dev smoke test succeeded");
} finally {
  await browser.close();
}
