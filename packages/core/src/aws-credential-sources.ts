/**
 * aws-credential-sources.ts — the AWS credentials a profile does not hold itself: IAM Identity Center (SSO), an assumed
 * role, a web identity token and a `credential_process`. `aws-credentials.ts` decides which of them a profile uses; each
 * function here asks one of them, with no AWS SDK, and says what to do when it cannot answer.
 *
 * The requests are the ones the AWS SDKs send: `AssumeRole` and `AssumeRoleWithWebIdentity` of the STS query API,
 * `GetRoleCredentials` of the SSO portal, and `CreateToken` of SSO OIDC to renew a sign-in that is about to end. No error
 * of this file holds a key, a token or what a `credential_process` printed.
 */

import { createHash, randomBytes, randomUUID } from "node:crypto";
import { chmod, rename, rm, writeFile as writeFileAsync } from "node:fs/promises";
import type { AwsCredentials } from "@omega/memory/backends";
import { signAwsRequest } from "./aws-sigv4.js";
import { ownField } from "./own-fields.js";
import { execFile } from "./own-programs.js";
import { hostRegion, withoutTrailingSlashes } from "./path-segment.js";
import { redactSecretsInText } from "./secret-redaction.js";

/** Credentials that end at `expiration`; without one they last until somebody changes them. */
export interface ExpiringAwsCredentials extends AwsCredentials {
  readonly expiration?: Date;
}

/** What the sources reach outside this process. */
export interface AwsCredentialIo {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly home: string;
  readonly readFile: (path: string) => Promise<string | undefined>;
  /** Saves a renewed SSO sign-in. Absent, it is used and not saved. */
  readonly writeFile: ((path: string, text: string) => Promise<void>) | undefined;
  /** Absent, the global `fetch`. */
  readonly fetch: typeof fetch | undefined;
  readonly runProcess: (command: string) => Promise<string>;
  readonly now: () => Date;
  /** The configured endpoint of a service (`sts`, `sso`, `sso_oidc`), or undefined for AWS's own. */
  readonly endpoint: (service: "sso" | "sso_oidc" | "sts") => Promise<string | undefined>;
}

/** One `[sso-session …]` section, or the same settings written in a profile. */
export interface AwsSsoSignIn {
  /** The session's name. Absent when the profile itself holds `sso_start_url`: such a sign-in is not renewed. */
  readonly session?: string;
  readonly startUrl: string;
  readonly region: string;
  readonly accountId: string;
  readonly roleName: string;
  /** The profile to name in `aws sso login --profile …`. */
  readonly profile: string;
}

export interface AwsRole {
  readonly arn: string;
  readonly sessionName?: string;
  readonly externalId?: string;
  readonly durationSeconds?: string;
  readonly region: string;
  readonly profile: string;
}

const REQUEST_TIMEOUT_MS = 30_000;
const PROCESS_TIMEOUT_MS = 60_000;
/** A sign-in or a key is renewed when it has less than this left, as the AWS SDKs do. */
export const AWS_EXPIRY_WINDOW_MS = 5 * 60_000;

/** `https://<service>.<region>.amazonaws.com`, with the suffix of the China regions. */
export function awsServiceHost(service: string, region: string): string {
  const name = hostRegion(region, "The AWS region");
  return `https://${service}.${name}.amazonaws.com${name.startsWith("cn-") ? ".cn" : ""}`;
}

/** Asks STS for the credentials of `role`, signed with the credentials that may assume it. */
export async function assumeAwsRole(
  io: AwsCredentialIo,
  role: AwsRole,
  source: AwsCredentials,
): Promise<ExpiringAwsCredentials> {
  return askSts(
    io,
    role,
    {
      Action: "AssumeRole",
      RoleArn: role.arn,
      RoleSessionName: role.sessionName ?? `omega-${randomUUID()}`,
      ...(role.externalId !== undefined ? { ExternalId: role.externalId } : {}),
      ...(role.durationSeconds !== undefined ? { DurationSeconds: role.durationSeconds } : {}),
    },
    source,
  );
}

/** Exchanges the web identity token in `tokenFile` (a Kubernetes service account, a CI job) for the credentials of `role`. */
export async function assumeAwsRoleWithWebIdentity(
  io: AwsCredentialIo,
  role: AwsRole,
  tokenFile: string,
): Promise<ExpiringAwsCredentials> {
  const token = (await io.readFile(tokenFile))?.trim();
  if (token === undefined || token === "") {
    throw new Error(
      `The web identity token file ${tokenFile} of ${role.profile} is ${token === undefined ? "missing" : "empty"}.`,
    );
  }
  return askSts(io, role, {
    Action: "AssumeRoleWithWebIdentity",
    RoleArn: role.arn,
    RoleSessionName: role.sessionName ?? `omega-${randomUUID()}`,
    WebIdentityToken: token,
    ...(role.durationSeconds !== undefined ? { DurationSeconds: role.durationSeconds } : {}),
  });
}

