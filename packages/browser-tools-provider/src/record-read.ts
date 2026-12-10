import type { JsonObject } from "@omega/core";

export const OMEGA_BROWSER_READ_RECORD_PROTOCOL = "omega-browser-read-record/v0" as const;
export const OMEGA_BROWSER_READ_RECORD_MAX_FIELDS = 8;
export const OMEGA_BROWSER_READ_RECORD_MAX_WAIT_MS = 10_000;
export const OMEGA_BROWSER_READ_RECORD_MAX_LABEL_CHARS = 200;
export const OMEGA_BROWSER_READ_RECORD_MAX_VALUE_CHARS = 1_000;

export interface OmegaBrowserReadRecordInput extends JsonObject {
  /** CSS selector of the row/link that opens the record detail page. */
  readonly selector?: string;
  /** Same-origin href of the record detail page; resolved against the current page URL. */
  readonly href?: string;
  /** Visible field labels to read from the detail page as rendered text. */
  readonly fields: string[];
  /** Extra settle delay after load, clamped to 10,000ms. */
  readonly waitMs?: number;
}

export type NormalizedBrowserReadRecordInput = {
  readonly selector?: string;
  readonly href?: string;
  readonly fields: string[];
  readonly waitMs: number;
};

/** Labels map to the first matching rendered-text value on the detail page, or null when unmatched. */
export type BrowserRecordFieldValues = Record<string, string | null>;

export interface OmegaBrowserReadRecordResult extends JsonObject {
  readonly protocol: typeof OMEGA_BROWSER_READ_RECORD_PROTOCOL;
  readonly providerId: string;
  /** URL and title of the record detail page the fields were read from. */
  readonly url: string;
  readonly title: string;
  readonly fields: BrowserRecordFieldValues;
  /** True when the browser navigated back to the page the record was opened from. */
  readonly returned: boolean;
}

export function normalizeBrowserReadRecordInput(
  input: OmegaBrowserReadRecordInput,
): NormalizedBrowserReadRecordInput {
  const rawInput = input as Record<string, unknown>;
  const selector = optionalTrimmedString(rawInput["selector"], "selector");
  const href = optionalTrimmedString(rawInput["href"], "href");
  if ((selector === undefined) === (href === undefined)) {
    throw readRecordError("requires exactly one of selector or href to open the record detail page.");
  }

  const rawFields = rawInput["fields"];
  if (!Array.isArray(rawFields) || rawFields.length < 1 || rawFields.length > OMEGA_BROWSER_READ_RECORD_MAX_FIELDS) {
    throw readRecordError(`fields must contain between 1 and ${OMEGA_BROWSER_READ_RECORD_MAX_FIELDS} labels.`);
  }
  const seen = new Set<string>();
  const fields = rawFields.map((rawField, index) => {
    if (typeof rawField !== "string") throw readRecordError(`fields[${index}] must be a nonempty string.`);
    const label = rawField.replace(/\s+/gu, " ").trim();
    if (label.length === 0) throw readRecordError(`fields[${index}] must be a nonempty string.`);
    if (label.length > OMEGA_BROWSER_READ_RECORD_MAX_LABEL_CHARS) {
      throw readRecordError(`fields[${index}] must be at most ${OMEGA_BROWSER_READ_RECORD_MAX_LABEL_CHARS} characters.`);
    }
    const comparable = label.toLocaleLowerCase("en-US");
    if (seen.has(comparable)) throw readRecordError(`fields[${index}] duplicates ${JSON.stringify(label)}; labels must be unique.`);
    seen.add(comparable);
    return label;
  });

  const rawWaitMs = rawInput["waitMs"];
  if (rawWaitMs !== undefined && (typeof rawWaitMs !== "number" || !Number.isFinite(rawWaitMs) || rawWaitMs < 0)) {
    throw readRecordError("waitMs must be a non-negative number when provided.");
  }
  const waitMs = Math.min(Math.trunc(rawWaitMs ?? 0), OMEGA_BROWSER_READ_RECORD_MAX_WAIT_MS);

  return {
    ...(selector !== undefined ? { selector } : {}),
    ...(href !== undefined ? { href } : {}),
    fields,
    waitMs,
  };
}

/**
 * Runs in the page realm; keep every runtime dependency nested so Playwright can serialize it.
 * Reads each label's RENDERED text value from th/td pairs, dt/dd pairs, or a label element
 * followed by an adjacent value element. Form control values (input/textarea/select) are never
 * read — the same credential-safety rule as the rest of the provider.
 */
