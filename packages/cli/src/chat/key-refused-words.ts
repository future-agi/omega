/**
 * True when a vendor's reply says in words that the key is wrong. Not every vendor answers 401: Google and xAI send a
 * 400 and Sarvam a 403, so the status alone would call a mistyped key an unknown failure.
 */
export function saysKeyRefused(message: string): boolean {
  const m = message.toLowerCase();
  return (
    m.includes("invalid api key") ||
    m.includes("invalid_api_key") ||
    m.includes("api_key_invalid") ||
    m.includes("incorrect api key") ||
    m.includes("pass a valid api key") ||
    m.includes("api key not valid") ||
    m.includes("api key expired")
  );
}
