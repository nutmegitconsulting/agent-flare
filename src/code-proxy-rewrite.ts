/**
 * Same-origin path-based port-proxy rewriting helpers for `code-server`'s `/proxy/<port>/...`.
 *
 * Keeps all proxied extension/dev-server traffic on `<CODE_HOSTNAME>` itself — zero new
 * hostnames, zero wildcard DNS records, and zero changes to Cloudflare Access or WAF rules.
 */

import { escapeHtml } from "./pages";

export const CODE_PORT = 3000;

export interface ParsedCodeProxyPath {
  port: number;
  prefix: string;
  rest: string;
  blocked?: boolean;
}

const PROXY_PATH_RE = /^\/proxy\/(\d{1,5})(?:(\/.*)|$)/;
const NONCE_VALUE_RE = /'nonce-([A-Za-z0-9+/=_-]+)'/;

/**
 * Parses `/proxy/<port>/...` (case-sensitive `/proxy/`).
 * Blocks port 3000 (`code-server` itself) and ports outside `1024..65535`.
 */
export function parseCodeProxyPath(pathname: string): ParsedCodeProxyPath | null {
  const m = pathname.match(PROXY_PATH_RE);
  if (!m) return null;
  const port = Number(m[1]);
  const prefix = `/proxy/${port}`;
  const rest = m[2] ?? "";
  if (!Number.isInteger(port) || port < 1024 || port > 65535 || port === CODE_PORT) {
    return { port, prefix, rest, blocked: true };
  }
  return { port, prefix, rest };
}

/**
 * Appends `origin` to every `frame-ancestors` directive in a CSP header if not already present.
 * Replaces `'none'` when present so the resulting CSP3 directive remains valid.
 * Preserves comma-separated multi-policy CSP headers.
 */
export function appendFrameAncestors(cspHeader: string | null, origin: string): string | null {
  if (!cspHeader || !origin) return cspHeader;
  const target = origin.trim();
  if (!target) return cspHeader;
  const policies = cspHeader.split(",");
  let changed = false;
  const nextPolicies = policies.map((policy) => {
    const directives = policy.split(";");
    const nextDirectives = directives.map((raw) => {
      const trimmed = raw.trim();
      if (!/^frame-ancestors(?:\s|$)/i.test(trimmed)) return raw;
      const tokens = trimmed.split(/\s+/);
      const existing = tokens.slice(1);
      const filtered = existing.filter((t) => t.toLowerCase() !== "'none'");
      const hadNone = filtered.length !== existing.length;
      const hasTarget = filtered.some((t) => t.toLowerCase() === target.toLowerCase());
      if (!hadNone && hasTarget) {
        return raw;
      }
      changed = true;
      const leading = raw.match(/^\s*/)?.[0] ?? "";
      const nextTokens = hasTarget ? filtered : [...filtered, target];
      return `${leading}${tokens[0]} ${nextTokens.join(" ")}`;
    });
    return nextDirectives.join(";");
  });
  return changed ? nextPolicies.join(",") : cspHeader;
}

function shouldPrefixPathname(pathname: string, prefix: string): boolean {
  if (!pathname.startsWith("/") || pathname.startsWith("//")) return false;
  if (pathname === prefix || pathname.startsWith(`${prefix}/`)) return false;
  if (
    pathname.startsWith("/proxy/") ||
    pathname.startsWith("/absproxy/") ||
    pathname.startsWith("/__af/") ||
    pathname.startsWith("/cdn-cgi/")
  ) {
    return false;
  }
  return true;
}

/**
 * Rewrites `Location` redirect headers returned from `/proxy/<port>/...` so root-relative
 * or same-origin redirects stay inside the proxy prefix.
 */
export function rewriteProxyLocation(location: string | null, prefix: string, origin: string): string | null {
  if (!location) return location;
  if (location.startsWith("/")) {
    return shouldPrefixPathname(location, prefix) ? `${prefix}${location}` : location;
  }
  try {
    const u = new URL(location);
    if (u.origin === origin && shouldPrefixPathname(u.pathname, prefix)) {
      u.pathname = `${prefix}${u.pathname}`;
      return u.toString();
    }
  } catch {
    return location;
  }
  return location;
}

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

export interface ProxyRewriteOptions {
  /** Strip the proxy prefix with `history.replaceState` inside iframes (default true for code-server). */
  replaceHistoryInIframe?: boolean;
}

/**
 * Builds the inline browser shim injected into proxied HTML documents so
 * client-side requests targeting `/` or `window.location.origin` stay inside `prefix`.
 */
