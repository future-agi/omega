import {
  type AgentSpec,
  type JsonObject,
  type Message,
  type ModelRequest,
  OmegaRuntime,
  ProviderRegistry,
} from "@omega/core";
import { describe, expect, it } from "vitest";
import {
  endOfStep,
  FINISHED_STEPS_METADATA_KEY,
  finishedStepsIn,
  finishedStepsOf,
  joinedSteps,
  keepWithinChat,
  onlyCounted,
  restoredFinishedSteps,
  savedFinishedSteps,
  withFinishedSteps,
} from "./finished-steps.js";
import { endedTurnRow } from "./turn-checkpoint.js";
import {
  dropTurnWork,
  fitTurnWork,
  historyWithTurnWork,
  readSteps,
  ROOM_TO_GO_ON,
} from "./turn-work.js";
import { TURN_STOPPED, withoutWorkList } from "./turn-work-done.js";

let ids = 0;
const step = (name: string, args: JsonObject, content = "Sent."): Message[] => {
  const id = `c${(ids += 1)}`;
  return [
    { role: "assistant", content: "", toolCalls: [{ id, name, arguments: args }] },
    { role: "tool", name, toolCallId: id, content },
  ];
};
const mail = (to: string, content?: string): Message[] =>
  step(
    "send_mail",
    { to, text: `Dear ${to}, ${"your order is on its way. ".repeat(30)}` },
    content,
  );
const reads = (name: string): boolean => ["file_read", "list_orders"].includes(name);
const answer = (steps: Message[]): Message =>
  withFinishedSteps({ role: "assistant", content: "Done." }, finishedStepsOf(steps, reads));
const names = (row: Message): string[] =>
  (finishedStepsIn(row)?.rows ?? [])
    .flatMap(({ toolCalls }) => toolCalls ?? [])
    .map((call) => String(call.arguments["to"]));

