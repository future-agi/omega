/**
 * `omega login bedrock` and `omega login --provider bedrock` with profiles of IAM Identity Center (SSO) and with roles, from the
 * AWS files to the signed request of a chat. A server on this computer answers for AWS: nothing in Omega is replaced by a fake.
 */
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { hasExplicitLoginProviderFlag, multiProviderLoginCommand } from "../auth/index.js";
import { type AuthCommandIo, loginCommand } from "../auth-command.js";
import { gatewayLoginCommand, shouldRouteToGatewayLogin } from "../gateway-cli-commands.js";
import { coreRouteProvider } from "../run-spec-file.js";
import { savedAwsProfile } from "./saved-aws-profile.js";

/** What must stay where it is. Each has its own words, so that a find says which one got out. */
const SECRET = {
  accessToken: "leak-sso-access",
  renewedToken: "leak-sso-renewed",
  refreshToken: "leak-sso-refresh",
  clientSecret: "leak-sso-client",
  ssoKey: "leak-sso-key",
  ssoSession: "leak-sso-session",
  roleKey: "leak-role-key",
  roleSession: "leak-role-session",
  processKey: "leak-process-key",
  typedKey: "leak-typed-key",
};
const HOUR = 3_600_000;

interface Asked {
  readonly path: string;
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  readonly body: string;
}
let server: Server;
let address: string;
let asked: Asked[] = [];
let isRoleRefused = false;
const xml = (fields: Record<string, string>): string =>
  Object.entries(fields)
    .map(([name, value]) => `<${name}>${value}</${name}>`)
    .join("");

