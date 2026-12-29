/**
 * aws-credentials.ts — the AWS credentials, region and endpoints a request uses, read the way the AWS CLI and SDKs read
 * them, with no AWS SDK dependency.
 *
 * Credentials, first match wins:
 *   1. `AWS_ACCESS_KEY_ID` + `AWS_SECRET_ACCESS_KEY` (+ `AWS_SESSION_TOKEN`), unless a profile is passed explicitly.
 *   2. The profile (the `profile` option, else `AWS_PROFILE`, else `default`) in the shared credentials file
 *      (`AWS_SHARED_CREDENTIALS_FILE`, else `~/.aws/credentials`) and the shared config file (`AWS_CONFIG_FILE`, else
 *      `~/.aws/config`); the credentials file wins. It gives them by an assumed role (`role_arn` with `source_profile` or
 *      `credential_source = Environment`), its static keys, a web identity token, a `credential_process` or IAM Identity Center.
 *   3. `AWS_WEB_IDENTITY_TOKEN_FILE` + `AWS_ROLE_ARN`, unless a profile is passed explicitly.
 *
 * Region: the `region` option, `AWS_REGION`, `AWS_DEFAULT_REGION`, then the profile's `region`.
 *
 * Not read: the roles of an EC2 instance or an ECS container, and roles that ask for an MFA code. Pass a credential provider
 * of your own (for example one from `@aws-sdk/credential-providers`) for those.
 */

import { readFile as readFileAsync } from "node:fs/promises";
import { homedir } from "node:os";
import type { AwsCredentials } from "@omega/memory/backends";

/** Returns credentials for each request; an AWS SDK credential provider has this shape. */
export type AwsCredentialProvider = () => AwsCredentials | Promise<AwsCredentials>;

/** Where the AWS settings are read from. Every field has a default, so tests can stay off the real home directory. */
export interface AwsEnvironmentOptions {
  /**
   * Where the `AWS_*` variables and `HOME` are read.
   *
   * @default process.env
   */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** The shared-config profile to read. When set, the access-key variables are not used. */
  readonly profile?: string;
  /** Reads a shared config or credentials file, resolving `undefined` when it does not exist. When absent, the file system. */
  readonly readFile?: (path: string) => Promise<string | undefined>;
}

/** Credentials and where they came from (`environment`, or `profile <name>`). */
export interface ResolvedAwsCredentials extends AwsCredentials {
  readonly source: string;
}

// The sources a profile may name are read below (`credentialsOfProfile`); these are the settings that lead to none of them.
/** Ways to get credentials that a profile may name and Omega does not read. */
const UNSUPPORTED_PROFILE_KEYS: ReadonlyArray<readonly [string, string]> = [
  ["login_session", "a console sign-in (login_session)"],
  ["credential_source", "a credential_source with no role_arn"],
  ["role_arn", "a role (role_arn) without exactly one of source_profile, credential_source and web_identity_token_file"]
];

/** Resolves AWS credentials from the environment, then the profile. Temporary ones carry their `expiration`; see {@link createAwsCredentialProvider}. */
export async function resolveAwsCredentials(options: AwsEnvironmentOptions = {}): Promise<ResolvedAwsCredentials> {
  const env = environment(options);
  if (options.profile === undefined) {
    const accessKeyId = nonEmpty(env.AWS_ACCESS_KEY_ID);
    const secretAccessKey = nonEmpty(env.AWS_SECRET_ACCESS_KEY);
    if (accessKeyId !== undefined && secretAccessKey !== undefined) {
      const sessionToken = nonEmpty(env.AWS_SESSION_TOKEN);
      return { accessKeyId, secretAccessKey, ...(sessionToken !== undefined ? { sessionToken } : {}), source: "environment" };
    }
  }
  const name = profileName(options);
  const files = await readSharedFiles(options);
  const profile = files.profile(name);
  const found = await credentialsOfProfile(options, files, name, new Set());
  if (found !== undefined) return found;
  // Written by the platform for a job or a pod, which has no profile.
  const fromEnvironment = options.profile === undefined ? await environmentWebIdentity(options) : undefined;
  if (fromEnvironment !== undefined) return fromEnvironment;
  const unsupported = UNSUPPORTED_PROFILE_KEYS.find(([key]) => nonEmpty(profile?.[key]) !== undefined);
  if (unsupported !== undefined) {
    throw new Error(
      `AWS profile "${name}" gets its credentials from ${unsupported[1]}, which Omega does not resolve itself. ` +
      "Pass a credential provider instead, for example fromNodeProviderChain() from @aws-sdk/credential-providers."
    );
  }
  const paths = awsSharedConfigPaths(env);
  throw new Error(
    "No AWS credentials found: set AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY, " +
    `or add aws_access_key_id and aws_secret_access_key to the profile "${name}" in ${paths.credentials}, ` +
    "or pass credentials."
  );
}

