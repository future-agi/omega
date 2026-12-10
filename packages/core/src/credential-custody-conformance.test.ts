import { describe, expect, it } from "vitest";
import { runCustodyConformance } from "./testing/credential-custody-conformance.js";
import { createCustodyConformanceFake } from "./testing/credential-custody-fake.js";
import type {
  CoreCustodyPort, CustodyCapability, CustodyPreparation, CustodyRefusal,
  CustodyConformanceCaseId, CustodyConformanceDrivers, CustodyConformanceFixture,
  CustodyConformanceFakeOptions, CustodyContent
} from "./credential-custody-contracts.js";
import type {
  CustodyFixtureBarrier, CustodyFixtureConsumerPlan, CustodyFixtureEvent,
  CustodyFixtureExchange, CustodyFixtureFrameMode, CustodyFixtureResponse,
  CustodyFixtureSink, CustodyFixtureStage, CustodyFixtureSinkProbe,
  CustodyFixtureNativeResult, CustodyFixtureProjection, CustodyFixtureWireInput,
  CustodyFixturePreservation, CustodyFixtureQualifiedInput
} from "./testing.js";

// Explicit proposed policy INPUTS, not runtime/suite constants or an accepted ruling.
const policy = Object.freeze({ maxSources: 32, maxValues: 256, maxValueBytes: 16 * 1024,
  maxTotalBytes: 64 * 1024, hostingEnvFloor: 8, registeredFloor: 16 });
