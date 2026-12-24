import { createElement } from "react";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatApp } from "./App.js";
import { Composer } from "./components/Composer.js";
import { useComposerDraft } from "./composer-draft.js";
import { memoryComposerDraftStore } from "./composer-draft-store.js";
import { SECRET_COMMAND_WAITS } from "./form-command.js";
import {
  cleanup,
  KEY,
  newTerminal,
  open,
  pause,
  removeFolders,
} from "./form-command-view.test-helper.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import { createMockTuiController } from "./mock-controller.js";
import { defaultTuiTheme } from "./theme.js";

vi.hoisted(() => {
  for (const name of ["TMUX", "STY", "ZELLIJ"]) delete process.env[name];
  process.env["TERM"] = "xterm-256color";
});

vi.mock("../reusable-login.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../reusable-login.js")>()),
  detectReusableLogins: () => [],
}));

const boxes = createTrackedInkRenderer();
beforeEach(newTerminal);
afterEach(() => {
  cleanup();
  boxes.cleanup();
});
afterAll(removeFolders);

type View = Awaited<ReturnType<typeof open>>;
const screen = ({ lastFrame }: View): string => (lastFrame() ?? "").replace(/\s+/gu, " ");
const KEPT = "Not sent: what came after the command is below it.";
const KEY_LEFT_OUT = "Something that looks like a key was left out.";
const ENTER_RUNS = "Enter runs the first line.";
/** All in a few turns of the event loop, so that no slow machine puts a pause in between. */
const read = async ({ stdin }: View, pieces: readonly string[]): Promise<void> => {
  for (const piece of pieces) {
    stdin.write(piece);
    await pause(1);
  }
};
const said = (view: View, text: string): Promise<void> =>
  vi.waitFor(() => expect(screen(view)).toContain(`${text} ${ENTER_RUNS}`));

const HALVES = [KEY.slice(0, 12), KEY.slice(12)] as const;

describe.each(["/theme", "/ps", "/model"])(
  "a terminal that does not mark pastes, %s and text at once behind it",
  (command) => {
    it.each<readonly [string, readonly string[]]>([
      ["in one read", [`${command}\rkeep the first and the last word\r`]],
      ["in more reads", [`${command}\r`, "keep the first", " and the last word", "\r"]],
      ["behind a second Enter", [`${command}\r`, "\r", "keep the first and", " the last word\r"]],
      ["typed", [`${command}\r`, ..."keep the first and the last worx", "\x7f", "d", "\r"]],
      [
        "with a marked paste in it",
        [`${command}\r`, "keep the ", "\x1b[200~first and the last word\x1b[201~"],
      ],
    ])("%s: all of it is in the box, and no Enter runs or sends anything", async (_way, pieces) => {
      const view = await open();
      await read(view, pieces);
      await said(view, KEPT);
      expect(view.saved.at(-1)?.trimEnd()).toBe(`${command}\nkeep the first and the last word`);
      expect(screen(view)).toContain("keep the first and the last word");
      expect(view.messages).toEqual([]);
    });
  },
);

describe.each(["/model"])(
  "a terminal that does not mark pastes, %s and something like a key behind it",
  (command) => {
    it.each<readonly [string, readonly string[]]>([
      ["in one read", [`${command}\ruse ${KEY} for this\r`]],
      ["in two reads", [`${command}\ruse ${HALVES[0]}`, `${HALVES[1]} for this\r`]],
      ["typed", [`${command}\r`, ...`use ${KEY} for this`, "\r"]],
    ])("%s: no part of it is shown or saved, and the words stay", async (_way, pieces) => {
      const view = await open();
      await read(view, pieces);
      await said(view, KEY_LEFT_OUT);
      expect(view.saved.at(-1)?.trimEnd()).toBe(`${command}\nuse for this`);
      const seen = view.frames.join("\n") + view.saved.join("\n");
      for (const half of HALVES) expect(seen).not.toContain(half);
      expect(view.messages).toEqual([]);
    });

    it("the rest of a key that comes later takes its first part out of the box", async () => {
      const view = await open();
      await read(view, [`${command}\r`, `use this ${HALVES[0]}`]);
      await said(view, KEPT);
      await read(view, [HALVES[1]]);
      await said(view, KEY_LEFT_OUT);
      expect(view.saved.at(-1)?.trimEnd()).toBe(`${command}\nuse this`);
      expect(view.frames.join("\n") + view.saved.join("\n")).not.toContain(HALVES[1]);
    });
  },
);

