// @omega/managed-client - the package root's surface.
//
// 1. The root re-exports exactly the client's values (no more: the authoring API stays in @omega/sdk).
// 2. The channel, connector-webhook and sync-schedule types reached through the root are the client's own
//    (moved here from @omega/sdk's surface test with the client).

import { describe, expect, expectTypeOf, it } from "vitest";
import * as managed from "./index.js";
import type * as ClientTypes from "./client.js";
import type * as PublicTypes from "./index.js";

type PublicManagedClientTypeSurface = {
  requestOptions: PublicTypes.OmegaRequestOptions;
  connectorApiKeySchemaVersion: PublicTypes.OmegaConnectorApiKeySchemaVersion;
  connectorApiKeyMountStatus: PublicTypes.OmegaConnectorApiKeyMountStatus;
  connectorApiKeyMount: PublicTypes.OmegaConnectorApiKeyMount;
  connectorApiKeyAgentBinding: PublicTypes.OmegaConnectorApiKeyAgentBinding;
  connectorApiKeyOrganizationBinding: PublicTypes.OmegaConnectorApiKeyOrganizationBinding;
  connectorApiKeyBinding: PublicTypes.OmegaConnectorApiKeyBinding;
  connectorApiKeyStatusQuery: PublicTypes.OmegaConnectorApiKeyStatusQuery;
  connectorApiKeyAgentCredentialRequest: PublicTypes.OmegaConnectorApiKeyAgentCredentialRequest;
  connectorApiKeyAgentTargetCredentialRequest: PublicTypes.OmegaConnectorApiKeyAgentTargetCredentialRequest;
  connectorApiKeyOrganizationTargetCredentialRequest: PublicTypes.OmegaConnectorApiKeyOrganizationTargetCredentialRequest;
  connectorApiKeyTargetCredentialRequest: PublicTypes.OmegaConnectorApiKeyTargetCredentialRequest;
  connectorApiKeyBindingCredentialRequest: PublicTypes.OmegaConnectorApiKeyBindingCredentialRequest;
  connectorApiKeyCredentialRequest: PublicTypes.OmegaConnectorApiKeyCredentialRequest;
  connectorApiKeyRotateRequest: PublicTypes.OmegaConnectorApiKeyRotateRequest;
  connectorApiKeyAgentRequest: PublicTypes.OmegaConnectorApiKeyAgentRequest;
  connectorApiKeyRemountRequest: PublicTypes.OmegaConnectorApiKeyRemountRequest;
  connectorApiKeyDisconnectRequest: PublicTypes.OmegaConnectorApiKeyDisconnectRequest;
  connectorApiKeyStatusResponse: PublicTypes.OmegaConnectorApiKeyStatusResponse;
  connectorApiKeyAgentStatusResponse: PublicTypes.OmegaConnectorApiKeyAgentStatusResponse;
  connectorApiKeyAgentMutationResponse: PublicTypes.OmegaConnectorApiKeyAgentMutationResponse;
  connectorApiKeyOrganizationMutationResponse: PublicTypes.OmegaConnectorApiKeyOrganizationMutationResponse;
  connectorApiKeyMutationResponse: PublicTypes.OmegaConnectorApiKeyMutationResponse;
  connectorApiKeyRemountResponse: PublicTypes.OmegaConnectorApiKeyRemountResponse;
  connectorApiKeyAgentDisconnectResponse: PublicTypes.OmegaConnectorApiKeyAgentDisconnectResponse;
  connectorApiKeyOrganizationDisconnectResponse: PublicTypes.OmegaConnectorApiKeyOrganizationDisconnectResponse;
  connectorApiKeyDisconnectResponse: PublicTypes.OmegaConnectorApiKeyDisconnectResponse;
  recordWebhookScopeOptions: PublicTypes.OmegaConnectorRecordWebhookScopeOptions;
  recordWebhookCreateOptions: PublicTypes.OmegaConnectorRecordWebhookCreateOptions;
  recordWebhookRotateOptions: PublicTypes.OmegaConnectorRecordWebhookRotateSigningSecretOptions;
  recordWebhookSubscription: PublicTypes.OmegaConnectorRecordWebhookSubscription;
  recordWebhookSubscriptionsResponse: PublicTypes.OmegaConnectorRecordWebhookSubscriptionsResponse;
  recordWebhookSubscriptionResponse: PublicTypes.OmegaConnectorRecordWebhookSubscriptionResponse;
  recordWebhookTestResponse: PublicTypes.OmegaConnectorRecordWebhookTestResponse;
  channelTransportMetadata: PublicTypes.OmegaChannelTransportMetadata;
  channelSubscriptionSummary: PublicTypes.OmegaChannelSubscriptionSummary;
  channelDeliverySummary: PublicTypes.OmegaChannelDeliverySummary;
  channelDeclarationSummary: PublicTypes.OmegaChannelDeclarationSummary;
  channelSummary: PublicTypes.OmegaChannelSummary;
  channelPageQuery: PublicTypes.OmegaChannelPageQuery;
  channelEventListQuery: PublicTypes.OmegaChannelEventListQuery;
  channelDeliveryListQuery: PublicTypes.OmegaChannelDeliveryListQuery;
  channelDeliverySloWindowPreset: PublicTypes.OmegaChannelDeliverySloWindowPreset;
  channelDeliverySloQuery: PublicTypes.OmegaChannelDeliverySloQuery;
  channelDeliverySloPolicy: PublicTypes.OmegaChannelDeliverySloPolicy;
  channelDeliverySloWindow: PublicTypes.OmegaChannelDeliverySloWindow;
  channelDeliverySloLatency: PublicTypes.OmegaChannelDeliverySloLatency;
  channelDeliverySloCurrentCounts: PublicTypes.OmegaChannelDeliverySloCurrentCounts;
  channelDeliverySloSummary: PublicTypes.OmegaChannelDeliverySloSummary;
  channelDeliverySloEvidence: PublicTypes.OmegaChannelDeliverySloEvidence;
  channelDeliverySloVerdict: PublicTypes.OmegaChannelDeliverySloVerdict;
  channelDeliverySloSeverity: PublicTypes.OmegaChannelDeliverySloSeverity;
  channelDeliverySloBreachName: PublicTypes.OmegaChannelDeliverySloBreachName;
  channelDeliverySloBreach: PublicTypes.OmegaChannelDeliverySloBreach;
  channelDeliverySloAlert: PublicTypes.OmegaChannelDeliverySloAlert;
  channelDeliverySloBucket: PublicTypes.OmegaChannelDeliverySloBucket;
  channelDeliverySloResponse: PublicTypes.OmegaChannelDeliverySloResponse;
  channelAlertsSchemaVersion: PublicTypes.OmegaChannelAlertsSchemaVersion;
  channelAlertsReadOptions: PublicTypes.OmegaChannelAlertsReadOptions;
  channelAlertSeverity: PublicTypes.OmegaChannelAlertSeverity;
  channelAlertPolicyStatus: PublicTypes.OmegaChannelAlertPolicyStatus;
  channelAlertPolicyClassifierId: PublicTypes.OmegaChannelAlertPolicyClassifierId;
  channelAlertPolicy: PublicTypes.OmegaChannelAlertPolicy;
  channelAlertPolicyCreateInput: PublicTypes.OmegaChannelAlertPolicyCreateInput;
  channelAlertPolicyListOptions: PublicTypes.OmegaChannelAlertPolicyListOptions;
  channelAlertPoliciesResponse: PublicTypes.OmegaChannelAlertPoliciesResponse;
  channelAlertPolicyResponse: PublicTypes.OmegaChannelAlertPolicyResponse;
  channelAlertPolicyMutationResponse: PublicTypes.OmegaChannelAlertPolicyMutationResponse;
  channelIncidentStatus: PublicTypes.OmegaChannelIncidentStatus;
  channelIncidentTransitionAction: PublicTypes.OmegaChannelIncidentTransitionAction;
  channelIncidentEvidenceKind: PublicTypes.OmegaChannelIncidentEvidenceKind;
  channelIncidentNotificationSummaryStatus: PublicTypes.OmegaChannelIncidentNotificationSummaryStatus;
  channelIncidentEvidence: PublicTypes.OmegaChannelIncidentEvidence;
  channelIncidentNotificationStatus: PublicTypes.OmegaChannelIncidentNotificationStatus;
  channelIncidentDeliveryRef: PublicTypes.OmegaChannelIncidentDeliveryRef;
  channelIncidentTransition: PublicTypes.OmegaChannelIncidentTransition;
  channelIncident: PublicTypes.OmegaChannelIncident;
  channelIncidentListOptions: PublicTypes.OmegaChannelIncidentListOptions;
  channelIncidentFilter: PublicTypes.OmegaChannelIncidentFilter;
  channelIncidentsResponse: PublicTypes.OmegaChannelIncidentsResponse;
  channelIncidentResponse: PublicTypes.OmegaChannelIncidentResponse;
  channelAcknowledgeIncidentInput: PublicTypes.OmegaChannelAcknowledgeIncidentInput;
  channelResolveIncidentInput: PublicTypes.OmegaChannelResolveIncidentInput;
  channelIncidentTransitionResponse: PublicTypes.OmegaChannelIncidentTransitionResponse;
  channelIncidentNotificationDelivery: PublicTypes.OmegaChannelIncidentNotificationDelivery;
  channelIncidentNotificationEvidence: PublicTypes.OmegaChannelIncidentNotificationEvidence;
  channelIncidentNotificationListOptions: PublicTypes.OmegaChannelIncidentNotificationListOptions;
  channelIncidentNotificationsResponse: PublicTypes.OmegaChannelIncidentNotificationsResponse;
  channelPage: PublicTypes.OmegaChannelPage;
  channelWebhookProbeMetadata: PublicTypes.OmegaChannelWebhookProbeMetadata;
  channelWebhookProbePayload: PublicTypes.OmegaChannelWebhookProbePayload;
  channelWebhookProbeEvent: PublicTypes.OmegaChannelWebhookProbeEvent;
  channelTestSubscriptionResponse: PublicTypes.OmegaChannelTestSubscriptionResponse;
  connectorSyncMode: PublicTypes.OmegaConnectorSyncMode;
  connectorDataSyncMode: PublicTypes.OmegaConnectorDataSyncMode;
  connectorSyncScheduleCadence: PublicTypes.OmegaConnectorSyncScheduleCadence;
  connectorSyncScheduleStatus: PublicTypes.OmegaConnectorSyncScheduleStatus;
  connectorSyncScheduleRunStatus: PublicTypes.OmegaConnectorSyncScheduleRunStatus;
  connectorSyncScheduleRun: PublicTypes.OmegaConnectorSyncScheduleRun;
  connectorSyncSchedule: PublicTypes.OmegaConnectorSyncSchedule;
  connectorSyncScheduleCreateRequest: PublicTypes.OmegaConnectorSyncScheduleCreateRequest;
  connectorSyncScheduleUpdateRequest: PublicTypes.OmegaConnectorSyncScheduleUpdateRequest;
  connectorSyncScheduleFireRequest: PublicTypes.OmegaConnectorSyncScheduleFireRequest;
  connectorSyncScheduleResponse: PublicTypes.OmegaConnectorSyncScheduleResponse;
  connectorSyncScheduleDeleteResponse: PublicTypes.OmegaConnectorSyncScheduleDeleteResponse;
  connectorSyncSchedulesResponse: PublicTypes.OmegaConnectorSyncSchedulesResponse;
  connectorSyncScheduleRunsResponse: PublicTypes.OmegaConnectorSyncScheduleRunsResponse;
  connectorSyncScheduleFireResponse: PublicTypes.OmegaConnectorSyncScheduleFireResponse;
};

