// A channel run omega serve held while the deployment was stopped says so under its run line, with the time the hold
// ended, from the run's recorded `channelHeldByStop`; a Slack retry or dropped duplicates it recorded (`channelDelivery`)
// show beside it (see channel-role.ts). Any other run shows nothing.
import type { StudioRunView } from "@omega/studio-protocol/client";
import { own } from "../deployment/stop-words.js";
import { deliveryWords } from "./channel-role.js";

const isTime = (value: unknown): value is string => typeof value === "string" && Number.isFinite(Date.parse(value));

/** When the hold of a held channel run ended (an ISO time), or undefined for a run not recorded as held. */
export function heldReleasedAt(view: StudioRunView | undefined): string | undefined {
  const at = own(view?.metadata?.channelHeldByStop, "releasedAt");
  return isTime(at) ? at : undefined;
}

export function HeldNote({ view }: { readonly view: StudioRunView | undefined }) {
  const at = heldReleasedAt(view), delivery = deliveryWords(view);
  if (at === undefined) return delivery === undefined ? null : <p className="turn-note quiet" data-testid="turn-delivery">{delivery}</p>;
  return (
    <>
    {delivery !== undefined && <p className="turn-note quiet" data-testid="turn-delivery">{delivery}</p>}
    <p className="turn-note quiet" data-testid="turn-held">
      Held while the deployment was stopped · ran after resume at{" "}
      <time dateTime={at}>{new Date(at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}</time>
    </p>
    </>
  );
}
