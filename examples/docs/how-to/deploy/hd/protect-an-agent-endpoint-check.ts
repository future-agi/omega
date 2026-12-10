// The command behind "Check that it works" on "Protect an agent endpoint": start the server with two
// callers, send it five requests, and print each status and body, plus how many memory records
// were recalled into the model's prompt for that request. The three model turns are recorded OpenAI responses, so no key and no
// network are needed. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import type { AddressInfo } from "node:net";
import { InMemoryMemoryStore } from "@omega/core";
import { MODELS } from "../../../_shared/models.ts";
import { type ReplayFixture, replyExchange, withReplay } from "@omega/core/testing";
import { createProtectedServer, loadCallers, sha256 } from "./protect-an-agent-endpoint.ts";

export const TOKENS = { ada: "ada-token-5f1c", bob: "bob-token-93ab" };

/** What the operator keeps in AGENT_CALLERS: hashes, never the tokens. */
export const AGENT_CALLERS = JSON.stringify([
  { tokenSha256: sha256(TOKENS.ada), userId: "ada", orgId: "acme" },
  { tokenSha256: sha256(TOKENS.bob), userId: "bob", orgId: "acme" }
]);

export const fixture: ReplayFixture = {
  exchanges: [
    replyExchange(MODELS.openai, { id: "01", text: "Noted: your locker code is 4417." }, {
      userIncludes: ["My locker code is 4417."]
    }),
    replyExchange(MODELS.openai, { id: "02", text: "Your locker code is 4417." }, {
      userIncludes: ["What is my locker code?"]
    }),
    replyExchange(MODELS.openai, { id: "03", text: "I do not know your locker code." }, {
      userIncludes: ["What is my locker code?"]
    })
  ]
};

export const REQUESTS = [
  { label: "no token", token: undefined, body: { message: "What is my locker code?" } },
  { label: "wrong token", token: "guessed-token", body: { message: "What is my locker code?" } },
  { label: "ada tells", token: TOKENS.ada, body: { message: "My locker code is 4417.", conversation: "gym" } },
  { label: "ada asks", token: TOKENS.ada, body: { message: "What is my locker code?", conversation: "gym" } },
  {
    label: "bob asks",
    token: TOKENS.bob,
    body: { message: "What is my locker code?", conversation: "gym", userId: "ada" } // claims to be Ada
  }
] as const;

export async function send(url: string, token: string | undefined, body: unknown) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (token !== undefined) headers.authorization = `Bearer ${token}`;
  const response = await fetch(url, { method: "POST", headers, body: JSON.stringify(body) });
  return { status: response.status, text: await response.text(), auth: response.headers.get("www-authenticate") };
}

export async function main() {
  const { result, requests } = await withReplay(fixture, async () => {
    const server = createProtectedServer(loadCallers(AGENT_CALLERS), new InMemoryMemoryStore());
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/chat`;
    try {
      const responses = [];
      for (const request of REQUESTS) responses.push(await send(url, request.token, request.body));
      return responses;
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
  let modelCall = 0;
  const lines = result.map((response, index) => {
    const line = `${REQUESTS[index]!.label.padEnd(11)} ${response.status} ${response.text}`;
    if (response.status !== 200) return line;
    const recalled = requests[modelCall++]!.view.system.split("[mem:").length - 1;
    return `${line}  (memories recalled: ${recalled})`;
  });
  for (const line of lines) console.log(line);
  return { responses: result, requests, lines };
}

if (process.argv[1] === import.meta.filename) await main();
