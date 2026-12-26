import { describe, expect, it } from "vitest";
import { describeToolAction, droppedActionsDigest } from "./context-dropped-digest.js";
import { argumentTexts, finishedCallsText } from "./context-dropped-digest.js";
import type { JsonObject, Message } from "./types.js";

const HIDDEN = "Tr0ub4dor-Kiesel";
const PIECE = "aB3+".repeat(10);

const messages = (name: string, args: JsonObject): Message[] => [
  { role: "assistant", content: "", toolCalls: [{ id: "c1", name, arguments: args }] },
  { role: "tool", name, toolCallId: "c1", content: '"Done."' },
];
/** A step as every place shows it: the list, the note for left-out messages, and a receipt. */
const shown = (name: string, args: JsonObject): string => {
  const calls = messages(name, args);
  return [
    finishedCallsText(calls),
    droppedActionsDigest(calls)?.content,
    droppedActionsDigest(Array.from({ length: 41 }, () => calls).flat())?.content,
    describeToolAction(calls[0]!.toolCalls![0]!, '"Done."'),
  ].join("\n");
};

describe("the arguments of a finished step", () => {
  it.each<[string, string, JsonObject]>([
    ["a short name", "login", { user: "ann", pass: HIDDEN }],
    ["a short name with a word before it", "login", { user: "ann", db_pwd: HIDDEN }],
    ["a name in one word", "login", { user: "ann", userPass: HIDDEN }],
    ["a name in German", "login", { user: "ann", Benutzerpasswort: HIDDEN }],
    ["a number", "set_pin", { user: "ann", pin: 48213377 }],
    ["a list", "login", { user: "ann", passwd: [HIDDEN, "x"] }],
    [
      "a field of a form",
      "browser_fill_form",
      { user: "ann", fields: [{ name: "Password", type: "textbox", value: HIDDEN }] },
    ],
    ["a field by its type", "fill", { user: "ann", type: "password", value: HIDDEN }],
    [
      "a field in words",
      "browser_type",
      { user: "ann", element: "password field", ref: "e12", text: HIDDEN },
    ],
    [
      "a field by its place",
      "fill",
      { user: "ann", selector: "input[name=user_pass]", value: HIDDEN },
    ],
    ["a variable", "deploy", { app: "ann", env: [{ name: "DB_PASSWORD", value: HIDDEN }] }],
    ["a variable and its value", "set_variable", { user: "ann", key: "API_KEY", value: HIDDEN }],
    [
      "the name of the step itself is the main argument",
      "set_variable",
      { name: "DB_PASSWORD", user: "ann", value: HIDDEN },
    ],
    [
      "a header in two fields",
      "call",
      { user: "ann", headers: [{ name: "X-Api-Key", value: HIDDEN }] },
    ],
    ["a header as a pair", "call", { user: "ann", headers: [["X-Api-Key", HIDDEN]] }],
    ["a flag and its value", "run", { user: "ann", args: ["--password", HIDDEN] }],
    ["the name of the tool", "secrets_put", { user: "ann", name: "db", content: HIDDEN }],
    ["an element", "call", { user: "ann", body: `<user>x</user><password>${HIDDEN}</password>` }],
    ["JSON in a text", "call", { user: "ann", body: JSON.stringify({ a: { pass: HIDDEN } }) }],
    ["a list as JSON", "call", { user: "ann", body: JSON.stringify([["X-Api-Key", HIDDEN]]) }],
    ["a line of a text", "call", { user: "ann", body: `a: 1\npass: ${HIDDEN}\nb: 2` }],
    ["a sentence", "send_mail", { to: "ann", text: `Your password is ${HIDDEN}` }],
    ["a key without a beginning", "store", { user: "ann", text: `use ${PIECE} for it` }],
  ])("do not show a secret that a name tells: %s", (_, name, args) => {
    const text = shown(name, args);
    for (const hidden of [HIDDEN, "48213377", PIECE]) expect(text).not.toContain(hidden);
    // Whom the step was for stays: it is what tells the steps apart.
    expect(finishedCallsText(messages(name, args))).toContain("ann");
  });

  it("do not show the other half of a key whose beginning is known", () => {
    const start = `ghp_${"Z8w1".repeat(9)}`;
    const text = shown("store", {
      user: "ann",
      a: start,
      b: "Q7x9".repeat(6),
      parts: [start, "Q7x9".repeat(6)],
    });
    expect(text).not.toContain("Q7x9");
    expect(text).toContain("ann");
  });

  it("stay as they are where a name only sounds like it", () => {
    for (const args of [
      { to: "ann@shop.test", subject: "Password reset", text: "Please open the page" },
      { customer: "Passaic Pizza", message: "The bypass is open" },
      { name: "Pinboard", color: "red" },
      { passenger: "Ann", pinned: true, compass: "north" },
      { max_tokens: 500, model: "small" },
      { path: "docs/tokens.md", revision: "3f1c9d2e7b8a4c5d6e7f8091a2b3c4d5e6f70812" },
      { document: "1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgVE2upms" },
    ] as JsonObject[]) {
      const [text] = argumentTexts([{ name: "step", args }]);
      expect(text).not.toContain("[redacted]");
    }
  });

  it("are masked in a short time, also when they are large", () => {
    const started = Date.now();
    for (const piece of ["a", "<a>", "pass ", "pass: ", "a_", "aB3+", "<password ", " "])
      argumentTexts([{ name: "step", args: { text: piece.repeat(200_000) } }]);
    expect(Date.now() - started).toBeLessThan(20_000);
  });
});
