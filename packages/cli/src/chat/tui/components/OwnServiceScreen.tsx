/**
 * Another service with its own address, asked in the place of the message box: its address, its key (never shown), and then the service
 * itself says which models it has. Nothing is saved before it answered. Esc goes one question back.
 */
import { Box, Text, useStdout } from "ink";
import { useEffect, useRef } from "react";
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

type Step = "address" | "key" | "asking" | "model" | "saving";

export interface OwnServiceScreenProps extends WithTheme {
  readonly host: OwnServiceHost;
  readonly columns?: number | undefined;
  /** The service is saved under the name `vendor`; `model` is the one to begin with. */
  readonly onConnected: (vendor: string, model: string) => void;
  readonly onBack: () => void;
}

const MASKED_MAX = 40;

export function OwnServiceScreen({
  theme,
  host,
  columns,
  onConnected,
  onBack,
}: OwnServiceScreenProps) {
  const { stdout } = useStdout();
  const [step, setStep, liveStep] = useLiveState<Step>("address");
  const [address, setAddress, liveAddress] = useLiveState("");
  const [key, setKey, liveKey] = useLiveState("");
  const [model, setModel, liveModel] = useLiveState("");
  const [said, setSaid] = useLiveState<string | undefined>(undefined);
  const isPieceOfKey = useKeyPieces();
  /** When the last piece of a pasted address came. */
  const pastedAt = useRef(0);
  /** Where the service answered, once it did. */
  const answeredAt = useRef("");
  /** Esc while the service is asked: what it says then is for nobody. */
  const round = useRef(0);
  useEffect(
    () => () => {
      round.current = Number.NaN;
    },
    [],
  );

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
      const now = liveStep();
      const isBusy = now === "asking" || now === "saving";
      if (!pasted && (pressed.escape || (pressed.ctrl && ch === "c"))) {
        setSaid(undefined);
        if (pressed.ctrl || now === "address") {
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
        Another service with its own address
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
