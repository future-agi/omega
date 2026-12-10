/** Words shared by `omega interrupts get` for edited approvals and receipt actors. */

export const EDITED_VALUE_WITHHELD = "Edited value withheld (content capture off)";
export const REVIEWER_NOTE_WITHHELD = "reviewer note withheld";

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function field(value: unknown, key: string): unknown {
  return object(value) && Object.hasOwn(value, key) ? value[key] : undefined;
}

export function actorWords(actor: string): string {
  if (actor === "local") return "you";
  if (actor === "token") return "the access token";
  if (actor === "cron") return "a schedule";
  return actor.startsWith("user:") && actor.length > 5 ? actor.replace(/^user:/, "") : actor;
}

export function argumentText(value: unknown): string {
  return typeof value === "string" ? value : JSON.stringify(value) ?? String(value);
}

export interface EditedArgumentRow {
  readonly name: string;
  readonly edited: boolean;
  readonly withheld: boolean;
  readonly value?: unknown;
  readonly label?: string;
  readonly was?: unknown;
}

/**
 * The rows of an edited approval (Studio's editedArgumentsOf: decision approve with an `edits` object), in the server's
 * edit-key order; undefined for any other interrupt. `captureOff`: the server says content-lane-off, so a value that is
 * the withheld marker (and was not that text in the request) is withheld and reads EDITED_VALUE_WITHHELD.
 */
export function editedArgumentRows(interrupt: unknown, captureOff: boolean): readonly EditedArgumentRow[] | undefined {
  const resolution = field(interrupt, "resolution");
  const edits = field(resolution, "edits");
  if (!object(resolution) || field(resolution, "decision") !== "approve" || !Object.hasOwn(resolution, "edits") || !object(edits)) return undefined;
  const input = field(interrupt, "input");
  const inputObject = object(input) ? input : undefined;
  return Object.keys(edits).map((name) => {
    const value = field(edits, name);
    const hasWas = inputObject !== undefined && Object.hasOwn(inputObject, name);
    const was = hasWas ? field(inputObject, name) : undefined;
    // As Studio's ArgumentList: a key the request did not hold, or whose value differs, is edited.
    const edited = inputObject !== undefined && (!hasWas || JSON.stringify(was) !== JSON.stringify(value));
    const withheld = captureOff && (
      (value === EDITED_VALUE_WITHHELD && (!inputObject || was !== EDITED_VALUE_WITHHELD)) ||
      (value === REVIEWER_NOTE_WITHHELD && (!inputObject || was !== REVIEWER_NOTE_WITHHELD))
    );
    return withheld
      ? { name, edited: inputObject !== undefined, withheld: true, label: EDITED_VALUE_WITHHELD, ...(hasWas ? { was } : {}) }
      : { name, edited, withheld: false, value, ...(edited && hasWas ? { was } : {}) };
  });
}
