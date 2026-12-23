/**
 * @module harness-os/sandbox/workspace-links
 *
 * Which symbolic links of a workspace a snapshot keeps: those that stay inside the workspace, also after they lead
 * through other links.
 *
 * SECURITY: this follows links on paper only, from their names and targets. The host is never asked, so a link cannot
 * lead the check to a file of the host, and nothing can be replaced between the check and its result.
 *
 * Targets are in the form a snapshot holds them: relative, or absolute below {@link SNAPSHOT_WORKSPACE_ROOT}.
 */

/** The root of the workspace in an absolute link target of a snapshot, wherever the workspace itself is. */
export const SNAPSHOT_WORKSPACE_ROOT = "/workspace";

/** As many links after each other as Linux follows. */
const MAX_LINKS_FOLLOWED = 40;
/** Linux takes no longer target. */
const MAX_TARGET_LENGTH = 4_095;
/** Bounds the whole check, so that a made-up snapshot cannot keep it busy. */
const MAX_STEPS = 10_000_000;

/**
 * The Python interpreter of the image, to which the links of a Python environment (`python3 -m venv`) lead: a plain
 * path to `python` or `pypy`, with or without a version, in a program folder of the system or of `/opt/<name>`.
 */
const IMAGE_INTERPRETER =
  /^(?:\/usr(?:\/local)?|\/opt\/[A-Za-z0-9][\w.-]*)?\/bin\/(?:python|pypy)(?:\d+(?:\.\d+)*t?)?$/;

/** Whether `target` is such an interpreter. It belongs to the image, so only a container can keep a link to it. */
export function isImageInterpreter(target: string): boolean {
  return IMAGE_INTERPRETER.test(target);
}

/** A place in the workspace that has a link, or has one below it. */
interface Place {
  readonly parent: Place | undefined;
  readonly below: Map<string, Place>;
  target?: string;
}

/** The paths of `links` (path to target) that leave the workspace, lead in a circle, or cannot be judged. */
export function linksThatLeave(
  links: Readonly<Record<string, string>>,
  keepImageInterpreters: boolean,
): Set<string> {
  const root: Place = { parent: undefined, below: new Map() };
  const starts: Array<readonly [string, Place]> = [];
  for (const [link, target] of Object.entries(links)) {
    let place = root;
    for (const name of link.split("/")) {
      let next = place.below.get(name);
      if (next === undefined) place.below.set(name, (next = { parent: place, below: new Map() }));
      place = next;
    }
    place.target = target;
    starts.push([link, place]);
  }
  const names = new Map<string, readonly string[]>();
  let steps = 0;

  const leaves = (link: Place): boolean => {
    let place = link.parent!;
    /** How far below `place` the way is, where no link is any more. */
    let beyond = 0;
    let followed = 0;
    // The lists of names still to be walked, the next one last.
    const ahead: Array<{ readonly names: readonly string[]; at: number }> = [];
    let next: Place | undefined = link;
    for (;;) {
      if (next?.target !== undefined) {
        const { target } = next;
        followed += 1;
        if (
          followed > MAX_LINKS_FOLLOWED ||
          target === "" ||
          target.length > MAX_TARGET_LENGTH ||
          target.includes("\0")
        )
          return true;
        let rest = target;
        if (target.startsWith("/")) {
          if (keepImageInterpreters && ahead.length === 0 && isImageInterpreter(target))
            return false;
          if (
            target !== SNAPSHOT_WORKSPACE_ROOT &&
            !target.startsWith(`${SNAPSHOT_WORKSPACE_ROOT}/`)
          )
            return true;
          place = root;
          rest = target.slice(SNAPSHOT_WORKSPACE_ROOT.length);
        }
        let split = names.get(target);
        if (split === undefined)
          names.set(
            target,
            (split = rest.split("/").filter((name) => name !== "" && name !== ".")),
          );
        if (split.length > 0) ahead.push({ names: split, at: 0 });
      } else if (next !== undefined) {
        place = next;
      }
      const current = ahead.at(-1);
      if (current === undefined) return false;
      const name = current.names[current.at]!;
      current.at += 1;
      if (current.at === current.names.length) ahead.pop();
      steps += 1;
      if (steps > MAX_STEPS) return true;
      next = undefined;
      if (name === "..") {
        if (beyond > 0) beyond -= 1;
        else if (place.parent === undefined) return true;
        else place = place.parent;
      } else {
        next = beyond > 0 ? undefined : place.below.get(name);
        if (next === undefined) beyond += 1;
      }
    }
  };
  return new Set(starts.filter(([, place]) => leaves(place)).map(([link]) => link));
}
