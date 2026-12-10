import type { JsonObject } from "@omega/core";

import type { CredentialSafeUrlProjection } from "./credential-safe-url.js";

export const OMEGA_BROWSER_DOM_QUERY_PROTOCOL = "omega-browser-dom-query/v0" as const;
export const OMEGA_BROWSER_DOM_QUERY_MAX_FIELDS = 16;
export const OMEGA_BROWSER_DOM_QUERY_MAX_ROWS = 1_000;
export const OMEGA_BROWSER_DOM_QUERY_DEFAULT_MAX_ROWS = 100;
export const OMEGA_BROWSER_DOM_QUERY_MAX_SCANNED_ROOTS = 5_000;
export const OMEGA_BROWSER_DOM_QUERY_MAX_VALUES_PER_FIELD = 20;
export const OMEGA_BROWSER_DOM_QUERY_MAX_FIELD_CHARS = 1_000;
export const OMEGA_BROWSER_DOM_QUERY_MAX_RESULT_CHARS = 1_000_000;

export type OmegaBrowserDomQuerySource =
  | "text"
  | "href"
  | "id"
  | "role"
  | "aria-label"
  | "title"
  | "name"
  | "type";

export interface OmegaBrowserDomQueryField extends JsonObject {
  readonly name: string;
  /** Omit to project the root itself; otherwise selects matching descendants. */
  readonly selector?: string;
  readonly source: OmegaBrowserDomQuerySource;
}

export interface OmegaBrowserDomQueryPredicate extends JsonObject {
  readonly field: string;
  readonly equalsAny?: string[];
  readonly containsAny?: string[];
  /** Defaults to true. */
  readonly caseSensitive?: boolean;
}

export interface OmegaBrowserDomQueryInput extends JsonObject {
  readonly selector: string;
  readonly fields: OmegaBrowserDomQueryField[];
  /** Predicates are ANDed; conditions inside one predicate are ORed. */
  readonly where?: OmegaBrowserDomQueryPredicate[];
  readonly maxRows?: number;
}

export type NormalizedBrowserDomQueryField = {
  readonly name: string;
  readonly selector?: string;
  readonly source: OmegaBrowserDomQuerySource;
};

export type NormalizedBrowserDomQueryPredicate = {
  readonly field: string;
  readonly equalsAny: string[];
  readonly containsAny: string[];
  readonly caseSensitive: boolean;
};

export type NormalizedBrowserDomQueryInput = {
  readonly selector: string;
  readonly fields: NormalizedBrowserDomQueryField[];
  readonly where: NormalizedBrowserDomQueryPredicate[];
  readonly maxRows: number;
};

/** Field names map to arrays because one relative selector may match multiple descendants. */
export type OmegaBrowserDomQueryRow = Record<string, string[]>;

export type BrowserDomQueryCollection = {
  readonly selector: string;
  readonly fields: NormalizedBrowserDomQueryField[];
  readonly where: NormalizedBrowserDomQueryPredicate[];
  readonly maxRows: number;
  readonly rows: OmegaBrowserDomQueryRow[];
  readonly totalCandidates: number;
  readonly visibleCandidates: number;
  readonly scannedCandidates: number;
  readonly matchedRows: number;
  readonly returnedRows: number;
  /** Serialized character count of query metadata plus `rows`, including JSON structure. */
  readonly resultChars: number;
  readonly scanTruncated: boolean;
  readonly rowLimitTruncated: boolean;
  readonly valueLimitTruncated: boolean;
  readonly fieldCharsTruncated: boolean;
  readonly resultCharsTruncated: boolean;
  /** Number of row/field projections that exceeded the per-field value count. */
  readonly valueLimitTruncations: number;
  /** Number of projected values shortened to the per-value character cap. */
  readonly fieldCharTruncations: number;
  /** Subset of fieldCharTruncations caused by a `text` projection. */
  readonly textTruncations: number;
};

