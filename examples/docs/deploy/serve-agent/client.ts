import { readFile } from "node:fs/promises";
import { StudioClient } from "@omega/studio-protocol";

export async function main(baseUrl: string, tokenFile: string) {
  const token = (await readFile(tokenFile, "utf8")).trim();
  const client = new StudioClient({ baseUrl, token });
  const thread = await client.createThread({ entryId: "helper" });
  const result = await client.sendChatMessage(thread.id, { message: "Hello" });
  const chat = await client.chat(thread.id);
  return { status: result.status, transcript: chat.transcript };
}

if (process.argv[1] === import.meta.filename) {
  console.log(await main(process.argv[2] ?? "http://127.0.0.1:8080", process.argv[3] ?? ".omega/docs-serve/token"));
}
