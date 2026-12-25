/** Every way a chat shows a tool call hides the same values and leaves the same lines as they are. */
import { redactSecretsInText, type ToolCall } from "@omega/core";
import { describe, expect, it } from "vitest";
import { renderReadOnlyEditDiffCard } from "./edit-diff.js";
import {
  handleStreamRender,
  renderToolResultCard,
  toToolCallRecord,
  toToolResultRecord,
} from "./stream-records.js";
import { safeTuiHandlers, safeTuiText } from "./tui/error-safety.js";
import { previewToolResult } from "./tui/tool-output-preview.js";
import type { TuiApprovalRequest, TuiEventHandlers } from "./tui/types.js";

const call = (command: string): ToolCall => ({ id: "c", name: "shell", arguments: { command } });
const result = (stdout: string) => ({
  id: "c",
  name: "shell",
  ok: true,
  content: { exitCode: 0, stdout, stderr: "" },
});
/** What the card of a question shows for a command, and how many values it says it hides. */
function card(command: string): { readonly command: string; readonly masked: number } {
  let shown: TuiApprovalRequest | undefined;
  const handlers = {
    onApproval: (request: TuiApprovalRequest) => (shown = request),
  } as unknown as TuiEventHandlers;
  safeTuiHandlers(handlers).onApproval({
    id: "a",
    command,
    risk: "high",
  } as unknown as TuiApprovalRequest);
  return { command: shown!.command, masked: shown!.maskedSpanCount ?? 0 };
}
const OUTPUTS: Record<string, (line: string) => string> = {
  "the row of a call": (line) => {
    let out = "";
    const stdout = { write: (text: string) => ((out += text), true) };
    handleStreamRender(
      { kind: "model.stream.tool_call", toolCall: call(line) },
      { stdout },
      () => {},
      false,
      false,
      false,
    );
    return out;
  },
  "the rows of a result": (line) => renderToolResultCard(result(line)),
  "a call in --json": (line) => String(toToolCallRecord(call(line)).arguments?.command),
  "a result in --json": (line) =>
    toToolResultRecord({ ...result(line), ok: false, error: line } as never).error ?? "",
  "the full screen": safeTuiText,
  "the output in the full screen": (line) => JSON.stringify(previewToolResult(result(line))),
  "the card of a question": (line) => card(line).command,
  "the card of an edit": (line) =>
    renderReadOnlyEditDiffCard("a.ts", { removed: [], added: [line] } as never, false, false),
  "a trace, a share or a log": (line) => redactSecretsInText(line),
};

const VALUES = ["Hunter2pass", "hunter2", "p7Lm2qXz9K"];
const WITH_A_SECRET = [
  "DB_PASSWORD=§ node a.mjs",
  "mysql --password § db",
  "tool --api-key '§'",
  "curl -u me:§ https://h.test",
  "sshpass -p § ssh me@h.test",
  'curl -H "x-api-key: §" https://h.test',
  "AccountKey=§;EndpointSuffix=core.test",
];
const ORDINARY = [
  "password: string;",
  "export TOKEN=$MY_TOKEN && echo $OPENAI_API_KEY",
  "API_KEY=your-key-here node a.mjs",
  "console.log(`token=${token} password=${password}`)",
  "client(token=token, password=password)",
  'curl -H "Authorization: Bearer $TOKEN" https://h.test',
  "docker run -u 1000:1000 app",
  "no policy for claim C-307, order 4711, ticket ABC-123, run_01HZX8J7Q4K9",
];

describe.each(Object.entries(OUTPUTS))("%s", (_name, shows) => {
  it.each(WITH_A_SECRET)("hides the value in %s", (form) => {
    for (const value of VALUES) {
      // The word with one digit is a password only where a password is asked for.
      if (value === "hunter2" && !/pass|-u /iu.test(form)) continue;
      const shown = shows(form.replace("§", value));
      expect(shown).not.toContain(value);
      expect(shown).toMatch(/\[redacted|\[REDACTED:/u);
    }
  });

  it("leaves a line without a secret as it is", () => {
    for (const line of ORDINARY) {
      const shown = shows(line);
      expect(shown.includes("redacted") || shown.includes("REDACTED"), `${line} -> ${shown}`).toBe(
        false,
      );
      expect(shown.replaceAll('\\"', '"').replaceAll('\\"', '"')).toContain(line);
    }
  });
});

/** What ends a command without a space, with the next one behind it; also a line break as JSON writes it. */
const NEXT = [
  ";next",
  "|next",
  "&next",
  "&&next",
  "$(next)",
  "`next`",
  ">next",
  "<next",
  "\nnext",
  "\\nnext",
  "\\r\\nnext",
];
describe("a value that is hidden hides no command behind it", () => {
  const assignments = [
    "TOKEN=abc123",
    "DB_PASSWORD=Hunter2pass",
    "api_key=p7Lm2qXz9K",
    `OPENAI_API_KEY=${["sk", "proj", "Zx9".repeat(10)].join("-")}`,
    "x passphrase=abc123",
  ];
  const others = [
    "tool --token abc123def",
    'tool --api-key "p7Lm2qXz9K',
    "psql postgres://me:Hunter2pass",
    `curl -u ${"me:Hunter2pass"}`,
    "curl -H Authorization:p7Lm2qXz9K",
    "sshpass -p Hunter2pass",
    `echo -----BEGIN ${"PRIVATE"} KEY-----`,
  ];
  const cards = ["the card of a question", "the card of an edit"];
  const records = [
    "the row of a call",
    "the rows of a result",
    "a call in --json",
    "a result in --json",
  ];
  it.each([...cards, ...records])("in %s", (name) => {
    const isCard = cards.includes(name);
    for (const line of isCard ? [...assignments, ...others] : assignments)
      for (const next of NEXT) {
        // What the model may not read goes as before, and there `&` and `$` belong to a value.
        if (!isCard && /^(?:&|\$)/u.test(next)) continue;
        const end = line.startsWith("echo")
          ? "; echo -----END PRIVATE KEY-----"
          : "@h.test/x ./run";
        const shown = OUTPUTS[name]!(`${line}${next}${end}`);
        expect(shown, `${line}${next}`).toContain("next");
      }
  });
});

it("shows on a card a program whose path looks like a line of a private key", () => {
  const line = `tools/${"AbcDefGhi0".repeat(5)}/run`;
  const key = ["BEGIN", "END"].map((word) => ["-----", word, " PRIVATE KEY-----"].join(""));
  expect(card(`echo ${key[0]!}\n${line}\necho ${key[1]!}`).command).toContain(line);
});

it("says on the card of a question how many values it hides", () => {
  expect(card("export TOKEN=$MY_TOKEN").masked).toBe(0);
  expect(card(`curl -u ${"me:Hunter2pass"} https://h.test`).masked).toBe(1);
  expect(card(`A_TOKEN=p7Lm2qXz9K curl -u ${"me:Hunter2pass"} https://h.test`).masked).toBe(2);
});
