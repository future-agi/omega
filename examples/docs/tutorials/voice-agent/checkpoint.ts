// The command behind the voice agent tutorial's Checkpoint blocks. `checkpoint.ts <step>` runs that
// step against recorded model replies and a stand-in for the audio API, and prints what the step
// prints. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/tutorials/voice-agent/checkpoint.ts 1
import { MODELS } from "../../_shared/models.ts";
import { withReplay, type ReplayExchange } from "@future-agi/omega-core/testing";
import { main as step3 } from "./latency.ts";
import { main as step4 } from "./barge-in.ts";
import { main as step1 } from "./branch-desk.ts";
import { main as step6 } from "./room.ts";
import { main as step5 } from "./stream.ts";
import { main as step2 } from "./voice-turn.ts";
import {
  FakeMicTrack,
  FakeRoom,
  FakeSpeaker,
  modelExchange,
  recordUtterance,
  simulatedClock,
  withAudioApi
} from "./fakes.ts";

export const MISSION = "what time does the mission branch close today";
export const SOMA = "when does the soma branch open";
export const MISSION_ANSWER = "The Mission branch closes at 18:00 today.";
export const SOMA_ANSWER = "The Soma branch opens at 10:00 today.";
/** Step 5's answer has two sentences, so the checkpoint shows the first one spoken while the model writes the second. */
export const SOMA_STREAMED_ANSWER = "The Soma branch opens at 10:00 today. It closes at 20:00, ten hours after it opens.";

/** One question's two model calls: the branch_hours call, then the answer from its result. */
export function hoursExchanges(model: string, branch: "mission" | "soma", question: string, reply: string, id = "") {
  const needle = branch === "mission" ? '"closes":"18:00"' : '"opens":"10:00"';
  return [
    modelExchange(model, {
      id: `${id}1`,
      toolCalls: [{ id: `call_${branch}`, name: "branch_hours", arguments: { branch } }]
    }, {
      // Anthropic's own endpoint appends the web_search and web_fetch server tools after the agent's tools.
      tools: model.startsWith("anthropic:") ? ["branch_hours", "web_search", "web_fetch"] : ["branch_hours"],
      userIncludes: [question]
    }),
    // On the google: route the final turn sends the tool result as text in a user message (Gemini's OpenAI
    // endpoint answers a tool_choice "none" turn with tool messages empty), so the check looks there.
    modelExchange(model, { id: `${id}2`, text: reply }, model.startsWith("google:") ? { userIncludes: [needle] } : { toolResultIncludes: [needle] })
  ] satisfies ReplayExchange[];
}

const describeMessage = (kind: string, event?: string) => (event ? `${kind} ${event}` : kind);

export const STEPS: Readonly<Record<string, () => Promise<unknown>>> = {
  "1": async () => {
    const question = "What time does the Mission branch close today?";
    const exchanges = hoursExchanges(MODELS.openai, "mission", question, MISSION_ANSWER);
    return (await withReplay({ exchanges }, () => step1(question))).result;
  },
  "2": async () => {
    const exchanges = hoursExchanges(MODELS.openai, "mission", MISSION, MISSION_ANSWER);
    const { result } = await withReplay({ exchanges }, () =>
      withAudioApi(() => step2(recordUtterance(MISSION))));
    for (const call of result.calls) {
      const { model: _model, ...fields } = call.fields;
      console.log(`audio API ${call.api} ${JSON.stringify(fields)}`);
    }
    return result;
  },
  "3": async () => {
    const clock = simulatedClock();
    const exchanges = [
      ...hoursExchanges(MODELS.openai, "mission", MISSION, MISSION_ANSWER, "a"),
      ...hoursExchanges(MODELS.groq, "soma", SOMA, SOMA_ANSWER, "b")
    ];
    const audio = { clock, sttMs: 180, ttsMs: 240, modelMs: [475, 475, 325, 325] };
    const calls = [recordUtterance(MISSION), recordUtterance(SOMA)];
    return (await withReplay({ exchanges }, () => withAudioApi(() => step3(calls, clock.now), audio))).result;
  },
  "4": async () => {
    const exchanges = hoursExchanges(MODELS.openai, "soma", SOMA, SOMA_ANSWER);
    const { result } = await withReplay({ exchanges }, () =>
      withAudioApi(() => step4(recordUtterance(MISSION), recordUtterance(SOMA))));
    console.log(`audio API: ${result.calls.map((call) => call.api).join(", ")}`);
    return result;
  },
  "5": async () => {
    const exchanges = hoursExchanges(MODELS.openai, "soma", SOMA, SOMA_STREAMED_ANSWER);
    return (await withReplay({ exchanges }, () => withAudioApi(() => step5(recordUtterance(SOMA))))).result;
  },
  "6": async () => {
    const room = new FakeRoom();
    const mic = new FakeMicTrack("caller-mic");
    const speaker = new FakeSpeaker();
    const exchanges = hoursExchanges(MODELS.openai, "mission", MISSION, MISSION_ANSWER);
    const { result } = await withReplay({ exchanges }, () => withAudioApi(async () => {
      await step6(room, mic, speaker);
      await mic.speak(MISSION);
      return { room, speaker };
    }));
    for (const message of room.published) {
      if (message.kind === "realtime.event" && message.event?.kind === "realtime.response.model_stream") continue;
      if (message.kind === "realtime.event" && message.event?.kind === "realtime.response.delta") continue;
      console.log(describeMessage(message.kind, message.event?.kind));
    }
    const turn = room.published.find((message) => message.kind === "realtime.turn.result");
    const output = turn?.result?.output as { content?: unknown } | undefined;
    console.log(`answer on the data channel: ${String(output?.content)}`);
    for (const played of speaker.played) console.log(`speaker played: ${played.text} (${played.contentType})`);
    return result;
  }
};

export async function main(step = process.argv[2] ?? "1") {
  const run = STEPS[step];
  if (run === undefined) throw new Error(`No tutorial step ${step}; the steps are ${Object.keys(STEPS).join(", ")}.`);
  return run();
}

if (process.argv[1] === import.meta.filename) await main();
