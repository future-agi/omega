import { spawnSync } from "node:child_process";
import { randomInt } from "node:crypto";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  redactSecretsInJsonValue,
  redactSecretsInText,
  redactSecretValuesInText,
} from "./secret-redaction.js";
import { screenToolResultSecrets } from "./runtime-tool-result-screen.js";

const small = "abcdefghijklmnopqrstuvwxyz";
const digit = "0123456789";
const letters = small + small.toUpperCase() + digit;
const web = `${letters}-_`;
const hex = `${digit}abcdef`;
const some = (from: string, length: number): string =>
  Array.from({ length }, () => from[randomInt(from.length)]).join("");
const uuid = (): string => [8, 4, 4, 4, 12].map((length) => some(hex, length)).join("-");

/** Keys as their services write them. Each is put together here, at random, from its beginning and its parts. */
const KEYS: Readonly<Record<string, () => string>> = {
  Anthropic: () => `sk-${"ant"}-api03-${some(web, 93)}AA`,
  "OpenAI, a project's": () => `sk-${"proj"}-${some(web, 74)}T3${"Blbk"}FJ${some(web, 74)}`,
  OpenRouter: () => `sk-${"or"}-v1-${some(hex, 64)}`,
  Langfuse: () => `sk-${"lf"}-${uuid()}`,
  LangSmith: () => `lsv2_${"pt"}_${some(hex, 32)}_${some(hex, 10)}`,
  GitHub: () => `gh${"p"}_${some(letters, 36)}`,
  "GitLab, a person's": () => `gl${"pat"}-${some(web, 20)}`,
  "Google, an API key": () => `AI${"za"}${some(web, 35)}`,
  "Google, a person's sign-in": () => `ya${"29"}.a0${some(web, 160)}`,
  "Google, a service account's sign-in": () => `ya${"29"}.c.b0${some(web, 200)}`,
  "Vault, root": () => `hv${"s"}.${some(letters, 24)}`,
  "Vault, a service": () => `hv${"s"}.${some(web, 95)}`,
  Fly: () => `fm${"2"}_${some(`${letters}+/`, 400)}=`,
  "Hugging Face": () => `h${"f"}_${some(letters, 34)}`,
  Slack: () => `xo${"xb"}-${some(digit, 12)}-${some(digit, 13)}-${some(letters, 24)}`,
  Notion: () => `nt${"n"}_${some(digit, 11)}${some(letters, 35)}`,
  Resend: () => `re_${some(letters, 8)}_${some(letters, 24)}`,
};

/** `text` as JSON writes it inside a string: a line break is `\n`, two characters, and stands in front of the key. */
const inJson = (text: string): string => JSON.stringify(text).slice(1, -1);
/** Where a key stands in what a tool, a file or an error shows. */
const PLACES: Readonly<Record<string, (key: string) => string>> = {
  "in a sentence": (key) => `I use ${key} for the calls`,
  "behind a line break": (key) => `my key:\n${key}\nthat is all`,
  "behind a written line break": (key) => inJson(`my key:\n${key}\nthat is all`),
  "behind a written tab": (key) => inJson(`my key:\t${key}\tthat is all`),
  "behind a written quote": (key) => inJson(`my key: "${key}", that is all`),
  "behind a line break written twice": (key) => inJson(inJson(`my key:\n${key}\nthat is all`)),
  "in a JSON file": (key) => JSON.stringify({ rows: [{ note: `my key:\n${key}` }] }, null, 2),
};

/** Whether 12 characters of the last 24 of the key are still there, or as many from its middle. */
const shown = (key: string, text: string): boolean => {
  const body = key.replace(/[=.]+$/u, "");
  const middle = Math.floor(body.length / 2);
  return [body.slice(-24, -12), body.slice(-12), body.slice(middle, middle + 12)].some((part) =>
    text.includes(part),
  );
};
const ROUNDS = 60;

const SCREENS: Readonly<Record<string, (text: string) => string>> = {
  "free text": (text) => redactSecretsInText(text),
  "a value": (text) => redactSecretValuesInText(text),
  "a JSON value": (text) => JSON.stringify(redactSecretsInJsonValue({ note: text })),
  "a tool's result": (text) => JSON.stringify(screenToolResultSecrets({ stdout: text }).value),
};

describe.each(Object.entries(SCREENS))(
  "a key without a name before it, in %s",
  (_screen, screen) => {
    it.each(Object.entries(PLACES))("%s", (_place, put) => {
      const open = Object.entries(KEYS).flatMap(([service, make]) => {
        const keys = Array.from({ length: ROUNDS }, make);
        const count = keys.filter((key) => shown(key, screen(put(key)))).length;
        return count === 0 ? [] : [`${service}: ${count} of ${ROUNDS}`];
      });
      expect(open).toEqual([]);
    });
  },
);

it("the Python bridge hides them in the same places", () => {
  const cases = Object.entries(PLACES).flatMap(([place, put]) =>
    Object.entries(KEYS).flatMap(([service, make]) =>
      Array.from({ length: 10 }, () => {
        const key = make();
        return { name: `${service}, ${place}`, key, text: put(key) };
      }),
    ),
  );
  const sdk = fileURLToPath(new URL("../../../sdks/python", import.meta.url));
  const code = `import json, sys
sys.path.insert(0, sys.argv[1])
from omega_bridge._secret_text import hide_secrets
print(json.dumps([hide_secrets(text) for text in json.load(sys.stdin)]))`;
  const read = spawnSync("python3", ["-I", "-B", "-c", code, sdk], {
    encoding: "utf8",
    input: JSON.stringify(cases.map(({ text }) => text)),
    maxBuffer: 64 * 1024 * 1024,
  });
  expect(read.status, read.stderr).toBe(0);
  const hidden = JSON.parse(read.stdout) as string[];
  const open = cases.filter(({ key }, at) => shown(key, hidden[at]!)).map(({ name }) => name);
  expect([...new Set(open)]).toEqual([]);
});

it("hides no more of an ordinary text than its key", () => {
  for (const [service, make] of Object.entries(KEYS))
    for (const put of Object.values(PLACES)) {
      const [before, after] = put("KEY").split("KEY");
      const text = redactSecretsInText(put(make()));
      expect([service, text.startsWith(before!), text.endsWith(after!)]).toEqual([
        service,
        true,
        true,
      ]);
    }
});
