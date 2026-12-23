import { describe, expect, it } from "vitest";
import { onlyThisPerson } from "./windows-access-rights.js";

// Rights as `icacls /save` wrote them on Windows Server 2025; the account numbers are made up.
const me = "S-1-5-21-1000000001-1000000002-1000000003-1001";
const someoneElse = "S-1-5-21-1000000001-1000000002-1000000003-1002";
const mine = `(A;OICIID;FA;;;SY)(A;OICIID;FA;;;BA)(A;OICIID;FA;;;${me})`;

describe("who can open a file on Windows", () => {
  it.each([
    ["a folder in the person's profile", `D:AI${mine}`],
    ["rights set by Omega", `D:PAI(A;;FA;;;${me})(A;;FA;;;BA)(A;;FA;;;SY)`],
    [
      "an app that may only pass through",
      `D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;${me})(A;;0x100020;;;S-1-15-3-65536-1-2)`,
    ],
    ["whoever creates a file there", `D:${mine}(A;OICIIOID;GA;;;CO)`],
    ["the built-in Administrator", "D:PAI(A;;FA;;;LA)(A;;FA;;;BA)(A;;FA;;;SY)"],
    ["somebody who is shut out", `D:(D;;FR;;;BU)${mine}`],
  ])("%s is private", (_name, sddl) => {
    expect(onlyThisPerson(sddl, me)).toBe(true);
  });

  it.each([
    ["all users may read", `D:${mine}(A;OICIID;0x1200a9;;;BU)`],
    ["everyone may read", `D:${mine}(A;;FR;;;WD)`],
    ["another person has full rights", `D:${mine}(A;;FA;;;${someoneElse})`],
    ["another person may only see the names", `D:${mine}(A;;0x1;;;${someoneElse})`],
    ["another person may change the rights", `D:${mine}(A;;0x40000;;;${someoneElse})`],
    ["another person gets rights on new files", `D:${mine}(A;OICIIO;0x20;;;${someoneElse})`],
    ["the creator has rights on the folder itself", `D:${mine}(A;;FA;;;CO)`],
    ["a rule with a condition", `D:${mine}(XA;;FR;;;WD;(@User.a==1))`],
    ["an unknown kind of rule", `D:${mine}(OA;;FR;;;WD)`],
    ["no rules at all", "D:"],
    ["no protection at all", "D:NO_ACCESS_CONTROL"],
    ["no answer", ""],
    ["something after the rules", `D:${mine}S:(ML;;NW;;;LW)`],
  ])("%s is not", (_name, sddl) => {
    expect(onlyThisPerson(sddl, me)).toBe(false);
  });

  it("knows the short form of a service account only when Omega runs as that account", () => {
    expect(onlyThisPerson("D:P(A;;FA;;;LS)", "S-1-5-19")).toBe(true);
    expect(onlyThisPerson("D:P(A;;FA;;;LS)", me)).toBe(false);
  });
});
