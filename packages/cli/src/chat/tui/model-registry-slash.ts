/**
 * The TUI side of the model registry: `/model add`, `/model edit <id> --context 1m`, `/models import`,
 * `/provider add`, `/provider discover <id>`, `/provider list` … run the same commands as `omega models …` and
 * `omega providers …` (models-registry-command.ts) and print their receipts in the transcript.
 *
 * When a form is missing what it needs (`/model add` alone, `/provider add` alone, `/models import` alone) it asks
 * for each piece inline: the question is a system line, the next line typed answers it. A slash command typed
 * instead cancels the prompt and runs as usual; `cancel` just cancels.
 *
 * Credential values, including the new key for `/provider rotate`, are collected in a dedicated masked overlay, so a
 * key never passes through the composer, its saved draft, input history or the transcript. `/provider add` alone opens
 * the screen for a service with its own address (OwnServiceScreen.tsx); the questions here are for its other forms.
 */
import { isEnvironmentVariableName } from "../../environment-variable-name.js";
import { looksLikeSecretValue, looksLikeTypedKey } from "../credential-value.js";
import { baseUrlCharacterProblem, baseUrlProblem } from "../../connect/model-registry-overlay.js";
import { providerIdFromBaseUrl } from "../../models-registry-command.js";
import { ownField } from "../../own-fields.js";

export interface ModelRegistrySlashHost {
  /** Echo what the person typed (an answer, or the command). */
  readonly echo: (text: string) => void;
  /** A system line (a question or a receipt). */
  readonly say: (text: string) => void;
  /** Run `models …` / `providers …` argv and return everything it printed. The second argument is private stdin. */
  readonly run: (argv: readonly string[], stdin?: string) => Promise<string>;
  /** Open a masked credential overlay for the current wizard question. */
  readonly requestSecret?: (prompt: string, provider?: string, optional?: boolean) => void;
  /** What the message box says while a question waits for its answer; undefined when none does. */
  readonly asks?: (words: string | undefined) => void;
}

interface Question {
  readonly key: string;
  readonly ask: string;
  /** The same in a few words, for the empty message box. */
  readonly box?: string;
  /** Undefined: an answer is required. A string: what Enter means. */
  readonly optional?: string;
  /** Skip this question unless the current answers satisfy the predicate. */
  readonly when?: (answers: Readonly<Record<string, string>>) => boolean;
  /** This answer is collected by the host's masked overlay, not the composer. */
  readonly secret?: boolean;
  /** An error text for an unusable answer (the question is asked again), or undefined. */
  readonly check?: (
    answer: string,
    answers: Readonly<Record<string, string>>,
  ) => string | undefined;
  /** Do not echo the answer (it was refused as key-shaped, or echoing it adds nothing). */
  readonly quiet?: (answer: string) => boolean;
}

interface Wizard {
  readonly title: string;
  readonly questions: readonly Question[];
  readonly build: (answers: Readonly<Record<string, string>>) => readonly string[];
  /** The value to pass to a `--key-stdin` command, never as an argv item. */
  readonly secret?: (answers: Readonly<Record<string, string>>) => string | undefined;
  /** Provider label for the masked overlay. */
  readonly secretProvider?: (answers: Readonly<Record<string, string>>) => string | undefined;
}

const KEY_SHAPED =
  "That looks like a key, not a variable name, so it was not saved. Type the variable's NAME.";

/** Said where a name, a model or a number was asked for, and a key came. */
const NOT_A_KEY = "That looks like a key, so it was not used and not shown.";

function hasPositional(argv: readonly string[], from: number): boolean {
  return firstPositional(argv, from) !== undefined;
}

function firstPositional(argv: readonly string[], from: number): string | undefined {
  for (let i = from; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg.startsWith("--")) {
      if (!arg.includes("=") && argv[i + 1] !== undefined && !argv[i + 1]!.startsWith("--")) i += 1;
      continue;
    }
    return arg;
  }
  return undefined;
}

