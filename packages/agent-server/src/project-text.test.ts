import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { readBuildConfig } from "./deploy/build-config.js";
import { readLangGraphHttp } from "./serve/langgraph-http.js";
import { readThreadTtlConfig } from "./serve/thread-ttl.js";

let root: string;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-serve-project-text-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

// omega dev opens these projects, so a server and a deployment must read the same files.
it.each([
  ["UTF-8 with a byte order mark", (text: string) => Buffer.from(`\uFEFF${text}`)],
  [
    "UTF-16LE, as PowerShell's > writes it",
    (text: string) => Buffer.from(`\uFEFF${text}`, "utf16le"),
  ],
  ["UTF-16BE", (text: string) => Buffer.from(`\uFEFF${text}`, "utf16le").swap16()],
])("omega serve and omega deploy read project files saved as %s", (_name, encode) => {
  writeFileSync(
    path.join(root, "langgraph.json"),
    encode(JSON.stringify({ graphs: {}, http: { disable_runs: true } })),
  );
  expect(readLangGraphHttp(root)).toEqual(
    readLangGraphHttpPlain({ graphs: {}, http: { disable_runs: true } }),
  );
  writeFileSync(
    path.join(root, "omega.studio.json"),
    encode(JSON.stringify({ entries: [], build: { node: 24 } })),
  );
  expect(() => readThreadTtlConfig(root)).not.toThrow();
  expect(readBuildConfig(root)).toMatchObject({ present: true, config: { node: 24 } });
});

function readLangGraphHttpPlain(config: unknown): unknown {
  const folder = mkdtempSync(path.join(root, "plain-"));
  writeFileSync(path.join(folder, "langgraph.json"), JSON.stringify(config));
  return readLangGraphHttp(folder);
}
