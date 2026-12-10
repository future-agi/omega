// The command behind each "What you see" block on the model-provider-errors page. It runs the
// page's agent against one recorded vendor refusal (or against a loopback server for the two
// failures with no reply) and prints the error the run rejects with. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file> <case>
import { withReplay } from "@omega/core/testing";
import { main as ask } from "./ask.ts";
import { main as withDeadline } from "./timeout.ts";
import { deadBaseUrl, refusalFixture, REFUSALS, silentServer, type RefusalCase } from "./vendor-errors.ts";

export const CASES = [...Object.keys(REFUSALS), "timeout", "no-connection"] as const;

/** Run the case and return the error the run rejected with. */
export async function failureOf(name: string): Promise<unknown> {
  const quiet = console.error;
  console.error = () => {}; // ask.ts prints its own diagnosis; this script prints only the error
  try {
    if (name === "timeout") {
      const server = await silentServer();
      try {
        await withDeadline(server.baseUrl, 200);
      } finally {
        await server.close();
      }
    } else if (name === "no-connection") {
      await withDeadline(await deadBaseUrl());
    } else if (name in REFUSALS) {
      const refusal = REFUSALS[name as RefusalCase];
      // A refused key is a key that was sent: set one, as a reader's own environment has, so the page shows what they see.
      const keyName = refusal.model.startsWith("anthropic:") ? "ANTHROPIC_API_KEY" : "OPENAI_API_KEY";
      const savedKey = process.env[keyName];
      if (refusal.status === 401 || refusal.status === 403) process.env[keyName] = "sk-example-key-the-vendor-does-not-know";
      try {
        await withReplay(refusalFixture(name as RefusalCase), () => ask(refusal.model));
      } finally {
        if (savedKey === undefined) delete process.env[keyName];
        else process.env[keyName] = savedKey;
      }
    } else {
      throw new RangeError(`Unknown case ${name}. Cases: ${CASES.join(", ")}.`);
    }
  } catch (error) {
    if (error instanceof RangeError) throw error;
    return error;
  } finally {
    console.error = quiet;
  }
  throw new Error(`The ${name} run did not fail.`);
}

/** The error as a reader sees it: the message, with the name and cause for errors that are not HTTP replies. */
export function describe(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  if (error.message.startsWith("Model provider ")) return error.message;
  const cause = error.cause instanceof Error ? `\ncause: ${error.cause.message}` : "";
  return `${error.name}: ${error.message}${cause}`.replace(/127\.0\.0\.1:\d+/g, "127.0.0.1:<port>");
}

export async function main(name = "invalid-key"): Promise<string> {
  return describe(await failureOf(name));
}

if (process.argv[1] === import.meta.filename) console.log(await main(process.argv[2]));
