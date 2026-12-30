/** `omega serve`, `omega dev` and schedules read a rule about a command as the chat does. */
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setManagedSettingsSystemPathForTests } from "./managed-settings.js";
import { toolRulesForSchedule } from "./tool-rule-commands.js";
import { type HostToolRules, holdToolCallsToRules } from "./tool-rules-in-force.js";

const HOST = Symbol.for("omega.tools.host-rules");
let root: string;
const company = (tools: object): void => {
  const file = path.join(root, "managed-settings.json");
  writeFileSync(file, JSON.stringify({ tools }));
  setManagedSettingsSystemPathForTests(file);
};
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-elsewhere-")));
  vi.stubEnv("OMEGA_HOME", path.join(root, "home"));
});
afterEach(() => {
  delete (globalThis as Record<symbol, unknown>)[HOST];
  setManagedSettingsSystemPathForTests(undefined);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

it("a served agent's call is refused, and a rule that only asks lets it go on with a line", async () => {
  company({ deny: ["shell:touch *"] });
  holdToolCallsToRules(process.env, { hasGate: false });
  const host = (globalThis as Record<symbol, unknown>)[HOST] as HostToolRules;
  const refuses = async (command: string) => await host.refusesCall?.("shell", { command }, root);
  expect(await refuses("watch touch made.txt")).toContain("Blocked by managed settings");
  expect(await refuses("touch made.txt")).toContain("Blocked by managed settings");
  expect(await refuses("watch ls")).toBeUndefined();
  company({ ask: ["shell:touch *"] });
  vi.spyOn(process.stderr, "write").mockReturnValue(true);
  expect(await refuses("watch touch made.txt")).toBeUndefined();
});

it("a schedule's command is refused by a deny; a question that is new stops no schedule", async () => {
  const says = (command: string) => toolRulesForSchedule(command, {}, root, process.env, undefined);
  company({ deny: ["shell:touch *"] });
  expect((await says("watch touch made.txt")).denied).toContain("Blocked by managed settings");
  expect(await says("watch ls")).toEqual({});
  company({ ask: ["shell:touch *"] });
  expect((await says("touch made.txt")).asked).toContain("requires approval");
  expect(await says("watch touch made.txt")).toEqual({});
});
