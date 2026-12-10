// `omega dev --debug-port <n> [--wait-for-client]`: the one worker variable that carries the request to the project loader.

/** `<port>` or `<port>:wait`; set on the worker by the host, read by the project loader. */
export const STUDIO_PYTHON_DEBUG_VARIABLE = "OMEGA_STUDIO_PYTHON_DEBUG";

export interface StudioPythonDebug {
  readonly port: number;
  readonly wait: boolean;
}

/** The request the variable carries, or undefined when it is absent or malformed (a bad value never turns the debugger on). */
export function parseStudioPythonDebug(value: string | undefined): StudioPythonDebug | undefined {
  const match = value?.match(/^(\d{1,5})(:wait)?$/);
  if (match === null || match === undefined) return undefined;
  const port = Number(match[1]);
  if (port < 1 || port > 65535) return undefined;
  return { port, wait: match[2] !== undefined };
}