describe("a terminal that does not mark pastes, text at once behind a command", () => {
  it.each(["/theme", "/ps", "/model"])(
    "%s: the text is still there when its form was closed, and can be sent",
    async (command) => {
      const view = await open();
      await read(view, [`${command}\r`, "keep the first", " and the last word", "\r"]);
      await said(view, KEPT);
      await pause(150);
      view.stdin.write("\r");
      await vi.waitFor(() => expect(screen(view)).not.toContain(ENTER_RUNS));
      await pause(300);
      expect(view.messages).toEqual([]);
      view.stdin.write("\x1b");
      await vi.waitFor(() => expect(screen(view)).toContain("› keep the first and the last word"));
      await pause(700);
      view.stdin.write("\r");
      await pause(150);
      if (view.messages.length === 0) view.stdin.write("\r");
      await vi.waitFor(() =>
        expect(view.messages.map((text) => text.trim())).toEqual([
          "keep the first and the last word",
        ]),
      );
    },
  );

  it("a second such command in it waits below the first, with its text", async () => {
    const view = await open();
    await read(view, ["/theme\r/ps\r", "then say ", "hello\r"]);
    await said(view, KEPT);
    await vi.waitFor(() =>
      expect(view.saved.at(-1)?.trimEnd()).toBe("/theme\n/ps\nthen say hello"),
    );
    expect(view.messages).toEqual([]);
  });

  it("one word pasted with a command that asks for a secret is not used, and the chat says so", async () => {
    const view = await open();
    await read(view, ["/login\rcorrect-horse\r"]);
    await vi.waitFor(() => expect(screen(view)).toContain(SECRET_COMMAND_WAITS));
    expect(view.frames.join("\n") + view.saved.join("\n")).not.toContain("correct-horse");
  });

  it.each(["/secret DEMO_TOKEN", "/mcp key DEMO_TOKEN"])(
    "%s has no place for text below it until its Enter, however late the text comes",
    async (command) => {
      const view = await open();
      await read(view, [`${command}\rp`]);
      const refused = () =>
        vi.waitFor(() => expect(screen(view)).toContain("Press Enter, then type it again."));
      await refused();
      for (const letter of "assword") {
        await pause(130);
        view.stdin.write(letter);
      }
      await pause(1_300);
      for (const again of ["password", "\x1b[200~password\x1b[201~", "pass word\r"]) {
        view.stdin.write(again);
        await pause(200);
      }
      await refused();
      expect(view.saved.at(-1)).toBe(`${command}\n`);
      expect(view.frames.join("\n") + view.saved.join("\n")).not.toMatch(/TOKEN\s+[│\s]*pa?/u);
      view.stdin.write("\r"); // the command's own Enter
      await vi.waitFor(() => expect(screen(view)).not.toContain("Press Enter, then type"));
      view.stdin.write("password");
      await vi.waitFor(() => expect(screen(view)).toContain("••••••••"));
    },
  );

  describe.each(["/login", "/connect openai"])(
    "%s and a key of which only the first letters came at once",
    (command) => {
      it.each([
        [1, 80],
        [1, 140],
        [3, 80],
        [3, 140],
        [5, 140],
        [9, 80],
        [9, 140],
      ])("%i letters, the others %i ms apart: none of it is shown or saved", async (first, gap) => {
        const view = await open();
        await read(view, [`${command}\r${KEY.slice(0, first)}`]);
        for (const letter of KEY.slice(first)) {
          await pause(gap);
          view.stdin.write(letter);
        }
        await pause(1_300);
        await vi.waitFor(() => expect(screen(view)).toContain(SECRET_COMMAND_WAITS));
        expect(view.saved.at(-1)?.trimEnd()).toBe(command);
        const seen = view.frames.join("\n") + view.saved.join("\n");
        expect(seen).not.toContain(KEY.slice(first, first + 3));
        expect(view.messages).toEqual([]);
      });

      it("text is taken again once the person changes the command", async () => {
        const view = await open();
        await read(view, [`${command}\r${KEY.slice(0, 5)}`]);
        await vi.waitFor(() => expect(screen(view)).toContain(SECRET_COMMAND_WAITS));
        await pause(1_300);
        view.stdin.write("\x15"); // Ctrl-U on the empty line below the command, then on the command
        await pause(50);
        view.stdin.write("\x7f");
        await pause(50);
        view.stdin.write("\x15");
        await vi.waitFor(() => expect(view.saved.at(-1)?.trim()).toBe(""));
        view.stdin.write("hello");
        await vi.waitFor(() => expect(screen(view)).toContain("› hello"));
      });

      it("a sentence that came with the command stays, with what is typed behind it", async () => {
        const view = await open();
        await read(view, [`${command}\rkeep the first`]);
        await said(view, KEPT);
        for (const letter of " and last") {
          await pause(80);
          view.stdin.write(letter);
        }
        await vi.waitFor(() =>
          expect(view.saved.at(-1)?.trimEnd()).toBe(`${command}\nkeep the first and last`),
        );
      });
    },
  );

  it("a key typed slowly is left out from its first letter, and the chat says so", async () => {
    const view = await open();
    await read(view, ["/setup\rs"]);
    for (const letter of KEY.slice(1)) {
      view.stdin.write(letter);
      await pause(130);
    }
    await vi.waitFor(() => expect(screen(view)).toContain(SECRET_COMMAND_WAITS));
    expect(view.saved.at(-1)).toBe("/setup\n");
    expect(view.messages).toEqual([]);
  });

  it("more lines of the paste that come later stay too", async () => {
    const view = await open();
    await read(view, ["/theme\r", "line one\r"]);
    await said(view, KEPT);
    await pause(120);
    await read(view, ["line two\r"]);
    await vi.waitFor(() => expect(view.saved.at(-1)?.trimEnd()).toBe("/theme\nline one\nline two"));
    expect(view.messages).toEqual([]);
  });

  it("an arrow key puts it into the box at once", async () => {
    const view = await open();
    await read(view, ["/theme\r", "abc", "\x1b[D", "X"]);
    await vi.waitFor(() => expect(view.saved.at(-1)).toBe("/theme\nabXc"));
  });

  it("what is written after the command was cleared has nothing to do with it", async () => {
    const view = await open();
    await read(view, ["/model\r", "keep the first\r"]);
    await said(view, KEPT);
    await read(view, ["\x03", `/theme\ruse ${KEY} for this\r`]);
    await vi.waitFor(() =>
      expect(view.saved.at(-1)?.trimEnd()).toBe(`/theme\nuse ${KEY} for this`),
    );
  });

  it("Ctrl-C clears it with the command", async () => {
    const view = await open();
    await read(view, ["/theme\r", "keep the first", "\x03"]);
    await pause(300);
    expect(screen(view)).toContain("draft cleared");
    expect(screen(view)).not.toContain("keep the first");
    view.stdin.write("a message");
    await pause(150);
    view.stdin.write("\r");
    await vi.waitFor(() => expect(view.messages).toEqual(["a message"]));
  });
});

