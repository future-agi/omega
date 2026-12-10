/**
 * A stand-in speech service for the keyless LiveKit voice tests, in place of a speech server.
 *
 * Real audio has to cross the stand-in room, so the stand-in cannot treat audio as the bytes of the
 * words, as the other speech fakes do: the room re-frames, resamples and pads it with silence. It
 * speaks each sentence it is given as a pure tone of its own pitch instead (the first sentence at
 * 300 Hz, the next at 450 Hz, and so on), as a 16 kHz WAV file. To transcribe, it finds the loud part
 * of the audio, measures its pitch from the zero crossings, and answers with the sentence spoken at
 * that pitch. So a transcript comes back only when the audio really carried that sentence's tone.
 */
import type { OmegaSpeechProvider } from "@omega/core";
import { decodeWav, encodeWav, toMonoPcm16 } from "@omega/realtime-room-provider";

const RATE = 16_000;
const FIRST_HZ = 300;
const STEP_HZ = 150;

export interface StandInSpeech extends OmegaSpeechProvider {
  /** Every request, in order: what was spoken, and what was transcribed at which pitch. */
  readonly calls: { readonly api: "speech" | "transcriptions"; readonly text: string; readonly hz?: number }[];
}

export function createStandInSpeech(): StandInSpeech {
  const sentences: string[] = [];
  const calls: StandInSpeech["calls"] = [];
  const pitchOf = (text: string) => {
    if (!sentences.includes(text)) sentences.push(text);
    return FIRST_HZ + STEP_HZ * sentences.indexOf(text);
  };
  return {
    id: "stand-in-speech",
    supports: ["audio", "text"],
    calls,
    async synthesize({ text }) {
      const hz = pitchOf(text);
      calls.push({ api: "speech", text, hz });
      const samples = new Int16Array(RATE); // one second of tone
      for (let index = 0; index < samples.length; index += 1) {
        samples[index] = Math.round(Math.sin((2 * Math.PI * hz * index) / RATE) * 0.3 * 32767);
      }
      return { audio: encodeWav(samples, RATE), format: "wav", contentType: "audio/wav" };
    },
    async transcribe({ audio }) {
      const bytes = audio instanceof Uint8Array ? audio : new Uint8Array(audio instanceof Blob ? await audio.arrayBuffer() : audio);
      const wav = decodeWav(bytes);
      const hz = pitch(toMonoPcm16(wav.samples, wav.channels), wav.sampleRate);
      const index = Math.round((hz - FIRST_HZ) / STEP_HZ);
      const text = Math.abs(hz - (FIRST_HZ + STEP_HZ * index)) < STEP_HZ / 3 ? sentences[index] ?? "" : "";
      calls.push({ api: "transcriptions", text, hz: Math.round(hz) });
      return { text };
    }
  };
}

/** The pitch of the loud part of `samples`, from its zero crossings. 0 when nothing is loud. */
function pitch(samples: Int16Array, rate: number): number {
  const loud = 0.05 * 32767;
  let first = -1;
  let last = -1;
  samples.forEach((sample, index) => {
    if (Math.abs(sample) > loud) {
      if (first < 0) first = index;
      last = index;
    }
  });
  if (first < 0 || last <= first) return 0;
  let crossings = 0;
  for (let index = first + 1; index <= last; index += 1) {
    if ((samples[index - 1]! < 0) !== (samples[index]! < 0)) crossings += 1;
  }
  return crossings / 2 / ((last - first) / rate);
}
