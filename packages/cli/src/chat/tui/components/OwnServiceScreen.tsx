/**
 * Another service with its own address, asked in the place of the message box: its address, its key (never shown), and then the service
 * itself says which models it has. Nothing is saved before it answered. Esc goes one question back.
 *
 * A service that is saved already and has no model yet (`saved`) is asked for one here. Its server may only be starting: it is asked
 * again while the question stands, and its list counts as long as nothing was typed.
 */
import { Box, Text, useStdout } from "ink";
import { useEffect, useRef } from "react";
import { askUnlistedService, type UnlistedAnswer, type UnlistedService } from "../../unlisted-service.js";
import { useLiveState } from "../live-state.js";
import { isKeyNotAddress, isPastedBehindAddress, mayBeKey, useKeyPieces } from "../open-field.js";
import {
  addressName,
  askForModels,
  readAddress,
  saveService,
  type OwnServiceHost,
} from "../own-service.js";
import { filterChunkText, usePickerInput } from "../picker-input.js";
import type { WithTheme } from "../types.js";
import { msSince } from "../typing-pause.js";
import { secretInputText } from "./ApiKeyOverlay.js";
import { ChoiceHint } from "./choice-hint.js";

/** Pieces of one paste come within this time (ms). */
const SAME_PASTE_MS = 1_000;

/** A saved service that does not answer is asked again after this time (ms). */
const ASK_AGAIN_MS = 3_000;

type Step = "address" | "key" | "asking" | "model" | "saving";

export interface OwnServiceScreenProps extends WithTheme {
  readonly host: OwnServiceHost;
  readonly columns?: number | undefined;
  /** A service that is saved already and has no model. */
  readonly saved?: UnlistedService | undefined;
  /**
   * The service is saved under the name `vendor`; `model` is the one to begin with. For a `saved` one it is the name that was typed, which
   * the host keeps, and undefined when a list came.
   */
  readonly onConnected: (vendor: string, model: string | undefined) => void;
  /** What is typed here for a `saved` service is no name but a message or a command. */
  readonly onMessage?: ((text: string) => void) | undefined;
  readonly onBack: () => void;
}

const MASKED_MAX = 40;

const SAVED_WORDS: Readonly<Record<UnlistedAnswer | "asking", (name: string) => string>> = {
  asking: (name) => `Asking ${name}. You can also type the name of one:`,
  models: (name) => `Asking ${name}. You can also type the name of one:`,
  silent: (name) => `${name} has not answered yet. This goes on by itself when it does. You can also type the name of its model:`,
  key: (name) => `${name} did not accept its key, so it does not say which models it has. Type the name of one:`,
  "no-list": (name) => `${name} does not say which models it has. Type the name of one:`,
  "not-asked": (name) => `Type the name of a model of ${name}:`,
};