function prices(answer: string): [string, string] | undefined {
  const parts = answer
    .trim()
    .split(/[\s,/]+/)
    .filter((part) => part !== "");
  if (
    parts.length !== 2 ||
    parts.some((part) => !Number.isFinite(Number(part)) || Number(part) < 0)
  )
    return undefined;
  return [parts[0]!, parts[1]!];
}

/** A provider in the project's file can name a variable only, and the key itself is never typed where it is shown. */
function customCredentialQuestions(isForProject: boolean): readonly Question[] {
  if (!isForProject) {
    return [
      { key: "apiKey", ask: "Its key. Press Enter if it needs none.", secret: true, optional: "" },
    ];
  }
  return [
    {
      key: "authEnv",
      ask: "Which environment variable holds its key? Type the NAME, never the key itself. Enter if it needs none.",
      box: "a variable's name, or Enter for none",
      optional: "",
      check: (answer) =>
        answer === "" || isEnvironmentVariableName(answer)
          ? undefined
          : looksLikeSecretValue(answer)
            ? KEY_SHAPED
            : "That is not a variable name (letters, digits and _, not starting with a digit).",
      quiet: (answer) => answer !== "" && !isEnvironmentVariableName(answer),
    },
  ];
}

function builtInCredentialQuestions(provider: string): readonly Question[] {
  return [{ key: "apiKey", ask: `The key for ${provider}`, secret: true }];
}

const ROTATE_KEY_QUESTION = "The new key";

