// The lines Studio keeps of a program's output: how pieces become lines, what is taken out before a line is kept, and the
// bounds. No process is started here; dev-output.test.ts does that.
import { STUDIO_OUTPUT_LIMITS } from "@omega/studio-protocol";
import { describe, expect, it, vi } from "vitest";
import { StudioSecretValues } from "../http/redaction.js";
import { StudioOutputLog, type StudioOutputRecord } from "./output-log.js";

const HIDDEN = "[redacted]";

function setup(
  secrets: readonly string[] = [],
  runs: () => readonly string[] = () => [],
  now?: () => Date,
) {
  const known = new StudioSecretValues(secrets);
  const log = new StudioOutputLog({ secrets: known, runs, ...(now === undefined ? {} : { now }) });
  const tap = log.tap(1);
  const print = (...pieces: Array<string | Buffer>) => {
    for (const piece of pieces) tap.write("stdout", Buffer.from(piece));
  };
  const read = async () => {
    await settled(log);
    return all(log);
  };
  return {
    log,
    tap,
    print,
    known,
    read,
    events: async () => (await read()).map(({ event }) => event),
    texts: async () => texts(await read()),
  };
}
const all = (log: StudioOutputLog, after = 0): readonly StudioOutputRecord[] => {
  const { records, stop } = log.follow(after, () => undefined);
  stop();
  return records;
};
/** The log reads what was printed a moment later. */
const settled = (log: StudioOutputLog) =>
  vi.waitFor(
    () => {
      if ((log as unknown as { working: boolean }).working) throw new Error("still reading");
    },
    { interval: 1, timeout: 10_000 },
  );
const texts = (records: readonly StudioOutputRecord[]) =>
  records.map(({ event }) => (event.kind === "studio.output" ? event.text : `-${event.lines}`));

describe("lines", () => {
  it("are made of the pieces a program writes, each pipe for itself", async () => {
    const { tap, print, events, texts } = setup([], () => ["run_1"]);
    print("one\ntw");
    tap.write("stderr", Buffer.from("warning\n"));
    print(
      "o\n\n",
      Buffer.from("caf\u00e9").subarray(0, 4),
      Buffer.from("caf\u00e9").subarray(4),
      "\r\n",
    );
    expect(await texts()).toEqual(["one", "warning", "two", "", "caf\u00e9"]);
    expect((await events())[1]).toEqual({
      kind: "studio.output",
      at: expect.any(String),
      stream: "stderr",
      text: "warning",
      generation: 1,
      runs: ["run_1"],
    });
  });

  it("lose colour codes, control characters and marks that turn the reading direction; a tab stays", async () => {
    const { print, texts } = setup();
    print(
      "\u001b[1;31mred\u001b[0m \u001b]8;;https://example.com\u0007link\u001b]8;;\u0007\ta\u0008b\u202egnp.exe\n",
    );
    expect(await texts()).toEqual(["red link\tabgnp.exe"]);
  });

  it("start over at a carriage return, as in a terminal", async () => {
    const { print, texts } = setup();
    print("10 %\r", "50 %\r", "100 %\n", "a\rb\r\n");
    expect(await texts()).toEqual(["100 %", "b"]);
  });

  it("show text without a line break once the program is quiet, and what is left when the worker ends", async () => {
    const { tap, print, texts } = setup();
    print("Name: ");
    expect(await texts()).toEqual([]);
    await vi.waitFor(async () => expect(await texts()).toEqual(["Name: "]), { timeout: 3_000 });
    print("last words");
    tap.end();
    expect(await texts()).toEqual(["Name: ", "last words"]);
  });

  it("name the runs of that moment, at most eight", async () => {
    let runs: string[] = [];
    const { print, events } = setup([], () => runs);
    print("loading\n");
    // The runs of the moment it was printed, not of the moment it is read.
    runs = Array.from({ length: 10 }, (_, index) => `run_${index}`);
    print("working\n");
    expect(
      (await events()).map((event) => (event.kind === "studio.output" ? event.runs.length : -1)),
    ).toEqual([0, STUDIO_OUTPUT_LIMITS.runs]);
  });
});

