/**
 * Consequence-based approval for the acting browser tools. A click on a control that pays, sends,
 * deletes or agrees, or a submit of a form that holds a password or a card field, is not the same as a
 * click on a menu. {@link consequentialReason} reads facts the page reports about the target and says
 * why a call is consequential; the provider then asks the host to approve that call whatever its
 * autonomy or risk threshold says, and refuses it when there is no one to ask.
 *
 * The reason names a kind and, for a name match, the matched word. It carries no page text.
 */

/** The words that make a control's name consequential: case-insensitive, whole words. One list, documented in `browser-options.md`. */
export const BROWSER_CONSEQUENTIAL_WORDS: readonly string[] = Object.freeze([
  "pay", "buy", "order", "purchase", "checkout", "send", "delete", "remove", "confirm", "agree", "subscribe"
]);

const WORD_PATTERN = new RegExp(`(?<![\\p{L}\\p{N}_])(${BROWSER_CONSEQUENTIAL_WORDS.join("|")})(?![\\p{L}\\p{N}_])`, "iu");

/** What the page reports about the element a call acts on. */
export interface BrowserTargetFacts {
  /** The first non-empty name source (aria-label, referenced or label text, value, text, title, alt), trimmed and capped; matched in the host process and not returned. */
  readonly name: string;
  /** Every non-empty name source of the element, each trimmed and capped; the name check reads all of them. */
  readonly names?: readonly string[];
  /** A key press (Enter or Space) activates the element: a button, a link, a checkbox or radio, or a button-like role. */
  readonly activates?: boolean;
  /** The element takes typed text: a text-like `input`, a `textarea` or a `contenteditable` element. Enter there submits its form; Space types a space. */
  readonly textEntry?: boolean;
  /** The element is a submit control: a button or input in a form that submits it. */
  readonly submitControl: boolean;
  /** The element's form holds an `input[type=password]`. */
  readonly formHasPassword: boolean;
  /** The element's form holds an input whose `autocomplete` has a `cc-*` token. */
  readonly formHasCard: boolean;
  /** The name of the form's first submit control, for a key press that submits the form from a field. */
  readonly formSubmitName?: string;
  /** Every non-empty name source of the form's first submit control. */
  readonly formSubmitNames?: readonly string[];
}

/**
 * The kinds of reason, in the order they are reported. `page-content` is the question about one flagged origin.
 * `page-content-overflow` is the question asked when the session's earlier flagged sites could not all be kept: it
 * is asked before every page-changing call, and only an approval of a question of this kind ends it. `secret-fill`
 * is the question before a secret fill on a held origin; it is asked on every such fill.
 */
export type BrowserConsequentialKind = "password-form" | "card-form" | "submit-control" | "name" | "unchecked" | "page-content" | "page-content-overflow" | "secret-fill";

/** The question the provider puts to the host's approver. */
export interface BrowserConsequentialRequest {
  /** The tool that was called. */
  readonly tool: "browser_click" | "browser_press_key" | "browser_fill_form" | "browser_type" | "browser_upload_file" | "browser_drag" | "browser_select" | "browser_handle_dialog" | "browser_read_record" | "browser_table_aggregate" | "browser_type_secret";
  /** Why the call is consequential, such as `submit control` or `name matches "pay"`, for `page-content` the flagged classes, for `page-content-overflow` a fixed sentence, or for `secret-fill` the secret's name and the held origin, or that the held origins did not all fit (and, when the fill is also consequential, that reason too); no page text beyond the matched word and no secret value. */
  readonly reason: string;
  readonly kinds: readonly BrowserConsequentialKind[];
  /** The origin of the page, without path, query or credentials; absent when it cannot be read. It is scrubbed like the reason, so it can carry `<secret:NAME>` where a remembered value appears in it. */
  readonly origin?: string;
}

/** The first matched word of a name, lowercased, or `undefined`. */
export function consequentialWord(name: string): string | undefined {
  return WORD_PATTERN.exec(name)?.[1]?.toLowerCase();
}

/** The first matched word over several name sources, in order, or `undefined`. */
function consequentialWordOf(names: readonly string[]): string | undefined {
  for (const name of names) {
    const word = consequentialWord(name);
    if (word !== undefined) return word;
  }
  return undefined;
}

