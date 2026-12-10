// Template: the code of a troubleshooting entry (its "Fix", or "Checking for this error"). The
// test produces the real error from a recorded vendor response, so the page can quote the exact
// message a reader sees.
import { runAgent } from "@omega/sdk";

export async function main() {
  try {
    const result = await runAgent(
      { name: "Echo", instructions: "Reply briefly.", model: "openai:gpt-4o-mini", tools: [] },
      "Hello"
    );
    return result.content;
  } catch (error) {
    if ((error as { status?: number }).status === 401) {
      console.error("OpenAI rejected the API key. Check that OPENAI_API_KEY is set and current.");
    }
    throw error;
  }
}

if (process.argv[1] === import.meta.filename) await main();
