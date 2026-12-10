// Real worker-description and parent-reconstruction code; loader/bootstrap are stand-ins, not a provider proof.
import { describe, expect, it, vi } from "vitest";
import type { StudioProject, StudioProjectEntry } from "../project/types.js";
import type { StudioWorkerEntry, StudioWorkerProject } from "./messages.js";
import { createProtectedWorkerEntries } from "./protected-entries.js";
import { remoteProject } from "./remote-project.js";

const seam = vi.hoisted(() => ({ project: undefined as unknown }));
vi.mock("../boundary/private-runtime-bridge.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../boundary/private-runtime-bridge.js")>(),
  lifecycleFor: () => ({
    assertLive: () => undefined,
    afterAwait: (_ticket: unknown, _states: unknown, pending: Promise<unknown>) => pending,
    view: () => ({ generationId: "2" }),
    commitLoaded: (_ticket: unknown, candidate: unknown) => candidate
  }),
  protectedImportsFor: () => ({ callProject: (_ticket: unknown, action: () => unknown) => action() })
}));
vi.mock("../boundary/protected-project-loader.js", () => ({
  createProtectedProjectLoader: () => ({ load: async () => ({ project: seam.project, modules: new Map(), failures: new Map() }) })
}));
vi.mock("../project/manifest.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../project/manifest.js")>(),
  discoverStudioProject: () => ({ name: "metadata", root: "/metadata-fixture", source: "manifest", declarations: [], bridges: [] })
}));

type Display = { framework?: string | null; state?: "native" | "save" | "replay"; requiredEnv?: string[]; optionalEnv?: string[] };
const display: Display = { framework: "example-framework", state: "save", requiredEnv: ["DISPLAY_REQUIRED"], optionalEnv: ["DISPLAY_OPTIONAL"] };
const entry = (extra: object = {}): StudioProjectEntry => ({
  id: "example", kind: "bridge", label: "Example", source: { module: "./omega.studio.json#bridge", export: "example" }, ...extra
});
const project = (entries: readonly StudioProjectEntry[]): StudioProject => ({
  name: "metadata", root: "/metadata-fixture", source: "manifest", secretValues: [], entries
});
async function describeEntries(entries: readonly StudioProjectEntry[]): Promise<StudioWorkerEntry[]> {
  seam.project = project(entries);
  const worker = createProtectedWorkerEntries({} as never, async () => undefined);
  // No TypeScript module declaration is present; the loader selection is immaterial to this seam.
  const loaded = await worker.loadWorkerProject({} as never, { kind: "project", path: "/metadata-fixture" }, undefined as never);
  return [...loaded.description.entries];
}
function reconstruct(entries: readonly StudioWorkerEntry[]): readonly StudioProjectEntry[] {
  const description: StudioWorkerProject = { ...project([]), entries, tracing: "off" };
  return remoteProject(description, 1, async () => { throw new Error("metadata never executes an entry"); }).entries;
}
function metadata(value: object): object {
  return Object.fromEntries(["framework", "state", "requiredEnv", "optionalEnv"].filter((key) => Object.hasOwn(value, key))
    .map((key) => [key, (value as Record<string, unknown>)[key]]));
}

