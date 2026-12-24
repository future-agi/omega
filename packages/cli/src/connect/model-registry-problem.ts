/**
 * What a mistake in a models.json hides. A file with an error is not applied at all, so a provider it lists reads as
 * "no such provider". The refusals of an unknown provider or backend, and `omega doctor`, name the file and the
 * mistake instead.
 */
import {
  loadModelRegistry,
  type MergedModelRegistry,
  type OverlayFileState,
  type OverlayLocationOptions,
} from "./model-registry-overlay.js";

/** `2 errors, the first: models[0].contextWindow: must be ...`, or the one error. */
export function registryFileErrors(file: OverlayFileState): string {
  const first = file.errors[0] ?? "unknown error";
  return file.errors.length > 1 ? `${file.errors.length} errors, the first: ${first}` : first;
}

const brokenFiles = (registry: MergedModelRegistry): readonly OverlayFileState[] =>
  registry.files.filter((file) => file.errors.length > 0);

const listedIn = (files: readonly OverlayFileState[], id: string): OverlayFileState | undefined =>
  files.find((file) => file.providerIds?.includes(id) === true);

/**
 * The registry file with an error that keeps `name` from working, in one sentence; undefined when no file does. A file
 * that cannot be parsed may list any provider, so it counts too, and then the name is not repeated.
 */
export function registryFileProblem(
  registry: MergedModelRegistry,
  name: string,
): string | undefined {
  const id = name.trim().toLowerCase();
  const broken = brokenFiles(registry);
  const listed = listedIn(broken, id);
  const file = listed ?? broken.find((entry) => entry.providerIds === undefined);
  if (id === "" || file === undefined) return undefined;
  return `${listed !== undefined ? `"${id}" is in ${file.path}, but nothing in that file` : `Nothing in ${file.path}`} applies until it is fixed: ${registryFileErrors(file)}. Check it with: omega models validate.`;
}

/** {@link registryFileProblem} for the registry files as they are now. */
export function currentRegistryFileProblem(
  name: string,
  options: OverlayLocationOptions,
): string | undefined {
  return registryFileProblem(loadModelRegistry(options), name);
}

/**
 * Why `/model <name>` cannot reach a provider that a file with an error lists, without a full stop; undefined when no
 * such file lists it. A file that cannot be parsed does not count: the name may as well be a model's.
 */
export function listedInBrokenRegistryFile(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const id = name.trim().toLowerCase();
  const file = listedIn(brokenFiles(loadModelRegistry({ env })), id);
  return file !== undefined
    ? `"${id}" is in ${file.path}, but nothing in that file applies until it is fixed: ${registryFileErrors(file)} (omega models validate checks it)`
    : undefined;
}
