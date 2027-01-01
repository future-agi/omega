import { describe, expect, it } from "vitest";
import {
  awsSharedConfigPaths,
  parseAwsSharedConfig,
  resolveAwsCredentials,
  resolveAwsRegion
} from "./aws-credentials.js";

/** An in-memory file system: tests never read the real home directory. */
function files(entries: Record<string, string>): { readFile: (path: string) => Promise<string | undefined>; reads: string[] } {
  const reads: string[] = [];
  return {
    reads,
    readFile: async (path: string) => {
      reads.push(path);
      return entries[path];
    }
  };
}

const HOME = "/home/omega";
const CREDENTIALS = `${HOME}/.aws/credentials`;
const CONFIG = `${HOME}/.aws/config`;

describe("resolveAwsCredentials", () => {
  it("reads the access-key variables first", async () => {
    const fs = files({});
    const credentials = await resolveAwsCredentials({
      env: { HOME, AWS_ACCESS_KEY_ID: "AKIDENV", AWS_SECRET_ACCESS_KEY: "env-secret", AWS_SESSION_TOKEN: "env-token" },
      readFile: fs.readFile
    });
    expect(credentials).toEqual({ accessKeyId: "AKIDENV", secretAccessKey: "env-secret", sessionToken: "env-token", source: "environment" });
    expect(fs.reads).toEqual([]);
  });

  it("falls back to the default profile, the credentials file winning over the config file", async () => {
    const fs = files({
      [CREDENTIALS]: "[default]\naws_access_key_id = AKIDFILE\naws_secret_access_key = file-secret\n",
      [CONFIG]: "[default]\naws_access_key_id = AKIDCONFIG\naws_secret_access_key = config-secret\nregion = eu-west-1\n"
    });
    expect(await resolveAwsCredentials({ env: { HOME, AWS_ACCESS_KEY_ID: "only-half" }, readFile: fs.readFile })).toEqual({
      accessKeyId: "AKIDFILE",
      secretAccessKey: "file-secret",
      source: "profile default"
    });
  });

  it("uses AWS_PROFILE, and an explicit profile even when the access-key variables are set", async () => {
    const fs = files({
      [CREDENTIALS]: "[default]\naws_access_key_id=AKIDDEFAULT\naws_secret_access_key=d\n[work]\naws_access_key_id=AKIDWORK\naws_secret_access_key=w\naws_session_token=t\n"
    });
    const env = { HOME, AWS_PROFILE: "work" };
    expect((await resolveAwsCredentials({ env, readFile: fs.readFile })).accessKeyId).toBe("AKIDWORK");
    const withKeys = { HOME, AWS_ACCESS_KEY_ID: "AKIDENV", AWS_SECRET_ACCESS_KEY: "e" };
    expect((await resolveAwsCredentials({ env: withKeys, readFile: fs.readFile })).source).toBe("environment");
    expect(await resolveAwsCredentials({ env: withKeys, profile: "work", readFile: fs.readFile })).toEqual({
      accessKeyId: "AKIDWORK",
      secretAccessKey: "w",
      sessionToken: "t",
      source: "profile work"
    });
  });

  it("reads [profile name] sections of the config file and the file paths the variables name", async () => {
    const fs = files({
      "/etc/aws/config": "[profile ci]\naws_access_key_id = AKIDCI\naws_secret_access_key = ci-secret\n",
      [`${HOME}/creds`]: ""
    });
    const env = { HOME, AWS_PROFILE: "ci", AWS_CONFIG_FILE: "/etc/aws/config", AWS_SHARED_CREDENTIALS_FILE: "~/creds" };
    expect((await resolveAwsCredentials({ env, readFile: fs.readFile })).accessKeyId).toBe("AKIDCI");
    expect(fs.reads.sort()).toEqual(["/etc/aws/config", `${HOME}/creds`]);
  });

  it("names what a profile lacks, and refuses the sources it does not read with what to do instead", async () => {
    const fs = files({
      [CONFIG]: "[profile sso]\nsso_session = corp\nsso_account_id = 123\n[profile role]\nrole_arn = arn:aws:iam::1:role/x\n" +
        "[profile ec2]\nrole_arn = arn:aws:iam::1:role/x\ncredential_source = Ec2InstanceMetadata\n[profile login]\nlogin_session = me\n"
    });
    const ask = (profile: string) => resolveAwsCredentials({ env: { HOME }, profile, readFile: fs.readFile });
    await expect(ask("sso")).rejects.toThrow(/\[sso-session corp\].*aws configure sso/);
    await expect(ask("role")).rejects.toThrow(/a role \(role_arn\) without exactly one of source_profile.*credential provider/);
    await expect(ask("ec2")).rejects.toThrow(/credential_source = Ec2InstanceMetadata.*credential provider/);
    await expect(ask("login")).rejects.toThrow(/console sign-in \(login_session\).*credential provider/);
  });

  it("says where it looked when there are no credentials", async () => {
    await expect(resolveAwsCredentials({ env: { HOME }, readFile: files({}).readFile })).rejects.toThrow(
      `No AWS credentials found: set AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY, or add aws_access_key_id and aws_secret_access_key to the profile "default" in ${CREDENTIALS}, or pass credentials.`
    );
  });
});

describe("resolveAwsRegion", () => {
  const fs = files({ [CONFIG]: "[default]\nregion = eu-central-1\n[profile tokyo]\nregion=ap-northeast-1\n" });

  it("prefers AWS_REGION, then AWS_DEFAULT_REGION, then the profile", async () => {
    expect(await resolveAwsRegion({ env: { HOME, AWS_REGION: "us-west-2", AWS_DEFAULT_REGION: "us-east-2" }, readFile: fs.readFile })).toBe("us-west-2");
    expect(await resolveAwsRegion({ env: { HOME, AWS_DEFAULT_REGION: "us-east-2" }, readFile: fs.readFile })).toBe("us-east-2");
    expect(await resolveAwsRegion({ env: { HOME }, readFile: fs.readFile })).toBe("eu-central-1");
    expect(await resolveAwsRegion({ env: { HOME, AWS_PROFILE: "tokyo" }, readFile: fs.readFile })).toBe("ap-northeast-1");
    expect(await resolveAwsRegion({ env: { HOME }, readFile: files({}).readFile })).toBeUndefined();
  });
});

describe("parseAwsSharedConfig", () => {
  it("skips comments, other section kinds and indented sub-settings", () => {
    const parsed = parseAwsSharedConfig(
      [
        "# comment",
        "[default]",
        "Region = us-east-1",
        "s3 =",
        "  max_concurrent_requests = 20",
        "; another comment",
        "[sso-session corp]",
        "sso_region = us-east-1",
        "[profile  dev ]",
        "output=json"
      ].join("\r\n"),
      "config"
    );
    expect([...parsed.entries()]).toEqual([
      ["default", { region: "us-east-1", s3: "" }],
      ["dev", { output: "json" }]
    ]);
  });

  it("expands ~ in the file variables", () => {
    expect(awsSharedConfigPaths({ HOME, AWS_CONFIG_FILE: "~/cfg" })).toEqual({ credentials: CREDENTIALS, config: `${HOME}/cfg` });
  });
});