export interface OmegaBrowserDomQueryResult extends JsonObject {
  readonly protocol: typeof OMEGA_BROWSER_DOM_QUERY_PROTOCOL;
  readonly providerId: string;
  readonly url: string;
  readonly title: string;
  readonly selector: string;
  readonly fields: NormalizedBrowserDomQueryField[];
  readonly where: NormalizedBrowserDomQueryPredicate[];
  readonly maxRows: number;
  readonly rows: OmegaBrowserDomQueryRow[];
  readonly totalCandidates: number;
  readonly visibleCandidates: number;
  readonly scannedCandidates: number;
  readonly matchedRows: number;
  readonly returnedRows: number;
  readonly resultChars: number;
  readonly scanTruncated: boolean;
  readonly rowLimitTruncated: boolean;
  readonly valueLimitTruncated: boolean;
  readonly fieldCharsTruncated: boolean;
  readonly resultCharsTruncated: boolean;
  readonly valueLimitTruncations: number;
  readonly fieldCharTruncations: number;
  readonly textTruncations: number;
  readonly truncated: boolean;
  readonly complete: boolean;
  readonly warnings: string[];
}

const DOM_QUERY_SOURCES: readonly OmegaBrowserDomQuerySource[] = [
  "text",
  "href",
  "id",
  "role",
  "aria-label",
  "title",
  "name",
  "type",
];

export function normalizeBrowserDomQueryInput(
  input: OmegaBrowserDomQueryInput,
): NormalizedBrowserDomQueryInput {
  const rawInput = input as Record<string, unknown>;
  const selector = boundedSelectorString(rawInput["selector"], "selector");
  const rawFields = rawInput["fields"];
  if (!Array.isArray(rawFields) || rawFields.length < 1 || rawFields.length > OMEGA_BROWSER_DOM_QUERY_MAX_FIELDS) {
    throw domQueryError(`fields must contain between 1 and ${OMEGA_BROWSER_DOM_QUERY_MAX_FIELDS} entries.`);
  }

  const names = new Set<string>();
  const fields = rawFields.map((rawField, index): NormalizedBrowserDomQueryField => {
    const field = requiredObject(rawField, `fields[${index}]`);
    const name = boundedNormalizedString(field["name"], `fields[${index}].name`);
    if (names.has(name)) {
      throw domQueryError(`fields[${index}].name duplicates ${quotedSnippet(name)}; field names must be unique.`);
    }
    names.add(name);
    const source = field["source"];
    if (typeof source !== "string" || !DOM_QUERY_SOURCES.includes(source as OmegaBrowserDomQuerySource)) {
      throw domQueryError(
        `fields[${index}].source must be one of text, href, id, role, aria-label, title, name, or type.`,
      );
    }
    const rawSelector = field["selector"];
    if (rawSelector === undefined) return { name, source: source as OmegaBrowserDomQuerySource };
    return {
      name,
      selector: boundedSelectorString(rawSelector, `fields[${index}].selector`),
      source: source as OmegaBrowserDomQuerySource,
    };
  });

  const rawWhere = rawInput["where"];
  let where: NormalizedBrowserDomQueryPredicate[] = [];
  if (rawWhere !== undefined) {
    if (!Array.isArray(rawWhere) || rawWhere.length < 1 || rawWhere.length > OMEGA_BROWSER_DOM_QUERY_MAX_FIELDS) {
      throw domQueryError(`where must contain between 1 and ${OMEGA_BROWSER_DOM_QUERY_MAX_FIELDS} predicates when provided.`);
    }
    where = rawWhere.map((rawPredicate, index): NormalizedBrowserDomQueryPredicate => {
      const predicate = requiredObject(rawPredicate, `where[${index}]`);
      const field = boundedNormalizedString(predicate["field"], `where[${index}].field`);
      if (!names.has(field)) {
        throw domQueryError(
          `where[${index}].field ${quotedSnippet(field)} is unknown; available fields: ${fieldDiagnostic(fields)}.`,
        );
      }
      const equalsAny = normalizedConditionValues(predicate["equalsAny"], `where[${index}].equalsAny`);
      const containsAny = normalizedConditionValues(predicate["containsAny"], `where[${index}].containsAny`);
      if (equalsAny.length === 0 && containsAny.length === 0) {
        throw domQueryError(`where[${index}] requires a nonempty equalsAny or containsAny condition.`);
      }
      const rawCaseSensitive = predicate["caseSensitive"];
      if (rawCaseSensitive !== undefined && typeof rawCaseSensitive !== "boolean") {
        throw domQueryError(`where[${index}].caseSensitive must be a boolean when provided.`);
      }
      return {
        field,
        equalsAny,
        containsAny,
        caseSensitive: rawCaseSensitive ?? true,
      };
    });
  }

  const rawMaxRows = rawInput["maxRows"];
  const maxRows = rawMaxRows === undefined ? OMEGA_BROWSER_DOM_QUERY_DEFAULT_MAX_ROWS : rawMaxRows;
  if (!Number.isInteger(maxRows) || typeof maxRows !== "number" || maxRows < 1 || maxRows > OMEGA_BROWSER_DOM_QUERY_MAX_ROWS) {
    throw domQueryError(`maxRows must be an integer between 1 and ${OMEGA_BROWSER_DOM_QUERY_MAX_ROWS}.`);
  }

  const normalized = { selector, fields, where, maxRows };
  if (JSON.stringify(normalized).length + 2 > OMEGA_BROWSER_DOM_QUERY_MAX_RESULT_CHARS) {
    throw domQueryError(
      `query metadata exceeds the ${OMEGA_BROWSER_DOM_QUERY_MAX_RESULT_CHARS}-character result budget.`,
    );
  }
  return normalized;
}

