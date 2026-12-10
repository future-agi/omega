// Reuse only the project control-plane client; never load the agent-server root barrel.
export { DeploymentClient, DeploymentClientError, regionalBaseUrl } from "@omega/agent-server/deploy-client";
export type {
  DeploymentClientOptions, DeploymentCreateInput, DeploymentControlPlane,
  DeploymentSummary, DeploymentDetail, DeploymentRevision, DeploymentRevisionStatus,
  DeploymentRevisions, DeploymentOperation, DeploymentHealth, DeploymentHealthReport,
  DeploymentDeleteReceipt, DeploymentTokenRotation, DeploymentLogSource,
  DeploymentLogOptions, DeploymentLogLine, DeploymentLogEnd, DeploymentLogEvent,
  DeploymentChangeOptions, DeploymentRollbackOptions, DeploymentRotateTokenOptions,
  DeploymentClientErrorCode, DeploymentClientErrorDetails
} from "@omega/agent-server/deploy-client";
