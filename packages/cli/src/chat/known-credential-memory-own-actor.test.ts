/**
 * The chat memory wrapper refuses a write whose record or own actor holds a known credential, and scans the same copy
 * of the actor it stores. A write with options but no actor of their own scanned `writeOptions?.actor` through
 * Object.prototype (known-credential-memory.ts `withKnownCredentialMemoryWrites`), so an `actor` only Object.prototype
 * holds refused a write that holds no credential. The case runs on a clean Object.prototype first (the control), then
 * under the pollution, and expects the clean outcome again; an actor of the write's own that holds the credential is
 * still refused before the store is called.
 */
import type { MemoryStore } from "@omega/core";
import { describe, expect, it, vi } from "vitest";
import { withPollution, type PollutionOptions } from "../../../../scripts/lib/pollution-harness.mjs";
import { KnownCredentialMemoryWriteRefusedError, withKnownCredentialMemoryWrites } from "./known-credential-memory.js";

// Entirely synthetic and unprefixed (the value known-credential-memory.test.ts uses): the one held credential here.
const { MARKER } = vi.hoisted(() => ({ MARKER: "Qv7Lm2Xc9Vb4Nn8Kk1Pp6Rr3Tt0Yy5Ww" }));
vi.mock("../connect/known-secret-values.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../connect/known-secret-values.js")>();
  return { ...actual, knownSecretValues: vi.fn(async () => [MARKER]) };
});

const CONTROL = "control, clean prototype";
const MODES: readonly { readonly name: string; readonly options: (fields: Record<string, unknown>) => PollutionOptions }[] = [
  { name: "value", options: (fields) => ({ mode: "value", fields: Object.keys(fields), values: fields }) },
  { name: "JSON merge", options: (fields) => ({ mode: "value", fields: Object.keys(fields), values: fields, enumerable: true }) }
];
type PutOptions = Parameters<MemoryStore["put"]>[1];

const record = (): Parameters<MemoryStore["put"]>[0] => ({
  scope: "workspace", workspaceId: "fixture-project", agentId: "omega-chat",
  content: "The service deploys on Friday.", tags: ["conversation"], importance: 0.5
});

/** One write through the wrapper: saved (and how many times the store was called) or refused. */
async function write(options: PutOptions): Promise<string> {
  let stored = 0;
  const inner = { async put() { stored += 1; return { id: "memory-own-actor" }; } } as unknown as MemoryStore;
  try {
    await withKnownCredentialMemoryWrites(inner, {}).put(record(), options);
    return `saved, store called ${stored}`;
  } catch (error) {
    return error instanceof KnownCredentialMemoryWriteRefusedError ? `refused, store called ${stored}` : `error ${String(error)}`;
  }
}

describe("the chat memory wrapper scans only the write's own actor", () => {
  it("a write with no actor of its own is saved, whatever actor Object.prototype holds", async () => {
    const noActor = (): Promise<string> => write({} as PutOptions);
    expect(await noActor(), CONTROL).toBe("saved, store called 1");
    for (const mode of MODES) {
      expect(await withPollution(mode.options({ actor: { agentId: MARKER } }), noActor), mode.name).toBe("saved, store called 1");
    }
    // An actor of the write's own that holds the known credential is still refused before the store is called.
    expect(await write({ actor: { agentId: MARKER } } as unknown as PutOptions)).toBe("refused, store called 0");
  });
});
