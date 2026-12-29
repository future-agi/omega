import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { wordToCopy } from "../copy-line.js";
import { ownField } from "../own-fields.js";
import { maskCaughtErrorText, maskEchoedSpan } from "../environment-variable-name.js";
import type { OwnCliContext } from "./own-cli.js";
import {
  awsChosenInEnvironment,
  awsProfileFile,
  isAwsName,
  isAwsRegion,
  type SavedAwsProfile,
  savedAwsProfile,
} from "./saved-aws-profile.js";

/** Forgets the saved profile. False when there was none. */
export async function forgetAwsProfile(env: NodeJS.ProcessEnv): Promise<boolean> {
  const wasSaved = savedAwsProfile(env) !== undefined;
  await rm(awsProfileFile(env), { force: true });
  return wasSaved;
}

export interface AwsProfileOfFiles {
  readonly name: string;
  /** Where its credentials come from, in words. */
  readonly how: string;
  /** The profile to sign in with `aws sso login`: itself, or the one its role builds on. */
  readonly ssoProfile?: string;
}

type Settings = ReadonlyMap<string, string>;

/** The profiles of one AWS file. Core has a parser as well, for the credentials; it does not offer it to other packages. */
function profilesOf(text: string, isConfig: boolean): Map<string, Map<string, string>> {
  const profiles = new Map<string, Map<string, string>>();
  let current: Map<string, string> | undefined;
  for (const line of text.split(/\r?\n/u)) {
    const section = /^\s*\[\s*(.*?)\s*\]/u.exec(line)?.[1];
    if (section !== undefined) {
      const name =
        !isConfig || section === "default" ? section : /^profile\s+(.+)$/u.exec(section)?.[1];
      current =
        name === undefined || !isAwsName(name) ? undefined : (profiles.get(name) ?? new Map());
      if (name !== undefined && current !== undefined) profiles.set(name, current);
      continue;
    }
    const setting = /^([\w-]+)\s*=\s*(.*?)\s*$/u.exec(line); // what is indented belongs to the setting above it
    if (setting !== null) current?.set(setting[1]!.toLowerCase(), setting[2]!);
  }
  return profiles;
}

function ssoProfileOf(
  name: string,
  profiles: ReadonlyMap<string, Settings>,
  seen: readonly string[] = [],
): string | undefined {
  const settings = profiles.get(name);
  if (settings === undefined || seen.includes(name)) return undefined;
  if (settings.has("sso_session") || settings.has("sso_start_url")) return name;
  const source = settings.get("source_profile");
  return source === undefined ? undefined : ssoProfileOf(source, profiles, [...seen, name]);
}

function howOf(settings: Settings, ssoProfile: string | undefined): string {
  if (settings.has("role_arn")) return ssoProfile === undefined ? "a role" : "a role, with SSO";
  if (ssoProfile !== undefined) return "SSO";
  if (settings.has("credential_process")) return "a program of yours";
  return settings.has("aws_access_key_id") ? "access keys" : "no credentials of its own";
}

/** The profiles in the AWS files, in their order. */
export async function awsProfiles(env: NodeJS.ProcessEnv): Promise<readonly AwsProfileOfFiles[]> {
  const files = (await import("./core-aws.js")).awsSharedConfigPaths(env);
  const read = async (file: string): Promise<string> =>
    await readFile(file, "utf8").catch(() => "");
  const profiles = profilesOf(await read(files.config), true);
  for (const [name, settings] of profilesOf(await read(files.credentials), false))
    profiles.set(name, new Map([...(profiles.get(name) ?? []), ...settings]));
  return [...profiles].map(([name, settings]) => {
    const ssoProfile = ssoProfileOf(name, profiles);
    return {
      name,
      how: howOf(settings, ssoProfile),
      ...(ssoProfile !== undefined ? { ssoProfile } : {}),
    };
  });
}

export interface AwsSignInOptions extends OwnCliContext {
  readonly profile?: string | undefined;
  readonly region?: string | undefined;
  /** Asks which profile, when none was named and there are several. Absent where nobody can answer. */
  readonly ask?: ((question: string) => Promise<string>) | undefined;
  /** Whether the profile gives credentials now; throws with the reason. Default: core's own reading of the AWS files. */
  readonly check?: (profile: string, env: NodeJS.ProcessEnv) => Promise<unknown>;
}

