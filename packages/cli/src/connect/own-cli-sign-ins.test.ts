/** Sign-ins that belong to another company's program: Amazon Bedrock (`aws`), Google Antigravity (`agy`) and a Google account (`gcloud`). */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type AuthCommandIo, authCommand, loginCommand } from "../auth-command.js";
import { awsProfiles } from "./aws-profile.js";
import {
  OWN_CLI_SIGN_INS,
  type OwnCliRun,
  ownCliInTerminal,
  ownCliOfArgs,
  runOwnCli,
} from "./own-cli.js";
import { savedAwsProfile, withSavedAwsProfile } from "./saved-aws-profile.js";
import { OmegaConnectStore } from "./store.js";

const AWS_CONFIG = `
[default]
region = us-east-1
output = json

[profile work]
sso_session = corp
sso_account_id = 123456789012
sso_role_name = Developer
region = eu-west-1
s3 =
  sso_start_url = not-a-setting-of-the-profile

[profile deploy]
role_arn = arn:aws:iam::123456789012:role/deploy
source_profile = work

[profile loop]
role_arn = arn:aws:iam::123456789012:role/loop
source_profile = loop

[profile tool]
credential_process = /opt/bin/get-credentials

[sso-session corp]
sso_start_url = https://corp.example.test/start
`;
const AWS_CREDENTIALS = `[default]
aws_access_key_id = fixture-id
aws_secret_access_key = fixture-value
`;

let home: string;
let env: NodeJS.ProcessEnv;
beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "omega-own-cli-"));
  mkdirSync(path.join(home, ".aws"));
  mkdirSync(path.join(home, "bin"));
  writeFileSync(path.join(home, ".aws", "config"), AWS_CONFIG);
  writeFileSync(path.join(home, ".aws", "credentials"), AWS_CREDENTIALS);
  env = { HOME: home, OMEGA_HOME: path.join(home, ".omega"), PATH: path.join(home, "bin") };
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

function program(name: string, body: string): void {
  const file = path.join(home, "bin", name);
  writeFileSync(file, `#!/bin/sh\n${body}\n`);
  chmodSync(file, 0o755);
}

/** One command, with the answers of a person and of the other programs. */
function session(
  given: Partial<AuthCommandIo> & {
    readonly answers?: string[];
    readonly programs?: (line: string) => OwnCliRun;
  } = {},
) {
  const { answers, programs, ...rest } = given;
  let out = "";
  let err = "";
  const ran: string[] = [];
  const asked: string[] = [];
  const io: AuthCommandIo = {
    stdout: { write: (text) => ((out += text), true) },
    stderr: { write: (text) => ((err += text), true) },
    env,
    isTty: answers !== undefined,
    ...(answers !== undefined
      ? {
          prompt: async (question: string) => {
            asked.push(question);
            return answers.shift() ?? "";
          },
        }
      : {}),
    runOwnCli: async (command, args, { isShown }) => {
      const line = [command, ...args].join(" ");
      ran.push(isShown ? line : `(${line})`);
      return programs?.(line) ?? { code: null, isMissing: true };
    },
    fetch: async () => {
      throw new Error("no network in this test");
    },
    ...rest,
  };
  return { io, ran, asked, out: () => out, err: () => err };
}

/** As core says it (`AwsSignInError` in aws-credential-sources.ts). */
const signInIsOver = (): Error => Object.assign(new Error("ended"), { name: "AwsSignInError" });
const connectStore = () => new OmegaConnectStore({ dir: path.join(home, ".omega") });

describe("the name behind omega login", () => {
  it.each([
    [["bedrock"], "bedrock"],
    [["--profile", "agy", "AWS"], "bedrock"],
    [["--amazon-bedrock"], "bedrock"],
    [["--provider=agy"], "antigravity"],
    [["google-antigravity", "--yes"], "antigravity"],
    [["openai", "bedrock"], undefined],
    [["openai", "--key", "bedrock"], undefined],
    [[], undefined],
  ])("%j is %s", (args, name) => {
    expect(ownCliOfArgs(args)).toBe(name);
  });
});

it("a screen that keeps its terminal names the command for each", () => {
  for (const { name } of OWN_CLI_SIGN_INS)
    expect(ownCliInTerminal(name)).toContain(`\`omega login ${name}\``);
});

