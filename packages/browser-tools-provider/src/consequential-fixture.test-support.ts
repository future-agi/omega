/**
 * Stand-in DOM elements for the consequential-action tests: just what `browserTargetFacts` reads, so
 * a "fixture page" is a few controls in a form. They are not exported from the package.
 */
export class Form {
  readonly controls: Control[] = [];
  /** Like the DOM's `form.elements`: every control of the form, including one tied to it by a `form=` attribute from outside. */
  get elements(): Control[] {
    return this.controls;
  }
  /** Descendants only: a control tied by `form=` from outside the form's subtree is missed, as in the DOM. */
  querySelectorAll(): Control[] {
    return this.controls.filter((control) => !control.outsideSubtree);
  }
}

/** The stand-in for `ownerDocument`: ids to controls. */
export class Document {
  constructor(private readonly byId: Record<string, Control>) {}
  getElementById(id: string): Control | null {
    return this.byId[id] ?? null;
  }
}

export class Control {
  readonly form: Form | undefined;
  /** The control belongs to its form through a `form=` attribute and sits outside the form's subtree. */
  outsideSubtree = false;
  /** The `labels` of a labelable control. */
  labels: { textContent: string | null }[] | undefined;
  ownerDocument: Document | undefined;
  /** The element that contains this one (the DOM's `parentNode`); a shadow root's host is reached through `host`. */
  parentNode: Control | null = null;
  /** The element cannot take focus: `focus()` on it does nothing, as in a browser. */
  unfocusable = false;
  /** An open shadow root whose own focused element is `activeElement`. */
  shadowRoot: { activeElement: Control | null } | null = null;
  constructor(readonly tagName: string, private readonly attributes: Record<string, string>, readonly textContent: string, form?: Form, private readonly control?: Control) {
    this.form = form;
    form?.controls.push(this);
  }
  get value(): string | undefined {
    return this.attributes.value;
  }
  getAttribute(name: string): string | null {
    return this.attributes[name] ?? null;
  }
  closest(selector: string): Form | Control | null {
    if (selector === "form") return this.form ?? null;
    return this.control ?? null; // the control around a span or icon
  }
}