async function askSts(
  io: AwsCredentialIo,
  role: AwsRole,
  fields: Record<string, string>,
  source?: AwsCredentials,
): Promise<ExpiringAwsCredentials> {
  const url = `${withoutTrailingSlashes((await io.endpoint("sts")) ?? awsServiceHost("sts", role.region))}/`;
  const body = new URLSearchParams({ ...fields, Version: "2011-06-15" }).toString();
  const headers: Record<string, string> = {
    "content-type": "application/x-www-form-urlencoded; charset=utf-8",
    accept: "text/xml",
  };
  if (source !== undefined) {
    Object.assign(
      headers,
      signAwsRequest(
        { method: "POST", url, headers, body },
        {
          credentials: source,
          region: role.region,
          service: "sts",
          date: io.now(),
          contentSha256Header: true,
        },
      ).headers,
    );
  }
  const what = `AWS STS did not give the credentials of the role ${role.arn} (${role.profile})`;
  const response = await send(io, what, url, { method: "POST", headers, body });
  const text = await response.text();
  if (!response.ok) {
    // A refused signature is answered with what was signed, the session token among it.
    const inUse = [source?.secretAccessKey, source?.sessionToken, fields["WebIdentityToken"]];
    const reason = [xmlText(text, "Code"), xmlText(text, "Message")]
      .filter((part) => part !== undefined)
      .map((part) => redactSecretsInText(withoutValues(part, inUse)))
      .join(": ");
    throw new Error(`${what}: ${response.status}${reason === "" ? "" : ` ${reason}`}`);
  }
  return checked(what, {
    accessKeyId: xmlText(text, "AccessKeyId"),
    secretAccessKey: xmlText(text, "SecretAccessKey"),
    sessionToken: xmlText(text, "SessionToken"),
    expiration: xmlText(text, "Expiration"),
  });
}

/** Asks the SSO portal for the credentials of a role, with the sign-in `aws sso login` left in `~/.aws/sso/cache`. */
export async function awsSsoCredentials(
  io: AwsCredentialIo,
  signIn: AwsSsoSignIn,
): Promise<ExpiringAwsCredentials> {
  const accessToken = await ssoAccessToken(io, signIn);
  const base = withoutTrailingSlashes(
    (await io.endpoint("sso")) ?? awsServiceHost("portal.sso", signIn.region),
  );
  const query = new URLSearchParams({
    account_id: signIn.accountId,
    role_name: signIn.roleName,
  }).toString();
  const what = `IAM Identity Center did not give the credentials of the role ${signIn.roleName} in the account ${signIn.accountId}`;
  const response = await send(io, what, `${base}/federation/credentials?${query}`, {
    method: "GET",
    headers: { accept: "application/json", "x-amz-sso_bearer_token": accessToken },
  });
  if (response.status === 401) throw signInAgain(signIn, "is no longer valid");
  if (!response.ok) {
    throw new Error(
      `${what}: ${response.status}. Check sso_account_id and sso_role_name of the profile "${signIn.profile}".`,
    );
  }
  const given = record(ownField(record(await json(response)), "roleCredentials"));
  return checked(what, {
    accessKeyId: ownField(given, "accessKeyId"),
    secretAccessKey: ownField(given, "secretAccessKey"),
    sessionToken: ownField(given, "sessionToken"),
    expiration: ownField(given, "expiration"),
  });
}

/** Renewals under way, by cache file: two providers of one process never spend the same refresh token twice. */
const renewals = new Map<string, Promise<string | undefined>>();