describe("omega login bedrock", () => {
  it("reads the profiles and where each gets its credentials", async () => {
    expect(await awsProfiles(env)).toEqual([
      { name: "default", how: "access keys" },
      { name: "work", how: "SSO", ssoProfile: "work" },
      { name: "deploy", how: "a role, with SSO", ssoProfile: "work" },
      { name: "loop", how: "a role" },
      { name: "tool", how: "a program of yours" },
    ]);
  });

  it("asks which profile, saves its name alone, and a request to Bedrock uses it", async () => {
    const person = session({ answers: ["1"] });
    expect(await loginCommand(["bedrock"], person.io)).toBe(0);
    expect(person.out()).toContain("2) work (SSO)");
    expect(person.ran).toEqual([]); // its keys work, so nobody signs in
    const file = path.join(home, ".omega", "aws-profile.json");
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ profile: "default" });
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(existsSync(connectStore().file)).toBe(false);
    expect(withSavedAwsProfile(env)).toEqual({ ...env, AWS_PROFILE: "default" });
    expect(`${person.out()}${person.err()}`).not.toContain("fixture-value");
  });

  it("signs in to the SSO that a role builds on, and checks the profile again", async () => {
    let isSignedIn = false;
    const person = session({
      answers: [],
      programs: () => ((isSignedIn = true), { code: 0 }),
      checkAwsProfile: async (profile) => {
        expect(profile).toBe("deploy");
        if (!isSignedIn) throw signInIsOver();
      },
    });
    expect(
      await loginCommand(["bedrock", "--profile", "deploy", "--region=us-west-2"], person.io),
    ).toBe(0);
    expect(person.ran).toEqual(["aws sso login --profile work"]);
    expect(savedAwsProfile(env)).toEqual({ profile: "deploy", region: "us-west-2" });
    expect(withSavedAwsProfile(env)).toMatchObject({
      AWS_PROFILE: "deploy",
      AWS_REGION: "us-west-2",
    });
    expect(person.out()).toContain("aws sso login --profile work"); // how it goes on once the session ends
  });

  it("shows no command with a name in it that a shell would read as something else", async () => {
    const name = "x`touch y`";
    writeFileSync(
      path.join(home, ".aws", "config"),
      `[profile ${name}]\nsso_start_url = https://x.test\n`,
    );
    const script = session({
      checkAwsProfile: async () => {
        throw signInIsOver();
      },
    });
    expect(await loginCommand(["bedrock", "--profile", name], script.io)).toBe(1);
    expect(script.err()).toContain("run `aws sso login --profile PROFILE`");
  });

  it("shows a code instead of a browser over SSH", async () => {
    env = { ...env, SSH_CONNECTION: "1" };
    const person = session({
      answers: [],
      programs: () => ({ code: 1 }),
      checkAwsProfile: async () => {
        throw signInIsOver();
      },
    });
    expect(await loginCommand(["bedrock", "--profile", "work"], person.io)).toBe(1);
    expect(person.ran).toEqual(["aws sso login --profile work --use-device-code"]);
    expect(person.err()).toContain("did not finish");
  });

  it.each([
    ["the AWS CLI is missing", { answers: [] }, "there is no `aws` here"],
    ["nobody can answer", {}, "run `aws sso login --profile work` in a terminal"],
    [
      "the sign-in changed nothing",
      { answers: [], programs: () => ({ code: 0 }) },
      "gives no credentials: ended",
    ],
  ])("stores nothing when %s", async (_, given, said) => {
    const person = session({
      ...given,
      checkAwsProfile: async () => {
        throw signInIsOver();
      },
    });
    expect(await loginCommand(["bedrock", "--profile", "work"], person.io)).toBe(1);
    expect(person.err()).toContain(said);
    expect(savedAwsProfile(env)).toBeUndefined();
  });

  it.each([
    [["--profile", "nobody"], 1, 'no AWS profile "nobody"'],
    [["--profile", "default", "--region", "../x"], 2, "--region needs the name"],
    [["--profile", "default", "--default"], 2, "name its model too"],
    [["--api-key"], 2, "AWS_BEARER_TOKEN_BEDROCK"],
    [["--unheard-of"], 2, "Unknown option"],
    [[], 1, "Name one"],
  ])("refuses %j", async (args, code, said) => {
    const script = session();
    expect(await loginCommand(["bedrock", ...args], script.io)).toBe(code);
    expect(script.err()).toContain(said);
    expect(savedAwsProfile(env)).toBeUndefined();
  });

  it("the environment comes before the saved profile, and the sign-in says so", async () => {
    env = { ...env, AWS_ACCESS_KEY_ID: "fixture-id", AWS_SECRET_ACCESS_KEY: "fixture-value" };
    const script = session();
    expect(await loginCommand(["bedrock", "--profile", "default"], script.io)).toBe(0);
    expect(script.err()).toContain("AWS_ACCESS_KEY_ID is set in the environment");
    expect(withSavedAwsProfile(env)).toBe(env);
    const own = { ...env, AWS_ACCESS_KEY_ID: "", AWS_PROFILE: "tool", AWS_REGION: "eu-west-1" };
    expect(withSavedAwsProfile(own)).toBe(own);
  });

  it("a file that somebody else wrote chooses no profile", () => {
    mkdirSync(path.join(home, ".omega"));
    const file = path.join(home, ".omega", "aws-profile.json");
    for (const text of ["{", "null", '{"profile":7}', '{"profile":"a\\n[b]"}']) {
      writeFileSync(file, text);
      expect(savedAwsProfile(env), text).toBeUndefined();
    }
  });

  it("becomes the default with its model, is in the status, and a sign-out forgets both", async () => {
    const connected: unknown[] = [];
    const script = session({ onConnected: (backend) => connected.push(backend) });
    const model = "amazon.nova-lite-v1:0";
    expect(
      await loginCommand(
        ["bedrock", "--profile", "default", "--model", model, "--default"],
        script.io,
      ),
    ).toBe(0);
    const config = path.join(home, ".omega", "config.json");
    expect(JSON.parse(readFileSync(config, "utf8"))).toMatchObject({ backend: "bedrock", model });
    expect(connected).toEqual(["bedrock"]);
    const status = session();
    await authCommand(["status"], status.io);
    expect(status.out()).toContain('bedrock: AWS profile "default"');
    const leaving = session();
    expect(await authCommand(["logout", "bedrock"], leaving.io)).toBe(0);
    expect(leaving.out()).toContain("forgot the AWS profile");
    expect(savedAwsProfile(env)).toBeUndefined();
    expect(readFileSync(config, "utf8")).not.toContain("bedrock");
    expect(await authCommand(["logout", "bedrock"], leaving.io)).toBe(0);
    expect(leaving.out()).toContain("nothing changed");
  });

  it("a sign-out of everything forgets the profile too, but not one that is refused", async () => {
    expect(await loginCommand(["bedrock", "--profile", "default"], session().io)).toBe(0);
    expect(await authCommand(["logout", "--all", "--unheard-of"], session().io)).toBe(2);
    expect(savedAwsProfile(env)).toEqual({ profile: "default" });
    const leaving = session();
    expect(await authCommand(["logout", "--all", "--yes"], leaving.io)).toBe(0);
    expect(leaving.err()).toContain("forgot the AWS profile");
    expect(savedAwsProfile(env)).toBeUndefined();
  });

  it("is in the list of account sign-ins", async () => {
    const person = session({ answers: ["4", "bedrock", "1"] });
    expect(await loginCommand([], person.io)).toBe(0);
    expect(person.out()).toMatch(/\d+\) Amazon Bedrock, with an AWS profile or SSO \(bedrock\)/u);
    const number = /(\d+)\) Google Antigravity/u.exec(person.out())![1]!;
    expect(person.asked[1]).toBe(`Choose provider [1-${number}] or name: `);
    const other = session({ answers: ["4", number], programs: () => ({ code: 0 }) });
    expect(await loginCommand([], other.io)).toBe(0);
    expect(other.out()).toContain("Already signed in to Google Antigravity");
  });
});

