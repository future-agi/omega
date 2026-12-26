import { afterEach, describe, expect, it, vi } from "vitest";
import { notifyTerminal, resetTerminalTitle } from "./notify.js";
import {
  TASK_HEADING_MAX_CHARS,
  TERMINAL_TITLE_BUSY_MARKER,
  TERMINAL_TITLE_LABEL_MAX_CHARS,
  TERMINAL_TITLE_POP,
  TERMINAL_TITLE_PUSH,
  attachTerminalTitle,
  composeTerminalTitle,
  createTerminalTitle,
  deriveTaskHeading,
  chatNameOfTitle,
  chatOwnsTerminalTitle,
  sanitizeTitleText,
  silenceTerminalTitle,
  terminalTitleEnabled,
  terminalTitleSequence,
  type TerminalTitle,
} from "./terminal-title.js";
import type { ChatTuiController, TuiAccessQuestion, TuiApprovalRequest, TuiEventHandlers, TuiStatus } from "./types.js";

const ESC = "\u001b";
const BEL = "\u0007";
/** Every control, bidi and line-separator character a title must never carry. */
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/u;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u;

const HOSTILE: readonly string[] = [
  `${ESC}]0;pwned${BEL}`,
  `${ESC}]2;pwned${ESC}\\`,
  `${ESC}]0;unterminated`,
  `${ESC}[2J${ESC}[H`,
  `${ESC}[23;0t${ESC}[22;0t`,
  `\u009d0;c1 osc\u009c`,
  `\u009b31m`,
  `${ESC}P1$r${ESC}\\`,
  `${ESC}]8;;https://example.com${BEL}link${ESC}]8;;${BEL}`,
  "\u0000\u0007\u0008\u007f",
  "\r\n\t\u000b\u000c",
  "\u202eevil\u202c",
  "\u2066iso\u2069",
  "\u2028\u2029",
  `${ESC}${ESC}]]0;;${BEL}${BEL}`,
];

/** The title text a sequence carries, after checking it is exactly one well-formed OSC 0. */
function oscPayload(sequence: string): string {
  expect(sequence.startsWith(`${ESC}]0;`)).toBe(true);
  expect(sequence.endsWith(BEL)).toBe(true);
  const payload = sequence.slice(4, -1);
  expect(payload).not.toMatch(UNSAFE);
  return payload;
}

