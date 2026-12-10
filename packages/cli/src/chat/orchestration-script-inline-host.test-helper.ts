/**
 * Test support: the inline interpreter host, which runs the orchestration engine in the test process with no OS
 * confinement. vm alone is not a boundary, so this host exists for tests only. It lives in a test-helper file that
 * no package entry point exports and no production module imports, so nothing the CLI runs can select it.
 */
import {
  createOrchestrationEngineSession,
  type OrchestrationEngineState
} from "./orchestration-script-engine.js";
import {
  OrchestrationHostError,
  orchestrationRealmReportProblem,
  validateOrchestrationEngineState,
  type OrchestrationInterpreterHost,
  type OrchestrationStateCursor
} from "./orchestration-script-host.js";

const nextMacrotask = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** Runs the engine in this process. Tests only; it is not a boundary. */
export function createInlineInterpreterHost(): OrchestrationInterpreterHost {
  return {
    kind: "inline",
    async open(input) {
      const engine = createOrchestrationEngineSession(input);
      const problem = orchestrationRealmReportProblem(engine.report);
      if (problem !== undefined) throw new OrchestrationHostError("sandbox_unattested", problem);
      const cursor: OrchestrationStateCursor = { nextIndex: 0, logLines: 0 };
      const answer = async (): Promise<OrchestrationEngineState> => {
        await nextMacrotask();
        engine.drain();
        return validateOrchestrationEngineState(JSON.parse(engine.read()) as unknown, cursor);
      };
      return {
        async start() {
          engine.start();
          return await answer();
        },
        async deliver(i, outcome) {
          engine.deliver(i, outcome);
          return await answer();
        },
        dispose() {
          engine.dispose();
        }
      };
    }
  };
}
