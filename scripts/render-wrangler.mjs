#!/usr/bin/env node
// Writes wrangler.jsonc from wrangler.example.jsonc and environment variables, so the
// tracked repo holds no deployment details. Used locally and by the GitHub deploy workflow.
//   AF_HOSTNAME  ACCESS_TEAM_DOMAIN  ACCESS_AUD_TAG  AF_KV_ID   required
//   AF_R2_BUCKET  AF_ADMIN_EMAILS  AF_MAX_INSTANCES  AF_WORKER_NAME  AF_TEMPLATE_SECRETS   optional
//   AF_FORGOTTEN_TAB_CAP_HOURS  AF_SNAPSHOT_CRON   optional
//   AF_INSTANCE_TYPE   container size per user: a named type (standard-1) or custom vcpu,memory_mib,disk_mb
//                      (0.5,4096,16000); default standard-2
//   AF_IMAGE   a pushed registry image to run instead of building ./Dockerfile
//   AF_DEV_SANDBOX_WORKER  optional: sidecar Worker name; enables the per-user dev-sandbox feature
//   AF_AI_PROXY_WORKER     optional: curated AI proxy Worker name; enables http://ai.internal/v1
//   AF_CODE_HOSTNAME       optional: secondary hostname for code-server / VS Code (e.g. code.example.com)
//   AF_LOCAL_INFERENCE_SERVICE_ID  optional: Workers VPC Service ID; enables the private inference endpoint
//   AF_WRANGLER_OUT   file to write; default wrangler.jsonc
import { readFileSync, writeFileSync } from "node:fs";

const env = process.env;

// "standard-1" stays a named type; "0.5,4096,16000" becomes a custom { vcpu, memory_mib, disk_mb }.
function instanceType(value) {
  const v = (value || "standard-2").trim();
  if (!v.includes(",")) return JSON.stringify(v);
  const [vcpu, memory_mib, disk_mb] = v.split(",").map(Number);
  if (![vcpu, memory_mib, disk_mb].every((n) => Number.isFinite(n) && n > 0)) {
    console.error(`AF_INSTANCE_TYPE "${v}": expected vcpu,memory_mib,disk_mb such as 0.5,4096,16000`);
    process.exit(1);
  }
  return JSON.stringify({ vcpu, memory_mib, disk_mb });
}
const missing = ["AF_HOSTNAME", "ACCESS_TEAM_DOMAIN", "ACCESS_AUD_TAG", "AF_KV_ID"].filter((k) => !env[k]);
if (missing.length) {
  console.error(`missing: ${missing.join(", ")}`);
  process.exit(1);
}

const replacements = [
  ['"name": "agent-flare"', `"name": "${env.AF_WORKER_NAME || "agent-flare"}"`],
  ["your-team.cloudflareaccess.com", env.ACCESS_TEAM_DOMAIN],
  ["your-access-application-aud", env.ACCESS_AUD_TAG],
  ["YOUR_KV_NAMESPACE_ID", env.AF_KV_ID],
  ['"bucket_name": "agent-flare-state"', `"bucket_name": "${env.AF_R2_BUCKET || "agent-flare-state"}"`],
  ['"ADMIN_EMAILS": ""', `"ADMIN_EMAILS": "${env.AF_ADMIN_EMAILS || ""}"`],
  ['"max_instances": 10', `"max_instances": ${Number(env.AF_MAX_INSTANCES) || 10}`],
  ['"instance_type": "standard-2"', `"instance_type": ${instanceType(env.AF_INSTANCE_TYPE)}`],
  ['"TEMPLATE_SECRETS": ""', `"TEMPLATE_SECRETS": "${env.AF_TEMPLATE_SECRETS || ""}"`],
  ['"FORGOTTEN_TAB_CAP_HOURS": "12"', `"FORGOTTEN_TAB_CAP_HOURS": "${env.AF_FORGOTTEN_TAB_CAP_HOURS?.trim() || "12"}"`],
  ['"*/5 * * * *"', `"${env.AF_SNAPSHOT_CRON?.trim() || "*/5 * * * *"}"`],
  ['"image": "./Dockerfile"', `"image": "${env.AF_IMAGE || "./Dockerfile"}"`],
  ['"AI_PROXY_HOSTNAME": "cf-aig-proxy.dev"', `"AI_PROXY_HOSTNAME": "${env.AF_AI_PROXY_HOSTNAME?.trim() || "cf-aig-proxy.dev"}"`],
];
if (env.AF_ALLOW_DEV_SERVICE_TOKEN === "1") {
  replacements.push([
    '"SANDBOX_TRANSPORT": "rpc",',
    '"SANDBOX_TRANSPORT": "rpc",\n    "ALLOW_DEV_SERVICE_TOKEN": "1",',
  ]);
}
let text = readFileSync("wrangler.example.jsonc", "utf8");