async function ssoAccessToken(io: AwsCredentialIo, signIn: AwsSsoSignIn): Promise<string> {
  const file = awsSsoCachePath(io.home, signIn.session ?? signIn.startUrl);
  let saved: Record<string, unknown>;
  try {
    const text = await io.readFile(file);
    if (text === undefined) throw signInAgain(signIn, "was not found");
    saved = record(JSON.parse(text));
  } catch (error) {
    throw error instanceof AwsSignInError ? error : signInAgain(signIn, "cannot be read");
  }
  const token = words(ownField(saved, "accessToken")),
    ends = timeOf(ownField(saved, "expiresAt"));
  if (token === undefined || ends === undefined) throw signInAgain(signIn, "is not complete");
  const left = ends.getTime() - io.now().getTime();
  if (left > AWS_EXPIRY_WINDOW_MS) return token;
  if (signIn.session !== undefined) {
    let renewal = renewals.get(file);
    if (renewal === undefined) {
      renewal = renewSsoToken(io, signIn, file, saved).finally(() => renewals.delete(file));
      renewals.set(file, renewal);
    }
    const renewed = await renewal;
    if (renewed !== undefined) return renewed;
  }
  if (left > 0) return token;
  throw signInAgain(signIn, "has expired");
}

/** The access token of a renewed sign-in, saved for the AWS CLI too, or undefined when it cannot be renewed. */
async function renewSsoToken(
  io: AwsCredentialIo,
  signIn: AwsSsoSignIn,
  file: string,
  saved: Record<string, unknown>,
): Promise<string | undefined> {
  const clientId = words(ownField(saved, "clientId")),
    clientSecret = words(ownField(saved, "clientSecret"));
  const refreshToken = words(ownField(saved, "refreshToken"));
  if (clientId === undefined || clientSecret === undefined || refreshToken === undefined)
    return undefined;
  let answer: Record<string, unknown>;
  try {
    const base = withoutTrailingSlashes(
      (await io.endpoint("sso_oidc")) ?? awsServiceHost("oidc", signIn.region),
    );
    const response = await send(io, "The sign-in was not renewed", `${base}/token`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ clientId, clientSecret, grantType: "refresh_token", refreshToken }),
    });
    if (!response.ok) return undefined;
    answer = record(await json(response));
  } catch {
    return undefined; // the token that is saved may still be good; the caller looks
  }
  const accessToken = words(ownField(answer, "accessToken")),
    seconds = ownField(answer, "expiresIn");
  if (accessToken === undefined || typeof seconds !== "number" || !Number.isFinite(seconds))
    return undefined;
  const next = {
    ...saved,
    accessToken,
    expiresAt: new Date(io.now().getTime() + seconds * 1000).toISOString(),
    refreshToken: words(ownField(answer, "refreshToken")) ?? refreshToken,
  };
  try {
    await io.writeFile?.(file, JSON.stringify(next, null, 2));
  } catch {
    // A read-only home directory: the token is good for this process, and the next one signs in again.
  }
  return accessToken;
}

/** `~/.aws/sso/cache/<sha1 of the session name, or of the start URL>.json`, where the AWS CLI keeps a sign-in. */
export function awsSsoCachePath(home: string, key: string): string {
  return [
    home,
    ".aws",
    "sso",
    "cache",
    `${createHash("sha1").update(key).digest("hex")}.json`,
  ].join("/");
}

/** An SSO sign-in that is missing or over; the message holds the command that signs in. */
export class AwsSignInError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AwsSignInError";
  }
}

function signInAgain(signIn: AwsSsoSignIn, state: string): AwsSignInError {
  // The name comes from a file, and a shell runs `…` and $(…) inside double quotes too.
  const name = /^[\w.@+-]+$/u.test(signIn.profile)
    ? signIn.profile
    : /^[\w.@+ -]+$/u.test(signIn.profile)
      ? `"${signIn.profile}"`
      : "PROFILE";
  return new AwsSignInError(
    `The AWS sign-in (IAM Identity Center) of the profile "${signIn.profile}" ${state}. Sign in with: aws sso login --profile ${name}`,
  );
}

/** Runs the `credential_process` of a profile and reads the credentials it prints. */
export async function awsProcessCredentials(
  io: AwsCredentialIo,
  command: string,
  profile: string,
): Promise<ExpiringAwsCredentials> {
  const what = `The credential_process of the AWS profile "${profile}"`;
  const printed = await io.runProcess(command).catch((error: unknown) => {
    const code = ownField(record(error), "code"),
      killed = ownField(record(error), "killed") === true;
    throw new Error(
      `${what} ${killed ? "took too long and was stopped" : `failed${typeof code === "number" ? ` with exit code ${code}` : ""}`}. Run it in a terminal to see why.`,
    );
  });
  let given: Record<string, unknown>;
  try {
    given = record(JSON.parse(printed.trim()));
  } catch {
    throw new Error(`${what} did not print JSON.`);
  }
  if (ownField(given, "Version") !== 1) throw new Error(`${what} did not print "Version": 1.`);
  const credentials = checked(
    what,
    {
      accessKeyId: ownField(given, "AccessKeyId"),
      secretAccessKey: ownField(given, "SecretAccessKey"),
      sessionToken: ownField(given, "SessionToken"),
      expiration: ownField(given, "Expiration"),
    },
    false,
  );
  if (
    credentials.expiration !== undefined &&
    credentials.expiration.getTime() <= io.now().getTime()
  ) {
    throw new Error(`${what} printed credentials that have expired.`);
  }
  return credentials;
}

