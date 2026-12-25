/**
 * `omega hub publish [folder]`: send an entry to the Hub registry for review.
 *
 * 1. The folder must be named for its `id` and carry `version` and `disclosure`.
 * 2. The Hub token is checked with `GET /me` before anything slow happens; it names the publisher.
 * 3. The local rules run first, R1-R15 exactly as `omega hub check` runs them (the folder's parent is
 *    treated as the hub folder), and any failure stops the publish.
 * 3a. A registry remix (`remix_of: "publisher/name@version"`, as `omega hub new --from hub:` writes
 *    it) must name an approved, listed version that is not on the blocklist, and its summary must
 *    start "Derived from publisher/name."; the registry checks the same (U5, U6).
 * 4. The folder is packed into the canonical bundle (`packEntry`, the same bytes the registry's
 *    checker writes) and uploaded as a `cli` submission, with the id and version as hints.
 *
 * Nothing is public after this: the registry runs its own checks, then a Future AGI maintainer
 * approves, asks for changes or rejects. The command prints the submission id and its status page;
 * `--wait` follows it until the automated checks finish.
 */
import path from "node:path";
import { REGISTRY_REMIX, packEntry, publishFindings, readManifest } from "@omega/hub";
import { checkCommand } from "../hub-check.js";
import type { HubCheckout } from "../hub-runner.js";
import { matchBlocked, refreshBlocklist, refreshQuietly } from "./blocklist.js";
import type { RegistryClient } from "./client.js";
import { formatRef, type HubRef } from "./refs.js";
import { describeTier, isRefused, resolveVersion } from "./resolve.js";
import { NOT_PUBLISHED, renderSubmission, waitForSubmission } from "./submissions.js";

export interface PublishOptions {
  readonly dir?: string;
  readonly publisher?: string;
  readonly notes?: string;
  readonly wait: boolean;
}

export interface PublishIo {
  /** A client that carries the Hub token. */
  readonly client: RegistryClient;
  readonly checkout: HubCheckout;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly out: (text: string) => void;
  /** The local rules for the entry folder; the default runs `omega hub check` (R1-R15). Returns an exit code. */
  readonly checkEntry?: (dir: string, id: string) => Promise<number>;
  readonly pollMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
}

interface Me {
  readonly publishers: readonly { readonly handle: string; readonly tier: string }[];
  readonly token?: { readonly publisher: string };
}

const WAIT_LIMIT_MS = 30 * 60 * 1000;

/**
 * A registry remix (`remix_of: "publisher/name@version"`) names a version the registry will check
 * (rules U5 and U6). Ask first, through the public reads and a refreshed blocklist, so a remix of
 * something that is not an approved, listed and unblocked version is not uploaded at all.
 */
async function checkRemixTarget(target: HubRef & { version: string }, io: PublishIo): Promise<number> {
  const { out } = io;
  const label = formatRef(target);
  const refreshed = await refreshBlocklist(io.client, io.env, out);
  if ("error" in refreshed) {
    out(`Not published: ${maskEchoedValue(String(refreshed.error))}, so remix_of ${label} cannot be checked.\n`);
    return 1;
  }
  const blocked = matchBlocked(refreshed.list, { refs: [`${target.publisher}/${target.name}`] });
  if (blocked) {
    out(`Not published: remix_of names ${label}, which was removed from the Omega Hub (${blocked.category}, ${cutShaped(blocked.at, 10, DATE_SHAPE)}). Remix an entry that is still listed.\n`);
    return 1;
  }
  const resolved = await resolveVersion(io.client, target, () => undefined);
  if (isRefused(resolved)) {
    out(`Not published: remix_of names ${label}: ${resolved.message}\n`);
    return 1;
  }
  if (resolved.ref.publisher !== target.publisher || resolved.ref.name !== target.name) {
    const now = `${resolved.ref.publisher}/${resolved.ref.name}@${target.version}`;
    out(`Not published: ${target.publisher}/${target.name} moved to ${resolved.ref.publisher}/${resolved.ref.name}. Set "remix_of": "${now}" and start the summary "Derived from ${resolved.ref.publisher}/${resolved.ref.name}."\n`);
    return 1;
  }
  if (resolved.meta.status !== "approved") {
    out(`Not published: remix_of names ${label}, which is ${resolved.meta.status}. Remix an approved version that is not yanked.\n`);
    return 1;
  }
  const again = matchBlocked(refreshed.list, { digest: resolved.meta.digest, bundleSha256: resolved.meta.bundleSha256 });
  if (again) {
    out(`Not published: remix_of names ${label}, whose files are on the Hub blocklist (${again.category}, ${cutShaped(again.at, 10, DATE_SHAPE)}).\n`);
    return 1;
  }
  out(`Remix of ${label}: an approved version, not on the blocklist.\n`);
  return 0;
}

