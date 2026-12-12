import type { z } from "zod";
import type { Logger } from "pino";
import type { ProviderSnapshotManager } from "./provider-snapshot-manager.js";
import type { AgentManager, ManagedAgent } from "./agent-manager.js";
import type { AgentStorage, StoredAgentRecord } from "./agent-storage.js";
import type {
  AgentPersistenceHandle,
  AgentProvider,
  ImportableProviderSession,
} from "./agent-sdk-types.js";
import { ensureAgentLoaded, type AgentLoaderManager } from "./agent-loading.js";
import { unarchiveAgentState } from "./agent-prompt.js";
import { toRecentProviderSessionDescriptorPayload } from "./agent-projections.js";
import type { WorkspaceProvisioningService } from "../session/workspace-provisioning/workspace-provisioning-service.js";
import type { PersistedWorkspaceRecord } from "../workspace-registry.js";
import type {
  FetchRecentProviderSessionsRequestMessage,
  ImportAgentRequestMessageSchema,
  RecentProviderSessionDescriptorPayload,
} from "@getpaseo/protocol/messages";
import { getParentAgentIdFromLabels, PARENT_AGENT_ID_LABEL } from "@getpaseo/protocol/agent-labels";
import { createRealpathAwarePathMatcher } from "../../utils/path.js";

type ImportAgentRequestMessage = z.infer<typeof ImportAgentRequestMessageSchema>;

const METADATA_GENERATION_PROMPT_PREFIX =
  "Generate metadata for a coding agent based on the user prompt.";
const IMPORT_SESSION_SEARCH_SCAN_LIMIT = 500;
export type ImportSessionAgentManager = AgentLoaderManager &
  Partial<Pick<AgentManager, "validateClaudeSelection">> &
  Pick<
    AgentManager,
    | "archiveSnapshot"
    | "closeAgent"
    | "getTimeline"
    | "hasStoredHistory"
    | "importProviderSession"
    | "notifyAgentState"
    | "reconcileProviderHistory"
    | "unarchiveSnapshot"
  >;

const providerSessionImportMutations = new WeakMap<
  ImportSessionAgentManager,
  Map<string, Promise<unknown>>
>();

export interface NormalizedImportAgentRequest {
  sharedClaude?: boolean;
  provider: AgentProvider;
  providerHandleId: string;
  cwd?: string;
  workspaceId?: string;
  newWorkspace?: boolean;
  labels?: Record<string, string>;
  requestId: string;
}

export class ImportSessionsRequestError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ImportSessionsRequestError";
  }
}

export interface ListImportableProviderSessionsInput {
  request: FetchRecentProviderSessionsRequestMessage;
  agentManager: Pick<AgentManager, "listAgents" | "listImportableSessions">;
  agentStorage: Pick<AgentStorage, "listAll">;
  providerSnapshotManager: Pick<ProviderSnapshotManager, "getProviderLabel">;
}

export interface ListImportableProviderSessionsResult {
  entries: RecentProviderSessionDescriptorPayload[];
  filteredAlreadyImportedCount: number;
  providerErrors: Array<{ provider: string; message: string }>;
}

export interface ImportProviderSessionInput {
  request: NormalizedImportAgentRequest;
  workspaceProvisioning: Pick<WorkspaceProvisioningService, "runInImportWorkspace">;
  agentManager: ImportSessionAgentManager;
  agentStorage: AgentStorage;
  logger: Logger;
}

export interface ImportProviderSessionResult {
  snapshot: ManagedAgent;
  timelineSize: number;
  createdWorkspace: PersistedWorkspaceRecord | null;
}

interface ImportedProviderSession {
  snapshot: ManagedAgent;
  timelineSize: number;
}

// COMPAT(import-agent-request-v1): accept legacy {provider, sessionId} shape
// alongside the new {providerId, providerHandleId} shape. Old clients
// (< target daemon floor) send the legacy fields. Drop the fallbacks and the
// .optional() in messages.ts when the supported client floor is >= the daemon
// version that ships the new shape (target: 2026-11-08).
export function normalizeImportAgentRequest(
  msg: ImportAgentRequestMessage,
): NormalizedImportAgentRequest | { error: string } {
  const provider = msg.providerId ?? msg.provider;
  const providerHandleId = msg.providerHandleId ?? msg.sessionId;
  if (!provider || !providerHandleId) {
    return { error: "Import requires providerId and providerHandleId" };
  }
  if (msg.sharedClaude && provider !== "claude")
    return { error: "Session sharing requires Claude Code" };
  if (msg.workspaceId && msg.newWorkspace) {
    return { error: "Import targets either workspaceId or a new workspace, not both" };
  }
  return {
    provider: provider as AgentProvider,
    providerHandleId,
    ...(msg.sharedClaude ? { sharedClaude: true } : {}),
    cwd: msg.cwd,
    workspaceId: msg.workspaceId,
    newWorkspace: msg.newWorkspace,
    labels: msg.labels,
    requestId: msg.requestId,
  };
}