type DirectManagedClientTypeSurface = {
  requestOptions: ClientTypes.OmegaRequestOptions;
  connectorApiKeySchemaVersion: ClientTypes.OmegaConnectorApiKeySchemaVersion;
  connectorApiKeyMountStatus: ClientTypes.OmegaConnectorApiKeyMountStatus;
  connectorApiKeyMount: ClientTypes.OmegaConnectorApiKeyMount;
  connectorApiKeyAgentBinding: ClientTypes.OmegaConnectorApiKeyAgentBinding;
  connectorApiKeyOrganizationBinding: ClientTypes.OmegaConnectorApiKeyOrganizationBinding;
  connectorApiKeyBinding: ClientTypes.OmegaConnectorApiKeyBinding;
  connectorApiKeyStatusQuery: ClientTypes.OmegaConnectorApiKeyStatusQuery;
  connectorApiKeyAgentCredentialRequest: ClientTypes.OmegaConnectorApiKeyAgentCredentialRequest;
  connectorApiKeyAgentTargetCredentialRequest: ClientTypes.OmegaConnectorApiKeyAgentTargetCredentialRequest;
  connectorApiKeyOrganizationTargetCredentialRequest: ClientTypes.OmegaConnectorApiKeyOrganizationTargetCredentialRequest;
  connectorApiKeyTargetCredentialRequest: ClientTypes.OmegaConnectorApiKeyTargetCredentialRequest;
  connectorApiKeyBindingCredentialRequest: ClientTypes.OmegaConnectorApiKeyBindingCredentialRequest;
  connectorApiKeyCredentialRequest: ClientTypes.OmegaConnectorApiKeyCredentialRequest;
  connectorApiKeyRotateRequest: ClientTypes.OmegaConnectorApiKeyRotateRequest;
  connectorApiKeyAgentRequest: ClientTypes.OmegaConnectorApiKeyAgentRequest;
  connectorApiKeyRemountRequest: ClientTypes.OmegaConnectorApiKeyRemountRequest;
  connectorApiKeyDisconnectRequest: ClientTypes.OmegaConnectorApiKeyDisconnectRequest;
  connectorApiKeyStatusResponse: ClientTypes.OmegaConnectorApiKeyStatusResponse;
  connectorApiKeyAgentStatusResponse: ClientTypes.OmegaConnectorApiKeyAgentStatusResponse;
  connectorApiKeyAgentMutationResponse: ClientTypes.OmegaConnectorApiKeyAgentMutationResponse;
  connectorApiKeyOrganizationMutationResponse: ClientTypes.OmegaConnectorApiKeyOrganizationMutationResponse;
  connectorApiKeyMutationResponse: ClientTypes.OmegaConnectorApiKeyMutationResponse;
  connectorApiKeyRemountResponse: ClientTypes.OmegaConnectorApiKeyRemountResponse;
  connectorApiKeyAgentDisconnectResponse: ClientTypes.OmegaConnectorApiKeyAgentDisconnectResponse;
  connectorApiKeyOrganizationDisconnectResponse: ClientTypes.OmegaConnectorApiKeyOrganizationDisconnectResponse;
  connectorApiKeyDisconnectResponse: ClientTypes.OmegaConnectorApiKeyDisconnectResponse;
  recordWebhookScopeOptions: ClientTypes.OmegaConnectorRecordWebhookScopeOptions;
  recordWebhookCreateOptions: ClientTypes.OmegaConnectorRecordWebhookCreateOptions;
  recordWebhookRotateOptions: ClientTypes.OmegaConnectorRecordWebhookRotateSigningSecretOptions;
  recordWebhookSubscription: ClientTypes.OmegaConnectorRecordWebhookSubscription;
  recordWebhookSubscriptionsResponse: ClientTypes.OmegaConnectorRecordWebhookSubscriptionsResponse;
  recordWebhookSubscriptionResponse: ClientTypes.OmegaConnectorRecordWebhookSubscriptionResponse;
  recordWebhookTestResponse: ClientTypes.OmegaConnectorRecordWebhookTestResponse;
  channelTransportMetadata: ClientTypes.OmegaChannelTransportMetadata;
  channelSubscriptionSummary: ClientTypes.OmegaChannelSubscriptionSummary;
  channelDeliverySummary: ClientTypes.OmegaChannelDeliverySummary;
  channelDeclarationSummary: ClientTypes.OmegaChannelDeclarationSummary;
  channelSummary: ClientTypes.OmegaChannelSummary;
  channelPageQuery: ClientTypes.OmegaChannelPageQuery;
  channelEventListQuery: ClientTypes.OmegaChannelEventListQuery;
  channelDeliveryListQuery: ClientTypes.OmegaChannelDeliveryListQuery;
  channelDeliverySloWindowPreset: ClientTypes.OmegaChannelDeliverySloWindowPreset;
  channelDeliverySloQuery: ClientTypes.OmegaChannelDeliverySloQuery;
  channelDeliverySloPolicy: ClientTypes.OmegaChannelDeliverySloPolicy;
  channelDeliverySloWindow: ClientTypes.OmegaChannelDeliverySloWindow;
  channelDeliverySloLatency: ClientTypes.OmegaChannelDeliverySloLatency;
  channelDeliverySloCurrentCounts: ClientTypes.OmegaChannelDeliverySloCurrentCounts;
  channelDeliverySloSummary: ClientTypes.OmegaChannelDeliverySloSummary;
  channelDeliverySloEvidence: ClientTypes.OmegaChannelDeliverySloEvidence;
  channelDeliverySloVerdict: ClientTypes.OmegaChannelDeliverySloVerdict;
  channelDeliverySloSeverity: ClientTypes.OmegaChannelDeliverySloSeverity;
  channelDeliverySloBreachName: ClientTypes.OmegaChannelDeliverySloBreachName;
  channelDeliverySloBreach: ClientTypes.OmegaChannelDeliverySloBreach;
  channelDeliverySloAlert: ClientTypes.OmegaChannelDeliverySloAlert;
  channelDeliverySloBucket: ClientTypes.OmegaChannelDeliverySloBucket;
  channelDeliverySloResponse: ClientTypes.OmegaChannelDeliverySloResponse;
  channelAlertsSchemaVersion: ClientTypes.OmegaChannelAlertsSchemaVersion;
  channelAlertsReadOptions: ClientTypes.OmegaChannelAlertsReadOptions;
  channelAlertSeverity: ClientTypes.OmegaChannelAlertSeverity;
  channelAlertPolicyStatus: ClientTypes.OmegaChannelAlertPolicyStatus;
  channelAlertPolicyClassifierId: ClientTypes.OmegaChannelAlertPolicyClassifierId;
  channelAlertPolicy: ClientTypes.OmegaChannelAlertPolicy;
  channelAlertPolicyCreateInput: ClientTypes.OmegaChannelAlertPolicyCreateInput;
  channelAlertPolicyListOptions: ClientTypes.OmegaChannelAlertPolicyListOptions;
  channelAlertPoliciesResponse: ClientTypes.OmegaChannelAlertPoliciesResponse;
  channelAlertPolicyResponse: ClientTypes.OmegaChannelAlertPolicyResponse;
  channelAlertPolicyMutationResponse: ClientTypes.OmegaChannelAlertPolicyMutationResponse;
  channelIncidentStatus: ClientTypes.OmegaChannelIncidentStatus;
  channelIncidentTransitionAction: ClientTypes.OmegaChannelIncidentTransitionAction;
  channelIncidentEvidenceKind: ClientTypes.OmegaChannelIncidentEvidenceKind;
  channelIncidentNotificationSummaryStatus: ClientTypes.OmegaChannelIncidentNotificationSummaryStatus;
  channelIncidentEvidence: ClientTypes.OmegaChannelIncidentEvidence;
  channelIncidentNotificationStatus: ClientTypes.OmegaChannelIncidentNotificationStatus;
  channelIncidentDeliveryRef: ClientTypes.OmegaChannelIncidentDeliveryRef;
  channelIncidentTransition: ClientTypes.OmegaChannelIncidentTransition;
  channelIncident: ClientTypes.OmegaChannelIncident;
  channelIncidentListOptions: ClientTypes.OmegaChannelIncidentListOptions;
  channelIncidentFilter: ClientTypes.OmegaChannelIncidentFilter;
  channelIncidentsResponse: ClientTypes.OmegaChannelIncidentsResponse;
  channelIncidentResponse: ClientTypes.OmegaChannelIncidentResponse;
  channelAcknowledgeIncidentInput: ClientTypes.OmegaChannelAcknowledgeIncidentInput;
  channelResolveIncidentInput: ClientTypes.OmegaChannelResolveIncidentInput;
  channelIncidentTransitionResponse: ClientTypes.OmegaChannelIncidentTransitionResponse;
  channelIncidentNotificationDelivery: ClientTypes.OmegaChannelIncidentNotificationDelivery;
  channelIncidentNotificationEvidence: ClientTypes.OmegaChannelIncidentNotificationEvidence;
  channelIncidentNotificationListOptions: ClientTypes.OmegaChannelIncidentNotificationListOptions;
  channelIncidentNotificationsResponse: ClientTypes.OmegaChannelIncidentNotificationsResponse;
  channelPage: ClientTypes.OmegaChannelPage;
  channelWebhookProbeMetadata: ClientTypes.OmegaChannelWebhookProbeMetadata;
  channelWebhookProbePayload: ClientTypes.OmegaChannelWebhookProbePayload;
  channelWebhookProbeEvent: ClientTypes.OmegaChannelWebhookProbeEvent;
  channelTestSubscriptionResponse: ClientTypes.OmegaChannelTestSubscriptionResponse;
  connectorSyncMode: ClientTypes.OmegaConnectorSyncMode;
  connectorDataSyncMode: ClientTypes.OmegaConnectorDataSyncMode;
  connectorSyncScheduleCadence: ClientTypes.OmegaConnectorSyncScheduleCadence;
  connectorSyncScheduleStatus: ClientTypes.OmegaConnectorSyncScheduleStatus;
  connectorSyncScheduleRunStatus: ClientTypes.OmegaConnectorSyncScheduleRunStatus;
  connectorSyncScheduleRun: ClientTypes.OmegaConnectorSyncScheduleRun;
  connectorSyncSchedule: ClientTypes.OmegaConnectorSyncSchedule;
  connectorSyncScheduleCreateRequest: ClientTypes.OmegaConnectorSyncScheduleCreateRequest;
  connectorSyncScheduleUpdateRequest: ClientTypes.OmegaConnectorSyncScheduleUpdateRequest;
  connectorSyncScheduleFireRequest: ClientTypes.OmegaConnectorSyncScheduleFireRequest;
  connectorSyncScheduleResponse: ClientTypes.OmegaConnectorSyncScheduleResponse;
  connectorSyncScheduleDeleteResponse: ClientTypes.OmegaConnectorSyncScheduleDeleteResponse;
  connectorSyncSchedulesResponse: ClientTypes.OmegaConnectorSyncSchedulesResponse;
  connectorSyncScheduleRunsResponse: ClientTypes.OmegaConnectorSyncScheduleRunsResponse;
  connectorSyncScheduleFireResponse: ClientTypes.OmegaConnectorSyncScheduleFireResponse;
};

