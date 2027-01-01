/** The AWS credential chain past static keys: IAM Identity Center, assumed roles, web identity, credential_process, renewal and endpoints. */
import { createHash } from "node:crypto";
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
  mkdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  createAwsCredentialProvider,
  resolveAwsCredentials,
  resolveAwsEndpoint,
  type AwsEnvironmentOptions,
} from "./aws-credentials.js";
import { createBedrockEmbedder } from "./bedrock-embedder.js";
import { createBedrockProvider } from "./bedrock-provider.js";
import type { ModelRequest } from "./types.js";

const HOME = "/home/omega",
  CONFIG = `${HOME}/.aws/config`,
  CREDENTIALS = `${HOME}/.aws/credentials`;
const NOW = new Date("2026-12-29T12:00:00Z");
const cacheFile = (key: string): string =>
  `${HOME}/.aws/sso/cache/${createHash("sha1").update(key).digest("hex")}.json`;
const at = (minutes: number): string => new Date(NOW.getTime() + minutes * 60_000).toISOString();

interface Asked {
  readonly url: string;
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly body: string;
}

/** A disk and a network of its own: nothing here reads the real home directory or leaves the process. */
function world(
  disk: Record<string, string>,
  answer: (asked: Asked) => Response | Promise<Response> = () => new Response("", { status: 500 }),
) {
  const asked: Asked[] = [];
  const options = {
    env: { HOME },
    now: () => NOW,
    readFile: async (path: string) => disk[path],
    writeFile: async (path: string, text: string) => {
      disk[path] = text;
    },
    fetch: (async (url: string, init: RequestInit = {}) => {
      const one = {
        url: String(url),
        method: init.method ?? "GET",
        headers: { ...(init.headers as Record<string, string>) },
        body: String(init.body ?? ""),
      };
      asked.push(one);
      return answer(one);
    }) as typeof fetch,
  } satisfies AwsEnvironmentOptions;
  return { asked, disk, options };
}

const sts = (id: string, minutes = 60): Response =>
  new Response(
    `<AssumeRoleResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/"><AssumeRoleResult><Credentials><AccessKeyId>${id}</AccessKeyId>` +
      `<SecretAccessKey>${id}-secret</SecretAccessKey><SessionToken>${id}-token</SessionToken><Expiration>${at(minutes)}</Expiration>` +
      "</Credentials></AssumeRoleResult></AssumeRoleResponse>",
  );
const portal = (id: string, minutes = 60): Response =>
  Response.json({
    roleCredentials: {
      accessKeyId: id,
      secretAccessKey: `${id}-secret`,
      sessionToken: `${id}-token`,
      expiration: Date.parse(at(minutes)),
    },
  });

const SSO =
  "[profile corp]\nsso_session = company\nsso_account_id = 111122223333\nsso_role_name = Builder\nregion = eu-west-1\n" +
  "[sso-session company]\nsso_start_url = https://company.awsapps.com/start\nsso_region = us-west-2\nsso_registration_scopes = sso:account:access\n";
const signIn = (minutes: number, more: object = {}): string =>
  JSON.stringify({ accessToken: "sso-access", expiresAt: at(minutes), ...more });
const renewable = {
  clientId: "client",
  clientSecret: "client-secret",
  refreshToken: "refresh-1",
  region: "us-west-2",
};