export async function listImportableProviderSessions(
  input: ListImportableProviderSessionsInput,
): Promise<ListImportableProviderSessionsResult> {
  const { request, agentManager, agentStorage, providerSnapshotManager } = input;
  const limit = request.limit ?? 20;
  const sinceTimestamp = parseRecentProviderSessionsSince(request.since);
  const providers = request.sharedClaude ? ["claude"] : request.providers;
  const providerFilter = providers ? new Set(providers) : undefined;
  const importedSessions = await collectImportedProviderSessions(
    agentManager,
    agentStorage,
    providerFilter,
    request.sharedClaude,
  );
  const importedHandles = importedSessions.handles;
  const query = normalizeImportSessionQuery(request.query);
  const matchesRequestCwd = request.cwd ? createRealpathAwarePathMatcher(request.cwd) : null;
  let filteredAlreadyImportedCount = 0;
  function includeSession(provider: AgentProvider, session: ImportableProviderSession) {
    if (matchesRequestCwd && !matchesRequestCwd(session.cwd)) return false;
    if (sinceTimestamp !== null && session.lastActivityAt.getTime() < sinceTimestamp) return false;
    if (isMetadataGenerationSession(session)) return false;
    if (importedHandles.has(toProviderSessionHandleKey(provider, session.providerHandleId))) {
      filteredAlreadyImportedCount += 1;
      return false;
    }
    return true;
  }

  const listing = await agentManager.listImportableSessions({
    ...(request.sharedClaude
      ? {
          sharedClaude: true,
          limit,
          includeSession: (session) => includeSession("claude", session),
        }
      : {
          limit: query ? IMPORT_SESSION_SEARCH_SCAN_LIMIT : limit + importedSessions.count,
          ...(query ? { scanLimit: IMPORT_SESSION_SEARCH_SCAN_LIMIT } : {}),
        }),
    ...(query ? { query } : {}),
    providerFilter,
    cwd: request.cwd,
  });
  const candidates = listing.sessions.filter((session) =>
    includeSession(session.provider, session),
  );

  const entries = candidates
    .sort((a, b) => b.lastActivityAt.getTime() - a.lastActivityAt.getTime())
    .slice(0, limit)
    .map((descriptor) =>
      toRecentProviderSessionDescriptorPayload(
        request.sharedClaude
          ? { ...descriptor, firstPromptPreview: null, lastPromptPreview: null }
          : descriptor,
        {
          providerLabel: providerSnapshotManager.getProviderLabel(descriptor.provider),
        },
      ),
    );

  return {
    entries,
    filteredAlreadyImportedCount,
    providerErrors: listing.providerErrors,
  };
}

function normalizeImportSessionQuery(query: string | undefined): string | null {
  const normalized = query?.trim().toLowerCase();
  return normalized ? normalized : null;
}

export async function importProviderSession(
  input: ImportProviderSessionInput,
): Promise<ImportProviderSessionResult> {
  const cwd = input.request.cwd;
  if (!cwd) {
    throw new Error("Import requires cwd from the selected provider session");
  }
  const key = await resolveProviderSessionImportMutationKey(input);
  return serializeProviderSessionImport(input.agentManager, key, async () => {
    if (input.request.sharedClaude) {
      const records = await input.agentStorage.listByProviderSession(
        input.request.provider,
        input.request.providerHandleId,
        { includePreviousSessions: true },
      );
      const existing = records.find(
        (record) =>
          !record.archivedAt &&
          !record.internal &&
          !record.background &&
          record.persistence?.sessionId === input.request.providerHandleId,
      );
      if (existing && createRealpathAwarePathMatcher(cwd)(existing.cwd)) {
        const snapshot = await ensureAgentLoaded(existing.id, input);
        return {
          snapshot,
          timelineSize: (await input.agentManager.getTimeline(snapshot.id)).length,
          createdWorkspace: null,
        };
      }
      if (records.length) throw new Error("This Claude session is no longer available.");
      if (input.request.provider !== "claude" || !input.agentManager.validateClaudeSelection)
        throw new Error("Claude sharing is unavailable.");
      await input.agentManager.validateClaudeSelection(input.request.providerHandleId, cwd);
    }
    const placement = await input.workspaceProvisioning.runInImportWorkspace(
      {
        cwd,
        requestedWorkspaceId: input.request.workspaceId,
        newWorkspace: input.request.newWorkspace,
      },
      (workspace) => importProviderSessionNow(input, cwd, workspace.workspaceId),
    );
    return { ...placement.value, createdWorkspace: placement.createdWorkspace };
  });
}

