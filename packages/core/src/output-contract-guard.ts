/**
 * Deterministic pre-emit output contract extractor and validator.
 *
 * Inspects explicit formatting directives in a user prompt (numeric-only, decimal
 * rounding, article omission, date format, name format, list delimiter, and
 * alphabetical ordering) and validates candidate answers with zero LLM calls.
 */

export type OutputDateFormat = "dd/mm/yyyy" | "mm/dd/yyyy" | "yyyy-mm-dd";
export type OutputNameFormat = "initial_last" | "last_only";
export type OutputListDelimiter = "," | ";";

export interface OutputContractSpec {
  readonly required: boolean;
  readonly numberOnly: boolean;
  readonly forbidPercentSign: boolean;
  readonly forbidCurrencySign: boolean;
  readonly decimalPlaces?: number;
  readonly omitArticle: boolean;
  readonly dateFormat?: OutputDateFormat;
  readonly nameFormat?: OutputNameFormat;
  readonly listDelimiter?: OutputListDelimiter;
  readonly alphabeticalOrder: boolean;
}

export type OutputContractViolationCode =
  | "unexpected_percent_sign"
  | "unexpected_currency_sign"
  | "non_numeric_wrapper"
  | "decimal_precision_mismatch"
  | "leading_article_present"
  | "date_format_mismatch"
  | "name_format_mismatch"
  | "list_not_alphabetical";

export interface OutputContractViolation {
  readonly code: OutputContractViolationCode;
  readonly message: string;
}

export interface OutputContractValidationResult {
  readonly ok: boolean;
  readonly spec: OutputContractSpec;
  readonly violations: readonly OutputContractViolation[];
  readonly normalizedSuggestion?: string;
}

const NUMBER_ONLY_RE =
  /\b(?:just\s+(?:give|provide|state|return)\s+the\s+number|give\s+the\s+number\s+only|(?:return|provide|want|give)\s+(?:only\s+)?the\s+number\s+only|number\s+only|just\s+the\s+number\s+of\b)/iu;
