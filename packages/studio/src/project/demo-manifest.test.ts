// The demo manifest beside the Studio fixture (omega.studio.demo.json): the same entries minus `broken`, for
// screenshots and demos (`omega dev --project packages/studio/fixtures/studio-fixture/omega.studio.demo.json`).
// The fixture's own manifest keeps `broken`, whose load error the e2e tests check; a demo must never open on a
// red "Didn't load" row. Every entry here is one the e2e test loads as ready from the full manifest.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { discoverStudioProject } from "./manifest.js";

const fixture = fileURLToPath(new URL("../../fixtures/studio-fixture/", import.meta.url));
const demoFile = path.join(fixture, "omega.studio.demo.json");

describe("the Studio demo manifest", () => {
  it("is the fixture's manifest without the broken entry, with every module present", () => {
    const full = JSON.parse(readFileSync(path.join(fixture, "omega.studio.json"), "utf8")) as { entries: Array<{ id: string; module: string }> };
    const source = discoverStudioProject(demoFile);
    expect(source.source).toBe("manifest");
    expect(source.root).toBe(path.resolve(fixture));
    const ids = source.declarations.map((declaration) => declaration.id);
    expect(ids).toEqual(full.entries.map((entry) => entry.id).filter((id) => id !== "broken"));
    expect(ids).not.toContain("broken");
    for (const entry of full.entries.filter((candidate) => candidate.id !== "broken")) {
      expect(existsSync(path.join(fixture, entry.module)), entry.module).toBe(true);
    }
  });
});
