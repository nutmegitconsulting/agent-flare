import { describe, expect, it } from "vitest";
import { validateProviders } from "../../src/providers";

describe("validateProviders", () => {
  it("allows https:// and http://*.internal base URLs", () => {
    const result = validateProviders([
      {
        name: "ai-proxy",
        mode: "user_env",
        base_url: "http://ai.internal/v1",
        key_env: "OPENAI_API_KEY",
        discover_models: true,
        models: { "gpt-4o": {} },
      },
      {
        name: "local-llm",
        mode: "user_env",
        base_url: "http://local-inference.internal/v1",
        key_env: "LOCAL_KEY",
        models: { "inkling-2-mini-hermes": {} },
      },
      {
        name: "remote",
        mode: "api_token",
        base_url: "https://gateway.ai.cloudflare.com/v1/acc/gw/compat",
        key_env: "CF_KEY",
        gateway_id: "gw",
        models: { "gpt-4o": {} },
      },
    ]);
    expect(result.ok).toBe(true);
  });

  it("rejects non-https public URLs and bare .internal", () => {
    const r1 = validateProviders([
      { name: "bad1", mode: "user_env", base_url: "http://example.com/v1", key_env: "K1", models: { m: {} } },
    ]);
    expect(r1.ok).toBe(false);

    const r2 = validateProviders([
      { name: "bad2", mode: "user_env", base_url: "http://.internal/v1", key_env: "K2", models: { m: {} } },
    ]);
    expect(r2.ok).toBe(false);
  });
});
