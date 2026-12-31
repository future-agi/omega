// The one name a run of a conversation goes by, wherever it is shown (the crumb and tab title, the versions switcher,
// the rail and the conversations list, the comparison with the run it came from, the Runs list, the history's groups,
// the Compare pickers): "Original"; a fork by the fields its edit changed and the step they belong to ("Fork: content
// changed at Research"), else by the steps it edited ("Fork: edited at Research"); a fork whose edit changed nothing by
// the run it came from ("Fork of Branch 1 · unchanged"); a replay by the step it continues after. No value an edit set is
// ever part of a name. Where a turn has branches, its place comes first (branchName): "Branch 2 · Fork: content changed
// at Research", "Branch 1 · Original". Pure, no imports: it is on the first page load.

/** One field a fork's edit changed: its key ("route.next", "input.question") and its new value (undefined: removed). */
export interface ForkEdit {
  readonly key: string;
  readonly value: unknown;
}

export interface NamedVersion {
  readonly relation: "as-written" | "fork" | "replay" | "copy" | "edit" | "retry";
  /** The steps (node ids) a fork edited. */
  readonly editedNodeIds?: readonly string[] | undefined;
  /** The step it started from (0 or null: the start); undefined when unknown. */
  readonly fromStep?: number | null | undefined;
  /** What the edit changed, when the page could read it. */
  readonly edits?: readonly ForkEdit[] | undefined;
  /** The branch it came from, when known. */
  readonly parentNumber?: number | undefined;
  /** A fork whose state at its step is the parent's: its edit changed nothing. */
  readonly unchanged?: boolean | undefined;
  /** How a step is named (the map's name, fork/StepNames.tsx); its id in words (stepWords) when not given. */
  readonly stepName?: ((id: string) => string) | undefined;
}

/** "Research", "Fetch docs": a step's id in words, as its card names it. */
export function stepWords(id: string): string {
  // A LangGraph graph's input step.
  if (id === "__start__") return "Input";
  // A step inside a nested graph ("research:deep", "research/deep"): its own last segment.
  const own = id.split(/[:/]/).filter((part) => part.trim() !== "").at(-1) ?? id;
  const words = own.replace(/[_\-.]+/g, " ").replace(/\s+/g, " ").trim();
  return words === "" ? id : words.charAt(0).toUpperCase() + words.slice(1);
}

// A field whose name reads like a secret's ("apiKey", "db_password", "auth.token"): its value is never shown.
const SECRET_NAME = /secret|passw|token|credential|cookie|authoriz|(^|[^a-z])key$|(api|private|access)[_-]?key/i;

// A value that reads like a credential: an API key ("sk-…", "pk_…", "ghp_…", "xoxb-…"), a bearer token, a JWT, an
// access key id, or a long random run with a digit in it.
const CREDENTIAL = /\b(sk[-_]|pk_|rk_|[Bb]earer\s|ghp_|gho_|github_pat_|xox[a-z]-|AKIA|ASIA|AIza|eyJ)|(?=[\w+/=-]*\d)(?=[\w+/=-]*[A-Za-z])[\w+/=-]{24,}/;

/** A field name that reads like a secret's: api_key, apiKey, password, token, secret, key. */
export function secretName(name: string): boolean {
  return SECRET_NAME.test(name);
}

/** A value shaped like a credential (a string: an API key, bearer token, JWT, access key, long random string). */
export function credentialValue(value: unknown): boolean {
  return typeof value === "string" && CREDENTIAL.test(value);
}

/** A value never to be shown in words: credential-shaped, or held by a field named like a secret. */
export function secretValue(name: string, value: unknown): boolean {
  return secretName(name) || credentialValue(value);
}

/** "Research", "Research and Final", "A, B and C": steps in words. */
function stepList(ids: readonly string[], name: (id: string) => string = stepWords): string {
  const words = [...new Set(ids.map((id) => name(id)))];
  return words.length < 2 ? words.join("") : `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`;
}

/** One edit's field and the step it belongs to: "research.content" (Research edited) is `content` at Research. */
export function placeOf(edit: ForkEdit, nodeIds: readonly string[]): { readonly field: string; readonly step: string | undefined } {
  const node = [...nodeIds, "input"].find((id) => edit.key.startsWith(`${id}.`));
  return node === undefined ? { field: edit.key, step: undefined } : { field: edit.key.slice(node.length + 1), step: node };
}

/**
 * What a fork's edit changed, by its fields and steps alone, never a value it set (a value may be a credential typed into
 * any field, and the browser keeps names in its history): "content changed at Research", "content and note changed at
 * Research", "a, b +2 more changed", "note removed at Research".
 */
export function editWords(edits: readonly ForkEdit[], nodeIds: readonly string[] = [], name: (id: string) => string = stepWords): string {
  const places = edits.map((edit) => placeOf(edit, nodeIds));
  const fields = [...new Set(places.map((place) => place.field))];
  const named = fields.length <= 2 ? fields.join(" and ") : `${fields.slice(0, 2).join(", ")} +${fields.length - 2} more`;
  const verb = edits.every((edit) => edit.value === undefined) ? "removed" : "changed";
  const steps = places.flatMap((place) => place.step === undefined ? [] : [place.step]);
  const at = steps.length > 0 ? steps : nodeIds;
  return `${named} ${verb}${at.length > 0 ? ` at ${stepList(at, name)}` : ""}`;
}

/**
 * The one name a run goes by on every surface: "Original"; a fork by the fields its edit changed and where ("Fork: content
 * changed at Research"), else by the steps it edited ("Fork: edited at Research"); a fork whose edit changed nothing by
 * the run it came from ("Fork of Branch 1 · unchanged"); a replay by the step it continues after ("Replay after step 1",
 * which the "Rerun from step 2" button starts).
 */
export function runVersionName(version: NamedVersion): string {
  if (version.relation === "as-written") return "Original";
  if (version.relation === "copy") return "Copy";
  // In a chat: the message was edited, or answered again.
  if (version.relation === "edit") return "Edited message";
  if (version.relation === "retry") return "Retry";
  const from = version.fromStep;
  // `fromStep` is the checkpoint's step, the last one reused: "after" it, so the name never reads as one step earlier
  // than the "Rerun from step N" button (RerunFromStep.tsx) that counts the first step that runs.
  if (version.relation === "replay") return from === undefined ? "Replay" : from === null || from < 1 ? "Replay from the start" : `Replay after step ${from}`;
  if (version.unchanged === true) return version.parentNumber === undefined ? "Fork · unchanged" : `Fork of Branch ${version.parentNumber} · unchanged`;
  const edits = version.edits ?? [];
  const edited = version.editedNodeIds ?? [];
  const name = version.stepName ?? stepWords;
  if (edits.length > 0) return `Fork: ${editWords(edits, edited, name)}`;
  if (edited.length > 0) return `Fork: edited at ${stepList(edited, name)}`;
  return typeof from === "number" && from >= 1 ? `Fork: step ${from} run again` : "Fork";
}

/**
 * A run's name with its place among its turn's branches: "Branch 2 · Fork: content changed at Research", "Branch 1 · Original". A turn
 * with one run has no branches, so its run is named alone ("Original").
 */
export function branchName(version: NamedVersion & { readonly number: number }, branches: number): string {
  const name = runVersionName(version);
  return branches > 1 ? `Branch ${version.number} · ${name}` : name;
}
