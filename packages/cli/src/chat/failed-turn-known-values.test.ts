import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chatCommand } from "../chat-command.js";
import { oneShotFailureDetail } from "./one-shot-turn-failure.js";
import { safeTuiErrorDetail } from "./tui/error-safety.js";

// A made-up value with no provider prefix, so only the exact-value rule can hide it.
const VALUE = "Fixture7Value9Without3Prefix5Here";
const created = "2026-01-01T00:00:00.000Z";
const files = {
  "connect.json": JSON.stringify({
    version: 1,
    credentials: {
      anthropic: { vendor: "anthropic", authMode: "apiKey", secret: VALUE, source: "manual" },
    },
  }),
  "providers.json": JSON.stringify({
    version: 2,
    accounts: [
      {
        id: "a1",
        providerId: "anthropic",
        label: "one",
        authMethod: "api-key",
        scope: "local",
        createdAt: created,
        status: "active",
        provenance: "providers-v2",
      },
    ],
    defaults: { anthropic: "a1" },
    secrets: { a1: { kind: "api-key", secret: VALUE } },
  }),
  "anthropic.key": `${VALUE}\n`,
};

describe("a failed turn hides the credentials saved on this machine", () => {
  let server: Server | undefined;
  let home: string;
  let saved: NodeJS.ProcessEnv;

  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "omega-failed-turn-"));
    mkdirSync(path.join(home, "omega"), { mode: 0o700 });
    mkdirSync(path.join(home, "work"));
    saved = process.env;
  });
  afterEach(async () => {
    process.env = saved;
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    server = undefined;
    rmSync(home, { recursive: true, force: true });
  });

  /** A stub vendor: it refuses with the credential in the message, or streams `answer` in these pieces. */
  async function vendor(answer?: readonly string[], onRequest?: () => void): Promise<string> {
    server = createServer((request, response) => {
      request.resume();
      request.on("end", () => {
        onRequest?.();
        if (answer !== undefined) {
          const send = (type: string, data: object): void => {
            response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
          };
          response.writeHead(200, { "content-type": "text/event-stream" });
          send("message_start", {
            message: {
              id: "m1",
              type: "message",
              role: "assistant",
              model: "claude-sonnet-4-5",
              content: [],
              stop_reason: null,
              usage: { input_tokens: 5, output_tokens: 1 },
            },
          });
          send("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
          for (const text of answer)
            send("content_block_delta", { index: 0, delta: { type: "text_delta", text } });
          send("content_block_stop", { index: 0 });
          send("message_delta", {
            delta: { stop_reason: "end_turn" },
            usage: { output_tokens: 9 },
          });
          send("message_stop", {});
          response.end();
          return;
        }
        response.writeHead(400, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            type: "error",
            error: {
              type: "invalid_request_error",
              message: `Request refused (${String(request.headers["x-api-key"])}).`,
            },
          }),
        );
      });
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
  }

  const textIn = (dir: string): string =>
    readdirSync(dir, { withFileTypes: true })
      .map((entry) => {
        const file = path.join(dir, entry.name);
        return entry.isDirectory() ? textIn(file) : readFileSync(file, "utf8");
      })
      .join("\n");

  for (const [name, content] of Object.entries(files)) {
    it.each([
      ["text", []],
      ["--json", ["--json"]],
      ["--json --events", ["--json", "--events"]],
    ] as const)(
      `${name}, %s output and the saved session`,
      async (_form, flags) => {
        writeFileSync(path.join(home, "omega", name), content, { mode: 0o600 });
        process.env = {
          PATH: saved.PATH,
          HOME: home,
          OMEGA_HOME: path.join(home, "omega"),
          OMEGA_TELEMETRY: "0",
          DO_NOT_TRACK: "1",
          ANTHROPIC_BASE_URL: await vendor(),
        };
        const chunks: string[] = [];
        const stdout = {
          write: (value: string) => {
            chunks.push(value);
            return true;
          },
        } as never;
        const workspace = path.join(home, "work");
        const code = await chatCommand(
          ["--workspace", workspace, "--model", "anthropic/claude-sonnet-4-5", ...flags, "hi"],
          { env: process.env, workspace, oneShot: true, stdout } as never,
        );
        const text = chunks.join("");
        expect(code).toBe(1);
        expect(text).toContain("Request refused ([redacted])");
        expect(text).not.toContain(VALUE);
        const session = textIn(path.join(workspace, ".omega"));
        expect(session).toContain("Request refused ([redacted])");
        expect(session).not.toContain(VALUE);
      },
      60_000,
    );
  }

  const family = "\u{1f468}\u200d\u{1f469}\u200d\u{1f467}";
  const answers: ReadonlyArray<readonly [string, (hidden: string) => readonly string[]]> = [
    [
      "in one piece",
      (hidden) => [
        `You sent ${VALUE.slice(0, 9)}${hidden}${VALUE.slice(9)} and ${family} co\u00adoperate.`,
      ],
    ],
    [
      "in many pieces",
      (hidden) => [
        "You sent ",
        VALUE.slice(0, 5),
        VALUE.slice(5, 9),
        hidden,
        VALUE.slice(9, 20),
        VALUE.slice(20),
        ` and ${family} co\u00ad`,
        "operate.",
      ],
    ],
  ];
  for (const [form, pieces] of answers) {
    it.each([
      ["text", []],
      ["--json", ["--json"]],
      ["--json --events", ["--json", "--events"]],
    ] as const)(
      `an answer that arrives ${form} hides a saved value with a hidden character inside, %s output`,
      async (_form, flags) => {
        for (const hidden of ["\u200b", "\u200d", "\u2060", "\ufeff"]) {
          rmSync(path.join(home, "work", ".omega"), { recursive: true, force: true });
          writeFileSync(path.join(home, "omega", "providers.json"), files["providers.json"], {
            mode: 0o600,
          });
          process.env = {
            PATH: saved.PATH,
            HOME: home,
            OMEGA_HOME: path.join(home, "omega"),
            OMEGA_TELEMETRY: "0",
            DO_NOT_TRACK: "1",
            ANTHROPIC_BASE_URL: await vendor(pieces(hidden)),
          };
          const chunks: string[] = [];
          const stdout = {
            write: (value: string) => {
              chunks.push(value);
              return true;
            },
          } as never;
          const workspace = path.join(home, "work");
          const code = await chatCommand(
            ["--workspace", workspace, "--model", "anthropic/claude-sonnet-4-5", ...flags, "hi"],
            { env: process.env, workspace, oneShot: true, stdout } as never,
          );
          await new Promise<void>((resolve) => server!.close(() => resolve()));
          server = undefined;
          expect(code).toBe(0);
          const events = (flags as readonly string[]).includes("--events"); // an event withholds a whole piece that holds a known value
          for (const [text, whole] of [
            [chunks.join(""), !events],
            [textIn(path.join(workspace, ".omega")), true],
          ] as const) {
            expect(text).toContain(
              whole ? `You sent [redacted] and ${family} co\u00adoperate.` : "[redacted]",
            );
            expect(text).not.toContain(VALUE.slice(0, 9));
            expect(text).not.toContain(VALUE.slice(9, 20));
            expect(text).not.toContain(VALUE.slice(20));
          }
        }
      },
      90_000,
    );
  }

  it("a credential that is replaced while the answer is on its way is still hidden", async () => {
    const store = path.join(home, "omega", "providers.json");
    writeFileSync(store, files["providers.json"], { mode: 0o600 });
    const replace = (): void => {
      writeFileSync(
        store,
        files["providers.json"].replaceAll(VALUE, "Fixture5Other8Without1Prefix9Here"),
        { mode: 0o600 },
      );
    };
    process.env = {
      PATH: saved.PATH,
      HOME: home,
      OMEGA_HOME: path.join(home, "omega"),
      OMEGA_TELEMETRY: "0",
      DO_NOT_TRACK: "1",
      ANTHROPIC_BASE_URL: await vendor(
        ["You sent ", VALUE.slice(0, 9), VALUE.slice(9), " here."],
        replace,
      ),
    };
    const chunks: string[] = [];
    const stdout = {
      write: (value: string) => {
        chunks.push(value);
        return true;
      },
    } as never;
    const workspace = path.join(home, "work");
    expect(
      await chatCommand(
        ["--workspace", workspace, "--model", "anthropic/claude-sonnet-4-5", "hi"],
        { env: process.env, workspace, oneShot: true, stdout } as never,
      ),
    ).toBe(0);
    for (const text of [chunks.join(""), textIn(path.join(workspace, ".omega"))]) {
      expect(text).toContain("You sent [redacted] here.");
      expect(text).not.toContain(VALUE.slice(9));
    }
  }, 60_000);

  it("a saved credential that is an ordinary word keeps the roles of the saved chat, and both answers are kept", async () => {
    const word = "assistant";
    writeFileSync(
      path.join(home, "omega", "providers.json"),
      files["providers.json"].replaceAll(VALUE, word),
      { mode: 0o600 },
    );
    process.env = {
      PATH: saved.PATH,
      HOME: home,
      OMEGA_HOME: path.join(home, "omega"),
      OMEGA_TELEMETRY: "0",
      DO_NOT_TRACK: "1",
      ANTHROPIC_BASE_URL: await vendor(["All is fine."]),
    };
    const workspace = path.join(home, "work");
    const records = path.join(workspace, ".omega", "chat-sessions.v2", "records");
    const turn = async (...flags: readonly string[]): Promise<void> => {
      const chunks: string[] = [];
      const stdout = {
        write: (value: string) => {
          chunks.push(value);
          return true;
        },
      } as never;
      expect(
        await chatCommand(
          ["--workspace", workspace, "--model", "anthropic/claude-sonnet-4-5", ...flags, "hi"],
          { env: process.env, workspace, oneShot: true, stdout } as never,
        ),
      ).toBe(0);
      expect(chunks.join("")).not.toContain("not saved");
    };
    const transcript = (): Array<{ role: string; content: string }> =>
      readdirSync(records).flatMap(
        (file) =>
          (
            JSON.parse(readFileSync(path.join(records, file), "utf8")) as {
              metadata: { transcript: Array<{ role: string; content: string }> };
            }
          ).metadata.transcript,
      );
    await turn();
    const session = (
      JSON.parse(readFileSync(path.join(records, readdirSync(records)[0]!), "utf8")) as {
        sessionId: string;
      }
    ).sessionId;
    await turn("--session", session);
    expect(transcript().map(({ role }) => role)).toEqual([
      "user",
      "assistant",
      "user",
      "assistant",
    ]);
    expect(
      transcript()
        .filter(({ role }) => role === "assistant")
        .map(({ content }) => content),
    ).toEqual(["All is fine.", "All is fine."]);
  }, 90_000);

  it("the shortened cause keeps no part of a saved credential, wherever it is cut", () => {
    writeFileSync(path.join(home, "omega", "providers.json"), files["providers.json"], {
      mode: 0o600,
    });
    process.env = { PATH: saved.PATH, HOME: home, OMEGA_HOME: path.join(home, "omega") };
    for (let pad = 180; pad <= 310; pad += 1) {
      const message = `${"x".repeat(pad)} ${VALUE} end`;
      expect(safeTuiErrorDetail(new Error(message)), `screen, ${pad}`).not.toContain(
        VALUE.slice(0, 4),
      );
      expect(oneShotFailureDetail(message), `one-shot, ${pad}`).not.toContain(VALUE.slice(0, 4));
    }
  });
});
