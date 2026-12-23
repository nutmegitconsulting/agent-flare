import type { AgentSandbox } from "./sandbox";

export interface Env {
  Sandbox: DurableObjectNamespace<AgentSandbox>;
  /**
   * Optional: the per-user dev-sandbox sidecar Worker (service binding).
   * Unbound = the feature is off: no outbound intercept is registered, no
   * plugin env is shipped, and the gateway answers 503.
   */
  DEV_SANDBOX?: Fetcher;
  /**
   * Optional: a Workers VPC Service pointing at an HTTP inference endpoint on
   * a private network (e.g. a LAN box behind cloudflared). Bound = Hermes can
   * reach it through the container's outbound intercept at
   * http://local-inference.internal; unbound = no intercept is registered.
   * The host/port live in the VPC Service definition, not here.
   */
  LOCAL_INFERENCE?: Fetcher;
  /**
   * Optional: curated AI Gateway proxy Worker (service binding).
   * Bound = Hermes can reach it through the container's outbound intercept at
   * http://ai.internal; unbound = no intercept is registered.
   */
  AI_PROXY?: Fetcher;
  /**
   * Optional: public-TLD hostname intercepted via container.interceptOutboundHttps()
   * and routed to AI_PROXY. Default: "cf-aig-proxy.dev" (no public DNS).
   */
  AI_PROXY_HOSTNAME?: string;
  /**
   * Optional: primary hostname for Agent Flare / Hermes (e.g. "agents.example.com").
   * Used with wildcard routes so unrelated sibling subdomains pass through transparently.
   */
  AF_HOSTNAME?: string;
  /**
   * Optional: secondary hostname for code-server / VS Code (e.g. "code.example.com").
   * Requests to this hostname route directly to DEV_SANDBOX without waking AgentSandbox.
   */
  CODE_HOSTNAME?: string;
  /** Snapshots, indexes, templates and assignments. No secrets. */
  BACKUP_BUCKET: R2Bucket;
  /** Per-user secrets, always encrypted with MASTER_KEY. See secrets.ts. */
  CREDENTIALS_KV: KVNamespace;

  /** Access application audience tag. */
  ACCESS_AUD_TAG: string;
  /** e.g. "myteam.cloudflareaccess.com". */
  ACCESS_TEAM_DOMAIN: string;
  /** Comma-separated emails allowed on /__af/admin/*. Empty means no admins. */
  ADMIN_EMAILS?: string;
  /** Idle time before a container sleeps, e.g. "30m". */
  SLEEP_AFTER?: string;
  SNAPSHOT_INTERVAL_MINUTES?: string;
  /** Hours a container stays up with no lease and no tap, even with a tab open. Default 12. */
  FORGOTTEN_TAB_CAP_HOURS?: string;
  /** Comma-separated Worker secret names that templates may reference as "$NAME". */
  TEMPLATE_SECRETS?: string;

  /** Worker secret, 32+ characters. Root of all per-user secrets. Rotating it invalidates them. */
  MASTER_KEY: string;
  /** Optional Worker secret: credential for api_token providers. */
  CLOUDFLARE_AI_API_TOKEN?: string;
  /**
   * Dev-only Worker secret: Cloudflare Access Service Token Client ID (common_name)
   * allowed to authenticate as an isolated E2E test user (`svc-e2e-bot`).
   * Never set in production.
   */
  DEV_SERVICE_TOKEN_ID?: string;
  /**
   * Dev-only guard flag: must be "1" (or running on localhost/127.0.0.1) for
   * DEV_SERVICE_TOKEN_ID to be honored. Never set in production.
   */
  ALLOW_DEV_SERVICE_TOKEN?: string;

  /**
   * Local tests only. When ALLOW_TEST_JWKS is "1", Access keys come from TEST_JWKS instead of
   * Cloudflare. Set in .dev.vars for `wrangler dev`; never set these on a deployed Worker.
   */
  ALLOW_TEST_JWKS?: string;
  TEST_JWKS?: string;
}