async function importProviderSessionNow(
  input: ImportProviderSessionInput,
  cwd: string,
  workspaceId: string,
): Promise<ImportedProviderSession> {
  const { provider, providerHandleId, labels } = input.request;

  const currentRecords = await input.agentStorage.listByProviderSession(provider, providerHandleId);
  const allMatchingRecords = await input.agentStorage.listByProviderSession(
    provider,
    providerHandleId,
    { includePreviousSessions: true },
  );
  const activeRecord = allMatchingRecords.find((record) => !record.archivedAt);
  if (activeRecord) {
    throw new Error(`Provider session is already imported: ${providerHandleId}`);
  }
  if (input.request.sharedClaude && allMatchingRecords.length)
    throw new Error("This Claude session is no longer available.");
  const archivedRecord = currentRecords.find((record) => record.archivedAt);
  if (archivedRecord?.persistence && archivedRecord.archivedAt) {
    if (!createRealpathAwarePathMatcher(cwd)(archivedRecord.cwd)) {
      throw new Error(`Provider session cwd does not match import cwd: ${providerHandleId}`);
    }
    const requestedParentAgentId = getParentAgentIdFromLabels(input.request.labels);
    const labelPatch: Record<string, string | null> = { ...input.request.labels };
    if (
      Object.hasOwn(archivedRecord.labels, PARENT_AGENT_ID_LABEL) ||
      Object.hasOwn(input.request.labels ?? {}, PARENT_AGENT_ID_LABEL)
    ) {
      labelPatch[PARENT_AGENT_ID_LABEL] = requestedParentAgentId;
    }
    // Capture whether Paseo already owns a timeline before loading; when true,
    // ensureAgentLoaded keeps that history without reading the provider, so
    // reconcileProviderHistory appends any turns added externally on disk.
    const historyPresent = await input.agentManager.hasStoredHistory(archivedRecord.id);
    await unarchiveAgentState(input.agentStorage, input.agentManager, archivedRecord.id, {
      workspaceId,
      labels: Object.keys(labelPatch).length > 0 ? labelPatch : undefined,
    });
    try {
      const snapshot = await ensureAgentLoaded(archivedRecord.id, {
        agentManager: input.agentManager,
        agentStorage: input.agentStorage,
        logger: input.logger,
      });
      if (historyPresent) {
        await input.agentManager.reconcileProviderHistory(archivedRecord.id);
      }
      return {
        snapshot: input.agentManager.getAgent(archivedRecord.id) ?? snapshot,
        timelineSize: (await input.agentManager.getTimeline(snapshot.id)).length,
      };
    } catch (error) {
      await rollbackArchivedImport(input, archivedRecord, archivedRecord.archivedAt);
      throw error;
    }
  }

  const snapshot = await input.agentManager.importProviderSession({
    ...(input.request.sharedClaude ? { sharedClaude: true } : {}),
    provider,
    providerHandleId,
    cwd,
    workspaceId,
    labels,
  });
  await unarchiveAgentState(input.agentStorage, input.agentManager, snapshot.id);

  return {
    snapshot,
    timelineSize: (await input.agentManager.getTimeline(snapshot.id)).length,
  };
}

async function serializeProviderSessionImport<T>(
  agentManager: ImportSessionAgentManager,
  key: string,
  operation: () => Promise<T>,
): Promise<T> {
  let mutations = providerSessionImportMutations.get(agentManager);
  if (!mutations) {
    mutations = new Map();
    providerSessionImportMutations.set(agentManager, mutations);
  }

  const previous = mutations.get(key) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(operation);
  mutations.set(key, next);
  try {
    return await next;
  } finally {
    if (mutations.get(key) === next) {
      mutations.delete(key);
    }
  }
}