/** Resolves the AWS region: `AWS_REGION`, `AWS_DEFAULT_REGION`, then the profile's `region`. */
export async function resolveAwsRegion(options: AwsEnvironmentOptions = {}): Promise<string | undefined> {
  const env = environment(options);
  const fromEnv = nonEmpty(env.AWS_REGION) ?? nonEmpty(env.AWS_DEFAULT_REGION);
  if (fromEnv !== undefined) return fromEnv;
  return nonEmpty((await readProfile(options, profileName(options)))?.region);
}

/** The shared credentials and config file paths, with `~/` expanded. */
export function awsSharedConfigPaths(env: Readonly<Record<string, string | undefined>>): { credentials: string; config: string } {
  const home = nonEmpty(env.HOME) ?? nonEmpty(env.USERPROFILE) ?? homedir();
  const expand = (path: string): string => (path === "~" || path.startsWith("~/") ? `${home}${path.slice(1)}` : path);
  return {
    credentials: expand(nonEmpty(env.AWS_SHARED_CREDENTIALS_FILE) ?? `${home}/.aws/credentials`),
    config: expand(nonEmpty(env.AWS_CONFIG_FILE) ?? `${home}/.aws/config`)
  };
}

/**
 * Parses an AWS shared config (`kind: "config"`, sections `[default]` and `[profile name]`) or
 * credentials file (sections `[name]`) into profiles. Keys are lower-cased; comment lines (`#`, `;`),
 * other section kinds (`[sso-session …]`, `[services …]`) and indented sub-settings are skipped.
 */
export function parseAwsSharedConfig(text: string, kind: "config" | "credentials"): Map<string, Record<string, string>> {
  const profiles = new Map<string, Record<string, string>>();
  let current: Record<string, string> | undefined;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#") || line.startsWith(";")) continue;
    const section = /^\[(.*)\]$/.exec(line);
    if (section !== null) {
      const name = sectionProfileName(section[1]!.trim(), kind);
      current = name === undefined ? undefined : (profiles.get(name) ?? {});
      if (name !== undefined && current !== undefined) profiles.set(name, current);
      continue;
    }
    if (current === undefined || /^[ \t]/.test(rawLine)) continue;
    const equals = line.indexOf("=");
    if (equals <= 0) continue;
    current[line.slice(0, equals).trim().toLowerCase()] = line.slice(equals + 1).trim();
  }
  return profiles;
}

function sectionProfileName(section: string, kind: "config" | "credentials"): string | undefined {
  if (kind === "credentials") return section;
  if (section === "default") return "default";
  const match = /^profile\s+(.+)$/.exec(section);
  return match === null ? undefined : match[1]!.trim();
}

async function readProfile(options: AwsEnvironmentOptions, name: string): Promise<Record<string, string> | undefined> {
  const paths = awsSharedConfigPaths(environment(options));
  const read = options.readFile ?? readFileIfPresent;
  const [configText, credentialsText] = await Promise.all([read(paths.config), read(paths.credentials)]);
  const fromConfig = configText === undefined ? undefined : parseAwsSharedConfig(configText, "config").get(name);
  const fromCredentials = credentialsText === undefined ? undefined : parseAwsSharedConfig(credentialsText, "credentials").get(name);
  if (fromConfig === undefined && fromCredentials === undefined) return undefined;
  return { ...fromConfig, ...fromCredentials };
}

