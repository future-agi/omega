import { expect, it, onTestFinished, vi } from "vitest";
import { SessionToolApprovals } from "../session-tool-approvals.js";
import { levelPart } from "./bottom-rows.js";
import { createLevelFacts } from "./level-facts.js";

it("tells the row about a yes to all edits, about its end, and nothing twice", () => {
  const approvedToolCalls = new SessionToolApprovals();
  const answers = { approvedToolCalls, approvedCommandPrefixes: [] as string[] };
  const facts = createLevelFacts();
  expect(facts(answers, true)).toEqual({
    allowedInChat: 0,
    editsAllowed: false,
    folderTrusted: true,
  });
  expect(facts(answers, true)).toEqual({});
  approvedToolCalls.editsOnCard("/work/shop", { trustedFolder: true, fenced: false })();
  expect(facts(answers, true)).toEqual({
    allowedInChat: 1,
    editsAllowed: true,
    folderTrusted: true,
  });
  answers.approvedCommandPrefixes.push("npm test");
  expect(facts(answers, true)).toMatchObject({ allowedInChat: 2, editsAllowed: true });
  approvedToolCalls.clearEdits();
  expect(facts(answers, true)).toMatchObject({ allowedInChat: 1, editsAllowed: false });
});

it("tells the row that a check of the project is missing, and that it is back, and looks once a second at most", () => {
  let now = 0;
  let isMissing = false;
  let looks = 0;
  const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
  onTestFinished(() => clock.mockRestore());
  const facts = createLevelFacts(() => {
    looks += 1;
    return isMissing;
  });
  expect(facts(undefined, true)).toMatchObject({ checkMissing: false });
  isMissing = true;
  expect(facts(undefined, true)).toEqual({});
  now = 1_000;
  expect(facts(undefined, true)).toMatchObject({ checkMissing: true });
  isMissing = false;
  now = 2_000;
  expect(facts(undefined, true)).toMatchObject({ checkMissing: false });
  expect(looks).toBe(3);
});

it("a missing check stands in the row instead of a level that does not hold", () => {
  for (const mode of ["default", "auto-edit", "full-access"])
    expect(levelPart({ mode, folderTrusted: true, checkMissing: true })).toMatchObject({
      tone: "warn",
      forms: [
        ["asks first, a check is missing", 60],
        expect.anything(),
        ["asks first", expect.anything()],
      ],
    });
  expect(levelPart({ mode: "plan", folderTrusted: true, checkMissing: true }).forms[0]?.[0]).toBe(
    "only plans",
  );
});

it("does not say anything about the folder before that is known", () => {
  expect(createLevelFacts()(undefined, undefined)).toEqual({
    allowedInChat: 0,
    editsAllowed: false,
  });
});