describe("IAM Identity Center", () => {
  it("exchanges the sign-in of the AWS CLI for the credentials of the profile's role", async () => {
    const { asked, options } = world({ [CONFIG]: SSO, [cacheFile("company")]: signIn(120) }, () =>
      portal("ASIASSO"),
    );
    expect(await resolveAwsCredentials({ ...options, profile: "corp" })).toEqual({
      accessKeyId: "ASIASSO",
      secretAccessKey: "ASIASSO-secret",
      sessionToken: "ASIASSO-token",
      expiration: new Date(at(60)),
      source: "profile corp (IAM Identity Center)",
    });
    expect(asked).toHaveLength(1);
    expect(asked[0]!.url).toBe(
      "https://portal.sso.us-west-2.amazonaws.com/federation/credentials?account_id=111122223333&role_name=Builder",
    );
    expect(asked[0]!.headers["x-amz-sso_bearer_token"]).toBe("sso-access");
  });

  it("reads a profile that holds the sign-in settings itself, and the time format of AWS CLI version 1", async () => {
    const legacy =
      "[default]\nsso_start_url = https://old.awsapps.com/start\nsso_region = us-east-1\nsso_account_id = 1\nsso_role_name = R\n";
    const saved = JSON.stringify({ accessToken: "old", expiresAt: "2026-12-29T14:00:00UTC" });
    const { options } = world(
      { [CONFIG]: legacy, [cacheFile("https://old.awsapps.com/start")]: saved },
      () => portal("ASIAOLD"),
    );
    expect((await resolveAwsCredentials(options)).accessKeyId).toBe("ASIAOLD");
  });

  it.each([
    ["was not found", {}, () => portal("X")],
    ["has expired", { [cacheFile("company")]: signIn(-1) }, () => portal("X")],
    ["cannot be read", { [cacheFile("company")]: "{ half" }, () => portal("X")],
    [
      "is no longer valid",
      { [cacheFile("company")]: signIn(120) },
      () => new Response("", { status: 401 }),
    ],
  ])("says how to sign in when the sign-in %s", async (state, cache, answer) => {
    const { options } = world({ [CONFIG]: SSO, ...cache }, answer);
    await expect(resolveAwsCredentials({ ...options, profile: "corp" })).rejects.toThrow(
      `"corp" ${state}. Sign in with: aws sso login --profile corp`,
    );
  });

  it("renews a sign-in that is about to end, once for calls at the same time, and saves it for the AWS CLI", async () => {
    const { asked, disk, options } = world(
      { [CONFIG]: SSO, [cacheFile("company")]: signIn(2, renewable) },
      async (one) => {
        if (!one.url.includes("oidc")) return portal("ASIANEW");
        await new Promise((resolve) => setTimeout(resolve, 20));
        return Response.json({
          accessToken: "sso-renewed",
          expiresIn: 3600,
          refreshToken: "refresh-2",
        });
      },
    );
    await Promise.all([1, 2].map(() => resolveAwsCredentials({ ...options, profile: "corp" })));
    const renewals = asked.filter(
      ({ url }) => url === "https://oidc.us-west-2.amazonaws.com/token",
    );
    expect(renewals).toHaveLength(1);
    expect(JSON.parse(renewals[0]!.body)).toEqual({
      clientId: "client",
      clientSecret: "client-secret",
      grantType: "refresh_token",
      refreshToken: "refresh-1",
    });
    expect(
      asked
        .filter(({ url }) => url.includes("portal"))
        .map(({ headers }) => headers["x-amz-sso_bearer_token"]),
    ).toEqual(["sso-renewed", "sso-renewed"]);
    expect(JSON.parse(disk[cacheFile("company")]!)).toEqual({
      ...renewable,
      accessToken: "sso-renewed",
      expiresAt: at(60),
      refreshToken: "refresh-2",
    });
  });

  it("uses a sign-in that still lasts when it cannot be renewed, and asks to sign in once it has ended", async () => {
    const refuse = (one: Asked) =>
      one.url.includes("oidc")
        ? Response.json({ error: "invalid_grant" }, { status: 400 })
        : portal("ASIALAST");
    const lasts = world({ [CONFIG]: SSO, [cacheFile("company")]: signIn(2, renewable) }, refuse);
    expect((await resolveAwsCredentials({ ...lasts.options, profile: "corp" })).accessKeyId).toBe(
      "ASIALAST",
    );
    const over = world({ [CONFIG]: SSO, [cacheFile("company")]: signIn(-2, renewable) }, refuse);
    await expect(resolveAwsCredentials({ ...over.options, profile: "corp" })).rejects.toThrow(
      /has expired\. Sign in with: aws sso login/,
    );
  });

  it("names the settings a profile lacks", async () => {
    const { options } = world({ [CONFIG]: SSO.replace("sso_role_name = Builder\n", "") });
    await expect(resolveAwsCredentials({ ...options, profile: "corp" })).rejects.toThrow(
      /lacks sso_role_name\. Run: aws configure sso/,
    );
  });
});

