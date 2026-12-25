/** True when a subscription/account usage window is exhausted until a provider reset. */
export function isUsageLimitError(message: string): boolean {
  const m = message.toLowerCase();
  return (
    m.includes("usage_limit_reached") ||
    m.includes("usage limit reached") ||
    m.includes("usage limit has been reached") ||
    m.includes("plan usage limit")
  );
}
