#!/usr/bin/env node
/**
 * Live dev E2E smoke test for coder/code-server + af-sandbox-ttl + Google Antigravity +
 * native Copilot Chat / Custom Endpoints using a Cloudflare Access Service Token (dev-only).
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

if (statusBefore.parked || !statusBefore.code_running) {
  console.log("waking sandbox via POST /__af/code/wake...");
  const wakeRes = await fetch(`https://${host}/__af/code/wake`, {
    method: "POST",
    headers: authHeaders,
    signal: AbortSignal.timeout(180_000),
  });
  const wakeText = await wakeRes.text();
  if (!wakeRes.ok) throw new Error(`POST /__af/code/wake -> HTTP ${wakeRes.status}: ${wakeText.slice(0, 300)}`);
  console.log("wake response:", wakeText.slice(0, 300));
}

const browser = await playwright.chromium.launch({ headless: true });
const context = await browser.newContext({ extraHTTPHeaders: authHeaders });
const page = await context.newPage();

const errors = [];
const consoleLogs = [];
page.on("pageerror", (err) => errors.push(`pageerror: ${err.message}`));
page.on("console", (msg) => {
  const text = msg.text();
  if (msg.type() === "error") {
    consoleLogs.push(`[console.error] ${text.slice(0, 300)}`);
    if (/afSandboxTtl|af-sandbox-ttl|google-antigravity|command .* not found|CANNOT use API proposal|Activating extension .* failed/i.test(text)) {
      errors.push(`console.error: ${text}`);
    }
  }
});

try {
  await page.goto(`https://${host}/?folder=/workspace`, { waitUntil: "domcontentloaded", timeout: 120_000 });

  // 1. Wait for code-server workbench to load and verify Dark theme.
  const workbench = page.locator(".monaco-workbench").first();
  await workbench.waitFor({ state: "visible", timeout: 90_000 });
  const wbInfo = await workbench.evaluate((el) => {
    const bg = getComputedStyle(el).backgroundColor;
    return { className: el.className, backgroundColor: bg };
  });
  console.log("workbench:", JSON.stringify(wbInfo));
  if (!wbInfo.className.includes("vs-dark")) {
    throw new Error(`Expected dark theme (vs-dark class on .monaco-workbench), got: ${wbInfo.className}`);
  }

  // 2. Verify no Workspace Trust modal is blocking /workspace.
  const trustDialogCount = await page.locator(".dialog-box", { hasText: /Do you trust the authors/i }).count();
  if (trustDialogCount > 0) {
    throw new Error("Workspace Trust dialog appeared despite --disable-workspace-trust");
  }
  console.log("workspace trust: no blocking dialog");

  // 3. Wait for the Sandbox TTL status bar item to render with a countdown.
  const chip = page.locator(".statusbar-item", { hasText: /Sandbox:/ }).first();
  await chip.waitFor({ state: "visible", timeout: 60_000 });
  const chipText = (await chip.textContent())?.trim() || "";
  console.log("status bar chip:", chipText);

  // 4. Click the chip and verify the QuickPick menu opens with expected actions.
  await chip.click();
  const quickInput = page.locator(".quick-input-widget");
  await quickInput.waitFor({ state: "visible", timeout: 10_000 });
  const menuText = (await quickInput.textContent()) || "";
  for (const expectedItem of ["Keep awake 1h", "Refresh AI Models", "Save & Stop"]) {
    if (!menuText.includes(expectedItem)) {
      throw new Error(`QuickPick missing expected item "${expectedItem}": ${menuText.slice(0, 400)}`);
    }
  }
  console.log("QuickPick menu verified (Keep awake 1h + Refresh AI Models + Save & Stop)");

  // Trigger "Refresh AI Models" and wait briefly for toast/completion.
  await quickInput.locator(".monaco-list-row", { hasText: "Refresh AI Models" }).first().click();
  await page.waitForTimeout(3000);
  const notifsAfterRefresh = await page.locator(".notification-list-item").allTextContents();
  console.log("notifications after Refresh AI Models:", JSON.stringify(notifsAfterRefresh));

  // 5. Check for Google Antigravity extension icon in Activity Bar.
  const antigravityIcon = page.locator('.activitybar [aria-label*="Antigravity" i], .composite-bar [aria-label*="Antigravity" i]').first();
  const antigravityVisible = await antigravityIcon.isVisible().catch(() => false);
  const activityLabels = await page.locator(".activitybar .action-label").evaluateAll((els) =>
    els.map((e) => e.getAttribute("aria-label") || e.textContent || "").filter(Boolean),
  );
  console.log("activity bar items:", JSON.stringify(activityLabels));
  console.log("antigravity activity bar visible:", antigravityVisible);
  if (!antigravityVisible) {
    // Wait a moment in case extension activation is finishing.
    await antigravityIcon.waitFor({ state: "visible", timeout: 20_000 }).catch(() => {});
    const retryVisible = await antigravityIcon.isVisible().catch(() => false);
    if (!retryVisible) {
      errors.push(`Google Antigravity activity bar icon not visible (items: ${activityLabels.join(", ")})`);
    }
  }

  // 6. Verify native VS Code Chat / Language Models command is available.
  await page.keyboard.press("F1");
  await quickInput.waitFor({ state: "visible", timeout: 10_000 });
  const cmdInput = quickInput.locator("input.input");
  await cmdInput.fill("Chat: Manage Language Models");
  await page.waitForTimeout(1000);
  const manageLmRows = await quickInput.locator(".monaco-list-row").allTextContents();
  console.log("command palette (Chat: Manage Language Models):", JSON.stringify(manageLmRows.slice(0, 5)));
  const hasManageLm = manageLmRows.some((t) => /Manage Language Models/i.test(t));
  if (!hasManageLm) {
    errors.push(`Command "Chat: Manage Language Models" not found in Command Palette`);
  } else {
    await page.keyboard.press("Enter");
    await page.waitForTimeout(3000);
    const lmViewText = await page.locator(".editor-container").first().textContent().catch(() => "");
    console.log("language models view snippet:", (lmViewText || "").trim().slice(0, 400));
  }

  // 7. Verify no critical VS Code error notification appeared.
  const notifications = await page.locator(".notification-list-item").allTextContents();
  const badNotifs = notifications.filter((t) => /afSandboxTtl|not found|failed|cannot activate/i.test(t));
  if (badNotifs.length) {
    errors.push(`notification: ${badNotifs.join(" | ")}`);
  }

  if (errors.length) {
    console.log("console errors seen:", JSON.stringify(consoleLogs));
    throw new Error(`Errors detected:\n${errors.join("\n")}`);
  }
  console.log("PASS: live code-dev smoke test succeeded");
} finally {
  await browser.close();
}