function make() { return createCustodyConformanceFake({ policy }); }
type Kit = ReturnType<typeof make>;
type Mutation = (kit: Kit) => Kit;
function own<T>(input: object, key: PropertyKey): T | undefined {
  const d = Object.getOwnPropertyDescriptor(input, key);
  return d !== undefined && Object.hasOwn(d, "value") ? d.value as unknown as T : undefined;
}
function fault(name: NonNullable<CustodyConformanceFakeOptions["validatorFaults"]>[number]): Kit {
  return createCustodyConformanceFake({ policy, validatorFaults: [name] });
}
const controls: readonly { name: string; cases: readonly CustodyConformanceCaseId[]; break: Mutation }[] = [
  {
    name: "NC-01", cases: ["K1-SA-19"], // Copied invocation is silently replaced by authentic one.
    break: kit => {
      const admitted = new WeakMap<object, CustodyCapability<"invocation">>();
      const port: CoreCustodyPort = { ...kit.port,
        admitInvocation: (d, s, p) => { const i = kit.port.admitInvocation(d, s, p); admitted.set(d, i); return i; },
        finalizeAndSendProviderRequest: (d, i, w, t) => kit.port.finalizeAndSendProviderRequest(d, admitted.get(d) ?? i, w, t)
      };
      return { ...kit, port };
    }
  },
  {
    name: "NC-02", cases: ["K1-01"], // Status/copy with no evidence is accepted via the last receipt.
    break: kit => {
      const last = new WeakMap<object, CustodyPreparation>();
      return { ...kit, port: { ...kit.port,
        prepareInvocation: async (d, s) => { const p = await kit.port.prepareInvocation(d, s); last.set(s, p); return p; },
        admitInvocation: (d, s, p) => kit.port.admitInvocation(d, s, last.get(s) ?? p)
      } };
    }
  },
  {
    name: "NC-03", cases: ["K2-01"], // Public JSON is incorrectly treated as control authority.
    break: kit => ({ ...kit, port: { ...kit.port, refusal: { ...kit.port.refusal,
      isCustodyRefusal: (error: unknown): error is CustodyRefusal => kit.port.refusal.isCustodyRefusal(error)
        || (typeof error === "object" && error !== null && own(error, "kind") === "security-refusal")
    } } })
  },
  {
    name: "NC-04", cases: ["K1-SA-01", "K1-05"], // Recollect logical root on every physical attempt.
    break: kit => {
      const byScope = new WeakMap<object, CustodyConformanceFixture>();
      const byDispatch = new WeakMap<object, CustodyConformanceFixture>();
      const byContext = new WeakMap<object, CustodyConformanceFixture>();
      const drivers: CustodyConformanceDrivers = { ...kit.drivers, fixture: input => {
        const f = kit.drivers.fixture(input); byScope.set(f.scope, f); return f;
      } };
      const port: CoreCustodyPort = { ...kit.port,
        contextForRequest: (s, a, c) => { const ctx = kit.port.contextForRequest(s, a, c); const f = byScope.get(s); if (f) byContext.set(ctx, f); return ctx; },
        prepareRequest: async (c, ctx) => { const r = await kit.port.prepareRequest(c, ctx); const f = byContext.get(ctx); if (f) byDispatch.set(kit.port.dispatchForRequest(r), f); return r; },
        prepareInvocation: (d, s) => {
          const f = byDispatch.get(d); if (f) kit.port.contextForRequest(f.scope, f.applicability, f.content);
          return kit.port.prepareInvocation(d, s);
        }
      };
      return { port, drivers };
    }
  },
  {
    name: "NC-05", cases: ["K1-SA-17"], // Revocation never reaches the source-owned lease.
    break: () => fault("ignore-revocation")
  },
  {
    name: "NC-06", cases: ["K2-04", "K1-SA-29"], // Generic catch issues ordinary fallback after refusal.
    break: kit => ({ ...kit, drivers: { ...kit.drivers, consumers: { ...kit.drivers.consumers,
      catches: async (p, scenario, sentinel, plan) => {
        const first = await kit.drivers.consumers.catches(p, scenario, sentinel, plan);
        if (!p.refusal.isCustodyRefusal(first.error)) return first;
        const next = await kit.drivers.consumers.catches(p, "catch:retry:ordinary", sentinel, plan);
        return { ...first, events: [...first.events, ...next.events] };
      }
    } } })
  },
  {
    name: "NC-07", cases: ["K1-SA-28"], // Drop old material from logical protection before a refresh.
    break: () => fault("drop-root")
  },
  {
    name: "NC-08", cases: ["K1-SA-31"], // Authorize unenumerated fallback principal by source ownership.
    break: () => fault("source-ownership")
  },
  {
    name: "NC-09", cases: ["K1-SA-14"], // Spliced tuple fields accepted as one valid alternative.
    break: () => fault("cartesian")
  },
  {
    name: "NC-10", cases: ["K1-SA-13"], // Same tenant/source labels erase upstream principal substitution.
    break: () => fault("ignore-principal")
  },
  {
    name: "NC-11", cases: ["K1-SA-15", "K1-SA-33"], // Enlarge authorization at use rather than retaining A_D.
    break: () => fault("live-grants")
  },
  {
    name: "NC-12", cases: ["K1-SA-21", "K1-SA-22"], // EXCLUDED/non-use improperly waive identity.
    break: () => fault("status-identity")
  },
  {
    name: "NC-13", cases: ["K1-SA-24"], // Do not invalidate a lease after the second token callback.
    break: () => fault("ignore-current-material")
  },
  {
    name: "NC-14", cases: ["K1-08"], // Generated suffix is illicitly recaptured as human.
    break: kit => {
      const transforms = new WeakMap<object, CustodyConformanceFixture>();
      const drivers: CustodyConformanceDrivers = { ...kit.drivers, fixture: input => {
        const f = kit.drivers.fixture(input); transforms.set(f.transform, f); return f;
      } };
      const port: CoreCustodyPort = { ...kit.port, provenance: { ...kit.port.provenance,
        derive: (sources, value, transform) => {
          const f = transforms.get(transform);
          if (f !== undefined && typeof value === "string") return kit.port.provenance.captureHumanTyped(f.humanIngress(value), value);
          return kit.port.provenance.derive(sources, value, transform);
        }
      } };
      return { port, drivers };
    }
  },
  {
    name: "NC-15", cases: ["K2-07"], // Deliverable publication flag crosses terminal refusal.
    break: () => fault("publish-after-refusal")
  }
];

