import { describe, expect, it } from "vitest";
import { capacityPage, codeParkedPage, codeStartingPage, launcherPage, parkedPage, startingPage } from "../../src/pages";

const pages = {
  starting: startingPage({ state: "starting", step: "waking" }),
  failed: startingPage({ state: "failed", error: "<boom>" }),
  parked: parkedPage(),
  capacity: capacityPage(),
  codeStarting: codeStartingPage("<step>"),
  codeParked: codeParkedPage(),
  launcher: launcherPage("<user@example.com>", "agents.example.com", "code.example.com"),
};

describe("waiting screens", () => {
  for (const [name, html] of Object.entries(pages)) {
    it(`${name} is dark before anything else paints, whatever the device prefers`, () => {
      expect(html).toContain('<html lang="en" style="background:#0d1015">');
      expect(html).toContain('<meta name="color-scheme" content="dark">');
      expect(html).toContain("color-scheme: dark;");
      expect(html).not.toContain("prefers-color-scheme");
    });
  }
  it("still escapes an error and dynamic fields", () => {
    expect(pages.failed).not.toContain("<boom>");
    expect(pages.codeStarting).not.toContain("<step>");
    expect(pages.launcher).not.toContain("<user@example.com>");
  });
  it("codeParkedPage posts to /__af/code/wake and shows idle reason when provided", () => {
    expect(pages.codeParked).toContain('action="/__af/code/wake"');
    expect(pages.codeParked).toContain("Your VS Code sandbox is asleep");
    expect(codeParkedPage("idle")).toContain("Your VS Code sandbox went to sleep after inactivity");
  });
});