describe("assumed roles", () => {
  const base = "[base]\naws_access_key_id = AKIDBASE\naws_secret_access_key = base-secret\n";
  const role =
    "[profile work]\nrole_arn = arn:aws:iam::1:role/work\nsource_profile = base\nregion = eu-west-1\nexternal_id = ext\nrole_session_name = me\nduration_seconds = 1800\n";

  it("asks STS of the profile's region, signed with the source profile", async () => {
    const { asked, options } = world({ [CONFIG]: role, [CREDENTIALS]: base }, () =>
      sts("ASIAROLE"),
    );
    expect(await resolveAwsCredentials({ ...options, profile: "work" })).toMatchObject({
      accessKeyId: "ASIAROLE",
      sessionToken: "ASIAROLE-token",
      expiration: new Date(at(60)),
      source: "profile work (assumed role)",
    });
    expect(asked[0]!.url).toBe("https://sts.eu-west-1.amazonaws.com/");
    expect(Object.fromEntries(new URLSearchParams(asked[0]!.body))).toEqual({
      Action: "AssumeRole",
      Version: "2011-06-15",
      RoleArn: "arn:aws:iam::1:role/work",
      RoleSessionName: "me",
      ExternalId: "ext",
      DurationSeconds: "1800",
    });
    expect(asked[0]!.headers.authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIDBASE\/20261229\/eu-west-1\/sts\/aws4_request/u,
    );
  });

  it("takes the role also when the profile has keys, as the AWS CLI does, and lets a profile be its own source", async () => {
    const own =
      "[self]\naws_access_key_id = AKIDSELF\naws_secret_access_key = s\nrole_arn = arn:aws:iam::1:role/self\nsource_profile = self\n";
    const { asked, options } = world({ [CREDENTIALS]: own }, () => sts("ASIASELF"));
    expect((await resolveAwsCredentials({ ...options, profile: "self" })).accessKeyId).toBe(
      "ASIASELF",
    );
    expect(asked[0]!.headers.authorization).toContain("Credential=AKIDSELF/");
  });

  it("follows a chain of roles, and refuses one that goes in a circle", async () => {
    const chain =
      "[profile a]\nrole_arn = arn:a\nsource_profile = b\n[profile b]\nrole_arn = arn:b\nsource_profile = base\n";
    const { asked, options } = world({ [CONFIG]: chain, [CREDENTIALS]: base }, (one) =>
      sts(one.body.includes("arn%3Ab") ? "ASIAB" : "ASIAA"),
    );
    expect((await resolveAwsCredentials({ ...options, profile: "a" })).accessKeyId).toBe("ASIAA");
    expect(
      asked.map(({ headers }) => /Credential=(\w+)/u.exec(headers.authorization!)![1]),
    ).toEqual(["AKIDBASE", "ASIAB"]);
    const circle = world({
      [CONFIG]: chain.replace("source_profile = base", "source_profile = a"),
    });
    await expect(resolveAwsCredentials({ ...circle.options, profile: "a" })).rejects.toThrow(
      /lead in a circle/,
    );
    expect(circle.asked).toEqual([]);
  });

  it("signs with the environment's keys for credential_source = Environment", async () => {
    const { asked, options } = world(
      { [CONFIG]: "[profile e]\nrole_arn = arn:e\ncredential_source = Environment\n" },
      () => sts("ASIAE"),
    );
    const env = {
      HOME,
      AWS_ACCESS_KEY_ID: "AKIDENV",
      AWS_SECRET_ACCESS_KEY: "s",
      AWS_REGION: "ap-south-1",
    };
    expect((await resolveAwsCredentials({ ...options, env, profile: "e" })).accessKeyId).toBe(
      "ASIAE",
    );
    expect(asked[0]!.url).toBe("https://sts.ap-south-1.amazonaws.com/");
    expect(asked[0]!.headers.authorization).toContain("Credential=AKIDENV/");
  });

  it("does not repeat what it was asked with when AWS does", async () => {
    // The answer to a signature that does not fit holds what was signed.
    const secret = "k7Q2+x9/fixture-of-forty-characters-abcd",
      token = "fixture+token/of&session==";
    const { options } = world(
      {
        [CONFIG]: "[profile role]\nrole_arn = arn:aws:iam::1:role/r\nsource_profile = base\n",
        [CREDENTIALS]: `[base]\naws_access_key_id = id\naws_secret_access_key = ${secret}\naws_session_token = ${token}\n`,
      },
      () =>
        new Response(
          `<ErrorResponse><Error><Code>SignatureDoesNotMatch</Code><Message>x-amz-security-token:${token.replaceAll("&", "&amp;")} ${encodeURIComponent(token)} ${secret}</Message></Error></ErrorResponse>`,
          { status: 403 },
        ),
    );
    const said = await resolveAwsCredentials({ ...options, profile: "role" }).then(String, String);
    expect(said).toContain(
      "403 SignatureDoesNotMatch: x-amz-security-token:[redacted] [redacted] [redacted]",
    );
    expect(said).not.toMatch(/fixture/u);
  });

  it("passes on why STS refused, and says that it cannot ask for an MFA code", async () => {
    const denied =
      "<ErrorResponse><Error><Type>Sender</Type><Code>AccessDenied</Code><Message>User x is not authorized to perform: sts:AssumeRole</Message></Error></ErrorResponse>";
    const { options } = world(
      { [CONFIG]: role, [CREDENTIALS]: base },
      () => new Response(denied, { status: 403 }),
    );
    await expect(resolveAwsCredentials({ ...options, profile: "work" })).rejects.toThrow(
      /arn:aws:iam::1:role\/work.*403 AccessDenied: User x is not authorized/,
    );
    const mfa = world({
      [CONFIG]: `${role}mfa_serial = arn:aws:iam::1:mfa/me\n`,
      [CREDENTIALS]: base,
    });
    await expect(resolveAwsCredentials({ ...mfa.options, profile: "work" })).rejects.toThrow(
      /asks for an MFA code/,
    );
  });
});