describe("a terminal that does not mark pastes, a command that asks for a key", () => {
  const chat = async () => {
    const stored: string[] = [];
    const saved: string[] = [];
    const base = createMockTuiController({ schedule: (run) => run() });
    const draft = memoryComposerDraftStore();
    const view = boxes.render(
      createElement(ChatApp, {
        controller: { ...base, storeMcpSecret: (name, value) => stored.push(`${name}=${value}`) },
        initialStatus: {
          model: "claude-opus-4-8",
          sandbox: true,
          turn: 0,
          inputTokens: 0,
          outputTokens: 0,
          costUsd: 0,
          costPriced: true,
          bgTasks: 0,
          busy: false,
          statusLabel: "ready",
        },
        columns: 110,
        composerDraftStore: {
          ...draft,
          save: (...args: Parameters<typeof draft.save>) => {
            saved.push(args[1].text);
            draft.save(...args);
          },
        },
      }),
    );
    await vi.waitFor(() => expect(view.lastFrame() ?? "").toContain("type a task"));
    return { ...view, stored, saved };
  };

  it.each([1, 30, 60, 90])(
    "/mcp key: a key begun %d ms after the Enter is saved whole, and is nowhere else",
    async (gap) => {
      const view = await chat();
      view.stdin.write("/mcp key DEMO_TOKEN\r");
      await pause(gap);
      for (const letter of KEY) {
        view.stdin.write(letter);
        await pause(5);
      }
      await pause(150);
      view.stdin.write("\r");
      await vi.waitFor(() => expect(view.stored).toEqual([`DEMO_TOKEN=${KEY}`]));
      const seen = view.frames.join("\n") + view.saved.join("\n");
      for (const half of HALVES) expect(seen).not.toContain(half);
    },
  );

  it.each([
    "/login",
    "/secret DEMO_TOKEN",
    "/mcp key DEMO_TOKEN",
    "/provider add openai",
    "/setup",
    "/connect openai",
    "/connect github",
    "/model groq",
  ])("%s runs at its own Enter", async (command) => {
    const view = await open();
    view.stdin.write(`${command}\r`);
    await pause(5);
    view.stdin.write("s");
    await vi.waitFor(() => expect(screen(view)).not.toContain(`› ${command}`));
    expect(screen(view)).not.toContain(ENTER_RUNS);
  });

  it.each(["/login", "/secret DEMO_TOKEN", "/mcp key DEMO_TOKEN"])(
    "a pasted message with the line %s in it stays whole, but for a key",
    async (command) => {
      const view = await open();
      await read(view, [
        `first line\r${command}\rlast\r`,
        `words ${HALVES[0]}`,
        `${HALVES[1]} of it\r`,
      ]);
      await vi.waitFor(() =>
        expect(view.saved.at(-1)?.trimEnd()).toBe(`first line\n${command}\nlast\nwords of it`),
      );
      expect(screen(view)).toContain("Enter sends them.");
      for (const half of HALVES) expect(view.frames.join("\n")).not.toContain(half);
      expect(view.messages).toEqual([]);
    },
  );
});

