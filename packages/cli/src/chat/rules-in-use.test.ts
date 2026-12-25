import { mkdtempSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ModelProvider, ModelRequest } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  managedModelRefusal,
  managedSettingsStamp,
  setManagedSettingsSystemPathForTests,
} from "./managed-settings.js";
import { RulesInUse, RulesRefusedError, rulesRefusedErrorIn } from "./rules-in-use.js";

let root: string;
let file: string;
const env: NodeJS.ProcessEnv = {};
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-rules-in-use-"));
  file = path.join(root, "managed-settings.json");
  setManagedSettingsSystemPathForTests(file);
});
afterEach(() => {
  setManagedSettingsSystemPathForTests(undefined);
  rmSync(root, { recursive: true, force: true });
});
const deny = (...denylist: string[]) =>
  writeFileSync(file, JSON.stringify({ models: { denylist } }));

/** A provider in use for `m1`, with how often its rules were asked. */
function chat() {
  let asked = 0;
  const sent: unknown[] = [];
  const given = { id: "m1", supports: ["text"] } as unknown as ModelProvider;
  const fresh: ModelProvider = {
    id: "m1",
    supports: ["text"],
    generate: async (request) => {
      sent.push(request);
      return { content: "ok" };
    },
    stream: async function* (request) {
      sent.push(request);
      yield { kind: "model.stream.raw", raw: {} } as never;
    },
  };
  const said: string[] = [];
  const rules = new RulesInUse(env, (line) => said.push(line));
  rules.admit(given, () => {
    asked += 1;
    return managedModelRefusal(env, "m1", "groq");
  });
  rules.guard(fresh, given);
  return { rules, given, fresh, sent, said, asked: () => asked };
}
const request = { messages: [] } as unknown as ModelRequest;

describe("the rules for the model in use", () => {
  it("are asked again only after a settings file has changed", () => {
    const { rules, given, asked } = chat();
    for (let round = 0; round < 3; round += 1) expect(rules.refusal(given)).toBeUndefined();
    expect(asked()).toBe(1);
    deny("m1");
    for (let round = 0; round < 3; round += 1) {
      expect(rules.refusal(given)).toBe(
        'Blocked by managed settings: Model "m1" is blocked by managed policy (models.denylist). Nothing was sent. ' +
          "Choose a permitted model with /model, or ask your administrator.",
      );
    }
    expect(asked()).toBe(2);
    deny("m2");
    expect(rules.refusal(given)).toBeUndefined();
    deny("m1");
    expect(rules.refusal(given)).toBeDefined();
    rmSync(file);
    expect(rules.refusal(given)).toBeUndefined();
  });

  it("stay as they were read last while the file cannot be read, and the chat is told so once", () => {
    const { rules, given, said } = chat();
    const line =
      /^Failed to load managed settings at ".*managed-settings\.json": .+\. The rules this chat read before stay in force until the file can be read\.$/u;
    deny("m2");
    expect(rules.refusal(given)).toBeUndefined();
    writeFileSync(file, "{ not json");
    for (let round = 0; round < 3; round += 1) expect(rules.refusal(given)).toBeUndefined();
    expect(said).toEqual([expect.stringMatching(line)]);
    writeFileSync(file, ""); // in the middle of being saved
    expect(rules.refusal(given)).toBeUndefined();
    deny("m1");
    expect(rules.refusal(given)).toContain('Model "m1" is blocked');
    writeFileSync(file, "{ not json"); // a mistake switches no rule off
    expect(rules.refusal(given)).toContain('Model "m1" is blocked');
    deny();
    expect(rules.refusal(given)).toBeUndefined();
    expect(said).toHaveLength(3);
  });

  it("go on being none when there were none before the file that cannot be read", () => {
    const { rules, given, said } = chat();
    writeFileSync(file, "{ not json");
    expect(rules.refusal(given)).toBeUndefined();
    expect(said).toEqual([expect.stringContaining("so it goes on without any until")]);
    deny("m1");
    expect(rules.refusal(given)).toBeDefined();
  });

  it("refuse a provider that is taken while the file cannot be read, as a start does", () => {
    writeFileSync(file, "{ not json");
    const { rules, given, said } = chat();
    expect(rules.refusal(given)).toContain(
      "Every model is blocked because managed settings failed closed.",
    );
    expect(rules.refusal(given)).toContain("Nothing was sent. Ask your administrator to repair");
    expect(said).toEqual([]);
    deny();
    expect(rules.refusal(given)).toBeUndefined();
  });

  it("are read for a provider when it is taken, not only at its first message", () => {
    deny("m2");
    const { rules, given } = chat();
    writeFileSync(file, "{ not json");
    expect(rules.refusal(given)).toBeUndefined();
  });

  it("send nothing to a refused model, by either way to ask it", async () => {
    const { fresh, sent } = chat();
    const read = async () => {
      for await (const event of fresh.stream!(request)) void event;
    };
    await fresh.generate(request);
    await read();
    expect(sent).toHaveLength(2);
    deny("m1");
    await expect(fresh.generate(request)).rejects.toBeInstanceOf(RulesRefusedError);
    await expect(read()).rejects.toBeInstanceOf(RulesRefusedError);
    expect(sent).toHaveLength(2);
    deny();
    await fresh.generate(request);
    expect(sent).toHaveLength(3);
  });

  it("are found in an error by its cause", () => {
    const refused = new RulesRefusedError({ what: "No.", inChat: "Do.", again: "Do." });
    expect(refused.message).toBe("No. Do.");
    expect(
      rulesRefusedErrorIn(new Error("turn", { cause: new Error("call", { cause: refused }) })),
    ).toBe(refused);
    expect(rulesRefusedErrorIn(new Error("turn"))).toBeUndefined();
  });
});

describe("the state of the settings files", () => {
  it("changes with each way to change a file, also when its size and its time stay the same", () => {
    const seen = [managedSettingsStamp(env)];
    const changed = () => {
      const now = managedSettingsStamp(env);
      expect(managedSettingsStamp(env)).toBe(now);
      expect(now).not.toBe(seen.at(-1));
      seen.push(now);
    };
    deny("m1");
    changed();
    const { atime, mtime } = statSync(file);
    deny("m2");
    utimesSync(file, atime, mtime);
    changed();
    writeFileSync(`${file}.new`, statSync(file).size > 0 ? '{"models":{"denylist":["m3"]}}' : "");
    renameSync(`${file}.new`, file);
    changed();
    rmSync(file);
    changed();
    expect(seen.at(-1)).toBe(seen[0]);
  });

  it("covers the files named by variables", () => {
    const named = { OMEGA_MANAGED_SETTINGS_PATH: path.join(root, "named.json") };
    const before = managedSettingsStamp(named);
    writeFileSync(named.OMEGA_MANAGED_SETTINGS_PATH, "{}");
    expect(managedSettingsStamp(named)).not.toBe(before);
    expect(managedSettingsStamp(env)).toBe(managedSettingsStamp(env));
  });
});
