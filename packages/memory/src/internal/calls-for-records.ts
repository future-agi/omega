/** The calls of a store that one write of several records may stand in for. */
type StoreCall = "put" | "delete" | "deleteLink";

/**
 * Asks a store for its `put`, `delete` or `deleteLink` once for each record, as saving or erasing them one by one does, before it is decided whether one
 * write may stand in for the calls. A store may count how often it is asked, refuse at some point, or answer another function each time, so what it answered
 * for a record is the function that is called for it when the records then go one by one.
 */
export class CallsForRecords {
  /** Whether the store answered one and the same function for every record, one of `known`: nothing of the caller's own stands in front of it. */
  readonly known: boolean;
  /** What the store answered for the first record; undefined when there is none. */
  readonly first: unknown;
  private readonly answered: unknown[] = [];

  constructor(
    private readonly store: object,
    private readonly name: StoreCall,
    count: number,
    known: { has(call: object): boolean },
  ) {
    let same = count > 0;
    while (same && this.answered.length < count) {
      const call = this.read();
      this.answered.push(call);
      same = typeof call === "function" && call === this.answered[0] && known.has(call);
    }
    this.known = same;
    this.first = this.answered[0];
  }

  /** The call for the next record: the function the store answered for it, or, past those, the one it answers now. */
  async next(...given: readonly unknown[]): Promise<unknown> {
    const call = this.answered.length > 0 ? this.answered.shift() : this.read();
    if (typeof call !== "function") throw new TypeError(`store.${this.name} is not a function`);
    return await Reflect.apply(call, this.store, given);
  }

  private read(): unknown {
    return (this.store as Readonly<Record<StoreCall, unknown>>)[this.name];
  }
}