describe("the message box is replaced while the text behind a command is still being read", () => {
  function Boxes({ screen, onDraft }: { screen: string; onDraft: (text: string) => void }) {
    const draft = useComposerDraft({ subscribeToPaint: false });
    return createElement(Composer, {
      key: screen,
      theme: defaultTuiTheme,
      draftStore: draft,
      uncontrolledDraft: true,
      value: "",
      onChange: (text: string) => {
        draft.edit(text);
        onDraft(text);
      },
      onSubmit: () => undefined,
      busy: false,
      columns: 100,
      placeholder: "",
    });
  }

  it.each([
    [
      "the rest of the text",
      ["keep the first and"],
      [" the last word"],
      "keep the first and the last word",
    ],
    ["the rest of a key", [`use ${HALVES[0]}`], [`${HALVES[1]} for this`], "use for this"],
  ])("%s goes on in the new box", async (_name, before, after, left) => {
    const drafts: string[] = [];
    const box = (screen: string) =>
      createElement(Boxes, { screen, onDraft: (text: string) => drafts.push(text) });
    const { stdin, rerender, frames } = boxes.render(box("start"));
    await pause(20);
    for (const piece of ["/model\r", ...before]) stdin.write(piece);
    rerender(box("app"));
    await pause(10);
    for (const piece of after) stdin.write(piece);
    await vi.waitFor(() => expect(drafts.at(-1)).toBe(`/model\n${left}`));
    for (const half of HALVES) expect(frames.join("\n") + drafts.join("\n")).not.toContain(half);
  });
});