async function readFileIfPresent(path: string): Promise<string | undefined> {
  try {
    return await readFileAsync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" || (error as NodeJS.ErrnoException).code === "ENOTDIR") {
      return undefined;
    }
    throw error;
  }
}

function profileName(options: AwsEnvironmentOptions): string {
  const env = environment(options);
  return nonEmpty(options.profile) ?? nonEmpty(env.AWS_PROFILE) ?? "default";
}

function environment(options: AwsEnvironmentOptions): Readonly<Record<string, string | undefined>> {
  return options.env ?? (typeof process !== "undefined" ? process.env : {});
}

function nonEmpty(value: string | undefined): string | undefined {
  return value !== undefined && value.trim().length > 0 ? value.trim() : undefined;
}

// Declared last (imports are hoisted) so that the lines above, which the docs cite, keep their numbers.
import type { AwsCredentialIo, AwsRole, ExpiringAwsCredentials } from "./aws-credential-sources.js";
import { ownField } from "./own-fields.js";

export interface AwsEnvironmentOptions {
  /** The region AWS STS is asked in for a profile that names none. When absent, `AWS_REGION`, `AWS_DEFAULT_REGION`, then `us-east-1`. */
  readonly region?: string;
  /** Asks AWS STS and IAM Identity Center. When absent, the global `fetch`. */
  readonly fetch?: typeof fetch;
  /** Runs a profile's `credential_process` line and gives what it printed. When absent, the system's shell runs it. */
  readonly runProcess?: (command: string) => Promise<string>;
  /** Saves a renewed IAM Identity Center sign-in where the AWS CLI keeps it. When absent, the file system, or nowhere when `readFile` is given. */
  readonly writeFile?: (path: string, text: string) => Promise<void>;
  /** The time. When absent, the clock. */
  readonly now?: () => Date;
}

/** `expiration`: when temporary credentials end. Absent on keys that last. */
export interface ResolvedAwsCredentials extends ExpiringAwsCredentials {}

/** Loaded with the first profile that names such a source: every chat loads this file at its start, and few use one. */
const sources = () => import("./aws-credential-sources.js");
/** A sign-in or a key is renewed when it has less than this left, as the AWS SDKs do. */
export const AWS_EXPIRY_WINDOW_MS = 5 * 60_000;
/** After a renewal that failed, or gave credentials that end soon, the ones in hand are used this long before the next. */
const RENEW_AGAIN_MS = 30_000;

/**
 * A credential provider over {@link resolveAwsCredentials} that keeps the credentials and renews temporary ones five minutes
 * before they end, so a long chat never signs with expired ones. Calls at the same time share one renewal. A renewal that
 * fails is an error only once the credentials in hand have ended.
 */
export function createAwsCredentialProvider(options: AwsEnvironmentOptions = {}): () => Promise<ResolvedAwsCredentials> {
  const now = (): number => (options.now?.() ?? new Date()).getTime();
  const left = (one: ResolvedAwsCredentials): number => one.expiration === undefined ? Number.POSITIVE_INFINITY : one.expiration.getTime() - now();
  let current: ResolvedAwsCredentials | undefined, pending: Promise<ResolvedAwsCredentials> | undefined, again = 0;
  return async () => {
    if (current !== undefined && (left(current) > AWS_EXPIRY_WINDOW_MS || (left(current) > 0 && now() < again))) return current;
    pending ??= resolveAwsCredentials(options).finally(() => { pending = undefined; again = now() + RENEW_AGAIN_MS; });
    try {
      return (current = await pending);
    } catch (error) {
      if (current !== undefined && left(current) > 0) return current;
      throw error;
    }
  };
}

/** The AWS services whose endpoint can be configured, by the name the shared config file gives them. */
export type AwsEndpointService = "bedrock" | "bedrock_runtime" | "sso" | "sso_oidc" | "sts";

/**
 * The endpoint configured for `service`, for a VPC (private) endpoint or a proxy, or undefined for AWS's own. As the AWS CLI
 * reads it, first match wins: `AWS_ENDPOINT_URL_<SERVICE>`, `AWS_ENDPOINT_URL`, `endpoint_url` under the service's name in the
 * `[services …]` section the profile names, the profile's own `endpoint_url`. `AWS_IGNORE_CONFIGURED_ENDPOINT_URLS=true` turns all of them off.
 */
