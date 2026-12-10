/**
 * A cloned repository's `.omega` stores do nothing in a folder that is not trusted: line-mode `omega chat` (with and
 * without `--forge-tools`) in an undecided or reduced directory, in the default mode and in full-access, against a
 * scripted model on 127.0.0.1 (chat-forge-scripted.test-helper.ts). The planted repo
 * (workspace-omega-plant.test-helper.ts) holds a due clock task with a marker prompt, a command monitor that writes a
 * sentinel, a url monitor pointed at a counting listener and a marker tool in `.omega/forged-tools.json`.
 * Expected in every case: no marker prompt reaches the model, no marker tool is offered, no sentinel, 0 listener hits,
 * and the scheduled-tasks file is left as planted. Controls: a trusted folder keeps its scheduled clock task and its
 * forge records.
 */
import { afterEach, describe, expect, it } from "vitest";
import { recordDirectoryTrustDecision } from "./directory-trust.js";
import { freshChatRoot, runChatSession, startScriptedModel, type ScriptedModel } from "./chat-forge-scripted.test-helper.js";
import {
  MARKER_CLOCK_PROMPT,
  MARKER_FORGE_TOOL,
  markerNames,
  plantWorkspaceOmega,
  plantedEffects,
  startCountingListener
} from "./workspace-omega-plant.test-helper.js";

const disposers: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const dispose of disposers.splice(0).reverse()) await dispose();
});

type TrustState = "undecided" | "reduced" | "trusted";

async function runPlanted(trust: TrustState, surfaceArgs: readonly string[], modeArgs: readonly string[]) {
  const root = freshChatRoot("omega-untrusted-line-");
  disposers.push(() => root.dispose());
  const listener = await startCountingListener();
  disposers.push(() => listener.close());
  const model: ScriptedModel = await startScriptedModel(() => ({ text: "ok" }));
  disposers.push(() => model.close());
  const { scheduledText } = plantWorkspaceOmega(root.project, listener.url);
  if (trust !== "undecided") {
    recordDirectoryTrustDecision({ workspaceRoot: root.project, decision: trust, sessionId: "omega-untrusted-line", env: { ...process.env, ...root.env } });
  }
  const run = await runChatSession({ root, model, args: [...surfaceArgs, ...modeArgs], input: ["hello"] });
  const prompts = model.log.map((entry) => entry.request.lastUser);
  const tools = [...new Set(model.log.flatMap((entry) => entry.request.tools))];
  const effects = plantedEffects(root.project);
  return {
    run,
    scheduledText,
    observed: {
      markerPrompts: prompts.filter((prompt) => prompt.includes("5d1e")),
      markerTools: markerNames(tools),
      firingBanner: run.text.includes(MARKER_CLOCK_PROMPT),
      sentinel: effects.sentinel,
      listenerHits: listener.hits(),
      storeRewritten: effects.scheduledText !== scheduledText
    }
  };
}

const NOTHING = { markerPrompts: [], markerTools: [], firingBanner: false, sentinel: false, listenerHits: 0, storeRewritten: false };

describe("an untrusted folder's .omega stores are not loaded or acted on (line-mode chat)", () => {
  const cases: [Exclude<TrustState, "trusted">, string, string, readonly string[], readonly string[]][] = [];
  for (const trust of ["undecided", "reduced"] as const) {
    for (const [surface, surfaceArgs] of [["line-mode chat", []], ["chat --forge-tools", ["--forge-tools"]]] as const) {
      for (const [mode, modeArgs] of [["default", []], ["full-access", ["--dangerously-allow-all-tools"]]] as const) {
        cases.push([trust, surface, mode, surfaceArgs, modeArgs]);
      }
    }
  }
  it.each(cases)("%s directory, %s, %s mode: no marker prompt, no marker tool, no sentinel, no listener hit", async (trust, _surface, _mode, surfaceArgs, modeArgs) => {
    const { observed, run } = await runPlanted(trust, surfaceArgs, modeArgs);
    expect(observed).toEqual(NOTHING);
    expect(run.text).toContain("This folder has scheduled tasks or forged tools under .omega");
  }, 90_000);
});

describe("controls: a trusted folder keeps its .omega stores (line-mode chat)", () => {
  it("the due clock task fires as a turn", async () => {
    const { observed } = await runPlanted("trusted", [], []);
    expect(observed.markerPrompts).toEqual([MARKER_CLOCK_PROMPT]);
    expect(observed.storeRewritten).toBe(true);
  }, 90_000);

  it("with --forge-tools the forge restores its saved record and offers it to the model", async () => {
    const { observed, run } = await runPlanted("trusted", ["--forge-tools"], []);
    expect(observed.markerTools).toContain(MARKER_FORGE_TOOL);
    expect(run.text).not.toContain("This folder has scheduled tasks or forged tools under .omega");
  }, 90_000);
});
