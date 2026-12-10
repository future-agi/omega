// memoryAdmissionVerdict: the admission law as a function. It names the gate that withheld a record
// from a query, without running a search.
import { InMemoryMemoryStore, memoryAdmissionVerdict, type MemoryQuery } from "@omega/memory";

export async function main() {
  const store = new InMemoryMemoryStore();
  const note = await store.put({
    scope: "user",
    ownerId: "ada",
    sessionId: "monday", // (1)
    content: "Ada's locker code is 4417.",
    tags: ["locker"],
    importance: 0.5
  });

  const ada = { text: "locker", scopes: ["user" as const], ownerId: "ada" };
  const cases: [string, MemoryQuery][] = [
    ["owner, same session", { ...ada, sessionId: "monday" }],
    ["owner, no session", ada],
    ["owner, other session", { ...ada, sessionId: "friday" }],
    ["other owner", { ...ada, ownerId: "bob" }],
    ["no owner", { text: "locker", scopes: ["user"] }],
    ["scope not asked", { ...ada, scopes: ["workspace"] }],
    ["tag not carried", { ...ada, tags: ["billing"] }]
  ];
  for (const [label, query] of cases) {
    const verdict = memoryAdmissionVerdict(note, query); // (2)
    const outcome = verdict.admitted ? "admitted" : `withheld by ${verdict.gate}`;
    console.log(`${label.padEnd(21)} ${outcome}`);
  }
}

if (process.argv[1] === import.meta.filename) await main();
