/**
 * Seats a society with the built-in capability scorer without a bid for every role and member.
 *
 * A named team gives each member a role of its own, so a bid for every pair is members x members of them. The scorer
 * only counts the words a role shares with a member, so a role is looked up by its words instead, the rarest first, and
 * the search stops once no member left could score as high. The picks are the ones a bid for every pair gives: the
 * highest score, and the first member in roster order among equals.
 */

import { capabilityPoints, oneLine } from "./society-bid-scoring.js";
import { contentStems, scoreCapabilityFit } from "./society-default-bidder.js";
import type { EmergenceBidRecord, SocietyCandidate, SocietyRole } from "./society-emergence.js";

/** The key `runSociety` asks `formSociety` for these seats under. Such a plan holds no bids: none is collected. */
export const LOCAL_SEATS: unique symbol = Symbol("omega.localSeats");

/**
 * The key a host gives the seats under that it made itself, role name to member id: a team whose members were made from
 * its roles, or from the parts of a plan, has nobody to ask and nothing to compare. Such a plan holds no bids.
 */
export const GIVEN_SEATS: unique symbol = Symbol("omega.givenSeats");
export type GivenSeats = ReadonlyMap<string, string>;

export interface LocalSeats {
  /**
   * The best bid for `role`, among the members not in `taken` when it is given; undefined when none is left. `taken`
   * is one set that only grows from call to call.
   */
  readonly pick: (role: SocietyRole, taken?: ReadonlySet<string>) => EmergenceBidRecord | undefined;
  /** How often a role was compared with a group of members so far. */
  readonly comparisons: () => number;
}

/** Members that every role scores alike: they have the same of the words that any role uses. */
interface MemberGroup {
  readonly identity: ReadonlySet<string>;
  readonly words: ReadonlySet<string>;
  /** Places in the roster, in order. */
  readonly members: number[];
  /** The first of `members` that may still be free. */
  next: number;
  lastSearch: number;
}

interface WantedRole {
  /** The role as the scorer reads it. */
  readonly read: { readonly name: string; readonly description: string };
  readonly named: ReadonlySet<string>;
  readonly words: ReadonlySet<string>;
  /** The place of its best member of the whole roster, once looked up. */
  best: number | undefined;
}

/** What the scorer reads of a text in a bid prompt: one line. */
const line = (text: string): string => /^.*/.exec(oneLine(text))![0];

export function createLocalSeats(
  roles: readonly SocietyRole[],
  candidates: readonly SocietyCandidate[],
): LocalSeats {
  const wanted = new Map<SocietyRole, WantedRole>();
  for (const role of roles) {
    const read = { name: line(role.name), description: line(role.description) };
    const words = contentStems(`${read.name} ${read.description}`);
    wanted.set(role, { read, named: contentStems(read.name), words, best: undefined });
  }
  const used = new Set([...wanted.values()].flatMap((role) => [...role.words]));

  const newGroup = (identity: readonly string[], words: readonly string[]): MemberGroup => ({
    identity: new Set(identity),
    words: new Set(words),
    members: [],
    next: 0,
    lastSearch: 0,
  });
  const everyone = newGroup([], []);
  const groups = new Map<string, MemberGroup>();
  const groupsWith = new Map<string, MemberGroup[]>();
  const members = candidates.map(({ id, name, capabilities }, place) => {
    const read = { id: line(id), name: line(name), capabilities: line(capabilities) };
    const usedOf = (text: string): string[] =>
      [...contentStems(text)].filter((word) => used.has(word)).sort();
    const identity = usedOf(`${read.name} ${read.id}`);
    const words = usedOf(`${read.name} ${read.id} ${read.capabilities}`);
    const key = `${identity.join(" ")}|${words.join(" ")}`;
    let group = groups.get(key);
    if (group === undefined) {
      group = newGroup(identity, words);
      groups.set(key, group);
      for (const word of words) {
        const sharing = groupsWith.get(word);
        if (sharing === undefined) groupsWith.set(word, [group]);
        else sharing.push(group);
      }
    }
    group.members.push(place);
    everyone.members.push(place);
    return read;
  });

  const firstFree = (
    group: MemberGroup,
    taken: ReadonlySet<string> | undefined,
  ): number | undefined => {
    if (taken === undefined) return group.members[0];
    while (
      group.next < group.members.length &&
      taken.has(candidates[group.members[group.next]!]!.id)
    )
      group.next += 1;
    return group.members[group.next];
  };

  let comparisons = 0;
  let searches = 0;
  const search = (
    { named, words }: WantedRole,
    taken?: ReadonlySet<string>,
  ): number | undefined => {
    searches += 1;
    let best = firstFree(everyone, taken); // a member that shares no word with the role scores 0
    if (best === undefined) return undefined;
    let points = 0;
    const lists = [...words]
      .map((word) => groupsWith.get(word) ?? [])
      .sort((a, b) => a.length - b.length);
    for (const [walked, list] of lists.entries()) {
      // A member in none of the lists walked so far lacks that many of the role's words.
      if (points > capabilityPoints(named.size > 0, words.size - walked, words.size)) break;
      for (const group of list) {
        if (group.lastSearch === searches) continue;
        group.lastSearch = searches;
        const place = firstFree(group, taken);
        if (place === undefined) continue;
        comparisons += 1;
        let shared = 0;
        for (const word of words) if (group.words.has(word)) shared += 1;
        const score = capabilityPoints(
          [...named].some((word) => group.identity.has(word)),
          shared,
          words.size,
        );
        if (score > points || (score === points && place < best)) {
          best = place;
          points = score;
        }
      }
    }
    return best;
  };

  return {
    comparisons: () => comparisons,
    pick: (role, taken) => {
      const asked = wanted.get(role);
      if (asked === undefined) return undefined;
      asked.best ??= search(asked);
      let place = asked.best;
      // The best member of all is also the best of the free ones while it is free.
      if (place !== undefined && taken?.has(candidates[place]!.id) === true)
        place = search(asked, taken);
      if (place === undefined) return undefined;
      const { id, name } = candidates[place]!;
      return {
        candidateId: id,
        candidateName: name,
        roleName: role.name,
        ...scoreCapabilityFit(asked.read, members[place]!),
        providerOk: true,
      };
    },
  };
}
