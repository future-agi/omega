// `omega dev`'s synopsis, as data with no imports: `fullHelpText` (cli-main) interpolates it, and importing dev-command.ts
// for it loaded @omega/studio on every help page (#12848, startup slice 2). dev-command.ts re-exports it.
export function studioDevUsage(): string {
  return "omega dev [--project <dir|omega.studio.json> | --workflow <module>] [--port <n>] [--no-open] [--new-key] [--tunnel] [--host <loopback>] " +
    "[--store <path>] [--legacy-store <path>] [--disable-routes <groups>] [--allow-origin <origin>]... [--embed-origin <origin>]... " +
    "[--token-file <path> [--reclaim-export-lock <generation>]] " +
    "[--reload <restart|defer|off>] [--inspect[=<port>]] [--debug-port <n> [--wait-for-client]] [--max-concurrent-runs <n>] [--queued-runs-on-restart <resume|cancel>] [--content-lane <local|off>] " +
    "[--observe-operator-socket <absolute-path> --observe-operator-pid <pid> --observe-attempt-id <64-lowercase-hex> --observe-observer-sha256 <64-lowercase-hex> (non-TTY stdout only)]";
}