async function resolveProviderSessionImportMutationKey(
  input: ImportProviderSessionInput,
): Promise<string> {
  const matchingRecord = (
    await input.agentStorage.listByProviderSession(
      input.request.provider,
      input.request.providerHandleId,
      { includePreviousSessions: true },
    )
  ).at(0);
  return matchingRecord
    ? `agent\0${matchingRecord.id}`
    : `handle\0${toProviderSessionHandleKey(
        input.request.provider,
        input.request.providerHandleId,
      )}`;
}

async function rollbackArchivedImport(
  input: ImportProviderSessionInput,
  archivedRecord: StoredAgentRecord,
  archivedAt: string,
): Promise<void> {
  try {
    if (input.agentManager.getAgent(archivedRecord.id)) {
      await input.agentManager.closeAgent(archivedRecord.id);
    }
    await input.agentManager.archiveSnapshot(archivedRecord.id, archivedAt);
  } catch (error) {
    input.logger.error(
      { err: error, agentId: archivedRecord.id },
      "Failed to re-archive provider session after import failure",
    );
  }

  try {
    await input.agentStorage.upsert(archivedRecord);
  } catch (error) {
    input.logger.error(
      { err: error, agentId: archivedRecord.id },
      "Failed to restore archived agent record after import failure",
    );
  }
}

function parseRecentProviderSessionsSince(since: string | undefined): number | null {
  if (!since) {
    return null;
  }
  const timestamp = Date.parse(since);
  if (Number.isNaN(timestamp)) {
    throw new ImportSessionsRequestError("invalid_since", "Invalid recent provider sessions since");
  }
  return timestamp;
}

async function collectImportedProviderSessions(
  agentManager: Pick<AgentManager, "listAgents">,
  agentStorage: Pick<AgentStorage, "listAll">,
  providerFilter: Set<string> | undefined,
  hideArchived = false,
): Promise<{ handles: Set<string>; count: number }> {
  const handles = new Set<string>();
  const sessions = new Set<string>();
  // Keep active sessions deduplicated while allowing archived foreground agents
  // to be restored through the import picker. Archived background/internal agents
  // remain excluded so hidden plugin or internal sessions never leak into import results.
  const records = await agentStorage.listAll();
  const storedRecordsById = new Map(records.map((record) => [record.id, record]));

  const collect = (
    provider: AgentProvider | StoredAgentRecord["provider"] | string,
    persistence: AgentPersistenceHandle | null | undefined,
  ) => {
    if (!persistence || (providerFilter && !providerFilter.has(provider))) return;
    sessions.add(toProviderSessionHandleKey(provider, persistence.sessionId));
    collectProviderSessionHandleKeys(handles, provider, persistence);
  };

  for (const agent of agentManager.listAgents()) {
    const storedRecord = storedRecordsById.get(agent.id);
    if (
      !hideArchived &&
      storedRecord?.archivedAt &&
      !storedRecord.background &&
      !storedRecord.internal &&
      !agent.background &&
      !agent.internal
    ) {
      continue;
    }
    collect(agent.provider, agent.persistence);
  }

  for (const record of records) {
    if (!hideArchived && record.archivedAt && !record.background && !record.internal) {
      continue;
    }
    collect(record.provider, record.persistence);
    for (const previous of record.previousSessions ?? []) {
      collect(previous.provider, previous);
    }
  }

  return { handles, count: sessions.size };
}

function toProviderSessionHandleKey(provider: string, providerHandleId: string): string {
  return `${provider}\0${providerHandleId}`;
}

export function isMetadataGenerationSession(input: { firstPromptPreview: string | null }): boolean {
  return (
    input.firstPromptPreview?.trimStart().startsWith(METADATA_GENERATION_PROMPT_PREFIX) ?? false
  );
}

function collectProviderSessionHandleKeys(
  target: Set<string>,
  provider: AgentProvider | StoredAgentRecord["provider"] | string,
  persistence: AgentPersistenceHandle | null | undefined,
): void {
  if (!persistence) {
    return;
  }

  target.add(toProviderSessionHandleKey(provider, persistence.sessionId));
  if (persistence.nativeHandle) {
    target.add(toProviderSessionHandleKey(provider, persistence.nativeHandle));
  }
}
