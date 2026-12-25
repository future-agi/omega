/**
 * Says that a server or proxy of Omega failed in one request. The request ends and the process goes on, so without this nobody
 * would hear of it.
 */
export function warnOfFault(where: string, error: unknown): void {
  const reason = error instanceof Error ? error.message : String(error);
  process.emitWarning(
    `${where} could not finish a request: ${reason.replace(/\p{Cc}+/gu, " ").slice(0, 300)}`,
    {
      code: "OMEGA_REQUEST_FAILED",
    },
  );
}