describe("web identity", () => {
  const form = (one: Asked) => Object.fromEntries(new URLSearchParams(one.body));

  it("exchanges the token file a pod or a CI job is given, without a signature", async () => {
    const { asked, options } = world({ "/var/run/token": "jwt-token\n" }, () => sts("ASIAPOD"));
    const env = {
      HOME,
      AWS_WEB_IDENTITY_TOKEN_FILE: "/var/run/token",
      AWS_ROLE_ARN: "arn:pod",
      AWS_REGION: "cn-north-1",
    };
    expect(await resolveAwsCredentials({ ...options, env })).toMatchObject({
      accessKeyId: "ASIAPOD",
      source: "environment (web identity)",
    });
    expect(asked[0]!.url).toBe("https://sts.cn-north-1.amazonaws.com.cn/");
    expect(form(asked[0]!)).toMatchObject({
      Action: "AssumeRoleWithWebIdentity",
      RoleArn: "arn:pod",
      WebIdentityToken: "jwt-token",
    });
    expect(asked[0]!.headers.authorization).toBeUndefined();
  });

  it("reads web_identity_token_file of a profile, and names a file that is missing", async () => {
    const config = "[profile ci]\nrole_arn = arn:ci\nweb_identity_token_file = /token\n";
    const { asked, options } = world({ [CONFIG]: config, "/token": "t" }, () => sts("ASIACI"));
    expect((await resolveAwsCredentials({ ...options, profile: "ci" })).source).toBe(
      "profile ci (web identity)",
    );
    expect(form(asked[0]!).WebIdentityToken).toBe("t");
    await expect(
      resolveAwsCredentials({ ...world({ [CONFIG]: config }).options, profile: "ci" }),
    ).rejects.toThrow(/token file \/token .* is missing/);
  });
});

