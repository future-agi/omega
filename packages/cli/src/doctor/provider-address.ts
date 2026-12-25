// `omega doctor`'s row for a project whose agent gets a provider's key from `omega serve` without the address that is set for that key, because a
// list of names leaves the address out. It names the host that the key goes to. No row when there is nothing to say.
import { existsSync } from "node:fs";
import path from "node:path";
import { readJsonFileSync } from "../json-file.js";
import { ownField } from "../own-fields.js";
import { serveAddressLeftOut } from "../deploy-provider-settings.js";
import type { DoctorCheckResult } from "./checks.js";

export const DOCTOR_PROVIDER_ADDRESS_ID = "provider-address";

/** The names in `bridge.env` of the folder's omega.studio.json; none when there is no such list, or none that can be read. */
function bridgeEnvNames(workspaceRoot: string): readonly string[] {
  const file = path.join(workspaceRoot, "omega.studio.json");
  if (!existsSync(file)) return [];
  try {
    const names = ownField(ownField(readJsonFileSync(file), "bridge"), "env");
    return Array.isArray(names)
      ? names.filter((name): name is string => typeof name === "string")
      : [];
  } catch {
    return [];
  }
}

export function withProviderAddressRow(
  rows: readonly DoctorCheckResult[],
  env: NodeJS.ProcessEnv,
  workspaceRoot: string,
): readonly DoctorCheckResult[] {
  const names = bridgeEnvNames(workspaceRoot);
  if (names.length === 0 && ownField(env, "OMEGA_BRIDGE_ENV_PASSTHROUGH") === undefined)
    return rows;
  const found = serveAddressLeftOut(names, env);
  if (found === undefined) return rows;
  return [
    ...rows,
    {
      id: DOCTOR_PROVIDER_ADDRESS_ID,
      group: "project",
      label: "provider address",
      status: "warn",
      measured: `omega serve: ${found.message}`,
      expected: "a key is listed together with the address that is set for it",
      fixHint: found.hint,
    },
  ];
}
