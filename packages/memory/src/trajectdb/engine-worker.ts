/**
 * What the thread of `engine.ts` runs: one TrajectDB database in memory, read from or written to a sealed file.
 *
 * The thread is started on this function's own text, so it works the same from a folder of modules, from the CLI's
 * bundle and from a bundle of somebody else, which would all look for a worker's file in another place. Therefore the
 * function uses nothing from outside itself except types.
 */

/** A row: its id and its text. */
export type TrajectDbRow = readonly [id: string, content: string];

/** An open file with sealed bytes: `start`, which is not sealed but cannot be changed, then iv, tag and the sealed body. */
export interface SealedFile {
  readonly fd: number;
  readonly key: Uint8Array;
  readonly start: Uint8Array;
}

/** The questions and the type of each answer. */
export interface EngineCalls {
  /** Save rows in the database, which is a new one at the first call. */
  remember(rows: readonly TrajectDbRow[]): void;
  /** Write the database into the file. Answers with the file's size. */
  write(file: SealedFile): number;
  /** Open the database in the file. Answers false when a byte of it is not as it was written. */
  read(file: SealedFile): boolean;
  /** The next rows of the database that was read; none are left when the list is empty. */
  next(): TrajectDbRow[];
}

/** The C interface of the engine, as far as it is used here. Pointers and lengths are 32-bit numbers. */
interface EngineExports {
  readonly memory: WebAssembly.Memory;
  traject_edge_alloc(length: number): number;
  traject_edge_dealloc(pointer: number, length: number): void;
  traject_edge_last_error(): number;
  traject_edge_open(): number;
  traject_edge_open_bytes(pointer: number, length: number): number;
  traject_edge_save_bytes(database: number, lengthPointer: number): number;
  traject_edge_exec_json(database: number, pointer: number, length: number): number;
  traject_edge_free_str(pointer: number): void;
}

export function engineWorker(load: NodeJS.Require): void {
  const { createCipheriv, createDecipheriv, randomBytes } = load(
    "node:crypto",
  ) as typeof import("node:crypto");
  const { readFileSync, writeSync } = load("node:fs") as typeof import("node:fs");
  const { parentPort, workerData } = load(
    "node:worker_threads",
  ) as typeof import("node:worker_threads");
  const { brotliDecompressSync } = load("node:zlib") as typeof import("node:zlib");

  const [CIPHER, IV_BYTES, TAG_BYTES] = ["aes-256-gcm" as const, 12, 16];
  /** The rows of one answer: few enough that the thread that asked is not held up by them. */
  const ANSWER_CHARACTERS = 256 * 1024;

  const module = new WebAssembly.Module(brotliDecompressSync(Buffer.from(workerData, "base64")));
  const engine = new WebAssembly.Instance(module).exports as unknown as EngineExports;
  let database = 0;
  let rows: TrajectDbRow[] = [];
  let given = 0;

  /** The zero-ended text at `pointer`. */
  function textAt(pointer: number): string {
    const memory = Buffer.from(engine.memory.buffer);
    return memory.toString("utf8", pointer, memory.indexOf(0, pointer));
  }

  function lastError(): Error {
    const pointer = engine.traject_edge_last_error() >>> 0;
    return new Error(`TrajectDB: ${pointer === 0 ? "unknown error" : textAt(pointer)}`);
  }

  /** Call `use` with the place of a copy of `bytes` in the engine's memory; the copy is removed afterwards. */
  function withInput(bytes: Uint8Array, use: (pointer: number) => number): number {
    const pointer = engine.traject_edge_alloc(bytes.length) >>> 0;
    if (pointer === 0) throw new RangeError("TrajectDB has no memory left.");
    new Uint8Array(engine.memory.buffer, pointer, bytes.length).set(bytes);
    const answer = use(pointer) >>> 0;
    engine.traject_edge_dealloc(pointer, bytes.length);
    if (answer === 0) throw lastError();
    return answer;
  }

  function run(operation: object): { readonly rows?: unknown } {
    const input = Buffer.from(JSON.stringify(operation), "utf8");
    const answer = withInput(input, (pointer) =>
      engine.traject_edge_exec_json(database, pointer, input.length),
    );
    const text = textAt(answer);
    engine.traject_edge_free_str(answer);
    return JSON.parse(text) as { readonly rows?: unknown };
  }

  const calls: EngineCalls = {
    remember(more) {
      database ||= engine.traject_edge_open() >>> 0;
      for (const [id, content] of more) run({ op: "remember", id, user_id: "omega", content });
    },
    write({ fd, key, start }) {
      const lengthPointer = engine.traject_edge_alloc(4) >>> 0;
      const pointer = engine.traject_edge_save_bytes(database, lengthPointer) >>> 0;
      if (pointer === 0) throw lastError();
      const length = new DataView(engine.memory.buffer).getUint32(lengthPointer, true);
      const iv = randomBytes(IV_BYTES);
      const cipher = createCipheriv(CIPHER, key, iv, { authTagLength: TAG_BYTES });
      cipher.setAAD(start);
      const body = cipher.update(new Uint8Array(engine.memory.buffer, pointer, length));
      cipher.final();
      let size = 0;
      for (const part of [start, iv, cipher.getAuthTag(), body]) {
        for (let done = 0; done < part.length; ) done += writeSync(fd, part, done);
        size += part.length;
      }
      return size;
    },
    read({ fd, key, start }) {
      const file = readFileSync(fd);
      const [ivAt, tagAt] = [start.length, start.length + IV_BYTES];
      const bodyAt = tagAt + TAG_BYTES;
      if (file.length < bodyAt || !file.subarray(0, ivAt).equals(start)) return false;
      const decipher = createDecipheriv(CIPHER, key, file.subarray(ivAt, tagAt), {
        authTagLength: TAG_BYTES,
      });
      decipher.setAAD(start);
      decipher.setAuthTag(file.subarray(tagAt, bodyAt));
      const plain = decipher.update(file.subarray(bodyAt));
      try {
        decipher.final();
      } catch {
        return false;
      }
      database = withInput(plain, (pointer) =>
        engine.traject_edge_open_bytes(pointer, plain.length),
      );
      rows = run({ op: "query_sql", sql: "SELECT id, content FROM memories" })
        .rows as TrajectDbRow[];
      return true;
    },
    next() {
      const from = given;
      for (let size = 0; given < rows.length && size < ANSWER_CHARACTERS; given += 1)
        size += (rows[given] as TrajectDbRow)[1].length;
      return rows.slice(from, given);
    },
  };

  parentPort?.on("message", ([name, input]: [keyof EngineCalls, never]) => {
    try {
      parentPort.postMessage({ answer: calls[name](input) });
    } catch (error) {
      const { message, code } = error as NodeJS.ErrnoException;
      parentPort.postMessage({
        failed: {
          message,
          code,
          memory: error instanceof RangeError || error instanceof WebAssembly.RuntimeError,
        },
      });
    }
  });
}