export async function resolveAwsEndpoint(service: AwsEndpointService, options: AwsEnvironmentOptions = {}): Promise<string | undefined> {
  const env = environment(options);
  if (isTrue(env.AWS_IGNORE_CONFIGURED_ENDPOINT_URLS)) return undefined;
  const fromEnv = awsEndpointInEnvironment(service, env);
  if (fromEnv !== undefined) return endpointUrl(fromEnv, `The AWS endpoint variable for ${service}`);
  // Keys and the region may stand in the environment alone, so a config file that cannot be read configures no endpoint.
  const files = await readSharedFiles(options).catch(() => undefined);
  const name = profileName(options), profile = files?.profile(name);
  if (files === undefined || profile === undefined || isTrue(profile.ignore_configured_endpoint_urls)) return undefined;
  const services = nonEmpty(profile.services), section = services === undefined ? undefined : files.section("services", services);
  if (services !== undefined && section === undefined) {
    throw new Error(`The AWS profile "${name}" names the section [services ${services}], which the shared config file does not have.`);
  }
  const configured = nonEmpty(section?.[`${service}.endpoint_url`]) ?? nonEmpty(profile.endpoint_url);
  return configured === undefined ? undefined : endpointUrl(configured, `endpoint_url of the AWS profile "${name}" for ${service}`);
}

/** The endpoint the environment alone configures, unchecked, for a caller that cannot wait for the config file. */
export function awsEndpointInEnvironment(service: AwsEndpointService, env: Readonly<Record<string, string | undefined>>): string | undefined {
  if (isTrue(env.AWS_IGNORE_CONFIGURED_ENDPOINT_URLS)) return undefined;
  const own = {
    bedrock: env.AWS_ENDPOINT_URL_BEDROCK,
    bedrock_runtime: env.AWS_ENDPOINT_URL_BEDROCK_RUNTIME,
    sso: env.AWS_ENDPOINT_URL_SSO,
    sso_oidc: env.AWS_ENDPOINT_URL_SSO_OIDC,
    sts: env.AWS_ENDPOINT_URL_STS
  }[service];
  return nonEmpty(own) ?? nonEmpty(env.AWS_ENDPOINT_URL);
}

function endpointUrl(value: string, what: string): string {
  const url = URL.canParse(value) ? new URL(value) : undefined;
  if (url === undefined || (url.protocol !== "https:" && url.protocol !== "http:") || url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") {
    throw new Error(`${what} must be an http or https URL with no user name, query or fragment, such as https://vpce-….bedrock-runtime.us-east-1.vpce.amazonaws.com.`);
  }
  return value;
}

/** The two shared files, read once. */
interface SharedFiles {
  profile(name: string): Record<string, string> | undefined;
  /** A section of the config file that is no profile: `[sso-session name]` or `[services name]`, a sub-setting as `service.setting`. */
  section(kind: "sso-session" | "services", name: string): Record<string, string> | undefined;
}

async function readSharedFiles(options: AwsEnvironmentOptions): Promise<SharedFiles> {
  const paths = awsSharedConfigPaths(environment(options));
  const read = options.readFile ?? readFileIfPresent;
  const [configText, credentialsText] = await Promise.all([read(paths.config), read(paths.credentials)]);
  const config = parseAwsSharedConfig(configText ?? "", "config"), credentials = parseAwsSharedConfig(credentialsText ?? "", "credentials");
  const sections = otherSections(configText ?? "");
  return {
    profile: (name) => config.has(name) || credentials.has(name) ? { ...config.get(name), ...credentials.get(name) } : undefined,
    section: (kind, name) => sections.get(`${kind} ${name}`)
  };
}

