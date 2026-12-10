/**
 * Gateway identity store — the durable link from a platform user (`platform` + `platformUserId`) to an
 * Omega `accountId`. This is what turns an authenticated pairing into standing access: once linked, a
 * user's inbound messages resolve to their account (so turns METER to the right tenant) with no further
 * prompt. Pure + injectable: persistence is a port (fs-backed in the server, in-memory in tests).
 */

/** One platform-user → account binding. */
export interface IdentityLink {
  /** The platform. */
  readonly platform: string;
  /** The platform user id. */
  readonly platformUserId: string;
  /** The Omega account the user's turns meter to. */
  readonly accountId: string;
  /** Link time, in epoch milliseconds. */
  readonly linkedAt: number;
  /** Optional display name captured at link time (for an owner's "who is paired" view). */
  readonly userName?: string;
}

/** Durable persistence for identity links (fs-backed in the server, in-memory in tests). */
export interface IdentityPersistence {
  /** Returns every stored link. */
  load(): readonly IdentityLink[];
  /** Replaces the stored links. */
  save(links: readonly IdentityLink[]): void;
  /** Runs a synchronous read-modify-save under an exclusive lock, when supported. */
  withLock?<T>(action: () => T): T;
}

/** Links platform users to Omega accounts. */
export interface GatewayIdentityStore {
  /** The account a platform user is linked to, or undefined when unlinked (→ pairing required). */
  resolve(platform: string, platformUserId: string): string | undefined;
  /** Link (or re-link) a platform user to an account. */
  link(input: { platform: string; platformUserId: string; accountId: string; userName?: string }): void;
  /** Remove a link (revoke access). Returns whether a link existed. */
  unlink(platform: string, platformUserId: string): boolean;
  /** Returns every link. */
  links(): readonly IdentityLink[];
}

function isLink(value: unknown): value is IdentityLink {
  if (typeof value !== "object" || value === null) { return false; }
  const l = value as Partial<IdentityLink>;
  return typeof l.platform === "string" && typeof l.platformUserId === "string" && typeof l.accountId === "string" && l.accountId.length > 0;
}

function memoryPersistence(): IdentityPersistence {
  let rows: readonly IdentityLink[] = [];
  return { load: () => rows, save: (r) => { rows = r; } };
}

/** Options for `createGatewayIdentityStore`. */
export interface GatewayIdentityStoreOptions {
  /** Where links are stored. Defaults to memory. */
  readonly persistence?: IdentityPersistence;
  /**
   * Clock for `linkedAt`, in epoch milliseconds.
   *
   * @default Date.now
   */
  readonly now?: () => number;
}

/**
 * Creates an identity store. A platform user has at most one link; linking again replaces it.
 *
 * @param options - Persistence and clock.
 * @returns The store.
 */
export function createGatewayIdentityStore(options: GatewayIdentityStoreOptions = {}): GatewayIdentityStore {
  const persistence = options.persistence ?? memoryPersistence();
  const now = options.now ?? (() => Date.now());
  const mutate = <T>(action: () => T): T => persistence.withLock ? persistence.withLock(action) : action();
  // A hand-edited or damaged file can hold rows that are not links (null, a string, a missing account id).
  // They are dropped on read, so one bad row never breaks a lookup and never authorises anyone.
  const rows = (): readonly IdentityLink[] => persistence.load().filter(isLink);
  const same = (l: IdentityLink, platform: string, userId: string): boolean =>
    l.platform === platform && l.platformUserId === userId;

  return {
    resolve(platform, platformUserId): string | undefined {
      return rows().find((l) => same(l, platform, platformUserId))?.accountId;
    },
    link(input): void {
      mutate(() => {
        const link: IdentityLink = {
          platform: input.platform,
          platformUserId: input.platformUserId,
          accountId: input.accountId,
          linkedAt: now(),
          ...(input.userName !== undefined ? { userName: input.userName } : {})
        };
        const kept = rows().filter((l) => !same(l, input.platform, input.platformUserId));
        persistence.save([...kept, link]);
      });
    },
    unlink(platform, platformUserId): boolean {
      return mutate(() => {
        const all = rows();
        const kept = all.filter((l) => !same(l, platform, platformUserId));
        persistence.save(kept);
        return kept.length !== all.length;
      });
    },
    links(): readonly IdentityLink[] {
      return rows();
    }
  };
}
