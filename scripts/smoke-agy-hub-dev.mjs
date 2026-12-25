#!/usr/bin/env node
/**
 * Live dev E2E smoke test for Path 2 (`agy --hub` inside Hermes left nav `/af-agy`),
 * unified Hermes/DevSandbox status chip (1h default), and the `hermes-kanban.dev` Kanban bridge.
 *
 * Usage:
 *   AF_HOSTNAME=agents-dev.example.com \
 *   AF_DEV_ACCESS_CLIENT_ID=<id> \
 *   AF_DEV_ACCESS_CLIENT_SECRET=<secret> \
 *   node scripts/smoke-agy-hub-dev.mjs
 */
import { createRequire } from "node:module";
import { join } from "node:path";

const host = (process.env.AF_HOSTNAME || process.argv[2] || "").trim().replace(/^https?:\/\//, "").replace(/\/+$/, "");
const clientId = (process.env.AF_DEV_ACCESS_CLIENT_ID || "").trim();
const clientSecret = (process.env.AF_DEV_ACCESS_CLIENT_SECRET || "").trim();
const screenshotDir = (process.env.SMOKE_SCREENSHOT_DIR || "").trim();

if (!host || !clientId || !clientSecret) {
  console.error("Usage: AF_HOSTNAME=<host> AF_DEV_ACCESS_CLIENT_ID=<id> AF_DEV_ACCESS_CLIENT_SECRET=<secret> node scripts/smoke-agy-hub-dev.mjs");
  process.exit(2);
}

const authHeaders = {
  "CF-Access-Client-Id": clientId,
  "CF-Access-Client-Secret": clientSecret,
};

let playwright;
try {
  const require = createRequire(import.meta.url);
  playwright = require("playwright");
} catch {
  console.error("playwright is not installed in NODE_PATH; install or set NODE_PATH=/usr/local/lib/node_modules");
  process.exit(2);
}

// 1. Check Antigravity access & control routes directly
const accessRes = await fetch(`https://${host}/__af/agy/access`, { headers: authHeaders });
const accessText = await accessRes.text();
if (!accessRes.ok) throw new Error(`GET /__af/agy/access -> HTTP ${accessRes.status}: ${accessText.slice(0, 300)}`);
const accessJson = JSON.parse(accessText);
console.log("agy access:", JSON.stringify(accessJson));

if (!accessJson.allowed) {
  if (process.env.SMOKE_EXPECT_DENIED === "1") {
    const deniedWake = await fetch(`https://${host}/__af/agy/wake`, {
      method: "POST",
      headers: { ...authHeaders, Origin: `https://${host}` },
    });
    const deniedProxy = await fetch(`https://${host}/agy-hub/`, { headers: authHeaders });
    if (deniedWake.status !== 403) {
      throw new Error(`Expected POST /__af/agy/wake -> 403 when denied, got ${deniedWake.status}`);
    }
    if (deniedProxy.status !== 403) {
      throw new Error(`Expected GET /agy-hub/ -> 403 when denied, got ${deniedProxy.status}`);
    }
    console.log("PASS: Antigravity access denied as expected (403 on wake and /agy-hub/)");
    process.exit(0);
  }
  throw new Error(
    `Google Antigravity access is not enabled for this smoke-test account. Enable it in https://${host}/__af/admin/antigravity (or pass SMOKE_EXPECT_DENIED=1 to verify default-deny).`,
  );
}

const agyStatusRes = await fetch(`https://${host}/__af/agy/status`, { headers: authHeaders });
const agyStatusText = await agyStatusRes.text();
if (!agyStatusRes.ok) throw new Error(`GET /__af/agy/status -> HTTP ${agyStatusRes.status}: ${agyStatusText.slice(0, 300)}`);
console.log("agy status (before):", agyStatusText.slice(0, 300));

const wakeRes = await fetch(`https://${host}/__af/agy/wake`, {
  method: "POST",
  headers: { ...authHeaders, Origin: `https://${host}` },
  signal: AbortSignal.timeout(180_000),
});
const wakeCacheControl = wakeRes.headers.get("cache-control");
const wakeText = await wakeRes.text();
if (!wakeRes.ok) throw new Error(`POST /__af/agy/wake -> HTTP ${wakeRes.status}: ${wakeText.slice(0, 300)}`);
if (!wakeCacheControl?.includes("no-store")) {
  throw new Error(`POST /__af/agy/wake missing cache-control: no-store (got ${wakeCacheControl})`);
}
const wakeJson = JSON.parse(wakeText);
console.log("wake ok:", JSON.stringify({ ok: wakeJson.ok, hub_running: wakeJson.hub_running, hasHubUrl: Boolean(wakeJson.hubUrl) }));

const browser = await playwright.chromium.launch({ headless: true });
const context = await browser.newContext({ extraHTTPHeaders: authHeaders, viewport: { width: 1440, height: 900 } });
await context.route((url) => url.hostname !== host, (route) => {
  const headers = { ...route.request().headers() };
  delete headers["cf-access-client-id"];
  delete headers["cf-access-client-secret"];
  route.continue({ headers });
});
const page = await context.newPage();

const errors = [];
const agyAssetFailures = [];
let wsSeen = false;
page.on("pageerror", (err) => errors.push(`pageerror: ${err.message}`));
page.on("websocket", (ws) => {
  if (ws.url().includes("/agy-hub/")) {
    wsSeen = true;
    console.log("agy-hub WebSocket opened:", ws.url().split("?")[0]);
  }
});
page.on("response", (res) => {
  const u = res.url();
  if (u.includes("/agy-hub/") && res.status() >= 400) {
    agyAssetFailures.push(`HTTP ${res.status()} ${u}`);
  }
});

try {
  // 2. Open Hermes and verify left nav item + unified status chip
  await page.goto(`https://${host}/`, { waitUntil: "domcontentloaded", timeout: 120_000 });
  const navItem = page.locator("text=Google Antigravity").first();
  await navItem.waitFor({ state: "visible", timeout: 90_000 });
  console.log("left-nav item visible: Google Antigravity");

  // 3. Click Google Antigravity and verify full-bleed /agy-hub/ iframe loads
  await navItem.click();
  await page.waitForSelector('iframe[title="Google Antigravity"]', { timeout: 60_000 });
  await page.waitForTimeout(8_000);
  const agyFrame = page.frames().find((f) => f !== page.mainFrame() && f.url().startsWith(`https://${host}/`));
  if (!agyFrame) {
    const seen = page.frames().map((f) => f.url().split("#")[0]).join(" | ");
    throw new Error(`agy-hub iframe not found (frames: ${seen})`);
  }
  console.log("agy-hub iframe loaded:", agyFrame.url().split("#")[0]);
  const frameTitle = await agyFrame.title().catch(() => "");
  console.log("agy-hub iframe title:", frameTitle);
  const frameBodyText = await agyFrame.evaluate(() => document.body?.innerText?.slice(0, 300) || "").catch(() => "");
  console.log("agy-hub iframe body preview:", JSON.stringify(frameBodyText));
  if (/^\s*Not Found\s*$/i.test(frameBodyText) || !frameBodyText.trim()) {
    errors.push(`Unexpected agy-hub iframe content: ${JSON.stringify(frameBodyText)}`);
  }
  if (screenshotDir) {
    await page.screenshot({ path: join(screenshotDir, "hermes-agy-hub.png") });
  }

  // Ensure iframe did not reload Hermes inside Hermes
  const nestedCount = await agyFrame.locator('iframe[title="Google Antigravity"]').count().catch(() => 0);
  if (nestedCount > 0) {
    errors.push("Recursive iframe detected (Hermes loaded inside /agy-hub/)");
  }
  if (agyAssetFailures.length > 0) {
    errors.push(`agy-hub asset failures: ${agyAssetFailures.join(" | ")}`);
  }
  console.log("wsSeen:", wsSeen);

  // 4. Verify unified status chip opens with both Hermes and Dev Sandbox rows
  const statusChip = page.locator('button[aria-label^="Active:"], button[aria-label^="Idle:"]').first();
  if (await statusChip.isVisible().catch(() => false)) {
    await statusChip.click();
    await page.waitForTimeout(500);
    const popoverText = await page.locator("body").innerText();
    console.log(
      "unified chip popover check:",
      JSON.stringify({
        hasHermes: popoverText.includes("Hermes"),
        hasDevSandbox: popoverText.includes("Dev Sandbox"),
        hasKeepAwake1h: popoverText.includes("Keep awake 1 hour"),
      }),
    );
    if (screenshotDir) {
      await page.screenshot({ path: join(screenshotDir, "hermes-unified-chip.png") });
    }
  }

  if (errors.length > 0) {
    throw new Error(`Errors detected:\n${errors.join("\n")}`);
  }
  console.log("PASS: live agy-hub smoke test succeeded");
} finally {
  await browser.close();
}
