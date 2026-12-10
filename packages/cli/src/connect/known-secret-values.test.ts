import { describe, expect, it } from "vitest";
import { environmentSecretValues, stringifyRedacted } from "./known-secret-values.js";

describe("environmentSecretValues: a passphrase variable is not collected as an exact value", () => {
  it("collects the same names as before passphrase joined the field-name rule", () => {
    const env = { PASSPHRASE: "password", GPG_PASSPHRASE: "hunter2hunter2", GPG_PASSPHRASE_TOKEN: "abcdefgh123", GITHUB_TOKEN: "ghx_abcdefgh" };
    expect(environmentSecretValues(env).sort()).toEqual(["abcdefgh123", "ghx_abcdefgh"]);
  });
});

describe("environmentSecretValues judges names by the seal's rule exactly", () => {
  it("does not collect separated passphrase names and keeps names whose secret overlaps passphrase", () => {
    const env = { PASS_PHRASE: "password", "PASS-PHRASE": "password1", GPG_PASS_PHRASE: "hunter2hunter2", PASSPHRASECRET: "Zq3vT8bLm2Xr7Kp1W", MY_PASSPHRASE_SECRET: "qwertyuiop12" };
    expect(environmentSecretValues(env).sort()).toEqual(["Zq3vT8bLm2Xr7Kp1W", "qwertyuiop12"]);
  });
});

describe("stringifyRedacted masks a private key a name rule or a known value left visible", () => {
  it("masks the key body in each string it writes", () => {
    const body = "MIIEowIBAAKCAQEAu1SU1LfVLPHCozMxH2Mo4lgOEePzNm0tRgeLezV6ffAt0gun";
    const complete = `-----BEGIN RSA PRIVATE KEY-----\n${body}\n-----END RSA PRIVATE KEY-----`;
    for (const [value, values] of [[`password=${complete}`, []], [`note=-----BEGIN PRIVATE KEY-----\n${body}`, []], [complete, ["-----BEGIN"]]] as const) {
      const written = stringifyRedacted({ note: value }, values);
      expect(written, value.slice(0, 12)).not.toContain(body.slice(0, 16));
      expect(written, value.slice(0, 12)).not.toContain(body.slice(40, 56));
    }
  });
});