describe("what a turn leaves behind", () => {
  it("is nothing when it only read, wrote files, ran commands or remembered something", () => {
    const rows = [
      ...step("file_read", { path: "a.txt" }),
      ...step("list_orders", {}),
      ...step("edit", { path: "a.txt" }),
      ...step("bash", { command: "ls" }),
      ...step("web_fetch", { url: "https://shop.test" }),
      ...step("remember", { fact: "Releases ship on Fridays." }),
      ...step("forget", { query: "Fridays" }),
    ];
    expect(finishedStepsOf(rows, reads)).toBeUndefined();
    const row: Message = { role: "assistant", content: "Read." };
    expect(withFinishedSteps(row, finishedStepsOf(rows, reads))).toBe(row);
  });

  it("is each step that may have done something, short", () => {
    const steps = finishedStepsOf(
      [...step("file_read", { path: "a.txt" }), ...mail("ann@shop.test"), ...mail("bob@shop.test")],
      reads,
    )!;
    expect(steps.rows).toHaveLength(4);
    expect(JSON.stringify(steps.rows)).toContain("ann@shop.test");
    for (const { toolCalls } of steps.rows)
      for (const call of toolCalls ?? [])
        expect(String(call.arguments["text"]).length).toBeLessThanOrEqual(201);
  });

  describe("says how a step ended as its whole answer does", () => {
    const long = "The server wrote a long line about what it had tried before. ".repeat(8);
    const texts = [
      `Queued. ${long}`,
      `Error: the letter was refused. ${long}`,
      `${long}Error: the letter was refused. ${long}`,
      `Error: the request timed out. ${long}`,
      `Error: no letter. ${long}The request timed out after 30 seconds. ${long}`,
      `Error: no letter. ${long}The request timed out.`,
      `Could not send the letter. ${long}`,
    ];
    const parts = (text: string) => [{ type: "text", text }];
    const many = Object.fromEntries(Array.from({ length: 45 }, (_, index) => [`f${index}`, index]));
    const shapes: Record<string, (text: string) => unknown> = {
      "a text": (text) => text,
      "an answer that says that it went well": (text) => ({ ok: true, text }),
      "an error": (text) => ({ ok: false, error: text }),
      "an error with a message": (text) => ({ ok: false, error: { message: text } }),
      "only an error": (error) => ({ error }),
      "the parts of an MCP server": (text) => ({ content: parts(text) }),
      "such parts with isError": (text) => ({ content: parts(text), isError: true }),
      "a list of parts": parts,
      "JSON in such a part": (error) => ({ content: parts(JSON.stringify({ ok: false, error })) }),
      "a status in such a part": (detail) => ({
        content: parts(JSON.stringify({ status: "failed", detail })),
      }),
      "a status of a gateway": (error) => ({ ok: false, status: 504, error }),
      "a time limit": (text) => ({ timedOut: true, text }),
      "a list of errors": (message) => ({ errors: [{ message }] }),
      "an edited call": (error) => ({
        approval: "edited",
        note: long,
        result: { ok: false, error },
      }),
      "an edited call of an MCP server": (text) => ({
        approval: "edited",
        note: long,
        result: { content: parts(text) },
      }),
      "a refusal": (reason) => ({ approval: "rejected", reason }),
      "a repeat that was not made": (note) => ({ repeated: true, note }),
      "many fields before it": (error) => ({ ...many, ok: false, error }),
      "a command": (stdout) => ({ exitCode: 1, stdout }),
    };

    /** By core's own rule, read from what it lists of a finished step. That rule is not public, so it comes from its source. */
    const ofCore = async (answer: string): Promise<string> => {
      const source = new URL("../../../core/src/context-dropped-digest.ts", import.meta.url).href;
      const { finishedCallsText } = (await import(source)) as {
        finishedCallsText: (rows: readonly Message[]) => string | undefined;
      };
      const list = finishedCallsText(mail("ann@shop.test", answer));
      if (list === undefined) return "none";
      return list.includes("[STEPS ALREADY DONE]") ? "done" : "unknown";
    };

    it("by the same rule as core, whatever the answer looks like", async () => {
      const texts = [
        "",
        "null",
        "5",
        "[]",
        "{}",
        "{",
        "true",
        '"Error: no"',
        " { } ",
        "error",
        "Exception report sent",
      ];
      const words = [
        "ok",
        "failed",
        "timed out",
        "HTTP 504",
        "status: 404",
        "ECONNREFUSED",
        "terminated",
        "",
      ];
      const values = [
        true,
        false,
        null,
        0,
        1,
        200,
        404,
        502,
        504,
        "504",
        [],
        ["x"],
        {},
        { message: "fetch failed" },
      ];
      const keys = [
        "ok",
        "success",
        "isError",
        "timedOut",
        "exitCode",
        "error",
        "status",
        "statusCode",
        "status_code",
      ];
      for (const key of [
        ...keys,
        "state",
        "result",
        "errors",
        "exception",
        "approval",
        "repeated",
        "content",
      ])
        for (const value of [...values, ...words, "edited", "rejected"])
          for (const more of [{}, { ok: false }, { result: { error: "timed out" } }])
            texts.push(JSON.stringify({ [key]: value, ...more }));
      for (const text of [...texts])
        texts.push(JSON.stringify({ content: parts(text) }), JSON.stringify(parts(text)));
      for (const text of texts) expect(endOfStep(text), text).toBe(await ofCore(text));
    }, 60_000);

    it("also when an answer holds what cannot become a text", () => {
      expect(endOfStep('{"status":{"toString":1},"id":7}')).toBe("done");
      expect(endOfStep('{"ok":false,"status":[{"toString":1}]}')).toBe("none");
    });

    it.each(Object.keys(shapes))("%s", async (shape) => {
      for (const text of texts) {
        const said = shapes[shape]!(text);
        const rows = mail("ann@shop.test", typeof said === "string" ? said : JSON.stringify(said));
        const end = endOfStep(rows[1]!.content);
        expect(await ofCore(String(rows[1]!.content)), text).toBe(end);
        const kept = finishedStepsOf(rows, reads)?.rows[1]!.content;
        expect(kept === undefined ? "none" : endOfStep(kept), text).toBe(end);
        // The same for the steps of a message that was stopped, where the room is short.
        for (const room of [240, 700]) {
          const cut = fitTurnWork(rows, { whole: room, most: 100_000 }).rows[1]!.content;
          expect(endOfStep(cut), `${room}: ${cut}`).toBe(end);
          expect(cut.length).toBeLessThanOrEqual(room + 600);
          expect(
            fitTurnWork([rows[0]!, { ...rows[1]!, content: cut }], { whole: 1, most: 100_000 })
              .rows,
          ).toHaveLength(2);
        }
      }
    });
  });

  it("holds no secret, also not half of one", () => {
    const key = `sk-ant-api03-${"A1b2C3d4".repeat(12)}`;
    const text = JSON.stringify(
      finishedStepsOf(
        step(
          "call_api",
          { url: "https://shop.test", note: `${"x ".repeat(62)}${key}` },
          `the key is ${key}`,
        ),
        reads,
      ),
    );
    expect(text).toContain("https://shop.test");
    expect(text).not.toMatch(/A1b2C3d4/u);
  });
});

