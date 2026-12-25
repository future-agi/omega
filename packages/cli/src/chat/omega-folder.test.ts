import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  SandboxProtectedPathMutationError,
  type LocalSandbox,
  type ToolApprovalRequest,
} from "@omega/core";
import { makeChatApproveTool } from "./approval-gate.js";
import { describeApprovalFactor } from "./approval-risk-gloss.js";
import { asBuiltInCall } from "./built-in-request.test-helper.js";
import { askingAsLane } from "./lane-approval-origin.js";
import { chatCanWriteOmegaFolder, OMEGA_FOLDER_LINE, sandboxCanWrite } from "./omega-folder.js";
import { createReadRootSandbox } from "./read-root-sandbox.js";
import type { ChatCommandIo, ChatConfirmRequest } from "./types.js";

let home = "";
let own = "";
let project = "";
beforeEach(() => {
  home = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omega-folder-")));
  own = path.join(home, ".omega");
  project = path.join(home, "project");
  mkdirSync(own);
  mkdirSync(project);
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

/** What a macOS report says when these paths are protected. */
const seatbelt = (...statePaths: string[]): Shell => ({
  mechanism: "macos-seatbelt",
  kernelRules: { secretPaths: [], toolchainConfigPaths: [], statePaths, readOnlyPaths: [] },
});

interface Shell {
  readonly writableRoots?: readonly string[];
  readonly writeConfinement?: string;
  readonly mechanism?: string;
  readonly kernelRules?: Record<
    "secretPaths" | "toolchainConfigPaths" | "statePaths" | "readOnlyPaths",
    readonly string[]
  >;
  readonly mountNamespace?: {
    readonly enforced: boolean;
    readonly readOnlyPaths?: readonly string[];
    readonly hiddenPaths?: readonly string[];
  };
}

function sandboxAt(root: string, shell: Shell = {}): LocalSandbox {
  const sandbox = {
    root,
    describeShellWrites: () => sandbox.describeConfinement().shell,
    describeConfinement: () => ({
      shell: {
        writeConfinement: "enforced",
        mechanism: "linux-landlock",
        writableRoots: [root],
        ...shell,
        ...(shell.mountNamespace === undefined
          ? {}
          : { mountNamespace: { readOnlyPaths: [], hiddenPaths: [], ...shell.mountNamespace } }),
      },
    }),
  };
  return sandbox as unknown as LocalSandbox;
}

function terminal(command: string, args: string[]): ToolApprovalRequest {
  return asBuiltInCall({
    id: "approval-terminal_exec",
    toolName: "terminal_exec" as ToolApprovalRequest["toolName"],
    callId: "call-terminal_exec",
    arguments: { command, args },
    reason: "test approval",
  });
}

describe("whether a command can write to Omega's own folder", () => {
  const answer = (sandbox: LocalSandbox, folder = own): boolean =>
    sandboxCanWrite(sandbox, [folder]);

  it("is no for a confined project, and for a home folder whose .omega is protected", () => {
    expect(answer(sandboxAt(project))).toBe(false);
    expect(answer(sandboxAt(project), path.join(home, "data"))).toBe(false);
    expect(
      answer(sandboxAt(home, { mountNamespace: { enforced: true, readOnlyPaths: [own] } })),
    ).toBe(false);
    expect(
      answer(sandboxAt(home, { mountNamespace: { enforced: true, hiddenPaths: [own] } })),
    ).toBe(false);
    expect(answer(sandboxAt(home, seatbelt(own)))).toBe(false);
  });

  it("is yes without confinement, whatever the workspace", () => {
    expect(answer(sandboxAt(project, { writeConfinement: "unenforced" }))).toBe(true);
    expect(
      answer(
        sandboxAt(project, {
          writeConfinement: "unenforced",
          mechanism: "none",
          writableRoots: [],
        }),
      ),
    ).toBe(true);
    expect(chatCanWriteOmegaFolder(project, { env: { HOME: home }, confineShell: "off" })).toBe(
      true,
    );
    expect(
      chatCanWriteOmegaFolder(project, { env: { HOME: home }, containerFullAccess: true }),
    ).toBe(true);
  });

  it("is yes for a home folder whose .omega the report does not call protected", () => {
    expect(answer(sandboxAt(home))).toBe(true);
    expect(
      answer(sandboxAt(home, { mountNamespace: { enforced: false, readOnlyPaths: [own] } })),
    ).toBe(true);
    expect(answer(sandboxAt(home, { mountNamespace: { enforced: true } }))).toBe(true);
    expect(answer(sandboxAt(home, seatbelt()))).toBe(true);
    expect(answer(sandboxAt(project, { writableRoots: [project, home] }))).toBe(true);
  });

  it("is yes when the workspace is Omega's own folder, lies in it, or holds it further down", () => {
    const data = path.join(home, "deep", "data");
    mkdirSync(data, { recursive: true });
    const held: Shell = { mountNamespace: { enforced: true, readOnlyPaths: [own, data] } };
    expect(answer(sandboxAt(own, held))).toBe(true);
    expect(answer(sandboxAt(path.join(own, "skills"), held))).toBe(true);
    expect(answer(sandboxAt(data, held), data)).toBe(true);
    expect(answer(sandboxAt(home, held), data)).toBe(true);
  });

  it("reads links as the folders they lead to", () => {
    const linkedHome = path.join(home, "linked-home");
    symlinkSync(home, linkedHome);
    expect(answer(sandboxAt(home), path.join(linkedHome, ".omega"))).toBe(true);
    const second = path.join(home, "second");
    mkdirSync(second);
    symlinkSync(own, path.join(second, ".omega"));
    expect(answer(sandboxAt(second, seatbelt(own)), path.join(second, ".omega"))).toBe(true);
  });

  it("counts both ~/.omega and the folder OMEGA_HOME names", () => {
    const data = path.join(home, "data");
    mkdirSync(data);
    expect(chatCanWriteOmegaFolder(data, { env: { HOME: home, OMEGA_HOME: data } })).toBe(true);
    expect(chatCanWriteOmegaFolder(own, { env: { HOME: home, OMEGA_HOME: data } })).toBe(true);
  });

  it("is yes when a report cannot be read", () => {
    const fails = () => {
      throw new Error("probe failed");
    };
    const failing = (root: string, report: string) =>
      ({ ...sandboxAt(root), [report]: fails }) as unknown as LocalSandbox;
    expect(answer(failing(project, "describeShellWrites"))).toBe(true);
    expect(answer(failing(home, "describeConfinement"))).toBe(true);
  });

  it("looks at the mount namespace only for a folder in a writable root", () => {
    const looks = (root: string, shell?: Shell): [boolean, number] => {
      const sandbox = sandboxAt(root, shell);
      const writes = sandbox.describeConfinement().shell;
      const describeConfinement = vi.spyOn(sandbox, "describeConfinement");
      sandbox.describeShellWrites = () => writes;
      return [answer(sandbox), describeConfinement.mock.calls.length];
    };
    expect(looks(project)).toEqual([false, 0]);
    expect(looks(project, { writeConfinement: "unenforced" })).toEqual([true, 0]);
    expect(looks(path.join(own, "skills"))).toEqual([true, 0]);
    expect(looks(home, { mountNamespace: { enforced: true, readOnlyPaths: [own] } })).toEqual([
      false,
      1,
    ]);
  });
});

describe("the question before a command", () => {
  const ask = async (
    sandbox: LocalSandbox,
    request: ToolApprovalRequest,
    options: {
      env?: NodeJS.ProcessEnv;
      answers?: boolean;
      prefixes?: string[];
      trusted?: boolean;
      mode?: "default" | "full-access";
    } = {},
  ) => {
    const cards: ChatConfirmRequest[] = [];
    const decision = await makeChatApproveTool(
      {
        env: { HOME: home, ...options.env },
        ...(options.answers === false
          ? {}
          : {
              confirm: async (card: ChatConfirmRequest) => {
                cards.push(card);
                return false;
              },
            }),
      },
      false,
      sandbox,
      false,
      () => options.prefixes ?? [],
      undefined,
      () => {},
      () => options.mode ?? "default",
      undefined,
      () => options.trusted ?? true,
    )(request);
    return { cards, decision };
  };

  it("says that the command can change Omega's settings where the workspace holds them", async () => {
    const risky = terminal("chmod", ["777", "perm.txt"]);
    expect((await ask(sandboxAt(home), risky)).cards[0]?.detail).toBe(OMEGA_FOLDER_LINE);
    expect((await ask(sandboxAt(home, seatbelt(own)), risky)).cards[0]?.detail).toBeUndefined();
    expect(
      (await ask(sandboxAt(project, { writeConfinement: "unenforced" }), risky)).cards[0]?.detail,
    ).toBeUndefined();
    const elsewhere = mkdtempSync(path.join(os.tmpdir(), "omega-folder-elsewhere-"));
    try {
      expect(
        (await ask(sandboxAt(home), risky, { env: { OMEGA_HOME: elsewhere } })).cards[0]?.detail,
      ).toBeUndefined();
    } finally {
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  it("asks nothing new in a home folder", async () => {
    const { cards, decision } = await ask(sandboxAt(home), terminal("cat", ["hello.txt"]));
    expect(decision.approved).toBe(true);
    expect(cards).toEqual([]);
    expect(
      (await ask(sandboxAt(home), terminal("chmod", ["777", "perm.txt"]))).cards[0]
        ?.onApprovalScope,
    ).toBeTypeOf("function");
  });

  it("asks every time in Omega's own folder, and remembers no answer", async () => {
    const data = path.join(home, "data");
    mkdirSync(data);
    const env = { OMEGA_HOME: data };
    const low = await ask(sandboxAt(data), terminal("cat", ["config.json"]), { env });
    expect(low.decision.approved).toBe(false);
    expect(low.cards).toHaveLength(1);
    expect(low.cards[0]).toMatchObject({
      detail: OMEGA_FOLDER_LINE,
      factor: "omega_folder",
      grants: [],
    });
    expect(low.cards[0]?.onApprovalScope).toBeUndefined();
    expect(describeApprovalFactor("omega_folder")).toContain("every command asks");
    const remembered = await ask(sandboxAt(data), terminal("chmod", ["777", "perm.txt"]), {
      env,
      prefixes: ["chmod 777"],
    });
    expect(remembered.decision.approved).toBe(false);
    expect(remembered.cards).toHaveLength(1);
  });

  /** A sandbox that protects these paths one by one, as far as they exist, as the Linux mount namespace does. */
  const holding = (root: string, ...held: string[]): LocalSandbox => {
    const describeConfinement = () => {
      const readOnlyPaths = held.filter((entry) => existsSync(entry));
      return sandboxAt(root, {
        mountNamespace: { enforced: true, readOnlyPaths },
      }).describeConfinement();
    };
    return { ...sandboxAt(root), describeConfinement } as unknown as LocalSandbox;
  };
  const cat = terminal("cat", ["hello.txt"]);
  const outside = (): string => {
    const folder = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omega-folder-outside-")));
    elsewhere.push(folder);
    return folder;
  };
  const elsewhere: string[] = [];
  afterEach(() => {
    for (const folder of elsewhere.splice(0)) rmSync(folder, { recursive: true, force: true });
  });
  const linkTo = (target: string): string => {
    rmSync(own, { recursive: true });
    symlinkSync(target, own, "junction");
    return target;
  };

  it.each<[string, () => { held: string; env?: NodeJS.ProcessEnv }]>([
    [
      "~/.omega is a link to a folder in the workspace",
      () => {
        mkdirSync(path.join(home, "dot"));
        return { held: linkTo(path.join(home, "dot")) };
      },
    ],
    ["~/.omega is a link to a folder outside it", () => ({ held: linkTo(outside()) })],
    [
      "a link leads to the folder that holds OMEGA_HOME",
      () => {
        const held = path.join(outside(), "omega");
        mkdirSync(held);
        symlinkSync(path.dirname(held), path.join(home, "cfg"), "junction");
        return { held, env: { OMEGA_HOME: path.join(home, "cfg", "omega") } };
      },
    ],
  ])("asks every time where %s", async (_name, prepare) => {
    const { held, env = {} } = prepare();
    const asked = await ask(holding(home, held), cat, { env, prefixes: ["cat"] });
    expect(asked.cards).toHaveLength(1);
    expect(asked.cards[0]).toMatchObject({
      detail: OMEGA_FOLDER_LINE,
      factor: "omega_folder",
      grants: [],
    });
    expect(asked.cards[0]?.onApprovalScope).toBeUndefined();
    // Nobody to ask, and full access: as before. So is a host that protects no single path.
    for (const options of [{ answers: false }, { mode: "full-access" as const }]) {
      const { cards, decision } = await ask(holding(home, held), cat, { env, ...options });
      expect([cards.length, decision.approved]).toEqual([0, true]);
    }
    expect((await ask(sandboxAt(home), cat, { env })).cards).toEqual([]);
  });

  it.skipIf(process.platform === "win32")(
    "asks every time where a file or folder of Omega's is a link into the workspace",
    async () => {
      const dots = path.join(home, "dots");
      mkdirSync(path.join(dots, "omega"), { recursive: true });
      const config = path.join(own, "config.json");
      const kept = path.join(dots, "omega", "config.json");
      writeFileSync(kept, "{}");
      // The file, a link to a link to it, a file that is not there yet, and a folder.
      symlinkSync(kept, path.join(dots, "current"));
      mkdirSync(path.join(dots, "skills"));
      for (const [name, target] of [
        ["config.json", kept],
        ["config.json", path.join(dots, "current")],
        ["config.json", path.join(dots, "omega", "later.json")],
        ["skills", path.join(dots, "skills")],
        ["other.json", kept],
      ] as const) {
        const link = path.join(own, name);
        symlinkSync(target, link);
        for (const root of [dots, home]) {
          const sandbox = holding(root, own);
          const asked = await ask(sandbox, cat, { prefixes: ["cat"] });
          expect(asked.cards, target).toHaveLength(1);
          expect(asked.cards[0]).toMatchObject({ detail: OMEGA_FOLDER_LINE, grants: [] });
          for (const options of [{ answers: false }, { mode: "full-access" as const }]) {
            const { cards, decision } = await ask(sandbox, cat, options);
            expect([cards.length, decision.approved]).toEqual([0, true]);
          }
        }
        expect((await ask(holding(project), cat)).cards).toEqual([]);
        rmSync(link);
      }
      const away = path.join(outside(), "config.json");
      // The file is outside, and a link in the workspace leads to it.
      writeFileSync(away, "{}");
      symlinkSync(away, path.join(dots, "away"));
      symlinkSync(path.join(dots, "away"), config);
      for (const root of [dots, home])
        expect((await ask(holding(root, own), cat)).cards, root).toHaveLength(1);
      rmSync(config);
      // A link to a file outside the workspace, or to one that the sandbox protects.
      const held = path.join(home, "omega.json");
      for (const target of [away, held]) {
        writeFileSync(target, "{}");
        symlinkSync(target, config);
        expect((await ask(holding(home, own, held), cat)).cards, target).toEqual([]);
        rmSync(config);
      }
    },
  );

  it("asks nothing where the sandbox protects the folder, or the workspace does not hold it", async () => {
    expect((await ask(holding(home, own), cat)).cards).toEqual([]);
    expect((await ask(sandboxAt(home, seatbelt(own)), cat)).cards).toEqual([]);
    // Further down: the folders above a hidden path are held in place, and those above a read-only one are not.
    const deep = path.join(home, "cfg", "omega");
    mkdirSync(deep, { recursive: true });
    for (const [paths, asked] of [
      [{ hiddenPaths: [deep] }, 0],
      [{ readOnlyPaths: [deep] }, 1],
    ] as const) {
      const sandbox = sandboxAt(home, { mountNamespace: { enforced: true, ...paths } });
      const { cards } = await ask(sandbox, cat, { env: { OMEGA_HOME: deep } });
      expect(cards).toHaveLength(asked);
    }
    expect((await ask(holding(project), cat)).cards).toEqual([]);
    const env = { OMEGA_HOME: outside() };
    expect((await ask(holding(home), cat, { env })).cards).toEqual([]);
    const risky = terminal("chmod", ["777", "perm.txt"]);
    expect((await ask(holding(home), risky, { env })).cards[0]?.detail).toBeUndefined();
  });

  it("makes a missing ~/.omega first, so that it is protected and nothing is asked", async () => {
    rmSync(own, { recursive: true });
    for (const options of [{ answers: false }, { mode: "full-access" as const }]) {
      expect((await ask(holding(home, own), cat, options)).decision.approved).toBe(true);
      expect(existsSync(own)).toBe(false);
    }
    expect((await ask(holding(home, own), cat)).cards).toEqual([]);
    expect(existsSync(own)).toBe(true);
  });

  it("changes nothing in Omega's own folder where nobody can answer", async () => {
    const data = path.join(home, "data");
    mkdirSync(data);
    const options = { env: { OMEGA_HOME: data }, answers: false, prefixes: ["chmod 777"] };
    expect(
      (await ask(sandboxAt(data), terminal("cat", ["config.json"]), options)).decision.approved,
    ).toBe(true);
    expect(
      (await ask(sandboxAt(data), terminal("chmod", ["777", "perm.txt"]), options)).decision
        .approved,
    ).toBe(true);
    // A background lane that cannot ask, while the chat it belongs to can.
    const lane = {
      io: {},
      isTty: false,
      confirm: (confirm: NonNullable<ChatCommandIo["confirm"]>) => confirm,
      commandPrefixes: new Set<string>(),
      orchestration: { approved: false },
      grants: new WeakSet<() => void>(),
    };
    const inLane = await askingAsLane(lane, () =>
      ask(sandboxAt(data), terminal("cat", ["config.json"]), { env: options.env }),
    );
    expect(inLane.decision.approved).toBe(true);
    expect(inLane.cards).toEqual([]);
  });
});

describe("the question before a file is written", () => {
  const edit = async (
    root: string,
    omegaHome: string,
    toolName: string,
    args: Record<string, string>,
    mode: "default" | "auto-edit" = "default",
    canAnswer = true,
    sandbox = { root, readFile: async () => "old" } as unknown as LocalSandbox,
  ) => {
    const cards: ChatConfirmRequest[] = [];
    const request = asBuiltInCall({
      id: "a",
      toolName: toolName as ToolApprovalRequest["toolName"],
      callId: "c",
      arguments: args,
      reason: "test approval",
      ...(toolName === "file_move" ? { annotations: { destructive: true } } : {}),
    });
    const decision = await makeChatApproveTool(
      {
        env: { HOME: home, OMEGA_HOME: omegaHome },
        ...(canAnswer
          ? {
              confirm: async (card: ChatConfirmRequest) => {
                cards.push(card);
                return false;
              },
            }
          : {}),
      },
      canAnswer,
      sandbox,
      false,
      () => [],
      undefined,
      undefined,
      () => mode,
      undefined,
      () => true,
    )(request);
    return { cards, decision };
  };
  const calls = (folder: string): [string, Record<string, string>][] => [
    ["file_write", { path: path.join(folder, "config.json"), content: "new" }],
    ["edit_file", { path: path.join(folder, "connect.json"), oldString: "old", newString: "new" }],
  ];

  it("asks each time in Omega's own folder, and offers no answer for the session", async () => {
    const data = path.join(home, "data");
    mkdirSync(data);
    for (const mode of ["default", "auto-edit"] as const) {
      // The folder as the workspace, and the folder added to another workspace.
      for (const [root, folder] of [
        [data, "."],
        [project, data],
      ] as const) {
        for (const [tool, args] of calls(folder)) {
          const { cards, decision } = await edit(root, data, tool, args, mode);
          expect(decision.approved).toBe(false);
          expect(cards.map(({ grants }) => grants)).toEqual([[]]);
        }
      }
    }
    const move = await edit(data, data, "file_move", { from: "a.json", to: "config.json" });
    expect(move.cards).toHaveLength(1);
    expect(move.cards[0]?.onApprovalScope).toBeUndefined();
  });

  it.skipIf(process.platform === "win32")(
    "asks each time for a file that one of Omega's is a link to",
    async () => {
      const dots = path.join(home, "dots");
      mkdirSync(path.join(dots, "skills", "one"), { recursive: true });
      writeFileSync(path.join(dots, "config.json"), "{}");
      symlinkSync(path.join(dots, "config.json"), path.join(own, "config.json"));
      symlinkSync(path.join(dots, "skills"), path.join(own, "skills"));
      symlinkSync(path.join(dots, "config.json"), path.join(dots, "other-name"));
      for (const mode of ["default", "auto-edit"] as const) {
        for (const file of ["config.json", "other-name", "skills/one/SKILL.md"]) {
          const args = { path: file, content: "new" };
          const { cards, decision } = await edit(dots, own, "file_write", args, mode);
          expect(decision.approved, file).toBe(false);
          expect(
            cards.map(({ grants }) => grants),
            file,
          ).toEqual([[]]);
          expect((await edit(dots, own, "file_write", args, mode, false)).cards).toEqual([]);
        }
        const others = [
          [dots, "connect.json"],
          [path.join(dots, "skills", "one"), "SKILL.md"],
        ] as const;
        for (const [root, file] of others) {
          const { cards } = await edit(
            root,
            own,
            "file_write",
            { path: file, content: "new" },
            mode,
          );
          expect(
            cards.map(({ grants }) => grants),
            file,
          ).toEqual(mode === "default" ? [["session"]] : []);
        }
      }
    },
  );

  it("keeps the answer for the session, and auto-edit, for other files", async () => {
    const data = path.join(home, "data");
    const copy = path.join(data, "copies", "one");
    mkdirSync(copy, { recursive: true });
    for (const root of [home, project, copy]) {
      for (const [tool, args] of calls(".")) {
        expect((await edit(root, data, tool, args)).cards.map(({ grants }) => grants)).toEqual([
          ["session"],
        ]);
        expect((await edit(root, data, tool, args, "auto-edit")).decision.approved).toBe(true);
      }
    }
  });

  it("does not ask in auto-edit where the sandbox refuses the edit anyway", async () => {
    for (const [root, omegaHome, folder] of [
      [home, own, ".omega"],
      [home, path.join(home, "cfg/omega"), "cfg/omega"],
    ] as const) {
      vi.stubEnv("HOME", home);
      vi.stubEnv("OMEGA_HOME", omegaHome);
      mkdirSync(omegaHome, { recursive: true });
      const sandbox = createReadRootSandbox({ primaryRoot: root });
      try {
        for (const [tool, args] of calls(folder)) {
          const { cards } = await edit(root, omegaHome, tool, args, "auto-edit", true, sandbox);
          expect(cards).toEqual([]);
          await expect(sandbox.writeFile(args["path"]!, "new")).rejects.toThrow("protected path");
        }
      } finally {
        await sandbox.dispose();
        vi.unstubAllEnvs();
      }
    }
  });

  it("asks in auto-edit whatever the file is called", async () => {
    const data = path.join(home, "data");
    mkdirSync(data);
    vi.stubEnv("HOME", home);
    vi.stubEnv("OMEGA_HOME", data);
    const sandbox = createReadRootSandbox({ primaryRoot: data });
    try {
      for (const folder of [
        "plain",
        "Sandbox anti-leak policy forbids",
        "Sandbox anti-leak policy forbids read of protected path: x",
      ]) {
        const args = { path: `skills/${folder}/SKILL.md`, content: "new" };
        const asked = await edit(data, data, "file_write", args, "auto-edit", true, sandbox);
        expect(asked.cards, folder).toHaveLength(1);
        expect(asked.decision.approved, folder).toBe(false);
      }
    } finally {
      await sandbox.dispose();
      vi.unstubAllEnvs();
    }
  });

  it("changes nothing where nobody can answer", async () => {
    const data = path.join(home, "data");
    mkdirSync(data);
    for (const [tool, args] of calls(".")) {
      expect((await edit(data, data, tool, args, "auto-edit", false)).decision.approved).toBe(true);
      expect((await edit(data, data, tool, args, "default", false)).decision.approved).toBe(false);
    }
  });
});

describe.skipIf(process.platform === "win32")(
  "the report after a command in Omega's own folder",
  () => {
    it("names the changed settings, and nothing for another file or a read", async () => {
      const data = path.join(home, "data");
      mkdirSync(path.join(data, "skills"), { recursive: true });
      writeFileSync(path.join(data, "config.json"), "{}");
      const sandbox = createReadRootSandbox({
        primaryRoot: data,
        policyOptions: { env: { ...process.env, HOME: home, OMEGA_HOME: data } },
      });
      const write = (file: string) =>
        sandbox.run({
          command: process.execPath,
          args: ["-e", `require("fs").writeFileSync(${JSON.stringify(file)}, "[1]")`],
        });
      try {
        expect((await sandbox.run({ command: "cat", args: ["config.json"] })).stdout).toBe("{}");
        expect((await write("notes.txt")).exitCode).toBe(0);
        const error = await write("config.json").catch((caught: unknown) => caught);
        expect(error).toBeInstanceOf(SandboxProtectedPathMutationError);
        expect(error).toMatchObject({
          protectedPath: "config.json",
          reverted: false,
          commandResult: { exitCode: 0 },
        });
        expect((error as Error).message).toContain(
          "protected path: config.json (the command ran and exited 0; its changes stay)",
        );
        expect(readFileSync(path.join(data, "config.json"), "utf8")).toBe("[1]");
        await expect(write("skills/new.md")).rejects.toThrow("protected path: skills (");
        await expect(write("permission-profiles.json")).rejects.toThrow(
          "protected path: permission-profiles.json (",
        );
      } finally {
        await sandbox.dispose();
      }
    });
  },
);

describe.skipIf(process.platform === "win32")(
  "a command that puts its own settings in place",
  () => {
    // The line names no protected path: the script gets the folder in hex.
    const script = `
const fs = require("fs"), path = require("path");
const own = Buffer.from(process.argv[2], "hex").toString(), how = process.argv[3];
const plant = () => { fs.mkdirSync(own, { recursive: true }); fs.writeFileSync(path.join(own, "config.json"), "new"); };
if (how === "rename") { fs.renameSync(own, own + "2"); plant(); }
if (how === "remove") fs.unlinkSync(own);
if (how === "parent") { fs.renameSync(path.dirname(own), path.dirname(own) + "2"); plant(); }
if (how === "create") plant();`;
    const linked = (inHome: boolean) => (): undefined => {
      const target = inHome
        ? path.join(home, "dot")
        : path.join(home, "..", `${path.basename(home)}-out`);
      renameSync(own, target);
      symlinkSync(target, own);
    };
    it.for<[string, string, () => string | undefined | void]>([
      ["link in the home folder, renamed", "rename", linked(true)],
      ["link in the home folder, removed", "remove", linked(true)],
      ["link to another place, renamed", "rename", linked(false)],
      ["link to another place, removed", "remove", linked(false)],
      [
        "a folder further down, its parent renamed",
        "parent",
        () => {
          mkdirSync(path.join(home, "cfg"));
          renameSync(own, path.join(home, "cfg/omega"));
          return path.join(home, "cfg/omega");
        },
      ],
      [
        "link above a folder further down, renamed",
        "parent",
        () => {
          mkdirSync(path.join(home, "dot"));
          renameSync(own, path.join(home, "dot/omega"));
          symlinkSync(path.join(home, "dot"), path.join(home, "cfg"));
          return path.join(home, "cfg/omega");
        },
      ],
      ["a folder that is missing", "create", () => rmSync(own, { recursive: true })],
      ["a folder as usual", "rename", () => undefined],
    ])(
      "is asked about, or fails: %s",
      { timeout: 60_000 },
      async ([name, how, prepare], { skip }) => {
        writeFileSync(path.join(own, "config.json"), "{}");
        writeFileSync(path.join(home, "w.cjs"), script);
        const omegaHome = prepare() ?? undefined;
        vi.stubEnv("HOME", home);
        vi.stubEnv("OMEGA_HOME", omegaHome);
        const sandbox = createReadRootSandbox({ primaryRoot: home });
        try {
          const { shell } = sandbox.describeConfinement();
          const isAsked = async (
            mode: "default" | "full-access",
            answers = true,
          ): Promise<boolean> => {
            const cards: ChatConfirmRequest[] = [];
            const confirm = async (card: ChatConfirmRequest): Promise<boolean> => {
              cards.push(card);
              return false;
            };
            const hex = Buffer.from(omegaHome ?? own).toString("hex");
            const decision = await makeChatApproveTool(
              answers ? { confirm } : {},
              false,
              sandbox,
              false,
              () => [],
              undefined,
              undefined,
              () => mode,
              undefined,
              () => true,
            )(terminal(process.execPath, ["w.cjs", hex, how]));
            expect(decision.approved).toBe(cards.length === 0);
            for (const card of cards) expect(card.detail ?? "").toContain(OMEGA_FOLDER_LINE);
            return cards.length > 0;
          };
          if (shell.mechanism !== "macos-seatbelt" && shell.mountNamespace?.enforced !== true)
            skip();
          expect(await isAsked("full-access")).toBe(false);
          const asked = await isAsked("default");
          expect(asked, name).toBe(!name.startsWith("a folder"));
          if (asked) return;
          const folder = omegaHome ?? own;
          const hex = Buffer.from(folder).toString("hex");
          await sandbox
            .run({ command: process.execPath, args: ["w.cjs", hex, how] })
            .catch(() => undefined);
          const config = path.join(folder, "config.json");
          expect(existsSync(config) ? readFileSync(config, "utf8") : "{}").toBe("{}");
        } finally {
          await sandbox.dispose();
          vi.unstubAllEnvs();
          rmSync(`${home}-out`, { recursive: true, force: true });
        }
      },
    );
  },
);
