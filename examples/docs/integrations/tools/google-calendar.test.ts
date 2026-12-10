// The Google Calendar tools with the model's turns replayed and Google answered by a recording
// stand-in for fetch, so the test needs no key, no Google account and no network.
import assert from "node:assert/strict";
import { test } from "node:test";
import { replyExchange, withReplay } from "@omega/core/testing";
import { MODELS } from "../../_shared/models.js";
import { bookMeeting, main } from "./google-calendar.js";

const TOKEN = "test-google-access-token";
process.env.GOOGLE_ACCESS_TOKEN = TOKEN;

interface Seen { readonly method: string; readonly url: string; readonly authorization: string | null; readonly body: string }

/** A stand-in for Google's Calendar API: records each request and answers from `answer`. */
function google(answer: (url: URL) => unknown) {
  const seen: Seen[] = [];
  const googleFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const authorization = new Headers(init?.headers).get("authorization");
    seen.push({ method: init?.method ?? "GET", url: url.href, authorization, body: String(init?.body ?? "") });
    return Response.json(answer(url));
  }) as typeof fetch;
  return { googleFetch, seen };
}

test("the agent lists events with the read tools and answers", async (t) => {
  t.mock.method(console, "log", () => {});
  const { googleFetch, seen } = google(() => ({ items: [
    { id: "e1", summary: "Planning", start: { dateTime: "2026-11-20T10:00:00Z" }, end: { dateTime: "2026-11-20T11:00:00Z" } },
  ] }));
  const listing = { timeMin: "2026-11-20T00:00:00Z", timeMax: "2026-11-21T00:00:00Z" };
  const { result, requests } = await withReplay({ exchanges: [
    replyExchange(MODELS.openai, { toolCalls: [{ id: "call_1", name: "calendar_list_events", arguments: listing }] }),
    replyExchange(MODELS.openai, { text: "You have Planning at 10:00 UTC.", id: "02" }),
  ] }, () => main(googleFetch));
  assert.equal(result.content, "You have Planning at 10:00 UTC.");
  assert.deepEqual(requests[0]!.view.tools, ["calendar_list_events", "calendar_current_time"]);
  assert.deepEqual(JSON.parse(requests[1]!.view.toolResults[0]!.output), { events: [
    { id: "e1", summary: "Planning", start: { dateTime: "2026-11-20T10:00:00Z" }, end: { dateTime: "2026-11-20T11:00:00Z" } },
  ] });
  assert.equal(new URL(seen[0]!.url).pathname, "/calendar/v3/calendars/primary/events");
  assert.equal(new URL(seen[0]!.url).searchParams.get("singleEvents"), "true");
  assert.ok(seen.every((request) => request.authorization === `Bearer ${TOKEN}`));
  assert.ok(seen.every((request) => !request.url.includes(TOKEN)));
});

for (const approved of [false, true]) {
  test(`calendar_create_event calls Google only when the handler approves (approved: ${approved})`, async () => {
    const { googleFetch, seen } = google(() => ({ id: "n1", htmlLink: "https://calendar.example.com/n1" }));
    const asked: string[] = [];
    const event = { summary: "Sync", start: { dateTime: "2026-11-20T10:00:00Z" }, end: { dateTime: "2026-11-20T10:30:00Z" }, attendees: ["team@example.com"] };
    const { result, requests } = await withReplay({ exchanges: [
      replyExchange(MODELS.openai, { toolCalls: [{ id: "call_1", name: "calendar_create_event", arguments: event }] }),
      replyExchange(MODELS.openai, { text: approved ? "The sync is booked." : "The booking was refused.", id: "02" }),
    ] }, () => bookMeeting((request) => {
      asked.push(`${request.toolName}:${request.risk}`);
      return { approved, reason: approved ? "user approved" : "user refused" };
    }, googleFetch));
    assert.deepEqual(asked, ["calendar_create_event:high"]);
    assert.deepEqual(requests[0]!.view.tools, ["calendar_create_event"]);
    assert.equal(result.toolResults[0]!.ok, approved);
    assert.deepEqual(seen.map((request) => `${request.method} ${request.url}`),
      approved ? ["POST https://www.googleapis.com/calendar/v3/calendars/primary/events?sendUpdates=none"] : []);
  });
}
