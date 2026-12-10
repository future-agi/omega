import {
  createOmegaRuntimeAdapterLifecycle,
  createOmegaRuntimeAdapterReadiness,
  dispatchOmegaRuntimeAdapterBridge,
  InMemoryOmegaRuntimeAdapterRegistry,
  omegaRuntimeAdapterInvocationRecordToJson,
  omegaRuntimeAdapterLifecycleRecordToJson,
  omegaRuntimeAdapterManifestRecordToJson,
  omegaRuntimeAdapterReadinessRecordToJson,
  parseOmegaRuntimeAdapterDocument,
  pollOmegaRuntimeAdapterInvocationStatus,
  validateOmegaRuntimeAdapterDocument
} from "@omega/core";
import { startNeutralRuntimeAdapterServer } from "./neutral-adapter.js";

const adapter = await startNeutralRuntimeAdapterServer();

try {
  const registry = new InMemoryOmegaRuntimeAdapterRegistry();
  const manifestValidation = validateOmegaRuntimeAdapterDocument(adapter.manifest);
  if (!manifestValidation.ok) {
    throw new Error(`Manifest failed schema validation: ${JSON.stringify(manifestValidation.issues)}`);
  }

  const manifestRecord = await registry.saveManifest({
    manifest: adapter.manifest,
    source: "example",
    tags: ["sdk-example"]
  });

  const readiness = createOmegaRuntimeAdapterReadiness(adapter.manifest, {
    requiredCapabilities: ["workflow_run", "trace_export", "eval_export"],
    requiredProtocols: ["omega", "webhook"],
    resolvedCredentialRefs: ["credential:neutral-example-runtime"],
    resolvedSecretRefs: ["secret:neutral-example-runtime-token"],
    requiredEvidenceRefs: ["eval:neutral-example-smoke"],
    resolvedEvidenceRefs: ["eval:neutral-example-smoke"],
    rollbackRef: "rollback:neutral-example-runtime",
    metadata: {
      packageBoundary: "runtime package provides manifests and receipts; Omega owns promotion and release evidence"
    }
  });
  const readinessRecord = await registry.saveReadiness({
    readiness,
    source: "example",
    tags: ["sdk-example", "readiness"]
  });

  const lifecycle = createOmegaRuntimeAdapterLifecycle({
    adapterId: adapter.manifest.id,
    status: "promoted",
    reviewerId: "runtime-adapter-example",
    reason: "Neutral example adapter passed schema and smoke dispatch.",
    readinessRef: readinessRecord.id,
    evidenceRefs: ["eval:neutral-example-smoke"],
    policyRefs: ["policy:runtime-adapter-promotion"],
    rollbackRef: "rollback:neutral-example-runtime"
  });
  const lifecycleRecord = await registry.saveLifecycle({
    lifecycle,
    source: "example",
    tags: ["sdk-example", "promotion"]
  });

  const dispatch = await dispatchOmegaRuntimeAdapterBridge(adapter.manifest, {
    operation: "workflow_run",
    objective: "Run the neutral runtime adapter SDK smoke.",
    expectedEvidence: ["trace:neutral-runtime-adapter"],
    metadata: {
      example: "runtime-adapter-sdk"
    }
  }, {
    headers: {
      authorization: "Bearer example-token"
    }
  });
  const invocationRecord = await registry.saveInvocation({
    invocation: dispatch.invocation,
    source: "example",
    tags: ["sdk-example", "dispatch"]
  });

  const poll = await pollOmegaRuntimeAdapterInvocationStatus(adapter.manifest, dispatch.invocation);
  const pollRecord = await registry.saveInvocation({
    invocation: poll.invocation,
    source: "example",
    tags: ["sdk-example", "status-poll"]
  });

  const payload = {
    version: 1,
    manifests: [omegaRuntimeAdapterManifestRecordToJson(manifestRecord)],
    readiness: [omegaRuntimeAdapterReadinessRecordToJson(readinessRecord)],
    lifecycle: [omegaRuntimeAdapterLifecycleRecordToJson(lifecycleRecord)],
    invocations: [
      omegaRuntimeAdapterInvocationRecordToJson(invocationRecord),
      omegaRuntimeAdapterInvocationRecordToJson(pollRecord)
    ]
  };
  parseOmegaRuntimeAdapterDocument(payload);

  console.log(JSON.stringify({
    manifest: omegaRuntimeAdapterManifestRecordToJson(manifestRecord),
    readiness: omegaRuntimeAdapterReadinessRecordToJson(readinessRecord),
    lifecycle: omegaRuntimeAdapterLifecycleRecordToJson(lifecycleRecord),
    invocation: omegaRuntimeAdapterInvocationRecordToJson(invocationRecord),
    poll: omegaRuntimeAdapterInvocationRecordToJson(pollRecord),
    registryPayloadValidated: true
  }, null, 2));
} finally {
  await adapter.close();
}
