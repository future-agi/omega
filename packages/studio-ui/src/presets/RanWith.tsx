// The phone Run settings sheet's line for the reply on screen: which assistant it ran with, in words ("Ran with Ada (v2)", or
// "Ran with Support's own assistant", by the entry's display name), then the model it ran on, quietly. The assistant is what a
// person chose; the model is its detail. Its title holds the whole of it.

import { useEffect, useState, type ReactElement } from "react";
import { useConnection } from "../connection/ConnectionProvider.js";
import { ownLabel, ranWithLabel } from "./assistant-words.js";
import "./presets.css";

interface Ran { readonly assistant: string; readonly model: string | undefined }

function ownText(value: unknown, key: string): string | undefined {
  return value !== null && typeof value === "object" && Object.hasOwn(value, key) && typeof (value as Record<string, unknown>)[key] === "string"
    ? (value as Record<string, string>)[key] : undefined;
}

export function RanWith({ entryId, entryName, runId }: {
  readonly entryId: string; readonly entryName?: string | undefined; readonly runId: string | undefined;
}): ReactElement | null {
  const { connection, gate } = useConnection();
  const ready = gate?.kind === "ready";
  const [ran, setRan] = useState<Ran | undefined>();
  useEffect(() => {
    if (runId === undefined || !ready) { setRan(undefined); return; }
    let current = true;
    connection.call((api) => api.getRun(runId)).then(
      (run) => {
        if (!current) return;
        const preset = Object.hasOwn(run, "preset") ? run.preset : undefined;
        const name = ownText(preset, "name");
        const version = preset !== null && typeof preset === "object" && Object.hasOwn(preset, "version") ? (preset as { version: unknown }).version : undefined;
        setRan({
          assistant: name !== undefined && typeof version === "number" ? ranWithLabel(entryId, { name, version }, entryName) : ownLabel(entryId, entryName),
          model: ownText(Object.hasOwn(run, "model") ? run.model : undefined, "effective")
        });
      },
      () => { if (current) setRan(undefined); }
    );
    return () => { current = false; };
  }, [connection, entryId, entryName, runId, ready]);
  if (ran === undefined) return null;
  return (
    <span className="ran-with" data-testid="ran-with" title={`Ran with ${ran.assistant}${ran.model === undefined ? "" : `, model: ${ran.model}`}`}>
      <span className="ran-assistant" data-testid="ran-assistant">{`Ran with ${ran.assistant}`}</span>
      {ran.model !== undefined && <span className="quiet" data-testid="ran-model">{`model: ${ran.model}`}</span>}
    </span>
  );
}