async function chooseProfile(
  options: AwsSignInOptions,
  profiles: readonly AwsProfileOfFiles[],
): Promise<string | undefined> {
  const { out, err, env, ask } = options;
  const named = options.profile ?? env.AWS_PROFILE?.trim();
  if (named) {
    if (profiles.some(({ name }) => name === named)) return named;
    err(
      `There is no AWS profile "${maskEchoedSpan(named)}" in your AWS files. Nothing was stored.\n`,
    );
    return undefined;
  }
  if (profiles.length === 0) {
    err(
      "There are no AWS profiles on this computer. Make one with `aws configure sso` (or `aws configure` for access keys), then run `omega login bedrock` again. " +
        "A Bedrock API key needs no profile: set AWS_BEARER_TOKEN_BEDROCK and AWS_REGION.\n",
    );
    return undefined;
  }
  if (profiles.length === 1) return profiles[0]!.name;
  if (ask === undefined) {
    err(
      `There are ${profiles.length} AWS profiles here. Name one: \`omega login bedrock --profile <name>\`.\n`,
    );
    return undefined;
  }
  out("Your AWS profiles:\n");
  for (const [index, { name, how }] of profiles.entries())
    out(`  ${index + 1}) ${name} (${how})\n`);
  const answer = (await ask(`Choose [1-${profiles.length}] or a name: `)).trim();
  const chosen =
    profiles.find(({ name }) => name === answer) ??
    (/^\d+$/u.test(answer) ? profiles[Number(answer) - 1] : undefined);
  if (chosen === undefined) out("No profile chosen, nothing changed.\n");
  return chosen?.name;
}

/** The command as a person can paste it. The name comes from a file, and one that a shell would read otherwise is left out. */
const ssoLoginLine = (profile: string): string =>
  `aws sso login --profile ${wordToCopy(profile, "PROFILE")}`;

/** Checks a profile of the AWS files, signs in to its SSO when it gives no credentials, and saves its name. */
export async function signInWithAwsProfile(options: AwsSignInOptions): Promise<number> {
  const { out, err, env, isTty, isHeadless, run } = options;
  const region = ownField(options, "region");
  if (region !== undefined && !isAwsRegion(region)) {
    err("--region needs the name of an AWS region, such as us-east-1. Nothing was stored.\n");
    return 2;
  }
  const profiles = await awsProfiles(env);
  const name = await chooseProfile(options, profiles);
  if (name === undefined) return 1;
  const check =
    options.check ??
    (async (profile: string) =>
      await (await import("./core-aws.js")).resolveAwsCredentials({ env, profile }));
  /** Core says by this name that the SSO sign-in is missing or over. Of anything else, such as a role that is refused, a new one changes nothing. */
  let lacksSignIn = false;
  const reasonAgainst = async (): Promise<string | undefined> => {
    try {
      await check(name, env);
      return undefined;
    } catch (error) {
      lacksSignIn = error instanceof Error && error.name === "AwsSignInError";
      return maskCaughtErrorText(error, error instanceof Error ? error.message : String(error));
    }
  };
  let reason = await reasonAgainst();
  const { ssoProfile } = profiles.find((profile) => profile.name === name)!;
  if (reason !== undefined && lacksSignIn && ssoProfile !== undefined) {
    const loginLine = ssoLoginLine(ssoProfile);
    if (!isTty) {
      err(
        `AWS profile "${name}" gives no credentials: ${reason}\nTo sign in again, run \`${loginLine}\` in a terminal. Nothing was stored.\n`,
      );
      return 1;
    }
    out(`Signing in with \`${loginLine}\`...\n`);
    const login = [
      "sso",
      "login",
      "--profile",
      ssoProfile,
      ...(isHeadless ? ["--use-device-code"] : []),
    ];
    const { code, isMissing } = await run("aws", login, { env, isShown: true });
    if (isMissing === true) {
      err(
        "SSO needs the AWS CLI, and there is no `aws` here. Install version 2 from https://aws.amazon.com/cli/. Nothing was stored.\n",
      );
      return 1;
    }
    if (code !== 0) {
      err("The AWS CLI did not finish the sign-in. Nothing was stored.\n");
      return 1;
    }
    reason = await reasonAgainst();
  }
  if (reason !== undefined) {
    err(`AWS profile "${name}" gives no credentials: ${reason}\nNothing was stored.\n`);
    return 1;
  }
  const saved: SavedAwsProfile = { profile: name, ...(region !== undefined ? { region } : {}) };
  const file = awsProfileFile(env);
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await writeFile(file, `${JSON.stringify(saved)}\n`, { mode: 0o600 });
  await chmod(file, 0o600).catch(() => undefined);
  out(`Amazon Bedrock uses your AWS profile "${name}". Omega saved its name and no key.\n`);
  if (ssoProfile !== undefined)
    out(
      `When its SSO session ends, run \`${ssoLoginLine(ssoProfile)}\`: the next message uses it, also in an open chat.\n`,
    );
  const first = awsChosenInEnvironment(env);
  if (first !== undefined && !(first === "AWS_PROFILE" && env.AWS_PROFILE?.trim() === name))
    err(
      `Note: ${first} is set in the environment and is used instead. Unset it to use the profile.\n`,
    );
  const { resolveAwsRegion } = await import("./core-aws.js");
  if (region === undefined && (await resolveAwsRegion({ env, profile: name })) === undefined)
    err(
      `Note: the profile names no region. Run it again with --region <region>, or set AWS_REGION.\n`,
    );
  return 0;
}
