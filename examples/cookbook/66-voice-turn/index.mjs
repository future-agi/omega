/**
 * Cookbook 66: one voice turn. Speech in, a tool-calling agent in the middle, speech out.
 *
 * runOmegaVoiceTurn transcribes the caller's audio with a speech provider, hands the transcript to
 * your agent, and synthesizes the agent's answer back to audio. It can also time each stage against a
 * mouth-to-ear latency budget and tell you when a turn was too slow. streamOmegaVoiceTurn runs the same
 * three stages as a stream of events, for a UI that shows "listening, thinking, speaking".
 *
 * Keyless by default: a stand-in speech provider turns bytes into text and back, a scripted model plays
 * the LLM, and a simulated clock makes the latency decisions repeatable. With OMEGA_LIVE_VERTEX=1 the
 * agent runs on Gemini through Vertex AI (three model calls at most, first turn only). Speech stays fake either way.
 *
 *     node examples/cookbook/66-voice-turn/index.mjs
 */
import { InMemoryTraceSink, runAgent, runOmegaVoiceTurn, streamOmegaVoiceTurn, tool } from "@omega/core";
import { isMain } from "../_shared/fixtures.mjs";
import { isLive, liveOrScripted, toolOutputs } from "@omega/core/testing";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

// 1. A stand-in speech provider. Real STT turns sound into text and real TTS turns text into sound;
//    this one treats the "audio" as UTF-8 bytes of the words, so a test can read what was said. It
//    records every call, and when given a clock it advances it, as if each stage took that long.
export function createFakeSpeech({ clock, sttMs = 180, ttsMs = 240 } = {}) {
  const calls = { transcribe: [], synthesize: [] };
  return {
    id: "fake-speech",
    supports: ["audio", "text"],
    calls,
    async transcribe({ audio, mimeType, language }) {
      clock?.advance(sttMs);
      const text = decoder.decode(audio);
      calls.transcribe.push({ bytes: audio.byteLength, mimeType, language, text });
      return { text };
    },
    async synthesize({ text, voice = "default", format = "wav" }) {
      clock?.advance(ttsMs);
      calls.synthesize.push({ text, voice, format });
      return { audio: encoder.encode(text), format, contentType: `audio/${format}` };
    }
  };
}

/** What a microphone capture of `words` looks like to the fake speech provider. */
export const recordUtterance = (words) => encoder.encode(words);
export const speakerHears = (audio) => decoder.decode(audio);

/** A clock you move by hand, so stage timings do not depend on how fast this machine is. */
export function createSimulatedClock() {
  let now = 0;
  return { now: () => now, advance: (ms) => { now += ms; } };
}

// 2. The agent in the middle: a branch-hours assistant with one tool. The scripted model calls the
//    tool on its first turn and answers from the tool's result on its second.
const BRANCH_HOURS = { mission: { opens: "09:00", closes: "18:00" }, soma: { opens: "10:00", closes: "20:00" } };

export const branchHours = tool({
  name: "branch_hours",
  description: "Today's opening hours for one branch.",
  inputSchema: { branch: { type: "string", enum: Object.keys(BRANCH_HOURS) } },
  execute: ({ branch }) => ({ branch, ...BRANCH_HOURS[branch] })
});

export function createModel() {
  return liveOrScripted({
    scripted: {
      id: "scripted-voice-desk",
      turns: [
        { content: "", toolCalls: [{ id: "call_hours", name: "branch_hours", arguments: { branch: "mission" } }] },
        (request) => {
          const hours = toolOutputs(request).find((item) => item.name === "branch_hours").output;
          return `The ${hours.branch} branch is open until ${hours.closes} today.`;
        }
      ]
    },
    maxCalls: 3
  });
}

const VOICE_DESK = {
  name: "Voice desk",
  instructions:
    "You answer phone calls for a bank. Call branch_hours for any question about opening times. " +
    "Answer in one short spoken sentence with no markdown, because it will be read aloud."
};

// 3. One voice turn: STT, then the agent, then TTS. The `run` callback is where your agent goes; it
//    gets the transcript and returns the text to speak. With `latencySlo` the turn times each stage
//    (on `clock`) and returns the governor's verdict: PASS, DEGRADE (one stage over its cap) or
//    BREACH (the whole turn over budget).
export const LATENCY_SLO = { mouthToEarMs: 1500, perStageMs: { stt: 300, llm: 800, tts: 300 }, degradeModel: "a-faster-model" };