/** The reason when the page cannot report facts about a target that was resolved. */
export const BROWSER_TARGET_UNCHECKED_REASON = "target could not be checked";

/**
 * Why a call on this target is consequential, or `undefined` when it is not. A page that reports
 * `submitControl` or a form field kind makes the call consequential; so does a name with one of
 * {@link BROWSER_CONSEQUENTIAL_WORDS}.
 *
 * @param mode what the call does with the target. `control`: it acts on the control itself (a click, or
 *   Space on a focused control), so its name and `submitControl` count. `form-submit`: Enter in a
 *   form field submits the form, so the form's kinds and its submit control's name count. `form-field`:
 *   it fills a form field, so only the form's password and card kinds count. `key-enter`: Enter on an
 *   element that is not a text field activates it and can submit its form, so everything `control` and
 *   `form-submit` read counts.
 */
export function consequentialReason(facts: BrowserTargetFacts, mode: BrowserConsequentialMode = "control"): { readonly reason: string; readonly kinds: readonly BrowserConsequentialKind[] } | undefined {
  const parts: string[] = [];
  const kinds: BrowserConsequentialKind[] = [];
  if (facts.formHasPassword) { parts.push("form with a password field"); kinds.push("password-form"); }
  if (facts.formHasCard) { parts.push("form with a card field (cc-*)"); kinds.push("card-form"); }
  if ((mode === "control" || mode === "key-enter") && facts.submitControl) { parts.push("submit control"); kinds.push("submit-control"); }
  const own = [facts.name, ...(facts.names ?? [])];
  const submitNamed = [facts.formSubmitName ?? "", ...(facts.formSubmitNames ?? [])];
  const named = mode === "control" ? own : mode === "form-submit" ? submitNamed : mode === "key-enter" ? [...own, ...submitNamed] : [];
  const word = consequentialWordOf(named);
  if (word !== undefined) { parts.push(`name matches "${word}"`); kinds.push("name"); }
  return parts.length === 0 ? undefined : { reason: parts.join("; "), kinds };
}

/** The provider options for consequence-based approval; `OmegaBrowserToolsProviderOptions` extends them. */
export interface OmegaBrowserConsequentialOptions {
  /**
   * Asks the host whether a consequential call may run: a `browser_click`, an Enter or Space key press,
   * a `browser_type` that presses or types Enter or a space, a `browser_type_secret` into a field of a form with a password or card field, or into a field that could not be checked, or a `browser_fill_form` whose target is a submit
   * control, sits in a form with a password or `cc-*` card field, or is named with pay, buy, order,
   * purchase, checkout, send, delete, remove, confirm, agree or subscribe. It is asked after the target is resolved and before anything is done,
   * whatever the host's autonomy or risk threshold, and only `true` lets the call run. Without it a
   * consequential call is refused. A call that is not consequential is not put to it.
   */
  readonly confirmConsequential?: (request: BrowserConsequentialRequest) => boolean | Promise<boolean>;
  /** `false` turns consequence-based approval off: calls run under the host's approval policy alone. @default on */
  readonly consequentialApproval?: false;
}

/** What a call does with its target; see {@link consequentialReason}. */
export type BrowserConsequentialMode = "control" | "form-submit" | "form-field" | "key-enter";

/** The `+`-separated tokens of a key string. A lone `+` is the plus key; Playwright presses every token. */
function keyTokens(key: string): string[] {
  return key === "+" ? [key] : key.split("+");
}

/**
 * Whether a key press sends Enter, with any modifiers or other keys in the chord: Playwright presses each
 * token of `Enter+a` down in turn, so Enter's keydown reaches the page first.
 */
export function keyPressIsEnter(key: string): boolean {
  return keyTokens(key).some((raw) => {
    // Playwright's keyboard maps "\n" and "\r" to the Enter key (its layout aliases them).
    if (raw === "\n" || raw === "\r") return true;
    const token = raw.trim().toLowerCase();
    return token === "enter" || token === "return" || token === "numpadenter";
  });
}

