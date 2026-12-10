// The command behind "Check that it works" on the images-and-files how-to
// (docs/public-docs/how-to/models/send-images-and-files.md). It writes a small PNG to a
// temporary directory, runs the task on it against a recorded OpenAI reply, in OpenAI's own wire
// format, and prints the input OpenAI would have received. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MODELS } from "../../../../_shared/models.ts";
import { type RecordedRequest, replyExchange, withReplay } from "@omega/core/testing";
import { main as task } from "./image-input.ts";

/** A 1x1 PNG: enough bytes to show how an image travels. */
export const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==";

export const ANSWER = "The total is 42.50 EUR.";

/** Write `base64` to a temporary file, run `use` with its path, then delete the directory. */
export async function withTempFile<T>(
  name: string,
  base64: string,
  use: (path: string) => Promise<T>
) {
  const dir = await mkdtemp(join(tmpdir(), "omega-docs-media-"));
  try {
    const path = join(dir, name);
    await writeFile(path, Buffer.from(base64, "base64"));
    return await use(path);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** One line per content item of the user message a Responses request carried. */
export function describeInput(request: RecordedRequest): string[] {
  const input = request.body.input as { role: string; content: Record<string, unknown>[] }[];
  const user = input.find((item) => item.role === "user")!;
  return user.content.map((item) => {
    const value = String(item.text ?? item.image_url ?? item.file_data ?? "");
    const shown =
      value.length > 40 ? `${value.slice(0, 40)}... (${value.length} characters)` : value;
    return `  ${String(item.type).padEnd(12)} ${shown}`;
  });
}

export async function main() {
  const answer = replyExchange(MODELS.openai, { text: ANSWER }, {
    userIncludes: ["total on this receipt"]
  });
  const { result, requests } = await withTempFile("receipt.png", PNG, (path) =>
    withReplay({ exchanges: [answer] }, () => task(path)));
  console.log(`input sent to ${new URL(requests[0]!.url).host}:`);
  for (const line of describeInput(requests[0]!)) console.log(line);
  return { result, requests };
}

if (process.argv[1] === import.meta.filename) await main();
