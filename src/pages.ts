import type { ReadyState } from "./sandbox";

/** Hermes's dark background, so the screens on the way in match it, whatever the device's setting. */
const BG = "#0d1015";

export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

/** Shown while a container wakes. Polls until the webapp answers, then reloads into it. */
export function startingPage(status: ReadyState): string {
  const failed = status.state === "failed";
  const message = status.state === "starting" ? status.step : "ready";
  return `<!doctype html>
<html lang="en" style="background:${BG}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="dark"><meta name="theme-color" content="${BG}">
<title>Agent Flare</title>
<style>
  :root { color-scheme: dark; --bg: ${BG}; --fg: #ececf0; --muted: #8b8b93; --accent: #f6821f; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 16px; box-sizing: border-box;
         background: var(--bg); color: var(--fg); font: 16px/1.5 system-ui, sans-serif; }
  main { max-width: 32rem; }
  h1 { font-size: 1.25rem; margin: 0 0 .25rem; }
  p { margin: 0; color: var(--muted); overflow-wrap: anywhere; }
  .bar { height: 2px; width: 100%; margin-top: 1rem; background: var(--accent); animation: pulse 1.4s ease-in-out infinite; }
  @keyframes pulse { 50% { opacity: .25; } }
  @media (prefers-reduced-motion: reduce) { .bar { animation: none; } }
</style></head>
<body><main>
${failed
    ? `<h1>Your agent couldn't start</h1><p>${escapeHtml(status.error)}</p><p>Your saved state hasn't been changed. Reload in a minute to try again.</p>`
    : `<h1>Starting your agent</h1><p id="step">${escapeHtml(message)}…</p><div class="bar"></div>
<script>
  async function poll() {
    try {
      const response = await fetch("/__af/status", { cache: "no-store" });
      const { status } = await response.json();
      if (status.state !== "starting") return location.reload();
      document.getElementById("step").textContent = status.step + "\\u2026";
    } catch {}
    setTimeout(poll, 1500);
  }
  setTimeout(poll, 1500);
</script>`}
</main></body></html>`;
}

/** Every container allowed is in use. */
export function capacityPage(): string {
  return `<!doctype html>
<html lang="en" style="background:${BG}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="dark"><meta name="theme-color" content="${BG}">
<title>Agent Flare</title>
<style>
  :root { color-scheme: dark; --bg: ${BG}; --fg: #ececf0; --muted: #8b8b93; --accent: #f6821f; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 16px; box-sizing: border-box;
         background: var(--bg); color: var(--fg); font: 16px/1.5 system-ui, sans-serif; }
  main { max-width: 32rem; } h1 { font-size: 1.25rem; margin: 0 0 .25rem; } p { margin: 0 0 1rem; color: var(--muted); }
  a { display: inline-block; padding: .6rem 1.2rem; border-radius: 6px; background: var(--accent); color: #111; text-decoration: none; }
</style></head>
<body><main><h1>At capacity</h1><p>Every agent allowed is awake right now. Your work is saved. Try again in a little while.</p>
<a href="/">Try again</a></main></body></html>`;
}

/** After a planned stop. Waking takes a tap, because an open tab must not be able to start the container. */
export function parkedPage(): string {
  return `<!doctype html>
<html lang="en" style="background:${BG}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="dark"><meta name="theme-color" content="${BG}">
<title>Agent Flare</title>
<style>
  :root { color-scheme: dark; --bg: ${BG}; --fg: #ececf0; --muted: #8b8b93; --accent: #f6821f; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 16px; box-sizing: border-box;
         background: var(--bg); color: var(--fg); font: 16px/1.5 system-ui, sans-serif; }
  main { max-width: 32rem; } h1 { font-size: 1.25rem; margin: 0 0 .25rem; } p { margin: 0 0 1rem; color: var(--muted); }
  button { font: inherit; padding: .6rem 1.2rem; min-height: 44px; border: 0; border-radius: 6px; background: var(--accent); color: #111; }
</style></head>
<body><main><h1>Your agent is asleep</h1><p>Your work was saved.</p>
<form method="post" action="/__af/wake"><button>Wake it up</button></form></main></body></html>`;
}

/** Shown while code-server (VS Code) wakes. Polls /__af/code/status until ready, then reloads. */
export function codeStartingPage(step?: string): string {
  const message = step || "starting";
  return `<!doctype html>
<html lang="en" style="background:${BG}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="dark"><meta name="theme-color" content="${BG}">
<title>Agent Flare — VS Code</title>
<style>
  :root { color-scheme: dark; --bg: ${BG}; --fg: #ececf0; --muted: #8b8b93; --accent: #f6821f; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 16px; box-sizing: border-box;
         background: var(--bg); color: var(--fg); font: 16px/1.5 system-ui, sans-serif; }
  main { max-width: 32rem; }
  h1 { font-size: 1.25rem; margin: 0 0 .25rem; }
  p { margin: 0; color: var(--muted); overflow-wrap: anywhere; }
  .bar { height: 2px; width: 100%; margin-top: 1rem; background: var(--accent); animation: pulse 1.4s ease-in-out infinite; }
  @keyframes pulse { 50% { opacity: .25; } }
  @media (prefers-reduced-motion: reduce) { .bar { animation: none; } }
</style></head>
<body><main>
<h1>Starting VS Code</h1><p id="step">${escapeHtml(message)}…</p><div class="bar"></div>
<script>
  async function poll() {
    try {
      const response = await fetch("/__af/code/status", { cache: "no-store" });
      if (response.ok) {
        const data = await response.json();
        if (data.code_running === true || data.status === "ready") return location.reload();
        if (data.step) document.getElementById("step").textContent = data.step + "\\u2026";
      }
    } catch {}
    setTimeout(poll, 1500);
  }
  setTimeout(poll, 1500);
</script>
</main></body></html>`;
}

