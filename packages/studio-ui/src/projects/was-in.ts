// Which tracing project a run was in before the project was deleted. Only the server says so: inside the project's 10-minute restore
// window a run of it carries `deletedProject` ({id, name}) and reads "Was in <name> (deleted)". Once the window passes the server purges
// the project and its runs' tags, and the run lists with project null and no deletedProject: a run with no project. This browser keeps no
// copy of a deleted project's name, so a purged project's name is not shown again.
// An older page kept such names beside run ids in localStorage ("omega.studio.runs-was-in", with "@<account>" and ":<agent>" suffixes).
// They are never read; the first look here on a page removes every one of them.

const PREFIX = "omega.studio.runs-was-in";
let swept = false;

/** Removes the names an older page kept in this browser, once per page. */
function sweepOldNotes(): void {
  if (swept) return;
  swept = true;
  try {
    const keys: string[] = [];
    for (let index = 0; index < window.localStorage.length; index++) {
      const key = window.localStorage.key(index);
      if (key !== null && (key === PREFIX || key.startsWith(`${PREFIX}@`) || key.startsWith(`${PREFIX}:`))) keys.push(key);
    }
    for (const key of keys) window.localStorage.removeItem(key);
  } catch { /* storage is unavailable: there is nothing to remove */ }
}

/** The run's deleted project's name as the server marks it (`deletedProject`), or undefined: a run without the mark has no project. */
export function deletedProjectOf(run: { readonly id: string; readonly project: string | null; readonly entryId?: string | null }): string | undefined {
  sweepOldNotes();
  const marked = (run as { readonly deletedProject?: { readonly name?: unknown } | null }).deletedProject?.name;
  return typeof marked === "string" ? marked : undefined;
}

/** For tests: sweep the older page's notes again on the next look, as a new page does. */
export function forgetSweptWasIn(): void { swept = false; }
