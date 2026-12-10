// The command behind the Okta page's output block: it runs the example under the same replayed model
// turns and stand-in Okta API as the example's test, and prints what the example prints, then the
// rows the user search returned to the model.
import { markTestFetch, replyExchange, withReplay } from "@omega/core/testing";
import { MODELS } from "../../_shared/models.ts";
import { main as example } from "./okta.ts";

/** A plainly fake token for the fixture; the tools only pass it through. */
export const FIXTURE_TOKEN = "okta-fixture-not-a-token";
export const ENV = { OKTA_ORG: "acme", OKTA_API_TOKEN: FIXTURE_TOKEN };
export const USER_ID = "00ub0oNGTSWTBKOLGLNR";
export const GROUP_ID = "00g1emaKYZTWRYYRRTSK";

export interface OktaCall {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly body: unknown;
}

const USER = {
  id: USER_ID, status: "ACTIVE", created: "2026-01-12T09:30:00.000Z", activated: "2026-01-12T09:31:00.000Z",
  statusChanged: "2026-01-12T09:31:00.000Z", lastLogin: "2026-11-20T08:15:00.000Z", lastUpdated: "2026-11-01T10:00:00.000Z",
  passwordChanged: "2026-01-12T09:31:00.000Z",
  profile: { login: "jane@example.com", email: "jane@example.com", firstName: "Jane", lastName: "Doe", mobilePhone: "555-0100" },
  credentials: { provider: { type: "OKTA", name: "OKTA" } },
  _links: { self: { href: `https://acme.okta.com/api/v1/users/${USER_ID}` } }
};

/** Answer requests to acme.okta.com from a fixed directory for the length of `run`; pass the rest on. */
export async function withOkta<T>(run: () => Promise<T>): Promise<{ result: T; calls: OktaCall[] }> {
  const calls: OktaCall[] = [];
  const previous = globalThis.fetch;
  globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.host !== "acme.okta.com") return previous(input, init);
    const method = init?.method ?? "GET";
    calls.push({ method, url, headers: { ...(init?.headers as Record<string, string>) }, body: init?.body === undefined ? undefined : JSON.parse(String(init.body)) });
    if (method === "GET" && url.pathname === "/api/v1/users") return new Response(JSON.stringify([USER]), { status: 200, headers: { "content-type": "application/json" } });
    if (method === "PUT" && url.pathname === `/api/v1/groups/${GROUP_ID}/users/${USER_ID}`) return new Response(null, { status: 204 });
    return new Response(JSON.stringify({ errorCode: "E0000007", errorSummary: "Not found: Resource not found" }), { status: 404 });
  }) as typeof fetch);
  try {
    return { result: await run(), calls };
  } finally {
    globalThis.fetch = previous;
  }
}

/** The replayed model: search for Jane, add her to `groupId`, answer. */
export function turns(groupId: string) {
  return [
    replyExchange(MODELS.openai, { id: "01", toolCalls: [{ id: "c1", name: "okta_search_users", arguments: { email: "jane@example.com" } }] }),
    replyExchange(MODELS.openai, { id: "02", toolCalls: [{ id: "c2", name: "okta_add_user_to_group", arguments: { groupId, userId: USER_ID } }] }),
    replyExchange(MODELS.openai, { id: "03", text: groupId === GROUP_ID ? "Added Jane Doe to the Engineering group." : "That change needs a person to approve it." })
  ];
}

export async function main() {
  const { result: run } = await withReplay({ exchanges: turns(GROUP_ID) }, () => withOkta(() => example(ENV)));
  console.log("rows:");
  console.log(JSON.stringify(run.result.toolResults[0]!.content, null, 2));
  return run.result;
}

if (process.argv[1] === import.meta.filename) await main();
