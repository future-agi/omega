// Back up one scope of the event log and restore it into another log. The bundle leaves out
// deleted events and redacted content; an edited bundle is refused before anything is written.
import {
  createMemoryEventLog,
  createMemoryScopeRef,
  exportScope,
  importBundle,
  MemoryMgmtError
} from "@omega/memory";

export async function main() {
  const source = createMemoryEventLog();
  const scope = createMemoryScopeRef({ id: "user:ada", scope: "user", userId: "ada" });
  const producer = { id: "desk", source: "conversation" } as const;
  const say = (text: string) =>
    source.append({ kind: "observe", scope, producer, content: { text } });
  say("Ada prefers email.");
  const phone = say("Ada's phone is 555 0100.");
  const city = say("Ada lives in Porto.");
  source.append({ kind: "redact", scope, producer, targetEventId: phone.id, reason: "PII" });
  source.append({ kind: "delete", scope, producer, targetEventId: city.id, reason: "moved" });

  const bundle = exportScope(source, scope, { includeRedacted: true }); // (1)
  const target = createMemoryEventLog();
  const report = importBundle(target, bundle, { as: "restore" }); // (2)

  let tampered = "";
  try {
    importBundle(createMemoryEventLog(), { ...bundle, exportedAt: "2020-01-01T00:00:00.000Z" }, {
      as: "restore"
    });
  } catch (error) {
    tampered = (error as MemoryMgmtError).code; // (3)
  }
  return {
    exported: bundle.events.map((e) => (e.redacted ? "(redacted)" : e.content?.text)),
    tombstones: bundle.tombstones.map((t) => t.kind),
    imported: target.list().map((e) => `${e.content?.text} [${e.producer.source}]`), // (4)
    skippedRedacted: report.skippedRedacted.length,
    tampered
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