function otherSections(text: string): Map<string, Record<string, string>> {
  const sections = new Map<string, Record<string, string>>();
  let current: Record<string, string> | undefined, parent = "";
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#") || line.startsWith(";")) continue;
    const header = /^\[(.*)\]$/.exec(line);
    if (header !== null) {
      const named = /^(sso-session|services)\s+(.+)$/.exec(header[1]!.trim());
      current = named === null ? undefined : {};
      if (named !== null) sections.set(`${named[1]!} ${named[2]!.trim()}`, current!);
      parent = "";
      continue;
    }
    const equals = line.indexOf("=");
    if (current === undefined || equals <= 0) continue;
    const key = line.slice(0, equals).trim().toLowerCase(), value = line.slice(equals + 1).trim(), indented = /^[ \t]/.test(rawLine);
    if (!indented) parent = value === "" ? key : "";
    if (value !== "") current[indented && parent !== "" ? `${parent}.${key}` : key] = value;
  }
  return sections;
}

const isTrue = (value: string | undefined): boolean => value?.trim().toLowerCase() === "true";

/** The credentials of one profile, in the order the AWS SDKs look, or undefined when it names no source. `visited`: the profiles whose roles led here. */
async function credentialsOfProfile(options: AwsEnvironmentOptions, files: SharedFiles, name: string, visited: ReadonlySet<string>): Promise<ResolvedAwsCredentials | undefined> {
  const profile = files.profile(name);
  if (profile === undefined) return undefined;
  const setting = (key: string): string | undefined => nonEmpty(ownField(profile, key));
  const keys = staticKeys(setting("aws_access_key_id"), setting("aws_secret_access_key"), setting("aws_session_token"));
  if (keys !== undefined && visited.size > 0) return { ...keys, source: `profile ${name}` };
  const arn = setting("role_arn"), from = setting("source_profile"), kind = setting("credential_source");
  if (arn !== undefined && (from === undefined) !== (kind === undefined)) {
    if (setting("mfa_serial") !== undefined) {
      throw new Error(`The role of the AWS profile "${name}" asks for an MFA code (mfa_serial), which Omega cannot ask for. Export temporary credentials, or pass a credential provider.`);
    }
    const source = from === undefined ? environmentKeys(options, name, kind!) : await sourceCredentials(options, files, name, from, visited);
    return { ...await (await sources()).assumeAwsRole(ioOf(options), roleOf(options, name, arn, setting), source), source: `profile ${name} (assumed role)` };
  }
  if (keys !== undefined) return { ...keys, source: `profile ${name}` };
  const tokenFile = setting("web_identity_token_file"), line = setting("credential_process");
  if (arn !== undefined && tokenFile !== undefined) {
    return { ...await (await sources()).assumeAwsRoleWithWebIdentity(ioOf(options), roleOf(options, name, arn, setting), tokenFile), source: `profile ${name} (web identity)` };
  }
  if (line !== undefined) return { ...await (await sources()).awsProcessCredentials(ioOf(options), line, name), source: `profile ${name} (credential_process)` };
  if (["sso_session", "sso_start_url", "sso_account_id", "sso_role_name"].some((key) => setting(key) !== undefined)) {
    return { ...await ssoCredentials(options, files, name, setting), source: `profile ${name} (IAM Identity Center)` };
  }
  return undefined;
}

async function sourceCredentials(options: AwsEnvironmentOptions, files: SharedFiles, name: string, from: string, visited: ReadonlySet<string>): Promise<AwsCredentials> {
  if (visited.has(from)) throw new Error(`The source_profile settings of the AWS profiles lead in a circle: ${[...visited, from].join(", ")}.`);
  const found = await credentialsOfProfile(options, files, from, new Set([...visited, from]));
  if (found === undefined) throw new Error(`The AWS profile "${name}" takes its role from source_profile "${from}", which has no credentials that Omega can read.`);
  return found;
}

function environmentKeys(options: AwsEnvironmentOptions, name: string, kind: string): AwsCredentials {
  if (kind !== "Environment") {
    throw new Error(`The AWS profile "${name}" gets its role from credential_source = ${kind}, which Omega does not read. Pass a credential provider instead, for example fromNodeProviderChain() from @aws-sdk/credential-providers.`);
  }
  const env = environment(options);
  const keys = staticKeys(nonEmpty(env.AWS_ACCESS_KEY_ID), nonEmpty(env.AWS_SECRET_ACCESS_KEY), nonEmpty(env.AWS_SESSION_TOKEN));
  if (keys === undefined) throw new Error(`The AWS profile "${name}" has credential_source = Environment: set AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY.`);
  return keys;
}