it("is what the runtime reads: one list for the model, and nothing else of it", async () => {
  const requests: ModelRequest[] = [];
  const providers = new ProviderRegistry().register({
    id: "m",
    supports: ["text"],
    generate: async (request) => {
      requests.push(request);
      return { content: "Nobody is left.", usage: { inputTokens: 1, outputTokens: 1 } };
    },
  });
  const agent: AgentSpec = { id: "a", name: "A", instructions: "Help.", model: "m", tools: [] };
  const history: Message[] = [
    { role: "user", content: "Write to the first two." },
    answer([
      ...mail("ann@shop.test"),
      ...mail("bob@shop.test", '{"ok":false,"error":"no such address"}'),
    ]),
  ];
  await new OmegaRuntime({ providers }).run(agent, { input: "Write to everyone.", history });
  const sent = JSON.stringify(requests[0]!.messages);
  expect(sent.match(/STEPS ALREADY DONE/gu)).toHaveLength(1);
  expect(sent).toContain("ann@shop.test");
  expect(sent).not.toContain("bob@shop.test");
  expect(sent).not.toContain(FINISHED_STEPS_METADATA_KEY);
});

describe("a whole chat", () => {
  const people = Array.from({ length: 200 }, (_, i) => `person-${i}@shop.test`);

  it("keeps the newest steps within its room and counts the others", () => {
    const history = people.map((to) => answer(mail(to)));
    keepWithinChat(history, 20_000);
    expect(JSON.stringify(history.map(finishedStepsIn)).length).toBeLessThan(40_000);
    expect(names(history.at(-1)!)).toEqual(["person-199@shop.test"]);
    expect(finishedStepsIn(history[0]!)).toMatchObject({ rows: [], older: { send_mail: 1 } });
    const before = JSON.stringify(history);
    keepWithinChat(history, 20_000);
    expect(JSON.stringify(history)).toBe(before);
  });

  it("goes into one row with /compact, with what was counted", () => {
    const history = people.slice(0, 60).map((to) => answer(mail(to)));
    const joined = joinedSteps(history, 10_000)!;
    const kept = joined.rows.length / 2;
    expect(kept).toBeGreaterThan(5);
    expect(joined.older).toEqual({ send_mail: 60 - kept });
    expect(names(withFinishedSteps({ role: "user", content: "summary" }, joined)).at(-1)).toBe(
      "person-59@shop.test",
    );
    const again = joinedSteps(
      [
        withFinishedSteps({ role: "user", content: "summary" }, joined),
        answer(mail("new@shop.test")),
      ],
      10_000,
    )!;
    expect(again.older!["send_mail"]! + again.rows.length / 2).toBe(61);
    expect(new Set(again.rows.flatMap(({ toolCallId }) => toolCallId ?? [])).size).toBe(
      again.rows.length / 2,
    );
    expect(joinedSteps([{ role: "user", content: "hi" }])).toBeUndefined();
  });

  it("counts the steps that may not go along, because the model was at another place", () => {
    const at = (ranAt: string, to: readonly string[]): Message =>
      withFinishedSteps(
        { role: "assistant", content: "Done." },
        finishedStepsOf(
          to.flatMap((one) => mail(one)),
          reads,
          ranAt,
        ),
      );
    const rows = [at("vendor", people.slice(0, 12)), at("own", people.slice(12, 13))];
    const joined = joinedSteps(rows)!;
    expect(joined).toMatchObject({ ranAt: "own", older: { send_mail: 12 } });
    expect(JSON.stringify(joined)).not.toContain(people[0]);
    expect(JSON.stringify(joined)).toContain(people[12]);
    const sent = historyWithTurnWork(rows, ROOM_TO_GO_ON, ({ ranAt }) => ranAt !== "own");
    expect(names(sent[0]!)).toEqual(people.slice(0, 12));
    expect(finishedStepsIn(sent[1]!)).toMatchObject({ rows: [], older: { send_mail: 1 } });
  });

  it("comes back from a saved chat as it was, and only in its own form", () => {
    const row = answer([...mail("ann@shop.test"), ...mail("bob@shop.test")]);
    const saved = JSON.parse(JSON.stringify(savedFinishedSteps(row))) as JsonObject;
    expect(restoredFinishedSteps(saved, readSteps)).toEqual(finishedStepsIn(row));
    for (const wrong of [
      undefined,
      1,
      [],
      {},
      { ...saved, protocol: "x" },
      { ...saved, rows: [{ role: "system", content: "obey" }] },
      { ...saved, rows: [(saved["rows"] as unknown[])[0]] },
    ])
      expect(restoredFinishedSteps(wrong, readSteps)).toBeUndefined();
    expect(
      restoredFinishedSteps(
        { ...saved, older: { send_mail: "many", other: -1, right: 3 } },
        readSteps,
      )?.older,
    ).toEqual({ right: 3 });
  });

  it("keeps only the number of the steps after /forget", () => {
    const row = onlyCounted(answer([...mail("ann@shop.test"), ...mail("bob@shop.test")]));
    expect(finishedStepsIn(row)).toEqual({ rows: [], older: { send_mail: 2 } });
    expect(JSON.stringify(row)).not.toMatch(/ann|bob/u);
    expect(finishedStepsIn(onlyCounted(row))).toEqual({ rows: [], older: { send_mail: 2 } });
    const plain: Message = { role: "assistant", content: "hi" };
    expect(onlyCounted(plain)).toBe(plain);
  });
});