describe("what must not be shown", () => {
  const SECRET = "hunter2-hunter2-hunter2",
    UNNAMED = "abc123".repeat(6);

  it("is taken out before a line is kept: whole, split over pieces at every place, and over several lines", async () => {
    for (let at = 1; at < SECRET.length; at += 1) {
      const { print, texts } = setup([SECRET]);
      print(`key ${SECRET.slice(0, at)}`, `${SECRET.slice(at)} end\n`);
      expect(await texts(), String(at)).toEqual([`key ${HIDDEN} end`]);
    }
    const { print, texts } = setup(["-----BEGIN-----\nabcdefgh\n-----END-----"]);
    print("before\n-----BEGIN-----\nabc", "defgh\n-----END-----\nafter\n");
    expect(await texts()).toEqual(["before", HIDDEN, "after"]);
  });

  it("is found with colour codes inside, when it became known only now, and in the shape of a key nobody named", async () => {
    const { print, known, texts } = setup([SECRET]);
    print(`${SECRET.slice(0, 5)}\u001b[1m${SECRET.slice(5)}\n`);
    known.add(["another-secret-value"]);
    print("another-secret-value\n", `Authorization: Bearer ${UNNAMED}\n`);
    expect((await texts()).join("|")).not.toMatch(/hunter2|another-secret|abc123/u);
  });

  it("is not left as a part where a long line is cut", async () => {
    for (const secret of [SECRET, `Bearer ${UNNAMED}`]) {
      const { print, events } = setup([SECRET]);
      print(
        `${"x".repeat(STUDIO_OUTPUT_LIMITS.lineCharacters - 10)} ${secret} ${"y".repeat(50_000)}\n`,
        "next\n",
      );
      const [line, next] = await events();
      expect(line).toMatchObject({ cut: true });
      expect(line!.kind === "studio.output" && line!.text.length).toBeLessThanOrEqual(
        STUDIO_OUTPUT_LIMITS.lineCharacters,
      );
      expect(JSON.stringify(line)).not.toMatch(/hunter|abc123/u);
      expect(next).toMatchObject({ text: "next" });
    }
  });
});

describe("a private key that nobody named", () => {
  const mark = (word: string, kind = "") => `-----${word} ${kind}${"PRIVATE"} KEY-----`;
  const body = Array.from({ length: 26 }, (_, line) =>
    String.fromCharCode(65 + line).repeat(line === 25 ? 20 : 64),
  );
  const key = (kind?: string) => [mark("BEGIN", kind), ...body, mark("END", kind)].join("\n");

  it("is not shown, whatever stands around it and however it arrives", async () => {
    for (const kind of ["", "RSA ", "ENCRYPTED "])
      for (const size of [7, 64, 5_000]) {
        const { print, texts } = setup(),
          text = `before\nkey: ${key(kind)} and more\nafter\n`;
        for (let at = 0; at < text.length; at += size) print(text.slice(at, at + size));
        expect(await texts()).toEqual([
          "before",
          "key: [redacted private key]",
          " and more",
          "after",
        ]);
      }
  });

  it("is not shown either when it stands in one line, or when another pipe prints in between", async () => {
    const { tap, print, texts } = setup();
    print(`${JSON.stringify({ key: key() })}\n`, `${mark("BEGIN")}\n${body[0]}\n`);
    tap.write("stderr", Buffer.from("a warning\n"));
    print(`${body.slice(1).join("\n")}\n${mark("END")}\nafter\n`);
    expect(await texts()).toEqual([
      '{"key":"[redacted private key]"}',
      "[redacted private key]",
      "a warning",
      "after",
    ]);
  });

  it("does not hide the rest of the output when only its first mark is printed", async () => {
    const { print, texts } = setup();
    print(`the file starts with ${mark("BEGIN")}\n`, "line\n".repeat(1_000));
    const shown = await texts();
    expect(shown[0]).toBe("the file starts with [redacted private key]");
    expect(shown.length).toBeGreaterThan(500);
  });

  it("leaves no line behind when its start was dropped", async () => {
    const lines = key().split("\n");
    for (let at = 1; at < lines.length; at += 1) {
      const { tap, texts } = setup();
      tap.write(
        "stdout",
        Buffer.from(`${".".repeat(250_000)}\n${lines.slice(0, at).join("\n")}\n`),
      );
      tap.write("stdout", Buffer.from(`${lines.slice(at).join("\n")}\nnext\n`));
      tap.write("stderr", Buffer.concat([Buffer.alloc(256 * 1024 - 2_100, 46), Buffer.from("\n")]));
      expect(
        (await texts()).filter((line) => !line.startsWith("..")).join("|"),
        `at ${at}`,
      ).toMatch(/^-\d+\|next(?:\||$)/u);
    }
  });
});

