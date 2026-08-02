import type { ResponsesReasoningConfig, ResponsesTextConfig, RemoteCompactionData } from "./remote-compaction.ts";

export interface PendingFormalRemote {
  sourceLeafId: string | null;
  reason: "manual" | "threshold" | "overflow";
  coverageThroughEntryId: string;
  promise: Promise<RemoteCompactionData | undefined>;
}

export interface RequestShapeState {
  reasoning?: ResponsesReasoningConfig;
  text?: ResponsesTextConfig;
}

export interface RuntimeState {
  mutex: Promise<void>;
  pendingFormal?: PendingFormalRemote;
  formalizationInFlight: boolean;
  requestShape?: RequestShapeState;
  configWarningShown: boolean;
  rejectedRemoteCheckpoints: Set<string>;
  lastRemoteRequestCheckpoint?: string;
}

export function createRuntimeState(): RuntimeState {
  return {
    mutex: Promise.resolve(),
    formalizationInFlight: false,
    configWarningShown: false,
    rejectedRemoteCheckpoints: new Set(),
  };
}

export async function withSessionMutex<T>(state: RuntimeState, work: () => Promise<T>): Promise<T> {
  const previous = state.mutex;
  let release!: () => void;
  state.mutex = new Promise<void>((resolve) => {
    release = resolve;
  });

  await previous;
  try {
    return await work();
  } finally {
    release();
  }
}

export function clearContinuationState(state: RuntimeState): void {
  state.lastRemoteRequestCheckpoint = undefined;
}

export function clearSessionState(state: RuntimeState): void {
  clearContinuationState(state);
  state.pendingFormal = undefined;
  state.formalizationInFlight = false;
  state.requestShape = undefined;
  state.rejectedRemoteCheckpoints.clear();
}
