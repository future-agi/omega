/**
 * Services with an address of their own are asked for their models before a typed name is read as one of a company that is not connected.
 * A service that was added without its list (`/provider add` and no `--discover`) has names here that nobody has read yet.
 */
import { loadModelRegistry } from "../../connect/model-registry-overlay.js";
import { runModelRegistryArgv } from "./model-registry-slash.js";
import type { TuiModelOption } from "./types.js";

/** A person waits for the answer. */
const ANSWER_MS = 2_500;

interface Host {
  readonly env?: NodeJS.ProcessEnv;
  readonly cwd?: string;
  readonly fetch?: typeof fetch;
}

/** The connected services that the person added with an address. `isOwnFile`: only those of the person's own file, not of the project's. */
export function ownServicesOf(
  options: readonly TuiModelOption[],
  host: Host,
  { isOwnFile = false }: { readonly isOwnFile?: boolean } = {},
): readonly string[] {
  const { providers } = loadModelRegistry({
    ...(host.env !== undefined ? { env: host.env } : {}),
    ...(host.cwd !== undefined ? { projectRoot: host.cwd } : {}),
  });
  return options
    .filter(
      (option) =>
        option.configured &&
        option.waiting !== true &&
        providers.some(({ id, layer }) => id === option.vendor && (!isOwnFile || layer === "global")),
    )
    .map(({ vendor }) => vendor);
}

/** Reads the lists of these services anew, each with its own key at its own address. */
export async function readListsOf(services: readonly string[], host: Host): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<void>((done) => {
    timer = setTimeout(done, ANSWER_MS);
  });
  const asked = Promise.all(
    services.map((id) =>
      runModelRegistryArgv(["providers", "discover", id, "--json"], host).catch(() => ""),
    ),
  );
  await Promise.race([asked, late]);
  clearTimeout(timer);
}
