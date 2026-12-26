/**
 * The credentials in the environment. This is not part of stored-secret-values.ts because it loads @omega/core, and the
 * connect store, which starts without it, imports that file.
 */
import { environmentSecretValues } from "./known-secret-values.js";
import { registeredCredentialValues, SAVED_VALUE_FLOOR } from "./stored-secret-values.js";

/** {@link environmentSecretValues}, and the values of the variables that registerCredentialVariables names. */
export function credentialEnvironmentValues(
  env: NodeJS.ProcessEnv = process.env,
  passphrase = false,
): string[] {
  const values = environmentSecretValues(env, passphrase);
  for (const value of registeredCredentialValues(env)) {
    for (const form of [value, value.trim()])
      if (form.length >= SAVED_VALUE_FLOOR && !values.includes(form)) values.push(form);
  }
  return values;
}
