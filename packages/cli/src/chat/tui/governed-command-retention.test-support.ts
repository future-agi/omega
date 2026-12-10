import { Session, type Runtime } from "node:inspector";
import { onTestFinished } from "vitest";

type Retention = { lifecycles: number; baselineEntries: number };
const probes = new Map<string, Promise<() => Promise<Retention>>>();

/**
 * Discover the actual lifecycle map once while the fixture is live, then inspect only that map.
 * Repeated Runtime.queryObjects walks/GCs the entire worker heap and can block the very observation
 * timer being measured in the full controller suite. Holding the MAP (not copied lifecycle values)
 * preserves the ability to see both deletion and the next command; release it at test teardown.
 */
async function createProbe(
  fragment: string,
): Promise<() => Promise<Retention>> {
  const session = new Session();
  session.connect();
  const post = <T>(method: string, params: object = {}): Promise<T> =>
    new Promise((resolve, reject) => {
      session.post(method, params, (error, result) =>
        error ? reject(error) : resolve(result as T),
      );
    });
  onTestFinished(async () => {
    probes.delete(fragment);
    try {
      await post("Runtime.releaseObjectGroup", {
        objectGroup: "retention-probe",
      });
    } finally {
      session.disconnect();
    }
  });
  const { result: prototype } = await post<Runtime.EvaluateReturnType>(
    "Runtime.evaluate",
    { expression: "Map.prototype", objectGroup: "retention-discovery" },
  );
  const { objects } = await post<Runtime.QueryObjectsReturnType>(
    "Runtime.queryObjects",
    {
      prototypeObjectId: prototype.objectId,
      objectGroup: "retention-discovery",
    },
  );
  const selected = await post<Runtime.CallFunctionOnReturnType>(
    "Runtime.callFunctionOn",
    {
      objectId: objects.objectId,
      objectGroup: "retention-probe",
      arguments: [{ value: fragment }],
      functionDeclaration: `function(fragment) {
        return this.filter(candidate => {
          let values;
          try { values = Array.from(Map.prototype.values.call(candidate)); } catch { return false; }
          return values.some(value => {
            if (!value || typeof value !== "object") return false;
            const command = Object.getOwnPropertyDescriptor(value, "expectedCommand")?.value;
            const baseline = Object.getOwnPropertyDescriptor(value, "baselineProcessLifetimes")?.value;
            return typeof command === "string" && command.includes(fragment) && baseline instanceof Map;
          });
        });
      }`,
    },
  );
  await post("Runtime.releaseObjectGroup", {
    objectGroup: "retention-discovery",
  });
  if (selected.exceptionDetails || !selected.result.objectId) {
    throw new Error("Inspector did not discover lifecycle maps");
  }
  return async () => {
    const response = await post<Runtime.CallFunctionOnReturnType>(
      "Runtime.callFunctionOn",
      {
        objectId: selected.result.objectId,
        returnByValue: true,
        arguments: [{ value: fragment }],
        functionDeclaration: `function(fragment) {
          let lifecycles = 0, baselineEntries = 0;
          for (const candidate of this) {
            for (const value of Map.prototype.values.call(candidate)) {
              if (value.expectedCommand.includes(fragment)) {
                lifecycles++;
                baselineEntries += value.baselineProcessLifetimes.size;
              }
            }
          }
          return { lifecycles, baselineEntries };
        }`,
      },
    );
    if (response.exceptionDetails || !response.result?.value) {
      throw new Error("Inspector did not return command retention counts");
    }
    return response.result.value;
  };
}

/** Inspect retained closure state without adding a diagnostics API to the controller. */
export async function readGovernedCommandRetention(
  commandFragment: string,
): Promise<Retention> {
  let probe = probes.get(commandFragment);
  if (probe === undefined) {
    probe = createProbe(commandFragment);
    probes.set(commandFragment, probe);
  }
  return (await probe)();
}
