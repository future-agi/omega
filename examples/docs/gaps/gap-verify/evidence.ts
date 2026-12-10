// Verification options, the evidence ledger: what counts as a source, the two gates, and the text
// the gates give the model and the operator.
import {
  createEvidenceLedger,
  evidenceOriginKey,
  sourceDiversityGate,
  sourceDiversityGateReceipt,
  structuredRowEvidenceGate,
  structuredRowEvidenceGateReceipt
} from "@omega/core";

export async function main() {
  const lines: string[] = [];
  const ledger = createEvidenceLedger();
  const see = (id: string, name: string, args: unknown, ok: boolean, content: unknown) => {
    ledger.noteToolCall({ id, name, args }); // (1)
    ledger.noteToolResult({ id, name, ok, content });
  };
  const results = [{ url: "https://aster.example" }];
  see("1", "web_search", { query: "aster x2" }, true, { results });
  lines.push(`after search:  ${ledger.snapshot().distinctOrigins} origins; ` +
    `single source ${sourceDiversityGate(ledger, "2.4").singleSource}`); // (2)
  see("2", "web_fetch", { url: "https://docs.aster.example/x2" }, true,
    { title: "X2", text: "The Aster X2 carries a maximum payload of 2.4 kg." });
  see("3", "web_fetch", { url: "https://www.aster.example/x2" }, true, { text: "Payload 2.4 kg." });
  see("4", "web_fetch", { url: "https://dronereview.example/x2" }, false, null);
  see("5", "web_fetch", { url: "http://localhost:8080/x2" }, true, { text: "2.4 kg" });
  const snap = ledger.snapshot();
  lines.push(`after fetches: origins ${snap.origins.join(", ")}; receipts ${snap.receipts}`); // (3)
  const gate = sourceDiversityGate(ledger, "2.4");
  lines.push(`gate:          single source ${gate.singleSource}`);
  lines.push(`receipt:       ${sourceDiversityGateReceipt(gate)}`);
  const quote = "carries a maximum payload of 2.4 kg";
  lines.push(`quote found:   ${ledger.hasSourceQuote(quote)}`); // (4)
  lines.push(`origin keys:   ${evidenceOriginKey("https://bbc.co.uk/a")}, ` +
    `${evidenceOriginKey("http://10.0.0.5/a")}`);

  const rows = createEvidenceLedger();
  const row = (n: number, text: string) =>
    ({ row: n, text, startOffset: 0, totalChars: text.length });
  const sheet = { path: "vendors.xlsx" };
  rows.noteToolCall({ id: "s", name: "extract_spreadsheet", args: sheet }); // (5)
  rows.noteToolResult({ id: "s", name: "extract_spreadsheet", ok: true, content: {
    path: "vendors.xlsx", selectedSheet: { index: 1, name: "Sheet1" }, truncated: false,
    rows: [row(1, "values\tname\tlabel"), row(2, "values\tAcme Robotics\tPT"),
      row(3, "values\tBolt Motors\tES")]
  } });
  rows.noteToolCall({ id: "f", name: "web_fetch", args: { url: "https://acme.example/about" } });
  rows.noteToolResult({ id: "f", name: "web_fetch", ok: true,
    content: { text: "Acme Robotics is based in Porto." } });
  const audit = structuredRowEvidenceGate(rows, "PT, ES");
  const uncovered = audit.uncoveredRows.join("; ");
  lines.push(`rows:          audit ${audit.requiresAudit}; uncovered ${uncovered}`);
  lines.push(`row receipt:   ${structuredRowEvidenceGateReceipt(audit)}`);
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
