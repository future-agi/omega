import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerHeldSecretValues } from "./connect/known-secret-values.js";
import { stringifyForSaving, valuesToMaskWhenSaving } from "./saved-text-masking.js";
import {
  growingTextMasked,
  knownValueStream,
  maskExternalText,
  maskKnownValues,
} from "./environment-variable-name.js";
import { failedTurnMessage } from "./chat/turn-output.js";
import { oneShotFailureDetail } from "./chat/one-shot-turn-failure.js";
import {
  createStreamTerminalSanitizer,
  createThinkingText,
  safeTuiErrorDetail,
  safeTuiHandlers,
  safeTuiText,
} from "./chat/tui/error-safety.js";
import { safeTuiToolCallPreview } from "./chat/tui/live-controller.js";
import type { TuiEventHandlers } from "./chat/tui/types.js";
import { loadCustomProviders } from "./chat/custom-providers/with-overlay.js";
import { runWorkspaceLifecycleHooks } from "./chat/lifecycle-hooks.js";
import { storedSecretValuesNow } from "./connect/stored-secret-values.js";
import { renderConfirmGate } from "./chat/approval-gate.js";
import { computeLineDiff, renderEditDiffCard } from "./chat/edit-diff.js";
import { toToolResultRecord } from "./chat/stream-records.js";
import { previewToolOutput } from "./chat/tui/tool-output-preview.js";
import { createFailedTurnRecord } from "./chat/turn-checkpoint.js";
import { withholdRedactedText } from "./chat/withhold-redacted.js";

// Made-up values. The first has no provider prefix, so only the exact-value rule can hide it.
const SAVED = "Fixture7Value9Without3Prefix5Here";
const SHAPED = "sk-ant-api03-Fixture7Value9Shaped3Body5Here";
const HIDDEN: ReadonlyArray<readonly [string, string]> = [
  ["zero-width space", "\u200b"],
  ["zero-width non-joiner", "\u200c"],
  ["zero-width joiner", "\u200d"],
  ["word joiner", "\u2060"],
  ["byte order mark", "\ufeff"],
  ["soft hyphen", "\u00ad"],
  ["variation selector", "\ufe0f"],
  ["tag character", "\u{e0041}"],
  ["line separator", "\u2028"],
  ["right-to-left mark", "\u200f"],
  ["null", "\u0000"],
  ["colour sequence", "\u001b[31m"],
  ["title sequence", "\u001b]0;t\u0007"],
];
const PLACES: ReadonlyArray<readonly [string, (text: string) => string]> = [
  ["maskExternalText", (text) => maskExternalText(text)],
  ["a failed turn", (text) => failedTurnMessage(new Error(text))],
  ["the one-shot cause", (text) => oneShotFailureDetail(text)],
  ["the full screen", (text) => safeTuiText(text)],
  ["a full-screen failure", (text) => safeTuiErrorDetail(new Error(text))],
];
/** The callers that show or keep such a text as a part of something else. */
const CALLERS: ReadonlyArray<readonly [string, (text: string) => unknown]> = [
  [
    "a saved failed turn of the full screen",
    (text) =>
      createFailedTurnRecord({
        assistantContent: text,
        error: new Error(text),
        toolCalls: [],
        toolResults: [{ id: "t1", name: "shell", ok: false, content: "", error: text }],
      }),
  ],
  [
    "a saved tool result",
    (text) => toToolResultRecord({ id: "t1", name: "shell", ok: false, content: "", error: text }),
  ],
  [
    "a tool result preview",
    (text) =>
      previewToolOutput({
        id: "t1",
        name: "shell",
        ok: true,
        content: { note: text, list: [text] },
      }),
  ],
  [
    "an approval card",
    (text) =>
      renderConfirmGate(
        {
          kind: "shell",
          tool: "shell",
          command: `echo ${text}`,
          detail: text,
          risk: "medium",
        } as never,
        { maskCredentials: true } as never,
      ),
  ],
  [
    "an edit card",
    (text) => renderEditDiffCard("notes.txt", computeLineDiff("", text), true, false),
  ],
  ["an exported note", (text) => withholdRedactedText(text)],
];
const ORDINARY = [
  "family \u{1f468}\u200d\u{1f469}\u200d\u{1f467} and heart \u2764\ufe0f and key 1\ufe0f\u20e3",
  "flag \u{1f3f4}\u{e0067}\u{e0062}\u{e0065}\u{e006e}\u{e0067}\u{e007f}",
  "\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645 \u0628\u0631\u0648\u0645",
  "\u0915\u094d\u200d\u0937 \u0930\u094d\u200d\u092f \u0928\u092e\u0938\u094d\u0924\u0947",
  "\u0e20\u0e32\u0e29\u0e32\u200b\u0e44\u0e17\u0e22",
  "\u05e9\u05dc\u05d5\u05dd \u05e2\u05d5\u05dc\u05dd, \u0645\u0631\u062d\u0628\u0627 \u0628\u0627\u0644\u0639\u0627\u0644\u0645",
  "co\u00adoperate, a\u200bb, x\u200dy and one\u2060two between plain letters",
  "plain text, a tab\tand a second line\nwith caf\u00e9",
];
/** Ids Omega makes: a prefix and part of a hash, or a UUID. */
const IDS = [
  "evalrun_1f7c9a2e5d8b0364",
  "evalrun_4929123456781234",
  "evalrun_0000000000000000",
  "wfevalrun_9b1d3f5a7c2e4068",
  "evalsuite_1f7c9a2e5d8b0364",
  "eval_1f7c9a2e5d8b0364",
  "trace_0b9c1d2e3f4a5b6c7d8e9f0a1b2c3d4e",
  "chat-518a3ba7-a30e-40e6-b4d5-f071637b664f",
  "durable_run_4b908367-19c7-4482-8191-3cc0d3024392",
  "rel_1f7c9a2e5d8b0364",
  "sha256:3b1d3f5a7c2e40689b1d3f5a7c2e40683b1d3f5a7c2e40689b1d3f5a7c2e4068",
];