export function buildCodeProxyShimScript(prefix: string, options?: ProxyRewriteOptions): string {
  const prefixJson = JSON.stringify(prefix);
  const replaceHistory = options?.replaceHistoryInIframe !== false;
  const historyBlock = replaceHistory
    ? `try{if(window.self!==window.top&&window.history&&typeof window.history.replaceState==="function"){const lp=window.location.pathname||"";if(lp===P||lp.startsWith(P+"/")){let st=lp.slice(P.length)||"/";if(st[0]!=="/")st="/"+st;window.history.replaceState(window.history.state,"",st+(window.location.search||"")+(window.location.hash||""));}}}catch{}`
    : "";
  return `(()=>{if(window.__afProxyShim)return;const P=${prefixJson};window.__afProxyShim=P;let parked=false;const activeWs=new Set();const skip=(p)=>p===P||p.startsWith(P+"/")||p.startsWith("/proxy/")||p.startsWith("/absproxy/")||p.startsWith("/__af/")||p.startsWith("/cdn-cgi/");const sameOrigin=(raw)=>{try{return new URL(String(raw),window.location.href).host===window.location.host;}catch{return false;}};const isProxied=(raw)=>{try{const u=new URL(String(raw),window.location.href);return u.host===window.location.host&&(u.pathname===P||u.pathname.startsWith(P+"/"));}catch{return false;}};const isParked=()=>{if(parked)return true;try{if(window.top&&window.top.__afSandboxParked){parked=true;return true;}}catch{}return false;};const stopAllWs=()=>{parked=true;for(const ws of [...activeWs]){try{if(typeof ws.close==="function")ws.close(1000,"sandbox-parked");}catch{}}activeWs.clear();};const closedWsStub=(url)=>({url:String(url),readyState:3,bufferedAmount:0,extensions:"",protocol:"",binaryType:"blob",onopen:null,onmessage:null,onerror:null,onclose:null,CONNECTING:0,OPEN:1,CLOSING:2,CLOSED:3,send(){},close(){},addEventListener(){},removeEventListener(){},dispatchEvent(){return false;}});const closedEsStub=(url)=>({url:String(url),readyState:2,CLOSED:2,close(){},addEventListener(){},removeEventListener(){},dispatchEvent(){return false;}});if(typeof window.addEventListener==="function"){window.addEventListener("message",(ev)=>{if(ev&&ev.origin===window.location.origin&&ev.data&&ev.data.type==="af-sandbox-parked"&&ev.data.parked===true){stopAllWs();}});}const rw=(raw)=>{if(raw==null)return raw;if(typeof URL==="function"&&raw instanceof URL)return rw(raw.href);const s=String(raw);if(!s||s[0]==="#"||/^(?:data|blob|mailto|javascript):/i.test(s))return raw;if(s[0]==="/"&&s[1]!=="/")return skip(s)?s:P+s;if(/^(?:https?|wss?):/i.test(s)){try{const u=new URL(s);if(u.host===window.location.host&&u.pathname[0]==="/"&&!skip(u.pathname)){u.pathname=P+u.pathname;return u.toString();}}catch{}return raw;}if(!s.startsWith("//")&&!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(s)){try{const u=new URL(s,window.location.href);if(u.host===window.location.host&&u.pathname[0]==="/"&&!skip(u.pathname)){return P+u.pathname+u.search+u.hash;}}catch{}}return raw;};const OrigReq=window.Request;if(typeof OrigReq==="function"){const PatchedReq=function(input,init){if(typeof input==="string"||(typeof URL==="function"&&input instanceof URL)){return new OrigReq(rw(input),init);}return new OrigReq(input,init);};PatchedReq.prototype=OrigReq.prototype;Object.setPrototypeOf(PatchedReq,OrigReq);window.Request=PatchedReq;}const origFetch=window.fetch;if(typeof origFetch==="function"){window.fetch=function(input,init){if(typeof input==="string"||(typeof URL==="function"&&input instanceof URL)){const targetUrl=rw(input);if(isParked()&&isProxied(targetUrl))return new Promise(()=>{});return origFetch.call(this,targetUrl,init);}if(input&&typeof input==="object"&&typeof input.url==="string"){const targetUrl=rw(input.url);if(isParked()&&isProxied(targetUrl))return new Promise(()=>{});if(targetUrl!==input.url&&typeof OrigReq==="function"){return origFetch.call(this,new OrigReq(targetUrl,input),init);}}return origFetch.call(this,input,init);};}if(window.XMLHttpRequest&&window.XMLHttpRequest.prototype){const origOpen=window.XMLHttpRequest.prototype.open;window.XMLHttpRequest.prototype.open=function(method,url,...rest){const nextUrl=rw(url);if(isParked()&&isProxied(nextUrl)){this.__afBlocked=true;return;}this.__afBlocked=false;return origOpen.call(this,method,nextUrl,...rest);};const origSend=window.XMLHttpRequest.prototype.send;if(typeof origSend==="function"){window.XMLHttpRequest.prototype.send=function(...rest){if(this.__afBlocked)return;return origSend.call(this,...rest);};}}const OrigWS=window.WebSocket;if(typeof OrigWS==="function"){const PatchedWS=function(url,protocols){const nextUrl=rw(url);if(isParked()&&sameOrigin(nextUrl))return closedWsStub(nextUrl);const ws=protocols===undefined?new OrigWS(nextUrl):new OrigWS(nextUrl,protocols);if(sameOrigin(nextUrl)){activeWs.add(ws);if(typeof ws.addEventListener==="function"){ws.addEventListener("close",()=>{activeWs.delete(ws);});}}return ws;};PatchedWS.prototype=OrigWS.prototype;for(const k of ["CONNECTING","OPEN","CLOSING","CLOSED"]){if(k in OrigWS)PatchedWS[k]=OrigWS[k];}window.WebSocket=PatchedWS;}const OrigES=window.EventSource;if(typeof OrigES==="function"){const PatchedES=function(url,init){const nextUrl=rw(url);if(isParked()&&isProxied(nextUrl))return closedEsStub(nextUrl);return init===undefined?new OrigES(nextUrl):new OrigES(nextUrl,init);};PatchedES.prototype=OrigES.prototype;window.EventSource=PatchedES;}for(const name of ["Worker","SharedWorker"]){const OrigW=window[name];if(typeof OrigW==="function"){const PatchedW=function(url,opts){return opts===undefined?new OrigW(rw(url)):new OrigW(rw(url),opts);};PatchedW.prototype=OrigW.prototype;window[name]=PatchedW;}}const OrigAudio=window.Audio;if(typeof OrigAudio==="function"){const PatchedAudio=function(src){return src===undefined?new OrigAudio():new OrigAudio(rw(src));};PatchedAudio.prototype=OrigAudio.prototype;window.Audio=PatchedAudio;}if(window.navigator&&typeof window.navigator.sendBeacon==="function"){const origBeacon=window.navigator.sendBeacon.bind(window.navigator);window.navigator.sendBeacon=(url,data)=>{const nextUrl=rw(url);if(isParked()&&isProxied(nextUrl))return false;return origBeacon(nextUrl,data);};}const TAGS=new Set(["SCRIPT","LINK","IMG","AUDIO","VIDEO","SOURCE","IFRAME","FORM"]);if(window.Element&&window.Element.prototype){const origSetAttr=window.Element.prototype.setAttribute;window.Element.prototype.setAttribute=function(name,value){const ln=String(name).toLowerCase();if((ln==="src"||ln==="href"||ln==="action")&&TAGS.has(this.tagName)){return origSetAttr.call(this,name,rw(value));}return origSetAttr.call(this,name,value);};}const patchProp=(ctor,prop)=>{if(!ctor||!ctor.prototype)return;const desc=Object.getOwnPropertyDescriptor(ctor.prototype,prop);if(desc&&typeof desc.set==="function"){Object.defineProperty(ctor.prototype,prop,{configurable:true,enumerable:desc.enumerable,get:desc.get,set(v){return desc.set.call(this,rw(v));}});}};patchProp(window.HTMLScriptElement,"src");patchProp(window.HTMLLinkElement,"href");patchProp(window.HTMLImageElement,"src");patchProp(window.HTMLMediaElement,"src");${historyBlock}})();`;
}