/** After a planned stop of the VS Code sandbox. Waking takes a tap. */
export function codeParkedPage(reason?: string): string {
  const heading =
    reason === "idle"
      ? "Your VS Code sandbox went to sleep after inactivity"
      : "Your VS Code sandbox is asleep";
  return `<!doctype html>
<html lang="en" style="background:${BG}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="dark"><meta name="theme-color" content="${BG}">
<title>Agent Flare — VS Code</title>
<style>
  :root { color-scheme: dark; --bg: ${BG}; --fg: #ececf0; --muted: #8b8b93; --accent: #f6821f; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 16px; box-sizing: border-box;
         background: var(--bg); color: var(--fg); font: 16px/1.5 system-ui, sans-serif; }
  main { max-width: 32rem; } h1 { font-size: 1.25rem; margin: 0 0 .25rem; } p { margin: 0 0 1rem; color: var(--muted); }
  button { font: inherit; padding: .6rem 1.2rem; min-height: 44px; border: 0; border-radius: 6px; background: var(--accent); color: #111; cursor: pointer; }
</style></head>
<body><main><h1>${escapeHtml(heading)}</h1><p>Your work was saved.</p>
<form method="post" action="/__af/code/wake"><button>Wake VS Code</button></form></main></body></html>`;
}

/** Read-only status overview for Hermes and VS Code with links to open or stop either app. */
export function launcherPage(email: string, hermesHost: string, codeHost: string): string {
  const safeEmail = escapeHtml(email);
  const safeHermes = escapeHtml(hermesHost);
  const safeCode = escapeHtml(codeHost);
  const hermesHref = hermesHost ? `https://${safeHermes}/` : "/";
  const codeHref = codeHost ? `https://${safeCode}/` : "";
  return `<!doctype html>
<html lang="en" style="background:${BG}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="dark"><meta name="theme-color" content="${BG}">
<title>Agent Flare — Launcher</title>
<style>
  :root { color-scheme: dark; --bg: ${BG}; --card: #141922; --border: #232a36; --fg: #ececf0; --muted: #8b8b93; --accent: #f6821f; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 16px; box-sizing: border-box;
         background: var(--bg); color: var(--fg); font: 16px/1.5 system-ui, sans-serif; }
  main { width: 100%; max-width: 40rem; }
  h1 { font-size: 1.35rem; margin: 0 0 .25rem; }
  .sub { margin: 0 0 1.25rem; color: var(--muted); font-size: .95rem; }
  .grid { display: grid; gap: 1rem; grid-template-columns: repeat(auto-fit, minmax(16rem, 1fr)); }
  .card { background: var(--card); border: 1px solid var(--border); border-radius: 10px; padding: 1rem 1.15rem; }
  .card h2 { font-size: 1.1rem; margin: 0 0 .35rem; }
  .status { color: var(--muted); font-size: .9rem; margin: 0 0 .9rem; min-height: 1.4em; }
  .actions { display: flex; gap: .5rem; flex-wrap: wrap; }
  a.btn, button.btn { font: inherit; font-size: .9rem; padding: .45rem .9rem; border-radius: 6px; text-decoration: none; border: 1px solid var(--border); cursor: pointer; }
  a.primary { background: var(--accent); color: #111; border-color: var(--accent); }
  button.secondary { background: transparent; color: var(--fg); }
</style></head>
<body><main>
<h1>Agent Flare</h1>
<p class="sub">Signed in as ${safeEmail}</p>
<div class="grid">
  <section class="card">
    <h2>Hermes Agent</h2>
    <p class="status" id="hermes-status">Checking status…</p>
    <div class="actions">
      <a class="btn primary" href="${hermesHref}">Open Hermes</a>
      <button class="btn secondary" id="hermes-stop" type="button">Stop</button>
    </div>
  </section>
  <section class="card">
    <h2>VS Code</h2>
    <p class="status" id="code-status">${codeHost ? "Checking status…" : "Not configured"}</p>
    <div class="actions">
      ${codeHref ? `<a class="btn primary" href="${codeHref}">Open VS Code</a>` : ""}
      ${codeHref ? `<button class="btn secondary" id="code-stop" type="button">Stop</button>` : ""}
    </div>
  </section>
</div>
<script>
  function fmtHermes(h) {
    if (!h) return "Unavailable";
    if (h.parked) return "Asleep (saved)";
    return h.running === false ? "Stopped" : (h.lease && h.lease.reason ? h.lease.reason : "Running");
  }
  function fmtCode(c) {
    if (!c || c.available === false) return "Unavailable";
    if (c.parked) return "Asleep (saved)";
    if (c.code_running) return "Running";
    return c.running ? "Container awake (VS Code idle)" : "Stopped";
  }
  async function refresh() {
    try {
      const res = await fetch("/__af/launcher/status", { cache: "no-store" });
      if (!res.ok) return;
      const data = await res.json();
      document.getElementById("hermes-status").textContent = fmtHermes(data.hermes);
      if (${codeHost ? "true" : "false"}) {
        document.getElementById("code-status").textContent = fmtCode(data.code);
      }
    } catch {}
  }
  document.getElementById("hermes-stop")?.addEventListener("click", async () => {
    await fetch("/__af/lease/stop", { method: "POST" });
    refresh();
  });
  document.getElementById("code-stop")?.addEventListener("click", async () => {
    await fetch("/__af/code/stop", { method: "POST" });
    refresh();
  });
  refresh();
</script>
</main></body></html>`;
}
