import { describe, expect, it } from "vitest";
import { screenToolResultSecrets } from "./runtime-tool-result-screen.js";
import { redactSecretsInText } from "./secret-redaction.js";

const SMALL = "abcdefghijklmnopqrstuvwxyz";
const CHARS = `${SMALL}${SMALL.toUpperCase()}0123456789`;
let seed = 20_261_225;
/** A made-up value of `length` letters and digits, the same ones in every run, with both small and large letters and two digits. */
function made(length: number): string {
  for (;;) {
    const value = Array.from({ length }, () => {
      seed = (seed * 48_271) % 2_147_483_647;
      return CHARS[seed % CHARS.length];
    }).join("");
    if (/[a-z]/.test(value) && /[A-Z]/.test(value) && /\d.*[A-Za-z].*\d|\d\d.*[A-Za-z]/.test(value))
      return value;
  }
}

/** Lines with a secret at `§`, and how long the shortest one is that is masked there. */
const WITH_A_SECRET: readonly (readonly [string, number])[] = [
  ["MISTRAL_API_KEY=§ node a.mjs", 6],
  ["export MY_TOKEN=§", 6],
  ["MY_SECRET=§", 6],
  ["DB_PASSWORD=§", 6],
  ["mysql --password=§ db", 6],
  ["mysql --password § db", 6],
  ["tool --api-key § --verbose", 6],
  ["tool --client-secret '§'", 6],
  ["curl -u me:§ https://h.test", 6],
  ["curl -s 'https://h.test/a?b=1&c=2' --user 'me:§'", 6],
  ["curl https://h.test \\\n  -u me:§", 6],
  ["curl https://api.h.test/v1 -u §:", 20],
  ["sshpass -p '§' ssh me@h.test", 6],
  ["mysql -u root -p§ db", 6],
  ["psql postgres://me:§@db.test/x", 6],
  ["redis-cli -u redis://:§@db.test", 6],
  ["psql 'postgres://me:$§@db.test/x'", 6],
  ["psql 'postgres://me:<§>@db.test/x'", 6],
  ["AccountName=me;AccountKey=§==;EndpointSuffix=core.test", 20],
  ["curl -H 'x-api-key: §' https://h.test", 6],
  ["curl -H 'Authorization: §' https://h.test", 10],
  ['curl -H "Authorization: Bearer §" https://h.test', 10],
  ["curl 'https://h.test/v1?api_key=§&x=1'", 6],
  ['{"apiKey":"§","name":"a"}', 6],
  ['{\\"client_secret\\":\\"§\\"}', 6],
  ["password: §", 6],
  ["  token: § # of the build", 6],
  ["//registry.npmjs.org/:_authToken=§", 6],
];