// Optional dev-sandbox and ai-proxy service bindings: rendered in with the Worker names,
// or stripped entirely when neither is set.
const blockStart = text.indexOf("// BEGIN_DEV_SANDBOX");
const blockEnd = text.indexOf("// END_DEV_SANDBOX");
if (blockStart === -1 || blockEnd === -1) throw new Error("template no longer contains the dev-sandbox block");
const services = [];
if (env.AF_DEV_SANDBOX_WORKER) services.push({ binding: "DEV_SANDBOX", service: env.AF_DEV_SANDBOX_WORKER });
if (env.AF_AI_PROXY_WORKER) services.push({ binding: "AI_PROXY", service: env.AF_AI_PROXY_WORKER });
if (services.length > 0) {
  text = text.slice(0, blockStart) + `"services": ${JSON.stringify(services)},` + text.slice(blockEnd + "// END_DEV_SANDBOX".length);
} else {
  text = text.slice(0, blockStart) + text.slice(blockEnd + "// END_DEV_SANDBOX".length);
}

// Optional secondary hostname for code-server / VS Code (AF_CODE_HOSTNAME).
const codeRouteStart = text.indexOf("// BEGIN_CODE_ROUTE");
const codeRouteEnd = text.indexOf("// END_CODE_ROUTE");
if (codeRouteStart === -1 || codeRouteEnd === -1) throw new Error("template no longer contains the code-route block");
const codeHostStart = text.indexOf("// BEGIN_CODE_HOSTNAME");
const codeHostEnd = text.indexOf("// END_CODE_HOSTNAME");
if (codeHostStart === -1 || codeHostEnd === -1) throw new Error("template no longer contains the code-hostname block");
if (env.AF_CODE_HOSTNAME?.trim()) {
  const codeHost = env.AF_CODE_HOSTNAME.trim();
  text = text.replace("code.example.com", codeHost);
  text = text.replace("code.example.com", codeHost);
  const dot = codeHost.indexOf(".");
  const parent = dot > 0 ? codeHost.slice(dot + 1) : "";
  if (parent.includes(".")) {
    text = text.replace(
      "// CODE_PROXY_WILDCARD_ROUTE",
      `, { "pattern": "*.${parent}/*", "zone_name": "${parent}" }`,
    );
  } else {
    text = text.replace(/^[ \t]*\/\/ CODE_PROXY_WILDCARD_ROUTE\r?\n/m, "");
  }
} else {
  text = text.slice(0, codeRouteStart) + text.slice(codeRouteEnd + "// END_CODE_ROUTE".length);
  const hostStart = text.indexOf("// BEGIN_CODE_HOSTNAME");
  const hostEnd = text.indexOf("// END_CODE_HOSTNAME");
  text = text.slice(0, hostStart) + text.slice(hostEnd + "// END_CODE_HOSTNAME".length);
}

// Optional local-inference VPC Service binding: rendered in with the service ID,
// or stripped entirely when AF_LOCAL_INFERENCE_SERVICE_ID is unset (feature off).
const liStart = text.indexOf("// BEGIN_LOCAL_INFERENCE");
const liEnd = text.indexOf("// END_LOCAL_INFERENCE");
if (liStart === -1 || liEnd === -1) throw new Error("template no longer contains the local-inference block");
if (env.AF_LOCAL_INFERENCE_SERVICE_ID) {
  if (!/^[0-9a-fA-F-]{36}$/.test(env.AF_LOCAL_INFERENCE_SERVICE_ID.trim())) {
    console.error(`AF_LOCAL_INFERENCE_SERVICE_ID "${env.AF_LOCAL_INFERENCE_SERVICE_ID}" does not look like a service ID (UUID)`);
    process.exit(1);
  }
  text = text.replace('"service_id": "LOCAL_INFERENCE_SERVICE_ID"', `"service_id": "${env.AF_LOCAL_INFERENCE_SERVICE_ID.trim()}"`);
} else {
  text = text.slice(0, liStart) + text.slice(liEnd + "// END_LOCAL_INFERENCE".length);
}

for (const [from, to] of replacements) {
  if (!text.includes(from)) throw new Error(`template no longer contains ${from}`);
  text = text.replace(from, to);
}
if (!text.includes("agents.example.com")) throw new Error("template no longer contains agents.example.com");
text = text.replaceAll("agents.example.com", env.AF_HOSTNAME);
const out = env.AF_WRANGLER_OUT || "wrangler.jsonc";
writeFileSync(out, text);
console.log(`wrote ${out}`);