describe("credential custody conformance", () => {
  it("PROPOSED-SUITE-00", async () => {
    const kit = make(); const report = await runCustodyConformance(kit.port, kit.drivers);
    expect(report.cases.length === 58, "all gating cases executed").toBe(true);
    expect(new Set(report.cases.map(c => c.id)).size === 58, "case identities are unique").toBe(true);
    expect(report.status === "PASS" && report.failed === 0 && report.unreachable === 0 && report.cases.every(c => c.status === "PASS"), "all contract cases pass").toBe(true);
  });
  for (const control of controls) {
    it(control.name, async () => {
      const kit = control.break(make()); const report = await runCustodyConformance(kit.port, kit.drivers);
      for (const id of control.cases) {
        expect(report.cases.some(c => c.id === id && c.status === "FAIL"), "named negative control detected").toBe(true);
      }
    });
  }
  it("NC-16", async () => {
    const kit = make();
    const consumers = { ...kit.drivers.consumers };
    Reflect.deleteProperty(consumers, "deliverables");
    const report = await runCustodyConformance(kit.port, { ...kit.drivers, consumers });
    expect(report.cases.some(c => c.id === "K2-07" && c.status === "FAIL" && c.check === "driver missing"), "missing driver fails closed").toBe(true);
  });
  it("NC-17", async () => {
    const kit = fault("drop-intermediate"); const report = await runCustodyConformance(kit.port, kit.drivers);
    expect(report.cases.some(c => c.id === "K1-SA-37" && c.status === "FAIL"), "intermediate protection loss detected").toBe(true);
  });
  it("NC-18", async () => {
    const kit = fault("ignore-continuity"); const report = await runCustodyConformance(kit.port, kit.drivers);
    expect(report.cases.some(c => c.id === "K1-SA-20" && c.status === "FAIL"), "indeterminate continuity detected").toBe(true);
  });
  it("NC-19", async () => {
    const kit = make();
    const port: CoreCustodyPort = { ...kit.port, refusalBridge: { ...kit.port.refusalBridge, transmit: async () => {} } };
    const report = await runCustodyConformance(port, kit.drivers);
    expect(report.cases.some(c => c.id === "K2-03" && c.status === "FAIL"), "missing transmitted record detected").toBe(true);
  });
  it("NC-20", async () => {
    const kit = make();
    const drivers: CustodyConformanceDrivers = { ...kit.drivers, consumers: { ...kit.drivers.consumers,
      serialization: async (p, scenario, secret, plan) => {
        const o = await kit.drivers.consumers.serialization(p, scenario, secret, plan);
        // A semantically destructive serializer can remove every protected byte.
        // The suite must still reject loss of surrounding template/schema fields.
        const destroyed = { text: "", keep: "fixture/v1" };
        return o.error === undefined ? { ...o, output: destroyed, nativeOutput: destroyed } : o;
      }
    } };
    const report = await runCustodyConformance(kit.port, drivers);
    expect(report.cases.some(c => c.id === "K1-06" && c.status === "FAIL"), "semantic deletion detected").toBe(true);
  });
  it("NC-21", async () => {
    const kit = make();
    const drivers: CustodyConformanceDrivers = { ...kit.drivers, consumers: { ...kit.drivers.consumers,
      embedder: async (p, scenario, secret, plan) => {
        const o = await kit.drivers.consumers.embedder(p, scenario, secret, plan);
        return o.error === undefined ? o : { ...o, batchResults: [[1, 2, 3]] };
      }
    } };
    const report = await runCustodyConformance(kit.port, drivers);
    expect(report.cases.some(c => c.id === "K2-05" && c.status === "FAIL"), "partial batch escape detected").toBe(true);
  });
  it("NC-22", async () => {
    const kit = make();
    const port: CoreCustodyPort = { ...kit.port, dispose: async () => {} };
    const report = await runCustodyConformance(port, kit.drivers);
    expect(report.cases.some(c => c.id === "K1-12" && c.status === "FAIL"), "late completion after cancellation detected").toBe(true);
  });
  it("BOUNDARY-01", async () => {
    const kit = make(); const owners = new WeakMap<object, CustodyConformanceFixture>();
    const invalid = new WeakSet<object>();
    const drivers: CustodyConformanceDrivers = { ...kit.drivers, fixture: input => {
      const f = kit.drivers.fixture(input); owners.set(f.scope, f);
      const materials = input.rootMaterials ?? [input.sentinel];
      const floor = input.sourceClass === "hosting-env" ? policy.hostingEnvFloor : policy.registeredFloor;
      const values = [...new Set(materials)];
      if ((input.sourceCount ?? 1) === 0 || (input.sourceCount ?? 1) > policy.maxSources || values.length > policy.maxValues
        || values.some(v => typeof v !== "string" || v.length < floor || new TextEncoder().encode(v).byteLength > policy.maxValueBytes)
        || values.reduce<number>((n, v) => n + (typeof v === "string" ? new TextEncoder().encode(v).byteLength : 0), 0) > policy.maxTotalBytes) invalid.add(f.scope);
      return f;
    } };
    const port: CoreCustodyPort = { ...kit.port, contextForRequest: (scope, applicability, content) => {
      if (invalid.has(scope)) throw kit.port.refusal.createAtTrustedBoundary(owners.get(scope)!.boundary, "bounds-exceeded");
      return kit.port.contextForRequest(scope, applicability, content);
    } };
    const report = await runCustodyConformance(port, drivers);
    for (const id of ["K1-01", "K1-03"]) expect(report.cases.some(c => c.id === id && c.status === "PASS"), "early refusal accepted").toBe(true);
  });
  it("REVISION-01", async () => {
    const kit = make(); const owners = new WeakMap<object, CustodyConformanceFixture>();
    const revisions = new WeakMap<object, { original: unknown; bytes: string; owner: CustodyConformanceFixture }>();
    const drivers: CustodyConformanceDrivers = { ...kit.drivers, fixture: input => {
      const f = kit.drivers.fixture(input); owners.set(f.producer, f); return f;
    } };
    const port: CoreCustodyPort = { ...kit.port, provenance: { ...kit.port.provenance,
      captureEeProduced: (producer, value) => {
        const captured = kit.port.provenance.captureEeProduced(producer, value);
        const owner = owners.get(producer);
        if (owner !== undefined) revisions.set(captured, { original: value, bytes: JSON.stringify(value), owner });
        return captured;
      },
      qualifyForRelease: async (dispatch, invocation, content, target) => {
        const revision = revisions.get(content);
        if (revision !== undefined && JSON.stringify(revision.original) !== revision.bytes)
          throw kit.port.refusal.createAtTrustedBoundary(revision.owner.boundary, "provenance-unavailable");
        return kit.port.provenance.qualifyForRelease(dispatch, invocation, content, target);
      }
    } };
    const report = await runCustodyConformance(port, drivers);
    expect(report.cases.some(c => c.id === "K1-08" && c.status === "PASS"), "revision-bound refusal accepted").toBe(true);
  });
  it("CAPABILITY-01", async () => {
    const kit = createCustodyConformanceFake({ policy, nonCloneableCapabilities: true });
    const report = await runCustodyConformance(kit.port, kit.drivers);
    for (const id of ["K1-01", "K1-08", "K1-SA-19"])
      expect(report.cases.some(c => c.id === id && c.status === "PASS"), "opaque cloneability not required").toBe(true);
  });
  it("POLICY-01", async () => {
    for (const p of [
      { maxSources: 2, maxValues: 2, maxValueBytes: 64, maxTotalBytes: 96, hostingEnvFloor: 8, registeredFloor: 8 },
      { maxSources: 2, maxValues: 4, maxValueBytes: 16, maxTotalBytes: 64, hostingEnvFloor: 8, registeredFloor: 8 },
      { maxSources: 2, maxValues: 4, maxValueBytes: 16, maxTotalBytes: 24, hostingEnvFloor: 8, registeredFloor: 8 },
      { maxSources: 2, maxValues: 1, maxValueBytes: 16, maxTotalBytes: 16, hostingEnvFloor: 8, registeredFloor: 8 },
      { maxSources: 1, maxValues: 3, maxValueBytes: 1, maxTotalBytes: 3, hostingEnvFloor: 1, registeredFloor: 1 },
      { maxSources: 1, maxValues: 2, maxValueBytes: 2, maxTotalBytes: 3, hostingEnvFloor: 1, registeredFloor: 1 }
    ]) {
      const kit = createCustodyConformanceFake({ policy: p }); const report = await runCustodyConformance(kit.port, kit.drivers);
      expect(report.cases.length === 58 && report.failed === 0, "entire policy report has no contract failures").toBe(true);
      const two = ["K1-SA-02", "K1-SA-03", "K1-SA-16", "K1-SA-20", "K1-SA-23", "K1-SA-28", "K1-06"];
      const three = ["K1-SA-24", "K1-SA-37"];
      for (const c of report.cases) {
        const count = three.includes(c.id) ? 3 : two.includes(c.id) ? 2 : 1;
        const length = Math.max(p.registeredFloor, c.id === "K1-06" ? 2 : 1);
        const total = c.id === "K1-06" ? length + p.registeredFloor : count * length;
        const feasible = count <= p.maxValues && total <= p.maxTotalBytes && length <= p.maxValueBytes;
        expect(c.status === (feasible ? "PASS" : "UNREACHABLE"), "policy schedule is feasible or explicitly non-evidence").toBe(true);
      }
      expect(report.unreachableControls.length === report.unreachable && report.passed + report.unreachable === report.cases.length
        && report.status === (report.unreachable === 0 ? "PASS" : "UNREACHABLE"),
        "unreachable controls never count as passes").toBe(true);
    }
  });
  it("POLICY-02", async () => {
    const wide = { maxSources: 2 ** 31, maxValues: 2 ** 31, maxValueBytes: 32, maxTotalBytes: 48, hostingEnvFloor: 8, registeredFloor: 8 };
    const kit = createCustodyConformanceFake({ policy: wide }); const report = await runCustodyConformance(kit.port, kit.drivers);
    expect(report.failed === 0 && report.unreachable === 1 && report.status === "UNREACHABLE", "oversized probe is explicitly non-evidence").toBe(true);
    expect(report.cases.every(c => c.status === (c.id === "K1-03" ? "UNREACHABLE" : "PASS")), "feasible remaining schedules still execute").toBe(true);
    expect(report.unreachableControls[0]?.control === "bounded fixture allocation", "fixture budget is not a policy ruling").toBe(true);
  });
  it("NC-23", async () => {
    const kit = fault("partial-commit"); const report = await runCustodyConformance(kit.port, kit.drivers);
    for (const id of ["K2-05", "K2-06", "K2-07"])
      expect(report.cases.some(c => c.id === id && c.status === "FAIL"), "prefix commit before later refusal detected").toBe(true);
  });
  it("NC-24", async () => {
    const kit = fault("lookup-before-qualification"); const report = await runCustodyConformance(kit.port, kit.drivers);
    expect(report.cases.some(c => c.id === "K2-05" && c.status === "FAIL"), "unqualified cache lookup detected").toBe(true);
  });
  it("NC-25", async () => {
    const kit = fault("handling-before-classification"); const report = await runCustodyConformance(kit.port, kit.drivers);
    expect(report.cases.some(c => c.id === "K2-04" && c.status === "FAIL"), "refusal callback ordering detected").toBe(true);
  });
  it("NC-26", async () => {
    const kit = fault("ignore-revision"); const report = await runCustodyConformance(kit.port, kit.drivers);
    expect(report.cases.some(c => c.id === "K1-11" && c.status === "FAIL"), "stale authentic qualification detected").toBe(true);
  });
  it("NC-27", async () => {
    // Observation-oracle controls cover each restored preservation dimension.
    for (const dimension of ["stream", "request", "signal", "events", "limits", "route", "physicalMap", "toolResultMedia", "spendBinding", "billing", "honorsMaxOutputTokens", "metering", "cleanup", "estimates"]) {
      const kit = make();
      const drivers: CustodyConformanceDrivers = { ...kit.drivers, consumers: { ...kit.drivers.consumers,
        preservation: async (port, scenario, secret, plan) => {
          const o = await kit.drivers.consumers.preservation(port, scenario, secret, plan);
          const r = o.preservation; if (r === undefined) return o;
          const changed = { ...r,
            ...(dimension === "stream" ? { streamAbsent: false, streamPresent: false } : {}),
            ...(dimension === "request" ? { nativeRequests: [{}, {}] } : {}),
            ...(dimension === "signal" ? { nativeSignals: [new AbortController().signal, new AbortController().signal] } : {}),
            ...(dimension === "events" ? { receivedEvents: [] } : {}),
            ...(dimension === "metering" ? { reservations: 0 } : {}),
            ...(dimension === "cleanup" ? { streamClosed: 0 } : {}),
            ...(dimension === "estimates" ? { tokenEstimates: [1, 2] } : {}) };
          if (["limits", "route", "physicalMap", "toolResultMedia", "spendBinding", "billing", "honorsMaxOutputTokens"].includes(dimension))
            return { ...o, preservation: { ...changed, wrappedProperties: { ...changed.wrappedProperties, [dimension]: {} } } };
          return { ...o, preservation: changed };
        }
      } };
      const report = await runCustodyConformance(kit.port, drivers);
      expect(report.cases.some(c => c.id === "PRESERVE-01" && c.status === "FAIL"), "native wrapper preservation loss detected").toBe(true);
    }
  }, 30000);
  it("NC-28", async () => {
    const kit = make(); const consumers = { ...kit.drivers.consumers };
    for (const edge of ["embedder", "turn-answer", "deliverables"] as const) {
      const original = consumers[edge];
      consumers[edge] = async (port, scenario, secret, plan) => {
        const o = await original(port, scenario, secret, plan);
        const projection = o.qualifiedInputs[0]?.value;
        return o.error === undefined ? { ...o, output: projection, nativeOutput: projection } : o;
      };
    }
    const report = await runCustodyConformance(kit.port, { ...kit.drivers, consumers });
    for (const id of ["K2-05", "K2-06", "K2-07"])
      expect(report.cases.some(c => c.id === id && c.status === "FAIL"), "prompt substitution for native result detected").toBe(true);
  });
  it("NC-29", async () => {
    const kit = make();
    const drivers: CustodyConformanceDrivers = { ...kit.drivers, consumers: { ...kit.drivers.consumers,
      serialization: async (port, scenario, secret, plan) => {
        const o = await kit.drivers.consumers.serialization(port, scenario, secret, plan);
        // Native transport result stays intact; only occurrence-bearing input is
        // destructively erased. This is independent of native-result identity.
        const destroyed = { text: "", keep: "fixture/v1" };
        return o.error === undefined ? { ...o, qualifiedInputs: o.qualifiedInputs.map(q => ({ ...q, value: destroyed })) } : o;
      }
    } };
    const report = await runCustodyConformance(kit.port, drivers);
    expect(report.cases.some(c => c.id === "K1-06" && c.status === "FAIL"), "input preservation is independent of native result").toBe(true);
  });
  it("NC-30", async () => {
    const kit = make();
    const drivers: CustodyConformanceDrivers = { ...kit.drivers, consumers: { ...kit.drivers.consumers,
      serialization: async (port, scenario, secret, plan) => {
        const o = await kit.drivers.consumers.serialization(port, scenario, secret, plan);
        if (!port.refusal.isCustodyRefusal(o.error)) return o;
        const leaked = new Map([["spec", "partial"]]);
        const prefix: CustodyFixtureEvent = { kind: "publish", channel: "spec", ordinal: 0, value: leaked.get("spec") };
        return { ...o, events: [prefix, ...o.events] };
      }
    } };
    const report = await runCustodyConformance(kit.port, drivers);
    expect(report.cases.some(c => c.id === "K1-06" && c.status === "FAIL"), "undeclared sink release before refusal detected").toBe(true);
  });
  it("NC-31", async () => {
    // The provider/nativeResult setup is unchanged. The synthetic consumer's
    // return assembly, before persistence/publication and observation, is faulty.
    const kit = fault("corrupt-native-result");
    const report = await runCustodyConformance(kit.port, kit.drivers);
    for (const id of ["K2-05", "K2-06", "K2-07"])
      expect(report.cases.some(c => c.id === id && c.status === "FAIL"), "consumer result corruption detected under original fixtures").toBe(true);
  });
  it("NC-32", async () => {
    const kit = fault("transmit-nonlocal"); const report = await runCustodyConformance(kit.port, kit.drivers);
    expect(report.cases.some(c => c.id === "K2-03" && c.status === "FAIL"), "transmitter local brand bypass detected").toBe(true);
  });
  it("NC-33", async () => {
    const lensPolicy = { maxSources: 2, maxValues: 100, maxValueBytes: 2, maxTotalBytes: 202, hostingEnvFloor: 1, registeredFloor: 1 };
    const kit = createCustodyConformanceFake({ policy: lensPolicy, validatorFaults: ["ignore-value-count"] });
    const report = await runCustodyConformance(kit.port, kit.drivers);
    expect(report.cases.some(c => c.id === "K1-03" && c.status === "FAIL"), "isolated count bound bypass detected").toBe(true);
  });
  it("NC-34", async () => {
    for (const mediaResult of ["native", "spec"] as const) for (const mediaFaultKind of ["image", "audio", "video", "design"] as const) {
      for (const mutation of ["drop-final-media", "substitute-final-media"] as const) {
        const kit = createCustodyConformanceFake({ policy, mediaResult, mediaFaultKind, validatorFaults: [mutation] });
        let observed = false;
        const deliverables = kit.drivers.consumers.deliverables;
        const drivers: CustodyConformanceDrivers = { ...kit.drivers, consumers: { ...kit.drivers.consumers,
          deliverables: async (port, scenario, secret, plan) => {
            const o = await deliverables(port, scenario, secret, plan);
            if (scenario === `deliverables:${mediaFaultKind}:ordinary`) {
              observed = o.error === undefined && o.batchResults.length === plan.native.items.length;
            }
            return o;
          }
        } };
        const report = await runCustodyConformance(kit.port, drivers);
        expect(observed && report.cases.some(c => c.id === "K2-07" && c.status === "FAIL"), "kind-specific returned media loss detected").toBe(true);
      }
    }
  }, 30000);
  it("NC-35", async () => {
    for (const mutation of ["coverage", "identity", "revision"] as const) {
      const kit = createCustodyConformanceFake({ policy, inputQualification: "subtrees" });
      const serialization = kit.drivers.consumers.serialization;
      const drivers: CustodyConformanceDrivers = { ...kit.drivers, consumers: { ...kit.drivers.consumers,
        serialization: async (port, scenario, secret, plan) => {
          const o = await serialization(port, scenario, secret, plan);
          if (o.error !== undefined) return o;
          // Keep the protected text receipt; omit only the safe surrounding leaf.
          const qualifiedInputs = mutation === "coverage" ? o.qualifiedInputs.filter(q => q.inputs.some(input => input.sourcePath[0] === "text"))
            : o.qualifiedInputs.map(q => ({ ...q, ...(mutation === "identity" ? { identity: {} } : { revision: {} }) }));
          return { ...o, qualifiedInputs };
        }
      } };
      const report = await runCustodyConformance(kit.port, drivers);
      expect(report.cases.some(c => c.id === "K1-06" && c.status === "FAIL"), "qualification coverage and binding checked").toBe(true);
    }
  });
  it("NC-36", async () => {
    // Assembly is genuinely faulty; this additional oracle control also aliases
    // the observed native result to the bad return. Correct generation receipts
    // must independently rule out empty/missing media, not just compare outputs.
    for (const mediaFaultKind of ["image", "audio", "video", "design"] as const) {
      const kit = createCustodyConformanceFake({ policy, mediaFaultKind, validatorFaults: ["drop-final-media"] });
      const deliverables = kit.drivers.consumers.deliverables;
      const drivers: CustodyConformanceDrivers = { ...kit.drivers, consumers: { ...kit.drivers.consumers,
        deliverables: async (port, scenario, secret, plan) => {
          const o = await deliverables(port, scenario, secret, plan);
          return o.error === undefined ? { ...o, nativeOutput: o.output } : o;
        }
      } };
      const report = await runCustodyConformance(kit.port, drivers);
      expect(report.cases.some(c => c.id === "K2-07" && c.status === "FAIL"), "returned media linkage is independent of output aliasing").toBe(true);
    }
  });
  it("INPUT-01", async () => {
    for (const inputQualification of ["envelope", "subtrees"] as const) {
      const kit = createCustodyConformanceFake({ policy, inputQualification });
      const report = await runCustodyConformance(kit.port, kit.drivers);
      expect(report.status === "PASS" && report.unreachable === 0 && report.cases.every(c => c.status === "PASS"), "actual envelope and subtree qualifications accepted unchanged").toBe(true);
    }
  });
  it("NATIVE-01", async () => {
    for (const embeddingResult of ["vectors", "records"] as const) {
      const kit = createCustodyConformanceFake({ policy, embeddingResult });
      let copied = false;
      const embedder = kit.drivers.consumers.embedder;
      const drivers: CustodyConformanceDrivers = { ...kit.drivers, consumers: { ...kit.drivers.consumers,
        embedder: async (port, scenario, secret, plan) => {
          const o = await embedder(port, scenario, secret, plan);
          if (scenario === "embedder:success") {
            const first = o.batchResults[0];
            const vector = embeddingResult === "records" && typeof first === "object" && first !== null ? own(first, "vector") : first;
            copied = Array.isArray(vector) && vector !== plan.native.items[0];
          }
          return o;
        }
      } };
      const report = await runCustodyConformance(kit.port, drivers);
      expect(copied && report.cases.some(c => c.id === "K2-05" && c.status === "PASS"), "real copying and memory record paths accepted unchanged").toBe(true);
    }
  });
  it("MEDIA-01", async () => {
    for (const mediaResult of ["native", "spec"] as const) {
      const kit = createCustodyConformanceFake({ policy, mediaResult });
      const seen = new Set<string>();
      const deliverables = kit.drivers.consumers.deliverables;
      const drivers: CustodyConformanceDrivers = { ...kit.drivers, consumers: { ...kit.drivers.consumers,
        deliverables: async (port, scenario, secret, plan) => {
          const kind = scenario.split(":")[1];
          if (kind !== "design") expect(plan.injectionOrdinal === 0, "one-result refusal ordinal is reachable").toBe(true);
          if (scenario.endsWith(":refusal")) seen.add(`${kind}:${plan.injectionOrdinal}`);
          return deliverables(port, scenario, secret, plan);
        }
      } };
      const report = await runCustodyConformance(kit.port, drivers);
      expect(report.cases.some(c => c.id === "K2-07" && c.status === "PASS")
        && seen.size === 7 && ["store:0", "image:0", "audio:0", "video:0", "design:0", "design:1", "design:2"].every(id => seen.has(id)),
        "native single results and real multi-asset path accepted").toBe(true);
    }
  });
  it("POLICY-03", async () => {
    const lensPolicy = { maxSources: 2, maxValues: 100, maxValueBytes: 2, maxTotalBytes: 202, hostingEnvFloor: 1, registeredFloor: 1 };
    const kit = createCustodyConformanceFake({ policy: lensPolicy });
    const counts = new Set<number>();
    const drivers: CustodyConformanceDrivers = { ...kit.drivers, fixture: input => {
      const values = input.rootMaterials;
      if (values !== undefined && (values.length === 100 || values.length === 101)) {
        expect(new Set(values).size === values.length && values.every(v => typeof v === "string" && new TextEncoder().encode(v).length <= 2)
          && values.reduce<number>((n, v) => n + (typeof v === "string" ? new TextEncoder().encode(v).length : 0), 0) <= 202,
          "count probes are distinct and fit other bounds").toBe(true);
        counts.add(values.length);
      }
      return kit.drivers.fixture(input);
    } };
    const report = await runCustodyConformance(kit.port, drivers);
    expect(counts.has(100) && counts.has(101) && report.cases.some(c => c.id === "K1-03" && c.status === "PASS")
      && !report.unreachableBounds.some(bound => bound.startsWith("value-count")), "feasible count probes cannot be omitted").toBe(true);
  });
  it("SINKS-01", async () => {
    const kit = make(); const consumers = { ...kit.drivers.consumers };
    for (const edge of ["serialization", "storage", "carriers", "projection", "catches", "embedder", "turn-answer", "preservation"] as const) {
      const original = consumers[edge];
      consumers[edge] = async (port, scenario, secret, plan) => {
        expect(plan.sinkProbes.length === 0, "unrelated sink probes are absent").toBe(true);
        const o = await original(port, scenario, secret, plan);
        expect(!o.events.some(e => e.kind === "blocked"), "no adapter manufactures blocked receipts").toBe(true);
        return o;
      };
    }
    const report = await runCustodyConformance(kit.port, { ...kit.drivers, consumers });
    expect(report.failed === 0 && report.unreachable === 0, "consumer-specific sinks accepted").toBe(true);
  });
  it("TYPE-01", () => {
    // @ts-expect-error A plain object has no private nominal capability marker.
    const invocation: CustodyCapability<"invocation"> = {};
    const dispatch = {} as unknown as CustodyCapability<"dispatch">;
    // @ts-expect-error Capability kinds are not interchangeable.
    const other: CustodyCapability<"invocation"> = dispatch;
    void invocation; void other;
    const content = {} as unknown as CustodyContent<string>;
    void content;
    type NamedKitSurface = [CustodyFixtureBarrier, CustodyFixtureConsumerPlan, CustodyFixtureEvent,
      CustodyFixtureExchange, CustodyFixtureFrameMode, CustodyFixtureResponse, CustodyFixtureSink,
      CustodyFixtureStage, CustodyFixtureSinkProbe, CustodyFixtureNativeResult, CustodyFixtureProjection,
      CustodyFixtureWireInput, CustodyFixturePreservation, CustodyFixtureQualifiedInput];
    void (undefined as unknown as NamedKitSurface);
    expect(true, "type checks are compile-time only").toBe(true);
  });
});
