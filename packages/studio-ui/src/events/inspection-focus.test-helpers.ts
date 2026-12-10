// Synthetic geometry/focus only. No browser or accessibility-tree claim.
export class FocusDocument {
  listeners = new Map<string, Set<(event: { target: FocusNode; relatedTarget: FocusNode | null }) => void>>();
  body = new FocusNode(this);
  activeElement = this.body;
  fallback = new FocusNode(this);
  defaultView = { getComputedStyle: (node: FocusNode) => ({ display: node.hidden ? "none" : "block", visibility: "visible", contentVisibility: "visible" }) };
  querySelector() { return this.fallback.dom; }
  addEventListener(type: string, listener: (event: { target: FocusNode; relatedTarget: FocusNode | null }) => void) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(listener);
  }
  removeEventListener(type: string, listener: (event: { target: FocusNode; relatedTarget: FocusNode | null }) => void) { this.listeners.get(type)?.delete(listener); }
  move(node: FocusNode) {
    const previous = this.activeElement;
    if (node === previous) return;
    for (const listener of this.listeners.get("focusout") ?? []) listener({ target: previous, relatedTarget: node });
    this.activeElement = node;
    for (const listener of this.listeners.get("focusin") ?? []) listener({ target: node, relatedTarget: previous });
  }
}
export class FocusNode {
  isConnected = true;
  hidden = false;
  parentElement: FocusNode | null = null;
  attributes = new Map<string, string>([["tabindex", "-1"]]);
  calls: Array<FocusOptions | undefined> = [];
  constructor(readonly ownerDocument: FocusDocument) {}
  get dom() { return this as unknown as HTMLElement; }
  get tabIndex() { return Number(this.getAttribute("tabindex") ?? -1); }
  set tabIndex(value: number) { this.setAttribute("tabindex", String(value)); }
  getAttribute(name: string) { return this.attributes.get(name) ?? null; }
  setAttribute(name: string, value: string) { this.attributes.set(name, value); }
  removeAttribute(name: string) { this.attributes.delete(name); }
  closest() { return null; }
  matches() { return false; }
  getClientRects() { return this.hidden || !this.isConnected ? [] : [{}]; }
  contains(node: unknown): boolean { return node === this || node instanceof FocusNode && node.parentElement !== null && this.contains(node.parentElement); }
  focus(options?: FocusOptions) { this.calls.push(options); this.ownerDocument.move(this); }
  scrollIntoView() {}
  remove() { this.isConnected = false; if (this.ownerDocument.activeElement === this) this.ownerDocument.activeElement = this.ownerDocument.body; }
}
