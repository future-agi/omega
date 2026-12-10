// Test plumbing for the memory store pages, never shown on a page. A store page shows what its
// minimal example prints in a `text` fence right after the example. Two tests hold that fence to the
// truth: the keyless test (an in-process stand-in, run by CI) and the store's `*.docker.test.ts`
// (a real server in Docker, run when one answers). Both read the fence from the page with
// `pageOutputAfter`, so the page cannot drift from what the code prints.
import { readFileSync } from "node:fs";
import { connect } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "../../../..");

/**
 * The lines of the first `text` fence after the page's `include` marker for `example`. Both paths
 * are repo-relative, for example `docs/public-docs/integrations/memory/neo4j.md` and
 * `examples/docs/integrations/memory/m08/neo4j.ts`.
 */
export function pageOutputAfter(page: string, example: string, root = REPO): string[] {
  const lines = readFileSync(join(root, page), "utf8").split("\n");
  const marker = lines.findIndex((line) => line.startsWith(`<!-- include: ${example}#`));
  if (marker < 0) throw new Error(`${page} has no include marker for ${example}`);
  const open = lines.findIndex((line, index) => index > marker && line.trim() === "```text");
  if (open < 0) throw new Error(`${page} shows no text fence after the include of ${example}`);
  const close = lines.findIndex((line, index) => index > open && line.trim() === "```");
  if (close < 0) throw new Error(`${page}: the text fence after ${example} is not closed`);
  return lines.slice(open + 1, close).map((line) => line.trimEnd());
}

/** Runs `body` with `console.log` captured, and returns what it printed, one entry per call. */
export async function printedBy<T>(body: () => Promise<T>): Promise<{ result: T; printed: string[] }> {
  const printed: string[] = [];
  const original = console.log;
  console.log = (...args: unknown[]) => {
    printed.push(args.map(String).join(" "));
  };
  try {
    return { result: await body(), printed };
  } finally {
    console.log = original;
  }
}

/** True when something accepts a TCP connection at `host:port` within `timeoutMs`. */
export function tcpOpen(host: string, port: number, timeoutMs = 2000): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host, port });
    const done = (open: boolean) => {
      socket.destroy();
      resolve(open);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

/** A key prefix no other run uses, so a live test never reads or deletes another run's records. */
export function runPrefix(store: string): string {
  return `docs_${store}_${process.pid}_${Date.now()}`;
}
