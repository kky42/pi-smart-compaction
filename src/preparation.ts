import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Usage } from "@earendil-works/pi-ai";
import {
  buildSessionContext,
  calculateContextTokens,
  estimateTokens,
  findCutPoint,
  findTurnStartIndex,
  sessionEntryToContextMessages,
  type CompactionResult,
  type FileOperations,
  type SessionEntry,
  type SessionBeforeCompactEvent,
} from "@earendil-works/pi-coding-agent";

export type CompactionPreparation = SessionBeforeCompactEvent["preparation"];

export interface SummaryBoundary {
  summary: string;
  firstKeptEntryId: string;
  details?: unknown;
  entryIndex: number;
}

function validAssistantUsage(message: AgentMessage): Usage | undefined {
  if (message.role !== "assistant") return undefined;
  if (message.stopReason === "aborted" || message.stopReason === "error") return undefined;
  return calculateContextTokens(message.usage) > 0 ? message.usage : undefined;
}

export function estimateContextTokens(messages: AgentMessage[]): number {
  let usageBoundary = 0;
  for (let index = messages.length - 1; index >= 0; index--) {
    if (messages[index].role === "compactionSummary") {
      usageBoundary = index + 1;
      break;
    }
  }
  for (let index = messages.length - 1; index >= usageBoundary; index--) {
    const usage = validAssistantUsage(messages[index]);
    if (!usage) continue;
    let total = calculateContextTokens(usage);
    for (let trailing = index + 1; trailing < messages.length; trailing++) {
      total += estimateTokens(messages[trailing]);
    }
    return total;
  }
  return messages.reduce((total, message) => total + estimateTokens(message), 0);
}

function createFileOperations(details?: unknown): FileOperations {
  const fileOps: FileOperations = {
    read: new Set<string>(),
    written: new Set<string>(),
    edited: new Set<string>(),
  };
  if (!details || typeof details !== "object" || Array.isArray(details)) return fileOps;
  const record = details as Record<string, unknown>;
  if (Array.isArray(record.readFiles)) {
    for (const path of record.readFiles) if (typeof path === "string") fileOps.read.add(path);
  }
  if (Array.isArray(record.modifiedFiles)) {
    for (const path of record.modifiedFiles) if (typeof path === "string") fileOps.edited.add(path);
  }
  return fileOps;
}

function addFileOperations(message: AgentMessage, fileOps: FileOperations): void {
  if (message.role !== "assistant") return;
  for (const part of message.content) {
    if (part.type !== "toolCall") continue;
    const path = part.arguments?.path;
    if (typeof path !== "string" || !path) continue;
    if (part.name === "read") fileOps.read.add(path);
    if (part.name === "write") fileOps.written.add(path);
    if (part.name === "edit") fileOps.edited.add(path);
  }
}

function entryMessage(entry: SessionEntry): AgentMessage | undefined {
  if (entry.type === "compaction") return undefined;
  return sessionEntryToContextMessages(entry)[0];
}

function trailingToolResultFallback(
  entries: SessionEntry[],
  startIndex: number,
): { firstKeptEntryIndex: number; turnStartIndex: number; isSplitTurn: boolean } | undefined {
  let index = entries.length - 1;
  let sawToolResult = false;
  while (index >= startIndex) {
    const messages = sessionEntryToContextMessages(entries[index]);
    if (messages.length === 0) {
      index--;
      continue;
    }
    if (messages.every((message) => message.role === "toolResult")) {
      sawToolResult = true;
      index--;
      continue;
    }
    if (!sawToolResult) return undefined;
    const assistantWithToolCall = messages.some((message) =>
      message.role === "assistant" && message.content.some((part) => part.type === "toolCall"),
    );
    if (!assistantWithToolCall) return undefined;
    const turnStartIndex = findTurnStartIndex(entries, index, startIndex);
    if (turnStartIndex < 0) {
      if (index === startIndex) return undefined;
      return { firstKeptEntryIndex: index, turnStartIndex: -1, isSplitTurn: false };
    }
    if (turnStartIndex === index) return undefined;
    return { firstKeptEntryIndex: index, turnStartIndex, isSplitTurn: true };
  }
  return undefined;
}

export function latestFormalBoundary(entries: SessionEntry[]): SummaryBoundary | undefined {
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index];
    if (entry.type !== "compaction") continue;
    return {
      summary: entry.summary,
      firstKeptEntryId: entry.firstKeptEntryId,
      details: entry.details,
      entryIndex: index,
    };
  }
  return undefined;
}

export function prepareMidTurnCompaction(params: {
  entries: SessionEntry[];
  settings: CompactionPreparation["settings"];
  effectiveMessages: AgentMessage[];
  previousBoundary?: SummaryBoundary;
}): CompactionPreparation | undefined {
  const { entries, settings, effectiveMessages } = params;
  if (entries.length === 0) return undefined;

  const boundary = params.previousBoundary ?? latestFormalBoundary(entries);
  let boundaryStart = 0;
  if (boundary) {
    const firstKeptIndex = entries.findIndex((entry) => entry.id === boundary.firstKeptEntryId);
    boundaryStart = firstKeptIndex >= 0 ? firstKeptIndex : boundary.entryIndex + 1;
  }

  let cutPoint = findCutPoint(entries, boundaryStart, entries.length, settings.keepRecentTokens);
  if (cutPoint.firstKeptEntryIndex === boundaryStart) {
    cutPoint = trailingToolResultFallback(entries, boundaryStart) ?? cutPoint;
  }
  const firstKeptEntry = entries[cutPoint.firstKeptEntryIndex];
  if (!firstKeptEntry?.id) return undefined;

  const historyEnd = cutPoint.isSplitTurn
    ? cutPoint.turnStartIndex
    : cutPoint.firstKeptEntryIndex;
  const messagesToSummarize: AgentMessage[] = [];
  for (let index = boundaryStart; index < historyEnd; index++) {
    const message = entryMessage(entries[index]);
    if (message) messagesToSummarize.push(message);
  }

  const turnPrefixMessages: AgentMessage[] = [];
  if (cutPoint.isSplitTurn) {
    for (let index = cutPoint.turnStartIndex; index < cutPoint.firstKeptEntryIndex; index++) {
      const message = entryMessage(entries[index]);
      if (message) turnPrefixMessages.push(message);
    }
  }

  if (messagesToSummarize.length === 0 && turnPrefixMessages.length === 0) return undefined;

  const fileOps = createFileOperations(boundary?.details);
  for (const message of [...messagesToSummarize, ...turnPrefixMessages]) {
    addFileOperations(message, fileOps);
  }

  return {
    firstKeptEntryId: firstKeptEntry.id,
    messagesToSummarize,
    turnPrefixMessages,
    isSplitTurn: cutPoint.isSplitTurn,
    tokensBefore: estimateContextTokens(effectiveMessages),
    previousSummary: boundary?.summary,
    fileOps,
    settings,
  };
}

export function buildCompactionSummaryMessage(result: CompactionResult): AgentMessage {
  return {
    role: "compactionSummary",
    summary: result.summary,
    tokensBefore: result.tokensBefore,
    timestamp: Date.now(),
  } as AgentMessage;
}

export function buildCanonicalBranchMessages(entries: SessionEntry[]): AgentMessage[] {
  const leafId = entries.at(-1)?.id;
  return buildSessionContext(entries, leafId).messages;
}
