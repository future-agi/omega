import { randomInt } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { bundleProject } from "@omega/agent-server";
import { redactSecretsInText } from "@omega/core";
import { afterAll, describe, expect, it } from "vitest";
import { keyUnlessStored, misplacedApiKey } from "./auth/pasted-api-key.js";
import { vendorOfApiKey } from "./chat/auth-actions.js";
import { looksLikeSecretValue, looksLikeTypedKey } from "./chat/credential-value.js";
import { withHiddenKeys } from "./chat/hidden-keys.js";
import { redactApprovalVisibleText, redactSensitiveText } from "./chat/sensitive-text-redaction.js";
import { withoutShownSecrets } from "./chat/shown-secrets.js";
import { mayBeKey } from "./chat/tui/open-field.js";
import { keysIn } from "./chat/typed-keys.js";
import { unknownVendorMessage } from "./connect/vendor-argument.js";
import { CONNECT_VENDORS } from "./connect/vendor-metadata.js";
import { runDeployPreflight, scrubDeployCliText } from "./deploy-preflight.js";
import { KEY_STARTS, type KeyStart, NAMED_KEYS } from "./secret-key-starts.js";

/** The members of `[A-Za-z0-9_-]`. */
function members(text: string): string {
  let out = "";
  for (let at = 0; at < text.length; at += 1) {
    if (text[at + 1] === "-" && at + 2 < text.length) {
      for (let code = text.charCodeAt(at); code <= text.charCodeAt(at + 2); code += 1)
        out += String.fromCharCode(code);
      at += 2;
    } else out += text[at];
  }
  return out;
}

/** Where the bracket at `from` closes. */
function closing(pattern: string, from: number): number {
  let depth = 0;
  for (let at = from; at < pattern.length; at += 1) {
    if (pattern[at] === "\\") at += 1;
    else if (pattern[at] === "[") at = pattern.indexOf("]", at);
    else if (pattern[at] === "(") depth += 1;
    else if (pattern[at] === ")" && (depth -= 1) === 0) return at;
  }
  throw new Error(pattern);
}

/** A text that `pattern` may fit, made at random: a row of the table needs no example beside it. What looks ahead or back is left out. */
function written(pattern: string): string {
  let out = "";
  for (let at = 0; at < pattern.length; ) {
    let one: () => string;
    if (pattern[at] === "(") {
      const end = closing(pattern, at);
      const inside = pattern.slice(at + 3, end);
      const ways = [""];
      // A sign behind a backslash, a set of signs and an inner bracket each stay in one piece.
      for (let read = 0; read < inside.length; ) {
        const to =
          inside[read] === "\\"
            ? read + 1
            : inside[read] === "["
              ? inside.indexOf("]", read)
              : inside[read] === "("
                ? closing(inside, read)
                : read;
        if (inside[read] === "|") ways.push("");
        else ways[ways.length - 1] += inside.slice(read, to + 1);
        read = to + 1;
      }
      one = pattern.startsWith("(?:", at) ? () => written(ways[randomInt(ways.length)]!) : () => "";
      at = end + 1;
    } else if (pattern[at] === "[") {
      const end = pattern.indexOf("]", at);
      const from = members(pattern.slice(at + 1, end));
      one = () => from[randomInt(from.length)]!;
      at = end + 1;
    } else if (pattern[at] === "\\") {
      const sign = pattern[at + 1]!;
      one = () => (sign === "b" ? "" : sign);
      at += 2;
    } else {
      const sign = pattern[at]!;
      one = () => sign;
      at += 1;
    }
    const times = /^(?:\{(\d+)(?:,(\d*))?\}|[?+])/u.exec(pattern.slice(at));
    at += times?.[0].length ?? 0;
    let [least, most] = [1, 1];
    if (times?.[0] === "?") least = 0;
    else if (times?.[0] === "+") most = 8;
    else if (times !== null) {
      least = Number(times[1]);
      most = times[2] === "" ? least + 12 : Number(times[2] ?? least);
    }
    for (let left = randomInt(least, most + 1); left > 0; left -= 1) out += one();
  }
  return out;
}

function made({ start, pattern }: KeyStart): string {
  const whole = new RegExp(`^(?:${pattern})$`);
  for (let tries = 0; tries < 20_000; tries += 1) {
    const key = written(pattern);
    // By chance one can hold what stands for a key, `12345` for example, end with a sign that ends a sentence, or fill up with `=` early.
    if (key.slice(0, start.length + 12).includes("=")) continue;
    if (
      whole.test(key) &&
      /[A-Za-z0-9]$/u.test(key) &&
      !/(\w)\1{3}|1234|abcd|here|test|your|fake|demo/iu.test(key)
    )
      return key;
  }
  throw new Error(`no text fits ${pattern}`);
}

