/**
 * @module project-look
 *
 * Goes through all folders of a project and looks for what git would follow to another computer: a link that leads there, and a
 * repository below that does. Ignored folders count too: for each name that git shows, also one that only an older commit holds,
 * it looks for a `.gitattributes` in the folders on the way.
 */
import { type Dirent, readdirSync } from "node:fs";
import { readdir } from "node:fs/promises";
import path from "node:path";
import { inCapitals } from "./git-index.js";

interface Folder {
  readonly place: string;
  /** The way from the top, with `/` at its end; empty at the top. */
  readonly way: string;
}

export interface LookedFor {
  /** Whether a link leads to another computer. */
  readonly leadsAway: (link: string) => boolean;
  /** The names that the repository in a folder below knows. Undefined when it leads to another computer, or can. Git goes into a `known` one. */
  readonly namesBelow: (folder: string, isKnown: boolean) => ReadonlySet<string> | undefined;
}
/** So many links with known files behind them are followed; a link can lead back to the folder it is in. */
const MOST_LINKS = 40;
/** So many folders are read at the same time. */
const AT_ONCE = 8;
/** After so long the look stops for a moment. A process that has nothing else to do ends there. */
const BURST_MS = 50;

export class ProjectLook {
  /** Whether git would go to another computer from here; undefined while that is not known. */
  isAway: boolean | undefined;
  readonly #folders: Folder[];
  readonly #known: Set<string>;
  #links = 0;

  /** `known`: the names in the index (git-index.ts). */
  constructor(
    top: string,
    known: ReadonlySet<string>,
    private readonly wanted: LookedFor,
  ) {
    this.#known = new Set(known);
    this.#folders = [{ place: top, way: "" }];
  }

  /** Looks for `ms`, and holds up whoever asks for so long. */
  begin(ms: number): void {
    const until = performance.now() + ms;
    while (this.isAway === undefined) {
      const folder = this.#folders.pop();
      if (folder === undefined) this.isAway = false;
      else this.#take(folder, entriesOf(folder.place));
      if (performance.now() >= until) return;
    }
  }

  /** The rest, beside everything else. */
  rest(): Promise<void> {
    return new Promise((resolve) => {
      let open = 0;
      let until = 0;
      const burst = (): void => {
        until = performance.now() + BURST_MS;
        next();
      };
      const next = (): void => {
        if (performance.now() >= until) {
          if (open === 0) setTimeout(burst, 1).unref();
          return;
        }
        while (this.isAway === undefined && open < AT_ONCE) {
          const folder = this.#folders.pop();
          if (folder === undefined) break;
          open += 1;
          const take = (entries: readonly Dirent[]): void => {
            open -= 1;
            if (this.isAway === undefined) this.#take(folder, entries);
            next();
          };
          readdir(folder.place, { withFileTypes: true }).then(take, () => take([]));
        }
        if (open > 0) return;
        this.isAway ??= false;
        resolve();
      };
      burst();
    });
  }

  #take(folder: Folder, entries: readonly Dirent[]): void {
    try {
      if (this.#leadsAway(folder, entries)) this.isAway = true;
    } catch {
      this.isAway = true; // what cannot be read could be anything
    }
  }

  #leadsAway({ place, way }: Folder, entries: readonly Dirent[]): boolean {
    if (way !== "" && entries.some(({ name }) => isGit(name))) {
      const names = this.wanted.namesBelow(place, this.#known.has(inCapitals(way)));
      if (names === undefined) return true;
      for (const name of names) this.#known.add(inCapitals(way) + name);
    }
    for (const entry of entries) {
      if (isGit(entry.name)) continue;
      const next = { place: path.join(place, entry.name), way: `${way}${entry.name}/` };
      if (entry.isSymbolicLink()) {
        if (this.wanted.leadsAway(next.place)) return true;
        // Git follows it for a name behind it that it knows.
        if (!this.#known.has(inCapitals(next.way))) continue;
        if ((this.#links += 1) > MOST_LINKS) return true;
        this.#folders.push(next);
      } else if (entry.isDirectory()) this.#folders.push(next);
    }
    return false;
  }
}
const isGit = (name: string): boolean => name.toLowerCase() === ".git";

function entriesOf(folder: string): readonly Dirent[] {
  try {
    return readdirSync(folder, { withFileTypes: true });
  } catch {
    return []; // git cannot read it either
  }
}