/** Whether a key press sends Space, anywhere in the chord, which activates a focused button, link, checkbox or radio. */
export function keyPressIsSpace(key: string): boolean {
  return keyTokens(key).some((raw) => raw === " " || ["space", "spacebar"].includes(raw.trim().toLowerCase()));
}

/**
 * Runs in the page (Playwright serialises it, so it uses nothing outside itself): the facts about one
 * element, or `undefined` for no element. Exported for tests, which run it on stand-in elements.
 */
export function browserTargetFacts(element: unknown): BrowserTargetFacts | undefined {
  if (element === null || element === undefined) return undefined;
  // A point can land on a span or icon inside the control: act on the control.
  const hit = element as { closest?(selector: string): unknown; tagName?: string; isContentEditable?: boolean; getAttribute?(name: string): string | null };
  // An editable element inside a button or link is still judged as that control: Space typed into it can activate the control.
  const editableAttr = (node: { getAttribute?(name: string): string | null }): boolean => ["", "true", "plaintext-only"].includes((typeof node.getAttribute === "function" ? node.getAttribute("contenteditable") : null)?.toLowerCase() ?? "false");
  const hitEditable = (hit.tagName ?? "").toLowerCase() === "textarea" || hit.isContentEditable === true || editableAttr(hit);
  const el = ((typeof hit.closest === "function" ? hit.closest("button, input, a, [role=button]") : null) ?? element) as {
    tagName: string; textContent: string | null; value?: unknown; form?: unknown;
    getAttribute(name: string): string | null; closest(selector: string): unknown;
  };
  type NodeLike = { tagName: string; getAttribute(name: string): string | null; textContent: string | null; value?: unknown; labels?: ArrayLike<{ textContent: string | null }> | null; ownerDocument?: { getElementById(id: string): { textContent: string | null } | null } | null; getRootNode?(): { getElementById?(id: string): { textContent: string | null } | null } | null };
  type FormLike = { querySelectorAll(selector: string): ArrayLike<NodeLike> };
  const clean = (text: string | null | undefined): string => (text ?? "").replace(/\s+/g, " ").trim().slice(0, 200);
  const tag = el.tagName.toLowerCase();
  const type = (el.getAttribute("type") ?? "").toLowerCase();
  const form = ((el.form as FormLike | null | undefined) ?? (el.closest("form") as FormLike | null)) ?? undefined;
  // Every source of a control's name: aria-label, the text of what aria-labelledby names, its labels, a button's value, its text, title and alt.
  const namesOf = (node: NodeLike): string[] => {
    const inputButton = node.tagName.toLowerCase() === "input" && ["submit", "button", "reset", "image"].includes((node.getAttribute("type") ?? "").toLowerCase());
    const referenced = (node.getAttribute("aria-labelledby") ?? "").split(/\s+/).filter((id) => id !== "").map((id) => clean((node.getRootNode?.() ?? node.ownerDocument)?.getElementById?.(id)?.textContent)).filter((text) => text !== "").join(" ").slice(0, 200);
    const labels = node.labels === undefined || node.labels === null ? [] : Array.from(node.labels).map((label) => clean(label.textContent));
    const inner = typeof (node as { querySelectorAll?: unknown }).querySelectorAll === "function" ? Array.from((node as unknown as { querySelectorAll(selector: string): ArrayLike<NodeLike> }).querySelectorAll("img[alt], svg[aria-label], [aria-label], [title]")) : [];
    const descendants = inner.flatMap((child) => [clean(child.getAttribute("alt")), clean(child.getAttribute("aria-label")), clean(child.getAttribute("title"))]);
    const sources = [clean(node.getAttribute("aria-label")), referenced, ...labels, inputButton ? clean(typeof node.value === "string" ? node.value : node.getAttribute("value")) : "", clean(node.textContent), clean(node.getAttribute("title")), clean(node.getAttribute("alt")), ...descendants];
    return sources.filter((text) => text !== "");
  };
  const isSubmit = (node: { tagName: string; getAttribute(name: string): string | null }): boolean => {
    const nodeTag = node.tagName.toLowerCase();
    const nodeType = (node.getAttribute("type") ?? "").toLowerCase();
    return (nodeTag === "button" && (nodeType === "" || nodeType === "submit")) || (nodeTag === "input" && (nodeType === "submit" || nodeType === "image"));
  };
  const controls: NodeLike[] = form === undefined ? [] : Array.from((form as { elements?: ArrayLike<NodeLike> }).elements ?? form.querySelectorAll("button, input"));
  const firstSubmit = controls.find(isSubmit);
  const role = (el.getAttribute("role") ?? "").toLowerCase();
  // A combobox, listbox or grid with an active descendant: Enter acts on that option, so its names count and the element is not read as a text field.
  const activeId = el.getAttribute("aria-activedescendant") ?? "";
  const activeNode = activeId === "" ? null : ((el as unknown as { getRootNode?(): { getElementById?(id: string): NodeLike | null } | null }).getRootNode?.() ?? (el as unknown as { ownerDocument?: { getElementById(id: string): NodeLike | null } | null }).ownerDocument)?.getElementById?.(activeId) ?? null;
  const names = [...namesOf(el), ...(activeNode === null ? [] : namesOf(activeNode))];
  const activates = tag === "button" || (tag === "input" && ["button", "submit", "reset", "image", "checkbox", "radio"].includes(type)) || (tag === "a" && el.getAttribute("href") !== null) || ["button", "link", "menuitem", "checkbox", "switch"].includes(role);
  const editableType = tag === "input" && !["button", "submit", "reset", "image", "checkbox", "radio", "file", "range", "color", "hidden"].includes(type);
  const submitNames = firstSubmit === undefined ? [] : namesOf(firstSubmit);
  return {
    name: names[0] ?? "",
    names,
    activates,
    textEntry: !activates && activeNode === null && (editableType || tag === "textarea" || (hitEditable && el === element) || editableAttr(el)),
    submitControl: form !== undefined && isSubmit(el),
    formHasPassword: controls.some((control) => control.tagName.toLowerCase() === "input" && (control.getAttribute("type") ?? "").toLowerCase() === "password"),
    formHasCard: controls.some((control) => control.tagName.toLowerCase() === "input" && /(^|\s)cc-/i.test(control.getAttribute("autocomplete") ?? "")),
    ...(firstSubmit !== undefined ? { formSubmitName: submitNames[0] ?? "", formSubmitNames: submitNames } : {})
  };
}

