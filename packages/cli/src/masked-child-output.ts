/**
 * @module masked-child-output
 *
 * A child process whose output passes through the CLI's masking: the official
 * benchmark runner and a scheduled benchmark run hand credentials (from an env file and the runner env) to a
 * third-party harness, and their output can land in scheduler or CI logs. Their standard input stays inherited; their
 * standard output and error are piped, masked and written to this process's own streams, where the output boundary
 * (cli-main.ts withTypedEchoMaskedOnOutput) masks this process's credential values and saved keys as well.
 *
 * The values injected into the child's environment are masked here too, since they are not in this process's
 * environment: every credential-named one (8+ characters, passphrase-named ones included), in every spelling output
 * can show (outputSpellingsOf), split across chunks whatever the delay between them. Accepted cost: the child no longer writes to a
 * terminal, so its colours and progress redraws may change.
 */
import { spawnForProject as spawn } from "./own-programs.js";
import type { Readable } from "node:stream";
import { REDACTED_PLACEHOLDER } from "@omega/core";
import { environmentSecretValues } from "./connect/known-secret-values.js";
import { outputSpellingsOf } from "./environment-variable-name.js";
import { OutputMaskStream, reportOutputMaskError } from "./output-mask-stream.js";

/**
 * Runs `command` with `env` added to this process's environment, stdin inherited, and stdout/stderr masked onto this
 * process's stdout/stderr. Resolves with the child's exit code once both streams have ended (1 when it was ended by a
 * signal, as before; 1 when its output failed closed and it exited 0); rejects when it cannot be started.
 */
export function spawnWithMaskedOutput(command: string, args: readonly string[], env?: Record<string, string>): Promise<number> {
  const injected = env === undefined ? [] : environmentSecretValues(env, true);
  // The child's bytes are masked as bytes (one character per byte, every spelling as its UTF-8 bytes), as the CLI's own
  // output boundary does, so its output is not re-encoded (review SEC-06/OPS-04) and the end rule counts bytes.
  const always = [...new Set(injected.flatMap((value) => outputSpellingsOf(value)))].map(asBytes); // the injected values are credentials of 8+; every spelling of one is protected, its normalized forms of 4-7 bytes too (review R32S13-*-FLOOR)
  return new Promise((resolve, reject) => {
    const child = spawn(command, [...args], {
      stdio: ["inherit", "pipe", "pipe"],
      ...(env !== undefined ? { env: { ...process.env, ...env } } : {})
    });
    const done = [relay(child.stdout, process.stdout, always), relay(child.stderr, process.stderr, always)];
    child.on("error", reject);
    // A relay whose masking failed closed makes a successful child's run a failure (fi-security (b)).
    child.on("close", (code) => { void Promise.all(done).then((failed) => resolve(failed.includes(true) && (code ?? 1) === 0 ? 1 : code ?? 1)); });
  });
}

/** A string's UTF-8 bytes, one character per byte. */
function asBytes(text: string): string {
  return Buffer.from(text, "utf8").toString("latin1");
}

/**
 * Writes `from`'s bytes to `to` through its own masker; resolves when `from` has ended and its held tail is written.
 * Held text waits for the child's next chunk whatever the delay; when `from` ends, a held tail that starts a protected
 * spelling is written as [redacted], never as it is. The child is paused while `to` is full and resumed on drain
 * (review SEC-04/OPS-03), so a slow log does not make the CLI buffer the child's output without bound.
 */
function relay(from: Readable | null, to: NodeJS.WriteStream, always: readonly string[]): Promise<boolean> {
  if (from === null) return Promise.resolve(false);
  const mask = new OutputMaskStream({ always, triggers: [], gated: () => [], placeholder: REDACTED_PLACEHOLDER });
  const send = (bytes: string): void => {
    if (bytes === "" || to.write(Buffer.from(bytes, "latin1"))) return;
    from.pause();
    to.once("drain", () => from.resume());
  };
  // A masker that threw is a closed failure too (fw107b r26, site N5): [redacted] in its place, reported, and the relay fails.
  let threw = false;
  const fallback = (): string => {
    threw = true;
    reportOutputMaskError();
    return asBytes(REDACTED_PLACEHOLDER);
  };
  return new Promise((resolve) => {
    from.on("data", (chunk: Buffer | string) => {
      const bytes = typeof chunk === "string" ? asBytes(chunk) : chunk.toString("latin1");
      let out: string;
      try { out = mask.push(bytes); } catch { out = fallback(); }
      send(out);
    });
    from.on("end", () => {
      let rest: string;
      try { rest = mask.flush(); } catch { rest = fallback(); }
      send(rest);
      resolve(threw || mask.failure !== undefined);
    });
    from.on("error", () => resolve(threw || mask.failure !== undefined));
  });
}
