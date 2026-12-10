// OmegaSessionOptions.onModelStreamEvent and signal: per-call controls of one session run.
import { agent, createOmega, createProviderFromModel } from "@omega/core";

export async function main() {
  const app = createOmega({
    providers: [createProviderFromModel("openai:gpt-4o-mini")],
    agents: [
      agent({ name: "Helper", instructions: "Answer briefly.", model: "openai:gpt-4o-mini" })
    ]
  });
  const chat = app.session();

  const deltas: string[] = [];
  const streamed = await chat.run("Say hello.", {
    onModelStreamEvent: (event) => {
      if (event.kind === "model.stream.delta" && typeof event.content === "string") {
        deltas.push(event.content); // (1)
      }
    }
  });

  const stop = new AbortController();
  stop.abort(); // (2)
  let aborted = "";
  try {
    await chat.run("Say hello again.", { signal: stop.signal });
  } catch (error) {
    aborted = (error as Error).name;
  }
  return { streamed, deltas, aborted };
}

if (process.argv[1] === import.meta.filename) await main();
