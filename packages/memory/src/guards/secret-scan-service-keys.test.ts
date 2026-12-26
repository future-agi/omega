import { randomInt } from "node:crypto";
import { describe, expect, it } from "vitest";
import { redactFindings, scanSecretsAndPii } from "./secret-scan.js";

const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const some = (length: number, from = letters): string =>
  Array.from({ length }, () => from[randomInt(from.length)]).join("");

describe("the key of a service that stands alone in a text", () => {
  it.each([
    ["Fireworks", () => `fw_${some(24)}`],
    ["Together", () => `tgp_v1_${some(43)}`],
    ["Bedrock", () => `ABSK${some(128)}=`],
    ["Tavily", () => `tvly-dev-${some(32)}`],
    ["Pinecone", () => `pcsk_${some(6)}_${some(63)}`],
    ["E2B", () => `e2b_${some(40, "0123456789abcdef")}`],
    ["Daytona", () => `dtn_${some(64, "0123456789abcdef")}`],
  ])("%s is hidden whole", (_name, make) => {
    for (let round = 0; round < 200; round += 1) {
      const key = make();
      for (const text of [
        key,
        `row 1\n${key}\nrow 3`,
        `{"a":"x\\n${key}"}`,
        `use ${key}, please`,
      ]) {
        const masked = redactFindings(text, scanSecretsAndPii(text));
        expect(masked, text).not.toContain(key.slice(-12, -1));
      }
    }
  });

  it("is not a name that begins alike, nor the place for a key in a manual", () => {
    for (const text of [
      "fw_version_of_the_device and fw_printenv, fw_updateFirmwareOfTheDeviceNow_v2",
      "export TAVILY_KEY_NAME and write tvly-your-api-key-goes-here",
      "pcsk_your_own_key_goes_in_here, tgp_v1_your_own_key_goes_in_here",
      "e2b_sandbox_template_id_of_the_team, dtn_workspace_name_of_the_team",
      "ABSK is how such a key begins",
    ])
      expect(redactFindings(text, scanSecretsAndPii(text))).toBe(text);
  });
});

it("the password of an address without a user is hidden", () => {
  const text = "redis://:hunter2@127.0.0.1:6379/0";
  expect(redactFindings(text, scanSecretsAndPii(text))).not.toContain("hunter2");
});
