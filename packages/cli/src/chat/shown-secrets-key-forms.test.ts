import { randomInt } from "node:crypto";
import { expect, it } from "vitest";
import { withoutSecretsOnCard, withoutShownSecrets } from "./shown-secrets.js";

const letters = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
const web = `${letters}-_`;
const hex = "0123456789abcdef";
const some = (from: string, length: number): string =>
  Array.from({ length }, () => from[randomInt(from.length)]).join("");

/** The chat has a short list of its own that runs before core's: it must not take the beginning of a key and leave the rest. */
const KEYS: Readonly<Record<string, () => string>> = {
  "Google, a person's sign-in": () => `ya29.a0${some(web, 160)}`,
  "Google, a service account's sign-in": () => `ya29.c.b0${some(web, 200)}`,
  "Google, an API key": () => `AIza${some(web, 35)}`,
  Anthropic: () => `sk-${"ant"}-api03-${some(web, 93)}AA`,
  "OpenAI, a project's": () => `sk-${"proj"}-${some(web, 156)}`,
  GitHub: () => `ghp_${some(letters, 36)}`,
  "GitLab, a person's": () => `glpat-${some(web, 20)}`,
  LangSmith: () => `lsv2_pt_${some(hex, 32)}_${some(hex, 10)}`,
  "Vault, root": () => `hvs.${some(letters, 24)}`,
  Fly: () => `fm2_${some(`${letters}+/`, 400)}=`,
};

it.each(Object.entries(KEYS))("the full screen shows nothing of a key: %s", (_service, make) => {
  for (let round = 0; round < 60; round += 1) {
    const key = make();
    const body = key.replace(/=+$/u, "");
    const parts = [body.slice(-24, -12), body.slice(-12)];
    for (const text of [
      `I use ${key} for the calls`,
      JSON.stringify({ note: `my key:\n${key}\nthat is all` }),
    ])
      for (const shown of [withoutShownSecrets(text), withoutSecretsOnCard(text)])
        expect(parts.filter((part) => shown.includes(part))).toEqual([]);
  }
});