describe("credential_process", () => {
  const config = "[profile tool]\ncredential_process = /opt/tool --role x\n";
  const printed = (more: object) =>
    JSON.stringify({
      Version: 1,
      AccessKeyId: "AKIDTOOL",
      SecretAccessKey: "tool-secret",
      ...more,
    });
  const ask = (runProcess: (command: string) => Promise<string>) =>
    resolveAwsCredentials({ ...world({ [CONFIG]: config }).options, profile: "tool", runProcess });

  it("runs the line and reads what it prints", async () => {
    const lines: string[] = [];
    const found = await ask(async (line) => {
      lines.push(line);
      return printed({ SessionToken: "tool-token", Expiration: at(30) });
    });
    expect(lines).toEqual(["/opt/tool --role x"]);
    expect(found).toEqual({
      accessKeyId: "AKIDTOOL",
      secretAccessKey: "tool-secret",
      sessionToken: "tool-token",
      expiration: new Date(at(30)),
      source: "profile tool (credential_process)",
    });
  });

  it("never repeats what the line printed in an error", async () => {
    const secret = "do-not-show-this";
    const failures: [Promise<unknown>, RegExp][] = [
      [
        ask(async () => {
          throw Object.assign(new Error(`Command failed: ${secret}`), { code: 3, stderr: secret });
        }),
        /failed with exit code 3\. Run it in a terminal/,
      ],
      [ask(async () => `${secret} {`), /did not print JSON/],
      [
        ask(async () => printed({ Version: 2, SecretAccessKey: secret })),
        /did not print "Version": 1/,
      ],
      [
        ask(async () => JSON.stringify({ Version: 1, SecretAccessKey: secret })),
        /holds no complete credentials/,
      ],
      [ask(async () => printed({ SecretAccessKey: secret, Expiration: at(-1) })), /have expired/],
    ];
    for (const [failure, words] of failures) {
      const error = await failure.then(
        () => undefined,
        (one: unknown) => one as Error,
      );
      expect(error?.message).toMatch(words);
      expect(error?.message).not.toContain(secret);
    }
  });

  it.skipIf(process.platform === "win32")("runs a real line in the system's shell", async () => {
    const line = `printf '%s' '${printed({})}'`;
    const found = await resolveAwsCredentials({
      ...world({ [CONFIG]: `[profile tool]\ncredential_process = ${line}\n` }).options,
      profile: "tool",
    });
    expect(found.accessKeyId).toBe("AKIDTOOL");
  });
});

describe("createAwsCredentialProvider", () => {
  it("keeps credentials, renews them before they end, and shares one renewal", async () => {
    let clock = NOW.getTime(),
      runs = 0;
    const provider = createAwsCredentialProvider({
      ...world({ [CONFIG]: "[default]\ncredential_process = x\n" }).options,
      now: () => new Date(clock),
      runProcess: async () =>
        JSON.stringify({
          Version: 1,
          AccessKeyId: `AKID${(runs += 1)}`,
          SecretAccessKey: "s",
          Expiration: new Date(clock + 3_600_000).toISOString(),
        }),
    });
    expect(
      (await Promise.all([provider(), provider(), provider()])).map(
        ({ accessKeyId }) => accessKeyId,
      ),
    ).toEqual(["AKID1", "AKID1", "AKID1"]);
    clock += 54 * 60_000;
    expect((await provider()).accessKeyId).toBe("AKID1");
    clock += 2 * 60_000;
    expect((await provider()).accessKeyId).toBe("AKID2");
  });

  it("uses credentials that still last when a renewal fails, then fails", async () => {
    let clock = NOW.getTime(),
      isDown = false,
      runs = 0;
    const provider = createAwsCredentialProvider({
      ...world({ [CONFIG]: "[default]\ncredential_process = x\n" }).options,
      now: () => new Date(clock),
      runProcess: async () => {
        runs += 1;
        if (isDown) throw new Error("down");
        return JSON.stringify({
          Version: 1,
          AccessKeyId: "AKID",
          SecretAccessKey: "s",
          Expiration: new Date(clock + 600_000).toISOString(),
        });
      },
    });
    await provider();
    isDown = true;
    clock += 6 * 60_000;
    expect((await provider()).accessKeyId).toBe("AKID");
    expect((await provider()).accessKeyId).toBe("AKID");
    expect(runs).toBe(2); // not once more for every call
    clock += 5 * 60_000;
    await expect(provider()).rejects.toThrow(/credential_process/);
  });
});

