// Number parsing for Finance-Agent-v2 figures (C3b step 2a). Moved verbatim from finance-adapter.mjs so both users
// parse a figure the same way: the adapter extracts the gold figures from the rubric at load time (in the runner), and
// the grading service reads the figures out of a candidate answer (rsi/runtime/omega-org/finance-verdict.mjs). This
// module decides nothing; it only turns text into numbers. It imports nothing.

export function parseNum(tok) {
  const raw = String(tok || "");
  // Accounting-negative ONLY when the parens ENCLOSE the whole number (optional $ / %), nothing
  // else — i.e. the token IS of the shape `(<number>)`. Merely CONTAINING a '(' (e.g. a partial
  // or mismatched paren) must NOT negate a correct positive figure.
  const accountingNeg = /^\s*\(\s*\$?\s*\d[\d,]*(?:\.\d+)?\s*%?\s*\)\s*$/.test(raw);
  const explicitNeg = /^\s*\(?\s*-\s*\$?\s*\d/.test(raw);
  const textNeg = /^\s*\(?\s*negative\s+\$?\s*\d/i.test(raw);
  const neg = explicitNeg || textNeg || accountingNeg;
  const s = raw.replace(/[()+$%,]/g, "").replace(/[a-zA-Z]+/g, "").trim();
  const v = Number(s);
  if (s === "" || isNaN(v)) return null;
  return neg ? -Math.abs(v) : v;
}
export function applyContextSign(v, fullMatch) {
  if (v === null) return null;
  const s = String(fullMatch || "");
  if (/^\s*\(/.test(s) && /\)\s*$/.test(s)) return -Math.abs(v);
  if (/\bnegative\s+\$?\s*\d/i.test(s)) return -Math.abs(v);
  return v;
}
// Pull all numeric tokens out of a candidate's free-text answer (for set-consume matching).
export function answerNumbers(text) {
  const out = [];
  const seen = new Set();
  const add = (v) => {
    if (v === null || !Number.isFinite(v)) return;
    const k = String(Math.round(v * 1e6) / 1e6);
    if (!seen.has(k)) { seen.add(k); out.push(v); }
  };
  const re = /(\(?\s*(?:[-+]\s*|\bnegative\s+)?\$?\s*\d[\d,]*(?:\.\d+)?\s*%?\s*\)?)\s*(billion|million|thousand|bn\b|mm\b|m\b|basis\s+points|bps|percentage\s+points|x\b|days\b)?/gi;
  let m;
  while ((m = re.exec(String(text || ""))) !== null) {
    const v = applyContextSign(parseNum(m[1]), m[1]);
    add(v);
    const u = String(m[2] || "").toLowerCase();
    if (v !== null && /(billion|bn\b)/.test(u)) add(v * 1000);
    if (v !== null && /(million|mm\b|m\b)/.test(u)) add(v / 1000);
    if (v !== null && /thousand/.test(u)) add(v / 1000000);
  }
  return out;
}
