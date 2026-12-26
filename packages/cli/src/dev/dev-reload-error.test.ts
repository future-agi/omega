// What omega dev prints when a save reloads the project: a save that breaks an entry names it and the first line of
// its error (never a plain "Reloaded … changed:" line); a save that fixes it says it loads again. The worker is a
// stand-in whose project a test swaps between the events it sends, as the real host does before it reports a reload.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioDevArgs } from "./dev-command.js";
import { devEventLine, startStudioDev, type StudioDevHandle } from "./dev-start.js";

type Listener = (record: { readonly id: number; readonly event: object }) => void;
const worker = vi.hoisted(() => ({ project: { entries: [] as readonly object[] }, listener: undefined as Listener | undefined }));
// Partial mock: the real @omega/studio pieces the start reads, with the worker, store and server replaced.
vi.mock("@omega/studio", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@omega/studio")>()),
  StudioWorkerHost: { start: async () => ({
    get project() { return worker.project; }, moduleStore: () => undefined, tracing: () => "off", close: async () => undefined,
    subscribe: (listener: Listener) => { worker.listener = listener; return () => { worker.listener = undefined; }; }
  }) },
  StudioDevStore: { open: async () => ({ close: () => undefined, policies: { queued: () => [] } }) }, LegacyStudioRuns: { find: () => undefined },
  startStudioServer: async (options: { token: string; port: number }) => ({ token: options.token, port: options.port, close: async () => undefined }),
  studioTraceDirectory: (file: string) => `${file}.sidecars/traces`, studioAuditLocation: (file: string) => `${file}.audit`,
  watchStudioProject: () => ({ close: () => undefined })
}));
vi.mock("./dev-port.js", () => ({ DEFAULT_STUDIO_PORT: 4191,
  startOnFreePort: async (_request: unknown, start: (port: number) => Promise<unknown>) => await start(4191) }));

const source = { module: "src/router.ts", export: "router" };
/** The project with router loading, and with a typo saved in src/router.ts (its error has a second line). */
const loads = { entries: [{ id: "router", kind: "agent", label: "Router", source, body: { agents: [], tools: [], fixture: {} } }] };
const broken = { entries: [{ id: "router", kind: "agent", label: "Router", source, loadError: {
  code: "module_failed", message: "Entry \"router\": importing src/router.ts failed: SyntaxError: Unexpected token '}'\n    at src/router.ts:12:3", hint: null
} }] };
const at = "2026-11-10T00:00:00.000Z";

const roots: string[] = [], handles: StudioDevHandle[] = [];
afterEach(async () => {
  await Promise.all(handles.splice(0).map((handle) => handle.close()));
  worker.listener = undefined; worker.project = { entries: [] };
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** Starts omega dev on `project`; returns what it prints from then on and a save that reloads into `next`. */
async function start(project: { readonly entries: readonly object[] }) {
  vi.stubEnv("OMEGA_STUDIO_TOKEN", undefined);
  const root = mkdtempSync(path.join(tmpdir(), "dev-reload-error-")); roots.push(root);
  const args: StudioDevArgs = { projectPath: root, host: "127.0.0.1", open: false, newKey: false,
    storePath: path.join(root, "runs"), legacyStorePath: path.join(root, "legacy"),
    reload: "restart", disabledRouteGroups: [], allowOrigins: [], contentLane: "off" };
  worker.project = project;
  const printed: string[] = [];
  handles.push(await startStudioDev(args, { print: (line) => { printed.push(line); } }));
  printed.splice(0);
  let id = 0, pid = 48212;
  const save = (next: { readonly entries: readonly object[] }, changedEntries: readonly string[]) => {
    worker.listener!({ id: ++id, event: { kind: "studio.worker.reloading", at, files: ["src/router.ts"], inFlight: 0, graceMs: 10_000 } });
    worker.project = next;
    worker.listener!({ id: ++id, event: { kind: "studio.worker.reloaded", at, reason: "files", generation: id, pid: ++pid,
      fingerprints: Object.fromEntries(next.entries.map((entry) => [(entry as { id: string }).id, "body" in entry ? `fp-${id}` : null])),
      changedEntries } });
  };
  return { printed, save };
}

describe("omega dev reload lines", () => {
  it("broken save prints the failing entry and error line", async () => {
    const dev = await start(loads);
    dev.save(broken, ["router"]);
    expect(dev.printed).toEqual([
      "Reloading: src/router.ts changed",
      "Reloaded (worker pid 48213), but 1 entry did not load:",
      "  Router did not load: Entry \"router\": importing src/router.ts failed: SyntaxError: Unexpected token '}'."
    ]);
    expect(dev.printed, "a broken save never reads as a plain reload").not.toContain("Reloaded (worker pid 48213); changed: router");
    expect(dev.printed.join("\n"), "only the error's first line").not.toContain("src/router.ts:12:3");
  });

  it("fixing save says it is back", async () => {
    // Broken when omega dev started (the start lines said so), then fixed by a save.
    const dev = await start(broken);
    dev.save(loads, ["router"]);
    expect(dev.printed).toEqual(["Reloading: src/router.ts changed", "Reloaded (worker pid 48213); changed: router", "  Router loads again"]);
    // Broken and fixed again while omega dev runs; a save that changes nothing about it says nothing more about it.
    dev.printed.splice(0);
    dev.save(broken, ["router"]);
    dev.save(loads, ["router"]);
    dev.save(loads, []);
    expect(dev.printed).toEqual([
      "Reloading: src/router.ts changed",
      "Reloaded (worker pid 48214), but 1 entry did not load:",
      "  Router did not load: Entry \"router\": importing src/router.ts failed: SyntaxError: Unexpected token '}'.",
      "Reloading: src/router.ts changed",
      "Reloaded (worker pid 48215); changed: router",
      "  Router loads again",
      "Reloading: src/router.ts changed",
      "Reloaded (worker pid 48216)"
    ]);
  });

  it("a project that stops loading says what to do next", () => {
    const failed = { kind: "studio.worker.failed", at, generation: 3, failure: "load", problem: "omega.studio.json is not valid JSON: Unexpected end of JSON input" } as const;
    expect(devEventLine(failed, "restart")).toBe(
      "Studio's worker could not load the project: omega.studio.json is not valid JSON: Unexpected end of JSON input. Fix it and save; Studio tries again on the next save."
    );
    expect(devEventLine(failed, "off")).toBe(
      "Studio's worker could not load the project: omega.studio.json is not valid JSON: Unexpected end of JSON input. Fix it and restart omega dev."
    );
  });
});
