import type { ReactElement } from "react";
import type { EntryDisplayMetadata } from "./home-model.js";

const STREAM_WORDS = { message: "messages", update: "step updates", custom: "custom events" } as const;

/** Only declared display metadata: never infer a framework or read environment values. */
export function EntryMetadata({ metadata }: { readonly metadata: EntryDisplayMetadata }): ReactElement | null {
  const { framework, state, requiredEnv, optionalEnv, interrupts, streams, runtime } = metadata;
  if (framework == null && state === undefined && requiredEnv === undefined && optionalEnv === undefined
    && interrupts === undefined && streams === undefined && runtime === undefined) return null;
  return (
    <div className="entry-metadata">
      {framework != null && <div>Framework: {framework}</div>}
      {runtime !== undefined && <div>{`Runtime: ${runtime.version === null ? runtime.language : `${runtime.language} ${runtime.version}`}${runtime.path === undefined ? "" : ` (${runtime.path})`}`}</div>}
      {state !== undefined && <div>State: {state}</div>}
      {interrupts !== undefined && <div>Can pause to ask you: {interrupts ? "yes" : "no"}</div>}
      {streams !== undefined && <div>Streams: {streams.length === 0 ? "None declared" : streams.map((kind) => STREAM_WORDS[kind]).join(", ")}</div>}
      {requiredEnv !== undefined && <div>Required env: {requiredEnv.length === 0 ? "None declared" : requiredEnv.join(", ")}</div>}
      {optionalEnv !== undefined && <div>Optional env: {optionalEnv.length === 0 ? "None declared" : optionalEnv.join(", ")}</div>}
    </div>
  );
}
