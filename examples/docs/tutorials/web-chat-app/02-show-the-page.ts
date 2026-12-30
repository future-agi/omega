// Tutorial "Build a web chat app", step 2: the server also serves the page, public/index.html: plain
// HTML and JavaScript that read the stream from POST /chat and show the reply as it arrives.
import { createProviderFromModel } from "@future-agi/omega-core";
import { answer, chatRoute } from "./01-stream-a-turn.ts";
import { createAppServer, file, listen, type Routes } from "./server.ts";

export function pageRoutes(): Routes {
  return { "GET /": file(new URL("./public/index.html", import.meta.url), "text/html; charset=utf-8") };
}

export async function main(provider = createProviderFromModel("openai:gpt-6-luna"), port = 3000) {
  const server = createAppServer({
    ...pageRoutes(), // (1)
    "POST /chat": chatRoute(answer(provider))
  });
  console.log(`open ${await listen(server, port)}`);
  return server;
}

if (process.argv[1] === import.meta.filename) {
  const { providerFromCommandLine } = await import("./model.ts"); // run it on a real model
  await main(providerFromCommandLine());
}
