// The Python bridge remembers for one start of Studio which files hold no agent. The host forgets that as it starts, before
// its first worker runs, and not between its workers.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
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
  // A worker that only says whether the file was still there when it ran.
  const workerEntry = path.join(root, "worker.mjs");
  writeFileSync(
    workerEntry,
    `import { existsSync, writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(seen)}, String(existsSync(${JSON.stringify(scan)})));\nprocess.exit(3);\n`,
  );
  await expect(
    StudioWorkerHost.start({
      root,
      target: { kind: "project", path: root },
      workerEntry,
      env: { PATH: process.env.PATH },
    }),
  ).rejects.toThrow();
  expect(existsSync(scan)).toBe(false);
  expect(existsSync(path.join(folder, "kept"))).toBe(true);
  expect(readFileSync(seen, "utf8"), "the first worker finds nothing remembered").toBe("false");
});
