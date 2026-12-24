import { describe, expect, it } from "vitest";
import { redactToolOutputText } from "./sensitive-text-redaction.js";
import { renderToolResultCard } from "./stream-records.js";

const VALUE = "Zq8vT2nLw5Rk9XbC4mHd";

const ordinary: readonly string[] = [
  "const token = getToken();",
  "const token = await getToken(user);",
  "  password: string;",
  "  password?: string;",
  "  readonly apiKey: string | undefined;",
  "authorization: none",
  "authorization: basic",
  "token: null,",
  "this.token = token;",
  "this.password = options.password;",
  "return { token: accessToken, user };",
  "login(user, password=password)",
  "client = Client(api_key=settings.api_key)",
  'api_key = os.environ["SERVICE_API_KEY"]',
  "apiKey: process.env.SERVICE_API_KEY,",
  "secret: ${{ secrets.DEPLOY_SECRET }}",
  "password: {{ .Values.password }}",
  "API_KEY=$SERVICE_KEY",
  'password: "Enter your password",',
  'token: "Token expired",',
  '"password": { "type": "string" },',
  '"token": "string",',
  "tokenizer: gpt2",
  "maxTokens: 4096,",
  "tokens: 1234",
  "TOKEN_TYPE=bearer",
  "SECRET_FILE=/run/secrets/db",
  'passwordField: "new-password",',
  'if (token === "") return;',
  "if (!password) throw new Error();",
  "  -p, --password string   Password",
  "  --token <token>   the token to use",
  "  --token-file path   read the token from a file",
  "use --password when asked",
  "Authorization: Bearer <token>",
  "headers.authorization = `Bearer ${token}`;",
  "the bearer of this letter",
  "grep -r bearer /etc/hosts",
  "Basic authentication is off",
  "def login(self, username: str, password: str) -> Token:",
  "let secret = generate_secret(32);",
  "val token = request.header(name)",
  "token := newToken()",
  "Check saved credentials: run `omega auth status`",
  "password = getpass.getpass()",
  "access_token = response.json()[0]",
  "tokens: 200_000",
  "const MAX_TOKENS = 100_000_000;",
  "  engageMinTokens: 8_000,",
  "const token = found[1]!.toLowerCase();",
];

const written: readonly (readonly [text: string, hidden: string])[] = [
  [`API_KEY=${VALUE}`, VALUE],
  [`export SERVICE_TOKEN=${VALUE}`, VALUE],
  [`export API_KEY="${VALUE} more"`, VALUE],
  [`token: ${VALUE}`, VALUE],
  [`  "apiKey": "${VALUE}",`, VALUE],
  [`const token = "${VALUE}";`, VALUE],
  ["password=hunter2x", "hunter2x"],
  ["password: hunter2x", "hunter2x"],
  ["password = hunter2x", "hunter2x"],
  ["DB_PASSWORD=correcthorse", "correcthorse"],
  ["DB_PASSWORD_PROD=hunter2x", "hunter2x"],
  ["db_password=correcthorse", "correcthorse"],
  ["password: correcthorse", "correcthorse"],
  ['  "password": "correcthorse",', "correcthorse"],
  ['passphrase = "correct horse battery"', "horse"],
  ["const dbPassword = 'hunter2x';", "hunter2x"],
  ["login failed token=ab12cd34 user=7", "ab12cd34"],
  ["ran tool --password hunter2x --verbose", "hunter2x"],
  [`ran tool --token=${VALUE} go`, VALUE],
  [`Authorization: Bearer ${VALUE}`, VALUE],
  [`curl -H "Authorization: Bearer ${VALUE}"`, VALUE],
  ["Authorization: Bearer ab12cd34ef", "ab12cd34ef"],
  ["Authorization: Basic bWU6aHVudGVyMng=", "bWU6aHVudGVyMng"],
  [`postgres://me:${VALUE}@db.test/app`, VALUE],
  ["postgres://me:hunter2x@db.test/app", "hunter2x"],
  ["password: p@ss.word!", "p@ss"],
  ["password: 12_34567", "12_34567"],
  ["token: 200_000x", "200_000x"],
];