/**
 * Runs in the page realm. Keep every runtime dependency nested in this function so Playwright can serialize it.
 */
export function collectBrowserDomQuery(
  input: NormalizedBrowserDomQueryInput,
  projectUrl: CredentialSafeUrlProjection
): BrowserDomQueryCollection {
  const MAX_SCANNED_ROOTS = 5_000;
  const MAX_VALUES_PER_FIELD = 20;
  const MAX_FIELD_CHARS = 1_000;
  const MAX_RESULT_CHARS = 1_000_000;

  type Projection = { value: string; truncated: boolean; text: boolean };

  const view = document.defaultView;
  if (view === null) throw new Error("browser_dom_query cannot access the page window.");

  const isVisible = (element: Element): boolean => {
    if (!element.isConnected) return false;
    let current: Element | null = element;
    while (current !== null) {
      if (current.hasAttribute("hidden") || current.getAttribute("aria-hidden")?.toLowerCase() === "true") {
        return false;
      }
      if (current.tagName === "INPUT" && current.getAttribute("type")?.toLowerCase() === "hidden") return false;
      const style = view.getComputedStyle(current);
      if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse") return false;
      if (style.opacity !== "" && Number.parseFloat(style.opacity) <= 0) return false;
      if (style.getPropertyValue("content-visibility") === "hidden") return false;
      current = current.parentElement;
    }
    try {
      return element.getClientRects().length > 0;
    } catch {
      return false;
    }
  };

  const boundedNormalized = (raw: string): { value: string; truncated: boolean } => {
    const output: string[] = [];
    let count = 0;
    let pendingWhitespace = false;
    for (const character of raw) {
      if (/\s/u.test(character)) {
        if (count > 0) pendingWhitespace = true;
        continue;
      }
      const separatorChars = pendingWhitespace && count > 0 ? 1 : 0;
      if (count + separatorChars + 1 > MAX_FIELD_CHARS) {
        return { value: output.join(""), truncated: true };
      }
      if (separatorChars === 1) {
        output.push(" ");
        count += 1;
      }
      output.push(character);
      count += 1;
      pendingWhitespace = false;
    }
    return { value: output.join(""), truncated: false };
  };

  const visibleText = (element: Element): Projection => {
    const excludedTags = new Set(["INPUT", "TEXTAREA", "SELECT", "OPTION", "SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE"]);
    if (excludedTags.has(element.tagName)) return { value: "", truncated: false, text: true };

    const output: string[] = [];
    let count = 0;
    let pendingWhitespace = false;
    let truncated = false;

    const append = (raw: string): boolean => {
      for (const character of raw) {
        if (/\s/u.test(character)) {
          if (count > 0) pendingWhitespace = true;
          continue;
        }
        const separatorChars = pendingWhitespace && count > 0 ? 1 : 0;
        if (count + separatorChars + 1 > MAX_FIELD_CHARS) {
          truncated = true;
          return false;
        }
        if (separatorChars === 1) {
          output.push(" ");
          count += 1;
        }
        output.push(character);
        count += 1;
        pendingWhitespace = false;
      }
      return true;
    };

    const visit = (node: Node): boolean => {
      if (node.nodeType === 3) return append(node.nodeValue ?? "");
      if (node.nodeType !== 1) return true;
      const child = node as Element;
      if (!isVisible(child) || excludedTags.has(child.tagName)) return true;
      if (child.tagName === "BR") return append(" ");
      const display = view.getComputedStyle(child).display;
      const blockBoundary = display !== "contents" && !display.startsWith("inline");
      if (blockBoundary && !append(" ")) return false;
      for (const grandchild of Array.from(child.childNodes)) {
        if (!visit(grandchild)) return false;
      }
      return !blockBoundary || append(" ");
    };

    for (const child of Array.from(element.childNodes)) {
      if (!visit(child)) break;
    }
    return { value: output.join(""), truncated, text: true };
  };

  const safeHref = (element: Element): string | undefined => {
    const rawHref = element.getAttribute("href");
    if (rawHref === null) return undefined;
    const trimmed = rawHref.trim();
    if (trimmed.length === 0) return undefined;
    if (trimmed.startsWith("#")) {
      try {
        const resolved = new URL(trimmed, document.baseURI);
        const current = new URL(document.location.href);
        const resolvedPage = resolved.href.slice(0, resolved.href.length - resolved.hash.length);
        const currentPage = current.href.slice(0, current.href.length - current.hash.length);
        if (resolvedPage === currentPage && resolved.hash.length > 1) return resolved.hash;
        return undefined;
      } catch {
        return undefined;
      }
    }
    // The provider's ONE credential-safe projection, injected by `evaluateWithUrlProjection`.
    return projectUrl(trimmed, document.baseURI);
  };

  const project = (element: Element, source: OmegaBrowserDomQuerySource): Projection | undefined => {
    if (source === "text") return visibleText(element);
    if (source === "href") {
      const href = safeHref(element);
      if (href === undefined) return undefined;
      const bounded = boundedNormalized(href);
      return { ...bounded, text: false };
    }
    const attributeName = source;
    const raw = element.getAttribute(attributeName);
    if (raw === null) return undefined;
    const bounded = boundedNormalized(raw);
    return { ...bounded, text: false };
  };

  const preparedWhere = input.where.map((predicate) => ({
    field: predicate.field,
    equalsAny: predicate.caseSensitive
      ? predicate.equalsAny
      : predicate.equalsAny.map((value) => value.toLocaleLowerCase("en-US")),
    containsAny: predicate.caseSensitive
      ? predicate.containsAny
      : predicate.containsAny.map((value) => value.toLocaleLowerCase("en-US")),
    caseSensitive: predicate.caseSensitive,
  }));

  const rowMatches = (row: OmegaBrowserDomQueryRow): boolean => preparedWhere.every((predicate) => {
    const projected = row[predicate.field];
    if (!Array.isArray(projected)) return false;
    return projected.some((rawValue) => {
      if (typeof rawValue !== "string") return false;
      const value = predicate.caseSensitive ? rawValue : rawValue.toLocaleLowerCase("en-US");
      return predicate.equalsAny.some((candidate) => value === candidate) ||
        predicate.containsAny.some((candidate) => value.includes(candidate));
    });
  });

  let roots: Element[];
  try {
    roots = Array.from(document.querySelectorAll(input.selector));
  } catch {
    throw new Error("browser_dom_query selector is invalid CSS; provide a valid root selector.");
  }
  const validationRoot = document.createElement("div");
  for (let fieldIndex = 0; fieldIndex < input.fields.length; fieldIndex += 1) {
    const selector = input.fields[fieldIndex]?.selector;
    if (selector === undefined) continue;
    try {
      validationRoot.querySelectorAll(selector);
    } catch {
      throw new Error(`browser_dom_query fields[${fieldIndex}].selector is invalid CSS; provide a valid relative selector.`);
    }
  }

  const totalCandidates = roots.length;
  const scannedCandidates = Math.min(totalCandidates, MAX_SCANNED_ROOTS);
  const rows: OmegaBrowserDomQueryRow[] = [];
  let visibleCandidates = 0;
  let matchedRows = 0;
  let valueLimitTruncations = 0;
  let fieldCharTruncations = 0;
  let textTruncations = 0;
  let resultChars = JSON.stringify({
    selector: input.selector,
    fields: input.fields,
    where: input.where,
    maxRows: input.maxRows,
  }).length + 2;
  if (resultChars > MAX_RESULT_CHARS) {
    throw new Error(`browser_dom_query query metadata exceeds the ${MAX_RESULT_CHARS}-character result budget.`);
  }
  let resultCharsTruncated = false;

  for (let rootIndex = 0; rootIndex < scannedCandidates; rootIndex += 1) {
    const root = roots[rootIndex]!;
    if (!isVisible(root)) continue;
    visibleCandidates += 1;
    const row: Record<string, string[]> = {};

    for (const field of input.fields) {
      const matches = field.selector === undefined
        ? [root]
        : Array.from(root.querySelectorAll(field.selector)).filter((candidate) => candidate !== root && root.contains(candidate));
      const values: string[] = [];
      let valueOverflow = false;
      for (const match of matches) {
        if (!isVisible(match)) continue;
        const projection = project(match, field.source);
        if (projection === undefined) continue;
        if (values.length >= MAX_VALUES_PER_FIELD) {
          valueOverflow = true;
          break;
        }
        values.push(projection.value);
        if (projection.truncated) {
          fieldCharTruncations += 1;
          if (projection.text) textTruncations += 1;
        }
      }
      if (valueOverflow) valueLimitTruncations += 1;
      Object.defineProperty(row, field.name, {
        value: values,
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }

    const projectedRow = row as OmegaBrowserDomQueryRow;
    if (!rowMatches(projectedRow)) continue;
    matchedRows += 1;
    if (matchedRows > input.maxRows || resultCharsTruncated) continue;

    const serializedRow = JSON.stringify(projectedRow);
    const additionalChars = serializedRow.length + (rows.length > 0 ? 1 : 0);
    if (resultChars + additionalChars > MAX_RESULT_CHARS) {
      resultCharsTruncated = true;
      continue;
    }
    rows.push(projectedRow);
    resultChars += additionalChars;
  }

  const scanTruncated = scannedCandidates < totalCandidates;
  const rowLimitTruncated = matchedRows > input.maxRows;
  const valueLimitTruncated = valueLimitTruncations > 0;
  const fieldCharsTruncated = fieldCharTruncations > 0;
  return {
    selector: input.selector,
    fields: input.fields,
    where: input.where,
    maxRows: input.maxRows,
    rows,
    totalCandidates,
    visibleCandidates,
    scannedCandidates,
    matchedRows,
    returnedRows: rows.length,
    resultChars,
    scanTruncated,
    rowLimitTruncated,
    valueLimitTruncated,
    fieldCharsTruncated,
    resultCharsTruncated,
    valueLimitTruncations,
    fieldCharTruncations,
    textTruncations,
  };
}

export function buildBrowserDomQueryResult(
  collection: BrowserDomQueryCollection,
  metadata: { providerId: string; url: string; title: string },
): OmegaBrowserDomQueryResult {
  const scanTruncated = collection.scannedCandidates < collection.totalCandidates || collection.scanTruncated;
  const rowLimitTruncated = collection.matchedRows > collection.maxRows || collection.rowLimitTruncated;
  const valueLimitTruncated = collection.valueLimitTruncations > 0 || collection.valueLimitTruncated;
  const fieldCharsTruncated = collection.fieldCharTruncations > 0 || collection.fieldCharsTruncated;
  const resultCharsTruncated = collection.resultCharsTruncated;
  const allMatchingRowsReturned = collection.returnedRows === collection.matchedRows;
  const truncated = scanTruncated || !allMatchingRowsReturned || valueLimitTruncated ||
    fieldCharsTruncated || resultCharsTruncated;
  const warnings: string[] = [];
  if (scanTruncated) {
    warnings.push(
      `Only ${collection.scannedCandidates} of ${collection.totalCandidates} root candidate(s) were scanned under the ${OMEGA_BROWSER_DOM_QUERY_MAX_SCANNED_ROOTS}-root hard limit.`,
    );
  }
  if (rowLimitTruncated) {
    warnings.push(
      `${collection.matchedRows} row(s) matched, but maxRows=${collection.maxRows} permits at most ${Math.min(collection.matchedRows, collection.maxRows)}.`,
    );
  }
  if (resultCharsTruncated) {
    warnings.push(
      `Returned rows reached the ${OMEGA_BROWSER_DOM_QUERY_MAX_RESULT_CHARS}-character result budget; only a complete DOM-order prefix of whole rows is included.`,
    );
  }
  if (valueLimitTruncated) {
    warnings.push(
      `${collection.valueLimitTruncations} row/field projection(s) exceeded ${OMEGA_BROWSER_DOM_QUERY_MAX_VALUES_PER_FIELD} values.`,
    );
  }
  if (fieldCharsTruncated) {
    const textDetail = collection.textTruncations > 0
      ? `, including ${collection.textTruncations} text value(s)`
      : "";
    warnings.push(
      `${collection.fieldCharTruncations} projected value(s) exceeded ${OMEGA_BROWSER_DOM_QUERY_MAX_FIELD_CHARS} characters${textDetail}.`,
    );
  }

  return {
    protocol: OMEGA_BROWSER_DOM_QUERY_PROTOCOL,
    providerId: metadata.providerId,
    url: metadata.url,
    title: metadata.title,
    selector: collection.selector,
    fields: collection.fields,
    where: collection.where,
    maxRows: collection.maxRows,
    rows: collection.rows,
    totalCandidates: collection.totalCandidates,
    visibleCandidates: collection.visibleCandidates,
    scannedCandidates: collection.scannedCandidates,
    matchedRows: collection.matchedRows,
    returnedRows: collection.returnedRows,
    resultChars: collection.resultChars,
    scanTruncated,
    rowLimitTruncated,
    valueLimitTruncated,
    fieldCharsTruncated,
    resultCharsTruncated,
    valueLimitTruncations: collection.valueLimitTruncations,
    fieldCharTruncations: collection.fieldCharTruncations,
    textTruncations: collection.textTruncations,
    truncated,
    complete: !truncated,
    warnings,
  };
}

function requiredObject(value: unknown, field: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw domQueryError(`${field} must be an object.`);
  }
  return value as Record<string, unknown>;
}

function requiredNonemptyString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw domQueryError(`${field} must be a nonempty string.`);
  }
  return value.trim();
}

