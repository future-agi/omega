import type { StudioClient } from "@omega/studio-protocol/client";

/** The most presets one `tools/list` reads; the rest are omitted with one stderr line. */
export const MAX_PRESET_TOOLS = 1000;
const PAGE = 100;

/** Run preset ids are `preset_<uuid>`; only ids with this prefix are read as assistants on `/mcp`. */
export const isPresetId = (id: string) => id.startsWith("preset_");

/**
 * Every preset the caller may list, as pages of the authorized `searchPresets` read, up to `MAX_PRESET_TOOLS`.
 * A refusal of the preset list (`refused(error)`, the mount's own authorization fault for a filter-scoped or denied
 * caller) yields no presets; any other error is rethrown.
 */
export async function listPresets(client: StudioClient, refused: (error: unknown) => boolean) {
  const presets: Awaited<ReturnType<StudioClient["searchPresets"]>>["presets"][number][] = [];
  try {
    for (let offset = 0; presets.length < MAX_PRESET_TOOLS; offset += PAGE) {
      const page = await client.searchPresets({ limit: PAGE, offset });
      presets.push(...page.presets);
      if (page.presets.length < PAGE || offset + PAGE >= page.total) return presets;
    }
  } catch (error) {
    if (refused(error)) return [];
    throw error;
  }
  process.stderr.write(`omega serve: MCP tools/list omitted presets beyond the first ${MAX_PRESET_TOOLS}\n`);
  return presets;
}

/**
 * True when `name` is a legal tool name: 1 to 64 characters of letters, digits, `_`, `.` and `-`, starting with a
 * letter or digit (the mount's id pattern). Checked by character code, so no regular expression decides a name.
 */
export function isToolName(name: string): boolean {
  if (typeof name !== "string" || name.length < 1 || name.length > 64) return false;
  for (let index = 0; index < name.length; index++) {
    const code = name.charCodeAt(index);
    const alphanumeric = (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
    if (!alphanumeric && (index === 0 || (code !== 95 && code !== 46 && code !== 45))) return false;
  }
  return true;
}
