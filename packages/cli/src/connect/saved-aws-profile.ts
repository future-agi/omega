// Loaded by `omega auth status` before the rest of Omega: nothing here may bring in more than Node and the two files below.
import { readFileSync } from "node:fs";
import path from "node:path";
import { ownField } from "../own-fields.js";
import { connectHomeDir } from "./store.js";

/**
 * Amazon Bedrock with a profile of the AWS CLI. Omega keeps the name of the profile and no key: @omega/core reads the
 * credentials from the AWS files, and again after AWS refused them, so an open chat goes on after `aws sso login`.
 */
export interface SavedAwsProfile {
  readonly profile: string;
  /** Only when it was given at the sign-in; else the profile's own region counts. */
  readonly region?: string;
}

export const awsProfileFile = (env: NodeJS.ProcessEnv): string =>
  path.join(connectHomeDir(env), "aws-profile.json");

/** A name as the AWS files can hold it. The line of a control character would be another section. */
export const isAwsName = (value: unknown): value is string =>
  typeof value === "string" && /^[^\p{Cc}[\]]{1,256}$/u.test(value) && value.trim() === value;
export const isAwsRegion = (value: unknown): value is string =>
  typeof value === "string" && /^[a-z]{2}(?:-[a-z]+)+-\d{1,2}$/u.test(value);

/** The profile that `omega login bedrock` saved. A file that cannot be read counts as none. */
export function savedAwsProfile(env: NodeJS.ProcessEnv): SavedAwsProfile | undefined {
  try {
    const saved: unknown = JSON.parse(readFileSync(awsProfileFile(env), "utf8"));
    if (saved === null || typeof saved !== "object") return undefined;
    const fields = saved as Record<string, unknown>;
    const profile = ownField(fields, "profile");
    const region = ownField(fields, "region");
    return isAwsName(profile) ? { profile, ...(isAwsRegion(region) ? { region } : {}) } : undefined;
  } catch {
    return undefined;
  }
}

/** The first of the variables that choose other AWS credentials than the saved profile. */
export function awsChosenInEnvironment(env: NodeJS.ProcessEnv): string | undefined {
  const isSet = (name: string): boolean => Boolean(env[name]?.trim());
  if (isSet("AWS_BEARER_TOKEN_BEDROCK")) return "AWS_BEARER_TOKEN_BEDROCK";
  if (isSet("AWS_ACCESS_KEY_ID") && isSet("AWS_SECRET_ACCESS_KEY")) return "AWS_ACCESS_KEY_ID";
  return isSet("AWS_PROFILE") ? "AWS_PROFILE" : undefined;
}

/**
 * `env` for a request to Bedrock: with the saved profile, unless the environment chooses credentials itself, which comes
 * first as for every other provider.
 */
export function withSavedAwsProfile(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const saved = awsChosenInEnvironment(env) === undefined ? savedAwsProfile(env) : undefined;
  if (saved === undefined) return env;
  const region = ownField(saved, "region");
  const hasRegion = Boolean(env.AWS_REGION?.trim() || env.AWS_DEFAULT_REGION?.trim());
  return {
    ...env,
    AWS_PROFILE: saved.profile,
    ...(region !== undefined && !hasRegion ? { AWS_REGION: region } : {}),
  };
}
