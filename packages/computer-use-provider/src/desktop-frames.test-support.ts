/**
 * Shared fixtures for the pushed-frames tests: structurally whole JPEG and PNG stand-ins (the structure the host
 * checks, not decodable pixels), the wire format, and a stand-in capture process.
 */
import type { CommandOptions, CommandResult, CommandRunner, StreamingProcess, StreamRunner } from "./command-runner.js";
import type { ComputerFrame } from "./desktop.js";
import { DockerDesktop } from "./docker-desktop.js";

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

/** The CRC-32 a PNG chunk carries over its type and data. */
export function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (const byte of bytes) c = CRC_TABLE[(c ^ byte) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

const u32 = (value: number): number[] => [(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff];

/** One PNG chunk: length, type, data, CRC over type and data. `crc` overrides the right checksum. */
export function pngChunk(type: string, data: readonly number[], crc?: number): number[] {
  const body = [...new TextEncoder().encode(type), ...data];
  return [...u32(data.length), ...body, ...u32(crc ?? crc32(Uint8Array.from(body)))];
}

/** A structurally whole PNG: signature, IHDR holding the size, one IDAT chunk (seed byte, then `padding` bytes), IEND. */
export function png(width: number, height: number, seed: number, padding = 0, idat?: readonly number[]): Uint8Array {
  return Uint8Array.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    ...pngChunk("IHDR", [...u32(width), ...u32(height), 8, 2, 0, 0, 0]),
    ...pngChunk("IDAT", idat ?? [seed & 0xff, ...new Array<number>(padding).fill(7)]),
    ...pngChunk("IEND", [])
  ]);
}

/** A structurally whole JPEG: SOI, a SOF0 holding the size, an SOS header, entropy bytes (seed, then `padding`), EOI. */
export function jpeg(width: number, height: number, seed: number, padding = 0): Uint8Array {
  const sof = [0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 0xff, width >> 8, width & 0xff, 0x03, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1];
  const sos = [0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00];
  const low = seed & 0xff;
  const high = low === 0xff ? 0 : (seed >> 8) & 0xff; // 0xff in entropy data is always followed by 0x00
  return Uint8Array.from([0xff, 0xd8, ...sof, ...sos, low, high, ...new Array<number>(padding).fill(7), 0xff, 0xd9]);
}

/** One wire frame: a header line, then exactly the frame's bytes. */
export function wire(body: Uint8Array): Uint8Array {
  const head = new TextEncoder().encode(`OMEGA-FRAME ${body.length}\n`);
  return Uint8Array.from([...head, ...body]);
}

/** The seed a test frame carries (see {@link png} and {@link jpeg}). */
export const seedOf = (frame: ComputerFrame): number => (frame.format === "png" ? frame.bytes[41]! : frame.bytes[frame.bytes.length - 4]!);

export function standIn() {
  const spawns: (readonly string[])[] = [];
  let live = 0;
  let kills = 0;
  let sink: ((chunk: Uint8Array) => void) | undefined;
  let exit: ((code: number | null, stderr: string) => void) | undefined;
  const streamRunner: StreamRunner = (argv) => {
    spawns.push(argv);
    live += 1;
    let ended = false;
    const end = (code: number | null, stderr: string) => {
      if (ended) return;
      ended = true;
      live -= 1;
      exit?.(code, stderr);
    };
    const process: StreamingProcess = {
      onStdout(callback) { sink = callback; },
      onExit(callback) { exit = callback; },
      kill() { kills += 1; end(null, ""); }
    };
    return process;
  };
  return {
    streamRunner,
    spawns,
    emit: (bytes: Uint8Array) => sink?.(bytes),
    die: (code: number, stderr: string) => { live -= 1; exit?.(code, stderr); },
    get live() { return live; },
    get kills() { return kills; }
  };
}

export function setup(options: { reply?: (argv: readonly string[]) => Partial<CommandResult>; desktop?: ConstructorParameters<typeof DockerDesktop>[0] } = {}) {
  const standin = standIn();
  const calls: (readonly string[])[] = [];
  const runner: CommandRunner = async (argv: readonly string[], _options: CommandOptions) => {
    calls.push(argv);
    return { code: 0, stdout: new Uint8Array(), stderr: "", timedOut: false, ...options.reply?.(argv) };
  };
  const desktop = new DockerDesktop({ name: "cu-frames", runner, streamRunner: standin.streamRunner, readyPollMs: 1, ...options.desktop });
  return { desktop, standin, calls };
}
