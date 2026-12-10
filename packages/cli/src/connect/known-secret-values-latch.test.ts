import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
let root: string;
let registry: typeof import("./known-secret-values.js");
let core: typeof import("@omega/core");
const synthetic = (): string => [String.fromCharCode(102, 105, 120, 116, 117, 114, 101), randomBytes(18).toString("hex")].join("_");
const env = (): NodeJS.ProcessEnv => ({ HOME: root, OMEGA_HOME: root });
const latched = (): boolean => (registry as typeof registry & { isHeldSecretAdmissionRefused?: () => boolean }).isHeldSecretAdmissionRefused?.() === true;
beforeEach(async () => {
  vi.resetModules();
  root = await mkdtemp(path.join(tmpdir(), "omega-registry-latch-"));
  core = await import("@omega/core");
  registry = await import("./known-secret-values.js");
}, 60_000);
afterEach(async () => { await rm(root, { recursive: true, force: true }); });
for (const id of [1, 2]) {
  it(`R${id}`, async () => {
    const value = synthetic();
    registry.registerHeldSecretValues([value]);
    const earlier = registry.stringifyRedacted({ content: value }, await registry.knownSecretValues(env()));
    expect(!earlier.includes(value), "case R earlier admitted value masked before refusal").toBe(true);
    if (id === 2) {
      const prefix = synthetic();
      registry.registerHeldSecretValues(Array.from({ length: 4095 }, (_, index) => `${prefix}_${index}`));
    }
    const rejectedValue = id === 1 ? 42 : synthetic();
    let original: unknown;
    try { registry.registerHeldSecretValues([rejectedValue as string]); } catch (error) { original = error; }
    let collection: unknown;
    try { await registry.knownSecretValues(env()); } catch (error) { collection = error; }
    expect.soft(original instanceof Error, "case R registration still refuses").toBe(true);
    expect.soft(core.isMcpCredentialAdmissionError(original), "case R original refusal has shared identity").toBe(true);
    expect.soft(latched(), "case R process-wide refusal is latched").toBe(true);
    expect.soft(core.isMcpCredentialAdmissionError(collection), "case R incomplete collection rejects with shared identity").toBe(true);
    const errorText = collection instanceof Error ? collection.message : "";
    const includesFixture = errorText.includes(value) || (typeof rejectedValue === "string" && errorText.includes(rejectedValue));
    expect.soft(includesFixture, "case R refusal text contains no fixture value").toBe(false);
  });
}
it("R3", async () => {
  const value = synthetic();
  registry.registerHeldSecretValues([value]);
  const ordinary = { content: "ordinary orchard", items: ["ordinary path"] };
  const text = registry.stringifyRedacted(ordinary, await registry.knownSecretValues(env()), 2);
  expect(text === JSON.stringify(ordinary, null, 2), "case R3 unlatched bytes identical").toBe(true);
  expect(!latched(), "case R3 ordinary registration does not latch").toBe(true);
  const names = Object.keys(registry);
  expect(!names.some((name) => /reset|clear/i.test(name)), "case R3 no public reset or clear export").toBe(true);
});
