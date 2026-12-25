// What `omega deploy` and `omega doctor` say about a provider's key and the address that belongs to it. Names only, never a value.
import {
  addressLeftOut,
  keysWithoutTheirSettings,
  type KeyWithoutSettings,
  type NameList,
} from "./provider-settings.js";

type Environment = Readonly<Record<string, string | undefined>>;
const valueIn =
  (environment: Environment) =>
  (name: string): string | undefined =>
    Object.hasOwn(environment, name) ? environment[name] : undefined;

/**
 * For `omega deploy`: one line, or none when nothing is left out. `given` are the names the deployment gets, `shell` is the environment of
 * the command. A deployment has an environment of its own, so nothing is added to it by itself.
 */
export function settingsLeftInShell(
  given: readonly string[],
  shell: Environment,
): readonly string[] {
  const names = new Set(given),
    set = valueIn(shell);
  // The deployment's own value of a name may be another one than the shell's; that it has one is enough here.
  const left = keysWithoutTheirSettings(
    names,
    (name) => (names.has(name) ? set(name) || "given" : undefined),
    set,
  );
  if (left.length === 0) return [];
  const settings = [
    ...new Set(
      left.flatMap(({ address, settings }) => [
        ...(address === undefined ? [] : [address.name]),
        ...settings,
      ]),
    ),
  ];
  const goes = left.flatMap(({ key, address }) =>
    address === undefined ? [] : [`without ${address.name}, ${key} goes to ${address.home}`],
  );
  return [
    `set here, not given to the deployment: ${settings.join(", ")}${goes.length === 0 ? "" : ` (${goes.join("; ")})`}. To give one: --env NAME=value, or --secret NAME`,
  ];
}

/** The operator's list as omega serve reads it (studio-adapter-bridge bridgeEnvPassthrough): names with commas between them. */
const operatorList = (value: string | undefined): ReadonlySet<string> | undefined =>
  value === undefined
    ? undefined
    : new Set(
        value
          .split(",")
          .map((name) => name.trim())
          .filter((name) => name !== ""),
      );

/** For `omega doctor`: where a listed key goes that `omega serve` gives the agent of this folder without its address, as it says it itself; or undefined. */
export function serveAddressLeftOut(
  bridgeEnv: readonly string[],
  environment: Environment,
): { readonly message: string; readonly hint: string } | undefined {
  const set = valueIn(environment),
    listed = operatorList(set("OMEGA_BRIDGE_ENV_PASSTHROUGH"));
  const operator = { name: "OMEGA_BRIDGE_ENV_PASSTHROUGH" as const, names: [...(listed ?? [])] },
    own = { name: "bridge.env" as const, names: [...bridgeEnv] };
  // Without an operator's list every name of bridge.env takes its value here; with one, only the names on both lists do.
  const lost = (list: NameList): KeyWithoutSettings | undefined =>
    keysWithoutTheirSettings(
      list.names.filter((name) => listed === undefined || listed.has(name)),
      (name) => (list.names.includes(name) ? set(name) : undefined),
      set,
    ).find(({ address }) => address !== undefined);
  const byOperator = lost(
      bridgeEnv.length === 0
        ? operator
        : { ...operator, names: operator.names.filter((name) => bridgeEnv.includes(name)) },
    ),
    byProject = lost(own);
  if (byOperator !== undefined) {
    const both = byProject?.address?.name === byOperator.address!.name;
    return addressLeftOut(both ? [operator, own] : [operator], byOperator.key, byOperator.address!);
  }
  return byProject === undefined
    ? undefined
    : addressLeftOut([own], byProject.key, byProject.address!);
}