/** The reason put to the host for a key or chord that moves focus and then presses Enter or Space. */
export const BROWSER_FOCUS_MOVES_REASON = "keys move focus before Enter or Space";

const FOCUS_MOVING_KEYS: ReadonlySet<string> = new Set(["tab", "arrowup", "arrowdown", "arrowleft", "arrowright", "home", "end", "pageup", "pagedown"]);

const MODIFIER_KEYS: ReadonlySet<string> = new Set(["control", "ctrl", "shift", "alt", "meta", "controlormeta", "altgraph", "command", "cmd", "option", "shiftleft", "shiftright", "controlleft", "controlright", "altleft", "altright", "metaleft", "metaright"]);

/**
 * Whether a key press holds Enter or Space together with another key that can move focus before it. The
 * navigation keys (Tab, an arrow, Home, End, PageUp, PageDown) do; so does any other key that is not a
 * modifier, because a letter can move focus by typeahead (`d+Enter` in a menu), Escape can return focus to
 * an opener, and a second Enter or Space acts on whatever the first one left focused. The Enter or Space
 * then reaches an element nothing read beforehand, so the call is asked about every time instead of judged
 * on the element focused now. Enter or Space with only modifiers (`Shift+Enter`) is one key.
 */
export function keyChordMovesFocus(key: string): boolean {
  if (!(keyPressIsEnter(key) || keyPressIsSpace(key))) return false;
  const tokens = keyTokens(key);
  if (tokens.some((raw) => FOCUS_MOVING_KEYS.has(raw.trim().toLowerCase()))) return true;
  return tokens.filter((raw) => !MODIFIER_KEYS.has(raw.trim().toLowerCase())).length > 1;
}