function boundedSelectorString(value: unknown, field: string): string {
  const selector = requiredNonemptyString(value, field);
  if (charCountExceeds(selector, OMEGA_BROWSER_DOM_QUERY_MAX_FIELD_CHARS)) {
    throw domQueryError(`${field} must be at most ${OMEGA_BROWSER_DOM_QUERY_MAX_FIELD_CHARS} characters.`);
  }
  return selector;
}

function boundedNormalizedString(value: unknown, field: string): string {
  if (typeof value !== "string") throw domQueryError(`${field} must be a nonempty string.`);
  const normalized = normalizeWhitespace(value);
  if (normalized.length === 0) throw domQueryError(`${field} must be a nonempty string.`);
  if (charCountExceeds(normalized, OMEGA_BROWSER_DOM_QUERY_MAX_FIELD_CHARS)) {
    throw domQueryError(`${field} must be at most ${OMEGA_BROWSER_DOM_QUERY_MAX_FIELD_CHARS} characters.`);
  }
  return normalized;
}

function normalizedConditionValues(value: unknown, field: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > OMEGA_BROWSER_DOM_QUERY_MAX_VALUES_PER_FIELD) {
    throw domQueryError(
      `${field} must be an array containing at most ${OMEGA_BROWSER_DOM_QUERY_MAX_VALUES_PER_FIELD} values when provided.`,
    );
  }
  return value.map((item, index) => boundedNormalizedString(item, `${field}[${index}]`));
}

function normalizeWhitespace(value: string): string {
  return value.replace(/\s+/gu, " ").trim();
}

function charCountExceeds(value: string, maximum: number): boolean {
  let count = 0;
  for (const _character of value) {
    count += 1;
    if (count > maximum) return true;
  }
  return false;
}

function fieldDiagnostic(fields: readonly NormalizedBrowserDomQueryField[]): string {
  const diagnostic = fields.map((field) => JSON.stringify(field.name)).join(", ");
  return diagnostic.length <= 300 ? diagnostic : `${diagnostic.slice(0, 297)}...`;
}

function quotedSnippet(value: string): string {
  const clipped = value.length <= 80 ? value : `${value.slice(0, 77)}...`;
  return JSON.stringify(clipped);
}

function domQueryError(detail: string): Error {
  return new Error(`browser_dom_query ${detail}`);
}
