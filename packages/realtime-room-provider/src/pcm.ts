/**
 * 16-bit PCM and WAV helpers for the LiveKit audio binding: encode an utterance as WAV for
 * speech-to-text, decode text-to-speech audio for a room's audio source, and measure a frame's level
 * for voice-activity detection.
 *
 * Every `Int16Array` these functions return owns its buffer from offset 0. LiveKit's `AudioFrame`
 * hands its whole underlying buffer to the native client, so a view into a larger buffer would send
 * the wrong samples.
 */

/** Decoded PCM: interleaved 16-bit samples, their rate and channel count. */
export interface Pcm16Audio {
  readonly samples: Int16Array;
  readonly sampleRate: number;
  readonly channels: number;
}

const WAV_HEADER_BYTES = 44;
const FORMAT_PCM = 1;
const FORMAT_IEEE_FLOAT = 3;
const FORMAT_EXTENSIBLE = 0xfffe;
const SILENCE_FLOOR_DBFS = -120;

/** Mono or interleaved 16-bit PCM as a WAV file (44-byte header, PCM format). */
export function encodeWav(samples: Int16Array, sampleRate: number, channels = 1): Uint8Array {
  const dataBytes = samples.length * 2;
  const wav = new Uint8Array(WAV_HEADER_BYTES + dataBytes);
  const view = new DataView(wav.buffer);
  writeAscii(wav, 0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(wav, 8, "WAVE");
  writeAscii(wav, 12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, FORMAT_PCM, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * channels * 2, true);
  view.setUint16(32, channels * 2, true);
  view.setUint16(34, 16, true);
  writeAscii(wav, 36, "data");
  view.setUint32(40, dataBytes, true);
  for (let index = 0; index < samples.length; index += 1) {
    view.setInt16(WAV_HEADER_BYTES + index * 2, samples[index] ?? 0, true);
  }
  return wav;
}

/**
 * Decode a WAV file with 16-bit PCM or 32-bit float samples. The data chunk is found by walking the
 * chunks; when its size is a streaming placeholder (larger than what follows), the rest of the
 * bytes are the data.
 */
export function decodeWav(bytes: Uint8Array): Pcm16Audio {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.byteLength < 12 || readAscii(bytes, 0) !== "RIFF" || readAscii(bytes, 8) !== "WAVE") {
    throw new Error("The audio is not a WAV file (no RIFF/WAVE header).");
  }
  let format: { readonly code: number; readonly channels: number; readonly sampleRate: number; readonly bits: number } | undefined;
  let offset = 12;
  while (offset + 8 <= bytes.byteLength) {
    const id = readAscii(bytes, offset);
    const size = view.getUint32(offset + 4, true);
    const body = offset + 8;
    if (id === "fmt ") {
      const code = view.getUint16(body, true);
      format = {
        // WAVE_FORMAT_EXTENSIBLE names the real format in the first two bytes of its sub-format GUID.
        code: code === FORMAT_EXTENSIBLE && size >= 26 ? view.getUint16(body + 24, true) : code,
        channels: view.getUint16(body + 2, true),
        sampleRate: view.getUint32(body + 4, true),
        bits: view.getUint16(body + 14, true)
      };
    } else if (id === "data") {
      if (format === undefined) {
        throw new Error("The WAV file has its data chunk before its fmt chunk.");
      }
      const available = bytes.byteLength - body;
      const length = size > 0 && size <= available ? size : available;
      return { samples: wavSamples(bytes.subarray(body, body + length), format.code, format.bits), sampleRate: format.sampleRate, channels: format.channels };
    }
    // Chunks are padded to an even number of bytes.
    offset = body + size + (size % 2);
  }
  throw new Error("The WAV file has no data chunk.");
}

/**
 * Text-to-speech audio as PCM: WAV by its header, or raw 16-bit little-endian PCM (`audio/pcm`,
 * OpenAI's `pcm` format) at `pcmSampleRate`, mono. `audio/L16` is big-endian and uses its rate and
 * channels parameters, defaulting to `pcmSampleRate` and mono when omitted. Compressed formats
 * (MP3, Opus) are refused: ask the speech provider for `wav` or `pcm`.
 */