/** What a read of the focused element found; see {@link focusedFactsWithin}. */
export type BrowserFocusRead =
  | { readonly kind: "none" }
  | { readonly kind: "elsewhere" }
  | { readonly kind: "frame" }
  | { readonly kind: "inert" }
  | { readonly kind: "facts"; readonly facts: BrowserTargetFacts | undefined };

/**
 * Runs in the page (serialised like {@link browserTargetFacts}, which is passed in as `factsOf`): the element that
 * holds focus, found through open shadow roots, and its facts. With a `target`, the focused element must be the
 * target or inside it, otherwise the keys would reach another element (`elsewhere`). A focused frame, object or
 * embed, a custom element and a built-in host with no readable shadow root hold focus that cannot be read from
 * here (`frame`). Nothing focused, or only the body, is `none`. A focused element that is disabled or inert, or
 * inside an inert element, would not take the key as a person would send it (`inert`).
 */
export function focusedFactsWithin(target: unknown, factsOf: (element: unknown) => BrowserTargetFacts | undefined): BrowserFocusRead {
  type NodeLike = { tagName?: string; parentNode?: NodeLike | null; disabled?: boolean; inert?: boolean; matches?(selector: string): boolean; shadowRoot?: { activeElement?: NodeLike | null } | null };
  const frames = ["iframe", "frame", "object", "embed"];
  const isFrame = (node: NodeLike | null | undefined): boolean => node !== null && node !== undefined && frames.includes((node.tagName ?? "").toLowerCase());
  const owner = document as unknown as { activeElement: NodeLike | null; body?: NodeLike | null; documentElement?: NodeLike | null };
  // The focused element of the document, then of each open shadow root it hosts, down to the one that really holds focus.
  const chain: NodeLike[] = [];
  let active: NodeLike | null | undefined = owner.activeElement;
  while (active !== null && active !== undefined) {
    chain.push(active);
    const inner: { activeElement?: NodeLike | null } | null | undefined = active.shadowRoot;
    active = inner !== null && inner !== undefined ? inner.activeElement : null;
  }
  const focused = chain[chain.length - 1];
  const nothing = focused === undefined || (chain.length === 1 && (focused === owner.body || focused === owner.documentElement));
  if (target !== null && isFrame(target as NodeLike)) return { kind: "frame" };
  if (nothing) return { kind: target === null ? "none" : "elsewhere" };
  if (isFrame(focused)) return { kind: "frame" };
  // A custom element may keep a closed shadow root, whose focused element cannot be read from here: that focus is not read.
  // A focused element that nothing makes focusable (not a control, no tabindex, not editable) can only be a shadow host passing focus to an inside that is not readable.
  // A role does not make an element focusable, so it does not count here.
  const focusedTag = (focused.tagName ?? "").toLowerCase();
  const attrOf = (name: string): string | null => (typeof (focused as { getAttribute?(name: string): string | null }).getAttribute === "function" ? (focused as { getAttribute(name: string): string | null }).getAttribute(name) : null);
  const focusableByItself = ["input", "select", "textarea", "button", "a", "area", "summary", "details", "audio", "video"].includes(focusedTag) || attrOf("tabindex") !== null || attrOf("contenteditable") !== null || (focused as { isContentEditable?: boolean }).isContentEditable === true;
  if (focusedTag.includes("-") || !focusableByItself) { if (focused.shadowRoot === null || focused.shadowRoot === undefined) return { kind: "frame" }; }
  // Disabled, or inert itself or through an ancestor.
  let inert = false;
  try { inert = typeof focused.matches === "function" && focused.matches(":disabled"); } catch { inert = false; }
  for (let node: NodeLike | null | undefined = focused; node !== null && node !== undefined && !inert; node = node.parentNode) {
    if (node.disabled === true || node.inert === true) inert = true;
  }
  if (inert) return { kind: "inert" };
  if (target !== null) {
    // Inside the target: it is, or contains, the focused element or a shadow host on the way down to it.
    let inside = false;
    for (const level of chain) {
      for (let node: NodeLike | null | undefined = level; node !== null && node !== undefined; node = node.parentNode) {
        if (node === (target as NodeLike)) inside = true;
      }
    }
    if (!inside) return { kind: "elsewhere" };
  }
  return { kind: "facts", facts: factsOf(focused) };
}