const FORBID_PERCENT_RE =
  /\b(?:don'?t|do\s+not|without|omit|exclude|no)\s+(?:put\s+|include\s+|use\s+)?(?:the\s+|a\s+)?(?:percent(?:age)?\s+sign|%)\b/iu;
const FORBID_CURRENCY_RE =
  /\b(?:don'?t|do\s+not|without|omit|exclude|no)\s+(?:put\s+|include\s+|use\s+)?(?:the\s+|a\s+)?(?:dollar\s+sign|currency\s+(?:symbol|sign)|\$)\b/iu;
const OMIT_ARTICLE_RE =
  /\b(?:without\s+(?:any\s+|an?\s+)?articles?|omit\s+(?:any\s+|the\s+)?articles?|no\s+articles?)\b/iu;
const ALPHABETICAL_RE = /\b(?:in\s+)?alphabetical(?:ly|\s+order)\b/iu;

const WORD_NUMBERS: Readonly<Record<string, number>> = {
  zero: 0,
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
};

function extractDecimalPlaces(prompt: string): number | undefined {
  const digitMatch =
    /\b(?:round(?:ed)?\s+to|to)\s+(\d+)\s+decimal\s+places?\b/iu.exec(prompt);
  if (digitMatch?.[1] !== undefined) {
    const n = Number.parseInt(digitMatch[1], 10);
    if (Number.isSafeInteger(n) && n >= 0 && n <= 8) return n;
  }
  const wordMatch =
    /\b(?:round(?:ed)?\s+to|to)\s+(zero|one|two|three|four|five|six)\s+decimal\s+places?\b/iu.exec(
      prompt,
    );
  if (wordMatch?.[1] !== undefined) {
    return WORD_NUMBERS[wordMatch[1].toLowerCase()];
  }
  if (/\bnearest\s+(?:whole\s+(?:number|percent(?:age)?)|integer|million|thousand|billion|dollar)\b/iu.test(prompt)) {
    return 0;
  }
  if (/\bnearest\s+tenth\b/iu.test(prompt)) return 1;
  if (/\bnearest\s+hundredth\b/iu.test(prompt)) return 2;
  return undefined;
}

function extractDateFormat(prompt: string): OutputDateFormat | undefined {
  if (/\bdd\/mm\/yyyy\b/iu.test(prompt)) return "dd/mm/yyyy";
  if (/\bmm\/dd\/yyyy\b/iu.test(prompt)) return "mm/dd/yyyy";
  if (/\byyyy-mm-dd\b/iu.test(prompt)) return "yyyy-mm-dd";
  return undefined;
}

function extractNameFormat(prompt: string): OutputNameFormat | undefined {
  if (/\bfirst\s+name\s+initial\.?\s+last\s+name\b/iu.test(prompt)) {
    return "initial_last";
  }
  if (/\b(?:last\s+name\s+only|surname\s+only|only\s+(?:the\s+)?(?:last\s+name|surname))\b/iu.test(prompt)) {
    return "last_only";
  }
  return undefined;
}

function extractListDelimiter(prompt: string): OutputListDelimiter | undefined {
  if (/\bsemicolon[- ]separated\b/iu.test(prompt)) return ";";
  if (/\bcomma[- ]separated\b/iu.test(prompt)) return ",";
  return undefined;
}

/** Extracts deterministic output formatting constraints from a task prompt. */
export function extractOutputContract(prompt: string): OutputContractSpec {
  const text = String(prompt ?? "");
  const numberOnly = NUMBER_ONLY_RE.test(text);
  const forbidPercentSign = FORBID_PERCENT_RE.test(text) || numberOnly;
  const forbidCurrencySign = FORBID_CURRENCY_RE.test(text) || numberOnly;
  const decimalPlaces = extractDecimalPlaces(text);
  const omitArticle = OMIT_ARTICLE_RE.test(text);
  const dateFormat = extractDateFormat(text);
  const nameFormat = extractNameFormat(text);
  const listDelimiter = extractListDelimiter(text);
  const alphabeticalOrder = ALPHABETICAL_RE.test(text);

  const required =
    numberOnly ||
    forbidPercentSign ||
    forbidCurrencySign ||
    decimalPlaces !== undefined ||
    omitArticle ||
    dateFormat !== undefined ||
    nameFormat !== undefined ||
    listDelimiter !== undefined ||
    alphabeticalOrder;

  return {
    required,
    numberOnly,
    forbidPercentSign,
    forbidCurrencySign,
    ...(decimalPlaces !== undefined ? { decimalPlaces } : {}),
    omitArticle,
    ...(dateFormat !== undefined ? { dateFormat } : {}),
    ...(nameFormat !== undefined ? { nameFormat } : {}),
    ...(listDelimiter !== undefined ? { listDelimiter } : {}),
    alphabeticalOrder,
  };
}

const PURE_NUMBER_RE = /^[+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?$/u;
const LEADING_ARTICLE_RE = /^(?:the|an?)\s+(.+)$/iu;

/** Validates a candidate answer string against an extracted OutputContractSpec. */
export function validateOutputContract(
  answer: string,
  spec: OutputContractSpec,
): OutputContractValidationResult {
  const raw = String(answer ?? "").trim();
  if (!spec.required || raw.length === 0) {
    return { ok: true, spec, violations: [] };
  }

  const violations: OutputContractViolation[] = [];
  let candidate = raw;

  if (spec.forbidPercentSign && candidate.includes("%")) {
    violations.push({
      code: "unexpected_percent_sign",
      message: "Prompt forbids including a '%' sign in the answer.",
    });
    candidate = candidate.replace(/%/gu, "").trim();
  }

  if (spec.forbidCurrencySign && /[$€£¥]/u.test(candidate)) {
    violations.push({
      code: "unexpected_currency_sign",
      message: "Prompt forbids including a currency symbol in the answer.",
    });
    candidate = candidate.replace(/[$€£¥]/gu, "").trim();
  }

  if (spec.omitArticle) {
    const match = LEADING_ARTICLE_RE.exec(candidate);
    if (match?.[1] !== undefined) {
      violations.push({
        code: "leading_article_present",
        message: "Prompt requests omitting leading articles ('a', 'an', 'the').",
      });
      candidate = match[1].trim();
    }
  }

  if (spec.numberOnly && !PURE_NUMBER_RE.test(candidate)) {
    violations.push({
      code: "non_numeric_wrapper",
      message: `Prompt requires a bare number only, got "${raw}".`,
    });
  }

  if (spec.decimalPlaces !== undefined && PURE_NUMBER_RE.test(candidate)) {
    const dotIdx = candidate.indexOf(".");
    const actualDecimals = dotIdx === -1 ? 0 : candidate.length - dotIdx - 1;
    if (actualDecimals !== spec.decimalPlaces) {
      violations.push({
        code: "decimal_precision_mismatch",
        message: `Expected ${spec.decimalPlaces} decimal place(s), got ${actualDecimals} in "${candidate}".`,
      });
      const num = Number(candidate.replace(/,/gu, ""));
      if (Number.isFinite(num)) {
        candidate = num.toFixed(spec.decimalPlaces);
      }
    }
  }

  if (spec.dateFormat !== undefined) {
    const dateOk =
      spec.dateFormat === "yyyy-mm-dd"
        ? /^\d{4}-\d{2}-\d{2}$/u.test(candidate)
        : /^\d{2}\/\d{2}\/\d{4}$/u.test(candidate);
    if (!dateOk) {
      violations.push({
        code: "date_format_mismatch",
        message: `Expected date in ${spec.dateFormat} format, got "${candidate}".`,
      });
    }
  }

  if (spec.nameFormat === "initial_last") {
    if (!/^[A-Z]\.\s+\S+(?:\s+\S+)?$/u.test(candidate)) {
      violations.push({
        code: "name_format_mismatch",
        message: `Expected "First Name Initial. Last Name" format (e.g. "C. Collins"), got "${candidate}".`,
      });
      const parts = candidate.split(/\s+/u).filter((p) => p.length > 0);
      if (parts.length >= 2) {
        const first = parts[0]!;
        const last = parts[parts.length - 1]!;
        if (/^[A-Za-z]/u.test(first)) {
          candidate = `${first[0]!.toUpperCase()}. ${last}`;
        }
      }
    }
  } else if (spec.nameFormat === "last_only") {
    const parts = candidate.split(/\s+/u).filter((p) => p.length > 0);
    if (parts.length > 1) {
      violations.push({
        code: "name_format_mismatch",
        message: `Expected surname/last name only, got "${candidate}".`,
      });
    }
  }

  if (spec.alphabeticalOrder) {
    const sep = spec.listDelimiter ?? ",";
    const items = candidate
      .split(sep)
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    if (items.length >= 2) {
      const sorted = [...items].sort((a, b) =>
        a.localeCompare(b, "en", { sensitivity: "base" }),
      );
      const isSorted = items.every((item, idx) => item === sorted[idx]);
      if (!isSorted) {
        violations.push({
          code: "list_not_alphabetical",
          message: `Prompt requires alphabetical ordering: expected "${sorted.join(`${sep} `)}".`,
        });
        candidate = sorted.join(`${sep} `);
      }
    }
  }

  const normalizedSuggestion =
    violations.length > 0 && candidate !== raw && candidate.length > 0
      ? candidate
      : undefined;

  return {
    ok: violations.length === 0,
    spec,
    violations,
    ...(normalizedSuggestion !== undefined ? { normalizedSuggestion } : {}),
  };
}