describe("text Omega did not write is cleaned in one order", () => {
  let home: string;
  let saved: NodeJS.ProcessEnv;
  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "omega-external-text-"));
    writeFileSync(
      path.join(home, "providers.json"),
      JSON.stringify({
        version: 2,
        accounts: [],
        defaults: {},
        secrets: { a: { kind: "api-key", secret: SAVED } },
      }),
      { mode: 0o600 },
    );
    saved = process.env;
    process.env = { PATH: saved.PATH, HOME: home, OMEGA_HOME: home };
  });
  afterEach(() => {
    process.env = saved;
    rmSync(home, { recursive: true, force: true });
  });

  describe.each(PLACES)("%s", (_place, show) => {
    it.each(HIDDEN)("hides a saved value and a key shape with a %s inside", (_name, hidden) => {
      for (const value of [SAVED, SHAPED]) {
        for (const at of [1, 9, 20, value.length - 1]) {
          const shown = show(`refused ${value.slice(0, at)}${hidden}${value.slice(at)} here`);
          expect(shown).toContain("[redacted");
          expect(shown).toContain("here");
          for (const part of [value.slice(0, at), value.slice(at)])
            if (part.length > 3) expect(shown).not.toContain(part);
        }
      }
    });
    it.each(HIDDEN)(
      "hides a saved value and a key shape with a %s inside, written as a JSON escape",
      (_name, hidden) => {
        const escape = (text: string): string =>
          [...text]
            .flatMap((char) =>
              char < " " || char > "~"
                ? char
                    .split("")
                    .map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`)
                : [char],
            )
            .join("");
        for (const value of hidden.length > 2 ? [SAVED] : [SAVED, SHAPED])
          for (const at of [1, 9, 20, value.length - 1]) {
            for (const quoted of [escape(hidden), escape(hidden).replaceAll("\\", "\\\\")]) {
              const shown = show(`refused ${value.slice(0, at)}${quoted}${value.slice(at)} here`);
              expect(shown).toContain("[redacted");
              expect(shown).toContain("here");
              for (const part of [value.slice(0, at), value.slice(at)])
                if (part.length > 3) expect(shown).not.toContain(part);
            }
          }
      },
    );
    it("keeps JSON escapes that are in ordinary text", () => {
      const text = 'the body was {"a":"caf\\u00e9 \\u200b x","b":"one\\ntwo"}';
      expect(show(text)).toContain("caf\\u00e9 \\u200b x");
      expect(show(text)).toContain("one\\ntwo");
    });
    it.each(ORDINARY)("keeps ordinary text as it is: %s", (text) => {
      const shown = show(text);
      expect(shown.replace(/^Error: /u, "")).toBe(
        _place === "maskExternalText" || _place === "the full screen" || _place === "a failed turn"
          ? text
          : text.replace(/\s+/gu, " "),
      );
    });
    it.each(IDS)("keeps the id %s readable", (id) => {
      for (const text of [
        `Run ${id} failed`,
        `${id}`,
        `unknown eval run "${id}".`,
        `id=${id}, next`,
      ])
        expect(show(text)).toContain(id);
    });
  });

  it.each(CALLERS)(
    "%s hides a saved value with a hidden character inside, sent as it is or as a JSON escape",
    async (_name, show) => {
      for (const hidden of ["\u200b", "\u001b[31m", "\\u200b", "\\\\u200b"]) {
        const shown = JSON.stringify(
          await show(`refused ${SAVED.slice(0, 9)}${hidden}${SAVED.slice(9)} here`),
        );
        expect(shown, hidden).toContain("[redacted");
        expect(shown, hidden).not.toContain(SAVED.slice(0, 9));
        expect(shown, hidden).not.toContain(SAVED.slice(9));
      }
    },
  );

  it("a known value is hidden whole before a shape can take a part of it", () => {
    const value = `Fixture-${SHAPED}+tail/Fixture`;
    writeFileSync(
      path.join(home, "providers.json"),
      JSON.stringify({ secrets: { a: { kind: "api-key", secret: value } } }),
      { mode: 0o600 },
    );
    for (const [place, show] of PLACES) {
      const shown = show(`refused ${value} here`);
      expect(shown, place).not.toContain("Fixture");
      expect(shown, place).not.toContain("tail");
    }
  });

  it("a key that was replaced while the chat is open is still hidden", async () => {
    await valuesToMaskWhenSaving(process.env); // as every save of the chat does
    writeFileSync(
      path.join(home, "providers.json"),
      JSON.stringify({ secrets: { a: { kind: "api-key", secret: `${SAVED}Next` } } }),
      { mode: 0o600 },
    );
    for (const [place, show] of PLACES)
      expect(show(`refused ${SAVED} here`), place).toBe(show("refused [redacted] here"));
  });

  it("a display that shows direction marks itself keeps them, and a known value with one inside is hidden", () => {
    expect(
      maskExternalText(`name\u202e ${SAVED.slice(0, 9)}\u202e${SAVED.slice(9)}`, {
        keepHidden: true,
      }),
    ).toBe("name\u202e [redacted]");
  });

  it("saved text keeps its characters, and hides a known value with a hidden character inside", () => {
    const text = `${ORDINARY[0]} ${SAVED.slice(0, 9)}\u200b${SAVED.slice(9)} co\u00adoperate`;
    expect(JSON.parse(stringifyForSaving({ text }, [SAVED]))).toEqual({
      text: `${ORDINARY[0]} [redacted] co\u00adoperate`,
    });
  });

  it.each(PLACES)(
    "%s hides only the key in a text that has hidden characters elsewhere too",
    (_place, show) => {
      for (const value of [SAVED, SHAPED])
        for (const hidden of ["\u200b", "\u200d", "\u2060", "\\u200b"]) {
          const [before, after] = [
            `${ORDINARY[0]} \\u200b then`,
            `and ${ORDINARY[2]} \u{1f469}\u200d\u{1f467} ends`,
          ];
          const shown = show(`${before} ${value.slice(0, 9)}${hidden}${value.slice(9)} ${after}`);
          expect(shown).toContain(before);
          expect(shown).toContain(after);
          expect(shown).not.toContain(value.slice(0, 9));
          expect(shown).not.toContain(value.slice(9));
        }
    },
  );

  it("text that arrives in pieces is hidden and kept as the whole text is, wherever it is divided", () => {
    const value = SAVED;
    for (const hidden of ["", "\u200b", "\u200d", "\u2060", "\\u200b"]) {
      const text = `${ORDINARY[0]} ${value.slice(0, 9)}${hidden}${value.slice(9)} ${ORDINARY[2]} F Fix\u200bture Fixture7 co\u00adoperate`;
      const whole = maskKnownValues(text);
      expect(whole).toBe(
        `${ORDINARY[0]} [redacted] ${ORDINARY[2]} F Fix\u200bture Fixture7 co\u00adoperate`,
      );
      for (let size = 1; size <= 40; size += 1) {
        const stream = knownValueStream();
        let out = "";
        for (let index = 0; index < text.length; index += size)
          out += stream.push(text.slice(index, index + size));
        expect(out + stream.end(), `${size}`).toBe(whole);
      }
    }
  });

  it("finds a known value across a tab and other blanks, and keeps those blanks in ordinary text", () => {
    for (const blank of ["\t", "\u00a0", "\u202f", "\u2800", "\u3164"]) {
      for (const [place, show] of PLACES)
        expect(show(`refused ${SAVED.slice(0, 9)}${blank}${SAVED.slice(9)} here`), place).toBe(
          show("refused [redacted] here"),
        );
      const stream = knownValueStream();
      const text = `a${blank}b Fix${blank}ed`;
      expect(maskKnownValues(text)).toBe(text);
      expect([...text].map((piece) => stream.push(piece)).join("") + stream.end()).toBe(text);
    }
  });

  it("hides the rest of a longer key that starts with a known value, whole and in pieces", () => {
    const rows: ReadonlyArray<readonly [string, string]> = [
      [`Authorization: Bearer ${SAVED}Rest9Of7Key`, "Authorization: Bearer [redacted]"],
      [`Bearer ${SAVED}/Rest9Of7Key now`, "Bearer [redacted] now"],
      [`bearer ${SAVED}+Rest9.Of7~Key== now`, "bearer [redacted] now"],
      [`Basic ${SAVED}.Rest9Of7Key.`, "Basic [redacted]."],
      [`key ${SAVED}Rest9Of7Key, then`, "key [redacted], then"],
      [`key ${SAVED}-Rest9_Of7Key.`, "key [redacted]."],
      [`key ${SAVED}\u200bRest9Of7Key.`, "key [redacted]."],
      [
        `curl -H "Authorization: Bearer ${SAVED}Rest9Of7Key" https://example.com/a`,
        'curl -H "Authorization: Bearer [redacted]" https://example.com/a',
      ],
      [`Bearer ${SAVED}. Then more...`, "Bearer [redacted]. Then more..."],
      [`/home/${SAVED}/notes.md`, "/home/[redacted]/notes.md"],
      [`key=${SAVED}\nNext line`, "key=[redacted]\nNext line"],
    ];
    for (const [text, whole] of rows) {
      expect(maskKnownValues(text)).toBe(whole);
      expect(maskExternalText(text)).not.toMatch(/Rest9|Of7Key/u);
      expect(maskExternalText(text, { mayBeCut: true })).not.toMatch(/Rest9|Of7Key/u);
      for (let size = 1; size <= text.length; size += 1) {
        const stream = knownValueStream();
        let out = "";
        for (let index = 0; index < text.length; index += size) {
          out += stream.push(text.slice(index, index + size));
          expect(growingTextMasked(text.slice(0, index + size))).not.toMatch(/Rest|Of7/u);
        }
        expect(out + stream.end(), `${size}`).toBe(whole);
      }
    }
  });
  it("a long text after a hidden value takes no more than linear time", () => {
    for (const tail of ["a".repeat(320_000), ".".repeat(320_000), "\u200b".repeat(160_000)]) {
      const text = `Bearer ${SAVED}${tail}!`;
      const start = performance.now();
      maskKnownValues(text);
      const stream = knownValueStream();
      for (let index = 0; index < text.length; index += 1_000)
        stream.push(text.slice(index, index + 1_000));
      stream.end();
      expect(performance.now() - start).toBeLessThan(2_000);
    }
  });
  it("text that ends inside a value with a hidden character shows no part of it", () => {
    const stream = knownValueStream();
    expect(stream.push(`sent ${SAVED.slice(0, 9)}\u200b${SAVED.slice(9, 20)}`) + stream.end()).toBe(
      "sent [redacted]",
    );
  });

  /** The most characters in a row of `value` that `text` shows. */
  const shown = (text: string, value: string): number => {
    let most = 0;
    for (let from = 0; from < value.length; from += 1)
      while (from + most < value.length && text.includes(value.slice(from, from + most + 1)))
        most += 1;
    return most;
  };

  it("the full screen shows no part of a saved value while an answer arrives, whatever the pieces", () => {
    for (const hidden of ["", "\u200b", "\u001b[31m"]) {
      const text = `Answer: ${SAVED.slice(0, 9)}${hidden}${SAVED.slice(9)} ok ${ORDINARY[0]}`;
      for (let size = 1; size <= 40; size += 1) {
        const stream = createStreamTerminalSanitizer();
        let out = "";
        for (let index = 0; index < text.length; index += size) {
          out += stream.push(text.slice(index, index + size));
          expect(shown(out, SAVED), `${size} at ${index}`).toBeLessThan(4);
        }
        expect(out + stream.flush(), `${size}`).toBe(`Answer: [redacted] ok ${ORDINARY[0]}`);
      }
    }
  });

  it("the full screen shows ordinary text at once, and what waited when the answer ends or stops", () => {
    const stream = createStreamTerminalSanitizer();
    expect(stream.push("An ordinary sentence. ")).toBe("An ordinary sentence. ");
    expect(stream.push("The word Fix")).toBe("The word ");
    expect(stream.push("es it")).toBe("Fixes it");
    expect(stream.push(" for F")).toBe(" for ");
    expect(stream.flush()).toBe("F");
    stream.push(`cut ${SAVED.slice(0, 25)}`);
    expect(stream.flush()).toBe("[redacted]");
  });

  it("a pause shows an end of up to three characters, and a value that goes on after it stays hidden", () => {
    for (let length = 1; length <= SAVED.length; length += 1) {
      const stream = createStreamTerminalSanitizer();
      let out = stream.push(`The word ${SAVED.slice(0, length)}`) + stream.pause();
      const end = length === SAVED.length ? "[redacted]" : length < 4 ? SAVED.slice(0, length) : "";
      expect(out, `${length}`).toBe(`The word ${end}`);
      expect(stream.pause(), `${length}`).toBe("");
      for (const letter of SAVED.slice(length)) {
        out += stream.push(letter) + stream.pause();
        expect(shown(out, SAVED), `${length}`).toBeLessThan(4);
      }
      out += stream.push(" ok") + stream.flush();
      expect(out.endsWith("[redacted] ok"), out).toBe(true);
      expect(shown(out, SAVED), `${length}`).toBeLessThan(4);
    }
  });

  it("an end that a pause showed is not shown again", () => {
    for (const [rest, whole] of [
      ["es it", "Fixes it"],
      ["", "Fix"],
      ["ture", "Fixture"],
      ["Fix it", "FixFix it"],
    ] as const) {
      const stream = createStreamTerminalSanitizer();
      const out = stream.push("The word Fix") + stream.pause() + stream.push(rest) + stream.pause();
      expect(out + stream.flush()).toBe(`The word ${whole}`);
    }
  });

  it("a key that is not saved stays hidden when a pause showed the start it shares with a saved one", () => {
    registerHeldSecretValues(["sk-ant-api03-Saved8Key6Fixture4Body2Here"]);
    const stream = createStreamTerminalSanitizer();
    const out =
      stream.push("Use sk-") +
      stream.pause() +
      stream.push(`${SHAPED.slice(3)} now`) +
      stream.flush();
    expect(out).not.toContain("Fixture7");
    expect(out.startsWith("Use sk-"), out).toBe(true);
    expect(out.endsWith(" now"), out).toBe(true);
  });

  it("the full screen shows the last letter of an answer when the model pauses", () => {
    vi.useFakeTimers();
    try {
      let seen = "";
      const handlers = safeTuiHandlers({
        onStreamDelta: (text: string) => {
          seen += text;
        },
        onStreamEnd: () => {},
      } as unknown as TuiEventHandlers);
      for (const letter of "I read F") handlers.onStreamDelta(letter);
      expect(seen).toBe("I read ");
      vi.advanceTimersByTime(1_000);
      expect(seen).toBe("I read F");
      handlers.onStreamDelta("iles");
      handlers.onStreamEnd();
      vi.advanceTimersByTime(1_000);
      expect(seen).toBe("I read Files");
    } finally {
      vi.useRealTimers();
    }
  });

  it("thinking text shows no part of a saved value while it arrives", () => {
    const seen: string[] = [];
    const handlers = safeTuiHandlers({
      onThinking: (thinking: { text: string }) => {
        seen.push(thinking.text);
      },
    } as never);
    const text = `I look at ${SAVED} now`;
    for (let end = 1; end <= text.length; end += 1)
      handlers.onThinking({ text: text.slice(0, end), streaming: end < text.length });
    for (const part of seen) expect(shown(part, SAVED), part).toBeLessThan(4);
    expect(seen.at(-1)).toBe("I look at [redacted] now");
  });

  it("a hook gets no saved value, and ordinary text as it is", async () => {
    const file = path.join(home, "seen.json");
    mkdirSync(path.join(home, ".omega"));
    writeFileSync(
      path.join(home, ".omega", "hooks.json"),
      JSON.stringify({
        hooks: {
          PostToolUse: [
            {
              matcher: "*",
              command: [
                process.execPath,
                "-e",
                `require("node:fs").writeFileSync(${JSON.stringify(file)}, require("node:fs").readFileSync(0))`,
              ],
            },
          ],
        },
      }),
    );
    await runWorkspaceLifecycleHooks({
      workspaceRoot: home,
      event: "PostToolUse",
      env: process.env,
      trusted: true,
      toolName: "shell",
      toolInput: { command: `echo ${SAVED}`, note: ORDINARY[0] },
      toolResult: { output: `${SAVED.slice(0, 9)}\u200b${SAVED.slice(9)}`, list: [ORDINARY[2]] },
    });
    const seen = JSON.parse(readFileSync(file, "utf8")) as {
      toolInput: { command: string; note: string };
      toolResult: { output: string; list: string[] };
    };
    expect(seen.toolInput.command).toBe("echo [redacted]");
    expect(seen.toolResult.output).toBe("[redacted]");
    expect([seen.toolInput.note, seen.toolResult.list[0]]).toEqual([ORDINARY[0], ORDINARY[2]]);
  });

  it("the credential of a provider you defined is a known value, whatever its variable is called", async () => {
    const [key, header] = ["Fixture8Acme7Without6Prefix5Here", "Fixture1Gate2Without3Prefix4Here"];
    writeFileSync(
      path.join(home, "providers.json"),
      JSON.stringify({
        providers: [
          {
            id: "acme",
            label: "Acme",
            kind: "openai-compatible",
            baseUrl: "http://127.0.0.1:1/v1",
            apiKeyEnv: "ACME_LLM",
            defaultModel: "m",
            models: ["m"],
          },
        ],
      }),
      { mode: 0o600 },
    );
    writeFileSync(
      path.join(home, "models.json"),
      JSON.stringify({
        version: 1,
        providers: {
          gate: {
            label: "Gate",
            kind: "openai-compatible",
            baseUrl: "http://127.0.0.1:1/v1",
            auth: { env: "GATE_PAT" },
            headers: { "X-Team": { env: "GATE_TEAM" }, "X-Gate-Token": { env: "GATE_SECOND" } },
            defaultModel: "m",
          },
        },
      }),
      { mode: 0o600 },
    );
    process.env.ACME_LLM = key;
    process.env.GATE_PAT = header;
    process.env.GATE_SECOND = `${header}Second`;
    process.env.GATE_TEAM = "ordinary-team-name";
    const ids = loadCustomProviders(process.env).map((provider) => provider.id);
    expect(ids).toContain("acme");
    for (const [place, show] of PLACES)
      expect(show(`refused ${key} here`), place).toBe(show("refused [redacted] here"));
    expect(storedSecretValuesNow()).toContain(key); // what the output boundary, core and events read
    expect(await valuesToMaskWhenSaving(process.env)).toContain(key); // what saved text is masked with
    expect(maskKnownValues("the ordinary-team-name")).toBe("the ordinary-team-name");
    expect(ids).toContain("gate");
    expect(maskKnownValues(`${header} ${header}Second`)).toBe("[redacted] [redacted]");
  });

  it("a long run of backslashes takes no more than linear time", () => {
    for (const text of [
      `${"\\".repeat(320_000)}u`,
      "\\".repeat(320_000),
      `${"\\".repeat(160_000)}u200b${"\\".repeat(160_000)}u20`,
    ]) {
      const start = performance.now();
      maskExternalText(text);
      const stream = knownValueStream();
      stream.push(text);
      stream.end();
      expect(performance.now() - start).toBeLessThan(2_000);
    }
  });

  it("a long run of control characters takes no more than linear time", () => {
    for (const code of [0x90, 0x98, 0x9b, 0x9d, 0x9e, 0x9f, 0x1b]) {
      const control = String.fromCharCode(code);
      for (const text of [
        `Refused \\ ${control.repeat(80_000)}`,
        `Refused \\ ${`${control}\u001bx`.repeat(40_000)}`,
      ]) {
        const start = performance.now();
        maskExternalText(text, { mayBeCut: true });
        const stream = knownValueStream();
        stream.push(text);
        stream.end();
        expect(performance.now() - start, code.toString(16)).toBeLessThan(2_000);
      }
    }
  });

  it("thinking text in pieces hides a known value, also where the start of the text is dropped", () => {
    const seen: string[] = [];
    const handlers = safeTuiHandlers({
      onThinking: (thinking: { text: string }) => seen.push(thinking.text),
    } as unknown as TuiEventHandlers);
    for (const size of [1, 3, 7, 20, 200]) {
      const text = `${`Look here ${SAVED} and then go on. `.repeat(150)}the end`;
      const thinking = createThinkingText();
      for (let at = 0; at < text.length; at += size)
        handlers.onThinking(thinking.add(text.slice(at, at + size)));
      thinking.settle();
      expect(thinking.add(".").text.endsWith("Look here [redacted] and then go on. the end.")).toBe(
        true,
      );
      thinking.clear();
      expect(thinking.add("New").text).toBe("New");
    }
    expect(
      seen.filter((shown) => shown.includes(SAVED.slice(0, 8)) || shown.includes(SAVED.slice(-8))),
    ).toEqual([]);
    expect(Math.max(...seen.map((shown) => shown.length))).toBeLessThanOrEqual(4_000);
  });

  it("each piece of thinking text is looked at once", () => {
    const handlers = safeTuiHandlers({ onThinking: () => {} } as unknown as TuiEventHandlers);
    const thinking = createThinkingText();
    const start = performance.now();
    for (let piece = 0; piece < 6_000; piece += 1)
      handlers.onThinking(thinking.add("and one more thing, "));
    expect(performance.now() - start).toBeLessThan(4_000);
  });

  it("an error text is cut before anything reads it", () => {
    const long = `Refused ${"word ".repeat(200_000)}`;
    expect(failedTurnMessage(new Error(long)).length).toBeLessThan(70_000);
    expect(failedTurnMessage(new Error("Refused word"))).toBe("Refused word");
  });

  it("an error text that is cut ends before the word at the mark", () => {
    const hidden = `${SAVED.slice(0, 6)}\u200b${SAVED.slice(6)}`;
    const other = "Unknown7Value3Of9No2Saved5Key8Here4";
    for (const word of [hidden, other, `${other}\n${other}`]) {
      for (const shown of [1, 5, 20, word.length]) {
        for (const before of ["Refused key ", 'Refused {"key":"']) {
          const start = `${"word ".repeat(20_000).slice(0, 65_536 - shown - before.length)}${before}`;
          const message = failedTurnMessage(new Error(`${start}${word} and more`));
          expect(message).toBe(`${start}\u2026`);
          expect(safeTuiErrorDetail(new Error(`${start}${word} and more`))).not.toContain(
            word.slice(0, 5),
          );
        }
      }
    }
    expect(failedTurnMessage(new Error("x".repeat(70_000)))).toBe("\u2026");
  });

  it.each([...Array(SAVED.length - 4).keys()].map((at) => at + 4))(
    "a replaced value cut after %i characters is hidden",
    (length) => {
      const value = `Replaced${length}Value9Cut3Preview5Of7It2`;
      registerHeldSecretValues([value]);
      const start = value.slice(0, length);
      const calls: string[] = [];
      const handlers = safeTuiHandlers({
        onTool: (tool: { detail?: string }) => calls.push(tool.detail ?? ""),
      } as unknown as TuiEventHandlers);
      const command = `${"echo ".padEnd(60 - 1 - length, "x")} ${value}`.replace(/x (?=R)/u, " ");
      handlers.onTool({
        id: "1",
        name: "shell",
        status: "queued",
        detail: safeTuiToolCallPreview("shell", { command }),
      } as never);
      for (const shown of [
        ...calls,
        maskExternalText(`echo ${start}\u2026`),
        maskExternalText(`echo ${start}...`, { mayBeCut: true }),
        maskExternalText(`echo ${start}`, { mayBeCut: true }),
        maskKnownValues(`echo ${start}\u2026 and more`),
        safeTuiErrorDetail(new Error(`echo ${start}\u2026`)),
      ]) {
        expect(shown).toContain("[redacted]");
        expect(shown).not.toContain(start);
      }
    },
  );

  it("text with a cut mark and no known value before it stays as it is", () => {
    for (const text of [
      "and so on\u2026",
      "wait... then go",
      "a\u2026 b... c",
      "F\u2026",
      "Fi...",
    ]) {
      expect(maskExternalText(text)).toBe(text);
      expect(maskKnownValues(text, { isAnswer: true })).toBe(text);
    }
  });

  it("saved text hides a key shape with a hidden character inside and keeps the rest", () => {
    const text = `${ORDINARY[0]} ${SHAPED.slice(0, 20)}\u2060${SHAPED.slice(20)} co\u00adoperate`;
    const kept = JSON.parse(stringifyForSaving({ text }, [])) as { text: string };
    expect(kept.text.startsWith(`${ORDINARY[0]} [`)).toBe(true);
    expect(kept.text.endsWith("] co\u00adoperate")).toBe(true);
    expect(kept.text).not.toContain(SHAPED.slice(20));
  });
});

