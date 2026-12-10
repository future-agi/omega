import { randomBytes } from "node:crypto";
import { beforeEach, expect, it, vi } from "vitest";

const expectedMessage = "omega: a held credential value was refused earlier. Full-screen chat turns are blocked for the rest of this process, as are saves that need the full credential list. Restart Omega to clear this state.";
let registry: typeof import("./known-secret-values.js");

beforeEach(async () => {
  vi.resetModules();
  registry = await import("./known-secret-values.js");
}, 60_000);

function capture(action: () => void): unknown {
  try { action(); } catch (error) { return error; }
  return undefined;
}

function sameMessage(error: unknown, expected: string): boolean {
  return error instanceof Error && Buffer.from(error.message, "utf8").equals(Buffer.from(expected, "utf8"));
}

it("W1", () => {
  capture(() => registry.registerHeldSecretValues([42 as unknown as string]));
  const error = capture(() => registry.assertHeldSecretAdmission());
  const exact = sameMessage(error, expectedMessage)
    && error instanceof Error && Buffer.byteLength(error.message, "utf8") === 200
    && !error.message.endsWith("\n");
  expect(exact, "W1: activated refusal bytes preserved").toBe(true);
});

it("W2", () => {
  const error = capture(() => registry.registerHeldSecretValues([42 as unknown as string]));
  const exact = sameMessage(error, "omega: a held credential value must be a string; it was not registered.");
  expect(exact, "W2: type refusal bytes unchanged").toBe(true);
});

it("W3", () => {
  const prefix = [String.fromCharCode(102, 105, 120, 116, 117, 114, 101), randomBytes(18).toString("hex")].join("_");
  registry.registerHeldSecretValues(Array.from({ length: 4096 }, (_, index) => `${prefix}_${index}`));
  const error = capture(() => registry.registerHeldSecretValues([`${prefix}_4096`]));
  const exact = sameMessage(error, "omega: more than 4096 held credential values; refused rather than persist one unmasked.");
  expect(exact, "W3: capacity refusal bytes unchanged").toBe(true);
});
