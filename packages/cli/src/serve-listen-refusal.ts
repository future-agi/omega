/**
 * What to say when `omega serve` could not open its socket: the plain sentence and the option to change, with the system's
 * code kept on the error. The --host value is not repeated, since crash telemetry reads messages. Undefined for any other failure.
 */
export function serveListenRefusal(
  error: unknown,
  at: { readonly host: string; readonly port: number },
): Error | undefined {
  if (!(error instanceof Error)) return undefined;
  const { code, syscall, port, hostname }: Record<string, unknown> = Object.assign(
    Object.create(null),
    error,
  );
  const message =
    syscall === "getaddrinfo" && hostname === at.host
      ? "No address was found for the --host name."
      : syscall !== "listen" || port !== at.port
        ? undefined
        : code === "EADDRINUSE"
          ? `Port ${at.port} is in use. Stop what holds it, or start omega serve with another one: --port <n> (0 takes any free port).`
          : code === "EACCES"
            ? `Port ${at.port} is kept by the system on this machine. Start omega serve with another one: --port <n> (0 takes any free port).`
            : code === "EADDRNOTAVAIL"
              ? "The --host address does not belong to this machine."
              : undefined;
  if (message === undefined) return undefined;
  const host = message.includes("--host")
    ? " Use --host 127.0.0.1 to serve this machine only, or --host 0.0.0.0 for every network address it has."
    : "";
  return Object.assign(new Error(message + host), { code });
}