/** The prompts a registry slash form needs, or undefined when its argv already says enough to run. */
export function wizardFor(argv: readonly string[]): Wizard | undefined {
  const [family, sub] = argv;
  const rest = argv.slice(2);
  if (
    family === "models" &&
    sub === "add" &&
    (!hasPositional(argv, 2) ||
      !rest.some((arg) => arg === "--provider" || arg.startsWith("--provider=")))
  ) {
    const givenId = firstPositional(argv, 2);
    return {
      title: "Add a model to ~/.omega/models.json (cancel to stop)",
      questions: [
        ...(givenId === undefined
          ? [
              {
                key: "id",
                ask: "Model id? (exactly what the provider expects, e.g. gpt-9 or meta-llama/Llama-3.3-70B-Instruct)",
              },
            ]
          : []),
        {
          key: "provider",
          ask: "Provider? (a built-in vendor such as openai or anthropic, or a custom provider id)",
          check: (answer) =>
            /^[a-z0-9][a-z0-9._-]{0,63}$/.test(answer.toLowerCase())
              ? undefined
              : "A provider id is lower case letters, digits, '.', '_' or '-'.",
        },
        {
          key: "context",
          ask: "Context window in tokens? (e.g. 200k or 1m; Enter keeps the catalog's)",
          optional: "",
          check: (answer) =>
            answer === "" || /^\d+(\.\d+)?[kKmM]?$/.test(answer)
              ? undefined
              : "Type a token count such as 200000, 200k or 1m, or press Enter.",
        },
        {
          key: "price",
          ask: "Price per 1M tokens, input and output? (e.g. 3 15; Enter for price unknown)",
          optional: "",
          check: (answer) =>
            answer === "" || prices(answer) !== undefined
              ? undefined
              : "Type two numbers (USD per 1M input and output), or press Enter.",
        },
      ],
      build: (answers) => {
        const price = prices(answers.price ?? "");
        return [
          "models",
          "add",
          givenId ?? answers.id!,
          ...rest.filter((arg) => arg !== givenId),
          "--provider",
          answers.provider!.toLowerCase(),
          ...(answers.context ? ["--context", answers.context] : []),
          ...(price !== undefined ? ["--input-price", price[0], "--output-price", price[1]] : []),
        ];
      },
    };
  }
  if (family === "models" && sub === "import" && !hasPositional(argv, 2)) {
    return {
      title:
        "Import models (OpenAI /v1/models, OpenRouter, models.dev or LiteLLM JSON) — cancel to stop",
      questions: [
        {
          key: "source",
          ask: "Import from? (an https:// URL or a local file)",
          check: (answer) =>
            answer.startsWith("http://") ? "Imports use https:// only." : undefined,
        },
        {
          key: "provider",
          ask: "File the models under which provider? (Enter: the one the source names)",
          optional: "",
        },
        {
          key: "sourceProvider",
          ask: "For models.dev or LiteLLM, which of their providers? (Enter to skip)",
          optional: "",
        },
      ],
      build: (answers) => [
        "models",
        "import",
        answers.source!,
        ...rest,
        ...(answers.provider ? ["--provider", answers.provider.toLowerCase()] : []),
        ...(answers.sourceProvider ? ["--source-provider", answers.sourceProvider] : []),
      ],
    };
  }
  const givenProvider = firstPositional(argv, 2);
  const credentialFlags = ["--key-stdin", "--keyless", "--key", "--auth-env"];
  if (
    family === "providers" &&
    sub === "add" &&
    givenProvider !== undefined &&
    !rest.some((arg) => credentialFlags.includes(arg) || credentialFlags.some((flag) => arg.startsWith(`${flag}=`))) &&
    !rest.some((arg) => arg === "--openai-compatible" || arg.startsWith("--openai-compatible="))
  ) {
    return {
      title: `Add a ${givenProvider} provider account (cancel to stop)`,
      questions: builtInCredentialQuestions(givenProvider),
      build: () => ["providers", "add", ...rest, "--key-stdin"],
      secret: (answers) => ownField(answers, "apiKey"),
      secretProvider: () => givenProvider,
    };
  }
  if (
    family === "providers" &&
    sub === "add" &&
    !rest.some((arg) => arg === "--openai-compatible" || arg.startsWith("--openai-compatible="))
  ) {
    return {
      title: "Add another service. First its address:",
      questions: [
        {
          key: "baseUrl",
          ask: "For example https://api.example.com/v1 or http://localhost:8000/v1. Type cancel to stop.",
          box: "the address, then Enter",
          check: (answer) => baseUrlCharacterProblem(answer) ?? baseUrlProblem(answer),
        },
        { key: "id", ask: "A short name for it? Enter takes one from the address.", box: "a short name, or Enter", optional: "" },
        ...customCredentialQuestions(rest.includes("--project")),
        {
          key: "discover",
          box: "Enter lists its models, n leaves it",
          ask: "List its models now (GET <base URL>/models)? [Y/n]",
          optional: "y",
          check: (answer) =>
            ["", "y", "yes", "n", "no"].includes(answer.toLowerCase())
              ? undefined
              : "Answer y or n.",
        },
      ],
      build: (answers) => [
        "providers",
        "add",
        "--openai-compatible",
        answers.baseUrl!,
        ...rest,
        "--id",
        answers.id ? answers.id.toLowerCase() : providerIdFromBaseUrl(answers.baseUrl!),
        ...(ownField(answers, "apiKey")
          ? ["--key-stdin"]
          : answers.authEnv
            ? ["--auth-env", answers.authEnv]
            : ["--keyless"]),
        ...(["", "y", "yes"].includes((answers.discover ?? "y").toLowerCase())
          ? ["--discover"]
          : []),
      ],
      secret: (answers) => ownField(answers, "apiKey") || undefined,
      secretProvider: (answers) => answers.id || providerIdFromBaseUrl(answers.baseUrl!),
    };
  }
  if (family === "providers" && sub === "rotate" && !hasPositional(argv, 2)) {
    return {
      title: "/provider rotate (cancel to stop)",
      questions: [
        { key: "id", ask: "Which provider account? (account id)" },
        { key: "key", ask: ROTATE_KEY_QUESTION, secret: true },
      ],
      build: (answers) => ["providers", "rotate", answers.id!, "--key-stdin"],
      secret: (answers) => answers.key,
      secretProvider: (answers) => answers.id,
    };
  }
  if (family === "providers" && sub === "rotate" && hasPositional(argv, 2) && !rest.includes("--key-stdin")) {
    return {
      title: "/provider rotate (cancel to stop)",
      questions: [{ key: "key", ask: ROTATE_KEY_QUESTION, secret: true }],
      build: () => [...argv, "--key-stdin"],
      secret: (answers) => answers.key,
      secretProvider: () => argv[2],
    };
  }
  const needsId =
    (family === "models" &&
      ["edit", "remove", "rm", "show", "hide", "unhide"].includes(sub ?? "")) ||
    (family === "providers" && ["discover", "edit", "remove", "rm"].includes(sub ?? ""));
  if (needsId && !hasPositional(argv, 2)) {
    return {
      title: `${family === "models" ? "/model" : "/provider"} ${sub} (cancel to stop)`,
      questions: [
        {
          key: "id",
          ask:
            family === "models"
              ? "Which model? (id, or provider/id)"
              : "Which custom provider? (its id)",
        },
      ],
      build: (answers) => [family!, sub!, answers.id!, ...rest],
    };
  }
  return undefined;
}

