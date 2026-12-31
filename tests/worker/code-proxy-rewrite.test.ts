import { describe, expect, it, vi } from "vitest";
import vm from "node:vm";

import {
  appendFrameAncestors,
  buildCodeProxyShimScript,
  parseCodeProxyPath,
  rewriteProxyCss,
  rewriteProxyHtml,
  rewriteProxyLocation,
} from "../../src/code-proxy-rewrite";

describe("code-proxy-rewrite", () => {
  it("parses valid /proxy/<port> paths and blocks port 3000 or out-of-range ports", () => {
    expect(parseCodeProxyPath("/proxy/40575/")).toEqual({ port: 40575, prefix: "/proxy/40575", rest: "/" });
    expect(parseCodeProxyPath("/proxy/40575/main.js")).toEqual({
      port: 40575,
      prefix: "/proxy/40575",
      rest: "/main.js",
    });
    expect(parseCodeProxyPath("/proxy/1024")).toEqual({ port: 1024, prefix: "/proxy/1024", rest: "" });
    expect(parseCodeProxyPath("/proxy/65535/a/b")).toEqual({ port: 65535, prefix: "/proxy/65535", rest: "/a/b" });

    expect(parseCodeProxyPath("/proxy/3000/")).toEqual({
      port: 3000,
      prefix: "/proxy/3000",
      rest: "/",
      blocked: true,
    });
    expect(parseCodeProxyPath("/proxy/80/")).toEqual({
      port: 80,
      prefix: "/proxy/80",
      rest: "/",
      blocked: true,
    });
    expect(parseCodeProxyPath("/proxy/1023/")).toEqual({
      port: 1023,
      prefix: "/proxy/1023",
      rest: "/",
      blocked: true,
    });
    expect(parseCodeProxyPath("/proxy/65536/")).toEqual({
      port: 65536,
      prefix: "/proxy/65536",
      rest: "/",
      blocked: true,
    });

    expect(parseCodeProxyPath("/")).toBeNull();
    expect(parseCodeProxyPath("/PROXY/40575/")).toBeNull();
    expect(parseCodeProxyPath("/proxy/abc/")).toBeNull();
  });

  it("rewrites HTML attributes, injects shim with CSP nonce, and skips external / proxy / __af paths", () => {
    const html = [
      "<!doctype html><html><head>",
      '<link rel="stylesheet" href="/jetbox.css?v=1" />',
      '<link rel="stylesheet" href=\'//cdn.example.com/a.css\' />',
      '<link rel="stylesheet" href="/proxy/40575/already.css" />',
      '<link rel="stylesheet" href="/__af/keep.css" />',
      '<script src="/cdn-cgi/rum"></script>',
      '<script nonce="headNonce">window.x=1;</script>',
      "</head><body>",
      '<script defer src="/prism_bundle.js?v=2"></script>',
      '<script src="/main.js?v=3"></script>',
      '<form action="/submit"></form>',
      '<img src="https://example.com/pic.png" />',
      "</body></html>",
    ].join("");

    const out = rewriteProxyHtml(html, "/proxy/40575", "script-src 'self' 'nonce-cspNonce123'");
    expect(out).toContain('href="/proxy/40575/jetbox.css?v=1"');
    expect(out).toContain("href='//cdn.example.com/a.css'");
    expect(out).toContain('href="/proxy/40575/already.css"');
    expect(out).toContain('href="/__af/keep.css"');
    expect(out).toContain('src="/cdn-cgi/rum"');
    expect(out).toContain('src="/proxy/40575/prism_bundle.js?v=2"');
    expect(out).toContain('src="/proxy/40575/main.js?v=3"');
    expect(out).toContain('action="/proxy/40575/submit"');
    expect(out).toContain('src="https://example.com/pic.png"');
    expect(out).toContain('<script nonce="cspNonce123">(()=>{if(window.__afProxyShim)');

    const headNonceOut = rewriteProxyHtml(html, "/proxy/40575", null);
    expect(headNonceOut).toContain('<script nonce="headNonce">(()=>{if(window.__afProxyShim)');
  });

  it("rewrites root-relative CSS url() references without touching external/proxy/data URLs", () => {
    const css = [
      'body { background: url(/bg.png); }',
      'a { background: url("/img/a.svg"); }',
      "b { background: url('/proxy/40575/kept.png'); }",
      "c { background: url(//cdn.example.com/x.png); }",
      "d { background: url(data:image/svg+xml,<svg/>); }",
      "e { background: url(/__af/x.png); }",
    ].join("\n");
    const out = rewriteProxyCss(css, "/proxy/40575");
    expect(out).toContain("url(/proxy/40575/bg.png)");
    expect(out).toContain('url("/proxy/40575/img/a.svg")');
    expect(out).toContain("url('/proxy/40575/kept.png')");
    expect(out).toContain("url(//cdn.example.com/x.png)");
    expect(out).toContain("url(data:image/svg+xml,<svg/>)");
    expect(out).toContain("url(/__af/x.png)");
  });

  it("rewrites Location headers inside the proxy prefix only when same-origin root-relative", () => {
    expect(rewriteProxyLocation("/auth?next=/", "/proxy/40575", "https://code.example.com")).toBe(
      "/proxy/40575/auth?next=/",
    );
    expect(
      rewriteProxyLocation("https://code.example.com/login?a=1", "/proxy/40575", "https://code.example.com"),
    ).toBe("https://code.example.com/proxy/40575/login?a=1");
    expect(rewriteProxyLocation("/proxy/40575/home", "/proxy/40575", "https://code.example.com")).toBe(
      "/proxy/40575/home",
    );
    expect(rewriteProxyLocation("/__af/launch", "/proxy/40575", "https://code.example.com")).toBe("/__af/launch");
    expect(rewriteProxyLocation("https://accounts.google.com/o/oauth2", "/proxy/40575", "https://code.example.com")).toBe(
      "https://accounts.google.com/o/oauth2",
    );
    expect(rewriteProxyLocation(null, "/proxy/40575", "https://code.example.com")).toBeNull();
  });

  it("appends origin to frame-ancestors CSP directives idempotently", () => {
    const agyCsp =
      "frame-ancestors 'self' http://localhost:* https://localhost:* vscode-webview:; report-uri https://csp.withgoogle.com/csp/JetskiWeb, img-src 'self' data: https:";
    const once = appendFrameAncestors(agyCsp, "https://code-dev.hermes-test.app");
    expect(once).toBe(
      "frame-ancestors 'self' http://localhost:* https://localhost:* vscode-webview: https://code-dev.hermes-test.app; report-uri https://csp.withgoogle.com/csp/JetskiWeb, img-src 'self' data: https:",
    );
    expect(appendFrameAncestors(once, "https://code-dev.hermes-test.app")).toBe(once);
    expect(appendFrameAncestors("default-src 'self'", "https://code-dev.hermes-test.app")).toBe("default-src 'self'");
    expect(appendFrameAncestors(null, "https://code-dev.hermes-test.app")).toBeNull();
    expect(appendFrameAncestors("frame-ancestors 'none'; img-src 'self'", "https://agents.example.com")).toBe(
      "frame-ancestors https://agents.example.com; img-src 'self'",
    );
    expect(appendFrameAncestors("frame-ancestors 'none' 'self'", "https://agents.example.com")).toBe(
      "frame-ancestors 'self' https://agents.example.com",
    );
  });

  it("can disable history.replaceState inside iframes for /agy-hub", () => {
    const html = '<html><head></head><body><script src="/main.js"></script></body></html>';
    const out = rewriteProxyHtml(html, "/agy-hub", null, { replaceHistoryInIframe: false });
    expect(out).toContain('src="/agy-hub/main.js"');
    expect(out).toContain('const P="/agy-hub"');
    expect(out).not.toContain("history.replaceState");
  });

  it("shim rewrites same-origin fetch, Request, XHR, WebSocket, and preserves external origins", () => {
    const fetchCalls: unknown[] = [];
    const reqCalls: unknown[] = [];
    const xhrCalls: unknown[] = [];
    const wsCalls: unknown[] = [];
    const beaconCalls: unknown[] = [];
    const attrCalls: unknown[] = [];

    class MockRequest {
      url: string;
      constructor(input: unknown) {
        this.url = typeof input === "string" ? input : (input as { url?: string; href?: string }).url ?? String(input);
        reqCalls.push(this.url);
      }
    }
    class MockXHR {
      open(method: string, url: string) {
        xhrCalls.push([method, url]);
      }
    }
    class MockWS {
      static CONNECTING = 0;
      static OPEN = 1;
      static CLOSING = 2;
      static CLOSED = 3;
      url: string;
      constructor(url: string, protocols?: unknown) {
        this.url = url;
        wsCalls.push([url, protocols]);
      }
    }
    class MockElement {
      tagName = "SCRIPT";
      setAttribute(name: string, value: string) {
        attrCalls.push([name, value]);
      }
    }

    const win: Record<string, unknown> = {
      location: { host: "code.example.com", origin: "https://code.example.com", href: "https://code.example.com/proxy/40575/" },
      Request: MockRequest,
      fetch: vi.fn((input: unknown) => {
        fetchCalls.push(typeof input === "string" ? input : (input as { url: string }).url);
      }),
      XMLHttpRequest: MockXHR,
      WebSocket: MockWS,
      Element: MockElement,
      navigator: {
        sendBeacon: (url: string) => {
          beaconCalls.push(url);
          return true;
        },
      },
      URL,
    };
    win.window = win;
    const context = vm.createContext(win);
    vm.runInContext(buildCodeProxyShimScript("/proxy/40575"), context);

    const W = win as {
      fetch: (i: unknown) => void;
      Request: new (i: unknown) => { url: string };
      XMLHttpRequest: new () => { open: (m: string, u: string) => void };
      WebSocket: { new (u: string, p?: unknown): { url: string }; OPEN: number };
      Element: new () => { setAttribute: (n: string, v: string) => void };
      navigator: { sendBeacon: (u: string) => boolean };
    };

    W.fetch("/api/rpc");
    W.fetch("https://code.example.com/exa.service/Call");
    W.fetch("https://code.example.com/proxy/40575/already");
    W.fetch("https://fonts.googleapis.com/css");
    W.fetch(new W.Request("/chatski-connect"));
    W.fetch("data:text/plain,hi");

    new W.XMLHttpRequest().open("POST", "/xhr/path");
    new W.XMLHttpRequest().open("GET", "https://external.test/x");

    expect(W.WebSocket.OPEN).toBe(1);
    new W.WebSocket("wss://code.example.com/voice/ws", ["jetski-voice-proto"]);
    new W.WebSocket("wss://other.test/ws");

    W.navigator.sendBeacon("/beacon");
    new W.Element().setAttribute("src", "/dynamic.js");

    expect(fetchCalls).toEqual([
      "/proxy/40575/api/rpc",
      "https://code.example.com/proxy/40575/exa.service/Call",
      "https://code.example.com/proxy/40575/already",
      "https://fonts.googleapis.com/css",
      "/proxy/40575/chatski-connect",
      "data:text/plain,hi",
    ]);
    expect(reqCalls).toEqual(["/proxy/40575/chatski-connect"]);
    expect(xhrCalls).toEqual([
      ["POST", "/proxy/40575/xhr/path"],
      ["GET", "https://external.test/x"],
    ]);
    expect(wsCalls).toEqual([
      ["wss://code.example.com/proxy/40575/voice/ws", ["jetski-voice-proto"]],
      ["wss://other.test/ws", undefined],
    ]);
    expect(beaconCalls).toEqual(["/proxy/40575/beacon"]);
    expect(attrCalls).toEqual([["src", "/proxy/40575/dynamic.js"]]);
  });

  it("skips /cdn-cgi/, rewrites relative paths, and strips /proxy/<port> via history.replaceState in iframes only", () => {
    const runShim = (inIframe: boolean) => {
      const fetchCalls: string[] = [];
      const replaceCalls: unknown[][] = [];
      const loc = {
        host: "code.example.com",
        origin: "https://code.example.com",
        pathname: "/proxy/40575/",
        search: "?extensionView=true",
        hash: "",
        href: "https://code.example.com/proxy/40575/?extensionView=true",
      };
      const win: Record<string, unknown> = {
        location: loc,
        history: {
          state: { k: 1 },
          replaceState: (state: unknown, title: string, url: string) => {
            replaceCalls.push([state, title, url]);
            loc.pathname = url.split("?")[0];
            loc.href = `https://code.example.com${url}`;
          },
        },
        fetch: (input: unknown) => {
          fetchCalls.push(String(input));
        },
        URL,
      };
      win.window = win;
      win.self = win;
      win.top = inIframe ? {} : win;
      vm.runInContext(buildCodeProxyShimScript("/proxy/40575"), vm.createContext(win));
      const W = win as { fetch: (u: string) => void };
      W.fetch("/cdn-cgi/rum?x=1");
      W.fetch("i18n/en.json?v=1");
      W.fetch("./sub/a.js");
      return { fetchCalls, replaceCalls };
    };

    const iframeRes = runShim(true);
    expect(iframeRes.replaceCalls).toEqual([[{ k: 1 }, "", "/?extensionView=true"]]);
    expect(iframeRes.fetchCalls).toEqual([
      "/cdn-cgi/rum?x=1",
      "/proxy/40575/i18n/en.json?v=1",
      "/proxy/40575/sub/a.js",
    ]);

    const topRes = runShim(false);
    expect(topRes.replaceCalls).toEqual([]);
    expect(topRes.fetchCalls).toEqual([
      "/cdn-cgi/rum?x=1",
      "i18n/en.json?v=1",
      "./sub/a.js",
    ]);
  });

  it("closes open proxied WebSockets and blocks reconnects when parked via same-origin message or window.top", () => {
    const setup = (topParked = false) => {
      const created: Array<{ url: string; close: ReturnType<typeof vi.fn> }> = [];
      const listeners = new Map<string, Array<(ev: unknown) => void>>();

      class MockWS {
        static CONNECTING = 0;
        static OPEN = 1;
        static CLOSING = 2;
        static CLOSED = 3;
        url: string;
        readyState = 1;
        close = vi.fn(() => {
          this.readyState = 3;
        });
        addEventListener = vi.fn();
        constructor(url: string) {
          this.url = url;
          created.push(this);
        }
      }

      const win: Record<string, unknown> = {
        location: {
          host: "code.example.com",
          origin: "https://code.example.com",
          pathname: "/proxy/40575/",
          search: "",
          hash: "",
          href: "https://code.example.com/proxy/40575/",
        },
        top: { __afSandboxParked: topParked },
        WebSocket: MockWS,
        addEventListener: (type: string, fn: (ev: unknown) => void) => {
          if (!listeners.has(type)) listeners.set(type, []);
          listeners.get(type)!.push(fn);
        },
        URL,
      };
      win.window = win;
      win.self = win;
      vm.runInContext(buildCodeProxyShimScript("/proxy/40575"), vm.createContext(win));
      return {
        created,
        listeners,
        WebSocket: win.WebSocket as new (u: string) => { url: string; readyState: number; CLOSED: number },
      };
    };

    // Case 1: parked via same-origin postMessage; cross-origin messages are ignored.
    const msgCase = setup(false);
    const active = new msgCase.WebSocket("wss://code.example.com/connect-websocket");
    expect(msgCase.created).toHaveLength(1);
    expect(active.readyState).toBe(1);

    for (const fn of msgCase.listeners.get("message") ?? []) {
      fn({ origin: "https://evil.test", data: { type: "af-sandbox-parked", parked: true } });
    }
    expect(msgCase.created[0].close).not.toHaveBeenCalled();

    for (const fn of msgCase.listeners.get("message") ?? []) {
      fn({ origin: "https://code.example.com", data: { type: "af-sandbox-parked", parked: true } });
    }
    expect(msgCase.created[0].close).toHaveBeenCalledWith(1000, "sandbox-parked");

    const blocked = new msgCase.WebSocket("wss://code.example.com/connect-websocket");
    expect(msgCase.created).toHaveLength(1);
    expect(blocked.readyState).toBe(3);

    // Cross-origin WebSocket is still permitted.
    new msgCase.WebSocket("wss://external.test/ws");
    expect(msgCase.created).toHaveLength(2);

    // Case 2: already parked via window.top.__afSandboxParked.
    const topCase = setup(true);
    const stub = new topCase.WebSocket("wss://code.example.com/connect-websocket");
    expect(topCase.created).toHaveLength(0);
    expect(stub.readyState).toBe(3);
    expect(stub.CLOSED).toBe(3);
  });

  it("blocks proxied fetch, XHR, EventSource, and sendBeacon when parked while allowing /__af/* and external origins", () => {
    const fetchCalls: string[] = [];
    const xhrOpenCalls: string[] = [];
    const xhrSendCalls: unknown[] = [];
    const esCalls: string[] = [];
    const beaconCalls: string[] = [];

    class MockRequest {
      url: string;
      constructor(input: unknown) {
        this.url = String(input);
      }
    }
    class MockXHR {
      open(method: string, url: string) {
        xhrOpenCalls.push(`${method} ${url}`);
      }
      send(body?: unknown) {
        xhrSendCalls.push(body ?? null);
      }
    }
    class MockES {
      url: string;
      readyState = 1;
      constructor(url: string) {
        this.url = url;
        esCalls.push(url);
      }
    }

    const win: Record<string, unknown> = {
      location: {
        host: "code.example.com",
        origin: "https://code.example.com",
        pathname: "/proxy/40575/",
        search: "",
        hash: "",
        href: "https://code.example.com/proxy/40575/",
      },
      top: { __afSandboxParked: true },
      Request: MockRequest,
      fetch: (input: unknown) => {
        fetchCalls.push(typeof input === "string" ? input : (input as { url: string }).url);
        return Promise.resolve("ok");
      },
      XMLHttpRequest: MockXHR,
      EventSource: MockES,
      navigator: {
        sendBeacon: (url: string) => {
          beaconCalls.push(url);
          return true;
        },
      },
      URL,
    };
    win.window = win;
    win.self = win;
    vm.runInContext(buildCodeProxyShimScript("/proxy/40575"), vm.createContext(win));

    const W = win as {
      fetch: (i: unknown) => Promise<unknown>;
      Request: new (i: unknown) => { url: string };
      XMLHttpRequest: new () => { open: (m: string, u: string) => void; send: (b?: unknown) => void };
      EventSource: new (u: string) => { url: string; readyState: number; CLOSED: number };
      navigator: { sendBeacon: (u: string) => boolean };
    };

    const p1 = W.fetch("/connect-websocket");
    const p2 = W.fetch(new W.Request("/exa/Call"));
    expect(typeof p1.then).toBe("function");
    expect(typeof p2.then).toBe("function");
    expect(fetchCalls).toEqual([]);

    W.fetch("/__af/code/status");
    W.fetch("https://external.test/x");
    expect(fetchCalls).toEqual(["/__af/code/status", "https://external.test/x"]);

    const xhr = new W.XMLHttpRequest();
    xhr.open("GET", "/connect-websocket");
    xhr.send();
    expect(xhrOpenCalls).toEqual([]);
    expect(xhrSendCalls).toEqual([]);

    const es = new W.EventSource("/events");
    expect(esCalls).toEqual([]);
    expect(es.readyState).toBe(2);
    expect(es.CLOSED).toBe(2);

    expect(W.navigator.sendBeacon("/beacon")).toBe(false);
    expect(beaconCalls).toEqual([]);
  });
});
