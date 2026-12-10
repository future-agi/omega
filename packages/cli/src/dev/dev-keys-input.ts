// The keys `omega dev` answers in a terminal (STUDIO-10X §6.1): `o` opens Studio again, `q` (or Ctrl+C) stops it.
// One concern. Only when stdin is a terminal: it is read one key at a time and put back as it was when omega dev
// stops. In a script or CI stdin is left alone, and SIGINT, SIGTERM and SIGHUP stop omega dev as before.

export interface StudioDevKeys {
  /** Puts the terminal back as it was. */
  close(): void;
}

export interface StudioDevKeyActions {
  readonly open: () => void;
  readonly stop: () => void;
}

/** What one key press does: "open", "stop", or nothing. */
export function keyAction(key: string): "open" | "stop" | undefined {
  if (key === "o" || key === "O") return "open";
  if (key === "q" || key === "Q" || key === "\u0003" || key === "\u0004") return "stop";
  return undefined;
}

/** Listens for `o` and `q` on a terminal stdin; returns undefined (and touches nothing) when stdin is not one. */
export function listenForDevKeys(actions: StudioDevKeyActions, input: NodeJS.ReadStream = process.stdin): StudioDevKeys | undefined {
  if (!input.isTTY || typeof input.setRawMode !== "function") return undefined;
  const wasRaw = input.isRaw;
  input.setRawMode(true);
  input.setEncoding("utf8");
  const onData = (chunk: string) => {
    for (const key of chunk) {
      const action = keyAction(key);
      if (action === "open") actions.open();
      if (action === "stop") { actions.stop(); return; }
    }
  };
  input.on("data", onData);
  input.resume();
  let closed = false;
  return {
    close: () => {
      if (closed) return;
      closed = true;
      input.off("data", onData);
      try { input.setRawMode(wasRaw); } catch { /* the terminal is already gone */ }
      input.pause();
    }
  };
}