export interface ModelRegistrySlash {
  /** Run a registry slash form now, or start asking for what it is missing. */
  start(argv: readonly string[], typed?: string): void;
  /** Answer the open question with a submitted line. True when the line was consumed (an answer or a cancel). */
  answer(line: string): boolean;
  /** Submit the value collected by the masked credential overlay. */
  submitSecret(value: string): boolean;
  /** Cancel the masked credential overlay and its wizard. */
  cancelSecret(): boolean;
  /** Whether a question is waiting for an answer. */
  pending(): boolean;
}

/** One per TUI session. `host` is read at each use, so it may close over state that changes. */
export function createModelRegistrySlash(host: () => ModelRegistrySlashHost): ModelRegistrySlash {
  let open:
    | { readonly wizard: Wizard; readonly answers: Record<string, string>; index: number }
    | undefined;
  let secretPending = false;

  const run = (argv: readonly string[], stdin?: string): void => {
    const h = host();
    void h
      .run(argv, stdin)
      .then((text) => {
        const added = argv[0] === "providers" && argv[1] === "add" && /^\s*Added provider /mu.test(text);
        h.say(`${text.trimEnd() === "" ? "(done)" : text.trimEnd()}${added ? "\nChoose a model now: /model" : ""}`);
      })
      .catch((error: unknown) => {
        h.say(
          `model registry command failed: ${error instanceof Error ? error.message : "unknown error"}`,
        );
      });
  };

  const askNext = (): void => {
    if (open === undefined) return;
    let question = open.wizard.questions[open.index];
    while (question !== undefined && question.when !== undefined && !question.when(open.answers)) {
      open.index += 1;
      question = open.wizard.questions[open.index];
    }
    if (question === undefined) {
      const argv = open.wizard.build(open.answers);
      const stdin = open.wizard.secret?.(open.answers);
      open = undefined;
      secretPending = false;
      run(argv, stdin);
      return;
    }
    if (question.secret) {
      if (!secretPending) {
        secretPending = true;
        const requestSecret = host().requestSecret;
        if (requestSecret === undefined) {
          secretPending = false;
          host().say("masked credential entry is unavailable; cancel and use --key-stdin in a shell.");
          return;
        }
        requestSecret(question.ask, open.wizard.secretProvider?.(open.answers), question.optional !== undefined);
      }
      return;
    }
    host().say(`  ${question.ask}`);
  };

  const registry: ModelRegistrySlash = {
    start(argv, typed) {
      const h = host();
      if (typed !== undefined) h.echo(typed);
      open = undefined;
      secretPending = false;
      const wizard = wizardFor(argv);
      if (wizard === undefined) {
        run(argv);
        return;
      }
      open = { wizard, answers: {}, index: 0 };
      h.say(wizard.title);
      askNext();
    },
    answer(line) {
      if (open === undefined) return false;
      if (secretPending) return true;
      const h = host();
      const text = line.trim();
      if (text.startsWith("/")) {
        open = undefined;
        h.say("(prompt cancelled)");
        return false; // the slash command runs as usual
      }
      if (text.toLowerCase() === "cancel") {
        open = undefined;
        h.echo(text);
        h.say("Cancelled — nothing was changed.");
        return true;
      }
      const question = open.wizard.questions[open.index]!;
      const isKey = looksLikeTypedKey(text);
      const quiet = isKey || question.quiet?.(text) === true;
      if (!quiet) h.echo(text === "" ? "(Enter)" : text);
      if (text === "" && question.optional === undefined) {
        h.say("  An answer is needed here (or type cancel).");
        askNext();
        return true;
      }
      const problem =
        isKey && question.quiet === undefined ? NOT_A_KEY : question.check?.(text, open.answers);
      if (problem !== undefined) {
        h.say(`  ${problem}`);
        askNext();
        return true;
      }
      open.answers[question.key] = text === "" ? (question.optional ?? "") : text;
      open.index += 1;
      askNext();
      return true;
    },
    submitSecret(value) {
      if (open === undefined || !secretPending) return false;
      const text = value.trim();
      if (text === "" && open.wizard.questions[open.index]!.optional === undefined) return true;
      secretPending = false;
      open.answers[open.wizard.questions[open.index]!.key] = text;
      open.index += 1;
      askNext();
      return true;
    },
    cancelSecret() {
      if (open === undefined || !secretPending) return false;
      open = undefined;
      secretPending = false;
      host().say("Cancelled — nothing was changed.");
      return true;
    },
    pending() {
      return open !== undefined;
    },
  };
  /** After every step the message box says what is asked now. */
  const thenAsk = <A extends readonly unknown[], R>(step: (...args: A) => R) => (...args: A): R => {
    const result = step(...args);
    const question = secretPending ? undefined : open?.wizard.questions[open.index];
    host().asks?.(question === undefined ? undefined : (question.box ?? "your answer, then Enter"));
    return result;
  };
  return { ...registry, start: thenAsk(registry.start), answer: thenAsk(registry.answer), submitSecret: thenAsk(registry.submitSecret), cancelSecret: thenAsk(registry.cancelSecret) };
}

