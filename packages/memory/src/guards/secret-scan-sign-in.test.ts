import { describe, expect, it } from "vitest";
import { redactFindings, scanSecretsAndPii } from "./secret-scan.js";

const HEX = "0123456789abcdef0123456789abcdef01234567";
const LONG = "a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6q7r8s9t0u1v2w3x4y5z6";
const base64 = (text: string): string => Buffer.from(text).toString("base64");
const BASIC = base64("x:made-up-value-of-a-token");
const masked = (text: string): string =>
  redactFindings(
    text,
    scanSecretsAndPii(text).filter((finding) => finding.class === "secret"),
  );

describe("sign-ins that git and curl write", () => {
  it.each([
    `https://${HEX}@github.com/a/b.git`,
    `https://${LONG}@dev.azure.com/o/p/_git/r`,
    `https://${HEX}@git.example.com:8443/a.git`,
    `http://${HEX}@git.example.com/a.git`,
    `https://${HEX}:@github.com/a/b.git`,
    `origin\thttps://${HEX}@github.com/a/b.git (fetch)`,
    `remote.origin.url=https://${HEX}@github.com/a/b.git`,
    `[url "https://${HEX}@github.com/"]\n\tinsteadOf = https://github.com/`,
  ])("masks a token that stands alone in an address: %s", (text) => {
    expect(masked(text)).toContain("[REDACTED:secret.basic-auth-url]");
    expect(masked(text)).not.toMatch(new RegExp(`${HEX}|${LONG}`, "u"));
  });

  it.each([
    [`\textraheader = AUTHORIZATION: basic ${BASIC}`, BASIC],
    [`http.https://github.com/.extraheader=AUTHORIZATION: basic ${BASIC}`, BASIC],
    [`git -c http.extraheader="AUTHORIZATION: basic ${BASIC}" fetch`, BASIC],
    [
      `curl -H "Authorization: Basic ${base64(`${HEX}:`)}" https://api.example.com`,
      base64(`${HEX}:`),
    ],
    [`{"headers":{"Authorization":"Basic ${BASIC}"}}`, BASIC],
    [`\textraHeader = Authorization: Bearer ${LONG}`, LONG],
    [`Proxy-Authorization: token ${HEX}`, HEX],
    [`Authorization: SSWS ${LONG}`, LONG],
    [`Authorization: Basic ${base64("alice:$ecretP4ss!9")}`, base64("alice:$ecretP4ss!9")],
    [`Authorization: ${LONG}`, LONG],
  ])("masks the value of a sign-in header and keeps its name: %s", (text, value) => {
    expect(masked(text)).toBe(text.replace(value, "[REDACTED:secret.assigned-value]"));
  });

  it.each([
    "git@github.com:a/b.git",
    "ssh://git@github.com/a/b.git",
    "https://alice@bitbucket.org/a/b.git",
    "https://contoso@dev.azure.com/contoso/p/_git/r",
    "https://deploy-bot-for-the-web-shop-2@bitbucket.org/a/b.git",
    "https://contoso-engineering-emea-2024@dev.azure.com/contoso/p/_git/r",
    "https://example.com/u?m=alice.long-name@example.com",
    "https://registry.npmjs.org/@types/node/-/node-22.1.0.tgz",
    `https://github.com/a/b/commit/${HEX}`,
    // The address that a page uses to report its errors to Sentry is public.
    `https://${HEX.slice(0, 32)}@o123456.ingest.sentry.io/4501234567`,
    "extraheader = AUTHORIZATION: basic",
    "Authorization: Bearer <token>",
    "Authorization: Bearer $TOKEN",
    "Authorization: Basic " + base64("username:password"),
    `Authorization: Basic ${base64("alice:$PASSWORD")}`,
    `Authorization: Basic ${base64("alice:<password>")}`,
    "Authorization: basic authentication of the first kind",
    "Authorization: AWS4-HMAC-SHA256 SignedHeaders=host;range",
    "headers.set('Authorization', `Bearer ${await token2FromStore(user)}`)",
    "authorization: request.headers.authorization2",
    "authorization: createHeaderForUser2(user)",
  ])("leaves this readable: %s", (text) => {
    expect(masked(text)).toBe(text);
  });
});
