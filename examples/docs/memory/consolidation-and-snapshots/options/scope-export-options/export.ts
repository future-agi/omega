// ScopeExportOptions and BundleImportOptions: whether redacted events appear as content-free
// records, and the clocks that stamp the export and the import.
import { createMemoryEventLog, createMemoryScopeRef, exportScope, importBundle } from "@omega/memory";

export async function main() {
  const log = createMemoryEventLog();
  const scope = createMemoryScopeRef({ id: "user:ada", scope: "user", userId: "ada" });
  const producer = { id: "desk", source: "user" } as const;
  log.append({ kind: "observe", scope, producer, content: { text: "Ada prefers email." } });
  const phone = log.append({ kind: "observe", scope, producer, content: { text: "555 0100" } });
  log.append({ kind: "redact", scope, producer, targetEventId: phone.id, reason: "PII" });

  const byDefault = exportScope(log, scope); // (1)
  const withRedacted = exportScope(log, scope, {
    includeRedacted: true,
    now: () => "2026-09-25T00:00:00.000Z" // (2)
  });
  const target = createMemoryEventLog();
  const importedAt = () => "2026-09-26T00:00:00.000Z";
  importBundle(target, withRedacted, { as: "restore", now: importedAt }); // (3)
  const importedFrom = target.list()[0]?.metadata?.importedFrom as Record<string, string>;
  return {
    byDefault: byDefault.events.length,
    withRedacted: withRedacted.events.map((event) => `${event.redacted} ${event.content?.text}`),
    exportedAt: withRedacted.exportedAt,
    importedAt: importedFrom.importedAt,
    sourceTier: importedFrom.sourceTier
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