export function OwnServiceScreen({
  theme,
  host,
  columns,
  saved: unlisted,
  onConnected,
  onMessage,
  onBack,
}: OwnServiceScreenProps) {
  const { stdout } = useStdout();
  const [step, setStep, liveStep] = useLiveState<Step>(unlisted === undefined ? "address" : "model");
  const [address, setAddress, liveAddress] = useLiveState("");
  const [key, setKey, liveKey] = useLiveState("");
  const [model, setModel, liveModel] = useLiveState("");
  const [said, setSaid] = useLiveState<string | undefined>(unlisted?.refused === undefined ? undefined : `It does not have ${unlisted.refused}.`);
  const [answer, setAnswer] = useLiveState<UnlistedAnswer | undefined>(unlisted?.answer);
  const isPieceOfKey = useKeyPieces();
  /** When the last piece of a pasted address came. */
  const pastedAt = useRef(0);
  /** Where the service answered, once it did. */
  const answeredAt = useRef("");
  /** What was handed over to the message box: letters that still come here belong to it, until the box is there. */
  const handedOver = useRef<string | undefined>(undefined);
  /** Esc while the service is asked: what it says then is for nobody. */
  const round = useRef(0);
  useEffect(
    () => () => {
      round.current = Number.NaN;
    },
    [],
  );

  useEffect(() => {
    // One that answered without a list has nothing to add.
    if (unlisted === undefined || unlisted.answer === "no-list" || unlisted.answer === "not-asked") return undefined;
    const stop = new AbortController();
    const listen = async (): Promise<void> => {
      for (let first = true; !stop.signal.aborted; first = false) {
        if (!first) await new Promise((done) => setTimeout(done, ASK_AGAIN_MS));
        if (stop.signal.aborted) return;
        const now = await askUnlistedService(unlisted.id, { ...host, saves: true }, stop.signal);
        if (stop.signal.aborted) return;
        if (now === "models") {
          if (liveStep() === "model" && liveModel() === "" && handedOver.current === undefined) onConnected(unlisted.id, undefined);
          return;
        }
        setAnswer(now);
        if (now !== "silent") return;
      }
    };
    void listen().catch(() => undefined);
    return () => stop.abort();
  }, []);

  const save = async (service: Parameters<typeof saveService>[0]): Promise<void> => {
    setStep("saving");
    const mine = (round.current += 1);
    const saved = await saveService(service, host).catch(
      (error: unknown) =>
        ({
          ok: false,
          why: `It could not be saved. ${error instanceof Error ? error.message : ""}`.trim(),
        }) as const,
    );
    if (round.current !== mine) return;
    if (saved.ok) {
      setKey("");
      onConnected(saved.id, saved.model);
      return;
    }
    setSaid(saved.why);
    setStep("key");
  };

  const ask = async (): Promise<void> => {
    const read = readAddress(liveAddress());
    if (!read.ok) return;
    setStep("asking");
    const mine = (round.current += 1);
    const answer = await askForModels(read.url, liveKey(), host).catch(
      () => ({ kind: "address", why: `Nothing answers at ${addressName(read.url)}.` }) as const,
    );
    if (round.current !== mine) return;
    if (answer.kind === "models") {
      await save({ url: answer.url, key: liveKey(), ids: answer.ids });
      return;
    }
    if (answer.kind === "no-list") {
      answeredAt.current = answer.url;
      setStep("model");
      return;
    }
    if (answer.kind === "key" && answer.isRefused) setKey("");
    setSaid(answer.why);
    setStep(answer.kind);
  };

  usePickerInput(
    (ch, pressed, pasted) => {
      if (handedOver.current !== undefined) {
        handedOver.current += pressed.return || pressed.escape || pressed.ctrl ? "" : (filterChunkText(ch) ?? "");
        onMessage?.(handedOver.current);
        return "drop";
      }
      const now = liveStep();
      const isBusy = now === "asking" || now === "saving";
      if (!pasted && (pressed.escape || (pressed.ctrl && ch === "c"))) {
        setSaid(undefined);
        if (pressed.ctrl || now === "address" || (unlisted !== undefined && now === "model")) {
          round.current += 1;
          onBack();
          return "closed";
        }
        if (now === "saving") return "drop";
        round.current += 1;
        setStep(now === "key" ? "address" : "key");
        return "drop";
      }
      if (isBusy) return "drop";
      if (pressed.return) {
        if (now === "address") {
          const read = readAddress(liveAddress());
          setSaid(read.ok ? undefined : read.why);
          if (read.ok) setStep("key");
        } else if (now === "key") {
          setSaid(undefined);
          void ask();
        } else if (unlisted !== undefined && liveModel().trim() !== "") {
          onConnected(unlisted.id, liveModel().trim());
          return "closed";
        } else if (liveModel().trim() !== "") {
          void save({ url: answeredAt.current, key: liveKey(), model: liveModel().trim() });
        }
        return "drop"; // what comes in the same read is not for the next question
      }
      const [value, set] =
        now === "address"
          ? ([liveAddress(), setAddress] as const)
          : now === "key"
            ? ([liveKey(), setKey] as const)
            : ([liveModel(), setModel] as const);
      if (pressed.backspace || pressed.delete) {
        set(Array.from(value).slice(0, -1).join(""));
        return undefined;
      }
      if (pressed.ctrl && ch === "u") {
        set("");
        return undefined;
      }
      if (pressed.ctrl || pressed.meta || pressed.tab) return undefined;
      // Words with a space, or in letters that no model name has, are a message, and a slash alone begins a command: all belong into the
      // message box.
      if (unlisted !== undefined && now === "model" && onMessage !== undefined) {
        const message = `${value}${filterChunkText(ch) ?? ""}`;
        if ((message === "/" || /\S\s|[^\u0000-\u007f]/u.test(message)) && !mayBeKey(message)) {
          handedOver.current = message;
          onMessage(message);
          return "drop";
        }
      }
      const text = now === "key" ? secretInputText(ch) : filterChunkText(ch)?.trim();
      if (text === undefined || text === "") return undefined;
      setSaid(undefined);
      if (
        now === "address" &&
        msSince(pastedAt.current) > SAME_PASTE_MS &&
        isPastedBehindAddress(value, text)
      ) {
        setSaid(
          "That is no part of the address, so it is not shown. Press Enter, then paste the key.",
        );
        return "drop";
      }
      if (text.length > 1) pastedAt.current = Date.now();
      if (
        now !== "key" &&
        isPieceOfKey(
          now === "address" ? isKeyNotAddress(value + text) : mayBeKey(value + text),
          text,
        )
      ) {
        set("");
        setSaid(
          now === "address"
            ? "That looks like a key, so it is not shown. First the address, the key is asked for next."
            : "That looks like a key, so it is not shown. Here the name of a model is asked for.",
        );
        return "drop";
      }
      set(value + text);
      return undefined;
    },
    { enterComesAlone: step === "key" },
  );

  const read = readAddress(address);
  const name = read.ok ? addressName(read.url) : "";
  const question =
    step === "address"
      ? "Its address, for example https://api.example.com/v1"
      : step === "key"
        ? `The key for ${name} (it stays hidden). Press Enter if it needs none.`
        : step === "model" && unlisted !== undefined
          ? SAVED_WORDS[answer ?? "asking"](unlisted.name)
        : step === "model"
          ? `${name} answers, but does not say which models it has. Type the name of one:`
          : step === "asking"
            ? `Asking ${name} which models it has…`
            : "Saving…";
  const shown =
    step === "address"
      ? address
      : step === "model"
        ? model
        : "•".repeat(Math.min(key.length, MASKED_MAX));
  const isField = step === "address" || step === "key" || step === "model";
  const width = Math.max(8, Math.min((columns ?? stdout?.columns ?? 80) - 2, 100));
  return (
    <Box flexDirection="column" marginTop={1} paddingX={1} width={width + 2}>
      <Text color={theme.text} bold>
        {unlisted === undefined ? "Another service with its own address" : "Which model does this server have?"}
      </Text>
      <Box marginTop={1} flexDirection="column">
        <Text color={theme.text}>{question}</Text>
        {isField ? (
          <Text wrap="truncate-start">
            <Text color={theme.accentBright}>{"❯ "}</Text>
            <Text color={theme.text}>{shown}</Text>
            <Text color={theme.accentBright}>▏</Text>
          </Text>
        ) : null}
      </Box>
      {said === undefined ? null : <Text color={theme.warn}>{said}</Text>}
      <Box marginTop={1}>
        <ChoiceHint theme={theme} text={isField ? "Enter goes on · Esc back" : "Esc back"} />
      </Box>
    </Box>
  );
}
