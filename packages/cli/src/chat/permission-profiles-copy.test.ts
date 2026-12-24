import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { listPermissionProfiles } from "./permission-profiles.js";

// The profiles' sandboxNetwork reaches only the shell sandbox; web_fetch keeps its own approval card.
describe("built-in permission profile copy", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  const builtins = () => {
    const home = mkdtempSync(path.join(os.tmpdir(), "omega-profiles-home-"));
    const ws = mkdtempSync(path.join(os.tmpdir(), "omega-profiles-ws-"));
    dirs.push(home, ws);
    return listPermissionProfiles(ws, { HOME: home, OMEGA_HOME: path.join(home, ".omega") }, {});
  };

  it.each(["readonly", "ci-strict"])("%s does not promise the whole session is offline", (name) => {
    const profile = builtins().find((p) => p.name === name);
    expect(profile?.sandboxNetwork).toBe("none");
    const text = profile?.description ?? "";
    expect(text).not.toMatch(/network off|offline|network-none|blocks writes/i);
    expect(text).toMatch(/shell/i);
    expect(text).toMatch(/web fetch/i);
  });
});