/** Runs a line in the system's shell, as the AWS SDKs run a `credential_process`, and gives what it printed. */
export function runAwsProcess(
  env: Readonly<Record<string, string | undefined>>,
): (command: string) => Promise<string> {
  return (command) =>
    new Promise((resolve, reject) => {
      const own = { ...env, PATH: env.PATH ?? process.env.PATH };
      // As Node's `exec` does it; on Windows a bare name in the line is looked for on PATH only, not in the open folder.
      const onWindows = process.platform === "win32";
      execFile(
        onWindows ? (process.env.comspec ?? "cmd.exe") : "/bin/sh",
        onWindows ? ["/d", "/s", "/c", `"${command}"`] : ["-c", command],
        {
          windowsVerbatimArguments: onWindows,
          env: own,
          timeout: PROCESS_TIMEOUT_MS,
          maxBuffer: 1024 * 1024,
          windowsHide: true,
          encoding: "utf8",
        },
        (error, stdout) => {
          if (error === null) resolve(stdout);
          else reject(error);
        },
      );
    });
}

/** Writes a file that only its owner may read, whole or not at all. */
export async function writeOwnerFile(path: string, text: string): Promise<void> {
  const temporary = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    await writeFileAsync(temporary, text, { mode: 0o600, flag: "wx" });
    await chmod(temporary, 0o600);
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

async function send(
  io: AwsCredentialIo,
  what: string,
  url: string,
  init: RequestInit,
): Promise<Response> {
  try {
    // A redirect would carry a token or a signature to another host.
    return await (io.fetch ?? fetch)(url, {
      ...init,
      redirect: "error",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    const reason =
      error instanceof Error && error.name === "TimeoutError"
        ? "no answer in 30 seconds"
        : "the request failed";
    throw new Error(`${what}: ${reason} (${new URL(url).host}).`);
  }
}

async function json(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return undefined;
  }
}

function checked(
  what: string,
  given: Record<"accessKeyId" | "secretAccessKey" | "sessionToken" | "expiration", unknown>,
  temporary = true,
): ExpiringAwsCredentials {
  const accessKeyId = words(given.accessKeyId),
    secretAccessKey = words(given.secretAccessKey),
    sessionToken = words(given.sessionToken);
  const expiration = timeOf(given.expiration);
  if (
    accessKeyId === undefined ||
    secretAccessKey === undefined ||
    (temporary && (sessionToken === undefined || expiration === undefined))
  ) {
    throw new Error(`${what}: the answer holds no complete credentials.`);
  }
  if (
    given.expiration !== undefined &&
    given.expiration !== null &&
    given.expiration !== "" &&
    expiration === undefined
  ) {
    throw new Error(`${what}: the answer names no readable end of the credentials.`);
  }
  return {
    accessKeyId,
    secretAccessKey,
    ...(sessionToken !== undefined ? { sessionToken } : {}),
    ...(expiration !== undefined ? { expiration } : {}),
  };
}

/** A time in milliseconds or as text. The AWS CLI of version 1 ends it with `UTC` where ISO 8601 has `Z`. */
function timeOf(value: unknown): Date | undefined {
  const time =
    typeof value === "number"
      ? new Date(value)
      : typeof value === "string"
        ? new Date(value.replace(/UTC$/u, "Z"))
        : undefined;
  return time === undefined || Number.isNaN(time.getTime()) ? undefined : time;
}

function words(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** `text` without these values, also where XML or the body of a request writes them differently. */
function withoutValues(text: string, values: readonly (string | undefined)[]): string {
  const forms = values.flatMap((value) =>
    value === undefined || value === ""
      ? []
      : [
          value,
          new URLSearchParams([["", value]]).toString().slice(1),
          value.replaceAll("&", "&amp;"),
        ],
  );
  return forms.reduce((left, form) => left.replaceAll(form, "[redacted]"), text);
}
function xmlText(text: string, name: string): string | undefined {
  return new RegExp(`<${name}>([^<]*)</${name}>`, "u").exec(text)?.[1];
}
