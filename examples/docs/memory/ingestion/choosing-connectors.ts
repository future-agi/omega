// Which connector reads a source: the first in the list whose canHandle accepts it. The default list
// ends with a text connector that takes only text extensions, so an unknown format is refused.
import {
  defaultMemoryConnectors,
  MemoryIngestError,
  resolveMemoryConnector,
  type MemoryConnectorSource
} from "@omega/memory";
import { icsConnector } from "./icalendar-connector.ts";

const pick = (source: MemoryConnectorSource, connectors = defaultMemoryConnectors()) => {
  try {
    return resolveMemoryConnector(source, connectors).id;
  } catch (error) {
    return (error as MemoryIngestError).code; // (1)
  }
};

export async function main() {
  return {
    order: defaultMemoryConnectors().map((connector) => connector.id), // (2)
    csvAsText: pick({ uri: "https://x.test/export", mediaType: "text/csv", text: "a,b\n1,2" }),
    page: pick({ uri: "https://x.test/about", text: "<!doctype html><p>Hi</p>" }), // (3)
    word: pick({ uri: "file:///contract.docx", bytes: new Uint8Array([80, 75]) }),
    icsByDefault: pick({ uri: "file:///q3.ics", text: "BEGIN:VCALENDAR" }),
    icsWithMine: pick({ uri: "file:///q3.ics", text: "BEGIN:VCALENDAR" }, [
      icsConnector(),
      ...defaultMemoryConnectors() // (4)
    ])
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