export function collectBrowserRecordFields(labels: string[]): Record<string, string | null> {
  const MAX_VALUE_CHARS = 1_000;
  const MAX_SCANNED_ELEMENTS = 20_000;
  const FORM_VALUE_TAGS = ["INPUT", "TEXTAREA", "SELECT", "OPTION", "SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE"];
  // Row/list containers are never label elements in the generic strategy: their next sibling is
  // another row, so treating them as labels would read a neighboring record's text as the value.
  const CONTAINER_TAGS = ["HTML", "HEAD", "BODY", "TABLE", "THEAD", "TBODY", "TFOOT", "TR", "DL", "DT"];

  const view = document.defaultView;
  if (view === null) throw new Error("browser_read_record cannot access the page window.");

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

  const renderedText = (element: Element): string => {
    if (FORM_VALUE_TAGS.includes(element.tagName)) return "";
    const pieces: string[] = [];
    const visit = (node: Node): void => {
      if (node.nodeType === 3) {
        pieces.push(node.nodeValue ?? "");
        return;
      }
      if (node.nodeType !== 1) return;
      const child = node as Element;
      if (FORM_VALUE_TAGS.includes(child.tagName) || !isVisible(child)) return;
      pieces.push(" ");
      for (const grandchild of Array.from(child.childNodes)) visit(grandchild);
      pieces.push(" ");
    };
    for (const child of Array.from(element.childNodes)) visit(child);
    return pieces.join("").replace(/\s+/gu, " ").trim().slice(0, MAX_VALUE_CHARS);
  };

  const comparableLabel = (value: string): string =>
    value.replace(/\s+/gu, " ").trim().replace(/[:：]\s*$/u, "").toLocaleLowerCase("en-US");

  const labelMatches = (element: Element, wanted: string): boolean =>
    isVisible(element) && comparableLabel(renderedText(element)) === wanted;

  // Cheap pre-filter before the rendered-text comparison: a label cell's raw text
  // cannot be much longer than the label itself.
  const couldMatch = (element: Element, wanted: string): boolean => {
    const raw = element.textContent ?? "";
    return raw.trim().length > 0 && raw.trim().length <= wanted.length + 24;
  };

  const requestedLabels = new Set(labels.map(comparableLabel));
  const valueAfter = (element: Element, valueTag?: string): string | null => {
    let sibling = element.nextElementSibling;
    while (sibling !== null) {
      // Semantic pairs may have harmless intervening elements, but another label ends the field.
      if (["DT", "TH", "LABEL"].includes(sibling.tagName)) return null;
      if (valueTag !== undefined && sibling.tagName !== valueTag) {
        sibling = sibling.nextElementSibling;
        continue;
      }
      // The first associated value is terminal, including an empty, hidden or form-only value.
      // Generic labels have only an adjacent value: never scan through unrelated siblings.
      if (!isVisible(sibling) || FORM_VALUE_TAGS.includes(sibling.tagName)) return null;
      const text = renderedText(sibling);
      if (valueTag === undefined && requestedLabels.has(comparableLabel(text))) return null;
      return text.length > 0 ? text : null;
    }
    return null;
  };

  const findValue = (wanted: string): string | null => {
    for (const th of Array.from(document.querySelectorAll("th"))) {
      if (!couldMatch(th, wanted) || !labelMatches(th, wanted)) continue;
      return valueAfter(th, "TD");
    }
    for (const dt of Array.from(document.querySelectorAll("dt"))) {
      if (!couldMatch(dt, wanted) || !labelMatches(dt, wanted)) continue;
      return valueAfter(dt, "DD");
    }
    const all = Array.from(document.querySelectorAll("*")).slice(0, MAX_SCANNED_ELEMENTS);
    for (const element of all) {
      if (FORM_VALUE_TAGS.includes(element.tagName) || CONTAINER_TAGS.includes(element.tagName)) continue;
      if (!couldMatch(element, wanted) || !labelMatches(element, wanted)) continue;
      return valueAfter(element);
    }
    return null;
  };

  const record: Record<string, string | null> = {};
  for (const label of labels) {
    // defineProperty keeps model-chosen labels like "__proto__" as plain data keys.
    Object.defineProperty(record, label, {
      value: findValue(comparableLabel(label)),
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return record;
}

function optionalTrimmedString(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.trim().length === 0) {
    throw readRecordError(`${field} must be a nonempty string when provided.`);
  }
  return value.trim();
}

function readRecordError(detail: string): Error {
  return new Error(`browser_read_record ${detail}`);
}
