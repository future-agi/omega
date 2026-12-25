import { describe, expect, it } from "vitest";
import { fleetCommand } from "./fleet-command.js";

const RUN = "conv_1";
type Event = Record<string, unknown> & { readonly type: string };

const piece = (delta: string, messageId = "task_1:live"): Event => ({
  type: "message_delta",
  messageId,
  role: "agent",
  delta,
});
const finished = (text: string, role = "agent"): Event => ({
  type: "message_complete",
  message: { id: "m1", conversationId: RUN, role, text },
});
const done: Event = { type: "done" };
const DONE = `[done] run=${RUN} status=done\n`;

/** Runs `omega fleet invoke helper --stream` against a server that sends these events. */
async function stream(
  events: readonly Event[],
  args: readonly string[] = [],
): Promise<{ readonly code: number; readonly stdout: string }> {
  let stdout = "";
  const body = events
    .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
    .join("");
  const code = await fleetCommand(
    ["invoke", "helper", "Say hello", "--stream", "--url", "http://127.0.0.1:9", ...args],
    {
      stdout: { write: (chunk: string | Uint8Array) => ((stdout += chunk.toString()), true) },
      stderr: { write: () => true },
      env: {},
      fetch: async (_url, init) =>
        init?.method === "POST"
          ? new Response(JSON.stringify({ run: { id: RUN, status: "active" } }), {
              status: 201,
              headers: { "content-type": "application/json" },
            })
          : new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }),
    },
  );
  return { code, stdout };
}

describe("omega fleet invoke --stream: the whole answer, once", () => {
  it.each<[string, readonly Event[], string]>([
    [
      "the pieces stop before the last words",
      [piece("- Trends\n"), piece("-"), finished("- Trends\n- Likely causes\n- Next steps")],
      "- Trends\n- Likely causes\n- Next steps\n",
    ],
    [
      "the pieces hold all of it",
      [piece("Hello"), piece(" there."), finished("Hello there.")],
      "Hello there.\n",
    ],
    ["no piece came", [finished("Hello there.")], "Hello there.\n"],
    [
      "the pieces have more space around it",
      [piece("\n Hello there. "), finished("Hello there.")],
      "\n Hello there. \n",
    ],
    [
      "the pieces begin with space that the message does not have",
      [piece("\n\nHello"), finished("Hello there.")],
      "\n\nHello there.\n",
    ],
    [
      "the finished text is another one",
      [piece("Let me think"), finished("The answer is 4.")],
      "Let me think\nThe answer is 4.\n",
    ],
    [
      "the agent wrote two messages",
      [
        piece("Let me lo"),
        finished("Let me look."),
        piece("The answer", "task_1:live-2"),
        finished("The answer is 4."),
      ],
      "Let me look.\nThe answer is 4.\n",
    ],
    [
      "a draft was dropped",
      [piece("First try"), piece("Second", "task_1:live-2"), finished("Second try.")],
      "First try\nSecond try.\n",
    ],
    [
      "a notice follows the answer",
      [piece("The ans"), finished("The answer is"), finished("The answer was cut short.")],
      "The answer is\nThe answer was cut short.\n",
    ],
    [
      "words of the person and of the server are among the events",
      [
        finished("Say hello", "user"),
        piece("Hel"),
        finished("Approved by Ada", "system"),
        finished("Hello."),
      ],
      "Hello.\n",
    ],
    [
      "pieces and message have no id and no role",
      [
        { type: "token", text: "Hel" },
        { type: "message_complete", text: "Hello." },
        { type: "token", text: "Bye." },
      ],
      "Hello.\nBye.\n",
    ],
    ["the message is empty", [piece("Hello."), finished("")], "Hello.\n"],
    [
      "the last piece comes after the finished message",
      [
        piece("Let me lo"),
        finished("Let me look."),
        piece("ok."),
        piece("The answer", "task_1:live:1"),
        finished("The answer is 4."),
      ],
      "Let me look.\nThe answer is 4.\n",
    ],
    [
      "all pieces come after the finished message",
      [
        finished("Let me look."),
        piece("Let me "),
        piece("look."),
        piece("The answer", "task_1:live:1"),
        finished("The answer is 4."),
      ],
      "Let me look.\nThe answer is 4.\n",
    ],
    [
      "one piece holds the end of a message and the next one",
      [
        piece("Let me lo"),
        finished("Let me look."),
        piece("ok.The answer"),
        finished("The answer is 4."),
      ],
      "Let me look.\nThe answer is 4.\n",
    ],
    [
      "pieces that came late go on with the next message",
      [finished("Let me look."), piece("Let me look.The ans"), finished("The answer is 4.")],
      "Let me look.\nThe answer is 4.\n",
    ],
    [
      "the same, and nothing finishes the next message",
      [finished("Let me look."), piece("Let me look.The ans")],
      "Let me look.\nThe ans\n",
    ],
    [
      "two messages say the same",
      [piece("Yes."), finished("Yes."), piece("Yes.", "task_1:live:1"), finished("Yes.")],
      "Yes.\nYes.\n",
    ],
    [
      "two messages say the same, without pieces",
      [finished("Yes."), piece("Yes.", "task_1:live:1"), finished("Yes.")],
      "Yes.\nYes.\n",
    ],
    [
      "a new message begins like the one before",
      [finished("Yes."), piece("Yes, ", "b"), piece("and more", "b"), finished("Yes, and more.")],
      "Yes.\nYes, and more.\n",
    ],
    [
      "the rest of a preview with other words comes late",
      [piece("The key is a-b"), finished("The key is hidden."), piece("-c.")],
      "The key is a-b\nThe key is hidden.\n",
    ],
  ])("%s", async (_name, events, printed) => {
    expect(await stream([...events, done])).toEqual({ code: 0, stdout: `${printed}${DONE}` });
  });

  it("cannot move the cursor with the words that are added", async () => {
    const { stdout } = await stream([
      piece("safe"),
      finished("safe\u001b[2J\u001b]0;title\u0007 text\u202e"),
      done,
    ]);
    expect(stdout).toContain("safe");
    expect(stdout).toContain(" text");
    expect(stdout).not.toMatch(/[\u001b\u0007\u202e]/u);
  });

  it("--json prints each event as it came", async () => {
    const events = [piece("Hel"), finished("Hello."), done];
    const { stdout } = await stream(events, ["--json"]);
    expect(
      stdout
        .trimEnd()
        .split("\n")
        .map((line) => (JSON.parse(line) as { readonly data: unknown }).data),
    ).toEqual(events);
  });
});