/** Lines that tell no secret: a variable, a placeholder, a type, a look-up, a word with such a name. */
const ORDINARY = [
  "export TOKEN=$MY_TOKEN && echo $OPENAI_API_KEY",
  "OPENAI_API_KEY=${KEY} node a.mjs",
  "PASSWORD=${DB_PASSWORD:-postgres} docker compose up",
  "TOKEN=$(gcloud auth print-access-token) make",
  "set TOKEN=%MY_TOKEN%",
  "token=${{ secrets.NPM_TOKEN }}",
  "API_KEY=your-key-here",
  "API_KEY=<your key>",
  "password=changeme",
  "OPENAI_API_KEY=sk-... node a.mjs",
  "`token=...`-style values, and `password=$PASS`, too",
  "password: string;",
  "readonly apiKey?: string;",
  "client(token=token, password=self.password, api_key=os.environ['X'])",
  "const token = await getToken(); const password = process.env.PASSWORD;",
  "sessionToken: process.env.S3_SESSION_TOKEN ?? '',",
  "const url = `${base}?key=${apiKey}`;",
  "api_key=os.getenv('API_KEY')",
  "password: z.string().min(8)",
  "secret: sha256, token: uint256, tokens: 1200, max_tokens=4096",
  'curl -u "$USER:$PASS" https://h.test',
  'curl -H "Authorization: Bearer $TOKEN" https://h.test',
  "printf 'Authorization: Bearer %s\\n' \"$(cat token)\" | curl -H @- https://h.test",
  'send(401, { error: "Send Authorization: Bearer <token>." })',
  "docker run -u 1000:1000 app && curl https://h.test",
  "curl https://h.test\ndocker run --user 1000:1000 app",
  "psql postgres://$USER:$PASS@db.test/x or postgres://me:<password>@db.test/x",
  "git clone ssh://git@github.com/a/b.git && psql postgres://postgres@localhost/db",
  "mysql -p -u root db; mkdir -p a/b1",
  "mycli --password-file ./keys/1.txt --token ./t1 --token-limit 4096",
  "AccountKey=<key>;EndpointSuffix=core.test",
  "* token: the token to use, Authorization: required",
  "RuntimeError: no policy found for claim C-307, order 4711, ticket ABC-123, invoice INV-2026-0042",
  '{"claimId":"C-307","order":"4711","customer":"C-10442"}',
  "run workflow_run_0a1b2c3d-1111-4222-8333-444455556666 in session thread_0a1b2c3d-1111-4222-8333-444455556666 failed",
  "password reset for customer C-10442, token usage for run run_01HZX8J7Q4K9",
];

describe("the secrets in a text", () => {
  it.each(WITH_A_SECRET)("masks the one in %j, a short one too", (form, shortest) => {
    for (const length of [shortest, 12, 24, 40]) {
      if (length < shortest) continue;
      for (let time = 0; time < 40; time += 1) {
        const secret = made(length);
        const line = form.replace("§", () => secret);
        const masked = redactSecretsInText(line);
        expect(masked, line).not.toContain(secret);
        // What stands in front of the value stays, but the user of an address goes with the password.
        const before = form
          .slice(0, form.indexOf("§"))
          .replace(/(:\/\/)[^/\s]*$/u, "$1")
          .replace(/\$$/u, "");
        expect(masked.startsWith(before), masked).toBe(true);
        expect(masked.slice(before.length), line).toMatch(/^\[redacted|^\[REDACTED:/u);
      }
    }
  });

  it("masks a plain word where a value is expected: it can be a weak password", () => {
    for (const word of ["example", "placeholder", "dummy", "value", "hunter"])
      for (const form of ["password=§", "API_KEY=§ node a.mjs", "Authorization: Bearer §"])
        expect(redactSecretsInText(form.replace("§", word))).toBe(form.replace("§", "[redacted]"));
  });

  it("leaves a line without one as it is", () => {
    for (const line of ORDINARY) expect(redactSecretsInText(line)).toBe(line);
  });

  it("changes nothing in a masked text, and keeps the marks of the screen for the model", () => {
    for (const [form] of WITH_A_SECRET) {
      const line = form.replace("§", () => made(40));
      const once = redactSecretsInText(line);
      expect(redactSecretsInText(once)).toBe(once);
      const screened = String(screenToolResultSecrets(line).value);
      for (const mark of screened.match(/\[REDACTED:[^\]]*\]/gu) ?? [])
        expect(redactSecretsInText(screened)).toContain(mark);
    }
  });

  it.each([
    "password=",
    "password: a1b2c3 ",
    "--password ",
    "--a-",
    "authorization: ",
    "curl -u a:b1 ",
    "curl -u ",
    "mysql ",
    "://a:b@",
    "a_token.",
    "password=${",
    "token=`,;",
    "token=a_",
  ])("reads a long text of %j in a moment", (piece) => {
    const text = piece.repeat(Math.ceil(200_000 / piece.length));
    const started = performance.now();
    redactSecretsInText(text);
    redactSecretsInText(text.replaceAll(" ", ""));
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});
