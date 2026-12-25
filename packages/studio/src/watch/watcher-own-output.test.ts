// A start whose output goes to a file in the project (`omega dev > studio.txt`, `nohup omega dev &`) never reloads for its
// own lines. The watcher runs in a process of its own here, since what counts is where that process's output goes.
import { spawn } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { isIgnoredProjectPath, ownOutputFiles } from "./watcher.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const folder = () => {
  const root = mkdtempSync(path.join(tmpdir(), "omega-own-output-"));
  roots.push(root);
  return root;
};

/** Prints one line, then one more for each batch of changes, as omega dev prints its reloads; the batches go to `seen`. */
const WATCHING = `
  const [watcher, root, seen] = process.argv.slice(1);
  const { appendFileSync } = await import("node:fs");
  const { watchStudioProject } = await import(watcher);
  watchStudioProject({ root, debounceMs: 50, onChange: (files) => { appendFileSync(seen, files.join(",") + "\\n"); console.log("Reloading: " + files); } });
  console.log("Studio is ready");
  setTimeout(() => console.log("a later line"), 300);
  setTimeout(() => process.exit(0), 2500);
`;

async function batches(
  output: string,
  during: (root: string) => void = () => undefined,
): Promise<string[]> {
  const root = folder();
  const seen = path.join(folder(), "seen.txt");
  const descriptor = openSync(path.join(root, output), "a");
  const child = spawn(
    process.execPath,
    [
      "--import",
      "tsx",
      "--input-type=module",
      "-e",
      WATCHING,
      new URL("./watcher.ts", import.meta.url).href,
      root,
      seen,
    ],
    {
      stdio: ["ignore", descriptor, descriptor],
      env: { ...process.env, NODE_OPTIONS: "", NODE_NO_WARNINGS: "1" },
    },
  );
  closeSync(descriptor);
  const said = () => readFileSync(path.join(root, output), "utf8");
  const begun = setInterval(() => {
    if (!said().includes("a later line")) return;
    clearInterval(begun);
    setTimeout(() => during(root), 500);
  }, 50);
  await new Promise((resolve) => child.once("exit", resolve));
  clearInterval(begun);
  expect(said()).toContain("a later line");
  return existsSync(seen) ? readFileSync(seen, "utf8").trim().split("\n") : [];
}

describe("the file the start's own output goes to", () => {
  it.each(["studio.txt", "nohup.out", "out put.md"])(
    "never reloads for its own lines in %s",
    async (output) => {
      expect(await batches(output)).toEqual([]);
    },
    15_000,
  );

  it("still reloads for the code beside it, once", async () => {
    expect(
      await batches("studio.txt", (root) =>
        writeFileSync(path.join(root, "agent.ts"), "export {};\n"),
      ),
    ).toEqual(["agent.ts"]);
  }, 15_000);

  it("knows the file by what it is, not by its name, and ignores a closed or a non-file output", () => {
    const root = folder();
    const descriptor = openSync(path.join(root, "studio.txt"), "a");
    try {
      writeFileSync(path.join(root, "agent.ts"), "export {};\n");
      const own = ownOutputFiles(root, [descriptor]);
      expect(own("studio.txt")).toBe(true);
      expect(own("agent.ts")).toBe(false);
      expect(own("gone.txt")).toBe(false);
      expect(ownOutputFiles(root, [987_654])("studio.txt")).toBe(false);
    } finally {
      closeSync(descriptor);
    }
  });

  it("ignores nohup.out wherever it lies: another program's output, or the one of the start before", () => {
    expect(isIgnoredProjectPath("nohup.out")).toBe(true);
    expect(isIgnoredProjectPath("server/nohup.out")).toBe(true);
    expect(isIgnoredProjectPath("nohup.ts")).toBe(false);
  });
});
