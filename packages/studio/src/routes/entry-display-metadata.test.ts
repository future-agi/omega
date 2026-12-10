// In-process real HTTP routes; no model/provider calls and no worker process in this suite.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryWorkflowRunStore } from "@omega/core";
import { checkResponse, studioOpenApiDocument, withStudioToken } from "@omega/studio-protocol";
import { startStudioServer, type StudioServerHandle } from "../server.js";
import type { StudioProject, StudioProjectEntry } from "../project/types.js";
import { studioEntryView } from "./entries.js";

type Display = { framework?: string | null; state?: "native" | "save" | "replay"; requiredEnv?: string[]; optionalEnv?: string[] };
const ROOT = mkdtempSync(path.join(tmpdir(), "studio-display-routes-"));
const TOKEN = "studio_unit_test_token_00000000000000000000";
const servers: StudioServerHandle[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(servers.splice(0).map((server) => server.close()));
});
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));
const entry = (extra: object = {}): StudioProjectEntry => ({
  id: "example", kind: "bridge", label: "Example", source: { module: "./omega.studio.json#bridge", export: "example" }, ...extra
});
const state = { executions: new Map(), defaultEntryId: null, fingerprints: new Map() } as unknown as Parameters<typeof studioEntryView>[0];
const keys = ["framework", "state", "requiredEnv", "optionalEnv"];
function metadata(value: object): object {
  return Object.fromEntries(keys.filter((key) => Object.hasOwn(value, key)).map((key) => [key, (value as Record<string, unknown>)[key]]));
}

