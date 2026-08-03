import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Model } from "@earendil-works/pi-ai";
import {
  buildSessionContext,
  shouldCompact,
  type ExtensionAPI,
  type ExtensionContext,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import {
  findActiveRemoteCheckpoint,
  findValidShadow,
  buildEffectiveLocalMessages,
  hasForeignAssistantTurn,
  messagesAfterCoverage,
  REMOTE_ENTRY_TYPE,
  SHADOW_ENTRY_TYPE,
  shadowBoundary,
  type RemoteCompactionAttachment,
  type ShadowCheckpoint,
} from "./checkpoint.ts";
import {
  hasConfiguredOverride,
  loadCompactionConfig,
  loadPiCompactionSettings,
  type CompactionConfig,
} from "./config.ts";
import {
  configuredTargetMatchesCurrent,
  isAbortFailure,
  runConfiguredLocalCompaction,
  runCurrentLocalCompaction,
  type LocalCompactionSuccess,
} from "./local-compaction.ts";
import {
  extractRequestShape,
  isJsonRecord,
  rewriteProviderPayload,
  type ActiveRemoteReplay,
} from "./openai.ts";
import {
  buildCanonicalBranchMessages,
  estimateContextTokens,
  prepareMidTurnCompaction,
} from "./preparation.ts";
import { registerShadowCheckpointRenderer } from "./rendering.ts";
import {
  buildToolsPayload,
  callRemoteCompaction,
  messagesToResponseItems,
  normalizeResponseItemsForPrompt,
  remoteIdentityMatches,
  supportsRemoteCompaction,
  thinkingLevelToReasoning,
  toRemoteCompactionData,
  type RemoteCompactionData,
  type ResponseItem,
  type ResponsesReasoningConfig,
} from "./remote-compaction.ts";
import {
  clearContinuationState,
  clearSessionState,
  createRuntimeState,
  withSessionMutex,
  type RuntimeState,
} from "./state.ts";

function branchEntries(ctx: Pick<ExtensionContext, "sessionManager">): SessionEntry[] {
  return ctx.sessionManager.getBranch();
}

function reportConfigWarning(state: RuntimeState, ctx: ExtensionContext, warning?: string): void {
  if (!warning || state.configWarningShown) return;
  state.configWarningShown = true;
  const message = `pi-smart-compaction: ${warning} Using the current Pi compaction defaults.`;
  if (ctx.hasUI) ctx.ui.notify(message, "warning");
  else console.error(message);
}

function loadConfig(state: RuntimeState, ctx: ExtensionContext): CompactionConfig {
  const loaded = loadCompactionConfig();
  reportConfigWarning(state, ctx, loaded.warning);
  return loaded.config;
}

function currentSettings(ctx: ExtensionContext) {
  return loadPiCompactionSettings(ctx.cwd, ctx.isProjectTrusted());
}

function effectiveMessages(branch: SessionEntry[], fallback: AgentMessage[]): AgentMessage[] {
  const shadow = findValidShadow(branch);
  if (!shadow) return fallback;
  const messages = buildEffectiveLocalMessages(branch, shadow);
  return messages.length > 0 ? messages : fallback;
}

function buildRemoteReplay(
  branch: SessionEntry[],
  model: Model<any>,
  state: RuntimeState,
): ActiveRemoteReplay | undefined {
  const checkpoint = findActiveRemoteCheckpoint(branch);
  if (!checkpoint || state.rejectedRemoteCheckpoints.has(checkpoint.checkpointId)) return undefined;
  if (!remoteIdentityMatches(checkpoint.identity, model)) return undefined;
  const tailMessages = messagesAfterCoverage(branch, checkpoint);
  if (hasForeignAssistantTurn(tailMessages, checkpoint.identity)) return undefined;
  const tailItems = messagesToResponseItems(tailMessages);
  return {
    checkpointId: checkpoint.checkpointId,
    identity: checkpoint.identity,
    explicitHistory: normalizeResponseItemsForPrompt(
      [...checkpoint.data.replacementHistory, ...tailItems],
      model,
    ),
  };
}

async function runRemote(params: {
  pi: ExtensionAPI;
  ctx: ExtensionContext;
  state: RuntimeState;
  model: Model<any>;
  branch: SessionEntry[];
  localMessages: AgentMessage[];
  keepRecentTokens: number;
  signal?: AbortSignal;
}): Promise<RemoteCompactionData | undefined> {
  if (!supportsRemoteCompaction(params.model)) return undefined;
  try {
    const auth = await params.ctx.modelRegistry.getApiKeyAndHeaders(params.model);
    if (!auth.ok) return undefined;
    const replay = buildRemoteReplay(params.branch, params.model, params.state);
    const input = replay
      ? replay.explicitHistory
      : normalizeResponseItemsForPrompt(messagesToResponseItems(params.localMessages), params.model);
    const result = await callRemoteCompaction({
      model: params.model,
      apiKey: auth.apiKey,
      headers: auth.headers,
      sessionId: params.ctx.sessionManager.getSessionId(),
      input,
      instructions: params.ctx.getSystemPrompt(),
      tools: buildToolsPayload(params.pi.getAllTools(), params.pi.getActiveTools()),
      parallelToolCalls: true,
      reasoning: params.state.requestShape?.reasoning ?? thinkingLevelToReasoning(params.ctx.thinkingLevel),
      text: params.state.requestShape?.text,
      keepRecentTokens: params.keepRecentTokens,
      signal: params.signal,
    });
    return toRemoteCompactionData(params.model, result);
  } catch {
    return undefined;
  }
}

function compactionResultOnly(result: LocalCompactionSuccess["result"]) {
  return {
    summary: result.summary,
    firstKeptEntryId: result.firstKeptEntryId,
    tokensBefore: result.tokensBefore,
    ...(result.estimatedTokensAfter !== undefined
      ? { estimatedTokensAfter: result.estimatedTokensAfter }
      : {}),
    ...(result.usage ? { usage: result.usage } : {}),
    ...(result.details !== undefined ? { details: result.details } : {}),
  };
}

function localResultOnly(success: LocalCompactionSuccess) {
  return compactionResultOnly(success.result);
}

function remoteDataFromReplay(
  replay: ActiveRemoteReplay,
  source: RemoteCompactionData,
): RemoteCompactionData {
  return {
    implementation: "responses_compaction_v2",
    ...replay.identity,
    replacementHistory: replay.explicitHistory as ResponseItem[],
    ...(source.usage ? { usage: source.usage } : {}),
  };
}

export default function smartCompactionExtension(pi: ExtensionAPI) {
  registerShadowCheckpointRenderer(pi);
  const state = createRuntimeState();

  pi.on("session_start", (_event, ctx) => {
    clearSessionState(state);
    state.configWarningShown = false;
    loadConfig(state, ctx);
  });

  pi.on("context", async (event, ctx) => {
    try {
      return await withSessionMutex(state, async () => {
        const model = ctx.model;
        const initialBranch = branchEntries(ctx);
        const initialShadow = findValidShadow(initialBranch);
        const initialEffective = effectiveMessages(initialBranch, event.messages);
        if (!model) return initialShadow ? { messages: initialEffective } : undefined;

        const settings = currentSettings(ctx);
        if (
          !settings.enabled ||
          !shouldCompact(estimateContextTokens(initialEffective), model.contextWindow, settings)
        ) {
          return initialShadow ? { messages: initialEffective } : undefined;
        }

        const sourceLeafId = ctx.sessionManager.getLeafId();
        if (!sourceLeafId) return initialShadow ? { messages: initialEffective } : undefined;
        const branch = branchEntries(ctx);
        if (branch.at(-1)?.id !== sourceLeafId) {
          return initialShadow ? { messages: initialEffective } : undefined;
        }
        const shadow = findValidShadow(branch);
        const localMessages = effectiveMessages(branch, event.messages);
        if (!shouldCompact(estimateContextTokens(localMessages), model.contextWindow, settings)) {
          return shadow ? { messages: localMessages } : undefined;
        }

        const preparation = prepareMidTurnCompaction({
          entries: branch,
          settings,
          effectiveMessages: localMessages,
          previousBoundary: shadow ? shadowBoundary(shadow) : undefined,
        });
        if (!preparation) return shadow ? { messages: localMessages } : undefined;

        const config = loadConfig(state, ctx);
        const configured = hasConfiguredOverride(config);
        const primaryLocal = configured
          ? runConfiguredLocalCompaction({ config, preparation, ctx, signal: ctx.signal })
          : runCurrentLocalCompaction({ preparation, ctx, signal: ctx.signal });
        const remote = runRemote({
          pi,
          ctx,
          state,
          model,
          branch,
          localMessages,
          keepRecentTokens: settings.keepRecentTokens,
          signal: ctx.signal,
        });
        const [primaryOutcome, remoteOutcome] = await Promise.allSettled([primaryLocal, remote]);

        let local: LocalCompactionSuccess | undefined;
        if (primaryOutcome.status === "fulfilled") {
          local = primaryOutcome.value;
        } else if (
          configured &&
          !isAbortFailure(primaryOutcome.reason, ctx.signal) &&
          !configuredTargetMatchesCurrent(config, ctx)
        ) {
          try {
            local = await runCurrentLocalCompaction({ preparation, ctx, signal: ctx.signal });
          } catch {
            local = undefined;
          }
        }
        if (!local) return shadow ? { messages: localMessages } : undefined;
        if (ctx.sessionManager.getLeafId() !== sourceLeafId) {
          return shadow ? { messages: localMessages } : undefined;
        }

        const checkpoint: ShadowCheckpoint = {
          ...localResultOnly(local),
          sourceLeafId,
          coverageThroughEntryId: sourceLeafId,
          localModel: {
            provider: String(local.target.model.provider),
            model: local.target.model.id,
            reasoningEffort: local.target.reasoningEffort,
          },
          ...(remoteOutcome.status === "fulfilled" && remoteOutcome.value
            ? { remote: remoteOutcome.value }
            : {}),
        };
        pi.appendEntry(SHADOW_ENTRY_TYPE, checkpoint);
        clearContinuationState(state);

        const updatedBranch = branchEntries(ctx);
        const updatedShadow = findValidShadow(updatedBranch);
        if (!updatedShadow) return { messages: localMessages };
        return { messages: buildEffectiveLocalMessages(updatedBranch, updatedShadow) };
      });
    } catch {
      const branch = branchEntries(ctx);
      const shadow = findValidShadow(branch);
      return shadow ? { messages: buildEffectiveLocalMessages(branch, shadow) } : undefined;
    }
  });

  pi.on("session_before_compact", async (event, ctx) => {
    if (event.signal.aborted) {
      state.pendingFormal = undefined;
      return { cancel: true };
    }
    const sourceLeafId = ctx.sessionManager.getLeafId();
    const branch = event.branchEntries;
    const shadow = findValidShadow(branch);
    const focused = Boolean(event.customInstructions?.trim());
    const settings = currentSettings(ctx);
    const shadowStillOverThreshold = Boolean(
      shadow &&
      ctx.model &&
      shouldCompact(
        estimateContextTokens(buildEffectiveLocalMessages(branch, shadow)),
        ctx.model.contextWindow,
        { ...settings, enabled: true },
      ),
    );
    state.pendingFormal = undefined;

    if (shadow && !focused && !shadowStillOverThreshold) {
      if (sourceLeafId && ctx.model && shadow.checkpoint.remote) {
        const replay = buildRemoteReplay(branch, ctx.model, state);
        if (replay) {
          const promoted = remoteDataFromReplay(replay, shadow.checkpoint.remote);
          state.pendingFormal = {
            sourceLeafId,
            reason: event.reason,
            coverageThroughEntryId: sourceLeafId,
            promise: Promise.resolve(promoted),
          };
        }
      }
      return { compaction: compactionResultOnly(shadow.checkpoint) };
    }

    if (!focused && sourceLeafId && ctx.model && supportsRemoteCompaction(ctx.model)) {
      const model = ctx.model;
      const replay = buildRemoteReplay(branch, model, state);
      const localMessages = replay ? [] : buildSessionContext(branch, sourceLeafId).messages;
      state.pendingFormal = {
        sourceLeafId,
        reason: event.reason,
        coverageThroughEntryId: sourceLeafId,
        promise: runRemote({
          pi,
          ctx,
          state,
          model,
          branch,
          localMessages: replay ? [] : localMessages,
          keepRecentTokens: settings.keepRecentTokens,
          signal: event.signal,
        }),
      };
    }

    const config = loadConfig(state, ctx);
    if (!hasConfiguredOverride(config)) return undefined;
    try {
      if (configuredTargetMatchesCurrent(config, ctx)) return undefined;
      const local = await runConfiguredLocalCompaction({
        config,
        preparation: event.preparation,
        ctx,
        customInstructions: event.customInstructions,
        signal: event.signal,
      });
      return { compaction: localResultOnly(local) };
    } catch (error) {
      if (isAbortFailure(error, event.signal)) {
        state.pendingFormal = undefined;
        return { cancel: true };
      }
      return undefined;
    }
  });

  pi.on("session_compact", async (event, ctx) => {
    state.formalizationInFlight = false;
    clearContinuationState(state);
    const pending = state.pendingFormal;
    state.pendingFormal = undefined;
    if (
      !pending ||
      pending.reason !== event.reason ||
      event.compactionEntry.parentId !== pending.sourceLeafId
    ) return;

    const remote = await pending.promise.catch(() => undefined);
    if (!remote) return;
    const branch = branchEntries(ctx);
    const latestFormal = [...branch].reverse().find((entry) => entry.type === "compaction");
    if (!latestFormal || latestFormal.id !== event.compactionEntry.id) return;
    const attachment: RemoteCompactionAttachment = {
      ...remote,
      compactionEntryId: event.compactionEntry.id,
      coverageThroughEntryId: pending.coverageThroughEntryId,
    };
    pi.appendEntry(REMOTE_ENTRY_TYPE, attachment);
  });

  pi.on("agent_settled", async (_event, ctx) => {
    state.pendingFormal = undefined;
    if (state.formalizationInFlight) return;
    const settings = currentSettings(ctx);
    if (!settings.enabled || !ctx.model) return;
    const branch = branchEntries(ctx);
    const shadow = findValidShadow(branch);
    const messages = shadow
      ? buildEffectiveLocalMessages(branch, shadow)
      : buildCanonicalBranchMessages(branch);
    if (
      !shadow &&
      !shouldCompact(estimateContextTokens(messages), ctx.model.contextWindow, settings)
    ) return;
    if (!ctx.isIdle()) return;

    state.formalizationInFlight = true;
    await new Promise<void>((resolve) => {
      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        state.formalizationInFlight = false;
        resolve();
      };
      try {
        ctx.compact({ onComplete: finish, onError: finish });
      } catch {
        finish();
      }
    });
  });

  pi.on("before_provider_request", (event, ctx) => {
    if (!ctx.model || !isJsonRecord(event.payload)) return undefined;
    if (supportsRemoteCompaction(ctx.model)) {
      const observedShape = extractRequestShape(event.payload);
      state.requestShape = {
        reasoning: observedShape?.reasoning as ResponsesReasoningConfig | undefined,
        text: observedShape?.text,
      };
    }
    const branch = branchEntries(ctx);
    const active = buildRemoteReplay(branch, ctx.model, state);
    if (!active) {
      clearContinuationState(state);
      return undefined;
    }
    const rewritten = rewriteProviderPayload({
      payload: event.payload,
      model: ctx.model,
      active,
    });
    if (!rewritten) return undefined;
    state.lastRemoteRequestCheckpoint = active.checkpointId;
    return rewritten.payload;
  });

  pi.on("after_provider_response", (event) => {
    const checkpointId = state.lastRemoteRequestCheckpoint;
    if (checkpointId && event.status >= 400) {
      state.rejectedRemoteCheckpoints.add(checkpointId);
      clearContinuationState(state);
    }
  });

  pi.on("message_end", (event) => {
    if (event.message.role !== "assistant") return;
    const checkpointId = state.lastRemoteRequestCheckpoint;
    state.lastRemoteRequestCheckpoint = undefined;
    if (checkpointId && event.message.stopReason === "error") {
      state.rejectedRemoteCheckpoints.add(checkpointId);
    }
  });

  const clearForNavigation = () => {
    clearContinuationState(state);
    state.pendingFormal = undefined;
    state.requestShape = undefined;
  };
  pi.on("model_select", clearForNavigation);
  pi.on("session_before_switch", clearForNavigation);
  pi.on("session_before_fork", clearForNavigation);
  pi.on("session_before_tree", clearForNavigation);
  pi.on("session_tree", clearForNavigation);
  pi.on("session_shutdown", () => clearSessionState(state));
}
