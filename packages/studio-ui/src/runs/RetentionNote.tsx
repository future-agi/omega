// What Studio's timed clean-up takes, said where chats and runs are listed and in Help: the rule before anything goes, and what
// the last clean-up took. Nothing is said for a store that keeps everything, or by a server that does not tell its rule.
import { useEffect, useState, type ReactElement } from "react";
import type { StudioInfo } from "@omega/studio-protocol/client";
import { When } from "../app/when-words.js";
import { useOptionalConnection } from "../connection/ConnectionProvider.js";

type Retention = NonNullable<StudioInfo["store"]["retention"]>;

function retentionOf(info: StudioInfo | undefined): Retention | undefined {
  return info?.store?.retention ?? undefined;
}

/** "2 GB", as the limit is said elsewhere. */
function size(bytes: number): string {
  const gigabytes = bytes / 1024 ** 3;
  return gigabytes >= 1
    ? `${Number(gigabytes.toFixed(1))} GB`
    : `${Math.round(bytes / 1024 ** 2)} MB`;
}

const days = (count: number): string => `${count} ${count === 1 ? "day" : "days"}`;

/** The rule in one sentence. `chats`: only what it means for a chat. */
export function retentionWords(
  { maxAgeDays, maxBytes }: Pick<Retention, "maxAgeDays" | "maxBytes">,
  of: "chats" | "runs",
): string {
  const kept =
    of === "chats"
      ? `A chat is kept for ${days(maxAgeDays)} after its last message`
      : `Ended runs are kept for ${days(maxAgeDays)}, and a chat with all its runs for ${days(maxAgeDays)} after its last message`;
  return `${kept}, or less while Studio's store holds more than ${size(maxBytes)}.`;
}

export function RetentionNote({
  of,
  rule = true,
  setting = false,
  className,
}: {
  readonly of: "chats" | "runs";
  /** Says the rule; false where nothing is listed that could go. What went is said all the same. */
  readonly rule?: boolean;
  /** Says how to keep everything, to who runs omega dev. */
  readonly setting?: boolean;
  readonly className: string;
}): ReactElement | null {
  const connection = useOptionalConnection()?.connection;
  const known = retentionOf(connection?.info);
  const [read, setRead] = useState<Retention>();
  const asks = known !== undefined;
  // The page may be open since long before the last clean-up: asked again each time this is shown.
  useEffect(() => {
    if (!asks || connection === undefined) return;
    let live = true;
    connection
      .call((api) => api.info())
      .then(
        (info) => {
          if (live) setRead(retentionOf(info));
        },
        () => undefined,
      );
    return () => {
      live = false;
    };
  }, [asks, connection]);
  if (known === undefined) return null;
  const { removed, ...limits } = read ?? known;
  if (!rule && removed === undefined) return null;
  return (
    <p className={className} data-testid="retention-note">
      {rule && retentionWords(limits, of)}
      {rule && setting && connection?.info?.server?.name === "omega dev" && (
        <>
          {" "}
          To keep everything, start omega dev with <code>OMEGA_STUDIO_RETENTION=off</code>.
        </>
      )}
      {removed !== undefined && (
        <>
          {rule && " "}
          The last clean-up removed {removed.runs.toLocaleString("en-US")}{" "}
          {removed.runs === 1 ? "run" : "runs"} (<When at={removed.at} />
          ).
        </>
      )}
    </p>
  );
}
