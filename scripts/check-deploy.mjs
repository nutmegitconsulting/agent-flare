#!/usr/bin/env node
// Run before any deploy: refuses a config that would turn on local test behaviour.
//   node scripts/check-deploy.mjs wrangler.prod.jsonc [--prod]
import { readFileSync } from "node:fs";

const args = process.argv.slice(2);
const isProd = args.includes("--prod");
const file = args.find((a) => a !== "--prod") ?? "wrangler.jsonc";
const text = readFileSync(file, "utf8");
const forbidden = [
  "ALLOW_TEST_JWKS",
  "TEST_JWKS",
  "TEST_BACKUPS",
  "build_vars",
  "AF_BASE_IMAGE",
  "agent-flare-local-base",
  "DEV_SERVICE_TOKEN_ID",
];
if (isProd) forbidden.push("ALLOW_DEV_SERVICE_TOKEN");
const problems = forbidden.filter((name) => text.includes(name));
if (/"workers_dev"\s*:\s*true/.test(text)) problems.push("workers_dev is on");
if (/"preview_urls"\s*:\s*true/.test(text)) problems.push("preview_urls is on");
if (problems.length) {
  console.error(`REFUSED: ${file} has: ${problems.join(", ")}`);
  process.exit(1);
}
console.log(`ok: ${file} has no local test settings`);
