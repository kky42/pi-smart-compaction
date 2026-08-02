import { compact, type CompactionResult, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { CompactionPreparation } from "./preparation.ts";
import {
  resolveConfiguredTarget,
  resolveCurrentTarget,
  type CompactionConfig,
  type ResolvedCompactionTarget,
} from "./config.ts";

export type CompactFunction = typeof compact;

export interface LocalCompactionSuccess {
  result: CompactionResult;
  target: ResolvedCompactionTarget;
}

function normalizedBaseUrl(value: unknown): string {
  return typeof value === "string" ? value.replace(/\/+$/, "") : "";
}

export function compactionTargetsEquivalent(
  left: ResolvedCompactionTarget,
  right: ResolvedCompactionTarget,
): boolean {
  return (
    left.model.provider === right.model.provider &&
    left.model.api === right.model.api &&
    left.model.id === right.model.id &&
    normalizedBaseUrl(left.model.baseUrl) === normalizedBaseUrl(right.model.baseUrl) &&
    left.reasoningEffort === right.reasoningEffort
  );
}

export function configuredTargetMatchesCurrent(
  config: CompactionConfig,
  ctx: Pick<ExtensionContext, "model" | "modelRegistry" | "thinkingLevel">,
): boolean {
  try {
    return compactionTargetsEquivalent(
      resolveConfiguredTarget(config, ctx),
      resolveCurrentTarget(ctx),
    );
  } catch {
    return false;
  }
}

function validateResult(result: CompactionResult): CompactionResult {
  if (!result.summary.trim()) throw new Error("Compaction returned an empty summary.");
  if (!result.firstKeptEntryId) throw new Error("Compaction returned no firstKeptEntryId.");
  return result;
}

export function isAbortFailure(error: unknown, signal?: AbortSignal): boolean {
  return Boolean(
    signal?.aborted ||
    (error instanceof Error && (error.name === "AbortError" || error.message.toLowerCase().includes("aborted"))),
  );
}

export async function runLocalCompaction(params: {
  preparation: CompactionPreparation;
  target: ResolvedCompactionTarget;
  ctx: Pick<ExtensionContext, "modelRegistry">;
  customInstructions?: string;
  signal?: AbortSignal;
  compactFn?: CompactFunction;
}): Promise<LocalCompactionSuccess> {
  const auth = await params.ctx.modelRegistry.getApiKeyAndHeaders(params.target.model);
  if (!auth.ok) throw new Error(auth.error);
  const provider = params.ctx.modelRegistry.getProvider?.(params.target.model.provider);
  const streamFn = provider?.streamSimple?.bind(provider);
  const result = await (params.compactFn ?? compact)(
    params.preparation,
    params.target.model,
    auth.apiKey,
    auth.headers,
    params.customInstructions,
    params.signal,
    params.target.reasoningEffort,
    streamFn,
    auth.env,
  );
  return { result: validateResult(result), target: params.target };
}

export async function runConfiguredLocalCompaction(params: {
  config: CompactionConfig;
  preparation: CompactionPreparation;
  ctx: Pick<ExtensionContext, "model" | "modelRegistry" | "thinkingLevel">;
  customInstructions?: string;
  signal?: AbortSignal;
  compactFn?: CompactFunction;
}): Promise<LocalCompactionSuccess> {
  return runLocalCompaction({
    ...params,
    target: resolveConfiguredTarget(params.config, params.ctx),
  });
}

export async function runCurrentLocalCompaction(params: {
  preparation: CompactionPreparation;
  ctx: Pick<ExtensionContext, "model" | "modelRegistry" | "thinkingLevel">;
  customInstructions?: string;
  signal?: AbortSignal;
  compactFn?: CompactFunction;
}): Promise<LocalCompactionSuccess> {
  return runLocalCompaction({
    ...params,
    target: resolveCurrentTarget(params.ctx),
  });
}