describe("omega login antigravity", () => {
  it("signs in with the program itself, and stores nothing", async () => {
    let isSignedIn = false;
    const person = session({
      answers: [],
      programs: (line) => {
        if (line === "agy login") isSignedIn = true;
        return { code: isSignedIn ? 0 : 1 };
      },
    });
    expect(await loginCommand(["antigravity"], person.io)).toBe(0);
    expect(person.ran).toEqual(["(agy login --status)", "agy login", "(agy login --status)"]);
    expect(person.out()).toContain("Signed in to Google Antigravity");
    expect(existsSync(path.join(home, ".omega", "connect.json"))).toBe(false);
  });

  it("does not sign in again, and says when a sign-in did not work", async () => {
    const there = session({ programs: () => ({ code: 0 }) });
    expect(await authCommand(["login", "--antigravity"], there.io)).toBe(0);
    expect(there.ran).toEqual(["(agy login --status)"]);
    const failing = session({ answers: [], programs: () => ({ code: 1 }) });
    expect(await loginCommand(["antigravity", "--headless"], failing.io)).toBe(1);
    expect(failing.ran[1]).toBe("agy login --no-browser");
    expect(failing.err()).toContain("still not signed in");
    const script = session({ programs: () => ({ code: 1 }) });
    expect(await loginCommand(["antigravity"], script.io)).toBe(1);
    expect(script.ran).toHaveLength(1);
    expect(script.err()).toContain("agy login --no-browser");
  });

  it("without the program a script is told how to get it", async () => {
    const script = session();
    expect(await loginCommand(["antigravity"], script.io)).toBe(1);
    expect(script.err()).toContain("is not installed here");
    expect(script.err()).toContain("https://antigravity.google/docs/install");
  });

  it("without the program a person can go on with a Google account or a key", async () => {
    const person = session({ answers: [""] });
    expect(await loginCommand(["antigravity"], person.io)).toBe(1);
    expect(person.asked).toEqual(["Choose [1-2]: "]);
    expect(person.out()).toContain("Nothing changed.");
    const account = session({ answers: ["1"] });
    expect(await loginCommand(["antigravity"], account.io)).toBe(1);
    expect(account.err()).toContain("`gcloud`) is not installed here");
  });

  it("starts the real program, and knows when there is none", async () => {
    if (process.platform === "win32") return;
    const quiet = { env, isShown: false };
    expect(await runOwnCli("agy", ["login", "--status"], quiet)).toEqual({
      code: null,
      isMissing: true,
    });
    program("agy", '[ "$1 $2" = "login --status" ] && exit 3');
    expect(await runOwnCli("agy", ["login", "--status"], quiet)).toEqual({ code: 3 });
  });
});