describe("maskExternalText: a hidden character at any place, and a value cut at the end", () => {
  const hiddenOnes = [
    0x200b, 0x200d, 0x2060, 0xfeff, 0x00ad, 0x034f, 0x180e, 0xfe0f, 0x3164, 0x206a, 0xe0041,
  ].map((code) => String.fromCodePoint(code));
  const letters = "Fixture81Card92Prefix73Here64Long55Tail";
  const texts: ReadonlyArray<readonly [string, string, string]> = [
    ["a value with a known prefix", "", ["sk", "proj", letters].join("-")],
    ["a repository token", "", `ghp_${letters.slice(0, 36)}`],
    ["a bearer value", "Authorization: Bearer ", letters],
  ];
  it.each(texts)("%s is hidden whole wherever one stands in it", (_name, before, value) => {
    for (const hidden of hiddenOnes)
      for (let at = 1; at < value.length; at += 1) {
        const shown = maskExternalText(
          `call ${before}${value.slice(0, at)}${hidden}${value.slice(at)} now`,
        );
        for (let from = 0; from + 6 <= value.length; from += 1)
          expect(shown, `${at}`).not.toContain(value.slice(from, from + 6));
        expect(shown).toMatch(/^call .*\[redacted.*\] now$/u);
      }
  });

  const digits = "1234567890Fixture7Value9Here";
  beforeEach(() => {
    vi.stubEnv("FIXTURE_BOT_TOKEN", digits);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });
  it("the last word stays while it is only the first one or two characters of a value", () => {
    for (const text of ["job bg-1", "job bg-12", "sleep 1"])
      for (const mayBeCut of [false, true]) expect(maskExternalText(text, { mayBeCut })).toBe(text);
  });
  it("a start of three characters or more is hidden in a text that may be cut", () => {
    for (let length = 3; length < digits.length; length += 1)
      expect(maskExternalText(`sent ${digits.slice(0, length)}`, { mayBeCut: true })).toBe(
        "sent [redacted]",
      );
  });
});

