// Which changed files may be the work of a run, and not a change of the project's code: one concern. An agent writes a report, a
// table or a picture into its project and goes on. Nothing says who wrote a file, so any file that is neither code nor a setting
// may be such a one: while runs are going, a change of it waits for them. It is loaded then, since a person may have written it.

/** Code and settings: what a project loads. */
const LOADED = /\.(?:[cm]?[jt]sx?|py|toml|ya?ml)$|(?:^|\/)\.env[^/]*$/i;
/** The JSON files that are settings; any other may be data. */
const SETTINGS =
  /(?:^|\/)(?:omega\.studio|langgraph|package|package-lock|[jt]sconfig[^/]*|deno|biome)\.json$/i;

/** `entryFiles`: the modules of the project's entries as they are declared ("./agent.json"); a JSON file can be one. */
export function mayBeRunData(file: string, entryFiles: Iterable<string>): boolean {
  if (LOADED.test(file) || SETTINGS.test(file)) return false;
  for (const entry of entryFiles) if (entry.replace(/^\.\//, "") === file) return false;
  return true;
}

export function waitsForRunsLine(files: readonly string[]): string {
  const more = files.length > 3 ? ", …" : "";
  return `${files.slice(0, 3).join(", ")}${more} changed while a run is going, which may have written it: Studio reloads for it when no run is going, or when code is saved`;
}
