import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SECRET_AND_PII_DETECTORS, redactFindings, scanSecretsAndPii } from "@omega/memory/guards";
import { redactSecretsInText } from "./secret-redaction.js";

// redactSecretsInText uses only what the assigned-value detector finds. It used to run all of them on every text and
// drop the rest, which was most of the time a saved chat took. Nothing here is a real credential.
const ASSIGNED = "secret.assigned-value";
const generated = `7${randomBytes(12).toString("base64url").replace(/[-_]/g, "Q")}xK4`;

const texts = [
  `client_secret: "${generated}"`,
  `mail a.person@example.com, call +14155550134 or (415) 555-0134, card 4242 4242 4242 4242, GITLAB_TOKEN: ${generated}`,
  `postgres://user:hunter22@db.example/app and deploy_password = ${generated}; max_tokens=4096`,
  `line one\nAWS_SECRET_ACCESS_KEY: ${generated}${generated}\nsecretName: my-config-map-42`,
  "the token limit is 12 and the password field is empty",
];

afterEach(() => vi.restoreAllMocks());

describe("the detectors a masked text needs", () => {
  it("gives for one detector exactly what the whole scan gives for it", () => {
    for (const text of texts) {
      const all = scanSecretsAndPii(text);
      for (const id of new Set(SECRET_AND_PII_DETECTORS.map((detector) => detector.id))) {
        const alone = SECRET_AND_PII_DETECTORS.filter((detector) => detector.id === id).flatMap(
          (detector) => [...detector.scan(text)],
        );
        expect(alone, `${id} in ${text}`).toEqual(all.filter((finding) => finding.detector === id));
      }
    }
  });

  it("masks the assigned value and does not run the detectors whose findings it drops", () => {
    const others = SECRET_AND_PII_DETECTORS.filter((detector) => detector.id !== ASSIGNED).map(
      (detector) => vi.spyOn(detector, "scan"),
    );
    for (const text of texts.slice(0, 4)) {
      const out = redactSecretsInText(text);
      expect(out).not.toContain(generated);
      expect(out).toContain(`[REDACTED:${ASSIGNED}]`);
    }
    expect(redactSecretsInText(texts[4]!)).toBe(texts[4]);
    expect(redactSecretsInText(`omega login --password ${generated}`)).toBe(
      `omega login --password [REDACTED:${ASSIGNED}]`,
    );
    for (const scan of others) expect(scan).not.toHaveBeenCalled();
  });

  it("still leaves an email, a phone number and a card number as they are", () => {
    const text = "a.person@example.com, (415) 555-0134, 4242 4242 4242 4242";
    expect(redactSecretsInText(text)).toBe(text);
    expect(redactFindings(text, scanSecretsAndPii(text))).not.toBe(text);
  });
});
