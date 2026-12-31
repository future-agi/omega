// The Python bridge remembers for one start of Studio which files hold no agent. The host forgets that as it starts, before
// its first worker runs, and not between its workers.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { StudioWorkerHost } from "./host.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

it("a new host forgets it before the first worker, also when the project does not load", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "omega-studio-new-start-"));
  roots.push(root);
  const folder = path.join(root, ".omega", "bridge", "process"),
    scan = path.join(folder, "scan.json"),
    seen = path.join(root, "seen");
  mkdirSync(folder, { recursive: true });
  writeFileSync(scan, "{}");
  writeFileSync(path.join(folder, "kept"), "a thread's own file");
  await expect(
    StudioWorkerHost.start({
      root,
      target: { kind: "project", path: root },
      workerEntry: fileURLToPath(new URL("./new-start.fixture.mjs", import.meta.url)),
      env: { PATH: process.env.PATH, NEW_START_SEEN: seen, NEW_START_SCAN: scan },
    }),
  ).rejects.toThrow();
  expect(existsSync(scan)).toBe(false);
  expect(existsSync(path.join(folder, "kept"))).toBe(true);
  expect(readFileSync(seen, "utf8"), "the first worker finds nothing remembered").toBe("false");
});
