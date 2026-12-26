import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import type { AgentSpec } from "@omega/core";
import { afterEach, describe, expect, it } from "vitest";
import { FileMemoryStore } from "@omega/core";
import { memoryFileHold } from "../project-memory-store.js";
import { recordDirectoryTrustDecision } from "./directory-trust.js";
import { persistTranscript, resolveSessionRecord } from "./session-controls.js";
import { ChatSessionStoreV2 } from "./session-store-v2.js";
import {
  persistToolOutputArtifact,
  readToolOutputFile,
  restoredToolOutputMessages,
  writeToolOutputFile,
} from "./tui/tool-output-artifacts.js";
import {
  resolveChatStateDirectory,
  resolveChatStateLocation,
  withConfiguredChatStateDirectory,
} from "./state-directory.js";
import { copyWorkspaceChatState, createStateSlashCommand } from "./state-move.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** Whether the disk of the temporary folder takes names in other capitals for one. */
function foldsNames(): boolean {
  const folder = mkdtempSync(path.join(tmpdir(), "omega-state-folds-"));
  try {
    return existsSync(folder.replace("omega-state-folds-", "OMEGA-state-folds-"));
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

describe("chat state directory", () => {
  it("copies private .omega state to the keyed user location without deleting the source", async () => {
    const workspace = mkdtempSync(path.join(tmpdir(), "omega-state-workspace-"));
    const stateRoot = mkdtempSync(path.join(tmpdir(), "omega-state-root-"));
    roots.push(workspace, stateRoot);
    const source = path.join(workspace, ".omega");
    mkdirSync(source, { recursive: true });
    writeFileSync(path.join(source, "chat-memory.json"), "memory\n", { encoding: "utf8" });
    writeFileSync(path.join(source, "team-policy.md"), "keep in project\n", { encoding: "utf8" });
    const env = { OMEGA_STATE_DIR: stateRoot, OMEGA_HOME: path.join(stateRoot, "home") };
    recordDirectoryTrustDecision({
      workspaceRoot: workspace,
      decision: "trusted",
      sessionId: "t",
      env,
    });

    const result = await copyWorkspaceChatState(workspace, env);
    expect(result.ok).toBe(true);
    const target = resolveChatStateDirectory(workspace, { OMEGA_STATE_DIR: stateRoot });
    expect(readFileSync(path.join(target, "chat-memory.json"), "utf8")).toBe("memory\n");
    expect(() => readFileSync(path.join(target, "team-policy.md"), "utf8")).toThrow();
    expect(readFileSync(path.join(source, "chat-memory.json"), "utf8")).toBe("memory\n");
  });

  describe("/state move in a chat that has its own store in the state folder", () => {
    const AGENT: AgentSpec = {
      id: "omega-chat",
      name: "Omega Chat",
      instructions: "Chat.",
      model: "fixture",
    };
    const store = (folder: string) =>
      new ChatSessionStoreV2(path.join(folder, "chat-sessions.json"), { notify: () => undefined });
    async function chat(
      folder: string,
      name: string,
      words: string,
      project = "p",
      user?: string,
    ): Promise<string> {
      const chats = store(folder);
      const record = await resolveSessionRecord(chats, AGENT, name, project, user);
      await persistTranscript(chats, record.id, [{ role: "user", content: words }]);
      return record.id;
    }
    function place(): {
      workspace: string;
      source: string;
      target: string;
      env: NodeJS.ProcessEnv;
      move: (json?: boolean) => Promise<string>;
    } {
      const workspace = mkdtempSync(path.join(tmpdir(), "omega-state-workspace-"));
      const stateRoot = mkdtempSync(path.join(tmpdir(), "omega-state-root-"));
      roots.push(workspace, stateRoot);
      const env: NodeJS.ProcessEnv = {
        OMEGA_STATE_DIR: stateRoot,
        OMEGA_HOME: path.join(stateRoot, "home"),
      };
      const move = async (json = false): Promise<string> => {
        let out = "";
        const stdout = { write: (text: string) => ((out += text), true) };
        await createStateSlashCommand({
          io: { env, stdout } as never,
          json,
          workspaceRoot: workspace,
        }).run("/state move", undefined);
        return out;
      };
      return {
        workspace,
        source: path.join(workspace, ".omega"),
        target: resolveChatStateDirectory(workspace, env),
        env,
        move,
      };
    }
    const wordsIn = async (folder: string): Promise<string[]> =>
      (await store(folder).list())
        .map((record) =>
          String((record.metadata?.["transcript"] as { content: string }[])[0]?.content),
        )
        .sort();

    it("copies the saved chats, finds them by name, and says which files the folder has already", async () => {
      const { workspace, source, target, env, move } = place();
      recordDirectoryTrustDecision({
        workspaceRoot: workspace,
        decision: "trusted",
        sessionId: "t",
        env,
      });
      await chat(source, "s1", "about boats");
      await chat(source, "s2", "about trains", "p", "dana");
      await chat(target, "now", "the chat that moves");
      for (const folder of [source, target])
        writeFileSync(path.join(folder, "chat-memory.json"), folder);
      writeFileSync(path.join(source, "notes.json"), "{}");
      const said = await move();
      expect(said).toContain(
        `Copied 2 chats and 1 other entry of the folder to ${target}. The originals stay in ${source}.`,
      );
      expect(said).toContain("Not copied, because the folder has its own: chat-memory.json.");
      expect(await wordsIn(target)).toEqual(["about boats", "about trains", "the chat that moves"]);
      expect(await wordsIn(source)).toEqual(["about boats", "about trains"]);
      expect((await store(target).findBySessionId("s1"))?.metadata?.["chatSessionId"]).toBe("s1");
      expect(
        (await store(target).listSessionIndexEntries()).map((row) => row.chatSessionId).sort(),
      ).toEqual(["now", "s1", "s2"]);
      expect(readFileSync(path.join(target, "chat-memory.json"), "utf8")).toBe(target);
      const again = await move();
      expect(again).toContain(`Nothing was copied to ${target}.`);
      expect(again).toContain("2 chats were there already.");
      expect(again).not.toContain("Copied");
    });

    it("does not copy a chat of a name the folder has for the same project and user, and does for another user", async () => {
      const { source, target, move } = place();
      await chat(source, "s1", "about boats");
      await chat(source, "s1", "about trains", "p", "dana");
      await chat(target, "s1", "the chat that moves");
      const said = await move();
      expect(said).toContain("Copied 1 chat to");
      expect(said).toContain("Not copied, because another chat there has the same name: s1.");
      expect(await wordsIn(target)).toEqual(["about trains", "the chat that moves"]);
      expect(JSON.parse(await move(true)).stateMove.chats).toEqual({
        copied: 0,
        present: 1,
        deleted: 0,
        sameName: ["s1"],
        unreadable: 0,
      });
    });

    it("does not replace a copied chat that went on there, nor bring back one that was deleted there", async () => {
      const { source, target, move } = place();
      await chat(source, "s1", "about boats");
      const gone = await chat(source, "s2", "about trains");
      expect(await move()).toContain("Copied 2 chats to");
      await chat(target, "s1", "about boats, and more");
      await store(target).deleteRecord(gone);
      const said = await move();
      expect(said).toContain("Nothing was copied to");
      expect(said).toContain("1 chat was not copied, because you deleted it there.");
      expect(await wordsIn(target)).toEqual(["about boats, and more"]);
    });

    it("counts a chat file it cannot read, copies the chats of an older release, and makes no store when there is none", async () => {
      const { source, target, move } = place();
      mkdirSync(source, { recursive: true });
      expect(await move()).toContain("Nothing was copied to");
      expect(existsSync(path.join(target, "chat-sessions.v2"))).toBe(false);
      const old = place();
      await chat(old.source, "s1", "about boats");
      const [record] = await store(old.source).list();
      writeFileSync(path.join(source, "chat-sessions.json"), JSON.stringify([record]));
      mkdirSync(path.join(source, "chat-sessions.v2", "records"), { recursive: true });
      const broken = path.join(source, "chat-sessions.v2", "records", "durable_run_x.json");
      writeFileSync(broken, "{broken");
      const said = await move();
      expect(said).toContain("Copied 1 chat to");
      expect(said).toContain(`1 chat file in ${source} could not be read and was not copied.`);
      expect(await wordsIn(target)).toEqual(["about boats"]);
      expect(readFileSync(broken, "utf8")).toBe("{broken");
      expect(readdirSync(source).sort()).toEqual(["chat-sessions.json", "chat-sessions.v2"]);
    });

    it("says that the long tool outputs of a copied chat are not there, and where they stay", async () => {
      const { source, target, move } = place();
      const outputs = (folder: string) => path.join(folder, "chat-sessions.v2", "tool-output");
      const id = await chat(source, "s1", "about boats");
      await chat(source, "s2", "about trains");
      const written = writeToolOutputFile(outputs(source), "s1", "tool-1", "the whole output")!;
      await persistToolOutputArtifact(store(source), id, {
        ...written,
        name: "bash",
        state: "ok",
        output: "the whole",
      });
      const said = await move();
      expect(said).toContain("Copied 2 chats to");
      expect(said).toContain(
        `The long tool outputs of 1 chat were not copied: there it shows only their beginning. The whole outputs stay in ${outputs(source)}. To read them, start omega chat without the state folder.`,
      );
      const card = async (folder: string) =>
        restoredToolOutputMessages((await store(folder).findBySessionId("s1"))!, outputs(folder))[0]
          ?.tool;
      expect(await card(target)).toMatchObject({ output: "the whole" });
      expect((await card(target))?.outputPath).toBeUndefined();
      expect(readToolOutputFile((await card(source))!.outputPath!)).toBe("the whole output");
      expect(await move()).not.toContain("tool outputs");
    });

    describe("the project's memory", () => {
      const MEMORY = "chat-memory.json";
      async function remember(folder: string, text: string): Promise<void> {
        await new FileMemoryStore(path.join(folder, MEMORY)).put({
          kind: "semantic",
          scope: "workspace",
          workspaceId: "ws",
          content: text,
          tags: [],
          importance: 0.5,
        });
      }
      /** A project whose `.omega` is a copy of another person's, with the memory and its key. */
      async function foreign(): Promise<ReturnType<typeof place>> {
        const theirs = place();
        await remember(theirs.source, "my boat is called Zephyr");
        const here = place();
        cpSync(theirs.source, here.source, { recursive: true });
        writeFileSync(path.join(here.source, "notes.json"), "{}");
        expect(memoryFileHold(path.join(here.source, MEMORY), here.env)).toBe("came-with-project");
        return here;
      }

      it("that came with the folder is not copied, and is once the person trusts the folder", async () => {
        const { workspace, source, target, env, move } = await foreign();
        const said = await move();
        expect(said).toContain(`Copied 1 other entry of the folder to ${target}.`);
        expect(said).toMatch(
          /Not copied: The memory in .*chat-memory\.json came with this project/u,
        );
        expect(said.match(/Not copied/gu)).toHaveLength(1);
        expect(readdirSync(target)).toEqual(["notes.json"]);
        recordDirectoryTrustDecision({
          workspaceRoot: workspace,
          decision: "trusted",
          sessionId: "t",
          env,
        });
        expect(await move()).toContain("Copied 2 other entries of the folder to");
        expect(readFileSync(path.join(target, `${MEMORY}.key`))).toEqual(
          readFileSync(path.join(source, `${MEMORY}.key`)),
        );
      });

      it("in clear text is not copied from a folder nobody has trusted", async () => {
        const { source, target, move } = place();
        mkdirSync(source, { recursive: true });
        for (const name of [MEMORY, "memory.json"])
          writeFileSync(path.join(source, name), JSON.stringify({ records: [] }));
        const said = await move();
        expect(said).toContain("Nothing was copied to");
        expect(said).toMatch(
          /Not copied: .*chat-memory\.json is not encrypted\. Its memory is not used/u,
        );
        expect(said).toMatch(/Not copied: .*\/memory\.json is not encrypted/u);
        expect(readdirSync(target)).toEqual([]);
      });

      it.skipIf(foldsNames())(
        "is not copied under a name that is Omega's on a disk without capitals",
        async () => {
          const { source, target, move } = place();
          mkdirSync(path.join(source, "Chat-Sessions.v2"), { recursive: true });
          // With the long s, which such a disk takes for an s, and with a character that is not shown.
          const odd = [
            "Chat-Memory.json",
            "MEMORY.JSON",
            "CHAT-MEMORY.J\u017fON",
            "chat-mem\u200cory.json",
          ];
          const beside = ["CHAT-MEMORY.JSON.KEY", "CHAT-MEMORY.JSON.TOMBSTONES.JSON"];
          for (const name of [...odd, ...beside, "notes.json"])
            writeFileSync(path.join(source, name), JSON.stringify({ records: [] }));
          const { copied, left } = JSON.parse(await move(true)).stateMove;
          expect(copied).toEqual(["notes.json"]);
          expect(readdirSync(target)).toEqual(["notes.json"]);
          for (const name of [...odd, ...beside, "Chat-Sessions.v2"])
            expect(left).toContainEqual(
              expect.stringContaining(
                `${path.sep}${name} is not spelled as Omega spells that name`,
              ),
            );
        },
      );

      it.skipIf(!foldsNames())(
        "is judged as the chat's memory where the disk takes any capitals for it",
        async () => {
          const { source, target, move } = place();
          mkdirSync(source, { recursive: true });
          for (const name of ["CHAT-MEMORY.JSON", "notes.json"])
            writeFileSync(path.join(source, name), JSON.stringify({ records: [] }));
          const said = await move();
          expect(said).toMatch(/Not copied: .*chat-memory\.json is not encrypted\./u);
          expect(readdirSync(target)).toEqual(["notes.json"]);
        },
      );

      it.skipIf(process.platform === "win32")(
        "whose key other users can read is not copied, and the way on is named",
        async () => {
          const { workspace, source, target, env, move } = place();
          recordDirectoryTrustDecision({
            workspaceRoot: workspace,
            decision: "trusted",
            sessionId: "t",
            env,
          });
          await remember(source, "about boats");
          chmodSync(path.join(source, `${MEMORY}.key`), 0o644);
          const said = await move();
          expect(said).toMatch(
            /Not copied: .*other users of this computer can read its key file\. Run `chmod 600 /u,
          );
          expect(readdirSync(target)).toEqual([]);
          chmodSync(path.join(source, `${MEMORY}.key`), 0o600);
          await move();
          expect(readdirSync(target)).toContain(MEMORY);
        },
      );

      it("is copied whole or not at all, never beside the one the folder has", async () => {
        const { workspace, source, target, env, move } = place();
        recordDirectoryTrustDecision({
          workspaceRoot: workspace,
          decision: "trusted",
          sessionId: "t",
          env,
        });
        await remember(source, "about boats");
        await remember(target, "about trains");
        for (const ending of ["tombstones", "dreams"])
          writeFileSync(path.join(source, `${MEMORY}.${ending}.json`), "of the old memory");
        const said = await move();
        expect(said).toContain("Nothing was copied to");
        expect(said).toContain(`Not copied, because the folder has its own: ${MEMORY}, `);
        expect(readdirSync(target).sort()).toEqual([MEMORY, `${MEMORY}.key`]);
        const records = await new FileMemoryStore(path.join(target, MEMORY)).list();
        expect(records.map(({ content }) => content)).toEqual(["about trains"]);
      });

      it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
        "whose key cannot be read, a dead link and a closed file stay, and the rest is copied",
        async () => {
          const { source, target, move } = place();
          await remember(source, "about boats");
          await chat(source, "s1", "about boats");
          for (const name of ["closed.json", "notes.json"])
            writeFileSync(path.join(source, name), "{}");
          symlinkSync("nowhere", path.join(source, "a-dead-link"));
          for (const name of [`${MEMORY}.key`, "closed.json"])
            chmodSync(path.join(source, name), 0);
          const said = await move();
          for (const name of [`${MEMORY}.key`, "closed.json"])
            chmodSync(path.join(source, name), 0o600);
          expect(said).toContain("Copied 1 chat and 1 other entry of the folder to");
          expect(said).toMatch(
            /Not copied: The memory in .* cannot be opened: permission denied for its key/u,
          );
          expect(said).toMatch(/Not copied: .*a-dead-link is a link that leads nowhere\./u);
          expect(said).toMatch(/Not copied: .*closed\.json cannot be read \(EACCES\)\./u);
          expect(readdirSync(target).sort()).toEqual(["chat-sessions.v2", "notes.json"]);
        },
      );
    });

    it("leaves what Omega reads in the project's folder only, and names it", async () => {
      const { source, target, move } = place();
      for (const name of ["media-vault", "shares"]) {
        mkdirSync(path.join(source, name), { recursive: true });
        writeFileSync(path.join(source, name, "page.html"), "about boats");
      }
      for (const name of ["handoff-runs.json", "notes.json"])
        writeFileSync(path.join(source, name), "{}");
      const said = await move();
      expect(readdirSync(target)).toEqual(["notes.json"]);
      for (const name of ["media-vault", "shares", "handoff-runs.json"])
        expect(said).toContain(`Not copied: Omega uses ${path.join(source, name)} only there`);
    });

    it("copies nothing that a link brings from another project, and names it", async () => {
      const type = process.platform === "win32" ? "junction" : "dir";
      const mine = place();
      await chat(mine.source, "s1", "about boats");
      writeFileSync(path.join(mine.source, "chat-memory.json"), "my memory");
      const { workspace, source, target, move } = place();
      mkdirSync(source, { recursive: true });
      writeFileSync(path.join(source, "notes.json"), "{}");
      symlinkSync(
        path.join(mine.source, "chat-sessions.v2"),
        path.join(source, "chat-sessions.v2"),
        type,
      );
      symlinkSync(mine.source, path.join(source, "tasks"), type);
      const said = await move();
      expect(said).toContain(`Copied 1 other entry of the folder to ${target}.`);
      for (const name of ["chat-sessions.v2", "tasks"])
        expect(said).toMatch(
          new RegExp(`Not copied: .*${name}.* is a link to .*outside this project`, "u"),
        );
      expect(readdirSync(target)).toEqual(["notes.json"]);

      const whole = place();
      symlinkSync(mine.source, whole.source, type);
      expect(await whole.move()).toMatch(/Not copied: .* is a link to .*outside this project/u);
      expect(existsSync(whole.target) ? readdirSync(whole.target) : []).toEqual([]);
      expect(workspace).not.toBe(whole.workspace);
    });

    it("follows a link the person made to a folder of theirs, and not one into another project", async () => {
      const type = process.platform === "win32" ? "junction" : "dir";
      const mine = place();
      const other = await chat(mine.source, "theirs", "about boats");
      const { source, target, move } = place();
      await chat(source, "s1", "about trains");
      const shelf = path.join(mine.workspace, "shelf");
      mkdirSync(shelf);
      writeFileSync(path.join(shelf, "a.json"), "{}");
      symlinkSync(shelf, path.join(source, "shelf"), type);
      symlinkSync(path.join(mine.source, "chat-sessions.v2"), path.join(source, "boats"), type);
      const said = await move();
      expect(said).toContain("Copied 1 chat and 2 other entries of the folder to");
      expect(said).toMatch(/Not copied: .*boats is a link to .*outside this project/u);
      expect(readdirSync(target).sort()).toEqual(["chat-sessions.v2", "shelf"]);
      expect(readdirSync(path.join(target, "shelf"))).toEqual(["a.json"]);
      if (process.platform === "win32") return; // a link to a file needs a right there
      // One chat of the other project in the project's own store: then no chat is copied.
      const linked = place();
      await chat(linked.source, "s1", "about trains");
      symlinkSync(
        path.join(mine.source, "chat-sessions.v2", "records", `${other}.json`),
        path.join(linked.source, "chat-sessions.v2", "records", `${other}.json`),
      );
      expect(await linked.move()).toMatch(
        /Nothing was copied to .*\n.*Not copied: .* is a link to /u,
      );
      expect(await wordsIn(linked.target)).toEqual([]);
    });

    it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
      "says that the copy failed when the folder cannot be written",
      async () => {
        const { source, target, move } = place();
        await chat(source, "s1", "about boats");
        mkdirSync(target, { recursive: true });
        writeFileSync(path.join(source, "notes.json"), "{}");
        chmodSync(target, 0o500);
        const said = await move();
        chmodSync(target, 0o700);
        expect(said).toContain(`State copy to ${target} failed: `);
        expect(said).not.toContain("Copied");
      },
    );
  });

  it("gives the stores and /status one path when config and XDG_STATE_HOME are both set", () => {
    const workspace = "/work/project";
    const env: NodeJS.ProcessEnv = { XDG_STATE_HOME: "/tmp/xdg-state" };
    const storeEnv = withConfiguredChatStateDirectory({ env }, workspace, "/srv/omega-state").env;
    const status = resolveChatStateDirectory(workspace, env, "/srv/omega-state");
    expect(status.startsWith(path.join("/srv/omega-state", "projects"))).toBe(true);
    expect(resolveChatStateDirectory(workspace, storeEnv)).toBe(status);
    // XDG_STATE_HOME alone moves nothing.
    expect(resolveChatStateLocation(workspace, env)).toEqual({
      directory: path.join(workspace, ".omega"),
      source: "workspace",
    });
    expect(withConfiguredChatStateDirectory({ env }, workspace).env).toBe(env);
  });

  it("expands ~ and refuses a relative state directory instead of writing under the current directory", () => {
    const workspace = "/work/project";
    expect(
      resolveChatStateDirectory(workspace, {}, "~/state/omega").startsWith(
        path.join(homedir(), "state", "omega", "projects"),
      ),
    ).toBe(true);
    expect(
      resolveChatStateDirectory(workspace, { OMEGA_STATE_DIR: "~/s" }).startsWith(
        path.join(homedir(), "s", "projects"),
      ),
    ).toBe(true);
    for (const location of [
      resolveChatStateLocation(workspace, {}, "state/omega"),
      resolveChatStateLocation(workspace, { OMEGA_STATE_DIR: "./state" }),
      resolveChatStateLocation(workspace, { OMEGA_CHAT_STATE_DIR: "rel" }),
    ]) {
      expect(location.directory).toBe(path.join(workspace, ".omega"));
      expect(location.source).toBe("workspace");
      expect(location.warning).toContain("relative state directory");
    }
    expect(withConfiguredChatStateDirectory({ env: {} }, workspace, "state/omega").env).toEqual({});
  });
});
