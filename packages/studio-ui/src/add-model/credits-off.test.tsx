// Credits-off action hints use the existing typed refusal path; no invented console URL or network.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { StudioClientError, type StudioClient } from "@omega/studio-protocol/client";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { AddModelSheet } from "./AddModelSheet.js";
import * as sheet from "./add-model-state.js";
import { giveSessionKey, KEYS_PATH, type StudioModelNeed } from "./model-access.js";

const REMEDY = "Turn on Future AGI credits or add your own provider key.";
const ACTION = "An organization Owner or Admin can turn them on with \"Turn on Future AGI credits\" on the Gateway Models page, or add your own provider key on the Gateway Providers page.";
const KEY = ["sk", "agentcc", "credits-off-ui-not-real"].join("-");
const NEED: StudioModelNeed = {
  entryId: "credits-off-agent", model: "futureagi:acme/model", ready: false,
  provider: { id: "futureagi", name: "Future AGI", keyLabel: "Future AGI key (sk-agentcc-...)" },
  alternatives: [], setupCommand: REMEDY, setupNeedsRestart: false
};
// Missing helper is an assertion failure on RED, not a module-loading failure.
const actionHint = (need: StudioModelNeed, problem?: string): string | undefined => {
  const hint = Reflect.get(sheet, "oneKeyActionHint") as ((need: StudioModelNeed, problem?: string) => string | undefined) | undefined;
  return hint?.(need, problem);
};

function markup(need: StudioModelNeed): string {
  const connection = new StudioConnection("http://127.0.0.1:4190", undefined);
  return renderToStaticMarkup(<ConnectionProvider connection={connection}><AddModelSheet agent="Agent" need={need} done={() => undefined} /></ConnectionProvider>);
}

describe("credits-off next action", () => {
  it("gives the action hint when the credits-off sentence comes with a catalogue prefix and a recovery suffix (environment key)", async () => {
    const { oneKeyActionHint } = await import("./add-model-state.js");
    const need = { provider: { id: "futureagi" } } as unknown as Parameters<typeof oneKeyActionHint>[0];
    expect(oneKeyActionHint(need, `The gateway catalogue could not be read for this key. ${REMEDY} Paste the key again to retry.`)).toBe(ACTION);
    expect(oneKeyActionHint(need, "Out of Future AGI credits. Top up credits in the Future AGI console.")).toBeUndefined();
  });

  it("renders the console Credits toggle hint when the initial model need is refused", () => {
    const html = markup(NEED);
    expect(html).toContain('data-testid="add-model-action-hint"');
    expect(html.replace(/&gt;/g, ">").replace(/&quot;/g, "\"")).toContain(ACTION);
    expect(html).toContain("Turn on Future AGI credits or add your own provider key");
    expect(html).not.toMatch(/href=/);
    expect(html).not.toContain(KEY);
    expect(html).not.toContain("press Continue to try again");
  });

  it("uses the same hint after a typed refused-key response and never retries the POST", async () => {
    const sent: Array<{ method: string; path: string }> = [];
    const api = { send: async (method: string, path: string) => {
      sent.push({ method, path });
      throw new StudioClientError(422, "key_refused", REMEDY);
    } } as unknown as StudioClient;
    const initial = { ...NEED, setupCommand: "export AGENTCC_API_KEY=<your gateway key>", setupNeedsRestart: true };
    const check = await giveSessionKey(api, "futureagi", KEY);
    expect(check).toEqual({ outcome: "refused", message: REMEDY });
    const state = sheet.afterKeyCheck(sheet.initialSheet(initial), check);
    const line = sheet.phaseLine(state.phase, initial, state.problem);
    expect(line).toBe(REMEDY);
    expect(actionHint(initial, line)).toBe(ACTION);
    expect(sent).toEqual([{ method: "POST", path: KEYS_PATH }]);
    expect(JSON.stringify(check)).not.toContain(KEY);
  });

  it("does not add a credits toggle for other providers, other refusals, setup commands or checking", () => {
    const vendor = { ...NEED, provider: { id: "openai", name: "OpenAI", keyLabel: "OpenAI API key" } };
    expect(actionHint(vendor, REMEDY)).toBeUndefined();
    expect(markup(vendor)).not.toContain('data-testid="add-model-action-hint"');
    expect(actionHint(NEED, "Checking…")).toBeUndefined();
    expect(actionHint(NEED, "This model is not available to your organization.")).toBeUndefined();
    expect(actionHint(NEED, "Out of Future AGI credits. Top up credits in the Future AGI console.")).toBeUndefined();
    expect(actionHint({ ...NEED, setupCommand: "export AGENTCC_API_KEY=<your gateway key>", setupNeedsRestart: true })).toBeUndefined();
    expect(actionHint({ ...NEED, setupCommand: null, ready: true })).toBeUndefined();
  });
});
