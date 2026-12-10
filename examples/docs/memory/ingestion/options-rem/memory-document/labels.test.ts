import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryMemoryStore, ingestMemoryDocument } from "@omega/memory";
import { main } from "./labels.ts";

test("title, tags, kind and importance land on every chunk; the defaults are semantic and 0.6", async () => {
  assert.deepEqual(await main(), [
    {
      document: "travel",
      headingPath: ["Travel policy"],
      tags: ["finance", "travel policy"],
      kind: "procedural",
      importance: 0.9
    },
    { document: "canteen", headingPath: [], tags: [], kind: "semantic", importance: 1 }
  ]);
});

test("the title makes the document recallable by its name; a non-finite importance falls back to 0.6", async () => {
  const store = new InMemoryMemoryStore();
  const binding = { scope: "org", orgId: "acme" } as const;
  const provenance = { sourceUri: "upload://1", channel: "upload", actor: "hr" };
  await ingestMemoryDocument(
    { id: "travel", title: "Travel policy", text: "Book trains for trips under four hours.", binding, provenance },
    { store }
  );
  await ingestMemoryDocument(
    { id: "canteen", text: "The canteen opens at noon.", importance: Number.NaN, binding, provenance },
    { store }
  );
  const [hit] = await store.search({ text: "travel policy", scopes: ["org"], orgId: "acme", limit: 1 });
  assert.equal(hit?.record.content, "Book trains for trips under four hours.");
  const canteen = (await store.list("org")).find((record) => record.content.startsWith("The canteen"));
  assert.equal(canteen?.importance, 0.6);
  assert.equal(canteen?.kind, "semantic");
});

test("the title is the root of every heading path, above the body's own headings", async () => {
  const store = new InMemoryMemoryStore();
  await ingestMemoryDocument(
    {
      id: "travel",
      title: "Travel policy",
      text: "# Booking\n\nBook trains.\n\n## Flights\n\nFlights need approval.",
      format: "markdown",
      binding: { scope: "global" },
      provenance: { sourceUri: "u", channel: "upload", actor: "hr" }
    },
    { store }
  );
  const paths = (await store.list("global")).map((record) => (record.metadata?.ingest as { headingPath: string[] }).headingPath);
  assert.deepEqual(paths, [
    ["Travel policy", "Booking"],
    ["Travel policy", "Booking", "Flights"]
  ]);
});
