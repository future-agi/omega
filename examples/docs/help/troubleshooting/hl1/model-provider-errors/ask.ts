import { isTransientModelError, runAgent } from "@omega/core";

/** The HTTP status in a built-in provider's error, or `undefined` when no reply came back. */
export function providerStatus(error: unknown): number | undefined {
  const status = error instanceof Error ? (error as { status?: unknown }).status : undefined; // (1)
  if (typeof status === "number") return status;
  const message = error instanceof Error ? error.message : String(error);
  const match = /^Model provider \S+ failed: (\d{3}) /.exec(message);
  return match === null ? undefined : Number(match[1]);
}

export async function main(model = "openai:gpt-4o-mini") {
  try {
    const result = await runAgent(
      { name: "Helper", instructions: "Answer in one sentence.", model },
      "What is the capital of Portugal?"
    );
    return result.content;
  } catch (error) {
    const status = providerStatus(error);
    const transient = isTransientModelError(error); // (2)
    console.error(`status: ${status ?? "no reply"}, worth another attempt: ${transient}`);
    throw error;
  }
}

if (process.argv[1] === import.meta.filename) console.log(await main(process.argv[2]));
