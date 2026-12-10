import { DEFAULT_RESOURCE_PREFIX, readLocalDeploySecrets } from "@omega/agent-server";
import type { DeployCommandIo } from "./deploy-command.js";
import type { DeployOutputRedactor } from "./deploy-connection-output.js";
import { environmentVariableNameForMessage } from "./environment-variable-name.js";

export class LocalSecretInputRefused extends Error {
  constructor(name: string) {
    const shown = environmentVariableNameForMessage(name);
    super(`--secret ${shown}: ${shown} is not set in this shell.`);
  }
}

export function secretScope(projectRoot: string, name: string, prefix = DEFAULT_RESOURCE_PREFIX) {
  return { projectRoot, prefix, name };
}

/** Call only for names covered by the revision proof. */
export function keptValues(scope: ReturnType<typeof secretScope>, names: readonly string[]): Record<string, string> {
  if (names.length === 0) return {};
  const stored = readLocalDeploySecrets(scope);
  return Object.fromEntries(names.filter((name) => Object.hasOwn(stored, name)).map((name) => [name, stored[name]!]));
}

export function announceKept(io: DeployCommandIo, output: DeployOutputRedactor, names: readonly string[]): void {
  if (names.length > 0) io.print(output.text(`Using the kept values of ${[...names].sort().join(", ")}.`));
}