export async function runVoiceTurn({
  audio = recordUtterance("what time does the mission branch close today"),
  model = createModel(),
  clock = isLive() ? undefined : createSimulatedClock(),
  llmMs = 650,
  speech = createFakeSpeech({ clock }),
  traceSink = new InMemoryTraceSink(),
  signal
} = {}) {
  let agentRun;
  const turn = await runOmegaVoiceTurn({
    speech,
    audio,
    transcribe: { mimeType: "audio/wav", language: "en" },
    synthesize: { voice: "calm", format: "wav" },
    run: async (transcript, options) => {
      agentRun = await runAgent({ ...VOICE_DESK, model: model.id, tools: [branchHours] }, transcript, {
        providers: [model], maxTurns: 1, trace: traceSink,
        // traceParent joins this run to the turn's trace; the runtime picks its own run id, so options.runId stays a label on the event.
        run: { traceParent: { traceId: options.traceId, spanId: crypto.randomUUID().replaceAll("-", "").slice(0, 16), sampled: true },
          ...(options.signal !== undefined ? { signal: options.signal } : {}) }
      });
      clock?.advance(llmMs);
      return agentRun.content;
    },
    latencySlo: LATENCY_SLO,
    ...(clock !== undefined ? { clock: clock.now } : {}),
    traceSink,
    ...(signal !== undefined ? { signal } : {})
  });
  return { turn, agentRun, speech, model, traceSink };
}

// 4. The same turn as a stream of stage events. It synthesizes the whole answer once the model finishes,
//    and it times stages only with `latencySlo`, which this one leaves out.
export async function streamVoiceTurn({ audio = recordUtterance("when does the soma branch open"), model, speech = createFakeSpeech() } = {}) {
  model ??= liveOrScripted({
    scripted: {
      id: "scripted-voice-stream",
      stream: true,
      turns: [
        { content: "", toolCalls: [{ id: "call_soma", name: "branch_hours", arguments: { branch: "soma" } }] },
        (request) => `The soma branch opens at ${toolOutputs(request).at(-1).output.opens} today.`
      ]
    },
    maxCalls: 3
  });
  const events = [];
  for await (const event of streamOmegaVoiceTurn({
    speech,
    audio,
    run: async (transcript, options) =>
      (await runAgent({ ...VOICE_DESK, model: model.id, tools: [branchHours] }, transcript, {
        providers: [model], maxTurns: 1,
        run: { ...(options.onModelStreamEvent !== undefined ? { onModelStreamEvent: options.onModelStreamEvent } : {}) }
      })).content
  })) {
    events.push(event);
  }
  return { events, speech, model };
}

/** "turn.started > … > response.delta x7 > …": stage events in order, repeats counted, raw model events left out. */
export function summarizeStages(events) {
  const kinds = events.map((event) => event.kind.replace(/^voice\./, "")).filter((kind) => kind !== "response.model_event");
  const runs = [];
  for (const kind of kinds) {
    if (runs.at(-1)?.kind === kind) runs.at(-1).count += 1;
    else runs.push({ kind, count: 1 });
  }
  return runs.map(({ kind, count }) => (count > 1 ? `${kind} x${count}` : kind)).join(" > ");
}

if (isMain(import.meta.url)) {
  const { turn, agentRun } = await runVoiceTurn();
  console.log(`heard: "${turn.transcript}"`);
  for (const call of agentRun.toolResults) console.log(`tool ${call.name} ok=${call.ok} ->`, JSON.stringify(call.content));
  console.log(`said: "${turn.responseText}" (${turn.responseAudio.byteLength} bytes of ${turn.audioContentType})`);
  const decision = turn.latencyDecision;
  console.log(`latency: ${decision.kind}, ${decision.totalMs} ms of ${decision.slo.mouthToEarMs} ms (${decision.samples.map((s) => `${s.stage} ${s.elapsedMs}`).join(", ")})`);
  if (isLive()) {
    console.log("live run: the slow turn and the streamed turn are skipped to stay within the live call budget");
  } else {
    const slow = (await runVoiceTurn({ llmMs: 950 })).turn.latencyDecision;
    console.log(`slow model turn: ${slow.kind}, ${slow.offendingStage} took ${slow.offendingStageMs} ms (cap ${slow.offendingStageBudgetMs}); switch to ${slow.recommendedModel}`);
    const { events } = await streamVoiceTurn();
    console.log("streamed turn:", summarizeStages(events));
  }
}
