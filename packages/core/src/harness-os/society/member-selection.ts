// Which society member gets work, and which one a scale-down removes.
//
// The live scheduler and the `scaleDown` dry run both call these, over the real loads or over a
// simulated copy of them, so the dry run picks exactly what the removals will pick and a batch that
// would strand work is refused before any member is removed. Ties go to the first member in roster
// order (Map insertion order), so repeated runs pick identically.

/** A roster member as the selection rules see it. */
export interface SelectableMember {
  readonly process: { readonly id: string };
  readonly status: string;
  readonly capacity: number;
}

/** Open work of the member with this process id. */
export type MemberLoad = (processId: string) => number;

/** The least-loaded active member, skipping `excludeId`. */
export function leastLoadedActiveMember<M extends SelectableMember>(
  members: readonly M[],
  loadOf: MemberLoad,
  excludeId?: string
): M | undefined {
  let best: M | undefined;
  let bestLoad = Number.POSITIVE_INFINITY;
  for (const member of members) {
    if (member.status !== "active" || member.process.id === excludeId) continue;
    const load = loadOf(member.process.id);
    if (load < bestLoad) {
      best = member;
      bestLoad = load;
    }
  }
  return best;
}

/**
 * The member new or handed-on work goes to: the least-loaded active member that still has spare
 * capacity (open work below its `capacity`), else the least-loaded active member (over-subscribed).
 */
export function pickAssigneeMember<M extends SelectableMember>(
  members: readonly M[],
  loadOf: MemberLoad,
  excludeId?: string
): M | undefined {
  const roomy = members.filter((member) => member.capacity > loadOf(member.process.id));
  return leastLoadedActiveMember(roomy, loadOf, excludeId) ?? leastLoadedActiveMember(members, loadOf, excludeId);
}

/** The member `scaleDown` removes next: the first paused member, else the least-loaded active one. */
export function nextMemberToRemove<M extends SelectableMember>(members: readonly M[], loadOf: MemberLoad): M | undefined {
  return members.find((member) => member.status === "paused") ?? leastLoadedActiveMember(members, loadOf);
}

/** Why a non-forced batch of removals cannot run. */
export interface DescaleRefusal {
  /** `no_target`: no active member would remain; `no_capacity`: survivors have no spare capacity left. */
  readonly reason: "no_target" | "no_capacity";
  readonly processId: string;
  readonly openAssignments: number;
}

/**
 * Dry-run `count` non-forced removals against a copy of `loads`. Each removed member's open work goes,
 * one unit at a time, to {@link pickAssigneeMember} among the survivors, and only to one with spare
 * capacity (the non-forced rule). Returns the first refusal, or `undefined` when the batch can run.
 */
export function planDescale<M extends SelectableMember>(
  members: readonly M[],
  loads: ReadonlyMap<string, number>,
  count: number
): DescaleRefusal | undefined {
  if (count <= 0 || members.length === 0) return undefined;
  interface SimEntry {
    readonly member: M;
    readonly id: string;
    readonly index: number;
    load: number;
    removed: boolean;
  }
  const entries: SimEntry[] = members.map((member, index) => ({
    member,
    id: member.process.id,
    index,
    load: loads.get(member.process.id) ?? 0,
    removed: false
  }));

  // Indexed min-heap for O(log M) member selection preserving exact roster insertion-order tie-breaking.
  class SimHeap {
    private readonly arr: SimEntry[] = [];
    private readonly pos = new Map<string, number>();
    constructor(private readonly cmp: (a: SimEntry, b: SimEntry) => number) {}
    get size(): number { return this.arr.length; }
    peek(): SimEntry | undefined { return this.arr[0]; }
    upsert(e: SimEntry): void {
      const idx = this.pos.get(e.id);
      if (idx === undefined) {
        const n = this.arr.length;
        this.arr.push(e);
        this.pos.set(e.id, n);
        this.up(n);
      } else {
        this.arr[idx] = e;
        this.up(idx);
        this.down(this.pos.get(e.id) ?? idx);
      }
    }
    remove(id: string): void {
      const idx = this.pos.get(id);
      if (idx === undefined) return;
      const lastIdx = this.arr.length - 1;
      const last = this.arr.pop()!;
      this.pos.delete(id);
      if (idx < lastIdx) {
        this.arr[idx] = last;
        this.pos.set(last.id, idx);
        this.up(idx);
        this.down(this.pos.get(last.id) ?? idx);
      }
    }
    private swap(i: number, j: number): void {
      const a = this.arr[i]!;
      const b = this.arr[j]!;
      this.arr[i] = b;
      this.arr[j] = a;
      this.pos.set(b.id, i);
      this.pos.set(a.id, j);
    }
    private up(i: number): void {
      while (i > 0) {
        const p = (i - 1) >> 1;
        if (this.cmp(this.arr[i]!, this.arr[p]!) < 0) { this.swap(i, p); i = p; } else break;
      }
    }
    private down(i: number): void {
      const n = this.arr.length;
      for (;;) {
        const l = (i << 1) + 1;
        const r = l + 1;
        let s = i;
        if (l < n && this.cmp(this.arr[l]!, this.arr[s]!) < 0) s = l;
        if (r < n && this.cmp(this.arr[r]!, this.arr[s]!) < 0) s = r;
        if (s === i) break;
        this.swap(i, s);
        i = s;
      }
    }
  }

  const cmpLoad = (a: SimEntry, b: SimEntry): number => (a.load !== b.load ? a.load - b.load : a.index - b.index);
  const cmpIndex = (a: SimEntry, b: SimEntry): number => a.index - b.index;
  const pausedHeap = new SimHeap(cmpIndex);
  const activeHeap = new SimHeap(cmpLoad);
  const roomyHeap = new SimHeap(cmpLoad);

  for (const e of entries) {
    if (e.member.status === "paused") {
      pausedHeap.upsert(e);
    } else if (e.member.status === "active") {
      activeHeap.upsert(e);
      if (e.load < e.member.capacity) roomyHeap.upsert(e);
    }
  }

  for (let i = 0; i < count; i += 1) {
    const pick = pausedHeap.peek() ?? activeHeap.peek();
    if (pick === undefined) break;
    pick.removed = true;
    pausedHeap.remove(pick.id);
    activeHeap.remove(pick.id);
    roomyHeap.remove(pick.id);
    const open = pick.load;
    if (open === 0) continue;
    if (activeHeap.size === 0) {
      return { reason: "no_target", processId: pick.id, openAssignments: open };
    }
    for (let unit = 0; unit < open; unit += 1) {
      const target = roomyHeap.peek();
      if (target === undefined || target.load >= target.member.capacity) {
        return { reason: "no_capacity", processId: pick.id, openAssignments: open };
      }
      target.load += 1;
      activeHeap.upsert(target);
      if (target.load < target.member.capacity) roomyHeap.upsert(target);
      else roomyHeap.remove(target.id);
    }
  }
  return undefined;
}