beforeAll(async () => {
  server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk: Buffer) => (body += chunk.toString()));
    request.on("end", () => {
      const at = request.url ?? "";
      asked.push({ path: at, headers: request.headers, body });
      const later = Date.now() + HOUR;
      if (at.startsWith("/federation/credentials")) {
        const token = request.headers["x-amz-sso_bearer_token"];
        const isKnown = token === SECRET.accessToken || token === SECRET.renewedToken;
        response.statusCode = !isKnown ? 401 : isRoleRefused ? 403 : 200;
        response.end(
          JSON.stringify({
            roleCredentials: {
              accessKeyId: "id-of-sso",
              secretAccessKey: SECRET.ssoKey,
              sessionToken: SECRET.ssoSession,
              expiration: later,
            },
          }),
        );
      } else if (at === "/token") {
        response.end(JSON.stringify({ accessToken: SECRET.renewedToken, expiresIn: 3600 }));
      } else if (at === "/") {
        response.end(
          `<r>${xml({ AccessKeyId: "id-of-role", SecretAccessKey: SECRET.roleKey, SessionToken: SECRET.roleSession, Expiration: new Date(later).toISOString() })}</r>`,
        );
      } else {
        response.statusCode = 400; // the model: what it was asked with is enough
        response.end("{}");
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  address = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
});

let home: string;
let env: NodeJS.ProcessEnv;
const cacheFile = (): string =>
  path.join(
    home,
    ".aws",
    "sso",
    "cache",
    `${createHash("sha1").update("corp").digest("hex")}.json`,
  );
/** What `aws sso login` leaves behind. */
function signedIn(forMs: number, canRenew = false): void {
  mkdirSync(path.dirname(cacheFile()), { recursive: true });
  writeFileSync(
    cacheFile(),
    JSON.stringify({
      accessToken: SECRET.accessToken,
      expiresAt: new Date(Date.now() + forMs).toISOString(),
      ...(canRenew
        ? {
            clientId: "client",
            clientSecret: SECRET.clientSecret,
            refreshToken: SECRET.refreshToken,
          }
        : {}),
    }),
  );
}

beforeEach(() => {
  asked = [];
  isRoleRefused = false;
  home = mkdtempSync(path.join(tmpdir(), "omega-bedrock-sso-"));
  mkdirSync(path.join(home, ".aws"));
  const printed = JSON.stringify({
    Version: 1,
    AccessKeyId: "id-of-process",
    SecretAccessKey: SECRET.processKey,
  });
  writeFileSync(path.join(home, "keys.json"), printed);
  writeFileSync(
    path.join(home, ".aws", "config"),
    `[profile work]
sso_session = corp
sso_account_id = 111122223333
sso_role_name = Developer
region = eu-west-1
[profile deploy]
role_arn = arn:aws:iam::111122223333:role/deploy
source_profile = work
region = eu-central-1
[profile tool]
credential_process = cat "${path.join(home, "keys.json")}"
region = us-west-2
[sso-session corp]
sso_start_url = https://corp.example.test/start
sso_region = eu-west-1
`,
  );
  env = {
    HOME: home,
    OMEGA_HOME: path.join(home, ".omega"),
    PATH: process.env.PATH,
    AWS_ENDPOINT_URL: address,
  };
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

/** `omega login <args>` with the command that the program picks for these words (cli-fast-dispatch.ts). */
async function login(args: readonly string[], person?: { readonly aws: () => number }) {
  let said = "";
  const ran: string[] = [];
  const write = (text: string): boolean => ((said += text), true);
  const own = { stdout: { write }, stderr: { write }, env, isTty: person !== undefined };
  const fetchImpl: typeof fetch = async () => {
    throw new Error("only AWS is asked here");
  };
  const io: AuthCommandIo = {
    ...own,
    fetch: fetchImpl,
    ...(person !== undefined ? { prompt: async () => "" } : {}),
    runOwnCli: async (command, words) => {
      ran.push([command, ...words].join(" "));
      return { code: person?.aws() ?? 1 };
    },
  };
  const code = hasExplicitLoginProviderFlag(args)
    ? await multiProviderLoginCommand(args, { ...own, fetchImpl })
    : shouldRouteToGatewayLogin(args, env)
      ? await gatewayLoginCommand(args, { ...own, fetchImpl })
      : await loginCommand(args, io);
  return { code, said, ran };
}
/** Every secret that stands in what was said, or in a file that Omega keeps. */
function leaks(said: string): string[] {
  const omega = env.OMEGA_HOME!;
  const files = existsSync(omega)
    ? readdirSync(omega, { recursive: true, encoding: "utf8" })
        .map((name) => path.join(omega, name))
        .filter((file) => statSync(file).isFile())
    : [];
  const texts = [
    ["what was said", said],
    ...files.map((file) => [file, readFileSync(file, "utf8")]),
  ];
  return texts.flatMap(([where, text]) =>
    Object.values(SECRET)
      .filter((secret) => text!.includes(secret))
      .map((secret) => `${secret} in ${where}`),
  );
}
/** One request of a chat or a run to a model on Bedrock, as the server got it. */
async function requestOfChat(): Promise<Asked> {
  const route = coreRouteProvider("bedrock", "amazon.nova-lite-v1:0", env, { maxRetries: 0 });
  if (!("provider" in route)) throw new Error(route.reason);
  const request = { messages: [{ role: "user", content: "hi" }], tools: [] };
  const said = await route.provider.generate(request as never).then(
    () => "",
    (error: unknown) => String(error),
  );
  expect(leaks(said)).toEqual([]);
  return asked.at(-1)!;
}

const FORMS = [
  ["bedrock"],
  ["--provider", "bedrock"],
  ["--provider=bedrock"],
  ["--provider", "aws"],
  ["--vendor", "amazon-bedrock"],
];

describe("a profile of IAM Identity Center", () => {
  it.each(FORMS.map((form) => [form]))(
    "omega login %j saves its name, and a chat signs with its credentials",
    async (form) => {
      signedIn(HOUR);
      const { code, said, ran } = await login([...form, "--profile", "work"]);
      expect([code, ran]).toEqual([0, []]);
      expect(said).toContain('uses your AWS profile "work"');
      expect(savedAwsProfile(env)).toEqual({ profile: "work" });
      const { path: at, headers } = await requestOfChat();
      expect(at).toContain("/model/amazon.nova-lite-v1");
      expect(headers.authorization).toMatch(/Credential=id-of-sso\/\d+\/eu-west-1\/bedrock\//u);
      expect(headers["x-amz-security-token"]).toBe(SECRET.ssoSession);
      expect(leaks(said)).toEqual([]);
    },
  );

  it("renews a sign-in that is about to end, without the AWS CLI", async () => {
    signedIn(60_000, true);
    const { code, said, ran } = await login(["--provider", "bedrock", "--profile", "work"]);
    expect([code, ran]).toEqual([0, []]);
    expect(asked.map((one) => one.path.split("?")[0])).toEqual([
      "/token",
      "/federation/credentials",
    ]);
    expect(asked[1]!.headers["x-amz-sso_bearer_token"]).toBe(SECRET.renewedToken);
    expect(JSON.parse(readFileSync(cacheFile(), "utf8"))).toMatchObject({
      accessToken: SECRET.renewedToken,
    });
    if (process.platform !== "win32") expect(statSync(cacheFile()).mode & 0o777).toBe(0o600);
    expect(leaks(said)).toEqual([]);
  });

  it("a script whose sign-in is over is told the command, and nothing is stored or sent", async () => {
    signedIn(-1_000);
    const { code, said, ran } = await login(["--provider", "bedrock", "--profile", "deploy"]);
    expect([code, ran, asked]).toEqual([1, [], []]);
    expect(said).toContain("aws sso login --profile work");
    expect(savedAwsProfile(env)).toBeUndefined();
    expect(leaks(said)).toEqual([]);
  });

  it("a person signs in on the way, with the profile that the role builds on", async () => {
    const aws = (): number => (signedIn(HOUR), 0);
    const { code, said, ran } = await login(
      ["--provider", "bedrock", "--profile", "deploy", "--device"],
      { aws },
    );
    expect([code, ran]).toEqual([0, ["aws sso login --profile work --use-device-code"]]);
    expect(savedAwsProfile(env)).toEqual({ profile: "deploy" });
    expect(leaks(said)).toEqual([]);
  });

  it("does not sign in again for a role that the account refuses", async () => {
    signedIn(HOUR);
    isRoleRefused = true;
    const { code, said, ran } = await login(["bedrock", "--profile", "work"], { aws: () => 0 });
    expect([code, ran]).toEqual([1, []]);
    expect(said).toMatch(/403.*sso_role_name/su);
    expect(savedAwsProfile(env)).toBeUndefined();
    expect(leaks(said)).toEqual([]);
  });
});

it("a role is assumed with the credentials of the sign-in, and a chat signs with those of the role", async () => {
  signedIn(HOUR);
  const { code, said } = await login(["--provider", "bedrock", "--profile", "deploy"]);
  expect(code).toBe(0);
  const assume = asked.find((one) => one.path === "/")!;
  expect(assume.headers.authorization).toContain("Credential=id-of-sso/");
  expect(new URLSearchParams(assume.body).get("RoleArn")).toBe(
    "arn:aws:iam::111122223333:role/deploy",
  );
  const { headers } = await requestOfChat();
  expect(headers.authorization).toMatch(/Credential=id-of-role\/\d+\/eu-central-1\/bedrock\//u);
  expect(headers["x-amz-security-token"]).toBe(SECRET.roleSession);
  expect(leaks(said)).toEqual([]);
  // The keys sign and never travel, and the token of the sign-in goes to the portal alone.
  const sent = asked.map(({ path: at, headers: own, body }) => ({
    at,
    text: JSON.stringify([at, own, body]),
  }));
  expect(
    sent.filter(({ text }) => text.includes(SECRET.ssoKey) || text.includes(SECRET.roleKey)),
  ).toEqual([]);
  expect(
    sent.filter(
      ({ at, text }) => text.includes(SECRET.accessToken) && !at.startsWith("/federation/"),
    ),
  ).toEqual([]);
});

it.skipIf(process.platform === "win32")(
  "a program of the person's gives the credentials",
  async () => {
    const { code, said } = await login(["--provider", "bedrock", "--profile", "tool"]);
    expect(code).toBe(0);
    expect((await requestOfChat()).headers.authorization).toMatch(
      /Credential=id-of-process\/\d+\/us-west-2\//u,
    );
    expect(leaks(said)).toEqual([]);
  },
);

describe("what is refused, with nothing stored or sent", () => {
  it.each([
    [
      "a key",
      ["--provider", "bedrock", "--api-key", SECRET.typedKey],
      /stores no Bedrock API key/u,
    ],
    [
      "a key with =",
      ["--provider=bedrock", `--key=${SECRET.typedKey}`],
      /stores no Bedrock API key/u,
    ],
    ["a token", ["bedrock", "--token", SECRET.typedKey], /stores no Bedrock API key/u],
    [
      "a key in front of the name",
      ["--api-key", SECRET.typedKey, "bedrock"],
      /stores no Bedrock API key/u,
    ],
    [
      "the address of a gateway",
      ["bedrock", "--profile", "work", "--gateway-url", "https://gateway.example.test"],
      /Unknown option for bedrock/u,
    ],
    [
      "another provider behind it",
      ["--provider", "bedrock", "--vendor", "openai"],
      /Two providers are named, bedrock and openai/u,
    ],
    [
      "another provider in front",
      ["--vendor", "openai", "--provider", "bedrock"],
      /Two providers are named, openai and bedrock/u,
    ],
    [
      "another name in front",
      ["openai", "--provider", "bedrock"],
      /Two providers are named, openai and bedrock/u,
    ],
    [
      "a word that is no provider",
      ["--vendor", SECRET.typedKey, "--provider", "bedrock"],
      /Two providers are named, another provider and bedrock/u,
    ],
    [
      "a profile that is not there",
      ["--provider", "bedrock", "--profile", "nope"],
      /no AWS profile "nope"/u,
    ],
  ])("%s", async (_what, args, words) => {
    signedIn(HOUR);
    const { code, said, ran } = await login(args);
    expect(code).not.toBe(0);
    expect(said).toMatch(words);
    expect([ran, asked, savedAwsProfile(env), leaks(said)]).toEqual([[], [], undefined, []]);
  });
});

it("every other name behind --provider stays with the keyring", () => {
  for (const args of [
    ["--provider", "openai"],
    ["--provider=custom"],
    ["--provider="],
    ["--provider", "bedrok"],
    ["--provider", "openai", "--vendor", "bedrock"],
  ])
    expect([args, hasExplicitLoginProviderFlag(args)]).toEqual([args, true]);
  for (const args of [
    ["--provider"],
    ["--provider", "--device"],
    ["bedrock"],
    ["--provider", "agy"],
  ])
    expect([args, hasExplicitLoginProviderFlag(args)]).toEqual([args, false]);
  // A key that is typed without a name goes to the gateway as before.
  expect(shouldRouteToGatewayLogin(["--api-key", "sk-example"], {})).toBe(true);
  expect(shouldRouteToGatewayLogin(["--device"], {})).toBe(true);
});
