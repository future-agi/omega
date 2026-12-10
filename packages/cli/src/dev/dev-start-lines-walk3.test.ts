// RC walk 3, step R5: what `omega dev` prints when its output is not a terminal (a script, CI, or a pasted walk). The
// first line says where Studio runs and how to stop it, the next one is the link to open (with the key, once), and
// "listening at" shares the API line instead of repeating the first line. The worker shares the Entries line.
// Lines other tools read stay as they are: `Open <link>` on its own line, `Omega Studio listening at <url>` once,
// `Entries: … (n of m ready)` as the start of its line, and `Runs are kept in … (this machine only)` last.
import type { StudioServerHandle, StudioWorkerInfo } from "@omega/studio";
import { describe, expect, it } from "vitest";
import { keyLine, printStudioDevStart } from "./dev-print.js";

const KEY = "k".repeat(43); // a synthetic link key with the real key's length; never a key from a real run
const URL_ = "http://127.0.0.1:4191";
const STORE = "/p/demo/.omega/studio/studio.sqlite";

const entry = (id: string, kind: string) => ({ id, kind, label: id, source: { module: `./${id}.ts`, export: id }, body: { agents: [], tools: [], fixture: {} } });

const server = {
  url: URL_, pageUrl: `${URL_}/#t=${KEY}`, token: KEY, allowedOrigins: [], embedOrigins: [],
  project: { entries: [entry("workflow", "workflow"), entry("agent", "agent")] }, retention: { deletedRunIds: [] }, recoveredRunIds: []
} as unknown as StudioServerHandle;

function listing(info: Partial<StudioWorkerInfo>): string[] {
  const lines: string[] = [];
  const worker = { info: () => ({ pid: 4938, typescript: "strip-types", reload: "restart", inspector: null, ...info }) as StudioWorkerInfo, tracing: () => "off" as const };
  printStudioDevStart(server, STORE, (line) => lines.push(line), undefined, worker, { key: "kept", terminal: true }); // the key shows at a terminal only
  return lines;
}

describe("omega dev's start listing (RC walk 3 R5)", () => {
  // RC walk 7 R5: the link comes right after the header with the key note folded into it, and the address is not repeated
  // (`omega dev --help` keeps the API path and the Authorization header). Readers take the link as the first token after
  // "Open " (studio and studio-ui e2e); "Runs are kept in …" stays last.
  it("R5 leads with where Studio runs and how to stop it, then the one link with its key note, and no repeated address", () => {
    const lines = listing({});
    expect(lines).toEqual([
      "Omega Studio · running on this machine · Ctrl-C stops it",
      `Open ${URL_}/#t=${KEY}   (key: .omega/studio.key; the link works after a restart on the same host and port)`,
      "Entries: workflow, agent (2 of 2 ready) · worker pid 4938, reloads on save",
      `Runs are kept in ${STORE} (this machine only)`
    ]);
    // The key is printed once, in the link, as the first token after "Open "; the address is not repeated.
    expect(lines.filter((line) => line.includes(KEY))).toHaveLength(1);
    expect(/^Open (http:\/\/127\.0\.0\.1:\d+)\/#t=k{43}(?=\s)/mu.exec(lines.join("\n"))?.[1]).toBe(URL_);
    expect(lines.filter((line) => line.includes(URL_))).toHaveLength(1);
    expect(lines.some((line) => line.includes("listening at"))).toBe(false);
    expect(lines.filter((line) => line.includes("Omega Studio · running on this machine"))).toHaveLength(1);
  });

  it("R5 the API path and its Authorization header, no longer in the start listing, stay in omega dev --help", async () => {
    const { studioDevHelp } = await import("./dev-command.js");
    const help = studioDevHelp().replace(/\s+/gu, " ");
    expect(help).toContain("The API is at /studio/v1 (OpenAPI at /studio/v1/openapi.json, rendered at /docs)");
    expect(help).toContain("Authorization: Bearer");
  });

  it("R5 a key that was just replaced, or that comes from OMEGA_STUDIO_TOKEN, keeps its own line under the link", () => {
    const rotated: string[] = [];
    printStudioDevStart(server, STORE, (line) => rotated.push(line), undefined, undefined, { key: "rotated", terminal: true });
    expect(rotated[1]).toBe(`Open ${URL_}/#t=${KEY}`);
    expect(rotated[2]).toBe(keyLine("rotated"));
  });

  it("R5 says on the Entries line what a worker that defers or does not watch does, and keeps the debugger on its own line", () => {
    expect(listing({ reload: "defer" })).toContain("Entries: workflow, agent (2 of 2 ready) · worker pid 4938, reloads on save after runs finish");
    const off = listing({ pid: 7, reload: "off", inspector: "ws://127.0.0.1:9229/x" });
    const at = off.indexOf("Entries: workflow, agent (2 of 2 ready) · worker pid 7, not watching for changes");
    expect(at).toBeGreaterThan(0);
    expect(off[at + 1]).toBe("Debugger: ws://127.0.0.1:9229/x (the worker's Node inspector, on this machine only)");
    expect(off.some((line) => line.startsWith("Worker:"))).toBe(false);
  });
});
