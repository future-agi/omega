// Why a Chat reply was cut off, beside its "Interrupted": one concern. The words and the reading are Graph's
// (drift/interruption.ts), so a turn says the same in both views. The reply itself carries no time, so the run's record is
// read for the moment it was interrupted; until then, and where the cause cannot be told, the reply says only its status.

import type { ReactElement } from "react";
import { useLoad } from "../app/hooks.js";
import { useOptionalConnection } from "../connection/ConnectionProvider.js";
import { useDevState } from "../drift/DevEvents.js";
import { interruption, interruptionWords } from "../drift/interruption.js";

export function ReplyInterrupted({ runId }: { readonly runId: string }): ReactElement | null {
  return useOptionalConnection() === undefined ? null : <ReadInterruption runId={runId} />;
}

function ReadInterruption({ runId }: { readonly runId: string }): ReactElement | null {
  const run = useLoad(`run-interrupted:${runId}`, (api) => api.getRun(runId));
  const words = interruptionWords(
    interruption(
      run.state === "ready" && run.value?.id === runId ? run.value.interruptedAt : undefined,
      useDevState(),
    ),
  );
  return words === undefined ? null : (
    <span className="quiet" data-testid="chat-interrupted-why">
      {words}
    </span>
  );
}