describe("entry display metadata HTTP", () => {
  it("list and detail HTTP responses preserve display metadata without environment values", async () => {
    const secret = "display-env-value-must-not-be-projected-0042";
    vi.stubEnv("DISPLAY_REQUIRED", secret);
    vi.stubEnv("DISPLAY_OPTIONAL", secret);
    const display: Display = { framework: "example-framework", state: "save", requiredEnv: ["DISPLAY_REQUIRED"], optionalEnv: ["DISPLAY_OPTIONAL"] };
    const entries = [
      entry({ ...display, body: { agents: [], tools: [] } }),
      entry({ id: "broken", framework: null, state: "replay", requiredEnv: [], optionalEnv: [],
        loadError: { code: "missing_dependency", message: "Missing package", hint: null } }),
      entry({ id: "legacy", kind: "workflow", source: { module: "./native.ts", export: "workflow" } })
    ];
    // Empty secretValues ensures a mistaken env read cannot be hidden by the normal response redactor.
    const project: StudioProject = { name: "display", root: ROOT, source: "manifest", entries, secretValues: [] };
    const server = await startStudioServer({ token: TOKEN, project, store: new InMemoryWorkflowRunStore() });
    servers.push(server);
    const response = await fetch(`${server.url}/studio/v1/entries`, withStudioToken(TOKEN, {}));
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).not.toContain(secret);
    const list = JSON.parse(text) as { entries: Array<Record<string, unknown>> };
    expect(metadata(list.entries[0]!)).toEqual(display);
    expect(metadata(list.entries[1]!)).toEqual({ framework: null, state: "replay", requiredEnv: [], optionalEnv: [] });
    expect(metadata(list.entries[2]!)).toEqual({});
    expect(checkResponse(studioOpenApiDocument(), "get", "/studio/v1/entries", 200, response.headers.get("content-type")!, text).ok).toBe(true);
    for (const listed of list.entries) {
      const detail = await fetch(`${server.url}/studio/v1/entries/${listed.id}`, withStudioToken(TOKEN, {}));
      expect(detail.status).toBe(200);
      const body = await detail.text();
      expect(body).not.toContain(secret);
      expect(JSON.parse(body)).toEqual(listed);
      expect(checkResponse(studioOpenApiDocument(), "get", "/studio/v1/entries/{entryId}", 200, detail.headers.get("content-type")!, body).ok).toBe(true);
    }
  });

  it("list and detail carry pauses, streams and runtime and pass the shape check", async () => {
    const streams = ["message"] as const;
    const runtime = { language: "python", version: "3.12.4" };
    const entries = [
      entry({ interrupts: true, streams, runtime, body: { agents: [], tools: [] } }),
      entry({ id: "odd", interrupts: "yes", streams: ["message", "message"], runtime: { language: "unknown", version: null } })
    ];
    const project: StudioProject = { name: "display", root: ROOT, source: "manifest", entries, secretValues: [] };
    const server = await startStudioServer({ token: TOKEN, project, store: new InMemoryWorkflowRunStore() });
    servers.push(server);
    const response = await fetch(`${server.url}/studio/v1/entries`, withStudioToken(TOKEN, {}));
    expect(response.status).toBe(200);
    const text = await response.text();
    const list = JSON.parse(text) as { entries: Array<Record<string, unknown>> };
    expect(list.entries[0]).toMatchObject({ interrupts: true, streams: ["message"], runtime: { language: "python", version: "3.12.4" } });
    expect(list.entries[0]!.streams).not.toBe(streams);
    expect(list.entries[0]!.runtime).not.toBe(runtime);
    for (const key of ["interrupts", "streams", "runtime"]) expect(Object.hasOwn(list.entries[1]!, key)).toBe(false);
    expect(checkResponse(studioOpenApiDocument(), "get", "/studio/v1/entries", 200, response.headers.get("content-type")!, text).ok).toBe(true);
    for (const listed of list.entries) {
      const detail = await fetch(`${server.url}/studio/v1/entries/${listed.id}`, withStudioToken(TOKEN, {}));
      expect(detail.status).toBe(200);
      const body = await detail.text();
      expect(JSON.parse(body)).toEqual(listed);
      expect(checkResponse(studioOpenApiDocument(), "get", "/studio/v1/entries/{entryId}", 200, detail.headers.get("content-type")!, body).ok).toBe(true);
    }
  });

  it("HTTP projection preserves explicit null empty arrays and native tier", () => {
    const display: Display = { framework: null, state: "native", requiredEnv: [], optionalEnv: [] };
    expect(metadata(studioEntryView(state, entry(display)))).toEqual(display);
    expect(metadata(studioEntryView(state, entry({ framework: "" })))).toEqual({ framework: "" });
  });

  it("HTTP projection copies arrays and ignores unrelated bridge fields", () => {
    const display: Display = { framework: "example-framework", state: "save", requiredEnv: ["DISPLAY_REQUIRED"], optionalEnv: ["DISPLAY_OPTIONAL"] };
    const shown = studioEntryView(state, entry({ ...display, adapter: "invented", module: "invented", env: { DISPLAY_REQUIRED: "not-a-name" }, unknown: true })) as ReturnType<typeof studioEntryView> & Display;
    expect(metadata(shown)).toEqual(display);
    expect(shown.requiredEnv).not.toBe(display.requiredEnv);
    expect(shown.optionalEnv).not.toBe(display.optionalEnv);
    display.requiredEnv!.push("LATER_REQUIRED");
    display.optionalEnv!.push("LATER_OPTIONAL");
    expect(shown.requiredEnv).toEqual(["DISPLAY_REQUIRED"]);
    expect(shown.optionalEnv).toEqual(["DISPLAY_OPTIONAL"]);
    for (const key of ["adapter", "module", "env", "unknown"]) expect(shown).not.toHaveProperty(key);
  });

  it("legacy HTTP entry serialization stays byte-identical", () => {
    const legacy = entry({ kind: "workflow", source: { module: "./langgraph.ts", export: "agent" } });
    const expected = { id: "example", kind: "workflow", label: "Example", source: { module: "./langgraph.ts", export: "agent" },
      status: "error", loadError: null, runnable: false, default: false, fingerprint: null };
    expect(JSON.stringify(studioEntryView(state, legacy))).toBe(JSON.stringify(expected));
  });

  it("HTTP projection rejects invalid inherited and accessor display values", () => {
    const getter = vi.fn(() => "must-not-be-read");
    const inherited = Object.assign(Object.create({ framework: "inherited", state: "save", requiredEnv: ["INHERITED"], optionalEnv: [] }), entry());
    const accessor = Object.defineProperty(entry(), "framework", { enumerable: true, get: getter });
    const invalid = entry({ framework: false, state: "ready", requiredEnv: ["KEY=value"], optionalEnv: [9] });
    for (const value of [inherited, accessor, invalid]) expect(metadata(studioEntryView(state, value))).toEqual({});
    expect(getter).not.toHaveBeenCalled();
  });
});
