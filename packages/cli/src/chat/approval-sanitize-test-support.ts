import { expect } from "vitest";
import { PassThrough } from "node:stream";
import type { LocalSandbox, ToolApprovalRequest, ModelProvider, ToolCall } from "@omega/core";
import type { makeChatApproveTool } from "./approval-gate.js";
import { asBuiltInCall } from "./built-in-request.test-helper.js";
import type { ChatCommandIo } from "./types.js";

// Proposed copy, deliberately asserted byte-for-byte. No production change in this pick.
export const WARNING = "Hidden characters found. View hides unsafe types; you approve the original.";
/**
 * The same on a card that is one question, and above its opened text. The line card, a notice, and the small, the script and the
 * sign-in card say WARNING. "; they are shown here as codes" follows where the text of the request holds a code.
 */
export const CARD_WARNING = "It holds characters that cannot be seen";
/** The rows of a screen say that characters are hidden. A wrap can take a space, and a frame is no letter. */
export const warnsOfHidden = (drawn: string): boolean => {
  const letters = (text: string): string => text.replace(/[^A-Za-z]/gu, "");
  return [WARNING, CARD_WARNING].some((said) => letters(drawn).includes(letters(said)));
};
export const cp = (...points: number[]): string => String.fromCodePoint(...points);
export interface Probe { readonly id: string; readonly value: string; readonly points: readonly number[] }
const c0 = Array.from({ length: 32 }, (_, n) => n).filter((n) => n !== 9 && n !== 10);
const c1 = Array.from({ length: 32 }, (_, n) => n + 128);
export const probes: readonly Probe[] = [
  { id: "H01", value: cp(27) + "~", points: [27] },
  { id: "H02", value: cp(27) + "[2J", points: [27] },
  { id: "H03", value: cp(27) + "]0;x" + cp(7), points: [27, 7] },
  { id: "H04", value: cp(27) + "]0;x" + cp(27, 92), points: [27] },
  { id: "H05", value: cp(...c0), points: c0 },
  { id: "H06", value: cp(...c1), points: c1 },
  { id: "H07", value: cp(127), points: [127] },
  ...[0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069]
    .map((point, i) => ({ id: `H${String(i + 8).padStart(2, "0")}`, value: cp(point), points: [point] })),
  ...[0x200b, 0x200c, 0x200d, 0x2060, 0x2061, 0x2062, 0x2063, 0x2064, 0xfeff, 0xad]
    .map((point, i) => ({ id: `Z${String(i + 1).padStart(2, "0")}`, value: cp(point), points: [point] })),
  { id: "P0", value: "printable", points: [] }
];
export const begin = "asbegin";
export const end = "asend";
export const payload = (probe: Probe): string => begin + probe.value + end;
// Independent code-point oracle, not the implementation's sanitizer. LF/TAB are permitted structure.
const unsafe = (n: number): boolean => n <= 8 || (n >= 11 && n <= 31) || (n >= 127 && n <= 159)
  || n === 0x61c || n === 0x200e || n === 0x200f || (n >= 0x2028 && n <= 0x202e)
  || (n >= 0x2066 && n <= 0x2069);