export function decodeSpeechAudio(audio: Uint8Array, contentType: string, pcmSampleRate = 24_000): Pcm16Audio {
  const parameters = contentType.split(";");
  const type = parameters[0]?.trim().toLowerCase() ?? "";
  if (type === "audio/pcm" || type === "audio/raw") {
    return { samples: pcm16FromBytes(audio), sampleRate: pcmSampleRate, channels: 1 };
  }
  if (type === "audio/l16") {
    let sampleRate = pcmSampleRate;
    let channels = 1;
    for (const parameter of parameters.slice(1)) {
      const separator = parameter.indexOf("=");
      const name = (separator === -1 ? parameter : parameter.slice(0, separator)).trim().toLowerCase();
      if (name !== "rate" && name !== "channels") {
        continue;
      }
      const value = separator === -1 ? "" : parameter.slice(separator + 1).trim().replace(/^"(\d+)"$/, "$1");
      const parsed = Number(value);
      if (!/^\d+$/.test(value) || !Number.isSafeInteger(parsed) || parsed <= 0) {
        throw new Error(`Invalid L16 ${name}: expected a positive integer.`);
      }
      if (name === "rate") {
        sampleRate = parsed;
      } else {
        channels = parsed;
      }
    }
    const samples = new Int16Array(Math.floor(audio.byteLength / 2));
    const view = new DataView(audio.buffer, audio.byteOffset, audio.byteLength);
    for (let index = 0; index < samples.length; index += 1) {
      samples[index] = view.getInt16(index * 2, false);
    }
    return { samples, sampleRate, channels };
  }
  if (type.includes("wav") || type === "audio/vnd.wave" || readAscii(audio, 0) === "RIFF") {
    return decodeWav(audio);
  }
  throw new Error(`Cannot play ${contentType} audio: ask the speech provider for wav or pcm.`);
}

/** Little-endian 16-bit PCM bytes as an `Int16Array` that owns its buffer. A trailing odd byte is dropped. */
export function pcm16FromBytes(bytes: Uint8Array): Int16Array {
  const samples = new Int16Array(Math.floor(bytes.byteLength / 2));
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let index = 0; index < samples.length; index += 1) {
    samples[index] = view.getInt16(index * 2, true);
  }
  return samples;
}

/** Interleaved samples averaged down to one channel, in a new array. */
export function toMonoPcm16(samples: Int16Array, channels: number): Int16Array {
  if (channels <= 1) {
    return Int16Array.from(samples);
  }
  const frames = Math.floor(samples.length / channels);
  const mono = new Int16Array(frames);
  for (let frame = 0; frame < frames; frame += 1) {
    let sum = 0;
    for (let channel = 0; channel < channels; channel += 1) {
      sum += samples[frame * channels + channel] ?? 0;
    }
    mono[frame] = Math.round(sum / channels);
  }
  return mono;
}

/** Mono samples from one rate to another by linear interpolation, in a new array. Good enough for speech. */
export function resamplePcm16(samples: Int16Array, fromRate: number, toRate: number): Int16Array {
  if (fromRate === toRate || samples.length === 0) {
    return Int16Array.from(samples);
  }
  const length = Math.round((samples.length * toRate) / fromRate);
  const output = new Int16Array(length);
  const step = fromRate / toRate;
  const last = samples.length - 1;
  for (let index = 0; index < length; index += 1) {
    const position = index * step;
    const left = Math.min(Math.floor(position), last);
    const right = Math.min(left + 1, last);
    const fraction = position - left;
    output[index] = Math.round((samples[left] ?? 0) * (1 - fraction) + (samples[right] ?? 0) * fraction);
  }
  return output;
}

/** A frame's RMS level in dBFS: 0 is full scale, silence reads -120. */
export function frameLevelDbfs(samples: Int16Array): number {
  if (samples.length === 0) {
    return SILENCE_FLOOR_DBFS;
  }
  let sumOfSquares = 0;
  for (const sample of samples) {
    const normalized = sample / 32768;
    sumOfSquares += normalized * normalized;
  }
  const rms = Math.sqrt(sumOfSquares / samples.length);
  return rms === 0 ? SILENCE_FLOOR_DBFS : Math.max(SILENCE_FLOOR_DBFS, 20 * Math.log10(rms));
}

function wavSamples(data: Uint8Array, code: number, bits: number): Int16Array {
  if (code === FORMAT_PCM && bits === 16) {
    return pcm16FromBytes(data);
  }
  if (code === FORMAT_IEEE_FLOAT && bits === 32) {
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    const samples = new Int16Array(Math.floor(data.byteLength / 4));
    for (let index = 0; index < samples.length; index += 1) {
      const value = Math.max(-1, Math.min(1, view.getFloat32(index * 4, true)));
      samples[index] = Math.round(value * 32767);
    }
    return samples;
  }
  throw new Error(`Unsupported WAV sample format: ${bits}-bit, format code ${code}. Use 16-bit PCM or 32-bit float.`);
}

function writeAscii(target: Uint8Array, offset: number, text: string): void {
  for (let index = 0; index < text.length; index += 1) {
    target[offset + index] = text.charCodeAt(index);
  }
}

function readAscii(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(...bytes.subarray(offset, offset + 4));
}