describe("a saved value under 16 characters", () => {
  let home: string;
  const short = "harbour-9";
  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "omega-short-value-"));
    writeFileSync(path.join(home, "anthropic.key"), `${short}\n`, { mode: 0o600 });
    vi.stubEnv("OMEGA_HOME", home);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  it("stays in an answer, in pieces or whole, and is hidden in a failure and in the saved chat", async () => {
    const text = `Meet me at ${short} today.`;
    const values = await valuesToMaskWhenSaving();
    const stream = knownValueStream();
    expect(stream.push(text.slice(0, 14)) + stream.push(text.slice(14)) + stream.end()).toBe(text);
    expect(maskExternalText(text, { isAnswer: true })).toBe(text);
    const seen: string[] = [];
    const handlers = safeTuiHandlers({
      onMessage: (message: { text: string }) => {
        seen.push(message.text);
      },
    } as unknown as Parameters<typeof safeTuiHandlers>[0]);
    handlers.onMessage({ id: "1", role: "assistant", text });
    handlers.onMessage({ id: "2", role: "system", text });
    expect(seen).toEqual([text, "Meet me at [redacted] today."]);
    expect(oneShotFailureDetail(text)).toContain("Meet me at [redacted] today.");
    expect(stringifyForSaving({ content: text }, values)).toBe(
      '{"content":"Meet me at [redacted] today."}',
    );
  });
});
