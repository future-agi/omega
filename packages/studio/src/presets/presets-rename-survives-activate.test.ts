// A rename or a new description made by PATCH writes no version, and it survives re-activating the active version.
// Activating an older version brings back the name and description that version recorded (the versioning contract).
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { StudioDevStore } from "../store/dev-store.js";

const dirs: string[] = [];
const stores: StudioDevStore[] = [];
afterEach(async () => {
  stores.splice(0).forEach((store) => store.close());
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const AT = "2026-11-01T00:00:00.000Z";

async function store(): Promise<StudioDevStore> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-studio-rename-activate-"));
  dirs.push(dir);
  const opened = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  stores.push(opened);
  opened.presets.create({ id: "p", entryId: "router", name: "A", description: "d1", config: { metadata: { v: 1 } }, note: null, makeDefault: false, at: AT });
  opened.presets.addVersion("p", { metadata: { v: 2 } }, null, AT, { name: "A2", description: "d1", entryId: "router" });
  return opened;
}

describe("a PATCH rename or description survives activation of the active version", () => {
  it("keeps the PATCH name when the active version is activated again", async () => {
    const s = await store();
    s.presets.update("p", { name: "B", note: null }, AT);
    s.presets.activate("p", 2, AT);
    expect(s.presets.get("p")?.name).toBe("B");
  });

  it("keeps the PATCH description when the active version is activated again", async () => {
    const s = await store();
    s.presets.update("p", { description: "d2", note: null }, AT);
    s.presets.activate("p", 2, AT);
    expect(s.presets.get("p")?.description).toBe("d2");
  });

  it("keeps both after a rollback to an older version and forward to the renamed active one", async () => {
    const s = await store();
    s.presets.update("p", { name: "B", description: "d2", note: null }, AT);
    s.presets.activate("p", 1, AT);
    s.presets.activate("p", 2, AT);
    expect(s.presets.get("p")).toMatchObject({ name: "B", description: "d2" });
  });

  it("activating an older version restores the name and description it recorded", async () => {
    const s = await store();
    s.presets.update("p", { name: "B", description: "d2", note: null }, AT);
    s.presets.activate("p", 1, AT);
    expect(s.presets.get("p")).toMatchObject({ name: "A", description: "d1", activeVersion: 1 });
  });

  it("a PATCH with a config keeps recording the post-update name on the new version", async () => {
    const s = await store();
    const updated = s.presets.update("p", { name: "C", config: { metadata: { v: 3 } }, note: null }, AT)!;
    expect(updated.versions.at(-1)).toMatchObject({ version: 3, name: "C" });
    s.presets.activate("p", 3, AT);
    expect(s.presets.get("p")?.name).toBe("C");
  });
});
