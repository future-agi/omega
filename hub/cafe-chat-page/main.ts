// Run the café page.
//   node --import tsx main.ts           start it on a free port, ask two questions, print them, stop
//   node --import tsx main.ts --serve   keep it running at http://127.0.0.1:8787 (PORT to change)
import type { AddressInfo } from "node:net";
import type { CafeModel } from "./agent.ts";
import { createCafeServer } from "./server.ts";

const QUESTIONS = ["When are you open on Saturday?", "What do you serve today?"];

/** One question and what POST /chat answered: the reply and its tools, or the error a failed turn returned. */
export type Answer = { message: string; status: number; reply?: string; tools?: string[]; error?: string };

/** Start the server on a free loopback port, ask the questions over HTTP, and stop it. */
export async function demo(questions = QUESTIONS, modelFor?: () => CafeModel) {
  const server = modelFor ? createCafeServer(modelFor) : createCafeServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const page = await (await fetch(`${base}/`)).text();
    const title = /<title>([^<]*)<\/title>/.exec(page)?.[1] ?? "";
    const answers: Answer[] = [];
    for (const message of questions) {
      const response = await fetch(`${base}/chat`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ message }) });
      answers.push({ message, status: response.status, ...((await response.json()) as { reply?: string; tools?: string[]; error?: string }) });
    }
    return { title, answers };
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

/** The exit code of a run: 0 when every question was answered, 1 when a turn failed (the hub contract). */
export const exitCodeFor = (answers: readonly Answer[]): number => (answers.every((answer) => answer.status === 200 && answer.error === undefined) ? 0 : 1);

if (process.argv[1] === import.meta.filename) {
  if (process.argv.includes("--serve")) {
    const port = Number(process.env.PORT ?? 8787);
    createCafeServer().listen(port, "127.0.0.1", () => console.log(`Café chat is open at http://127.0.0.1:${port} (Ctrl+C to stop)`));
  } else {
    const { title, answers } = await demo();
    console.log(`GET /  -> the "${title}" page`);
    for (const { message, reply, tools, status, error } of answers) {
      console.log(`POST /chat  you: ${message}`);
      if (error !== undefined) console.log(`            failed (HTTP ${status}): ${error}`);
      else console.log(`            café: ${reply}   (tools: ${(tools ?? []).join(", ")})`);
    }
    console.log("Run it with --serve and open the page in a browser to chat yourself.");
    process.exitCode = exitCodeFor(answers);
  }
}