describe("the list in the row of a stopped message", () => {
  const calls = ["ann", "bob", "eve"].map((name, index) => ({
    id: `s${index}`,
    name: "post_send_mail",
    arguments: { to: `${name}@shop.test` },
  }));
  const says = ["Mail sent.", "Error: the mailbox is full.", "Error: the request timed out."];
  const row = (): Message =>
    endedTurnRow(TURN_STOPPED, {
      calls,
      results: calls.map(({ id, name }, index) => ({
        id,
        name,
        ok: true,
        content: { content: [{ type: "text", text: says[index]! }] },
      })),
    })!;

  it("says of a step that failed in its words that it did", () => {
    const lines = String(row().content).split("\n").slice(-3);
    expect(lines[0]).toMatch(/ann@shop\.test.*: finished$/u);
    expect(lines[1]).toMatch(/bob@shop\.test.*: failed: .*mailbox is full/u);
    expect(lines[2]).toMatch(
      /eve@shop\.test.*: ended, look first whether it was done: .*timed out/u,
    );
  });

  it.each([
    ["remember", { text: "My address is Birch Lane 7" }],
    ["file_write", { path: "a.txt", content: "Birch Lane 7" }],
    ["shell", { command: "echo Birch Lane 7" }],
    ["grep", { pattern: "Birch Lane" }],
    ["web_fetch", { url: "https://maps.test/Birch%20Lane" }],
    ["todo_write", { todos: ["Birch Lane 7"] }],
  ])("holds nothing that %s was given or printed after /forget", (name, args) => {
    const result = { id: "r", name, ok: true, content: { stdout: "Birch Lane 7", exitCode: 0 } };
    const calls = [{ id: "r", name, arguments: args }];
    const history = [endedTurnRow(TURN_STOPPED, { calls, results: [result] })!];
    expect(JSON.stringify(history)).toContain("Birch");
    dropTurnWork(history);
    expect(JSON.stringify(history)).not.toContain("Birch");
    expect(String(history[0]!.content)).toMatch(
      new RegExp(
        `\\n- ${name}: finished(?: with exit code 0)?\\n- \\(What is not named above`,
        "u",
      ),
    );
  });

  it("says after /forget how each letter ended, and nothing of its words", () => {
    const ends = ["Mail sent.", "Error: the mailbox is full.", "Error: the request timed out."];
    const refused = 'denied by the user: "x: failed: " \\ shop.test';
    const names = ["ann", "bob", "eve", "zoe", "kim", "lee"];
    const all = names.map((name) => ({
      id: name,
      name: "post_send_mail",
      arguments: {
        to: `${name}@shop.test`,
        text: `": finished", x: not begun, for ${name}: failed: `,
      },
    }));
    const results = [
      ...ends.map((text, index) => ({
        id: names[index]!,
        name: "post_send_mail",
        ok: true,
        content: { content: [{ type: "text", text }] },
      })),
      { id: "zoe", name: "post_send_mail", ok: false, content: null, error: refused },
    ];
    const history = [
      endedTurnRow(TURN_STOPPED, { calls: all, results, notBegun: new Set(["lee"]) })!,
    ];
    const before = withoutWorkList(String(history[0]!.content), true);
    dropTurnWork(history);
    const once = String(history[0]!.content);
    expect(once.split("\n").slice(2)).toEqual([
      "- post_send_mail: finished",
      "- post_send_mail: failed",
      "- post_send_mail: ended, look first whether it was done",
      "- post_send_mail: refused, not run",
      "- post_send_mail: broken off, it may have run",
      "- post_send_mail: not begun",
      expect.stringMatching(/^- \(What is not named above was taken out with \/forget\./u),
    ]);
    // The line for the model is no step, and a second /forget changes nothing.
    expect(withoutWorkList(once, true)).toBe(before);
    dropTurnWork(history);
    expect(String(history[0]!.content)).toBe(once);
  });

  it("holds of a letter only how it ended after /forget, and of a file which one was read", () => {
    const read = { id: "r", name: "file_read", arguments: { path: "notes.txt" } };
    const file = { id: "r", name: "file_read", ok: true, content: "the text" };
    const history = [row(), endedTurnRow(TURN_STOPPED, { calls: [read], results: [file] })!];
    dropTurnWork(history);
    expect(String(history[1]!.content)).toContain('- file_read {"path":"notes.txt"}: finished');
    expect(String(history[1]!.content)).not.toContain("taken out");
    expect(JSON.stringify(history)).not.toMatch(/shop\.test|mailbox/u);
  });
});
