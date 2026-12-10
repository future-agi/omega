// The CLI README's Local Studio key paragraph (packages/cli/README.md, the line with `--token-file <path>` and
// `Authorization: Bearer <key>`) must be exactly the text site claims gate V approved for this composition
// (activation-001, approvals 52a98c7b). V1 when omega dev keeps the key out of a non-terminal listing while pages may
// frame Studio (J07 A27 ruling b: dev-print.ts keylessLinkLines), V2 otherwise. Texts are bound by sha256; the gate
// decides wording, this test only proves the README carries exactly the approved bytes for what the code does.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import * as devPrint from "./dev-print.js";

const APPROVED = {
  V1: "b1de8e7a4155ffff66921cb6a4955488420266dfc8f3210f989d45cb03bccc49",
  V2: "1f8c9f4ac5e52f67fc2a2e126d59dae6e2f8ea485f2a3ff71f5f9894a4f20e49"
} as const;

it("the README's Studio key paragraph is the gate-approved text for the listing omega dev prints", () => {
  const readme = readFileSync(fileURLToPath(new URL("../../README.md", import.meta.url)), "utf8");
  const lines = readme.split("\n").filter((line) => line.includes("--token-file <path>") && line.includes("Authorization: Bearer <key>"));
  expect(lines, "exactly one Studio key paragraph").toHaveLength(1);
  const unit = "keylessLinkLines" in devPrint ? "V1" : "V2";
  expect(createHash("sha256").update(lines[0]!, "utf8").digest("hex"), `gate V ${unit}`).toBe(APPROVED[unit]);
});
