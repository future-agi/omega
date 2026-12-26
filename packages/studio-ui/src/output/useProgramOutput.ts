// Follows what the project prints (`GET /studio/v1/dev/output`) while the drawer is open: the kept lines, then each new one.
// Lines that arrive together are drawn together, at most once a frame. A dropped connection is taken up again by the
// client's reader; a refusal ends the reading with its words.
import { useEffect, useRef, useState } from "react";
import { useConnection } from "../connection/ConnectionProvider.js";
import { outputRow, withRows, type OutputRow } from "./output-lines.js";

export interface ProgramOutput {
  readonly rows: readonly OutputRow[];
  /** `reading` until the kept lines are there. */
  readonly state: "reading" | "live" | "failed";
  readonly problem: string | undefined;
  readonly retry: () => void;
}

export function useProgramOutput(): ProgramOutput {
  const { connection, epoch } = useConnection();
  const [rows, setRows] = useState<readonly OutputRow[]>([]);
  const [state, setState] = useState<ProgramOutput["state"]>("reading");
  const [problem, setProblem] = useState<string | undefined>();
  const [attempt, setAttempt] = useState(0);
  const waiting = useRef<OutputRow[]>([]);
  useEffect(() => {
    const controller = new AbortController();
    let frame: number | undefined;
    waiting.current = [];
    setRows([]);
    setState("reading");
    setProblem(undefined);
    const draw = () => {
      frame = undefined;
      const fresh = waiting.current;
      waiting.current = [];
      if (fresh.length > 0) setRows((current) => withRows(current, fresh));
    };
    const stream = connection.api.streamDevOutput({
      signal: controller.signal,
      onFrame: ({ id, event, data }) => {
        if (event === "studio.replayed") {
          draw();
          setState("live");
          return;
        }
        const row = outputRow(id, event, data);
        if (row === undefined) return;
        waiting.current.push(row);
        frame ??= requestAnimationFrame(draw);
      },
    });
    stream.done.catch((error: unknown) => {
      if (controller.signal.aborted) return;
      setProblem(error instanceof Error ? error.message : String(error));
      setState("failed");
    });
    const leave = () => controller.abort();
    window.addEventListener("pagehide", leave);
    return () => {
      window.removeEventListener("pagehide", leave);
      controller.abort();
      if (frame !== undefined) cancelAnimationFrame(frame);
    };
  }, [connection, epoch, attempt]);
  return { rows, state, problem, retry: () => setAttempt((count) => count + 1) };
}
