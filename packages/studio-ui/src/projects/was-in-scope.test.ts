// @vitest-environment jsdom
// The "was in <project>" notes an older page kept per agent in this browser are not read, for any agent, and the first look removes them;
// the delete words say the server marks every run. Deterministic storage checks; not browser evidence.
import { beforeEach, describe, expect, it } from "vitest";
import { deletedProjectOf, forgetSweptWasIn } from "./was-in.js";
import { deleteConfirmWords } from "./project-words.js";
import { activeAccount } from "../connection/account.js";

const keyOf = (entryId: string) => `omega.studio.runs-was-in@${activeAccount()}:${entryId}`;
const oldNote = (runIds: readonly string[], name: string, entryId: string) =>
  window.localStorage.setItem(keyOf(entryId), JSON.stringify(Object.fromEntries(runIds.map((id) => [id, name]))));

beforeEach(() => { window.localStorage.clear(); forgetSweptWasIn(); });
const unmarked = (id: string, entryId?: string) => ({ id, project: null, ...(entryId === undefined ? {} : { entryId }) });

describe("the old was-in notes per agent", () => {
  it("are not read with or without an agent, and every agent's key is removed", () => {
    oldNote(["run_a"], "Support triage", "support");
    oldNote(["run_b"], "Billing", "billing");
    expect(deletedProjectOf(unmarked("run_a", "support"))).toBeUndefined();
    expect(deletedProjectOf(unmarked("run_b", "billing"))).toBeUndefined();
    expect(deletedProjectOf(unmarked("run_b"))).toBeUndefined();
    expect(window.localStorage.length).toBe(0);
  });
});

describe("the delete words for a project with many runs", () => {
  it("say every run is kept and marked, with no newest-only limit", () => {
    const words = deleteConfirmWords({ name: "Support triage", runCount: 5000 });
    expect(words).toBe('Delete Support triage? Its 5000 runs are kept and show "Was in Support triage (deleted)" for 10 minutes, in which you can undo it; after that they have no project.');
    expect(words).not.toMatch(/newest/i);
  });

  it("say the same of a few runs", () => {
    expect(deleteConfirmWords({ name: "Support triage", runCount: 3 })).toContain('"Was in Support triage (deleted)"');
  });
});