describe("entry display metadata transport", () => {
  it("worker description preserves ready and load-error display metadata", async () => {
    const ready = entry({ ...display, body: { agents: [], tools: [] } });
    const failed = entry({ framework: null, state: "replay", requiredEnv: [], optionalEnv: [],
      loadError: { code: "missing_dependency", message: "Missing package", hint: null } });
    const [shown, broken] = await describeEntries([ready, failed]);
    expect(metadata(shown!)).toEqual(display);
    expect(metadata(broken!)).toEqual({ framework: null, state: "replay", requiredEnv: [], optionalEnv: [] });
    expect(shown!.body).toEqual({ agents: [], tools: [], runnable: false });
    expect(broken!.loadError).toEqual(failed.loadError);
    expect(broken!.body).toBeUndefined();
    expect((shown as StudioWorkerEntry & Display).requiredEnv).not.toBe(display.requiredEnv);
    expect((shown as StudioWorkerEntry & Display).optionalEnv).not.toBe(display.optionalEnv);
  });

  it("remote reconstruction preserves display metadata without aliasing", () => {
    const ready: StudioWorkerEntry = entry({ ...display, body: { agents: [], tools: [], runnable: false }, unexpected: "not-forwarded" }) as StudioWorkerEntry;
    const failed: StudioWorkerEntry = entry({ framework: null, requiredEnv: [], optionalEnv: [],
      loadError: { code: "missing_dependency", message: "Missing package", hint: null } }) as StudioWorkerEntry;
    const [shown, broken] = reconstruct([ready, failed]);
    expect(metadata(shown!)).toEqual(display);
    expect(metadata(broken!)).toEqual({ framework: null, requiredEnv: [], optionalEnv: [] });
    expect(shown).not.toHaveProperty("unexpected");
    expect((shown as StudioProjectEntry & Display).requiredEnv).not.toBe(display.requiredEnv);
    expect((shown as StudioProjectEntry & Display).optionalEnv).not.toBe(display.optionalEnv);
    expect(broken!.loadError).toEqual(failed.loadError);
  });

  it("worker-to-parent transport preserves all three tiers and explicit empties", async () => {
    for (const state of ["native", "save", "replay"] as const) {
      const input = entry({ framework: null, state, requiredEnv: [], optionalEnv: [] });
      const wire = JSON.parse(JSON.stringify(await describeEntries([input]))) as StudioWorkerEntry[];
      expect(metadata(reconstruct(wire)[0]!)).toEqual({ framework: null, state, requiredEnv: [], optionalEnv: [] });
    }
  });

  it("required env names retain bridge-compatible reserved names", async () => {
    const names = ["FI_ALLOWED_REQUIRED", "OMEGA_ALLOWED_REQUIRED", "PYTHONPATH", "_lower9", "A".repeat(128)];
    const input = entry({ requiredEnv: names, optionalEnv: ["DISPLAY_OPTIONAL"] });
    const wire = await describeEntries([input]);
    expect(metadata(wire[0]!)).toEqual({ requiredEnv: names, optionalEnv: ["DISPLAY_OPTIONAL"] });
    expect(metadata(reconstruct(wire)[0]!)).toEqual({ requiredEnv: names, optionalEnv: ["DISPLAY_OPTIONAL"] });
  });

  it("worker and parent keep metadata-free entries byte-identical", async () => {
    const legacy = entry({ kind: "workflow", source: { module: "./native.ts", export: "workflow" } });
    expect(JSON.stringify((await describeEntries([legacy]))[0])).toBe(JSON.stringify(legacy));
    expect(JSON.stringify(reconstruct([legacy as StudioWorkerEntry])[0])).toBe(JSON.stringify(legacy));
    expect(metadata(reconstruct([legacy as StudioWorkerEntry])[0]!)).toEqual({});
  });

  it("worker and parent drop invalid inherited and accessor metadata", async () => {
    const getter = vi.fn(() => "not-data");
    const inherited = Object.assign(Object.create(display), entry());
    const accessor = Object.defineProperty(entry(), "framework", { get: getter, enumerable: true });
    const sparse: string[] = [];
    sparse.length = 1;
    const inputs = [
      inherited, accessor,
      entry({ framework: 7, state: "running", requiredEnv: ["KEY=value"], optionalEnv: [42] }),
      entry({ requiredEnv: ["9BAD"], optionalEnv: ["FI_PRIVATE"] }),
      entry({ requiredEnv: ["A".repeat(129)], optionalEnv: ["omega_PRIVATE"] }),
      entry({ requiredEnv: ["NAME\n"], optionalEnv: ["pythonpath"] }),
      entry({ requiredEnv: sparse, optionalEnv: null })
    ];
    for (const input of inputs) {
      expect(metadata((await describeEntries([input]))[0]!)).toEqual({});
      expect(metadata(reconstruct([input as StudioWorkerEntry])[0]!)).toEqual({});
    }
    expect(getter).not.toHaveBeenCalled();
  });
});
