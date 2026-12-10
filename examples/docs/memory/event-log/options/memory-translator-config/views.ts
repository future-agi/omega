// MemoryTranslatorConfig: which events a context view shows. `scope` and `scopeInheritance` pick
// the visible scopes, `parentScopes` adds more, `includeUnverified` shows unpromoted claims, and
// `id` and `version` name the view.
import {
  createMemoryEventLog,
  createMemoryScopeRef,
  createMemoryTranslator,
  type MemoryContextView
} from "@omega/memory";

const org = createMemoryScopeRef({ id: "org:acme", scope: "org", orgId: "acme" });
const ada = createMemoryScopeRef({ id: "user:ada", scope: "user", orgId: "acme", userId: "ada" });
const bob = createMemoryScopeRef({ id: "user:bob", scope: "user", orgId: "acme", userId: "bob" });
const producer = { id: "desk", source: "user" } as const;
const label = (entry: MemoryContextView["entries"][number]) =>
  entry.labels.length > 0 ? `${entry.text} [${entry.labels.join(", ")}]` : entry.text;
const texts = (view: MemoryContextView) => view.entries.map(label);

export async function main() {
  const log = createMemoryEventLog();
  log.append({ kind: "lesson", scope: org, producer, content: { text: "Refunds need receipts." } });
  log.append({ kind: "observe", scope: ada, producer, content: { text: "Ada prefers email." } });
  log.append({ kind: "claim", scope: ada, producer, content: { text: "Ada is on the Pro plan." } });
  log.append({ kind: "observe", scope: bob, producer, content: { text: "Bob prefers phone." } });

  const base = { id: "ada-context", version: "1", scope: ada }; // (1)

  return {
    hierarchy: texts(createMemoryTranslator(base).translate(log)), // (2)
    withClaims: texts(createMemoryTranslator({ ...base, includeUnverified: true }).translate(log)),
    exact: texts(createMemoryTranslator({ ...base, scopeInheritance: "exact" }).translate(log)),
    exactPlusOrg: texts(
      createMemoryTranslator({ ...base, scopeInheritance: "exact", parentScopes: [org] })
        .translate(log)
    ) // (3)
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
