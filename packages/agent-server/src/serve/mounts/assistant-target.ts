import { StudioClientError, type StudioClient } from "@omega/studio-protocol/client";

/** What an `/mcp/{id}` or `/a2a/{id}` id names: a graph entry, or a run preset (an assistant) of one entry. */
export type AssistantTarget =
  | { readonly kind: "entry"; readonly entryId: string }
  | {
    readonly kind: "preset"; readonly entryId: string; readonly presetId: string;
    readonly name: string; readonly description: string | null;
    /** The preset's incarnation and creation time: a run of a preset created again under this id is not this preset's. */
    readonly incarnation: string | undefined; readonly createdAt: string | undefined;
  };

/**
 * True when `run` ran with the preset `target` names. A run that recorded an incarnation matches only that one; an older
 * run recorded none, so it is not the preset's when the preset was created after the run. Missing facts do not refuse.
 */
export function ranWithPreset(run: { readonly presetIncarnation?: string; readonly createdAt?: string },
  preset: { readonly incarnation?: string | undefined; readonly createdAt?: string | undefined }): boolean {
  if (run.presetIncarnation !== undefined) return preset.incarnation === undefined || run.presetIncarnation === preset.incarnation;
  return preset.createdAt === undefined || run.createdAt === undefined || preset.createdAt <= run.createdAt;
}

/**
 * Resolves `id` for a mount. An entry id wins; only when the entry read answers 404 `entry_not_found` is the id read
 * as a preset, through the same authorized client, so the caller's policy decides whether the preset may be seen.
 *
 * An unknown preset, a 404 on the preset read and a refusal of the preset read (`refused(error)`) all rethrow the
 * entry's own 404, so an id the caller may not see answers exactly as an id that does not exist.
 * Any other error, from either read, is rethrown unchanged.
 */
export async function resolveTarget(client: StudioClient, id: string, refused: (error: unknown) => boolean): Promise<AssistantTarget> {
  try {
    return { kind: "entry", entryId: (await client.entry(id)).id };
  } catch (entryError) {
    if (!(entryError instanceof StudioClientError && entryError.status === 404 && entryError.code === "entry_not_found")) throw entryError;
    return resolvePresetTarget(client, id, refused, entryError);
  }
}

/**
 * The preset half of `resolveTarget`, for a caller that already found no entry `id` (an entry read or the catalog).
 * `notFound` is the error an unknown id gets; it is thrown for an unknown, refused or mismatched preset.
 * Any other error from the preset read is rethrown unchanged.
 */
export async function resolvePresetTarget(client: StudioClient, id: string, refused: (error: unknown) => boolean, notFound: unknown): Promise<AssistantTarget> {
  let preset: Awaited<ReturnType<StudioClient["preset"]>>;
  try { preset = await client.preset(id); }
  catch (presetError) {
    if (refused(presetError) || (presetError instanceof StudioClientError && presetError.status === 404)) throw notFound;
    throw presetError;
  }
  // The route id must be the preset the server named, or a mismatch could run another assistant's preset.
  if (preset.id !== id) throw notFound;
  return { kind: "preset", entryId: preset.entryId, presetId: preset.id, name: preset.name, description: preset.description,
    incarnation: typeof preset.incarnation === "string" ? preset.incarnation : undefined,
    createdAt: typeof preset.createdAt === "string" ? preset.createdAt : undefined };
}
