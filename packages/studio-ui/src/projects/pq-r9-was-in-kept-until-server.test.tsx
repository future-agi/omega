// @vitest-environment jsdom
// An older page's "was in <project>" note is not read: only the server's deletedProject names a run's deleted project, inside its
// 10-minute restore window. The note is removed on the first look and a reload does not bring it back. Deterministic storage checks;
// not browser evidence.
import { beforeEach, describe, expect, it } from "vitest";
import { deletedProjectOf, forgetSweptWasIn } from "./was-in.js";
import { activeAccount } from "../connection/account.js";

const keyOf = () => `omega.studio.runs-was-in@${activeAccount()}:support`;
const unmarked = (id: string) => ({ id, project: null, entryId: "support" });
const reload = () => forgetSweptWasIn();

beforeEach(() => { window.localStorage.clear(); reload(); });

describe("an old was-in note", () => {
  it("is not read, is removed on the first look, and the server's mark is what names the project", () => {
    window.localStorage.setItem(keyOf(), JSON.stringify({ run_a: "Support triage", run_b: "Billing" }));
    expect(deletedProjectOf(unmarked("run_a"))).toBeUndefined();
    expect(window.localStorage.getItem(keyOf())).toBeNull();
    reload();
    expect(deletedProjectOf(unmarked("run_b")), "nothing comes back after a reload").toBeUndefined();
    expect(deletedProjectOf({ ...unmarked("run_b"), deletedProject: { id: "p2", name: "Billing" } } as never)).toBe("Billing");
    expect(window.localStorage.length).toBe(0);
  });
});
