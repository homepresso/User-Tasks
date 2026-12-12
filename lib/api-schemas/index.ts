import type { EndpointDef } from './registry'
import { agentEndpoints } from './agents'
import { appEndpoints } from './apps'
import { apiKeyEndpoints } from './api-keys'
import { configEndpoints } from './config'
import { dataTableEndpoints } from './data-tables'
import { decisionTableEndpoints } from './decision-tables'
import { directorySyncEndpoints } from './directory-sync'
import { emailTemplateEndpoints } from './email-templates'
import { eventEndpoints } from './events'
import { fileEndpoints } from './files'
import { formEndpoints } from './forms'
import { formWizardEndpoints } from './form-wizard'
import { anonymousFormEndpoints } from './anonymous-forms'
import { formControlEndpoints } from './form-controls'
import { githubSyncEndpoints } from './github-sync'
import { governanceEndpoints } from './governance'
import { identityEndpoints } from './identity'
import { orgEndpoints, projectEndpoints } from './org'
import { homeEndpoints } from './home'
import { integrationEndpoints } from './integrations'
import { jobEndpoints } from './jobs'
import { logDestinationEndpoints } from './log-destinations'
import { gatewayEndpoints } from './gateways'
import { packageEndpoints } from './packages'
import { reportEndpoints } from './reports'
import { retentionEndpoints } from './retention-policies'
import { taskEndpoints } from './tasks'
import { tagEndpoints } from './tags'
import { delegationEndpoints } from './delegations'
import { taskAttachmentEndpoints } from './task-attachments'
import { taskFollowEndpoints } from './task-follows'
import { taskReadEndpoints } from './task-reads'
import { taskViewerEndpoints } from './task-viewers'
import { taskSubtaskEndpoints } from './task-subtasks'
import { timelineEndpoints } from './timeline'
import { workflowActivityEndpoints } from './workflow-activities'
import { webhookEndpoints } from './webhooks'
import { workflowEndpoints } from './workflows'
import { workspaceThemeEndpoints } from './workspace-theme'
import { workspaceAddressEndpoints, workspaceEmbeddingEndpoints } from './workspace-address'
import { taskCompletionEndpoints } from './task-completion'
import { formSignInPageEndpoints } from './form-sign-in-page'
import { workspaceSsoEndpoints } from './workspace-sso'
import { workspaceDomainsEndpoints } from './workspace-domains'
import { documentOcrEndpoints } from './document-ocr'
import { querySettingsEndpoints } from './query-settings'
import { instanceAdminEndpoints } from './instance-admin'
import { instanceEndpoints } from './instance'
import { extensionEndpoints } from './extensions'
import { licenceEndpoints } from './licence'
import { importerEndpoints } from './importers'

/** Every /api/v1 endpoint, in documentation order. */
export const API_ENDPOINTS: readonly EndpointDef[] = [
  ...identityEndpoints,
  ...homeEndpoints,
  ...workflowEndpoints,
  ...taskEndpoints,
  ...taskAttachmentEndpoints,
  ...taskFollowEndpoints,
  ...taskReadEndpoints,
  ...taskViewerEndpoints,
  ...taskSubtaskEndpoints,
  ...delegationEndpoints,
  ...timelineEndpoints,
  ...agentEndpoints,
  ...decisionTableEndpoints,
  ...dataTableEndpoints,
  ...integrationEndpoints,
  ...emailTemplateEndpoints,
  ...formEndpoints,
  ...formWizardEndpoints,
  ...anonymousFormEndpoints,
  ...formControlEndpoints,
  ...fileEndpoints,
  ...workflowActivityEndpoints,
  ...reportEndpoints,
  ...appEndpoints,
  ...tagEndpoints,
  ...retentionEndpoints,
  ...governanceEndpoints,
  ...orgEndpoints,
  ...projectEndpoints,
  ...workspaceThemeEndpoints,
  ...workspaceAddressEndpoints,
  ...workspaceEmbeddingEndpoints,
  ...taskCompletionEndpoints,
  ...formSignInPageEndpoints,
  ...workspaceSsoEndpoints,
  ...workspaceDomainsEndpoints,
  ...documentOcrEndpoints,
  ...querySettingsEndpoints,
  ...apiKeyEndpoints,
  ...webhookEndpoints,
  ...githubSyncEndpoints,
  ...directorySyncEndpoints,
  ...configEndpoints,
  ...packageEndpoints,
  ...extensionEndpoints,
  ...importerEndpoints,
  ...jobEndpoints,
  ...eventEndpoints,
  ...logDestinationEndpoints,
  ...gatewayEndpoints,
  ...instanceAdminEndpoints,
  ...instanceEndpoints,
  ...licenceEndpoints,
]
