import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type Message,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
} from "@omega/core";
import { chatCommand } from "../chat-command.js";

const FACT = "The parcel for the north office went out";
const long = (text: string): string =>
  `${text} ${"synthetic notes about the canal lock ".repeat(30)}`;
const text = ({ content }: Message): string =>
  typeof content === "string" ? content : JSON.stringify(content);

/** Finishes one step in the turn "send the parcels" and fails right after it. */
function provider(requests: Message[][], failures = Infinity): ModelProvider {
  let left = failures;
  return {
    id: "fixture-stopped",
    supports: ["text"],
    limits: { inputTokens: { value: 64_000, source: "catalog" } },
    async generate({ agent, messages }: ModelRequest): Promise<ModelResponse> {
      if (agent.id === "chat-model-skeptic-verifier") return { content: "VERDICT: CORRECT" };
      if (messages.some((m) => text(m).startsWith("Older turns (reference material):")))
        return { content: "Notes about a canal." };
      requests.push([...messages]);
      const asked = messages.filter(({ role }) => role === "user").map(text);
      if (
        !asked.at(-1)?.startsWith("send the parcels") &&
        !messages.some(({ role }) => role === "tool")
      )
        return { content: "noted" };
      if (messages.some(({ role }) => role === "tool") || left <= 0) {
        if (left-- > 0) throw new Error("400 fixture turn failure");
        return { content: "All parcels are out." };
      }
      return {
        content: "",
        toolCalls: [{ id: "t1", name: "remember", arguments: { fact: FACT } }],
      };
    },
  } as ModelProvider;
}

let workspace: string;
beforeEach(() => {
  workspace = mkdtempSync(path.join(tmpdir(), "omega-compact-steps-"));
});
afterEach(() => {
  rmSync(workspace, { recursive: true, force: true });
});

it("line mode: what a failed turn finished is in the next request, also after /compact folded that turn", async () => {
  const requests: Message[][] = [];
  const out: string[] = [];
  async function* lines(): AsyncIterable<string> {
    yield* [long("one"), "send the parcels", long("two"), long("three"), long("four")];
    yield* ["/compact --keep-recent 1", "after", "/exit"];
  }
  await chatCommand(
    [
      "--no-tui",
      "--no-auto-compact",
      "--model",
      "fixture-stopped",
      "--dangerously-allow-all-tools",
    ],
    {
      stdout: { write: (value: string) => out.push(value) > 0 },
      provider: provider(requests),
      isTty: false,
      workspace,
      memory: new InMemoryMemoryStore(),
      sessionStore: new InMemoryDurableRunStore(),
      env: { OMEGA_HOME: workspace },
      stdin: lines(),
    },
  );
  const holding = (start: string): Message[] =>
    requests.find((messages) =>
      messages.some((m) => m.role === "user" && text(m).startsWith(start)),
    )!;
  expect(out.join("")).toContain("/compact: folded");
  for (const request of [holding("two"), holding("after")]) {
    const talk = request.filter(({ role }) => role === "user" || role === "assistant");
    const at = talk.findIndex((message) => text(message).includes("[STEPS ALREADY DONE]"));
    expect(talk[at]?.role, out.join("")).toBe("assistant");
    expect(text(talk[at]!)).toContain(`remember(fact: ${FACT})`);
    expect(talk[at - 1]!.role).toBe("user");
    expect(talk[at + 1]!.role).toBe("user");
  }
  expect(holding("after").some((message) => text(message).startsWith("send the parcels"))).toBe(
    false,
  );
}, 60_000);

it.each([
  ["/retry --replace", ["/retry --replace"]],
  ["/btw and /plan", ["/btw how many went out?", "/plan one small step"]],
])(
  "line mode: %s after a failed first turn: its steps are there, user and assistant take turns",
  async (_, commands) => {
    const requests: Message[][] = [];
    const out: string[] = [];
    async function* lines(): AsyncIterable<string> {
      yield* ["send the parcels", ...commands, "/exit"];
    }
    await chatCommand(
      [
        "--no-tui",
        "--no-auto-compact",
        "--model",
        "fixture-stopped",
        "--dangerously-allow-all-tools",
      ],
      {
        stdout: { write: (value: string) => out.push(value) > 0 },
        provider: provider(requests, 1),
        isTty: false,
        workspace,
        memory: new InMemoryMemoryStore(),
        sessionStore: new InMemoryDurableRunStore(),
        env: { OMEGA_HOME: workspace },
        stdin: lines(),
      },
    );
    const later = requests.slice(2); // the call, and the request that failed after it
    expect(later.length, out.join("")).toBeGreaterThanOrEqual(commands.length);
    for (const request of later) {
      const talk = request.filter(({ role }) => role === "user" || role === "assistant");
      expect(
        talk.map(({ role }) => role),
        out.join(""),
      ).toEqual(["user", "assistant", "user"]);
      expect(text(talk[1]!)).toContain(`remember(fact: ${FACT})`);
    }
  },
  60_000,
);
