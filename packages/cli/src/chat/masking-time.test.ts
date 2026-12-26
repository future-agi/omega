/**
 * What masks a text before a person sees it reads the text once. A page or a file made on purpose, one word repeated a
 * hundred thousand times, would hold the chat if the time grew with the square of the length.
 */
import { redactSecretsInText, scanSecretsAndPii, screenToolResultSecrets } from "@omega/core";
import { expect, it } from "vitest";
import { sanitizeApprovalText } from "./approval-visible-text.js";
import {
  redactApprovalTextWithCount,
  redactSensitiveText,
  redactVisibleCredentialAndPathText,
} from "./sensitive-text-redaction.js";
import { withoutSecretsInText, withoutSecretsOnCard } from "./shown-secrets.js";
import { sanitizeExternalTerminalText } from "./terminal-text-sanitizer.js";

const MASKS: Record<string, (text: string) => unknown> = {
  redactSecretsInText,
  scanSecretsAndPii,
  screenToolResultSecrets,
  sanitizeApprovalText,
  redactApprovalTextWithCount,
  redactSensitiveText,
  redactVisibleCredentialAndPathText,
  withoutSecretsInText,
  withoutSecretsOnCard,
  sanitizeExternalTerminalText,
};
const PIECES = [
  "secret",
  "SECRET_",
  "password",
  "token-",
  "api_key.",
  "credential ",
  "Authorization: ",
  "Basic Authorization:",
  "= Authorization:",
  "Bearer ",
  "password=",
  "passphrase=",
  "sk-",
  "eyJ",
  "-----BEGIN ",
  "http://",
  "a:b@",
  '\\"',
  "password='",
  'TOKEN="a ',
  "--token 'a ",
  'password=\\\\"a ',
  "TOKEN=a\\ b",
  "$TOKEN ",
  "TOKEN='a b' ",
  " ",
  "\n",
  "a1",
];

/** The processor time of one call, the least of three, so that other work on the machine does not count. */
function cost(mask: (text: string) => unknown, text: string): number {
  return Math.min(
    ...[1, 2, 3].map(() => {
      const before = process.cpuUsage();
      mask(text);
      const { user, system } = process.cpuUsage(before);
      return (user + system) / 1_000;
    }),
  );
}

it.each(Object.keys(MASKS))(
  "%s: four times the text takes about four times the time, not sixteen",
  (name) => {
    const mask = MASKS[name]!;
    for (const piece of PIECES) mask(piece.repeat(40));
    for (const piece of PIECES) {
      const text = (length: number): string => piece.repeat(Math.ceil(length / piece.length));
      const small = cost(mask, text(16_000));
      // The square would be sixteen times; the milliseconds are for texts that take next to none.
      expect(cost(mask, text(64_000)), JSON.stringify(piece)).toBeLessThan(small * 9 + 60);
    }
  },
  120_000,
);