/** R1-R15 on one folder: `omega hub check` with the folder's parent as the hub folder. */
export function localChecks(checkout: HubCheckout, env: NodeJS.ProcessEnv, out: (text: string) => void) {
  return (dir: string, id: string) =>
    checkCommand({ ...checkout, hubDir: path.dirname(dir) }, { ids: [id], all: false, record: false, jobs: 1, prLabels: [], stamp: false, json: false }, { out, env });
}

export async function publishCommand(options: PublishOptions, io: PublishIo): Promise<number> {
  const { out } = io;
  const dir = path.resolve(io.cwd, options.dir ?? ".");
  const { manifest, findings } = readManifest(dir);
  if (!manifest) {
    out(`Not published: ${findings[0]?.message ?? `no omega.hub.json in ${dir}`}. Run omega hub publish <entry folder>.\n`);
    return 1;
  }
  if (path.basename(dir) !== manifest.id) {
    out(`Not published: the folder is named ${path.basename(dir)}, but the manifest id is ${manifest.id}. Rename the folder to ${manifest.id} (rule R2).\n`);
    return 1;
  }
  const missing = publishFindings(manifest, `${manifest.id}/omega.hub.json`);
  if (missing.length > 0) {
    out("Not published: the registry needs these first:\n");
    for (const item of missing) out(`  ${item.rule} ${item.file}: ${item.message}\n       fix: ${item.fix}\n`);
    return 1;
  }
  if (options.notes !== undefined && options.notes.length > 500) {
    out("Not published: --notes takes at most 500 characters.\n");
    return 2;
  }

  const me = await io.client.json<Me>("/me", isAccount, { auth: true });
  const publisher = me.token?.publisher ?? options.publisher ?? me.publishers[0]?.handle;
  if (!publisher) {
    out("Not published: your account has no publisher yet. Create one in the Future AGI app's Hub settings.\n");
    return 2;
  }
  if (options.publisher && options.publisher !== publisher) {
    out(`Not published: this Hub token publishes as ${publisher}, not ${options.publisher}. Use a token created for ${options.publisher}.\n`);
    return 2;
  }
  const tier = me.publishers.find((item) => item.handle === publisher)?.tier;
  out(`Publishing ${manifest.id}@${manifest.version} as ${publisher}${tier ? ` (${describeTier(tier)})` : ""} to ${io.client.registry}.\n`);

  out("Running the local checks (R1-R15) first.\n");
  const checked = await (io.checkEntry ?? localChecks(io.checkout, io.env, out))(dir, manifest.id);
  if (checked !== 0) {
    out("Not published: fix the findings above, then run omega hub publish again.\n");
    return 1;
  }

  const remixOf = typeof manifest.remix_of === "string" ? REGISTRY_REMIX.exec(manifest.remix_of) : null;
  if (remixOf) {
    const target = await checkRemixTarget({ publisher: remixOf[1] as string, name: remixOf[2] as string, version: remixOf[3] as string }, io);
    if (target !== 0) return target;
  } else await refreshQuietly(io.client, io.env);

  let packed: ReturnType<typeof packEntry>;
  try {
    packed = packEntry(dir);
  } catch (error) {
    out(`Not published: ${maskCaughtErrorText(error, error instanceof Error ? error.message : String(error))}\n`);
    return 1;
  }
  out(`Packed ${packed.files.length} files, ${packed.bundleBytes} bytes: bundle sha256 ${packed.bundleSha256.slice(0, 12)}…, digest ${packed.digest.slice(0, 19)}…\n`);

  const form = new FormData();
  form.set("bundle", new Blob([new Uint8Array(packed.bundle)], { type: "application/gzip" }), `${manifest.id}-${manifest.version}.tar.gz`);
  form.set("publisher", publisher);
  form.set("channel", "cli");
  form.set("name", manifest.id);
  form.set("version", String(manifest.version));
  if (options.notes) form.set("notes", options.notes);
  const created = await io.client.post<{ id: string; status: string; url?: string }>("/submissions", form, isReceipt, "The upload may have arrived: look with omega hub status before you publish again.");
  out(`Submitted ${publisher}/${manifest.id}@${manifest.version} for review: submission ${created.id} (${created.status}).\n`);
  if (created.url) out(`Status page: ${created.url}\n`);
  out(`Follow it here: omega hub status ${created.id}\nNothing is public until a Future AGI maintainer approves it.\n`);
  if (!options.wait) return 0;

  out("Waiting for the automated checks:\n");
  const sleep = io.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const last = await waitForSubmission(io.client, created.id, { pollMs: io.pollMs ?? 5000, limitMs: WAIT_LIMIT_MS, sleep, out });
  out(`\n${renderSubmission(last)}`);
  return NOT_PUBLISHED.has(last.status) || last.status === "check_error" ? 1 : 0;
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { maskCaughtErrorText, maskEchoedValue } from "../../environment-variable-name.js";

// Display cuts are masked as cut. Imported last (hoisted) so the lines above keep their numbers.
import { cutShaped, DATE_SHAPE } from "../../display-cut.js";

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { isAccount, isReceipt } from "./answers.js";