export interface Measurement {
  readonly id: string; readonly surface: string; readonly field: string; readonly probe: string;
  readonly spans: number; readonly unsafeCount: number; readonly rawCount: number; readonly warning: boolean;
  readonly printablePreserved: boolean;
}
export const measurements: Measurement[] = [];
export function measure(id: string, surface: string, field: string, probe: Probe, rendered: string): Measurement {
  // This is the emitted frame/card, not Text props. No strip-ANSI operation is allowed here.
  // Trusted Ink borders/styles sit outside the two fixture markers.
  const spans: string[] = [];
  let cursor = 0;
  for (;;) {
    const start = rendered.indexOf(begin, cursor);
    if (start < 0) break;
    const finish = rendered.indexOf(end, start + begin.length);
    if (finish < 0) break;
    spans.push(rendered.slice(start + begin.length, finish));
    cursor = finish + end.length;
  }
  const points = [...spans.join("")].map((char) => char.codePointAt(0)!);
  const row: Measurement = { id, surface, field, probe: probe.id, spans: spans.length,
    unsafeCount: points.filter(unsafe).length,
    rawCount: points.filter((point) => probe.points.includes(point)).length,
    warning: rendered.includes(WARNING) || rendered.includes(CARD_WARNING), printablePreserved: spans.some((span) => span === probe.value) };
  measurements.push(row);
  return row;
}
export function assertMeasurement(row: Measurement, requireSpan = true): void {
  if (requireSpan) expect.soft(row.spans > 0, `${row.id}: producer data reached rendered output`).toBe(true);
  expect.soft(row.unsafeCount === 0, `${row.id}: rendered data contains no unsafe code point`).toBe(true);
  expect.soft(row.warning === (row.probe !== "P0"), `${row.id}: fixed warning presence matches input`).toBe(true);
  if (row.probe === "P0" && requireSpan) expect.soft(row.printablePreserved, `${row.id}: printable control remains visible`).toBe(true);
}
export function emitMeasurements(): void {
  // Counts/booleans/IDs only. Never serialize the payload, request, frame, command or error.
  for (const row of measurements) console.info("APPROVAL_SANITIZE_MEASURE " + JSON.stringify(row));
}
export type Producer = "SHELL" | "TERMEXEC" | "EDITPATH" | "DELETEPATH" | "MCPNAME" | "MCPARGS" | "MCPKEY"
  | "MCPTITLE" | "ORCH" | "SANDBOX" | "EDITOLD" | "EDITNEW" | "EDITUNREAD" | "EDITFALLBACKOLD"
  | "EDITFALLBACKNEW" | "EDITMISMATCH" | "WRITEPATH" | "WRITEREMOVED" | "WRITEADDED" | "WRITENEW";
export const lineProducers: readonly Producer[] = ["SHELL", "TERMEXEC", "EDITPATH", "DELETEPATH", "MCPNAME",
  "MCPARGS", "MCPKEY", "MCPTITLE", "ORCH", "SANDBOX", "EDITOLD", "EDITNEW", "EDITUNREAD",
  "EDITFALLBACKOLD", "EDITFALLBACKNEW", "EDITMISMATCH", "WRITEPATH", "WRITEREMOVED", "WRITEADDED", "WRITENEW"];
