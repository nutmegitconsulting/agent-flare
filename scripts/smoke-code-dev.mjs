#!/usr/bin/env node
/**
 * Live dev E2E smoke test for coder/code-server + af-sandbox-ttl + Google Antigravity +
 * native Copilot Chat / BYOK Custom Endpoints (Cloudflare AI Gateway + Internal AI)
 * using a Cloudflare Access Service Token (dev-only).
 *
 * Usage:
 *   AF_CODE_HOSTNAME=code-dev.example.com \
 *   AF_DEV_ACCESS_CLIENT_ID=<id> \
 *   AF_DEV_ACCESS_CLIENT_SECRET=<secret> \
 *   node scripts/smoke-code-dev.mjs
 */
import { createRequire } from "node:module";
import { join } from "node:path";

const host = (process.env.AF_CODE_HOSTNAME || process.argv[2] || "").trim().replace(/^https?:\/\//, "").replace(/\/+$/, "");
const clientId = (process.env.AF_DEV_ACCESS_CLIENT_ID || "").trim();
const clientSecret = (process.env.AF_DEV_ACCESS_CLIENT_SECRET || "").trim();
const screenshotDir = (process.env.SMOKE_SCREENSHOT_DIR || "").trim();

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
    headers: { ...authHeaders, Origin: `https://${host}` },
    signal: AbortSignal.timeout(180_000),
  });
  const wakeText = await wakeRes.text();
  if (!wakeRes.ok) throw new Error(`POST /__af/code/wake -> HTTP ${wakeRes.status}: ${wakeText.slice(0, 300)}`);
  console.log("wake response:", wakeText.slice(0, 300));
}

const browser = await playwright.chromium.launch({ headless: true });
const context = await browser.newContext({ extraHTTPHeaders: authHeaders, viewport: { width: 1440, height: 900 } });
// Keep extraHTTPHeaders for wss:// upgrades on the dev host, but strip Access
// service-token headers from third-party origins (open-vsx.org, etc.) so they
// are never leaked and never fail CORS preflight.
await context.route((url) => url.hostname !== host, (route) => {
  const headers = { ...route.request().headers() };
  delete headers["cf-access-client-id"];
  delete headers["cf-access-client-secret"];
  route.continue({ headers });
});
const page = await context.newPage();

const errors = [];
const consoleLogs = [];
page.on("pageerror", (err) => errors.push(`pageerror: ${err.message}`));
page.on("console", (msg) => {
  const text = msg.text();
  if (msg.type() === "error") {
    consoleLogs.push(`[console.error] ${text.slice(0, 300)}`);
    if (/afSandboxTtl|af-sandbox-ttl|google-antigravity|command .* not found|CANNOT use API proposal|Activating extension .* failed|copilot-utility-small|No utility model is configured|self-signed certificate/i.test(text)) {
      errors.push(`console.error: ${text}`);
    }
  }
});

async function sendPromptAndWait(promptText, expectedToken, label, screenshotName) {
  const inputBox = page.locator(".auxiliarybar .interactive-input-editor .view-lines, .auxiliarybar .interactive-input-part .monaco-editor").first();
  await inputBox.waitFor({ state: "visible", timeout: 15_000 });
  await inputBox.click();
  await page.waitForTimeout(200);
  await page.keyboard.type(promptText);
  await page.waitForTimeout(200);
  await page.keyboard.press("Enter");
  console.log(`sent prompt to ${label}: "${promptText}"`);

  const responseLocator = page.locator(".auxiliarybar .interactive-response").last();
  const deadline = Date.now() + 45_000;
  let lastText = "";
  while (Date.now() < deadline) {
    await page.waitForTimeout(2_000);
    const count = await responseLocator.count();
    if (count > 0) {
      const rendered = (await responseLocator.locator(".rendered-markdown").allTextContents().catch(() => []))
        .join(" ")
        .replace(/\s+/g, " ")
        .trim();
      const raw = ((await responseLocator.textContent().catch(() => "")) || "").replace(/\s+/g, " ").trim();
      lastText = rendered || raw;
      if (rendered.toUpperCase().includes(expectedToken.toUpperCase())) {
        console.log(`${label} response verified: "${rendered.slice(0, 200)}"`);
        if (screenshotDir && screenshotName) {
          await page.screenshot({ path: join(screenshotDir, screenshotName) });
        }
        return rendered;
      }
      if (/sorry, your request failed|no utility model|githubloginfailed|unauthorized|rate limit|self-signed certificate/i.test(raw)) {
        if (screenshotDir && screenshotName) {
          await page.screenshot({ path: join(screenshotDir, screenshotName) });
        }
        throw new Error(`${label} returned error response: ${raw.slice(0, 400)}`);
      }
    }
  }
  if (screenshotDir && screenshotName) {
    await page.screenshot({ path: join(screenshotDir, screenshotName) });
  }
  throw new Error(`${label} did not return "${expectedToken}" within 45s (last seen: ${lastText.slice(0, 400)})`);
}

