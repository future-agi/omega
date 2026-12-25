// Why a project's Python app did not start, for the person who starts the server: one concern. The app's own error text can hold
// paths and secrets, so only what the kind of failure says is repeated, and the command that shows the rest is named.

const NOT_READY = "ASGI application did not become ready: ";
const UVICORN = "uvicorn is not installed; add uvicorn to your project's requirements";

/** `app` is the mount's `module:export`, already checked to be dotted Python names. */
export function asgiStartReason(error: unknown, app: string): string {
  const message = error instanceof Error ? error.message : "";
  // The bridge's own words (studio-adapter-bridge postgres-host.ts); they name no file of the project.
  if (/^This installation of Omega lacks [a-z_]+\.py; install Omega again$/.test(message))
    return message;
  const last = message.startsWith(NOT_READY) ? message.slice(NOT_READY.length) : undefined;
  if (last === undefined) return "ASGI application failed to start";
  if (last === UVICORN) return UVICORN;
  if (/^spawn \S+ ENOENT$/.test(last))
    return "Python was not found; install Python 3, or make a .venv in the project";
  return `${kindOf(last, app)}. To see its error, run this in the project's folder with the Python it uses: python -m uvicorn ${app}`;
}

function kindOf(last: string, app: string): string {
  const missing = /^ModuleNotFoundError: No module named '([A-Za-z_][\w.]*)'$/.exec(last)?.[1];
  if (missing !== undefined)
    return `Python has no module ${missing}; add it to your project's requirements`;
  if (/^Error loading ASGI app\b|^uvicorn\.importer\.ImportFromStringError\b/.test(last))
    return `${app} was not found`;
  const raised = /^((?:[A-Za-z_]\w*\.)*[A-Z]\w*(?:Error|Exception|Interrupt|Exit))(?::|$)/.exec(
    last,
  )?.[1];
  if (raised !== undefined) return `${app} raised ${raised} while it started`;
  if (/\bApplication startup failed\. Exiting\.$/.test(last))
    return `the startup code of ${app} failed`;
  return `${app} did not answer in time, or ended`;
}