/** What reading a file as text gives when one byte of it is no UTF-8. The gate is not certain about an edit of such a file, so it asks, and the card says that the edit does not match. */
const NOT_UTF8 = "before\uFFFD\n";
export function producerInput(producer: Producer, value: string): {
  request: ToolApprovalRequest; current: string; unreadable: boolean; workspace: string;
} {
  let toolName = "edit_file";
  let args: ToolApprovalRequest["arguments"] = { path: "fixture.txt", oldString: "before", newString: "after" };
  let current = "before\n";
  let unreadable = false;
  let workspace = "/approval-fixture";
  switch (producer) {
    case "SHELL": toolName = "shell"; args = { command: `chmod 777 ${value}` }; break;
    case "TERMEXEC": toolName = "terminal_exec"; args = { command: "chmod", args: ["777", value] }; break;
    case "EDITPATH": args = { ...args, path: `${value}.txt` }; break;
    case "DELETEPATH": toolName = "file_delete"; args = { path: `${value}.txt` }; break;
    case "MCPNAME": toolName = `mcp_${value}`; args = {}; break;
    case "MCPARGS": toolName = "mcp_fixture"; args = { query: value }; break;
    case "MCPKEY": toolName = "mcp_fixture"; args = { [value]: "ordinary" }; break;
    case "MCPTITLE": toolName = "mcp_fixture"; args = {}; break;
    case "ORCH": toolName = "run_task_tree"; args = { task: value }; break;
    case "SANDBOX": toolName = "shell"; args = { command: "chmod 777 fixture" }; workspace = "/" + value; break;
    case "EDITOLD": current = value + "\n"; args = { ...args, oldString: value }; break;
    // A new text with a NUL fits no text file, so such an edit is asked about only when the file is no UTF-8 text either.
    case "EDITNEW": args = { ...args, newString: value }; if (value.includes("\0")) current = NOT_UTF8; break;
    case "EDITUNREAD": args = { ...args, path: value + ".txt" }; unreadable = true; break;
    case "EDITFALLBACKOLD": args = { ...args, oldString: value }; unreadable = true; break;
    case "EDITFALLBACKNEW": args = { ...args, newString: value }; unreadable = true; break;
    case "EDITMISMATCH": current = NOT_UTF8; args = { ...args, oldString: value }; break;
    case "WRITEPATH": toolName = "file_write"; args = { path: value + ".txt", content: "after\n" }; break;
    case "WRITEREMOVED": toolName = "file_write"; current = value + "\n"; args = { path: "fixture.txt", content: "after\n" }; break;
    case "WRITEADDED": toolName = "file_write"; args = { path: "fixture.txt", content: value + "\n" }; break;
    case "WRITENEW": toolName = "file_write"; args = { path: "fixture.txt", content: value + "\n" }; unreadable = true; break;
  }
  const request: ToolApprovalRequest = { id: "fixture-request", callId: "fixture-call",
    toolName: toolName as ToolApprovalRequest["toolName"], arguments: args, reason: "fixture", risk: "high",
    ...(producer === "MCPTITLE" ? { annotations: { title: value } } : {}),
    ...(producer === "ORCH" ? { annotations: { risk: "high" as const,
      provenance: { kind: "local" as const, source: "@omega/cli/chat/task-tree-run-tool" } } } : {}) };
  return { request: producer.startsWith("MCP") ? request : asBuiltInCall(request), current, unreadable, workspace };
}
export function fixtureSandbox(input: ReturnType<typeof producerInput>): LocalSandbox {
  const readFile = async (): Promise<string> => {
    if (input.unreadable) throw new Error("fixture file unavailable");
    return input.current;
  };
  const readFileBytes = async (): Promise<Uint8Array> => {
    const text = await readFile();
    return text === NOT_UTF8 ? Buffer.from("before\xff\n", "latin1") : new TextEncoder().encode(text);
  };
  return { root: input.workspace, readFile, readFileBytes } as unknown as LocalSandbox;
}
export function prepareLineCard(producer: Producer, value: string) {
  const input = producerInput(producer, value);
  const stdout = Object.assign(new PassThrough(), { isTTY: true, columns: 120 });
  const chunks: string[] = [];
  stdout.on("data", (chunk: Buffer) => chunks.push(chunk.toString("utf8")));
  let reads = 0;
  const io: ChatCommandIo = { stdout, isTty: true, stdinIsTty: true, color: false,
    workspace: input.workspace, readControlLine: async () => { reads += 1; return "n"; } };
  return { input, io, stdout, chunks, reads: () => reads };
}
export async function lineCard(
  fixture: ReturnType<typeof prepareLineCard>,
  decide: ReturnType<typeof makeChatApproveTool>
): Promise<string> {
  try {
    const decision = await decide(fixture.input.request);
    expect(!decision.approved && fixture.reads() === 1, "AS-L: real producer asked and denied once").toBe(true);
    return fixture.chunks.join("");
  } finally { fixture.stdout.destroy(); }
}
export function scripted(calls: readonly ToolCall[]): ModelProvider {
  let index = 0;
  return { id: "fixture", supports: ["text"], async generate() {
    const call = calls[index++];
    return call === undefined ? { content: "done" } : { content: "", toolCalls: [call] };
  } };
}
