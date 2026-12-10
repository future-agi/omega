// What the serve recorded of a channel run's delivery, in words. Self-contained so a run list can use it without the turn view.
const at = (value: unknown, key: string): unknown => (typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined);
const count = (value: unknown): number => (typeof value === "number" && value > 0 ? value : 0);
const HELD = "Held while the deployment was stopped · ran after resume";

/** The recorded retry number and dropped duplicates, e.g. "Slack retry 2 · ran once · 1 duplicate delivery dropped". */
export function deliveryWords(view: unknown): string | undefined {
  const delivery = at(at(view, "metadata"), "channelDelivery"), retry = count(at(delivery, "slackRetry")), dropped = count(at(delivery, "duplicatesDropped"));
  return [retry > 0 && `Slack retry ${retry} · ran once`, dropped > 0 && `${dropped} duplicate deliver${dropped === 1 ? "y" : "ies"} dropped`].filter(Boolean).join(" · ") || undefined;
}

/** A run row's role words, each led by a separator: its delivery words, and that it was held while the deployment was stopped. */
export function channelRoleWords(view: unknown): string {
  const held = Number.isFinite(Date.parse(String(at(at(at(view, "metadata"), "channelHeldByStop"), "releasedAt")))) && HELD;
  return [deliveryWords(view), held].map((part) => (part ? ` · ${part}` : "")).join("");
}
