import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelStreamEvent,
} from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";
import { knownValueStream, maskCutAnswer, maskKnownValues } from "../environment-variable-name.js";
import { answerCuts } from "./answer-cuts.js";
import { holdAnswer } from "./held-answer.js";
import { replyStream } from "./reply-stream.js";
import { createLiveTuiController } from "./tui/live-controller.js";
import type { TuiEventHandlers, TuiMessage, TuiStatus } from "./tui/types.js";

/** Made up, of letters that no other text has in a row. */
const VALUE = ["zqxwlo", "Vkjhqw", "Xzpvkq", "Jwxyzq"].join("");
const BEFORE = "The value is ";
const AFTER = " and that is all of it.";
const TEXT = `${BEFORE}${VALUE}${AFTER}`;
const HIDDEN = `${BEFORE}[redacted]${AFTER}`;

type End = "cut" | "drops" | "stop" | "busy" | "tool";
type Reply = readonly [text: string, end: End];

const folders: string[] = [];
beforeEach(() => {
  vi.stubEnv("VAULT_API_KEY", VALUE);
});
afterEach(() => {
  vi.unstubAllEnvs();
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

function folder(): string {
  const made = mkdtempSync(path.join(tmpdir(), "answer-cut-in-value-"));
  folders.push(made);
  return made;
}

/** The longest part of the value that `text` shows, from 3 characters on, with the text around it. */
function partShown(text: string): string {
  for (let length = VALUE.length; length >= 3; length -= 1)
    for (let from = 0; from + length <= VALUE.length; from += 1) {
      const part = VALUE.slice(from, from + length);
      const at = text.indexOf(part);
      if (at >= 0) return `${part} in ${text.slice(Math.max(0, at - 40), at + length + 40)}`;
    }
  return "";
}

function player(replies: readonly Reply[]): { provider: ModelProvider; asked: string[] } {
  const asked: string[] = [];
  const provider = {
    id: "fixture",
    supports: ["text"],
    async generate() {
      throw new Error("not used");
    },
    async *stream(request: { messages: unknown }): AsyncIterable<ModelStreamEvent> {
      const [text, end] = replies[asked.length] ?? ["Unexpected.", "stop"];
      asked.push(JSON.stringify(request.messages));
      if (end === "busy") throw Object.assign(new Error("HTTP 503 busy"), { status: 503 });
      for (let at = 0; at < text.length; at += 4)
        yield { kind: "model.stream.delta", content: text.slice(at, at + 4) } as ModelStreamEvent;
      if (end === "drops") throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
      if (end === "tool") {
        const toolCall = {
          id: `call-${asked.length}`,
          name: "file_list",
          arguments: { path: "." },
        };
        yield { kind: "model.stream.tool_call", toolCall } as ModelStreamEvent;
        const raw = { finish_reason: "tool_calls" };
        const response = { content: text, toolCalls: [toolCall], raw };
        yield { kind: "model.stream.completed", response } as ModelStreamEvent;
        return;
      }
      const raw = { finish_reason: end === "cut" ? "length" : "stop" };
      yield {
        kind: "model.stream.completed",
        response: { content: text, raw },
      } as ModelStreamEvent;
    },
  } as unknown as ModelProvider;
  return { provider, asked };
}

const MODES = {
  plain: [],
  "--json": ["--json"],
  "--json --events": ["--json", "--events"],
  "--output-schema": ["--output-schema", "schema.json"],
} as const;
type Mode = keyof typeof MODES;

async function ask(mode: Mode, replies: readonly Reply[], workspace = folder()) {
  const { provider, asked } = player(replies);
  let stdout = "";
  const schema = path.join(workspace, "schema.json");
  writeFileSync(schema, '{"type":"object","required":["text"]}');
  const quiet = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  const code = await chatCommand(
    [
      ...["--model", "fixture", "--session", "cut", "--lean", "--no-learning"],
      ...["--max-retries", "2"],
      ...MODES[mode].map((flag) => (flag === "schema.json" ? schema : flag)),
      ...["-p", "write it"],
    ],
    {
      stdout: { isTTY: false, write: (text: string) => ((stdout += text), true) },
      isTty: false,
      sleep: async () => undefined,
      provider,
      workspace,
      memory: new InMemoryMemoryStore(),
      env: { ...process.env, OMEGA_HOME: path.join(workspace, "home") },
    } as never,
  ).finally(() => quiet.mockRestore());
  const files = readdirSync(workspace, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => readFileSync(path.join(entry.parentPath, entry.name), "utf8"));
  // The folder's name is a random one: three letters of it can be like some of the value.
  const unnamed = (text: string): string => text.replaceAll(path.basename(workspace), "");
  return { code, stdout: unnamed(stdout), asked, saved: unnamed(files.join("\n")) };
}

/** The text of the `model.delta` records, joined. */
const streamedText = (stdout: string): string =>
  stdout
    .split("\n")
    .filter((line) => line.includes('"model.delta"'))
    .map((line) => (JSON.parse(line) as { text: string }).text)
    .join("");
const inPlaces = (text: string): string => (text.length > 2 ? "[redacted]" : text);
const json = (text: string): string => `{"text":"${text}"}`;

describe("the replies of a turn in a plain chat", () => {
  const reply = { cut: false, toolCalls: false };
  const completed = { kind: "model.stream.completed", response: { content: "" } } as const;
  const dropped = { kind: "model.stream.retracted", metadata: {} } as const;

  it("read as one text wherever a cut divides them", () => {
    for (let cut = 1; cut < TEXT.length; cut += 1) {
      for (const traceFirst of [false, true]) {
        const stream = replyStream();
        let out = stream.requested();
        for (const [part, goesOn] of [
          [TEXT.slice(0, cut), true],
          [TEXT.slice(cut), false],
        ] as const) {
          for (const piece of part) out += stream.push(piece);
          if (traceFirst) out += stream.responded({ ...reply, cut: goesOn });
          out += stream.settled(completed);
          if (!traceFirst) out += stream.responded({ ...reply, cut: goesOn });
          if (goesOn) out += stream.requested();
        }
        expect(out + stream.end(), `${cut}`).toBe(HIDDEN);
      }
    }
  });

  it("go back to the cut when the reply that goes on breaks off", () => {
    const cut = BEFORE.length + 9;
    const stream = replyStream();
    let out = stream.push(TEXT.slice(0, cut)) + stream.settled(completed);
    out += stream.responded({ ...reply, cut: true }) + stream.requested();
    expect(out + stream.brokeOff()).toBe(BEFORE); // refused before any text came
    stream.push(TEXT.slice(cut, cut + 4));
    expect(stream.settled(dropped)).toBe("[redacted]");
    expect(stream.brokeOff()).toBe("");
    expect(stream.push(TEXT.slice(cut)) + stream.settled(completed)).toBe(`[redacted]${AFTER}`);
  });

  it("keep a whole reply that only ends like the start of a value", () => {
    for (const length of [1, 3, 7]) {
      const stream = replyStream();
      const text = `${BEFORE}${VALUE.slice(0, length)}`;
      const out = stream.push(text) + stream.settled(completed) + stream.responded(reply);
      expect(out + stream.end()).toBe(text);
    }
  });

  it("write nothing of a reply that is dropped", () => {
    const stream = replyStream();
    expect(stream.requested() + stream.push(VALUE.slice(0, 9))).toBe("");
    stream.drop();
    expect(stream.requested() + stream.push("Other.") + stream.end()).toBe("Other.");
  });
});

describe("an answer that waits for its check", () => {
  const held = () => {
    let out = "";
    const answer = holdAnswer({ stdout: { write: (text: string) => ((out += text), true) } });
    answer.hold();
    return { answer, write: (text: string) => answer.io.stdout?.write(text), out: () => out };
  };

  it("hides the start before a cut when a line about the request is put in front", () => {
    const { answer, write, out } = held();
    write(`${BEFORE}${VALUE.slice(0, 7)}`);
    answer.cut();
    answer.asked();
    answer.notices.stdout?.write("Asked again.\n");
    write(" or so.");
    answer.whole();
    answer.accept();
    expect(out()).toBe(`Asked again.\n${BEFORE}[redacted] or so.`);
  });

  it("keeps the text that comes in place of a part that broke off", () => {
    const { answer, write, out } = held();
    write("A long river");
    answer.notices.stdout?.write("Asked again.\n");
    answer.withdraw();
    write(`The ${VALUE.slice(0, 8)}, whole.`);
    answer.whole();
    answer.accept();
    expect(out()).toBe(`The ${VALUE.slice(0, 8)}, whole.`);
  });
});

describe("the places where the answers of a turn were cut", () => {
  const cutsOf = (...replies: readonly (readonly [call: number, text: string | undefined])[]) => {
    const cuts = answerCuts();
    for (const [call, text] of replies) {
      if (text === undefined)
        cuts.observe({ kind: "model.stream.retracted", metadata: {} }, { turn: call });
      else {
        cuts.observe({ kind: "model.stream.delta", content: text }, { turn: call });
        cuts.observe(
          { kind: "model.stream.completed", response: { content: text } },
          { turn: call },
        );
      }
    }
    return cuts;
  };
  const start = VALUE.slice(0, 7);

  it("are none after a reply of blanks", () => {
    for (const blank of ["\n\n", " ", "\u00a0"])
      expect(cutsOf([0, blank], [1, "Hello."]).masked(`${blank}Hello.`)).toBe(`${blank}Hello.`);
  });

  it("are not taken for another place with the same words", () => {
    const text = `${"The river. ".repeat(3)}The ${start} and The${start}`;
    const cuts = cutsOf([0, "The"], [1, text.slice(3)]);
    expect(cuts.masked(text)).toBe(text);
    const later = cutsOf([0, `${BEFORE}${start}`], [1, ` or ${BEFORE}${start}.`]);
    const both = `${BEFORE}${start} or ${BEFORE}${start}.`;
    expect(later.masked(both)).toBe(`${BEFORE}[redacted] or ${BEFORE}${start}.`);
  });

  it("stay when the next request is refused before any text came", () => {
    const cuts = cutsOf([0, `${BEFORE}${start}`], [1, undefined], [1, " or so."]);
    expect(cuts.masked(`${BEFORE}${start} or so.`)).toBe(`${BEFORE}[redacted] or so.`);
  });

  it("stay when a second request for the answer is refused, whose calls count from 0 again", () => {
    const cuts = answerCuts();
    const parts = [`${BEFORE}${start}`, ` or ${BEFORE}${start}`, " or so."];
    for (const [turn, content] of parts.entries()) {
      cuts.observe({ kind: "model.stream.delta", content }, { runId: "first", turn });
      cuts.observe(
        { kind: "model.stream.completed", response: { content } },
        { runId: "first", turn },
      );
    }
    cuts.observe({ kind: "model.stream.retracted", metadata: {} }, { runId: "second", turn: 0 });
    expect(cuts.masked(parts.join(""))).toBe(`${BEFORE}[redacted] or ${BEFORE}[redacted] or so.`);
  });

  it("are found in one answer, in all of the turn, and in a text that ends otherwise", () => {
    const cuts = answerCuts();
    cuts.observe({ kind: "model.stream.delta", content: "I look first.\n" }, { turn: 0 });
    cuts.observe({ kind: "model.stream.tool_call" }, { turn: 0 });
    cuts.observe({ kind: "model.stream.delta", content: `\n${BEFORE}${start}` }, { turn: 1 });
    cuts.observe({ kind: "model.stream.completed", response: { content: "" } }, { turn: 1 });
    cuts.observe({ kind: "model.stream.delta", content: " or so.\n" }, { turn: 2 });
    for (const before of ["", "I look first.\n\n", "I look first.\n\n\n"])
      for (const after of [" or so.", " or so.\n", " or so.\nNote: done.", " or another"])
        expect(cuts.masked(`${before}${BEFORE}${start}${after}`)).toBe(
          `${before}${BEFORE}[redacted]${after}`,
        );
  });

  it("are found by the text before them when the beginning was changed", () => {
    const line = `A line that is long enough to stand only once. ${BEFORE}${start}`;
    const cuts = cutsOf([0, `First. ${line}`], [1, " or so."]);
    expect(cuts.masked(`Changed. ${line} or so.`)).toBe(
      `Changed. ${line.replace(start, "[redacted]")} or so.`,
    );
  });
});

describe("a value that is like itself", () => {
  it("is hidden to its end when it begins inside the start before the cut", () => {
    const [twice, end] = ["qzjxkw", "vmplog"];
    vi.stubEnv("VAULT_API_KEY", `${twice}${twice}${end}`);
    const [first, second] = [`${BEFORE}${twice}${twice}`, `${twice}${end}${AFTER}`];
    const stream = knownValueStream();
    let out = stream.push(first);
    stream.cut();
    out += stream.push(second) + stream.end();
    for (const text of [out, maskCutAnswer(first + second, [first.length])]) {
      expect(text).not.toContain(end);
      expect(text).not.toContain(twice);
      expect(text).toContain(AFTER);
    }
  });

  it("is hidden the same in one piece and in single characters", () => {
    vi.stubEnv("VAULT_API_KEY", "aaaabaaababaaaaaabab");
    const read = (pieces: Iterable<string>): string => {
      const stream = knownValueStream();
      let out = stream.push("aaaabaaababaaaaaaaa");
      stream.cut();
      for (const piece of pieces) out += stream.push(piece);
      return out + stream.end();
    };
    const second = "aabaaababaaaaaababaababaaaaaabab aaaab";
    expect(read([second])).toBe(read(second));
  });

  it.each([
    ["one character", ["wQal", "rwUt/Jw7+Mwz", "/kP9w=x"].join("")],
    ["several characters", ["qzj", "qz/", "qzjqw+", "qzjqzk/", "vm=plog"].join("")],
    ["one character many times", ["aaa", "baaa/", "aab+aaaa/", "c=dd"].join("")],
  ])("stays hidden when it is written again from its start after a cut, %s", (_like, value) => {
    vi.stubEnv("VAULT_API_KEY", value);
    for (let first = 3; first < value.length; first += 1)
      for (let second = 0; second <= value.length; second += 1) {
        // The value breaks off, begins again, can break off there too, and then comes whole.
        const parts = [`${BEFORE}${value.slice(0, first)}`];
        if (second > 0) parts.push(value.slice(0, second));
        parts.push(`${value}${AFTER}`);
        const cuts = parts
          .slice(0, -1)
          .map((_, index) => parts.slice(0, index + 1).join("").length);
        const texts = [maskCutAnswer(parts.join(""), cuts)];
        for (const size of [1, 50]) {
          const stream = knownValueStream();
          let out = "";
          for (const part of parts) {
            if (out !== "" || part !== parts[0]) stream.cut();
            for (let at = 0; at < part.length; at += size)
              out += stream.push(part.slice(at, at + size));
          }
          texts.push(out + stream.end());
        }
        for (const text of texts) {
          const shown = text.slice(BEFORE.length, -AFTER.length).replaceAll("[redacted]", "");
          if (shown !== "")
            expect([first, shown]).toEqual([first, value.slice(0, Math.min(second, 2))]);
          expect(text.endsWith(AFTER)).toBe(true);
        }
      }
  });

  it("is hidden whole when it ends like the start of a value, wherever a cut is", () => {
    const start = ["xwj", "Q77", "31Kzz/Pqv"].join("");
    for (const [value, other] of [
      [["zxKkzZXa/", "XZwzQv", "Jxwj"].join(""), start],
      [["xwj", "Kkz/ZXa+", "XZwz", "xwj"].join(""), ""],
    ] as const) {
      vi.stubEnv("VAULT_API_KEY", value);
      vi.stubEnv("OTHER_API_KEY", other);
      const text = `${BEFORE}${value}${AFTER}`;
      for (let cut = BEFORE.length; cut <= BEFORE.length + value.length; cut += 1)
        for (const cuts of [[cut], [cut, BEFORE.length + value.length]])
          expect([cut, maskCutAnswer(text, cuts)]).toEqual([cut, HIDDEN]);
      expect(maskCutAnswer(`${BEFORE}${value}`)).toBe(`${BEFORE}[redacted]`);
    }
  });

  it.each<[string, (value: string) => string]>([
    ["a character that is not shown", (value) => `${value.slice(0, 14)}\u200b${value.slice(14)}`],
    ["a soft hyphen", (value) => `${value.slice(0, 8)}\u00ad${value.slice(8)}`],
    [
      "JSON escapes",
      (value) => value.replace(/[=+]/gu, (one) => `\\u00${one.charCodeAt(0).toString(16)}`),
    ],
    ["other line ends", (value) => value.replaceAll("\n", "\r\n")],
  ])("is hidden whole at every cut when it is written with %s", (how, written) => {
    const lines = how === "other line ends" ? "\n" : "-";
    const value = ["zqxwloVk/", "jhqw+Xzp", lines, "vkqJwxyz=", "WKkjxZvv"].join("");
    vi.stubEnv("VAULT_API_KEY", value);
    const text = `${BEFORE}${written(value)}${AFTER}`;
    expect(maskKnownValues(text, { isAnswer: true })).toBe(HIDDEN);
    for (let cut = BEFORE.length; cut <= text.length - AFTER.length; cut += 1) {
      expect([cut, maskCutAnswer(text, [cut])]).toEqual([cut, HIDDEN]);
      if (!how.startsWith("a ")) continue; // a stream reads the other two only when a piece holds the whole value
      const stream = knownValueStream();
      let out = stream.push(text.slice(0, cut));
      stream.cut();
      for (const character of text.slice(cut)) out += stream.push(character);
      expect([cut, out + stream.end()]).toEqual([cut, HIDDEN]);
    }
  });

  it("is hidden once when it is like the mark that hides it", () => {
    const value = ["redact", "Zqxwlo", "Vkjhqw"].join("");
    vi.stubEnv("VAULT_API_KEY", value);
    const text = `${BEFORE}${value.slice(0, 9)}`;
    expect(maskCutAnswer(text, [BEFORE.length + 5, text.length])).toBe(`${BEFORE}[redacted]`);
  });
});

describe("a text that ends where it was cut", () => {
  it("keeps a word that only goes on like a value after one or two characters", () => {
    const text = `${BEFORE}${VALUE.slice(0, 5)} and more`;
    expect(maskCutAnswer(text, [BEFORE.length + 2])).toBe(text);
  });

  it("shows one or two characters of a value, and no more", () => {
    for (let length = 1; length < VALUE.length; length += 1) {
      const start = VALUE.slice(0, length);
      expect(maskCutAnswer(`${BEFORE}${start}`)).toBe(`${BEFORE}${inPlaces(start)}`);
    }
  });

  it("is otherwise the same as any answer", () => {
    for (const text of [
      `${TEXT}\n\n- one…\n\t- two...`,
      "co\u00adoperate \u200b caf\u00e9 \ud83d\ude80",
      "",
    ])
      expect(maskCutAnswer(text)).toBe(maskKnownValues(text, { isAnswer: true }));
  });
});

describe.each(Object.keys(MODES) as Mode[])(
  "omega chat, %s: a value that a cut divides",
  (mode) => {
    const whole = mode === "--output-schema" ? json(TEXT) : TEXT;
    const at = (length: number): [string, string] => {
      const cut = whole.indexOf(VALUE) + length;
      return [whole.slice(0, cut), whole.slice(cut)];
    };
    const [start, rest] = at(9);
    const cases: [string, Reply[]][] = [
      ...[2, 3, 7, 8, 20].map((length): [string, Reply[]] => {
        const [first, second] = at(length);
        return [
          `after ${length} characters`,
          [
            [first, "cut"],
            [second, "stop"],
          ],
        ];
      }),
      [
        "the next reply breaks off",
        [
          [start, "cut"],
          [rest.slice(0, 6), "drops"],
          [rest, "stop"],
        ],
      ],
      [
        "the next request is refused first",
        [
          [start, "cut"],
          ["", "busy"],
          [rest, "stop"],
        ],
      ],
      [
        "a reply of blanks comes first",
        [
          ["\n\n", "cut"],
          [start, "cut"],
          [rest, "stop"],
        ],
      ],
      [
        "a reply of blanks comes first and is not cut",
        [
          ["\n\n", "stop"],
          [whole, "stop"],
        ],
      ],
      [
        "an empty reply comes between",
        [
          [start, "cut"],
          ["", "stop"],
          [rest, "stop"],
        ],
      ],
      [
        "it is cut twice",
        [
          [start, "cut"],
          [rest.slice(0, 6), "cut"],
          [rest.slice(6), "stop"],
        ],
      ],
    ];
    it.each(cases)("%s: no part of it is printed or saved", async (_how, replies) => {
      const { code, stdout, asked, saved } = await ask(mode, replies);
      expect({ code, calls: asked.length }).toEqual({ code: 0, calls: replies.length });
      expect(stdout).toContain("[redacted]");
      expect(partShown(stdout)).toBe("");
      expect(partShown(saved)).toBe("");
      if (mode === "plain") {
        const answer = stdout.replace(/\n {2}↻ transient[^\n]*\n {2}/gu, "");
        expect(answer.replace("[redacted][redacted]", "[redacted]")).toContain(HIDDEN);
      }
      if (mode === "--json --events" && !replies.some(([, end]) => end === "drops"))
        expect(streamedText(stdout).trim()).toBe(HIDDEN);
      if (mode === "--output-schema") expect(stdout).toContain(json(HIDDEN));
    });

    it.each([
      [
        "the value",
        (cut: number) => whole.slice(whole.indexOf(VALUE), whole.indexOf(VALUE) + cut),
        rest,
      ],
      ["the sentence", (cut: number) => whole.slice(0, whole.indexOf(VALUE) + cut), rest],
    ])("begins %s again after the cut: no start of it stays", async (_what, again) => {
      for (const length of [2, 3, 7, 9]) {
        const [first, second] = at(length);
        const { code, stdout, saved } = await ask(mode, [
          [first, "cut"],
          [again(length) + second, "stop"],
        ]);
        if (mode !== "--output-schema") expect(code).toBe(0);
        if (mode === "--json --events" && again(length) !== "" && length > 2)
          expect(streamedText(stdout)).toBe(
            `${BEFORE}[redacted]${again(length).slice(0, -length).replace(/^\w+/u, "")}[redacted]${AFTER}`,
          );
        expect(partShown(stdout), `${length}`).toBe("");
        expect(partShown(saved), `${length}`).toBe("");
      }
    });

    it("begins the sentence again after a refused request: no start of it stays", async () => {
      const { stdout, saved } = await ask(mode, [
        [start, "cut"],
        ["", "busy"],
        [whole, "stop"],
      ]);
      expect(partShown(stdout)).toBe("");
      expect(partShown(saved)).toBe("");
    });

    it("comes whole after a cut in it, when the character there is its first one", async () => {
      const own = ["wQxl", "wZtnFK/", "K7+MbQ", "/bPxR=zYq"].join("");
      vi.stubEnv("VAULT_API_KEY", own);
      const sentence = (text: string) => (mode === "--output-schema" ? json(text) : text);
      const said = sentence(`${BEFORE}${own}${AFTER}`);
      const { stdout, saved } = await ask(mode, [
        [said.slice(0, said.indexOf(own) + 4), "cut"],
        [said.slice(said.indexOf(own)), "stop"],
      ]);
      for (const text of [stdout, saved])
        for (let from = 0; from + 4 <= own.length; from += 1)
          expect(text).not.toContain(own.slice(from, from + 4));
    });

    it("is cut twice in a value with a slash, and then no request is answered: no part is kept", async () => {
      const own = ["wQxl", "wZtnFK/", "K7+MbQ", "/bPxR=zYq"].join("");
      vi.stubEnv("VAULT_API_KEY", own);
      for (const end of ["drops", "busy"] as const) {
        const { stdout, saved } = await ask(mode, [
          [own.slice(0, 19), "cut"],
          [own.slice(0, 20), "cut"],
          ...Array<Reply>(11).fill(["", end]),
        ]);
        for (const text of [stdout, saved])
          for (let from = 0; from + 4 <= own.length; from += 1)
            expect(text, end).not.toContain(own.slice(from, from + 4));
      }
    });

    it("is cut at two starts of the value: neither stays", async () => {
      const [short, long] = [`Use "${VALUE.slice(0, 10)}`, `Use "${VALUE.slice(0, 21)}`];
      const turns: Reply[][] = [
        [
          [`A=${VALUE.slice(0, 22)}`, "cut"],
          [`A=${VALUE.slice(0, 22)}`, "cut"],
          ["Something else then.", "stop"],
        ],
        [[short, "cut"], [long.slice(4), "cut"], ...Array<Reply>(8).fill(["", "busy"])],
        [
          [`${BEFORE}${VALUE.slice(0, 3)}`, "cut"],
          [`${BEFORE}${VALUE.slice(0, 9)}`, "cut"],
          [`${BEFORE}${VALUE}`, "cut"],
          ...Array<Reply>(8).fill(["", "busy"]),
        ],
        [
          [short, "cut"],
          ["", "tool"],
          [long, "cut"],
          ["", "stop"],
          ...Array<Reply>(9).fill([long, "drops"]),
        ],
        // The last reply that is asked for makes the start long enough, and is cut too.
        ...[3, 12].map((length): Reply[] => [
          [VALUE.slice(0, 1), "cut"],
          [VALUE.slice(0, 2), "cut"],
          ["", "stop"],
          [VALUE.slice(2, length), "cut"],
          ...Array<Reply>(8).fill(["", "busy"]),
        ]),
      ];
      for (const replies of turns) {
        const { stdout, saved } = await ask(mode, replies);
        expect(partShown(stdout)).toBe("");
        expect(partShown(saved)).toBe("");
        if (mode === "--json --events") expect(partShown(streamedText(stdout))).toBe("");
      }
    });

    it("the value is almost the whole answer: no part of it is printed or saved", async () => {
      const short = mode === "--output-schema" ? json(VALUE) : VALUE;
      for (const length of [1, 2, 3, 9, 20]) {
        const cut = short.indexOf(VALUE) + length;
        const { code, stdout, saved } = await ask(mode, [
          [short.slice(0, cut), "cut"],
          [short.slice(cut), "stop"],
        ]);
        expect(code, `${length}`).toBe(0);
        expect(stdout).toContain(short.replace(VALUE, "[redacted]"));
        expect(partShown(stdout), `${length}`).toBe("");
        expect(partShown(saved), `${length}`).toBe("");
      }
    });

    it("keeps one or two characters before a cut, and every other word there", async () => {
      for (const [first, second] of [
        [VALUE.slice(0, 2), "ebra"],
        ["river", "side"],
        [`x${VALUE.slice(3, 9)}`, "y"],
      ]) {
        const answer = whole.replace(VALUE, `${first}${second}`);
        const to = answer.indexOf(`${first}${second}`) + first!.length;
        const { stdout, saved } = await ask(mode, [
          [answer.slice(0, to), "cut"],
          [answer.slice(to), "stop"],
        ]);
        for (const text of [stdout, saved]) expect(text).toContain(`${first}${second}`);
      }
    });

    if (mode !== "--output-schema") {
      it.each([2, 3, 7, 9])("the answer ends after %i characters of it", async (length) => {
        const last = `${BEFORE}${VALUE.slice(0, length)}`;
        const { code, stdout, saved } = await ask(mode, [
          ["Part one. ", "cut"],
          ["Part two. ", "cut"],
          [last, "cut"],
        ]);
        expect(code).toBe(0);
        expect(partShown(stdout)).toBe("");
        expect(partShown(saved)).toBe("");
        expect(saved).toContain(`Part one. Part two. ${BEFORE}${inPlaces(VALUE.slice(0, length))}`);
      });
    }

    it.each([2, 3, 7, 9])(
      "the turn ends cut or fails after %i characters of it",
      async (length) => {
        const [part] = at(length);
        for (const end of ["cut", "drops"] as const) {
          const { stdout, saved } = await ask(mode, Array<Reply>(12).fill([part, end]));
          expect(partShown(stdout), end).toBe("");
          expect(partShown(saved), end).toBe("");
          if (length === 2 && !mode.startsWith("--json")) expect(stdout, end).toContain(part);
        }
      },
    );

    it("a later turn does not send a part of it", async () => {
      const workspace = folder();
      await ask(
        mode,
        [
          [start, "cut"],
          [rest, "stop"],
        ],
        workspace,
      );
      const { asked } = await ask(mode, [["{}", "stop"]], workspace);
      expect(asked[0]).toContain("[redacted]");
      expect(partShown(asked[0]!)).toBe("");
    });
  },
);

describe("a JSON answer that is written again after a cut", () => {
  const before = `{"text":"${"here is a line of ordinary words, ".repeat(2)}`;
  it.each(Object.keys(MODES) as Mode[])("comes once and whole, %s", async (mode) => {
    for (const word of ["ordinaryLongWordHere", VALUE]) {
      const answer = `${before}${word} end."}`;
      const { code, stdout, saved } = await ask(mode, [
        [`${before}${word.slice(0, 9)}`, "cut"],
        [answer, "stop"],
      ]);
      const shown = answer.replace(VALUE, "[redacted]");
      expect(code).toBe(0);
      expect(partShown(stdout)).toBe("");
      expect(partShown(saved)).toBe("");
      if (mode === "--output-schema") expect(stdout).toContain(`omega\n  ${shown}\n`);
      if (mode === "--json") expect(stdout).toContain(JSON.stringify(shown).slice(1, -1));
    }
  });
});

describe("the full-screen chat", () => {
  const value = VALUE.slice(0, 5);
  const json = `{"text":"${"here is a line of ordinary words, ".repeat(2)}`;
  it.each<[string, Reply[], string]>([
    [
      "ends cut",
      [
        ["Part one. ", "cut"],
        ["Part two. ", "cut"],
        [`${BEFORE}${value}`, "cut"],
      ],
      `Part one. Part two. ${BEFORE}[redacted]`,
    ],
    [
      "begins with a reply of blanks",
      [
        ["\n\n", "cut"],
        ["Part two. ", "cut"],
        [`${BEFORE}${value}`, "cut"],
        [" so", "cut"],
      ],
      `Part two. ${BEFORE}[redacted] so`,
    ],
    [
      "is JSON and written again",
      [
        [`${json}${VALUE.slice(0, 9)}`, "cut"],
        [`${json}${VALUE} end."}`, "stop"],
      ],
      `${json}[redacted] end."}`,
    ],
  ])(
    "shows and keeps no part of a value where an answer %s",
    async (_how, replies, shown) => {
      const workspace = folder();
      const env = { HOME: workspace, OMEGA_HOME: path.join(workspace, ".omega") };
      for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
      const { provider, asked } = player([...replies, ["Second.", "stop"]]);
      const messages: TuiMessage[] = [];
      const status: Partial<TuiStatus>[] = [];
      const sessionStore = new InMemoryDurableRunStore();
      const controller = createLiveTuiController({
        io: { provider, memory: new InMemoryMemoryStore(), sessionStore, workspace, env },
        args: [
          "--model",
          "fixture",
          "--session",
          "cut",
          "--no-society-auto",
          "--max-retries",
          "0",
          "--lean",
        ],
        workspaceRoot: workspace,
      });
      const nothing = (): void => undefined;
      const handlers: TuiEventHandlers = {
        onMessage: (message) => void messages.push(message),
        onStatus: (next) => void status.push(next),
        ...{ onStreamDelta: nothing, onStreamEnd: nothing, onTool: nothing, onThinking: nothing },
        ...{
          onApproval: nothing,
          onModelOptions: nothing,
          onSocietyTree: nothing,
          onExit: nothing,
        },
      };
      const settled = async (text: string): Promise<void> => {
        await vi.waitFor(
          () => {
            expect(
              messages.some(
                (message) =>
                  message.role === "assistant" && message.text.trimStart().startsWith(text),
              ),
            ).toBe(true);
            expect(status.filter((next) => next.busy !== undefined).at(-1)?.busy).toBe(false);
          },
          { timeout: 20_000 },
        );
      };
      try {
        await controller.start(handlers);
        controller.setWorkflowMode?.("direct");
        controller.submit("write it");
        await settled(shown);
        const before = asked.length;
        controller.submit("go on");
        await settled("Second.");
        expect(partShown(JSON.stringify(messages))).toBe("");
        expect(partShown(JSON.stringify(await sessionStore.list()))).toBe("");
        expect(asked.length).toBeGreaterThan(before);
        expect(partShown(asked.slice(before).join("\n"))).toBe("");
      } finally {
        await (controller.shutdown?.() ?? Promise.resolve(controller.stop()));
      }
    },
    60_000,
  );
});