describe("omega login google --oauth without an OAuth client ID", () => {
  const ADC = {
    type: "authorized_user",
    client_id: "c",
    client_secret: "fixture",
    refresh_token: "fixture-refresh",
  };
  const signIn = (person: ReturnType<typeof session>) =>
    authCommand(["login", "--google", "--oauth"], { ...person.io, store: connectStore() });

  it("a Google account signs in through the Google Cloud CLI, and no variable is needed", async () => {
    program("gcloud", "exit 0");
    const adc = path.join(home, ".config", "gcloud", "application_default_credentials.json");
    const google = {
      fetch: async () => Response.json({ access_token: "fixture-access", expires_in: 3600 }),
      execGcloud: async () => "fixture-project",
    };
    const person = session({
      ...google,
      answers: ["1"],
      programs: () => {
        mkdirSync(path.dirname(adc), { recursive: true });
        writeFileSync(adc, JSON.stringify(ADC));
        return { code: 0 };
      },
    });
    expect(await signIn(person)).toBe(0);
    expect(person.ran).toEqual(["gcloud auth application-default login"]);
    const { credentials } = await connectStore().load();
    expect(credentials.vertex).toMatchObject({
      authMode: "oauth",
      meta: { projectId: "fixture-project" },
    });
    expect(credentials.google).toBeUndefined();
    const again = session({ ...google, answers: ["1"] });
    expect(await signIn(again)).toBe(0);
    expect(again.ran).toEqual([]); // the account is there already
  });

  it("stores nothing when that sign-in is given up", async () => {
    program("gcloud", "exit 0");
    const person = session({ answers: ["1"], programs: () => ({ code: 1 }) });
    expect(await signIn(person)).toBe(1);
    expect(person.err()).toContain("nothing was stored");
    expect((await connectStore().load()).credentials).toEqual({});
  });

  it("the key is the other way, and the only one without the Google Cloud CLI", async () => {
    const key = ["AIza", "FakeGoogleKey", "1234567890"].join("");
    const fetch = async () => Response.json({ models: [] });
    const without = session({ answers: [key], fetch });
    expect(await signIn(without)).toBe(0);
    expect(without.asked).toEqual(["Paste your google API key (input hidden): "]);
    program("gcloud", "exit 0");
    const person = session({ answers: ["2", key], fetch });
    expect(await signIn(person)).toBe(0);
    expect(person.ran).toEqual([]);
    expect((await connectStore().load()).credentials.google?.authMode).toBe("apiKey");
  });

  it("a script is told both ways", async () => {
    const script = session();
    const args = ["login", "--google", "--oauth", "--accept-subscription-terms"];
    expect(await authCommand(args, script.io)).toBe(2);
    expect(script.err()).toContain("omega login vertex --oauth");
    expect(script.err()).toContain("omega login google --api-key");
  });
});