describe("@omega/managed-client root surface", () => {
  it("exports the client's values and nothing from the authoring API", () => {
    expect(Object.keys(managed).sort()).toEqual(
      [
        "OMEGA_AUTH_REFRESH_ERROR_CODES",
        "OMEGA_CLIENT_SURFACES",
        "OMEGA_MANAGED_RUNS_CHANNEL_ID",
        "OMEGA_MANAGED_RUN_EVENT_TYPES",
        "OMEGA_MANAGED_TASK_EVENTS_CHANNEL_ID",
        "OMEGA_MANAGED_TASK_EVENT_TYPES",
        "OMEGA_TEAM_STOP_REPLY_REFUSAL_CODES",
        "OmegaApiError",
        "OmegaClient",
        "OmegaResponseValidationError",
        "buildOmegaRoutingHeaders",
        "isOmegaApiError",
        "isTokenFamilyRevokedError",
        "parseOmegaBillingBundleStatus",
        "parseOmegaBundlePlanTier",
        "parseOmegaModelTierBadge",
        "readAuthRefreshFailure",
        "readTeamStopReplyRefusal"
      ].sort()
    );
    expect(typeof managed.OmegaClient).toBe("function");
    const error = new managed.OmegaApiError(503, "down", { error: "unavailable" }, "GET", "/v1/runs");
    expect(error).toBeInstanceOf(Error);
    expect(managed.isOmegaApiError(error)).toBe(true);
  });

  it("re-exports the managed channel, connector webhook, and sync-schedule type surface", () => {
    expectTypeOf<PublicManagedClientTypeSurface>().toEqualTypeOf<DirectManagedClientTypeSurface>();
    expectTypeOf<PublicTypes.OmegaCredentialsResource>().toEqualTypeOf<ClientTypes.OmegaCredentialsResource>();
    expectTypeOf<PublicTypes.OmegaWorkspaceCredential>().toEqualTypeOf<ClientTypes.OmegaWorkspaceCredential>();
    expectTypeOf<PublicTypes.OmegaWorkspaceCredentialBinding>().toEqualTypeOf<ClientTypes.OmegaWorkspaceCredentialBinding>();
    expectTypeOf<PublicTypes.OmegaWorkspaceCredentialCreateRequest>().toEqualTypeOf<
      ClientTypes.OmegaWorkspaceCredentialCreateRequest
    >();
    expectTypeOf<PublicTypes.OmegaWorkspaceCredentialRotateRequest>().toEqualTypeOf<
      ClientTypes.OmegaWorkspaceCredentialRotateRequest
    >();
    expectTypeOf<Extract<PublicTypes.OmegaChannelDeliverySloQuery, { readonly window: "custom" }>>().toEqualTypeOf<
      Extract<ClientTypes.OmegaChannelDeliverySloQuery, { readonly window: "custom" }>
    >();
    expectTypeOf<PublicTypes.OmegaChannelDeliverySloWindow["preset"]>().toEqualTypeOf<
      ClientTypes.OmegaChannelDeliverySloWindow["preset"]
    >();
  });
});
