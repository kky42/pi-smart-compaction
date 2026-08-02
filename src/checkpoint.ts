import type { AgentMessage, ThinkingLevel } from "@earendil-works/pi-agent-core";
import {
  sessionEntryToContextMessages,
  type CompactionResult,
  type CustomEntry,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { buildCompactionSummaryMessage, type SummaryBoundary } from "./preparation.ts";
import {
  isRemoteCompactionData,
  type RemoteCompactionData,
  type RemoteModelIdentity,
} from "./remote-compaction.ts";

export const SHADOW_ENTRY_TYPE = "pi-smart-compaction-shadow";
export const REMOTE_ENTRY_TYPE = "pi-smart-compaction-remote";

export interface ShadowCheckpoint extends CompactionResult {
  sourceLeafId: string | null;
  coverageThroughEntryId: string;
  localModel: {
    provider: string;
    model: string;
    reasoningEffort: ThinkingLevel;
  };
  remote?: RemoteCompactionData;
}

export interface RemoteCompactionAttachment extends RemoteCompactionData {
  compactionEntryId: string;
  coverageThroughEntryId: string;
}

export interface LocatedShadow {
  entry: CustomEntry<ShadowCheckpoint>;
  checkpoint: ShadowCheckpoint;
  index: number;
}

export interface LocatedRemoteCheckpoint {
  checkpointId: string;
  checkpointIndex: number;
  coverageIndex: number;
  coverageThroughEntryId: string;
  data: RemoteCompactionData;
  identity: RemoteModelIdentity;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validCompactionResult(value: unknown): value is CompactionResult {
  if (!isRecord(value)) return false;
  return (
    typeof value.summary === "string" && value.summary.trim().length > 0 &&
    typeof value.firstKeptEntryId === "string" && value.firstKeptEntryId.length > 0 &&
    typeof value.tokensBefore === "number" && Number.isFinite(value.tokensBefore)
  );
}

export function isShadowCheckpoint(value: unknown): value is ShadowCheckpoint {
  if (!validCompactionResult(value) || !isRecord(value)) return false;
  if (typeof value.coverageThroughEntryId !== "string") return false;
  if (!(typeof value.sourceLeafId === "string" || value.sourceLeafId === null)) return false;
  if (!isRecord(value.localModel)) return false;
  if (
    typeof value.localModel.provider !== "string" ||
    typeof value.localModel.model !== "string" ||
    typeof value.localModel.reasoningEffort !== "string"
  ) return false;
  return value.remote === undefined || isRemoteCompactionData(value.remote);
}

export function isRemoteAttachment(value: unknown): value is RemoteCompactionAttachment {
  return (
    isRemoteCompactionData(value) &&
    isRecord(value) &&
    typeof value.compactionEntryId === "string" &&
    typeof value.coverageThroughEntryId === "string"
  );
}

function latestFormalIndex(branch: SessionEntry[]): number {
  for (let index = branch.length - 1; index >= 0; index--) {
    if (branch[index].type === "compaction") return index;
  }
  return -1;
}

export function findValidShadow(branch: SessionEntry[]): LocatedShadow | undefined {
  const formalIndex = latestFormalIndex(branch);
  for (let index = branch.length - 1; index > formalIndex; index--) {
    const entry = branch[index];
    if (entry.type !== "custom" || entry.customType !== SHADOW_ENTRY_TYPE) continue;
    if (!isShadowCheckpoint(entry.data)) continue;
    const checkpoint = entry.data;
    const coverageIndex = branch.findIndex((candidate) => candidate.id === checkpoint.coverageThroughEntryId);
    const firstKeptIndex = branch.findIndex((candidate) => candidate.id === checkpoint.firstKeptEntryId);
    if (coverageIndex < 0 || coverageIndex >= index) continue;
    if (firstKeptIndex < 0 || firstKeptIndex >= index) continue;
    return {
      entry: entry as CustomEntry<ShadowCheckpoint>,
      checkpoint,
      index,
    };
  }
  return undefined;
}

export function shadowBoundary(shadow: LocatedShadow): SummaryBoundary {
  return {
    summary: shadow.checkpoint.summary,
    firstKeptEntryId: shadow.checkpoint.firstKeptEntryId,
    details: shadow.checkpoint.details,
    entryIndex: shadow.index,
  };
}

function entryMessages(entry: SessionEntry): AgentMessage[] {
  if (entry.type === "compaction") return [];
  return sessionEntryToContextMessages(entry);
}

export function buildEffectiveLocalMessages(
  branch: SessionEntry[],
  shadow: LocatedShadow,
): AgentMessage[] {
  const firstKeptIndex = branch.findIndex(
    (entry) => entry.id === shadow.checkpoint.firstKeptEntryId,
  );
  if (firstKeptIndex < 0) return [];
  const retained = branch
    .slice(firstKeptIndex, shadow.index)
    .flatMap(entryMessages);
  const tail = branch.slice(shadow.index + 1).flatMap(entryMessages);
  return [buildCompactionSummaryMessage(shadow.checkpoint), ...retained, ...tail];
}

function remoteIdentity(data: RemoteCompactionData): RemoteModelIdentity {
  return {
    provider: data.provider,
    api: data.api,
    model: data.model,
    ...(data.baseUrl ? { baseUrl: data.baseUrl } : {}),
  };
}

export function findActiveRemoteCheckpoint(branch: SessionEntry[]): LocatedRemoteCheckpoint | undefined {
  const shadow = findValidShadow(branch);
  if (shadow) {
    if (!shadow.checkpoint.remote) return undefined;
    const coverageIndex = branch.findIndex(
      (entry) => entry.id === shadow.checkpoint.coverageThroughEntryId,
    );
    if (coverageIndex < 0) return undefined;
    return {
      checkpointId: shadow.entry.id,
      checkpointIndex: shadow.index,
      coverageIndex,
      coverageThroughEntryId: shadow.checkpoint.coverageThroughEntryId,
      data: shadow.checkpoint.remote,
      identity: remoteIdentity(shadow.checkpoint.remote),
    };
  }

  const formalIndex = latestFormalIndex(branch);
  if (formalIndex < 0) return undefined;
  const formal = branch[formalIndex];
  for (let index = branch.length - 1; index > formalIndex; index--) {
    const entry = branch[index];
    if (entry.type !== "custom" || entry.customType !== REMOTE_ENTRY_TYPE) continue;
    if (!isRemoteAttachment(entry.data)) continue;
    const attachment = entry.data;
    if (attachment.compactionEntryId !== formal.id) continue;
    const coverageIndex = branch.findIndex(
      (candidate) => candidate.id === attachment.coverageThroughEntryId,
    );
    if (coverageIndex < 0 || coverageIndex > formalIndex) return undefined;
    return {
      checkpointId: entry.id,
      checkpointIndex: index,
      coverageIndex,
      coverageThroughEntryId: attachment.coverageThroughEntryId,
      data: attachment,
      identity: remoteIdentity(attachment),
    };
  }
  return undefined;
}

export function messagesAfterCoverage(
  branch: SessionEntry[],
  remote: LocatedRemoteCheckpoint,
): AgentMessage[] {
  return branch.slice(remote.coverageIndex + 1).flatMap(entryMessages);
}

export function hasForeignAssistantTurn(
  messages: AgentMessage[],
  identity: RemoteModelIdentity,
): boolean {
  return messages.some((message) =>
    message.role === "assistant" &&
    (
      message.provider !== identity.provider ||
      message.api !== identity.api ||
      message.model !== identity.model
    ),
  );
}
