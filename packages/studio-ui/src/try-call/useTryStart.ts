// What a try of one model call starts from (STUDIO-10X §6.13): one concern, a read. The server says what the turn ran
// the call with (the recorded model, the temperature and tools of the setting the turn ran with, else the agent's own),
// the tools a try may offer, and the setting the turn ran with, which a setting made from the try keeps
// (`GET /runs/{runId}/calls/{callId}/try`). Read again for another call; an answer for an earlier call is dropped.

import { useEffect, useState } from "react";
import { getRunCallTry, type StudioCallTryStart } from "@omega/studio-protocol/client";
import { useConnection } from "../connection/ConnectionProvider.js";
import { refusedOnAttempt } from "../connection/caller-may.js";

export type TryStart =
  | { readonly state: "loading" }
  | { readonly state: "ready"; readonly start: StudioCallTryStart }
  | { readonly state: "failed"; readonly message: string; readonly refusal?: string | undefined };

export function useTryStart(runId: string, callId: string): TryStart {
  const { connection } = useConnection();
  const [read, setRead] = useState<{ readonly key: string; readonly value: TryStart }>({ key: "", value: { state: "loading" } });
  const key = `${runId}\n${callId}`;
  useEffect(() => {
    let alive = true;
    connection.call((api) => getRunCallTry(api, runId, callId)).then(
      (start) => { if (alive) setRead({ key, value: { state: "ready", start } }); },
      (error: unknown) => {
        if (!alive) return;
        // A refusal (403) in the role's words: the step view says it beside Try this call and stays as it was.
        const refusal = refusedOnAttempt(error, "calls:try", connection.info);
        setRead({ key, value: { state: "failed", message: error instanceof Error ? error.message : String(error), ...(refusal === undefined ? {} : { refusal }) } });
      }
    );
    return () => { alive = false; };
  }, [connection, runId, callId, key]);
  return read.key === key ? read.value : { state: "loading" };
}