const ROWS = [...KEY_STARTS, ...NAMED_KEYS].map((row) => [row.start, row] as const);
const ROUNDS = 12;
const shows = (key: string, text: string): boolean =>
  text.includes(key.slice(-12)) || text.includes(key.slice(-24, -12));
const sentence = (key: string): string => `my key is ${key} and it does not work`;
const project = mkdtempSync(path.join(os.tmpdir(), "omega-key-forms-"));
afterAll(() => rmSync(project, { recursive: true, force: true }));

describe.each(ROWS)("a key that begins with %s", (_start, row) => {
  it("is hidden wherever the chat shows or keeps a text", () => {
    for (let round = 0; round < ROUNDS; round += 1) {
      const key = made(row);
      for (const mask of [
        redactSecretsInText,
        redactSensitiveText,
        redactApprovalVisibleText,
        withoutShownSecrets,
        scrubDeployCliText,
      ])
        expect(shows(key, mask(sentence(key))), mask.name).toBe(false);
    }
  });

  it("is known when somebody types it", () => {
    for (let round = 0; round < ROUNDS; round += 1) {
      const key = made(row);
      expect(keysIn(sentence(key))).toEqual([key]);
      expect(looksLikeSecretValue(key)).toBe(true);
      expect(looksLikeTypedKey(key)).toBe(true);
      expect(mayBeKey(key)).toBe(true);
    }
  });

  it.runIf(row.unsure !== true)("is not taken along to a server", () => {
    for (let round = 0; round < 2; round += 1) {
      let key = made(row);
      while (!/[0-9]/u.test(key)) key = made(row); // a few rows ask for a digit before they refuse
      writeFileSync(path.join(project, "app.py"), `client = Client("${key}")\n`);
      expect(() => bundleProject(project)).toThrow(/Refusing to bundle app\.py/u);
      expect(runDeployPreflight({ projectDir: project }).ok).toBe(false);
    }
  });

  it.runIf(row.vendor !== undefined)("says whose it is", async () => {
    const vendor = row.vendor!;
    expect(CONNECT_VENDORS).toContain(vendor);
    for (let round = 0; round < ROUNDS; round += 1) {
      const key = made(row);
      expect(vendorOfApiKey(key)).toBe(vendor);
      // Before the rest of the program is there, the box knows it by its first piece.
      expect(withHiddenKeys(key)).not.toContain(key.slice(row.start.length + 10));
      expect(unknownVendorMessage(key, "login")).toContain(`omega login ${vendor}\n`);
      const vendorOf = (word: string): unknown => (word === vendor ? vendor : undefined);
      expect(misplacedApiKey(vendor, [vendor, key], [], vendorOf)).toBe(key);
      expect(await keyUnlessStored(key, async () => true)).toBe(key);
    }
  });
});

it("a word that only begins as a key stays, and nobody is asked about it", () => {
  for (const text of [
    "AQ. is short for air quality",
    "the AQ.index table and AQ.getAuthenticationTokenOfTheUserThatIsSignedIn()",
    "ghs_ is how the token of an app begins, ghs_12345_ with its number",
    "cfk_, cfut_ and cfat_ are the beginnings at Cloudflare, vcp_ and vck_ those at Vercel",
    "bedrock-api-key-rotation-for-every-team-in-the-company",
    "AKIA and ASIA are how an id at AWS begins, in ASIA and elsewhere",
  ]) {
    expect(keysIn(text), text).toEqual([]);
    expect(withHiddenKeys(text)).toBe(text);
    expect(redactSensitiveText(text)).toBe(text);
    expect(withoutShownSecrets(text)).toBe(text);
  }
});

it("a project with a stand-in for a key is deployed as before", () => {
  writeFileSync(
    path.join(project, "app.py"),
    [
      "sk-or-v1-your-openrouter-key-goes-here",
      "sk-or-v1-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
      `pplx-${"x".repeat(48)}`,
      `gsk_${"X".repeat(52)}`,
      `xai-${"0".repeat(80)}`,
      `nvapi-${"1234567890".repeat(7)}`,
      `tvly-YOUR-KEY-GOES-HERE-PLEASE-1`,
      "lin_api_your_linear_key",
      // The secret of every local Supabase, and names of a program.
      ["N7UND0UgjKTVK-Uodkm0Hg_xSvEMPvz", "secret", "sb"].reverse().join("_"),
      "fw_UpdateFirmwareImageFromFlash",
      "vcr_RecordInteractionsOfTheClient",
    ]
      .map((key, at) => `KEY_${at} = ("${key}",)\n`)
      .join(""),
  );
  expect(bundleProject(project).files.length).toBe(1);
});