/**
 * Run registry argv in-process and capture what it prints (the TUI host's default `run`). `sessionProvider` is the
 * provider the chat runs on: `/model edit <id>` with no `--provider` edits that provider's model.
 */
export async function runModelRegistryArgv(
  argv: readonly string[],
  options: {
    readonly env?: NodeJS.ProcessEnv;
    readonly cwd?: string;
    readonly sessionProvider?: string;
    readonly stdin?: string;
    readonly fetch?: typeof fetch;
  } = {},
): Promise<string> {
  let text = "";
  const sink = {
    write: (chunk: string) => {
      text += chunk;
      return true;
    },
  };
  const io = {
    stdout: sink,
    stderr: sink,
    // The TUI owns the terminal's input. Masked credentials are passed here only for this command invocation.
    readStdin: async () => options.stdin ?? "",
    // Typed by the person in the chat, which itself can run below another Omega.
    ancestry: () => [],
    ...(options.env !== undefined ? { env: options.env } : {}),
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
    ...(options.sessionProvider !== undefined ? { sessionProvider: options.sessionProvider } : {}),
  };
  const { isProvidersRegistryInvocation, modelsRegistryCommand, providersRegistryCommand } =
    await import("../../models-registry-command.js");
  if (argv[0] === "models") {
    await modelsRegistryCommand(argv.slice(1), io);
  } else if (isProvidersRegistryInvocation(argv.slice(1), io)) {
    await providersRegistryCommand(argv.slice(1), io);
  } else {
    const { providersCommand } = await import("../../providers/providers-command.js");
    await providersCommand(argv.slice(1).length > 0 ? argv.slice(1) : ["list"], {
      stdout: sink,
      stderr: sink,
      readStdin: io.readStdin,
      ancestry: io.ancestry,
      ...(options.env !== undefined ? { env: options.env } : {}),
    });
  }
  return text;
}
