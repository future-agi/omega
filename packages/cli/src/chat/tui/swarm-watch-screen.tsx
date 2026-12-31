/** The board of a remote swarm on its own screen: Society Watch over the board stream of a swarm hub. */
import { useEffect, useState } from "react";
import { Box, render, Text } from "ink";
import type { SwarmWatchScreenInput } from "../../swarm-watch-command.js";
import { SocietyWatchOverlay } from "./components/SocietyWatchOverlay.js";
import { defaultTuiTheme } from "./theme.js";

/** Events that arrive together are drawn together: a swarm of thousands does not draw once per event. */
const DRAW_MS = 120;
/** A swarm that goes quiet sends nothing, so stalled members are looked for on a clock. */
const WATCHDOG_MS = 5_000;

export function SwarmWatchScreen({
  model,
  swarmId,
  subscribe,
  connection,
  control,
  onClose,
}: Omit<SwarmWatchScreenInput, "signal"> & {
  readonly onClose: () => void;
}) {
  const [, draw] = useState(0);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const drawSoon = (): void => {
      timer ??= setTimeout(() => {
        timer = undefined;
        draw((count) => count + 1);
      }, DRAW_MS);
    };
    const unsubscribe = subscribe(drawSoon);
    drawSoon(); // what arrived before this screen was there
    const watchdog = setInterval(() => {
      model.updateWatchdog();
      drawSoon();
    }, WATCHDOG_MS);
    return () => {
      unsubscribe();
      clearTimeout(timer);
      clearInterval(watchdog);
    };
  }, [model, subscribe]);
  const state = connection();
  return (
    <Box flexDirection="column">
      <Text color={state === "live" ? defaultTuiTheme.muted : defaultTuiTheme.warn}>
        {`swarm ${swarmId} · ${state === "live" ? "live" : state === "connecting" ? "connecting to the hub…" : "the hub is away: showing the last board, connecting again…"}`}
      </Text>
      <SocietyWatchOverlay
        theme={defaultTuiTheme}
        board={model}
        viewportRows={Math.max(8, (process.stdout.rows ?? 24) - 9)}
        {...(control === undefined ? {} : { control })}
        onClose={onClose}
      />
    </Box>
  );
}

export async function openSwarmWatchScreen({
  signal,
  ...input
}: SwarmWatchScreenInput): Promise<void> {
  const screen = render(<SwarmWatchScreen {...input} onClose={() => screen.unmount()} />, {
    exitOnCtrlC: false,
  });
  const close = (): void => screen.unmount();
  signal.addEventListener("abort", close, { once: true });
  if (signal.aborted) close();
  await screen.waitUntilExit();
  signal.removeEventListener("abort", close);
}