describe("resolveAwsEndpoint", () => {
  const services =
    "[default]\nservices = private\nendpoint_url = https://all.example\n[services private]\nbedrock_runtime =\n  endpoint_url = https://runtime.example\n";

  it("reads the variable of the service, the general one, the service of the profile, then the profile", async () => {
    const { options } = world({ [CONFIG]: services });
    const ask = (service: "bedrock" | "bedrock_runtime", env: Record<string, string> = {}) =>
      resolveAwsEndpoint(service, { ...options, env: { HOME, ...env } });
    expect(
      await ask("bedrock_runtime", {
        AWS_ENDPOINT_URL: "https://general.example",
        AWS_ENDPOINT_URL_BEDROCK_RUNTIME: "https://own.example",
      }),
    ).toBe("https://own.example");
    expect(await ask("bedrock_runtime", { AWS_ENDPOINT_URL: "https://general.example" })).toBe(
      "https://general.example",
    );
    expect(await ask("bedrock_runtime")).toBe("https://runtime.example");
    expect(await ask("bedrock")).toBe("https://all.example");
    expect(await ask("bedrock", { AWS_IGNORE_CONFIGURED_ENDPOINT_URLS: "true" })).toBeUndefined();
    expect(await resolveAwsEndpoint("bedrock", world({}).options)).toBeUndefined();
  });

  it("refuses what is no plain URL, without repeating a password in it", async () => {
    for (const value of ["bedrock.example", "file:///etc", "https://me:hunter2@host"]) {
      const failure = await resolveAwsEndpoint("bedrock", {
        ...world({}).options,
        env: { HOME, AWS_ENDPOINT_URL: value },
      }).then(
        () => undefined,
        (error: unknown) => error as Error,
      );
      expect(failure?.message).toMatch(/must be an http or https URL/);
      expect(failure?.message).not.toContain("hunter2");
    }
  });
});

