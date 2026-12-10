// Test plumbing, not shown on any page. What the `*.docker.test.ts` example tests share:
//  - `pinnedOutput(file)`: a committed `<store>.output.txt` beside this file, the output block a page
//    shows (callers name the file in full, so the docs gate sees which test reads it);
//  - `captureLog(t)`: every line the example prints with console.log, for comparison with it;
//  - `liveGate(reachable, reason)`: the node:test `skip` value for a live test. With no server it
//    skips and names what to start. With OMEGA_DOCS_REQUIRE_LIVE=1 (set by
//    scripts/memory-live/run-sql-stores.sh) a missing server fails the test instead, so a live run
//    can never pass by skipping.
import { readFileSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";

const HERE = import.meta.dirname;

export function pinnedOutput(file: string): string[] {
  return readFileSync(join(HERE, file), "utf8").trimEnd().split("\n");
}

export function captureLog(t: { mock: { method(object: object, name: string, impl: (...args: unknown[]) => void): unknown } }): string[] {
  const lines: string[] = [];
  t.mock.method(console, "log", (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  });
  return lines;
}

export const liveRequired = process.env.OMEGA_DOCS_REQUIRE_LIVE === "1";

export function liveGate(reachable: boolean, reason: string): false | string {
  return reachable || liveRequired ? false : reason;
}

/** A table or key prefix no earlier run used, so rows from a previous run never reach the output. */
export function freshPrefix(stem: string): string {
  return `${stem}_${process.pid}_${Date.now().toString(36)}`;
}

/** Whether something accepts a TCP connection on 127.0.0.1:port within 2 s. The socket is always destroyed. */
export function portOpen(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: "127.0.0.1", port });
    const done = (open: boolean) => {
      socket.destroy();
      resolve(open);
    };
    socket.setTimeout(2_000, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

/** `work`, or a rejection after `ms`: a server that accepts but never answers reads as absent. */
export function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer within ${ms} ms`)), ms);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}
