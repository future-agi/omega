// A custom connector for iCalendar files: one segment per event, keyed by the event's UID. It is
// pure and synchronous like the built-in ones, and ingestion treats it exactly the same way.
import { readFile } from "node:fs/promises";
import {
  defaultMemoryConnectors,
  InMemoryMemoryStore,
  ingestMemorySource,
  type MemoryConnectorDrop,
  type MemoryConnectorSource,
  type MemorySourceConnector,
  type MemorySourceSegment
} from "@omega/memory";

const decode = (source: MemoryConnectorSource) =>
  source.text ?? new TextDecoder().decode(source.bytes ?? new Uint8Array());

export function icsConnector(): MemorySourceConnector {
  return {
    id: "icalendar",
    extensions: ["ics"],
    mediaTypes: ["text/calendar"],
    canHandle: (source) => (source.filename ?? source.uri).toLowerCase().endsWith(".ics"), // (1)
    parse(source) {
      const lines = decode(source).replace(/\r\n[ \t]/g, "").split(/\r?\n/); // unfold lines
      const segments: MemorySourceSegment[] = [];
      const dropped: MemoryConnectorDrop[] = [];
      let event: Record<string, string> | undefined;
      for (const line of lines) {
        if (line === "BEGIN:VEVENT") event = {};
        else if (line === "END:VEVENT" && event !== undefined) {
          const { SUMMARY: summary, UID: uid, DTSTART: start, DESCRIPTION: about } = event;
          if (summary === undefined) {
            dropped.push({ reason: "no SUMMARY", sample: uid ?? "?" }); // (2)
          } else {
            const text = [`${summary}.`, start && `Starts ${start}.`, about].filter(Boolean);
            segments.push({
              text: text.join(" "),
              unit: {
                type: "row", // (3)
                ordinal: segments.length + 1,
                label: summary,
                ...(uid !== undefined ? { key: `UID=${uid}` } : {}) // (4)
              }
            });
          }
          event = undefined;
        } else if (event !== undefined && line.includes(":")) {
          const colon = line.indexOf(":");
          event[line.slice(0, colon).split(";")[0]!] = line.slice(colon + 1);
        }
      }
      const warnings: string[] = [];
      return { connectorId: "icalendar", sourceFormat: "icalendar", segments, dropped, warnings };
    }
  };
}

export async function main() {
  const store = new InMemoryMemoryStore();
  const bytes = await readFile(new URL("./fixtures/q3.ics", import.meta.url));
  const receipt = await ingestMemorySource(
    { uri: "file:///calendars/q3.ics", bytes, filename: "q3.ics" },
    { id: "q3-calendar", binding: { scope: "workspace", workspaceId: "acme" }, actor: "ops" },
    { store, connectors: [icsConnector(), ...defaultMemoryConnectors()] } // (5)
  );
  const [hit] = await store.search({
    text: "Kestrel contract review",
    scopes: ["workspace"],
    workspaceId: "acme"
  });
  return { receipt, cited: (hit?.record.metadata?.ingest as { sourceUnit?: unknown }).sourceUnit };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
