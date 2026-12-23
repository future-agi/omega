const CREDENTIAL_QUERY_PARAM_RE =
  /^(?:access_?token|api_?key|auth|key|passwd|password|secret|sig|signature|token)$/iu;

function looksLikeFilesystemPath(value: string): boolean {
  if (/^(?:\.\.?\/|~\/|[A-Za-z]:[\\/]|\\\\)/u.test(value)) return true;
  if (value.startsWith("/") && !/[+=\s]/u.test(value)) {
    const segments = value
      .slice(1)
      .split("/")
      .filter((s) => s.length > 0);
    if (segments.length >= 2 && segments.every((seg) => /^[A-Za-z0-9._-]+$/u.test(seg))) {
      // Distinguish Unix paths (`/home/dev/.ssh/id_ed25519`) from random mixed-case tokens.
      const hasFileExtension = /\.[A-Za-z0-9]{1,8}$/u.test(segments[segments.length - 1] ?? "");
      const mostlyLowercase = segments.every((seg) => seg === seg.toLowerCase());
      if (hasFileExtension || mostlyLowercase) return true;
    }
  }
  return false;
}

function looksLikeCredentialFreeUrl(value: string): boolean {
  if (!/^https?:\/\/\S+$/iu.test(value)) return false;
  try {
    const parsed = new URL(value);
    if (parsed.username.length > 0 || parsed.password.length > 0) return false;
    for (const [param] of parsed.searchParams.entries()) {
      if (CREDENTIAL_QUERY_PARAM_RE.test(param)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether the value of a credential-named environment variable reads like ordinary text: a word, a file path, an address
 * without a password, a number or a plain label (`POSTGRES_PASSWORD=postgres`, `TLS_PRIVATE_KEY=./certs/server-key.pem`,
 * `DB_PASSWORD=my-local-development-db`, `REDIS_PASSWORD=redis_dev_01`). On the screen and on an approval card such a
 * value stays, because hiding it would change the words and commands a person reads.
 */
export function readsLikeOrdinaryText(value: string): boolean {
  const trimmed = value.trim();
  if (/^[0-9]+$/u.test(trimmed)) return true;
  if (looksLikeFilesystemPath(trimmed)) return true;
  if (looksLikeCredentialFreeUrl(trimmed)) return true;
  if (/^[A-Za-z]+$/u.test(trimmed)) {
    if (trimmed.length < 24) return true;
    // Allow high-entropy random mixed-case alpha tokens, never ordinary words or TitleCase.
    let transitions = 0;
    for (let i = 1; i < trimmed.length; i += 1) {
      const prevUpper = trimmed.charCodeAt(i - 1) >= 65 && trimmed.charCodeAt(i - 1) <= 90;
      const currUpper = trimmed.charCodeAt(i) >= 65 && trimmed.charCodeAt(i) <= 90;
      if (prevUpper !== currUpper) transitions += 1;
    }
    return transitions < 4;
  }
  // Plain lowercase hyphen/underscore labels (e.g. `my-local-development-db`) or short
  // lowercase labels with a small numeric suffix (e.g. `redis_dev_01`).
  if (/^[a-z]+(?:[-_][a-z]+)+$/u.test(trimmed)) return true;
  if (trimmed.length < 24 && /^[a-z]+(?:[-_][a-z]+)+(?:[-_][0-9]{1,3})$/u.test(trimmed))
    return true;
  const hasLower = /[a-z]/u.test(trimmed);
  const hasUpper = /[A-Z]/u.test(trimmed);
  const hasDigit = /[0-9]/u.test(trimmed);
  const hasSymbol = /[^A-Za-z0-9]/u.test(trimmed);
  const classes =
    (hasLower ? 1 : 0) + (hasUpper ? 1 : 0) + (hasDigit ? 1 : 0) + (hasSymbol ? 1 : 0);
  if (classes < 2) return true;
  if (!hasDigit && !hasSymbol && /^[A-Z][a-z]+$/u.test(trimmed)) return true;
  return false;
}