/** Names of a credential, each in the ways that settings files and code write it. */
const names: readonly string[] = [
  "api_key",
  "apiKey",
  "api-key",
  "apikey",
  "secret_key",
  "secretKey",
  "secret-key",
  "secretkey",
  "secret_keys",
  "aws_secret_access_key",
  "secretAccessKey",
  "secret_key_base",
  "stripeSecretKey",
  "access_key",
  "accessKey",
  "access_key_id",
  "accessKeyId",
  "private_key",
  "privateKey",
  "client_secret",
  "clientSecret",
  "auth_token",
  "authToken",
  "access-token",
  "refreshToken",
  "secret_value",
  "secretValue",
  "secretString",
  "tokenValue",
  "token_v2",
  "password_confirmation",
  "passwordConfirm",
  "db_password",
  "dbPwd",
  "pass_phrase",
  "passPhrase",
  "password_prod",
  "tokenLive",
  "password_old",
  "newPasswordRaw",
  "secretPlaintext",
  "encryption_key",
  "encryptionKey",
  "encryption-key",
  "signing_key",
  "signingKey",
  "jwt-signing-key",
  "master_key",
  "masterKey",
  "masterKeyV2",
  "signing_key_old",
  "db_pass",
  "dbPass",
  "db-pass",
];
/** Names that only say something about a credential. */
const about: readonly string[] = [
  "tokenId",
  "token_type",
  "secretName",
  "secretKeyRef",
  "secret_key_file",
  "access_key_age",
  "passwordField",
  "password_policy",
  "tokenLimit",
  "signingKeyId",
  "encryption_key_type",
  "dbPassCount",
  "bypass",
  "sortKey",
  "master",
  "db_passes",
];

function card(text: string): string {
  const result = {
    id: "c1",
    name: "shell",
    ok: true,
    content: { exitCode: 0, stdout: `${text}\n`, stderr: "" },
  };
  return renderToolResultCard(result as never);
}

describe("what a tool printed", () => {
  it.each(ordinary)("stays as it is: %s", (line) => {
    expect(redactToolOutputText(line)).toBe(line);
    expect(card(line)).toContain(`out: ${line.trim().replace(/\s+/gu, " ")}`);
  });

  it("stays as it is when the lines stand together", () => {
    const text = ordinary.join("\n");
    expect(redactToolOutputText(text)).toBe(text);
  });

  it.each(written)("hides the value in %s", (line, hidden) => {
    expect(redactToolOutputText(line)).toContain("[redacted]");
    expect(redactToolOutputText(line)).not.toContain(hidden);
    expect(card(line)).not.toContain(hidden);
    const among = `${ordinary.join("\n")}\nit isn't "done\n${line}\n${ordinary[8]}`;
    expect(redactToolOutputText(among)).not.toContain(hidden);
    const once = redactToolOutputText(line);
    expect(redactToolOutputText(once)).toBe(once);
  });

  it.each(names)("hides the value named %s in a settings file and in code", (name) => {
    for (const value of ["tr0ub4dor", VALUE]) {
      for (const line of [
        `${name}: ${value}`,
        `  ${name}: "${value}"`,
        `  "${name}": "${value}",`,
        `${name}=${value}`,
        `export ${name}='${value}'`,
        `const ${name} = "${value}";`,
      ]) {
        expect(redactToolOutputText(line), line).not.toContain(value);
        expect(card(line), line).not.toContain(value);
      }
    }
    for (const line of [
      `${name}: string;`,
      `${name} = settings.${name.replaceAll("-", "_")}`,
      `${name}: null,`,
    ])
      expect(redactToolOutputText(line)).toBe(line);
  });

  it.each(about)("leaves what is named %s as it is", (name) => {
    for (const line of [`${name}: tr0ub4dor`, `  "${name}": "tr0ub4dor",`])
      expect(redactToolOutputText(line)).toBe(line);
  });
});