try {
  await page.goto(`https://${host}/?folder=/workspace`, { waitUntil: "domcontentloaded", timeout: 120_000 });

  // 1. Wait for code-server workbench to load and apply Dark Modern theme from User/settings.json.
  const workbench = page.locator(".monaco-workbench.vs-dark").first();
  await workbench.waitFor({ state: "visible", timeout: 90_000 });
  const wbInfo = await workbench.evaluate((el) => ({
    className: el.className,
    backgroundColor: getComputedStyle(el).backgroundColor,
  }));
  console.log("workbench (dark theme):", JSON.stringify(wbInfo));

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

  // 4. Directly open the Chat model picker (WITHOUT opening Manage Language Models first!)
  // and wait for primeLanguageModels() in af-sandbox-ttl to populate both BYOK provider tabs.
  const picker = page.locator(".auxiliarybar .model-picker-name").first();
  await picker.waitFor({ state: "visible", timeout: 20_000 });
  let cfTabVisible = false;
  let internalTabVisible = false;
  const pickerDeadline = Date.now() + 30_000;
  while (Date.now() < pickerDeadline) {
    await picker.click();
    await page.waitForTimeout(1_000);
    cfTabVisible = await page.locator('.context-view [role="radio"][aria-label="Cloudflare AI Gateway"]').isVisible().catch(() => false);
    internalTabVisible = await page.locator('.context-view [role="radio"][aria-label="Internal AI"]').isVisible().catch(() => false);
    if (cfTabVisible && internalTabVisible) {
      break;
    }
    await page.keyboard.press("Escape");
    await page.waitForTimeout(2_000);
  }
  if (!cfTabVisible || !internalTabVisible) {
    throw new Error(`BYOK provider tabs did not auto-load in Chat model picker (cf=${cfTabVisible}, internal=${internalTabVisible})`);
  }
  console.log("BYOK model picker auto-loaded BOTH tabs on startup (Cloudflare AI Gateway + Internal AI)");

  // Check there is no remote-Copilot BYOK warning and no "Set BYOK utility models" banner.
  const remoteByokWarnCount = await page.locator(".auxiliarybar", { hasText: /BYOK\) models aren't available in this remote Copilot session/i }).count();
  if (remoteByokWarnCount > 0) {
    errors.push("Chat pane shows remote Copilot BYOK disabled warning");
  } else {
    console.log("chat harness: no remote BYOK warning");
  }
  const utilityBannerCount = await page.locator(".auxiliarybar", { hasText: /Set BYOK utility models/i }).count();
  if (utilityBannerCount > 0) {
    errors.push("Chat pane shows 'Set BYOK utility models' banner (chat.byokUtilityModelDefault not applied)");
  } else {
    console.log("chat utility models: no setup banner");
  }

  // 5. Test live inference on Cloudflare AI Gateway!
  const cfTab = page.locator('.context-view [role="radio"][aria-label="Cloudflare AI Gateway"]').first();
  await cfTab.click();
  await page.waitForTimeout(600);
  const cfModelRow = page.locator(".context-view .monaco-list-row", { hasText: /Gemma|GPT|Inkling|DeepSeek/i }).first();
  const cfModelName = (await cfModelRow.textContent())?.trim() || "first CF model";
  await cfModelRow.click();
  await page.waitForTimeout(800);
  console.log(`selected CF model: ${cfModelName}`);
  await sendPromptAndWait("Reply with only the single word: PONG", "PONG", "Cloudflare AI Gateway (Gemma)", "byok-cf-response.png");

  // 5b. Test live inference on Cloudflare AI Gateway GPT OSS 20b!
  const newChatBtn = page.locator('.auxiliarybar a.action-label[aria-label^="New Chat"]').first();
  await newChatBtn.click();
  await page.waitForTimeout(1_000);
  await picker.click();
  await page.waitForTimeout(1_000);
  await page.locator('.context-view [role="radio"][aria-label="Cloudflare AI Gateway"]').first().click();
  await page.waitForTimeout(600);
  const gptOssRow = page.locator(".context-view .monaco-list-row", { hasText: /GPT OSS 20b/i }).first();
  const gptOssName = (await gptOssRow.textContent())?.trim() || "CF GPT OSS 20b";
  await gptOssRow.click();
  await page.waitForTimeout(800);
  console.log(`selected CF model: ${gptOssName}`);
  await sendPromptAndWait("Reply with only the single word: GPTOSSOK", "GPTOSSOK", "Cloudflare AI Gateway (GPT OSS 20b)", "byok-gpt-oss-response.png");

  // 6. Start a New Chat and test live inference on Internal AI!
  await newChatBtn.click();
  await page.waitForTimeout(1_000);
  await picker.click();
  await page.waitForTimeout(1_000);
  const internalTab = page.locator('.context-view [role="radio"][aria-label="Internal AI"]').first();
  await internalTab.waitFor({ state: "visible", timeout: 10_000 });
  await internalTab.click();
  await page.waitForTimeout(600);
  const internalModelRow = page.locator(".context-view .monaco-list-row", { hasText: /inkling/i }).first();
  const internalModelName = (await internalModelRow.textContent())?.trim() || "first Internal AI model";
  await internalModelRow.click();
  await page.waitForTimeout(800);
  console.log(`selected Internal AI model: ${internalModelName}`);
  await sendPromptAndWait("Reply with only the single word: INTERNALOK", "INTERNALOK", "Internal AI", "byok-internal-response.png");

  // 7. Click the Sandbox chip and verify the QuickPick menu rows & Refresh AI Models toast.
  await chip.click();
  const quickInput = page.locator(".quick-input-widget");
  await quickInput.waitFor({ state: "visible", timeout: 10_000 });
  const rows = await quickInput.locator(".monaco-list-row").allTextContents();
  const menuText = rows.join(" | ");
  for (const expectedItem of ["Keep awake 1h", "Refresh AI Models", "Save & Stop"]) {
    if (!menuText.includes(expectedItem)) {
      throw new Error(`QuickPick missing expected item "${expectedItem}": ${menuText.slice(0, 400)}`);
    }
  }
  console.log("QuickPick menu verified (Keep awake 1h + Refresh AI Models + Save & Stop)");
  await quickInput.locator(".monaco-list-row", { hasText: "Refresh AI Models" }).first().click();
  const syncToast = page.locator(".notification-list-item", { hasText: /AI models synced/i }).first();
  await syncToast.waitFor({ state: "visible", timeout: 15_000 });
  console.log("sync toast:", (await syncToast.textContent())?.trim());

  // 8. Verify Google Antigravity extension icon, same-origin path-proxy iframe load, and no 404/CSP failures.
  const antigravityIcon = page.locator('.activitybar [aria-label*="Antigravity" i], .composite-bar [aria-label*="Antigravity" i]').first();
  await antigravityIcon.waitFor({ state: "visible", timeout: 30_000 });
  console.log("Google Antigravity activity bar icon visible");

  const agyFailures = [];
  const agyConsoleErrors = [];
  let proxyDocSeen = false;
  const proxyUrlRe = new RegExp(`^https://${host.replace(/\./g, "\\.")}/proxy/\\d+/`);
  const onResp = (res) => {
    const u = res.url();
    if (proxyUrlRe.test(u) && res.status() === 200 && /\?extensionView=true/i.test(u)) {
      proxyDocSeen = true;
    }
    if (res.status() >= 400 && /main\.js|jetbox\.css|compiled_tailwind\.css|prism_bundle\.js/i.test(u)) {
      agyFailures.push(`HTTP ${res.status()} ${u}`);
    }
  };
  const onConsole = (msg) => {
    const t = msg.text();
    if (msg.type() === "error" && /watchdog\.js|__af\/code\/status/i.test(t)) {
      agyConsoleErrors.push(t.slice(0, 300));
    }
  };
  page.on("response", onResp);
  page.on("console", onConsole);
  try {
    const iconState = await antigravityIcon.evaluate((el) => ({
      ariaLabel: el.getAttribute("aria-label"),
      ariaExpanded: el.getAttribute("aria-expanded"),
      parentClass: el.parentElement?.className || "",
    })).catch(() => null);
    console.log("clicking Antigravity icon:", JSON.stringify(iconState));
    await antigravityIcon.click();
    const sameOriginRe = new RegExp(`^https://${host.replace(/\./g, "\\.")}/(?:proxy/\\d+/)?\\?`);
    let jetskiFrame = null;
    const agyDeadline = Date.now() + 60_000;
    while (Date.now() < agyDeadline) {
      jetskiFrame =
        page
          .frames()
          .find((f) => f.name() === "jetski-frame" && (proxyUrlRe.test(f.url()) || sameOriginRe.test(f.url()))) || null;
      if (jetskiFrame) break;
      await page.waitForTimeout(1_000);
    }
    if (!jetskiFrame) {
      if (screenshotDir) {
        await page.screenshot({ path: join(screenshotDir, "agy-timeout.png") });
      }
      const seenFrames = page.frames().map((f) => `${f.name() || "(unnamed)"}:${f.url()}`).join(" | ");
      throw new Error(`jetski-frame did not load on ${host} path-proxy within 60s (frames: ${seenFrames})`);
    }
    console.log("Antigravity jetski-frame loaded on path-proxy:", jetskiFrame.url().split("#")[0], `(proxyDocSeen=${proxyDocSeen})`);
    if (!proxyDocSeen) {
      errors.push(`Expected a 200 OK response from https://${host}/proxy/<port>/?extensionView=true`);
    }
    await page.waitForTimeout(8_000);
    if (screenshotDir) {
      await page.screenshot({ path: join(screenshotDir, "agy-working.png") });
    }
    const loadFailedCount = await page.frames().reduce(async (accP, f) => {
      const acc = await accP;
      const txt = await f.evaluate(() => document.body?.innerText || "").catch(() => "");
      return acc + (/Couldn't load this view/i.test(txt) ? 1 : 0);
    }, Promise.resolve(0));
    if (loadFailedCount > 0) {
      errors.push("Antigravity panel shows 'Couldn't load this view'");
    }
    if (agyFailures.length) {
      errors.push(`Antigravity asset errors: ${agyFailures.join(" | ")}`);
    }
    if (agyConsoleErrors.length) {
      errors.push(`Antigravity watchdog CSP errors: ${agyConsoleErrors.join(" | ")}`);
    }
  } finally {
    page.off("response", onResp);
    page.off("console", onConsole);
  }

  // 9. Verify no critical VS Code error notification appeared.
  const notifications = await page.locator(".notification-list-item").allTextContents();
  const badNotifs = notifications.filter((t) => /afSandboxTtl|not found|failed|cannot activate|utility model/i.test(t));
  if (badNotifs.length) {
    errors.push(`notification: ${badNotifs.join(" | ")}`);
  }

  if (errors.length) {
    console.log("console errors seen:", JSON.stringify(consoleLogs));
    throw new Error(`Errors detected:\n${errors.join("\n")}`);
  }
  console.log("PASS: live code-dev BYOK E2E smoke test succeeded");
} finally {
  await browser.close();
}
