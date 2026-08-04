import type {
  ResponsesReasoningConfig,
  ResponsesTextConfig,
  RemoteCompactionData,
} from "./remote-compaction.ts";

export interface PendingFormalRemote {
  sourceLeafId: string;
  reason: "manual" | "threshold" | "overflow";
  coverageThroughEntryId: string;
  promise: Promise<RemoteCompactionData | undefined>;
}

export interface RequestShapeState {
  reasoning?: ResponsesReasoningConfig;
  text?: ResponsesTextConfig;
}

export interface RuntimeState {
  pendingFormal?: PendingFormalRemote;
  requestShape?: RequestShapeState;
  configWarningShown: boolean;
}

export function createRuntimeState(): RuntimeState {
  return { configWarningShown: false };
}

export function clearSessionState(state: RuntimeState): void {
  state.pendingFormal = undefined;
  state.requestShape = undefined;
}
