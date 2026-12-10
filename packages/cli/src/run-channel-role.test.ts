import { describe, expect, it } from "vitest";
import {
  channelRoleLine,
  channelRoleListLine,
  channelRoleSummary,
  channelRoleWords,
  deliveryWords,
  isChannelListRow
} from "./run-channel-role.js";

const HELD_AT = "2026-11-29T12:07:04.000Z";
const HELD_WORDS = "Held while the deployment was stopped · ran after resume";

describe("run-channel-role", () => {
  it("formats Slack retries, singular/plural dropped duplicates, held runs and their combinations", () => {
    const retry = { metadata: { channelDelivery: { slackRetry: 1 } } };
    expect(deliveryWords(retry)).toBe("Slack retry 1 · ran once");
    expect(channelRoleSummary(retry)).toBe("Slack retry 1 · ran once");
    expect(channelRoleWords(retry)).toBe(" · Slack retry 1 · ran once");
    expect(channelRoleLine(retry)).toBe("Channel: Slack retry 1 · ran once");
    expect(channelRoleListLine(retry)).toBe("    Channel: Slack retry 1 · ran once");

    const oneDuplicate = { metadata: { channelDelivery: { duplicatesDropped: 1 } } };
    expect(deliveryWords(oneDuplicate)).toBe("1 duplicate delivery dropped");
    expect(channelRoleSummary(oneDuplicate)).toBe("1 duplicate delivery dropped");
    expect(channelRoleWords(oneDuplicate)).toBe(" · 1 duplicate delivery dropped");
    expect(channelRoleLine(oneDuplicate)).toBe("Channel: 1 duplicate delivery dropped");
    expect(channelRoleListLine(oneDuplicate)).toBe("    Channel: 1 duplicate delivery dropped");

    const manyDuplicates = { metadata: { channelDelivery: { duplicatesDropped: 3 } } };
    expect(deliveryWords(manyDuplicates)).toBe("3 duplicate deliveries dropped");
    expect(channelRoleSummary(manyDuplicates)).toBe("3 duplicate deliveries dropped");
    expect(channelRoleWords(manyDuplicates)).toBe(" · 3 duplicate deliveries dropped");
    expect(channelRoleLine(manyDuplicates)).toBe("Channel: 3 duplicate deliveries dropped");
    expect(channelRoleListLine(manyDuplicates)).toBe("    Channel: 3 duplicate deliveries dropped");

    const bothDelivery = { metadata: { channelDelivery: { slackRetry: 2, duplicatesDropped: 1 } } };
    expect(deliveryWords(bothDelivery)).toBe("Slack retry 2 · ran once · 1 duplicate delivery dropped");
    expect(channelRoleSummary(bothDelivery)).toBe("Slack retry 2 · ran once · 1 duplicate delivery dropped");
    expect(channelRoleWords(bothDelivery)).toBe(" · Slack retry 2 · ran once · 1 duplicate delivery dropped");
    expect(channelRoleLine(bothDelivery)).toBe("Channel: Slack retry 2 · ran once · 1 duplicate delivery dropped");
    expect(channelRoleListLine(bothDelivery)).toBe("    Channel: Slack retry 2 · ran once · 1 duplicate delivery dropped");

    const held = { metadata: { channelHeldByStop: { admittedAt: "2026-11-29T12:03:00.000Z", heldAt: "2026-11-29T12:03:01.000Z", releasedAt: HELD_AT } } };
    expect(deliveryWords(held)).toBeUndefined();
    expect(channelRoleSummary(held)).toBe(HELD_WORDS);
    expect(channelRoleWords(held)).toBe(` · ${HELD_WORDS}`);
    expect(channelRoleLine(held)).toBe(`Channel: ${HELD_WORDS}`);
    expect(channelRoleListLine(held)).toBe(`    Channel: ${HELD_WORDS}`);

    const all = { metadata: { channelDelivery: { slackRetry: 2, duplicatesDropped: 3 }, channelHeldByStop: { releasedAt: HELD_AT } } };
    const allSummary = `Slack retry 2 · ran once · 3 duplicate deliveries dropped · ${HELD_WORDS}`;
    expect(channelRoleSummary(all)).toBe(allSummary);
    expect(channelRoleWords(all)).toBe(` · ${allSummary}`);
    expect(channelRoleLine(all)).toBe(`Channel: ${allSummary}`);
    expect(channelRoleListLine(all)).toBe(`    Channel: ${allSummary}`);
  });

  it("matches Studio's Date.parse(String(releasedAt)) rule for held runs", () => {
    for (const releasedAt of [HELD_AT, 5, new Date(HELD_AT)]) {
      const held = { metadata: { channelHeldByStop: { releasedAt } } };
      expect(deliveryWords(held)).toBeUndefined();
      expect(channelRoleSummary(held)).toBe(HELD_WORDS);
      expect(channelRoleWords(held)).toBe(` · ${HELD_WORDS}`);
      expect(channelRoleLine(held)).toBe(`Channel: ${HELD_WORDS}`);
      expect(channelRoleListLine(held)).toBe(`    Channel: ${HELD_WORDS}`);
    }
  });

  it("returns empty output for plain runs, invalid counts, non-positive numbers, unparseable dates and non-object shapes", () => {
    const nullProto = Object.create(null) as unknown;
    const inputs: unknown[] = [
      undefined,
      null,
      "run",
      42,
      [],
      {},
      { metadata: null },
      { metadata: [] },
      { metadata: { channelStartedBy: { channel: "Slack", userId: "U1" } } },
      { metadata: { channelDelivery: null } },
      { metadata: { channelDelivery: [] } },
      { metadata: { channelDelivery: "retry" } },
      { metadata: { channelDelivery: { slackRetry: 0, duplicatesDropped: 0 } } },
      { metadata: { channelDelivery: { slackRetry: -1, duplicatesDropped: -3 } } },
      { metadata: { channelDelivery: { slackRetry: Number.NaN, duplicatesDropped: Number.POSITIVE_INFINITY } } },
      { metadata: { channelDelivery: { slackRetry: "2", duplicatesDropped: "1" } } },
      { metadata: { channelHeldByStop: null } },
      { metadata: { channelHeldByStop: [] } },
      { metadata: { channelHeldByStop: "held" } },
      { metadata: { channelHeldByStop: { releasedAt: "" } } },
      { metadata: { channelHeldByStop: { releasedAt: "later" } } },
      { metadata: { channelHeldByStop: { releasedAt: null } } },
      { metadata: { channelHeldByStop: { releasedAt: undefined } } },
      { metadata: { channelHeldByStop: { releasedAt: false } } },
      { metadata: { channelHeldByStop: { releasedAt: {} } } },
      { metadata: { channelHeldByStop: { releasedAt: nullProto } } }
    ];
    for (const input of inputs) {
      expect(deliveryWords(input)).toBeUndefined();
      expect(channelRoleSummary(input)).toBeUndefined();
      expect(channelRoleWords(input)).toBe("");
      expect(channelRoleLine(input)).toBeUndefined();
      expect(channelRoleListLine(input)).toBeUndefined();
    }
  });

  it("identifies channel-started list rows by own startedBy.channel", () => {
    expect(isChannelListRow({ startedBy: { kind: "api", name: "U1", channel: "Slack" } })).toBe(true);
    expect(isChannelListRow({ startedBy: { kind: "api", name: "U2", channel: "Teams" } })).toBe(true);
    for (const candidate of [
      undefined,
      null,
      "row",
      42,
      [],
      {},
      { startedBy: null },
      { startedBy: [] },
      { startedBy: { kind: "person", via: "chat" } },
      { startedBy: { kind: "api", name: "ci" } },
      { startedBy: { kind: "api", name: "U1", channel: "" } },
      { startedBy: { kind: "api", name: "U1", channel: 123 } },
      Object.create({ startedBy: { kind: "api", name: "U1", channel: "Slack" } }),
      { startedBy: Object.create({ channel: "Slack" }) }
    ]) {
      expect(isChannelListRow(candidate)).toBe(false);
    }
  });

  it("reads own properties via ownField, ignoring inherited properties, Object.prototype pollution and Proxy get traps", () => {
    const inheritedView = Object.create({
      metadata: { channelDelivery: { slackRetry: 1, duplicatesDropped: 2 }, channelHeldByStop: { releasedAt: HELD_AT } }
    }) as unknown;
    const inheritedDelivery = {
      metadata: Object.create({ channelDelivery: { slackRetry: 1 }, channelHeldByStop: { releasedAt: HELD_AT } })
    };
    const inheritedFields = {
      metadata: {
        channelDelivery: Object.create({ slackRetry: 1, duplicatesDropped: 2 }),
        channelHeldByStop: Object.create({ releasedAt: HELD_AT })
      }
    };
    for (const candidate of [inheritedView, inheritedDelivery, inheritedFields]) {
      expect(deliveryWords(candidate)).toBeUndefined();
      expect(channelRoleSummary(candidate)).toBeUndefined();
      expect(channelRoleWords(candidate)).toBe("");
      expect(channelRoleLine(candidate)).toBeUndefined();
      expect(channelRoleListLine(candidate)).toBeUndefined();
    }

    let trapCalls = 0;
    const proxiedDelivery = new Proxy({}, {
      get(_target, key) {
        if (key === "slackRetry") {
          trapCalls += 1;
          return 2;
        }
        return undefined;
      }
    });
    const proxiedHeld = new Proxy({}, {
      get(_target, key) {
        if (key === "releasedAt") {
          trapCalls += 1;
          return HELD_AT;
        }
        return undefined;
      }
    });
    const proxiedView = { metadata: { channelDelivery: proxiedDelivery, channelHeldByStop: proxiedHeld } };
    expect(deliveryWords(proxiedView)).toBeUndefined();
    expect(channelRoleLine(proxiedView)).toBeUndefined();
    expect(trapCalls).toBe(0);

    const pollutedKeys = ["channelDelivery", "channelHeldByStop", "slackRetry", "duplicatesDropped", "releasedAt", "startedBy", "channel"] as const;
    const previous = new Map<string, PropertyDescriptor | undefined>();
    for (const key of pollutedKeys) {
      previous.set(key, Object.getOwnPropertyDescriptor(Object.prototype, key));
    }
    let protoGetterCalls = 0;
    try {
      Object.defineProperty(Object.prototype, "channelDelivery", { value: { slackRetry: 9, duplicatesDropped: 4 }, configurable: true, writable: true });
      Object.defineProperty(Object.prototype, "channelHeldByStop", { value: { releasedAt: HELD_AT }, configurable: true, writable: true });
      Object.defineProperty(Object.prototype, "slackRetry", {
        configurable: true,
        get() {
          protoGetterCalls += 1;
          return 9;
        }
      });
      Object.defineProperty(Object.prototype, "duplicatesDropped", { value: 4, configurable: true, writable: true });
      Object.defineProperty(Object.prototype, "releasedAt", { value: HELD_AT, configurable: true, writable: true });
      Object.defineProperty(Object.prototype, "startedBy", { value: { kind: "api", name: "U1", channel: "Slack" }, configurable: true, writable: true });
      Object.defineProperty(Object.prototype, "channel", { value: "Slack", configurable: true, writable: true });

      for (const candidate of [{}, { metadata: {} }, { metadata: { channelDelivery: {}, channelHeldByStop: {} } }]) {
        expect(deliveryWords(candidate)).toBeUndefined();
        expect(channelRoleSummary(candidate)).toBeUndefined();
        expect(channelRoleWords(candidate)).toBe("");
        expect(channelRoleLine(candidate)).toBeUndefined();
        expect(channelRoleListLine(candidate)).toBeUndefined();
        expect(isChannelListRow(candidate)).toBe(false);
      }
      expect(isChannelListRow({ startedBy: {} })).toBe(false);
      expect(protoGetterCalls).toBe(0);
    } finally {
      for (const [key, descriptor] of previous) {
        if (descriptor !== undefined) Object.defineProperty(Object.prototype, key, descriptor);
        else Reflect.deleteProperty(Object.prototype, key);
      }
    }
  });
});