/**
 * Rewrites root-relative HTML asset attributes and injects the runtime proxy shim
 * immediately inside `<head>` (preserving CSP script nonce when present).
 */
export function rewriteProxyHtml(
  html: string,
  prefix: string,
  cspHeader?: string | null,
  options?: ProxyRewriteOptions,
): string {
  let nonce = extractCspNonce(cspHeader);
  if (!nonce) {
    const headMatch = html.match(/<head(?:\s[^>]*)?>([\s\S]*?)<\/head>/i);
    const scope = headMatch ? headMatch[1] : html;
    const nonceMatch = scope.match(/<script\b[^>]*\snonce="([A-Za-z0-9+/=_-]+)"/i);
    nonce = nonceMatch ? nonceMatch[1] : null;
  }
  const rewrittenHtml = html.replace(
    /\b(href|src|action)=(["'])(\/[^"']*)\2/gi,
    (full, attr: string, quote: string, val: string) => {
      if (!shouldPrefixPathname(val, prefix)) return full;
      return `${attr}=${quote}${prefix}${val}${quote}`;
    },
  );
  const nonceAttr = nonce ? ` nonce="${escapeHtml(nonce)}"` : "";
  const tag = `<script${nonceAttr}>${buildCodeProxyShimScript(prefix, options)}</script>`;
  if (/<head(?:\s[^>]*)?>/i.test(rewrittenHtml)) {
    return rewrittenHtml.replace(/<head(?:\s[^>]*)?>/i, (m) => `${m}${tag}`);
  }
  if (/<script\b/i.test(rewrittenHtml)) {
    return rewrittenHtml.replace(/<script\b/i, `${tag}<script`);
  }
  return `${tag}${rewrittenHtml}`;
}

/**
 * Rewrites root-relative CSS `url(/...)` references to stay inside `/proxy/<port>`.
 */
export function rewriteProxyCss(css: string, prefix: string): string {
  return css.replace(
    /url\(\s*(["']?)(\/[^)"']*)\1\s*\)/gi,
    (full, quote: string, val: string) => {
      if (!shouldPrefixPathname(val, prefix)) return full;
      return `url(${quote}${prefix}${val}${quote})`;
    },
  );
}
