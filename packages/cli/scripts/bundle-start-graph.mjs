// What `omega chat` may load before a person can type, and before the chat is ready. bundle.mjs checks it on every bundle.
//
// A file is read and compiled as a whole, so a start costs what its files weigh. A module joins the start when anything on
// it imports it with a statement; `await import(...)` at the place of use keeps it out.

const MEGABYTE = 1_000_000;

/** Entry modules of each stage, and the program text it may load, in MB per package. A package not named may not load. */
export const CHAT_START = [
  {
    stage: "the first screen",
    entries: [
      "cli/dist/index.js",
      "cli/dist/cli-fast-dispatch.js",
      "cli/dist/chat/tui/fast-boot.js",
    ],
    limits: {
      cli: 1.1, // 0.06 of it draw the star, 0.03 know how a key begins, so that none is shown
      ink: 0.3,
      react: 0.05,
      "react-reconciler": 0.5,
      "yoga-layout": 0.2,
      others: 0.25,
    },
  },
  {
    stage: "the chat",
    entries: ["cli/dist/chat-command.js", "cli/dist/chat/tui/App.js", "cli/dist/chat/tui/entry.js"],
    // Core was 13.06 in 1.16.2. In 1.17.4 it is spread over modules that the chat uses from the start: 0.04 reads the paths and
    // loops of a command line, also one for Windows, before it runs; 0.02 is in the background jobs, 0.02 in the sign-in to AWS.
    // The late support modules of the runtime count here too; the 2.2 MB per-file guard below keeps them out of one startup file.
    limits: {
      core: 13.2,
      cli: 14.7, // 0.01 of it reads the rules of a company for commands that another command starts
      memory: 3.2,
      "agent-harness": 0.6,
      bench: 0.35,
      others: 1,
    },
  },
];

/** What no chat start loads: name it where a chat needs it, at first use. */
const NEVER = [
  "agent-server",
  "studio-protocol/dist/index.js",
  "core/dist/index.js",
  "memory/dist/index.js",
  // Half a megabyte that most chats never ask for. Each of them is loaded by the first turn, plan, script or command that does.
  "cli/dist/chat/candidate-resolution.js",
  "cli/dist/chat/orchestration-script-host.js",
  "cli/dist/chat/realtime-status.js",
  "cli/dist/chat/setup-surface.js",
  "cli/dist/chat/task-tree-plan-fallback.js",
];

const packageOf = (input) =>
  /(?:^|\/)node_modules\/(?!\.pnpm\/)((?:@[^/]+\/)?[^/]+)(?!.*\/node_modules\/)/.exec(input)?.[1] ??
  /^packages\/([^/]+)\//.exec(input)?.[1] ??
  input;

/** The output files that load together with `entries`, each with the text of every package in it. */
export function loadedAtOnce(metafile, entries) {
  const { inputs, outputs } = metafile;
  const fileOf = new Map();
  for (const [file, { inputs: held }] of Object.entries(outputs))
    for (const [input, { bytesInOutput }] of Object.entries(held))
      if (bytesInOutput > 0) fileOf.set(input, file);
  const waiting = entries.map((entry) => {
    const input = Object.keys(inputs).find((name) => name === `packages/${entry}`);
    const file = input === undefined ? undefined : fileOf.get(input);
    if (file === undefined)
      throw new Error(`the bundle has no module packages/${entry}, which a chat start begins with`);
    return file;
  });
  const files = new Set();
  while (waiting.length > 0) {
    const file = waiting.pop();
    if (files.has(file)) continue;
    files.add(file);
    for (const { path, kind, external } of outputs[file].imports)
      if (kind === "import-statement" && external !== true && outputs[path] !== undefined)
        waiting.push(path);
  }
  return files;
}

/** Throws when a chat start loads more than {@link CHAT_START} names. Returns one line per stage. */
export function assertChatStart(metafile, stages = CHAT_START, never = NEVER) {
  const { outputs } = metafile;
  const before = new Set();
  return stages.map(({ stage, entries, limits }) => {
    const bytes = {};
    let total = 0;
    let count = 0;
    for (const file of loadedAtOnce(metafile, entries)) {
      if (before.has(file)) continue;
      before.add(file);
      count += 1;
      for (const [input, { bytesInOutput }] of Object.entries(outputs[file].inputs)) {
        const barred =
          bytesInOutput > 0 && never.find((name) => input.startsWith(`packages/${name}`));
        if (barred)
          throw new Error(
            `omega chat would load packages/${barred} before ${stage} is ready (${input} in ${file})`,
          );
        const name = Object.hasOwn(limits, packageOf(input)) ? packageOf(input) : "others";
        bytes[name] = (bytes[name] ?? 0) + bytesInOutput;
        total += bytesInOutput;
      }
    }
    const over = Object.entries(bytes).filter(
      ([name, size]) => size > (limits[name] ?? 0) * MEGABYTE,
    );
    if (over.length > 0) {
      const found = over.map(
        ([name, size]) => `${name} ${(size / MEGABYTE).toFixed(2)} MB (limit ${limits[name] ?? 0})`,
      );
      throw new Error(
        `omega chat loads more before ${stage} is ready than packages/cli/scripts/bundle-start-graph.mjs allows: ` +
          `${found.join(", ")}. Load the new part where it is used, with await import(...), or raise the limit with a reason.`,
      );
    }
    return `${stage}: ${(total / MEGABYTE).toFixed(1)} MB in ${count} files`;
  });
}