describe("bounds", () => {
  it("keeps the newest lines, says how many are gone, and goes on after an id", async () => {
    let now = 0;
    const { log, print, read } = setup([], undefined, () => new Date((now += 2))); // 500 lines a second
    for (let line = 1; line <= STUDIO_OUTPUT_LIMITS.lines + 5; line += 1) print(`${line}\n`);
    const records = await read(),
      newest = STUDIO_OUTPUT_LIMITS.lines + 5;
    expect(texts(records).slice(0, 2)).toEqual(["-5", "6"]);
    expect(records).toHaveLength(STUDIO_OUTPUT_LIMITS.lines + 1);
    expect(texts(all(log, newest - 2))).toEqual([String(newest - 1), String(newest)]);
    expect(all(log, newest)).toEqual([]);
    // An id of an earlier start of Studio.
    expect(all(log, 999_999)).toHaveLength(STUDIO_OUTPUT_LIMITS.lines + 1);
  });

  it("keeps at most a megabyte", async () => {
    const { print, read } = setup();
    for (let line = 0; line < 200; line += 1) {
      print(`${"z".repeat(8_000)}\n`);
      await read();
    }
    const bytes = (await read()).reduce(
      (sum, { event }) => sum + (event.kind === "studio.output" ? event.text.length : 0),
      0,
    );
    expect(bytes).toBeLessThanOrEqual(STUDIO_OUTPUT_LIMITS.bytes);
    expect(bytes).toBeGreaterThan(STUDIO_OUTPUT_LIMITS.bytes / 2);
  });

  it("never holds up a program that prints without end: its pieces are only queued, every line is counted, the newest are kept", async () => {
    const { log, tap, read } = setup(["hunter2-hunter2"]);
    const got: StudioOutputRecord[] = [];
    log.follow(0, (records) => {
      got.push(...records);
    });
    let printing = 0;
    for (let round = 0; round < 200; round += 1) {
      const piece = Buffer.from(
          Array.from({ length: 2_000 }, (_, line) => `line ${round * 2_000 + line + 1}\n`).join(""),
        ),
        began = performance.now();
      tap.write("stdout", piece);
      printing += performance.now() - began;
      if (round % 20 === 0) await new Promise((resolve) => setImmediate(resolve));
    }
    // 400,000 lines, some 5 MB.
    expect(printing).toBeLessThan(200);
    await vi.waitFor(
      () => {
        const lines = got.reduce(
          (sum, { event }) => sum + (event.kind === "studio.output" ? 1 : event.lines),
          0,
        );
        expect(lines).toBe(400_000);
        expect(got.at(-1)!.id).toBe(400_000);
      },
      { timeout: 10_000 },
    );
    for (const { id, event } of got)
      if (event.kind === "studio.output") expect(event.text).toBe(`line ${id}`);
    // The last lines are the ones that say why it stopped: they are there, in the log and for the reader.
    const newest = Array.from({ length: 400 }, (_, index) => `line ${399_601 + index}`);
    expect(texts(all(log)).slice(-400)).toEqual(newest);
    expect(texts(got).slice(-400)).toEqual(newest);
    expect((log as unknown as { waitingBytes: number }).waitingBytes).toBe(0);
    await read();
  });

  it("lets the server do other work in between when a lot waits", async () => {
    const { log, tap, read } = setup();
    let time = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => (time += 1));
    for (let piece = 1; piece <= 40; piece += 1) tap.write("stdout", Buffer.from(`${piece}\n`));
    await new Promise((resolve) => setImmediate(resolve));
    clock.mockRestore();
    const after = all(log).length;
    expect(after).toBeGreaterThan(0);
    expect(after).toBeLessThan(10);
    expect(await read()).toHaveLength(40);
  });

  it("shows no part of a value whose start was dropped", async () => {
    const secrets = [
      "hunter2-hunter2-hunter2",
      "-----BEGIN-----\nabcdefgh\nijklmnop\n-----END-----",
      "p\u00e4ssw\u00f6rter-p\u00e4ssw\u00f6rter",
    ];
    for (const secret of secrets)
      for (let at = 1; at < Buffer.byteLength(secret); at += 1) {
        const { tap, texts } = setup(secrets),
          bytes = Buffer.from(`key ${secret} end\nnext\n`),
          cut = 4 + at;
        tap.write("stdout", Buffer.from("x\n".repeat(10)));
        tap.write("stdout", Buffer.concat([Buffer.alloc(250_000, 46), bytes.subarray(0, cut)]));
        // The rest comes in two pieces. The queue is over its bound now, so what waits in front is dropped.
        const half = cut + Math.max(1, Math.floor((bytes.length - cut) / 3));
        tap.write("stdout", bytes.subarray(cut, half));
        tap.write("stdout", bytes.subarray(half));
        tap.write("stderr", Buffer.concat([Buffer.alloc(256 * 1024 - 200, 46), Buffer.from("\n")]));
        const shown = (await texts()).filter((line) => !line.startsWith("...")).join("|");
        expect(shown, `${JSON.stringify(secret)} at ${at}`).toMatch(/^(?:-\d+\|)?next(?:\||$)/u);
      }
  });

  it("holds little of a line that never ends", async () => {
    const { log, print, read, texts } = setup();
    for (let round = 0; round < 100; round += 1) {
      print("0".repeat(64 * 1024));
      if (round % 10 === 0) await read();
    }
    await read();
    expect((log as unknown as { bytes: number }).bytes).toBe(0);
    print("\nnext\n");
    expect((await texts()).at(-1)).toBe("next");
    expect(Math.max(...(await texts()).map((line) => line.length))).toBeLessThanOrEqual(
      STUDIO_OUTPUT_LIMITS.lineCharacters,
    );
  });

  it("gives each reader every line once, whenever it comes and goes", async () => {
    const { log, print } = setup();
    // Readers are told at most ten times a second.
    const told = async () => {
      await settled(log);
      await new Promise((resolve) => setTimeout(resolve, 130));
    };
    const first: StudioOutputRecord[] = [],
      second: StudioOutputRecord[] = [];
    print("1\n");
    await told();
    const one = log.follow(0, (records) => {
      first.push(...records);
    });
    print("2\n");
    await told();
    const two = log.follow(1, (records) => {
      second.push(...records);
    });
    print("3\n4\n");
    await told();
    one.stop();
    print("5\n");
    await told();
    two.stop();
    print("6\n");
    await told();
    expect(texts([...one.records, ...first])).toEqual(["1", "2", "3", "4"]);
    expect(texts([...two.records, ...second])).toEqual(["2", "3", "4", "5"]);
  });
});