describe("on Bedrock", () => {
  const request = {
    messages: [{ role: "user", content: "hi" }],
    agent: { id: "a" },
  } as unknown as ModelRequest;
  const reply = () =>
    Response.json({
      output: { message: { role: "assistant", content: [{ text: "ok" }] } },
      stopReason: "end_turn",
      usage: { inputTokens: 1, outputTokens: 1 },
    });

  it("signs a chat turn with an IAM Identity Center profile, at the private endpoint, and renews between turns", async () => {
    let clock = NOW.getTime(),
      given = 0;
    const { asked, options } = world(
      { [CONFIG]: SSO, [cacheFile("company")]: signIn(600) },
      (one) =>
        one.url.includes("portal")
          ? Response.json({
              roleCredentials: {
                accessKeyId: `ASIA${(given += 1)}`,
                secretAccessKey: "s",
                sessionToken: "t",
                expiration: clock + 3_600_000,
              },
            })
          : reply(),
    );
    const { now: _now, writeFile: _write, ...rest } = options;
    const env = {
      HOME,
      AWS_PROFILE: "corp",
      AWS_ENDPOINT_URL_BEDROCK_RUNTIME:
        "https://vpce-1.bedrock-runtime.eu-west-1.vpce.amazonaws.com/",
    };
    const provider = createBedrockProvider({
      ...rest,
      env,
      model: "amazon.nova-lite-v1:0",
      now: () => new Date(clock),
    });
    await provider.generate(request);
    const turns = () => asked.filter(({ url }) => !url.includes("portal"));
    expect(turns()[0]!.url).toBe(
      "https://vpce-1.bedrock-runtime.eu-west-1.vpce.amazonaws.com/model/amazon.nova-lite-v1%3A0/converse",
    );
    expect(turns()[0]!.headers.authorization).toMatch(
      /Credential=ASIA1\/\d+\/eu-west-1\/bedrock\//u,
    );
    await provider.generate(request);
    clock += 58 * 60_000;
    await provider.generate(request);
    expect(
      turns().map(({ headers }) => /Credential=(\w+)/u.exec(headers.authorization!)![1]),
    ).toEqual(["ASIA1", "ASIA1", "ASIA2"]);
  });

  it("keeps the endpoint option over every configured one, and says how to sign in", async () => {
    const { asked, options } = world({ [CONFIG]: SSO }, reply);
    const { now: _now, writeFile: _write, ...rest } = options;
    const own = createBedrockProvider({
      ...rest,
      env: { HOME, AWS_REGION: "us-east-1", AWS_ENDPOINT_URL: "https://general.example" },
      apiKey: "k",
      model: "m",
      endpoint: "https://own.example",
    });
    await own.generate(request);
    expect(asked[0]!.url).toBe("https://own.example/model/m/converse");
    const signedOut = createBedrockProvider({
      ...rest,
      env: { HOME, AWS_PROFILE: "corp" },
      model: "m",
    });
    await expect(signedOut.generate(request)).rejects.toThrow(
      /Model provider bedrock:m: .*aws sso login --profile corp/,
    );
  });

  it("embeds through the same sign-in and endpoint", async () => {
    const { asked, options } = world(
      { [CONFIG]: SSO, [cacheFile("company")]: signIn(600) },
      (one) =>
        one.url.includes("/federation/")
          ? portal("ASIAEMBED")
          : Response.json({
              embedding: Array.from({ length: 256 }, () => 0.5),
              inputTextTokenCount: 1,
            }),
    );
    const { writeFile: _write, ...rest } = options;
    const reasons: string[] = [];
    const embedder = createBedrockEmbedder({
      ...rest,
      env: { HOME, AWS_PROFILE: "corp", AWS_ENDPOINT_URL: "https://proxy.example/aws/" },
      dimensions: 256,
      onFallback: (reason) => {
        reasons.push(reason);
      },
    });
    await embedder.embed("hello");
    expect(reasons).toEqual([]);
    // The general variable moves every service, IAM Identity Center too, as in the AWS CLI.
    expect(asked.map(({ url }) => url.split("?")[0])).toEqual([
      "https://proxy.example/aws/federation/credentials",
      "https://proxy.example/aws/model/amazon.titan-embed-text-v2%3A0/invoke",
    ]);
  });
});

describe("a saved sign-in on a real disk", () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "omega-aws-sso-")));
  afterAll(() => {
    rmSync(home, { recursive: true, force: true });
  });

  it.skipIf(process.platform === "win32")(
    "is replaced whole, for its owner only, and leaves no other file",
    async () => {
      const folder = join(home, ".aws", "sso", "cache"),
        file = join(folder, `${createHash("sha1").update("company").digest("hex")}.json`);
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(home, ".aws", "config"), SSO);
      writeFileSync(file, signIn(1, renewable), { mode: 0o644 });
      const { options } = world({}, (one) =>
        one.url.includes("oidc")
          ? Response.json({ accessToken: "renewed", expiresIn: 60 })
          : portal("ASIADISK"),
      );
      await resolveAwsCredentials({
        env: { HOME: home },
        profile: "corp",
        now: options.now,
        fetch: options.fetch,
      });
      expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({
        accessToken: "renewed",
        refreshToken: "refresh-1",
      });
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(readdirSync(folder)).toHaveLength(1);
    },
  );
});