describe("deriveTaskHeading", () => {
  it("names the task with the user's first words, without the opener", () => {
    expect(deriveTaskHeading("can you fix the flaky login test?")).toBe("fix the flaky login test");
    expect(deriveTaskHeading("Hey omega, could you please add retries to the webhook sender")).toBe(
      "add retries to the webhook sender",
    );
    expect(deriveTaskHeading("I want you to write a migration for the users table")).toBe(
      "write a migration for the users table",
    );
    expect(deriveTaskHeading("help me with the release notes")).toBe("the release notes");
    expect(deriveTaskHeading("Why does `pnpm build` fail on Node 22?")).toBe(
      "Why does pnpm build fail on Node 22",
    );
  });

  it("stops at eight words and forty characters, on a word boundary, never on a dangling connector", () => {
    expect(deriveTaskHeading("one two three four five six seven eight nine ten")).toBe(
      "one two three four five six seven eight",
    );
    const long = deriveTaskHeading(
      "Please refactor the payment service to use the new retry helper and add tests",
    );
    expect(long).toBe("refactor the payment service to use");
    for (const message of [
      "Please refactor the payment service to use the new retry helper and add tests",
      "investigate why the nightly benchmark regressed by twelve percent since Tuesday",
      "a b c d e f g h i j k l m n o p",
    ]) {
      const heading = deriveTaskHeading(message) ?? "";
      expect(Array.from(heading).length).toBeLessThanOrEqual(TASK_HEADING_MAX_CHARS);
      expect(heading.split(" ").length).toBeLessThanOrEqual(8);
    }
    // A message that simply ends on such a word keeps it: nothing was cut.
    expect(deriveTaskHeading("what is this")).toBe("what is this");
  });

  it("reads the first line with words, so a pasted log or file does not become the title", () => {
    expect(
      deriveTaskHeading(
        "\n\n   \nFix this:\n```\nTypeError: cannot read properties of undefined\n```",
      ),
    ).toBe("Fix this");
    const paste = `summarize this file\n${"lorem ipsum ".repeat(200_000)}`;
    const started = Date.now();
    expect(deriveTaskHeading(paste)).toBe("summarize this file");
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it("returns undefined when there is nothing to name, so a later message can name the task", () => {
    for (const message of [
      "",
      "   ",
      "\n\n",
      "?",
      "...",
      "hi",
      "Hello!",
      "ok so",
      "please",
      "🚀🚀",
    ]) {
      expect(deriveTaskHeading(message), JSON.stringify(message)).toBeUndefined();
    }
  });

  it("turns a link into its host and a mention into its path", () => {
    expect(deriveTaskHeading("summarize https://user:pw@example.com/blog/post?id=1 for me")).toBe(
      "summarize example.com for me",
    );
    expect(deriveTaskHeading("explain @src/chat/tui/App.tsx")).toBe("explain src/chat/tui/App.tsx");
  });

  it("leaves out anything that looks like a key or an assignment", () => {
    const hex = "0123456789abcdef0123456789abcdef01234567";
    expect(deriveTaskHeading(`check the build ${hex} again`)).toBe("check the build again");
    expect(deriveTaskHeading("OMEGA_TRACE_TOKEN=whatever run the deploy")).toBe("run the deploy");
    expect(deriveTaskHeading("call it with Bearer abcdefghijklmnop0123 please")).not.toContain(
      "abcdefghijklmnop0123",
    );
  });

  it("cuts one over-long word by characters, never through a surrogate pair", () => {
    const ascii = deriveTaskHeading("x".repeat(100)) ?? "";
    expect(Array.from(ascii).length).toBe(TASK_HEADING_MAX_CHARS);
    expect(ascii.endsWith("…")).toBe(true);
    const astral = deriveTaskHeading("𝒜".repeat(50)) ?? "";
    expect(Array.from(astral).length).toBe(TASK_HEADING_MAX_CHARS);
    expect(astral).not.toMatch(LONE_SURROGATE);
    // The scan window cuts code units: a pair at its edge is dropped whole.
    expect(deriveTaskHeading(`${"é".repeat(1_999)}😀 tail`) ?? "").not.toMatch(LONE_SURROGATE);
  });

  it("is deterministic", () => {
    const message = "please migrate the settings page to the new form components";
    expect(deriveTaskHeading(message)).toBe(deriveTaskHeading(message));
  });

  it("strips escape sequences and control characters from the heading (injection)", () => {
    expect(deriveTaskHeading(`${ESC}]0;pwned${BEL}fix the build${ESC}[31m now`)).toBe(
      "fix the build now",
    );
    expect(deriveTaskHeading(`deploy\u202e${ESC}]2;owned${ESC}\\ staging`)).toBe("deploy staging");
    expect(deriveTaskHeading("\u2028\u2029rename the build\u2028step")).toBe("rename the build");
    for (const hostile of HOSTILE) {
      const heading = deriveTaskHeading(`fix ${hostile} the ${hostile} build`) ?? "";
      expect(heading, JSON.stringify(hostile)).not.toMatch(UNSAFE);
      expect(heading).not.toContain("pwned");
    }
  });
});

describe("sanitizeTitleText and terminalTitleSequence", () => {
  it("removes whole escape sequences, payload included", () => {
    expect(sanitizeTitleText(`${ESC}]0;pwned${BEL}hello`)).toBe("hello");
    expect(sanitizeTitleText(`a${ESC}[2Jb`)).toBe("ab");
    expect(sanitizeTitleText(`\u009d0;evil\u009c ok`)).toBe("ok");
    expect(sanitizeTitleText(`${ESC}]2;x${ESC}\\y`)).toBe("y");
  });

  it("turns line breaks and tabs into single spaces and drops control and bidi characters", () => {
    expect(sanitizeTitleText("line1\nline2\tx\r\ny")).toBe("line1 line2 x y");
    expect(sanitizeTitleText("\u202eevil\u202c")).toBe("evil");
    expect(sanitizeTitleText("a\u2028b\u2029c")).toBe("a b c");
    expect(sanitizeTitleText("\u0000a\u0007b\u007f")).toBe("ab");
  });

  it("never lets a hostile string end the OSC early or start another sequence", () => {
    for (const hostile of HOSTILE) {
      for (const text of [hostile, `omega · ${hostile} task`, `${hostile}${hostile}`]) {
        const sequence = terminalTitleSequence(text);
        const payload = oscPayload(sequence);
        expect(payload, JSON.stringify(text)).not.toContain(ESC);
        expect(sequence.split(ESC).length - 1).toBe(1);
        expect(sequence.split(BEL).length - 1).toBe(1);
        expect(composeTerminalTitle({ label: text, state: "works" })).not.toMatch(UNSAFE);
      }
    }
  });
});

describe("composeTerminalTitle", () => {
  it("reads omega, then omega · label, and with a state its sign and the name", () => {
    expect(composeTerminalTitle({})).toBe("omega");
    expect(composeTerminalTitle({ label: "" })).toBe("omega");
    expect(composeTerminalTitle({ label: "work" })).toBe("omega · work");
    expect(composeTerminalTitle({ label: "work", state: "works" })).toBe("● work");
    expect(composeTerminalTitle({ label: "work", state: "asks" })).toBe("needs you: work");
    expect(composeTerminalTitle({ label: "work", state: "done" })).toBe("✓ work");
    expect(composeTerminalTitle({ label: "work", state: "failed" })).toBe("✗ work");
    expect(composeTerminalTitle({ state: "works" })).toBe("● omega");
    expect(composeTerminalTitle({ label: "work", backgroundAttention: { needsYou: 1, readyToReview: 2, working: 0, waitingOnAgents: 0, failed: 0, landed: 0 } })).toBe(
      "omega · work · 1 needs you · 2 ready to review",
    );
  });

  it("clips a long label", () => {
    const title = composeTerminalTitle({ label: "word ".repeat(40) });
    expect(Array.from(title.slice("omega · ".length)).length).toBe(TERMINAL_TITLE_LABEL_MAX_CHARS);
  });
});

describe("terminalTitleEnabled", () => {
  const tty = (env: NodeJS.ProcessEnv): boolean => terminalTitleEnabled({ isTTY: true, env });
  it("is on for a terminal and off without one", () => {
    expect(tty({ TERM: "xterm-256color" })).toBe(true);
    expect(terminalTitleEnabled({ isTTY: false, env: {} })).toBe(false);
  });
  it("is off in CI, with OMEGA_NO_TERMINAL_TITLE, and on a dumb terminal", () => {
    expect(tty({ CI: "1" })).toBe(false);
    expect(tty({ CI: "true" })).toBe(false);
    expect(tty({ OMEGA_NO_TERMINAL_TITLE: "1" })).toBe(false);
    expect(tty({ OMEGA_NO_TERMINAL_TITLE: "yes" })).toBe(false);
    expect(tty({ TERM: "dumb" })).toBe(false);
  });
  it("treats empty, 0 and false as unset", () => {
    for (const value of ["", "0", "false", "FALSE"]) {
      expect(tty({ CI: value })).toBe(true);
      expect(tty({ OMEGA_NO_TERMINAL_TITLE: value })).toBe(true);
    }
  });
  it("reads only the environment's own variables", () => {
    const inherited = Object.create({
      CI: "1",
      OMEGA_NO_TERMINAL_TITLE: "1",
      TERM: "dumb",
    }) as NodeJS.ProcessEnv;
    expect(tty(inherited)).toBe(true);
  });
});

interface Harness {
  readonly title: TerminalTitle;
  readonly writes: string[];
  readonly titles: () => string[];
  advance(ms: number): void;
}

const open: TerminalTitle[] = [];
afterEach(() => {
  for (const title of open.splice(0)) title.close(() => {});
  vi.useRealTimers();
});

function harness(project = "work"): Harness {
  vi.useFakeTimers();
  let clock = 10_000;
  const writes: string[] = [];
  const title = createTerminalTitle({
    write: (sequence) => {
      writes.push(sequence);
    },
    project,
    now: () => clock,
    setTimer: (callback, ms) => setTimeout(callback, ms),
    clearTimer: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
  });
  open.push(title);
  return {
    title,
    writes,
    titles: () =>
      writes
        .filter((sequence) => sequence.includes(`${ESC}]0;`))
        .map((sequence) => oscPayload(sequence.slice(sequence.indexOf(`${ESC}]0;`)))),
    advance(ms) {
      clock += ms;
      vi.advanceTimersByTime(ms);
    },
  };
}

describe("createTerminalTitle", () => {
  it("saves the terminal's title and opens on the project, then names the first task", () => {
    const h = harness();
    h.title.open();
    expect(h.writes).toEqual([`${TERMINAL_TITLE_PUSH}${ESC}]0;omega · work${BEL}`]);
    h.advance(5_000);
    h.title.noteSubmitted("can you fix the flaky login test?");
    h.advance(200);
    expect(h.titles().at(-1)).toBe("omega · fix the flaky login test");
    // Later messages keep the heading.
    h.advance(5_000);
    h.title.noteSubmitted("also update the docs");
    expect(h.title.current()).toBe("omega · fix the flaky login test");
  });

  it("marks a running turn, writing at most once a second, and clears the mark when idle", () => {
    const h = harness();
    h.title.open();
    h.advance(5_000);
    h.title.noteSubmitted("run the test suite");
    expect(h.writes).toHaveLength(1);
    h.advance(20);
    h.title.noteBusy(true);
    // The name and the sign come together: no title without the sign in between.
    expect(h.titles()).toEqual(["omega · work", "● run the test suite"]);
    h.title.noteBusy(false);
    expect(h.writes).toHaveLength(2); // within a second of the last write
    h.advance(999);
    expect(h.writes).toHaveLength(2);
    h.advance(1);
    expect(h.titles().at(-1)).toBe("omega · run the test suite");
    expect(h.writes).toHaveLength(3);
  });

  it("coalesces a flapping busy flag into the state it ends on", () => {
    const h = harness();
    h.title.open();
    for (let i = 0; i < 20; i += 1) {
      h.title.noteBusy(i % 2 === 0);
      h.advance(50);
    }
    // Ten flips a second for a second: at most one write in that second, and none at all when the flag
    // ends where the title already was.
    h.advance(2_000);
    expect(h.writes).toHaveLength(1);
    h.title.noteBusy(true);
    h.advance(50);
    h.title.noteBusy(false);
    h.title.noteBusy(true);
    h.advance(2_000);
    expect(h.titles()).toEqual(["omega · work", "● work"]);
  });

  it("resets the heading on /new, /reset, /resume and /clear, and ignores other commands and shell lines", () => {
    const h = harness();
    h.title.open();
    for (const reset of ["/new", "/reset", "/resume 01ABC", "/clear", "/CLS", "/clear context"]) {
      h.advance(2_000);
      h.title.noteSubmitted("fix the login page");
      h.title.noteSubmitted("/model gpt");
      h.title.noteSubmitted("!ls -la");
      h.title.noteSubmitted("/clearly");
      expect(h.title.current()).toBe("omega · fix the login page");
      h.title.noteSubmitted(reset);
      expect(h.title.current()).toBe("omega · work");
    }
    h.title.noteSubmitted("!git status");
    expect(h.title.current()).toBe("omega · work");
  });

  it("waits for a message that names something", () => {
    const h = harness();
    h.title.open();
    for (const text of ["hi", "go on", "Continue, please!", "yes", "thanks", "继续"]) {
      h.title.noteSubmitted(text);
      expect(h.title.current()).toBe("omega · work");
    }
    h.title.noteSubmitted("rename the config loader");
    expect(h.title.current()).toBe("omega · rename the config loader");
  });

  it("shows the session's own title over the heading, and the heading again when it is cleared", () => {
    const h = harness();
    h.title.open();
    h.title.noteSubmitted("fix the login page");
    h.title.noteSessionTitle("Release prep");
    expect(h.title.current()).toBe("omega · Release prep");
    h.title.noteSessionTitle(`${ESC}]0;x${BEL}`);
    expect(h.title.current()).toBe("omega · fix the login page");
    h.title.noteSessionTitle(undefined);
    expect(h.title.current()).toBe("omega · fix the login page");
  });

  it("opens on plain omega without a project name", () => {
    const h = harness("");
    h.title.open();
    expect(h.titles()).toEqual(["omega"]);
  });

  it("keeps the name, and says in front of it what the chat does", () => {
    const h = harness();
    h.title.open();
    const after = (step: () => void): string | undefined => {
      h.advance(2_000);
      step();
      h.advance(2_000);
      return h.titles().at(-1);
    };
    expect(after(() => h.title.noteSubmitted("fix the login page"))).toBe("omega · fix the login page");
    expect(after(() => h.title.noteBusy(true))).toBe("● fix the login page");
    expect(after(() => h.title.noteQuestion("a1", true))).toBe("needs you: fix the login page");
    // Two questions wait: the answer to one is not the answer to both.
    expect(after(() => h.title.noteQuestion("a2", true))).toBe("needs you: fix the login page");
    expect(after(() => h.title.noteQuestion("a1", false))).toBe("needs you: fix the login page");
    expect(after(() => h.title.noteQuestion("a2", false))).toBe("● fix the login page");
    expect(after(() => (h.title.noteTurnEnd("done"), h.title.noteBusy(false)))).toBe("✓ fix the login page");
    // A command changes nothing about what is done, and a new name keeps the sign.
    expect(after(() => h.title.noteSubmitted("/status"))).toBe("✓ fix the login page");
    expect(after(() => h.title.noteSessionTitle("Release prep"))).toBe("✓ Release prep");
    // The next message is not done because the one before was.
    expect(after(() => h.title.noteSubmitted("and the docs"))).toBe("omega · Release prep");
    expect(after(() => (h.title.noteTurnEnd("failed"), h.title.noteBusy(false)))).toBe("✗ Release prep");
    expect(after(() => h.title.noteTurnEnd(undefined))).toBe("omega · Release prep");
    h.title.noteTurnEnd("done");
    h.title.noteSessionTitle(undefined);
    expect(after(() => h.title.noteSubmitted("/clear"))).toBe("omega · work");
  });

  it("masks a key in a name that was typed by hand", () => {
    const h = harness();
    h.title.open();
    h.title.noteSessionTitle("deploy with sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789");
    expect(h.title.current()).not.toContain("AbCdEfGhIjKlMnOpQrStUvWxYz");
    expect(h.title.name()).toContain("deploy with");
  });

  it("restores the terminal's title on close and writes nothing after", () => {
    const h = harness();
    h.title.open();
    const restored: string[] = [];
    h.title.close((sequence) => {
      restored.push(sequence);
    });
    expect(restored).toEqual([`${ESC}]0;${BEL}${TERMINAL_TITLE_POP}`]);
    const before = h.writes.length;
    h.title.noteSubmitted("anything");
    h.title.noteBusy(true);
    h.title.noteQuestion("a1", true);
    h.advance(5_000);
    // The closed title still owns the terminal's title: the notifier's hand-back is swallowed, not a blank title.
    expect(chatOwnsTerminalTitle()).toBe(true);
    expect(h.title.isOpen()).toBe(false);
    expect(h.writes).toHaveLength(before);
    h.title.close((sequence) => {
      restored.push(sequence);
    });
    expect(restored).toHaveLength(1);
  });

  it("writes nothing at all when it was never opened", () => {
    const h = harness();
    h.title.noteSubmitted("fix it");
    h.title.noteBusy(true);
    h.advance(5_000);
    const restored: string[] = [];
    h.title.close((sequence) => {
      restored.push(sequence);
    });
    expect(h.writes).toEqual([]);
    expect(restored).toEqual([]);
  });

  it("survives a terminal that throws on write", () => {
    const title = createTerminalTitle({
      write: () => {
        throw new Error("EIO");
      },
    });
    open.push(title);
    expect(() => {
      title.open();
      title.noteSubmitted("fix it");
      title.close();
    }).not.toThrow();
  });
});

describe("notify.ts and the chat's title", () => {
  const DONE = { message: "done", title: "✶ Omega — done", bell: false } as const;

  // A fresh module graph re-evaluates notify.ts with everything the title module imports (the
  // redactor and its config): 3-4.5 s on a busy 16-core host, so the 5 s default timed out.
  it("behaves as before when no chat owns the title", async () => {
    vi.resetModules();
    const fresh = await import("./notify.js");
    const spy: string[] = [];
    fresh.resetTerminalTitle((sequence) => {
      spy.push(sequence);
    });
    fresh.notifyTerminal(DONE, (sequence) => {
      spy.push(sequence);
    });
    expect(spy[0]).toBe(`${ESC}]0;${BEL}`);
    expect(spy[1]).toContain(`${ESC}]0;✶ Omega — done${BEL}`);
  }, 60_000);

  it("while the chat runs, a notification leaves the title alone and names the same chat", () => {
    const h = harness();
    h.title.open();
    h.title.noteSubmitted("fix the login page");
    const before = h.writes.length;
    const out: string[] = [];
    const write = (sequence: string): void => {
      out.push(sequence);
    };
    notifyTerminal({ ...DONE, message: "Omega needs approval: npm test", bell: true }, write);
    resetTerminalTitle(write);
    expect(out).toEqual([`${ESC}]9;fix the login page · Omega needs approval: npm test${BEL}${BEL}`]);
    expect(h.writes).toHaveLength(before);
  });

  it("after the exit restore, a late notification writes no title and no blank reset", () => {
    const h = harness();
    h.title.open();
    h.title.close(() => {});
    const late: string[] = [];
    notifyTerminal({ ...DONE, title: "● Omega — action required" }, (sequence) => {
      late.push(sequence);
    });
    resetTerminalTitle((sequence) => {
      late.push(sequence);
    });
    expect(late).toHaveLength(1);
    expect(late[0]).not.toContain(`${ESC}]0;`);
    expect(late[0]).toContain(`${ESC}]9;done`);
  });

  it("with titles off, notifications write no title and no blank reset", () => {
    silenceTerminalTitle();
    const out: string[] = [];
    notifyTerminal(DONE, (sequence) => {
      out.push(sequence);
    });
    resetTerminalTitle((sequence) => {
      out.push(sequence);
    });
    expect(out).toHaveLength(1);
    expect(out[0]).not.toContain(`${ESC}]0;`);
    // A chat that opens a title later in the process owns it again.
    const h = harness();
    h.title.open();
    expect(chatNameOfTitle()).toBe("work");
    expect(h.titles().at(-1)).toBe("omega · work");
  });
});

describe("attachTerminalTitle", () => {
  function fakeController(): {
    controller: ChatTuiController;
    submitted: string[];
    dispatched: string[];
    handlers: () => TuiEventHandlers;
    setSessionTitle(value: string | undefined): void;
  } {
    const submitted: string[] = [];
    const dispatched: string[] = [];
    let captured: TuiEventHandlers | undefined;
    let sessionTitle: string | undefined;
    const controller = {
      start(handlers: TuiEventHandlers) {
        captured = handlers;
      },
      submit(text: string) {
        submitted.push(text);
      },
      dispatchSlash(line: string) {
        dispatched.push(line);
      },
      interrupt() {},
      resolveApproval() {},
      stop() {},
      sessionTitle: () => sessionTitle,
      noteViewCleared() {
        dispatched.push("(view cleared)");
      },
    } as unknown as ChatTuiController;
    return {
      controller,
      submitted,
      dispatched,
      handlers: () => {
        if (captured === undefined) throw new Error("not started");
        return captured;
      },
      setSessionTitle: (value) => {
        sessionTitle = value;
      },
    };
  }

  it("follows what the user sends and the status frames, and still forwards everything", async () => {
    const h = harness();
    const fake = fakeController();
    attachTerminalTitle(fake.controller, h.title);
    h.title.open();
    const statuses: Partial<TuiStatus>[] = [];
    await fake.controller.start({
      onStatus: (status) => {
        statuses.push(status);
      },
    } as TuiEventHandlers);
    fake.controller.submit("can you fix the flaky login test?");
    expect(fake.submitted).toEqual(["can you fix the flaky login test?"]);
    expect(h.title.current()).toBe("omega · fix the flaky login test");
    fake.handlers().onStatus({ busy: true });
    expect(statuses).toEqual([{ busy: true }]);
    expect(h.title.current()).toBe("● fix the flaky login test");
    fake.setSessionTitle("Release prep");
    fake.handlers().onStatus({ busy: false });
    expect(h.title.current()).toBe("omega · Release prep");
    fake.setSessionTitle(undefined);
    fake.controller.dispatchSlash?.("/new");
    fake.handlers().onStatus({ turn: 0 });
    expect(fake.dispatched).toEqual(["/new"]);
    expect(h.title.current()).toBe("omega · work");
    // The App clears the view itself and only reports it: the heading starts over, and the controller still hears it.
    fake.controller.submit("add retries to the webhook sender");
    expect(h.title.current()).toBe("omega · add retries to the webhook sender");
    fake.controller.noteViewCleared?.();
    expect(fake.dispatched).toEqual(["/new", "(view cleared)"]);
    expect(h.title.current()).toBe("omega · work");
  });

  it("names a chat that is opened again by its first message, at once", async () => {
    const h = harness();
    const fake = fakeController();
    let chat: { id: string; first?: string } | undefined;
    fake.controller.openChat = () => (chat === undefined ? undefined : { id: chat.id, firstMessage: () => chat?.first });
    attachTerminalTitle(fake.controller, h.title);
    h.title.open();
    await fake.controller.start({ onStatus() {} } as unknown as TuiEventHandlers);
    const frame = (): string => {
      fake.handlers().onStatus({ turn: 1 });
      return h.title.current();
    };
    expect(frame()).toBe("omega · work");
    chat = { id: "a", first: "can you fix the flaky login test?" };
    expect(frame()).toBe("omega · fix the flaky login test");
    // The next message does not rename it.
    fake.controller.submit("and now the weather");
    expect(frame()).toBe("omega · fix the flaky login test");
    // Another chat, by the command or from the list, has its own name, also when its messages come after its id.
    fake.controller.dispatchSlash?.("/resume 2");
    chat = { id: "b" };
    expect(frame()).toBe("omega · work");
    chat = { id: "b", first: "add retries to the webhook sender" };
    expect(frame()).toBe("omega · add retries to the webhook sender");
    // Chosen again it is still the same chat.
    fake.controller.dispatchSlash?.("/resume 1");
    expect(frame()).toBe("omega · add retries to the webhook sender");
    // After the screen was emptied the next message names the tab, and no status frame brings the old name back.
    fake.controller.noteViewCleared?.();
    expect(frame()).toBe("omega · work");
    fake.controller.submit("rename the config loader");
    expect(frame()).toBe("omega · rename the config loader");
    // A new chat has none until something is said, also while the old one is still open for a moment.
    fake.controller.dispatchSlash?.("/new");
    expect(frame()).toBe("omega · work");
    chat = { id: "c" };
    expect(frame()).toBe("omega · work");
    fake.controller.submit("write the release notes");
    chat = { id: "c", first: "write the release notes, with what the program adds to a message" };
    expect(frame()).toBe("omega · write the release notes");
    // A name given by hand wins.
    fake.setSessionTitle("Release prep");
    chat = { id: "d", first: "something else" };
    expect(frame()).toBe("omega · Release prep");
  });

  it("names the chat that a command opened when the command is done, without a status frame", async () => {
    const h = harness();
    const fake = fakeController();
    let first: string | undefined;
    fake.controller.openChat = () => ({ id: first === undefined ? "a" : "b", firstMessage: () => first });
    fake.controller.dispatchSlash = async () => {
      await Promise.resolve();
      first = "add retries to the webhook sender";
    };
    attachTerminalTitle(fake.controller, h.title);
    h.title.open();
    await fake.controller.start({ onStatus() {} } as unknown as TuiEventHandlers);
    await fake.controller.dispatchSlash?.("/resume 2");
    await Promise.resolve();
    expect(h.title.current()).toBe("omega · add retries to the webhook sender");
  });

  it("names what waits for the person, and how a message ended", async () => {
    const h = harness();
    const fake = fakeController();
    const answers: unknown[][] = [];
    fake.controller.resolveApproval = (...answer) => {
      answers.push(answer);
    };
    attachTerminalTitle(fake.controller, h.title);
    h.title.open();
    const seen: string[] = [];
    await fake.controller.start({
      onStatus() {},
      onApproval: (request: TuiApprovalRequest) => seen.push(`asked ${request.id}`),
      onApprovalResolved: (id: string) => seen.push(`gone ${id}`),
      onAccessQuestion: (question: TuiAccessQuestion | undefined) => seen.push(question === undefined ? "connected" : "sign-in ended"),
    } as unknown as TuiEventHandlers);
    fake.controller.submit("fix the login page");
    const app = fake.handlers();
    app.onStatus({ busy: true });
    app.onApproval({ id: "a1" } as TuiApprovalRequest);
    expect(h.title.current()).toBe("needs you: fix the login page");
    fake.controller.resolveApproval("a1", "once", undefined, "and the test");
    expect(answers).toEqual([["a1", "once", undefined, "and the test"]]);
    expect(h.title.current()).toBe("● fix the login page");
    // One that ends without an answer, as when a helper is stopped.
    app.onApproval({ id: "a2" } as TuiApprovalRequest);
    app.onApprovalResolved?.("a2");
    expect(h.title.current()).toBe("● fix the login page");
    app.onAccessQuestion?.({} as TuiAccessQuestion);
    expect(h.title.current()).toBe("needs you: fix the login page");
    app.onAccessQuestion?.(undefined);
    expect(seen).toEqual(["asked a1", "asked a2", "gone a2", "sign-in ended", "connected"]);
    app.onStatus({ busy: false, settledTurn: true, turnEnd: "done" });
    expect(h.title.current()).toBe("✓ fix the login page");
    // The frames of a command say nothing about a message.
    app.onStatus({ busy: true });
    app.onStatus({ busy: false, settledTurn: true });
    expect(h.title.current()).toBe("✓ fix the login page");
    fake.controller.submit("and the docs");
    app.onStatus({ busy: true });
    void fake.controller.interrupt();
    app.onStatus({ busy: false, statusLabel: "interrupted" });
    expect(h.title.current()).toBe("omega · fix the login page");
  });

  it("gives a controller without its own view-clear hook one", () => {
    const h = harness();
    const controller = {
      start() {},
      submit() {},
      interrupt() {},
      resolveApproval() {},
      stop() {},
    } as unknown as ChatTuiController;
    attachTerminalTitle(controller, h.title);
    h.title.open();
    controller.submit("fix the login page");
    expect(h.title.current()).toBe("omega · fix the login page");
    expect(() => controller.noteViewCleared?.()).not.toThrow();
    expect(h.title.current()).toBe("omega · work");
  });

  it("never lets a title failure reach the session", async () => {
    const fake = fakeController();
    const broken = {
      noteSubmitted() {
        throw new Error("boom");
      },
      noteBusy() {
        throw new Error("boom");
      },
      noteSessionTitle() {
        throw new Error("boom");
      },
    } as unknown as TerminalTitle;
    attachTerminalTitle(fake.controller, broken);
    const statuses: Partial<TuiStatus>[] = [];
    await fake.controller.start({
      onStatus: (status) => {
        statuses.push(status);
      },
    } as TuiEventHandlers);
    expect(() => fake.controller.submit("fix it")).not.toThrow();
    expect(() => fake.controller.dispatchSlash?.("/new")).not.toThrow();
    expect(() => fake.controller.noteViewCleared?.()).not.toThrow();
    expect(() => fake.handlers().onStatus({ busy: true })).not.toThrow();
    expect(fake.submitted).toEqual(["fix it"]);
    expect(fake.dispatched).toEqual(["/new", "(view cleared)"]);
    expect(statuses).toEqual([{ busy: true }]);
  });
});
