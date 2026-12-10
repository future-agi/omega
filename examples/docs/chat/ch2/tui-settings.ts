// The full-screen terminal's display and key settings on the customize page, read from the modules the
// full-screen terminal itself uses: the names `/theme`, `/skin`, `/indicator` and `/motion` accept, and
// what `/keymap set` does with a free chord, a reserved one and one another action holds. The keymap
// is saved the way the full-screen terminal saves it, to a tui-keymap.json file.
// Run from the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/chat/ch2/tui-settings.ts
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { REPO } from "./chat-driver.ts";

const load = async <T>(path: string) => (await import(pathToFileURL(join(REPO, "packages/cli/dist/chat/tui", path)).href)) as T;

type KeymapResult = { ok: true; overrides: Record<string, string>; note: string } | { ok: false; reason: string };

export interface TuiModules {
  readonly theme: { TUI_THEME_NAMES: readonly string[]; SPINNER_STYLE_NAMES: readonly string[] };
  readonly skin: { SKIN_NAMES: readonly string[] };
  readonly motion: { MOTION_LEVELS: readonly string[] };
  readonly keymap: {
    TUI_KEYMAP_ACTIONS: readonly { action: string; label: string; defaultKey: string }[];
    applyKeymapCommand(overrides: Record<string, string>, verb: "set" | "reset", action?: string, key?: string): KeymapResult;
    fileTuiKeymapStore(file: string): { save(overrides: Record<string, string>): void; load(): Record<string, string> };
  };
  readonly keybindings: { KEYBINDINGS: readonly { title: string; bindings: readonly { keys: string; action: string }[] }[] };
}

export async function modules(): Promise<TuiModules> {
  return {
    theme: await load("theme.js"),
    skin: await load("skin.js"),
    motion: await load("motion.js"),
    keymap: await load("keymap.js"),
    keybindings: await load("keybindings.js")
  };
}

export async function main() {
  const tui = await modules();
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-keymap-"));
  try {
    const file = join(dir, "tui-keymap.json");
    const store = tui.keymap.fileTuiKeymapStore(file);
    const attempts: [string, string][] = [["palette", "ctrl+o"], ["palette", "ctrl+t"], ["editor", "ctrl+x"]];
    const results = attempts.map(([action, key]) => {
      const result = tui.keymap.applyKeymapCommand(store.load(), "set", action, key);
      if (result.ok) store.save(result.overrides);
      return { command: `/keymap set ${action} ${key}`, result };
    });
    return { tui, results, saved: readFileSync(file, "utf8").trim() };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The lines the page prints. */
export function describe(run: Awaited<ReturnType<typeof main>>): string[] {
  const { tui } = run;
  return [
    `/theme      ${tui.theme.TUI_THEME_NAMES.join(", ")}`,
    `/skin       ${tui.skin.SKIN_NAMES.join(", ")}`,
    `/indicator  ${tui.theme.SPINNER_STYLE_NAMES.join(", ")}`,
    `/motion     ${tui.motion.MOTION_LEVELS.join(", ")}`,
    ...run.results.map(({ command, result }) =>
      `${command.padEnd(28)}${result.ok ? `ok: ${result.note}` : `refused: ${result.reason}`}`
    ),
    `tui-keymap.json             ${JSON.stringify(JSON.parse(run.saved))}`
  ];
}

if (process.argv[1] === import.meta.filename) {
  for (const line of describe(await main())) console.log(line);
}