function staticKeys(accessKeyId: string | undefined, secretAccessKey: string | undefined, sessionToken: string | undefined): AwsCredentials | undefined {
  if (accessKeyId === undefined || secretAccessKey === undefined) return undefined;
  return { accessKeyId, secretAccessKey, ...(sessionToken !== undefined ? { sessionToken } : {}) };
}

async function environmentWebIdentity(options: AwsEnvironmentOptions): Promise<ResolvedAwsCredentials | undefined> {
  const env = environment(options), tokenFile = nonEmpty(env.AWS_WEB_IDENTITY_TOKEN_FILE), arn = nonEmpty(env.AWS_ROLE_ARN);
  if (tokenFile === undefined || arn === undefined) return undefined;
  const sessionName = nonEmpty(env.AWS_ROLE_SESSION_NAME);
  const role: AwsRole = { arn, region: stsRegion(options, undefined), profile: "AWS_ROLE_ARN", ...(sessionName !== undefined ? { sessionName } : {}) };
  return { ...await (await sources()).assumeAwsRoleWithWebIdentity(ioOf(options), role, tokenFile), source: "environment (web identity)" };
}

async function ssoCredentials(options: AwsEnvironmentOptions, files: SharedFiles, name: string, setting: (key: string) => string | undefined): Promise<ExpiringAwsCredentials> {
  const session = setting("sso_session"), section = session === undefined ? undefined : files.section("sso-session", session);
  if (session !== undefined && section === undefined) {
    throw new Error(`The AWS profile "${name}" names the section [sso-session ${session}], which the shared config file does not have. Run: aws configure sso`);
  }
  const signIn = (key: string): string | undefined => session === undefined ? setting(key) : nonEmpty(section?.[key]);
  const startUrl = signIn("sso_start_url"), region = signIn("sso_region"), accountId = setting("sso_account_id"), roleName = setting("sso_role_name");
  if (startUrl === undefined || region === undefined || accountId === undefined || roleName === undefined) {
    const missing = Object.entries({ sso_start_url: startUrl, sso_region: region, sso_account_id: accountId, sso_role_name: roleName }).flatMap(([key, value]) => value === undefined ? [key] : []);
    throw new Error(`The AWS profile "${name}" signs in through IAM Identity Center and lacks ${missing.join(", ")}. Run: aws configure sso`);
  }
  return (await sources()).awsSsoCredentials(ioOf(options), { ...(session !== undefined ? { session } : {}), startUrl, region, accountId, roleName, profile: name });
}

function roleOf(options: AwsEnvironmentOptions, name: string, arn: string, setting: (key: string) => string | undefined): AwsRole {
  const sessionName = setting("role_session_name"), externalId = setting("external_id"), durationSeconds = setting("duration_seconds");
  return {
    arn, region: stsRegion(options, setting("region")), profile: `the AWS profile "${name}"`,
    ...(sessionName !== undefined ? { sessionName } : {}), ...(externalId !== undefined ? { externalId } : {}), ...(durationSeconds !== undefined ? { durationSeconds } : {})
  };
}

function stsRegion(options: AwsEnvironmentOptions, own: string | undefined): string {
  const env = environment(options);
  return own ?? nonEmpty(ownField(options, "region")) ?? nonEmpty(env.AWS_REGION) ?? nonEmpty(env.AWS_DEFAULT_REGION) ?? "us-east-1";
}

function ioOf(options: AwsEnvironmentOptions): AwsCredentialIo {
  const env = environment(options);
  return {
    env,
    home: nonEmpty(env.HOME) ?? nonEmpty(env.USERPROFILE) ?? homedir(),
    readFile: options.readFile ?? readFileIfPresent,
    writeFile: options.writeFile ?? (options.readFile === undefined ? async (path, text) => (await sources()).writeOwnerFile(path, text) : undefined),
    fetch: options.fetch,
    runProcess: options.runProcess ?? (async (command) => (await sources()).runAwsProcess(env)(command)),
    now: options.now ?? (() => new Date()),
    endpoint: (service) => resolveAwsEndpoint(service, options)
  };
}
