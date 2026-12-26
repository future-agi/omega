import { expect, it } from "vitest";
import { SessionToolApprovals } from "../session-tool-approvals.js";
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

it("does not say anything about the folder before that is known", () => {
  expect(createLevelFacts()(undefined, undefined)).toEqual({
    allowedInChat: 0,
    editsAllowed: false,
  });
});
