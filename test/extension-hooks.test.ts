import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Model } from "@earendil-works/pi-ai";
import smartCompactionExtension, {
  createSmartCompactionExtension,
} from "../src/index.ts";
import { REMOTE_ENTRY_TYPE } from "../src/checkpoint.ts";
import type { CompactionPreparation } from "../src/local-compaction.ts";
import {
  REMOTE_COMPLETION_GRACE_MS,
  type RemoteCompletionTimer,
} from "../src/remote-completion.ts";

const ordinaryModel: Model<any> = {
  id: "current",
  name: "Current",
  provider: "test",
  api: "test-api",
  baseUrl: "https://example.test/v1",
  reasoning: true,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 1000,
  maxTokens: 100,
};
const openAIModel: Model<any> = {
  ...ordinaryModel,
  id: "gpt-test",
  provider: "openai",
  api: "openai-responses",
  baseUrl: "https://api.openai.com/v1",
};
const timestamp = "2026-01-01T00:00:00Z";
const userEntry = {
  type: "message" as const,
  id: "u1",
  parentId: null,
  timestamp,
  message: { role: "user" as const, content: "old", timestamp: 1 },
};
const preparation: CompactionPreparation = {
  firstKeptEntryId: "u1",
  messagesToSummarize: [userEntry.message],
  turnPrefixMessages: [],
  isSplitTurn: false,
  tokensBefore: 900,
  fileOps: { read: new Set(), written: new Set(), edited: new Set() },
  settings: { enabled: true, reserveTokens: 100, keepRecentTokens: 100 },
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

class FakeTimer implements RemoteCompletionTimer {
  private now = 0;
  private nextId = 0;
  private readonly tasks = new Map<number, { at: number; callback: () => void }>();

  setTimeout(callback: () => void, delayMs: number): number {
    const id = ++this.nextId;
    this.tasks.set(id, { at: this.now + delayMs, callback });
    return id;
  }

  clearTimeout(handle: unknown): void {
    this.tasks.delete(handle as number);
  }

  advanceBy(delayMs: number): void {
    const target = this.now + delayMs;
    while (true) {
      const next = [...this.tasks.entries()]
        .filter(([, task]) => task.at <= target)
        .sort((left, right) => left[1].at - right[1].at)[0];
      if (!next) break;
      const [id, task] = next;
      this.tasks.delete(id);
      this.now = task.at;
      task.callback();
    }
    this.now = target;
  }

  get pendingCount(): number {
    return this.tasks.size;
  }
}

function setup(options: {
  appendEntry?: (type: string, data: unknown) => void;
  remoteCompletionTimer?: RemoteCompletionTimer;
} = {}) {
  const handlers = new Map<string, (...args: any[]) => any>();
  const extension = options.remoteCompletionTimer
    ? createSmartCompactionExtension({ remoteCompletionTimer: options.remoteCompletionTimer })
    : smartCompactionExtension;
  extension({
    on: (name: string, handler: (...args: any[]) => any) => handlers.set(name, handler),
    events: {
      emit: () => {},
      on: () => { throw new Error("formal-only extension must not subscribe to task events"); },
    },
    getAllTools: () => [],
    getActiveTools: () => [],
    appendEntry: options.appendEntry ?? (() => {}),
  } as never);
  return handlers;
}

function context(
  branch: any[],
  overrides: Record<string, unknown> = {},
) {
  return {
    cwd: process.cwd(),
    model: ordinaryModel,
    thinkingLevel: "medium",
    modelRegistry: {
      find: () => ordinaryModel,
      getProvider: () => undefined,
      getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "key" }),
    },
    sessionManager: {
      getLeafId: () => branch.at(-1)?.id ?? null,
      getBranch: () => branch,
      getEntries: () => branch,
      getSessionId: () => "session",
    },
    isProjectTrusted: () => false,
    getSystemPrompt: () => "system",
    hasUI: false,
    ui: { notify: () => {} },
    ...overrides,
  };
}

function compactEvent(branch: any[], signal = new AbortController().signal) {
  return {
    branchEntries: branch,
    reason: "manual" as const,
    willRetry: false,
    preparation,
    signal,
  };
}

function formalCompaction(id: string, parentId = "u1") {
  return {
    type: "compaction",
    id,
    parentId,
    timestamp,
    summary: "local summary",
    firstKeptEntryId: parentId,
    tokensBefore: 900,
  };
}

function successfulRemoteResponse(opaque = "opaque"): Response {
  const sse = [
    `data: {"type":"response.output_item.done","item":{"type":"compaction","encrypted_content":"${opaque}"}}`,
    "",
    'data: {"type":"response.completed","response":{}}',
    "",
  ].join("\n");
  return new Response(sse, { status: 200 });
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

async function withAgentDir(config: unknown, run: () => Promise<void>): Promise<void> {
  const previous = process.env.PI_CODING_AGENT_DIR;
  const dir = mkdtempSync(join(tmpdir(), "smart-compaction-hooks-"));
  process.env.PI_CODING_AGENT_DIR = dir;
  if (config !== undefined) writeFileSync(join(dir, "compaction.json"), JSON.stringify(config));
  try {
    await run();
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  }
}

test("registers only native compaction and remote replay lifecycle hooks", () => {
  const handlers = setup();
  for (const name of [
    "session_before_compact",
    "session_compact",
    "before_provider_request",
    "thinking_level_select",
  ]) assert.equal(typeof handlers.get(name), "function", `missing ${name}`);
  assert.equal(handlers.has("context"), false);
  assert.equal(handlers.has("agent_settled"), false);
  assert.equal(handlers.has("after_provider_response"), false);
  assert.equal(handlers.has("message_end"), false);
});

test("an already-aborted formal request cancels before fallback", async () => {
  const handler = setup().get("session_before_compact");
  assert.ok(handler);
  const controller = new AbortController();
  controller.abort();
  assert.deepEqual(
    await handler(compactEvent([userEntry], controller.signal), context([userEntry])),
    { cancel: true },
  );
});

test("no configuration and ordinary providers delegate directly to Pi built-in", async () => {
  await withAgentDir(undefined, async () => {
    const handler = setup().get("session_before_compact");
    assert.ok(handler);
    let authCalls = 0;
    const result = await handler(compactEvent([userEntry]), context([userEntry], {
      modelRegistry: {
        find: () => ordinaryModel,
        getApiKeyAndHeaders: async () => {
          authCalls++;
          return { ok: true, apiKey: "key" };
        },
      },
    }));
    assert.equal(result, undefined);
    assert.equal(authCalls, 0);
  });
});

test("configured local failure delegates to Pi built-in and abort cancels", async () => {
  await withAgentDir({ reasoningEffort: "low" }, async () => {
    const handler = setup().get("session_before_compact");
    assert.ok(handler);
    const branch = [userEntry];
    const ctx = context(branch, {
      modelRegistry: {
        find: () => ordinaryModel,
        getProvider: () => undefined,
        getApiKeyAndHeaders: async () => ({ ok: false, error: "missing auth" }),
      },
    });
    assert.equal(await handler(compactEvent(branch), ctx), undefined);

    const controller = new AbortController();
    controller.abort();
    assert.deepEqual(await handler(compactEvent(branch, controller.signal), ctx), { cancel: true });
  });
});

test("formal compaction skips an extension request for the exact built-in target", async () => {
  await withAgentDir({ model: "test/current", reasoningEffort: "medium" }, async () => {
    const handler = setup().get("session_before_compact");
    assert.ok(handler);
    let authCalls = 0;
    const result = await handler(compactEvent([userEntry]), context([userEntry], {
      modelRegistry: {
        find: () => ordinaryModel,
        getProvider: () => undefined,
        getApiKeyAndHeaders: async () => {
          authCalls++;
          return { ok: true, apiKey: "key" };
        },
      },
    }));
    assert.equal(result, undefined);
    assert.equal(authCalls, 0);
  });
});

test("remote work completed before local compaction is attached to its exact entry", async () => {
  await withAgentDir(undefined, async () => {
    const appended: Array<{ type: string; data: any }> = [];
    const handlers = setup({
      appendEntry: (type, data) => appended.push({ type, data }),
    });
    const beforeCompact = handlers.get("session_before_compact");
    const afterCompact = handlers.get("session_compact");
    assert.ok(beforeCompact && afterCompact);

    const branch: any[] = [userEntry];
    const ctx = context(branch, {
      model: openAIModel,
      modelRegistry: {
        find: () => openAIModel,
        getProvider: () => undefined,
        getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "key" }),
      },
    });
    const previousFetch = globalThis.fetch;
    let requestBody: any;
    let remoteCompleted = false;
    globalThis.fetch = (async (_input, init) => {
      requestBody = JSON.parse(String(init?.body));
      const sse = [
        'data: {"type":"response.output_item.done","item":{"type":"compaction","encrypted_content":"opaque"}}',
        "",
        'data: {"type":"response.completed","response":{"usage":{"input_tokens":10,"output_tokens":2,"total_tokens":12}}}',
        "",
      ].join("\n");
      remoteCompleted = true;
      return new Response(sse, { status: 200 });
    }) as typeof fetch;
    try {
      assert.equal(await beforeCompact(compactEvent(branch), ctx), undefined);
      await flushMicrotasks();
      assert.equal(remoteCompleted, true);
      const compactionEntry = {
        type: "compaction",
        id: "c1",
        parentId: "u1",
        timestamp,
        summary: "local summary",
        firstKeptEntryId: "u1",
        tokensBefore: 900,
      };
      branch.push(compactionEntry);
      await afterCompact({ reason: "manual", willRetry: false, compactionEntry }, ctx);
    } finally {
      globalThis.fetch = previousFetch;
    }

    assert.equal(requestBody.input.at(-1).type, "compaction_trigger");
    assert.equal(appended.length, 1);
    assert.equal(appended[0].type, REMOTE_ENTRY_TYPE);
    assert.equal(appended[0].data.compactionEntryId, "c1");
    assert.equal(appended[0].data.coverageThroughEntryId, "u1");
  });
});

test("a persistence entry added during compaction does not invalidate the remote artifact", async () => {
  await withAgentDir(undefined, async () => {
    const appended: Array<{ type: string; data: any }> = [];
    const handlers = setup({ appendEntry: (type, data) => appended.push({ type, data }) });
    const beforeCompact = handlers.get("session_before_compact");
    const afterCompact = handlers.get("session_compact");
    assert.ok(beforeCompact && afterCompact);

    const branch: any[] = [userEntry];
    const ctx = context(branch, {
      model: openAIModel,
      modelRegistry: {
        find: () => openAIModel,
        getProvider: () => undefined,
        getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "key" }),
      },
    });
    const previousFetch = globalThis.fetch;
    globalThis.fetch = (async () => successfulRemoteResponse("goal-persistence")) as typeof fetch;
    try {
      assert.equal(await beforeCompact(compactEvent(branch), ctx), undefined);
      await flushMicrotasks();
      const goalPersistence = {
        type: "custom",
        id: "g1",
        parentId: "u1",
        timestamp,
        customType: "pi-goal-state",
        data: { status: "active" },
      };
      const compactionEntry = formalCompaction("c-goal-persistence", goalPersistence.id);
      branch.push(goalPersistence, compactionEntry);
      await afterCompact({ reason: "manual", willRetry: false, compactionEntry }, ctx);
    } finally {
      globalThis.fetch = previousFetch;
    }

    assert.equal(appended.length, 1);
    assert.equal(appended[0].type, REMOTE_ENTRY_TYPE);
    assert.equal(appended[0].data.compactionEntryId, "c-goal-persistence");
    assert.equal(appended[0].data.coverageThroughEntryId, "u1");
  });
});

test("remote coverage follows the compaction branch snapshot", async () => {
  await withAgentDir(undefined, async () => {
    const appended: Array<{ type: string; data: any }> = [];
    const handlers = setup({ appendEntry: (type, data) => appended.push({ type, data }) });
    const beforeCompact = handlers.get("session_before_compact");
    const afterCompact = handlers.get("session_compact");
    assert.ok(beforeCompact && afterCompact);

    const goalPersistence = {
      type: "custom",
      id: "g1",
      parentId: "u1",
      timestamp,
      customType: "pi-goal-state",
      data: { status: "active" },
    };
    const snapshot = [userEntry];
    const liveBranch: any[] = [userEntry, goalPersistence];
    const ctx = context(liveBranch, {
      model: openAIModel,
      modelRegistry: {
        find: () => openAIModel,
        getProvider: () => undefined,
        getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "key" }),
      },
      sessionManager: {
        getLeafId: () => goalPersistence.id,
        getBranch: () => liveBranch,
        getEntries: () => liveBranch,
        getSessionId: () => "session",
      },
    });
    const previousFetch = globalThis.fetch;
    globalThis.fetch = (async () => successfulRemoteResponse("snapshot")) as typeof fetch;
    try {
      assert.equal(await beforeCompact(compactEvent(snapshot), ctx), undefined);
      await flushMicrotasks();
      const compactionEntry = formalCompaction("c-snapshot", goalPersistence.id);
      liveBranch.push(compactionEntry);
      await afterCompact({ reason: "manual", willRetry: false, compactionEntry }, ctx);
    } finally {
      globalThis.fetch = previousFetch;
    }

    assert.equal(appended.length, 1);
    assert.equal(appended[0].data.coverageThroughEntryId, "u1");
  });
});

test("remote completion inside the grace period is attached without waiting two minutes", async () => {
  await withAgentDir(undefined, async () => {
    const timer = new FakeTimer();
    const appended: Array<{ type: string; data: any }> = [];
    const handlers = setup({
      appendEntry: (type, data) => appended.push({ type, data }),
      remoteCompletionTimer: timer,
    });
    const beforeCompact = handlers.get("session_before_compact");
    const afterCompact = handlers.get("session_compact");
    assert.ok(beforeCompact && afterCompact);

    const branch: any[] = [userEntry];
    const ctx = context(branch, {
      model: openAIModel,
      modelRegistry: {
        find: () => openAIModel,
        getProvider: () => undefined,
        getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "key" }),
      },
    });
    const response = deferred<Response>();
    const previousFetch = globalThis.fetch;
    globalThis.fetch = (() => response.promise) as typeof fetch;
    try {
      assert.equal(await beforeCompact(compactEvent(branch), ctx), undefined);
      await flushMicrotasks();
      const compactionEntry = formalCompaction("c-grace-success");
      branch.push(compactionEntry);
      let completed = false;
      const completion = afterCompact({ reason: "manual", willRetry: false, compactionEntry }, ctx)
        .then(() => { completed = true; });
      await flushMicrotasks();
      assert.equal(completed, false);
      assert.equal(timer.pendingCount, 1);

      timer.advanceBy(REMOTE_COMPLETION_GRACE_MS - 1);
      await flushMicrotasks();
      assert.equal(completed, false);
      response.resolve(successfulRemoteResponse("within-grace"));
      await completion;
    } finally {
      globalThis.fetch = previousFetch;
    }

    assert.equal(timer.pendingCount, 0);
    assert.equal(appended.length, 1);
    assert.equal(appended[0].data.compactionEntryId, "c-grace-success");
  });
});

test("grace expiry aborts and settles remote fetch without attaching an artifact", async () => {
  await withAgentDir(undefined, async () => {
    const timer = new FakeTimer();
    const appended: Array<{ type: string; data: unknown }> = [];
    const handlers = setup({
      appendEntry: (type, data) => appended.push({ type, data }),
      remoteCompletionTimer: timer,
    });
    const beforeCompact = handlers.get("session_before_compact");
    const afterCompact = handlers.get("session_compact");
    assert.ok(beforeCompact && afterCompact);

    const branch: any[] = [userEntry];
    const ctx = context(branch, {
      model: openAIModel,
      modelRegistry: {
        find: () => openAIModel,
        getProvider: () => undefined,
        getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "key" }),
      },
    });
    const previousFetch = globalThis.fetch;
    let transportSignal: AbortSignal | undefined;
    let transportSettled = false;
    const unhandled: unknown[] = [];
    const onUnhandled = (error: unknown) => unhandled.push(error);
    process.on("unhandledRejection", onUnhandled);
    globalThis.fetch = ((_input, init) => new Promise<Response>((_resolve, reject) => {
      transportSignal = init?.signal ?? undefined;
      const rejectAborted = () => {
        transportSettled = true;
        reject(transportSignal?.reason);
      };
      if (transportSignal?.aborted) rejectAborted();
      else transportSignal?.addEventListener("abort", rejectAborted, { once: true });
    })) as typeof fetch;
    try {
      assert.equal(await beforeCompact(compactEvent(branch), ctx), undefined);
      await flushMicrotasks();
      assert.ok(transportSignal);
      const compactionEntry = formalCompaction("c-grace-timeout");
      branch.push(compactionEntry);
      const completion = afterCompact({ reason: "manual", willRetry: false, compactionEntry }, ctx);
      await flushMicrotasks();
      assert.equal(timer.pendingCount, 1);

      timer.advanceBy(REMOTE_COMPLETION_GRACE_MS);
      await completion;
      await flushMicrotasks();
    } finally {
      process.removeListener("unhandledRejection", onUnhandled);
      globalThis.fetch = previousFetch;
    }

    assert.equal(transportSignal.aborted, true);
    assert.equal(transportSignal.reason?.name, "TimeoutError");
    assert.equal(transportSettled, true);
    assert.equal(timer.pendingCount, 0);
    assert.deepEqual(appended, []);
    assert.deepEqual(unhandled, []);
  });
});

test("grace expiry cancels pending remote authentication before it can start fetch", async () => {
  await withAgentDir(undefined, async () => {
    const timer = new FakeTimer();
    const auth = deferred<{ ok: true; apiKey: string }>();
    const handlers = setup({ remoteCompletionTimer: timer });
    const beforeCompact = handlers.get("session_before_compact");
    const afterCompact = handlers.get("session_compact");
    assert.ok(beforeCompact && afterCompact);
    const branch: any[] = [userEntry];
    const ctx = context(branch, {
      model: openAIModel,
      modelRegistry: {
        find: () => openAIModel,
        getProvider: () => undefined,
        getApiKeyAndHeaders: () => auth.promise,
      },
    });
    const previousFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls++;
      return successfulRemoteResponse();
    }) as typeof fetch;
    try {
      assert.equal(await beforeCompact(compactEvent(branch), ctx), undefined);
      const compactionEntry = formalCompaction("c-auth-timeout");
      branch.push(compactionEntry);
      const completion = afterCompact({ reason: "manual", willRetry: false, compactionEntry }, ctx);
      await flushMicrotasks();
      timer.advanceBy(REMOTE_COMPLETION_GRACE_MS);
      await completion;

      auth.resolve({ ok: true, apiKey: "key" });
      await flushMicrotasks();
      assert.equal(fetchCalls, 0);
    } finally {
      globalThis.fetch = previousFetch;
    }
  });
});

test("remote generation keeps its immutable replay snapshot across async auth", async () => {
  await withAgentDir(undefined, async () => {
    const appended: Array<{ type: string; data: any }> = [];
    const handlers = setup({ appendEntry: (type, data) => appended.push({ type, data }) });
    const beforeCompact = handlers.get("session_before_compact");
    const afterCompact = handlers.get("session_compact");
    const beforeRequest = handlers.get("before_provider_request");
    assert.ok(beforeCompact && afterCompact && beforeRequest);

    const formal = {
      type: "compaction",
      id: "c1",
      parentId: "u1",
      timestamp,
      summary: "summary",
      firstKeptEntryId: "u1",
      tokensBefore: 900,
    };
    const priorRemote = {
      type: "custom",
      id: "r1",
      parentId: "c1",
      timestamp,
      customType: REMOTE_ENTRY_TYPE,
      data: {
        implementation: "responses_compaction_v2",
        provider: "openai",
        api: "openai-responses",
        model: "gpt-test",
        baseUrl: "https://api.openai.com/v1",
        replacementHistory: [{ type: "compaction", encrypted_content: "prior-opaque" }],
        compactionEntryId: "c1",
        coverageThroughEntryId: "u1",
      },
    };
    const nextUser = {
      type: "message",
      id: "u2",
      parentId: "r1",
      timestamp,
      message: { role: "user", content: "continue", timestamp: 2 },
    };
    const branch: any[] = [userEntry, formal, priorRemote, nextUser];
    const auth = deferred<{ ok: true; apiKey: string }>();
    const ctx = context(branch, {
      model: openAIModel,
      modelRegistry: {
        find: () => openAIModel,
        getProvider: () => undefined,
        getApiKeyAndHeaders: () => auth.promise,
      },
    });
    const payload = { input: [{ type: "message", role: "user", content: "local" }] };
    assert.ok(beforeRequest({ payload }, ctx));

    const previousFetch = globalThis.fetch;
    let requestBody: any;
    globalThis.fetch = (async (_input, init) => {
      requestBody = JSON.parse(String(init?.body));
      const sse = [
        'data: {"type":"response.output_item.done","item":{"type":"compaction","encrypted_content":"next-opaque"}}',
        "",
        'data: {"type":"response.completed","response":{}}',
        "",
      ].join("\n");
      return new Response(sse, { status: 200 });
    }) as typeof fetch;
    try {
      assert.equal(await beforeCompact(compactEvent(branch), ctx), undefined);
      auth.resolve({ ok: true, apiKey: "key" });
      const compactionEntry = {
        type: "compaction",
        id: "c2",
        parentId: "u2",
        timestamp,
        summary: "next local summary",
        firstKeptEntryId: "u2",
        tokensBefore: 1_000,
      };
      branch.push(compactionEntry);
      await afterCompact({ reason: "manual", willRetry: false, compactionEntry }, ctx);
    } finally {
      globalThis.fetch = previousFetch;
    }

    assert.ok(requestBody.input.some(
      (item: any) => item.type === "compaction" && item.encrypted_content === "prior-opaque",
    ));
    assert.equal(appended.length, 1);
    assert.equal(appended[0].data.compactionEntryId, "c2");
  });
});

test("Pi compaction abort immediately cancels a pending remote authentication wait", async () => {
  await withAgentDir(undefined, async () => {
    const timer = new FakeTimer();
    const handlers = setup({ remoteCompletionTimer: timer });
    const beforeCompact = handlers.get("session_before_compact");
    const afterCompact = handlers.get("session_compact");
    assert.ok(beforeCompact && afterCompact);
    const branch: any[] = [userEntry];
    const controller = new AbortController();
    const ctx = context(branch, {
      model: openAIModel,
      modelRegistry: {
        find: () => openAIModel,
        getProvider: () => undefined,
        getApiKeyAndHeaders: () => new Promise(() => {}),
      },
    });
    assert.equal(await beforeCompact(compactEvent(branch, controller.signal), ctx), undefined);
    const compactionEntry = formalCompaction("c-aborted-remote");
    branch.push(compactionEntry);
    let completed = false;
    const completion = afterCompact({ reason: "manual", willRetry: false, compactionEntry }, ctx)
      .then(() => { completed = true; });
    await flushMicrotasks();
    assert.equal(completed, false);
    assert.equal(timer.pendingCount, 1);

    controller.abort(new Error("Pi compaction cancelled"));
    await completion;
    assert.equal(completed, true);
    assert.equal(timer.pendingCount, 0);
  });
});

test("focused manual compaction remains local-only", async () => {
  await withAgentDir(undefined, async () => {
    const appended: Array<{ type: string; data: unknown }> = [];
    const handlers = setup({ appendEntry: (type, data) => appended.push({ type, data }) });
    const beforeCompact = handlers.get("session_before_compact");
    const afterCompact = handlers.get("session_compact");
    assert.ok(beforeCompact && afterCompact);
    const branch: any[] = [userEntry];
    const ctx = context(branch, {
      model: openAIModel,
      modelRegistry: {
        find: () => openAIModel,
        getProvider: () => undefined,
        getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "key" }),
      },
    });
    const previousFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls++;
      throw new Error("focused compaction must not call the remote endpoint");
    }) as typeof fetch;
    try {
      assert.equal(await beforeCompact({
        ...compactEvent(branch),
        customInstructions: "Preserve only deployment details.",
      }, ctx), undefined);
      const compactionEntry = {
        type: "compaction",
        id: "c-focused",
        parentId: "u1",
        timestamp,
        summary: "focused local summary",
        firstKeptEntryId: "u1",
        tokensBefore: 900,
      };
      branch.push(compactionEntry);
      await afterCompact({ reason: "manual", willRetry: false, compactionEntry }, ctx);
    } finally {
      globalThis.fetch = previousFetch;
    }
    assert.equal(fetchCalls, 0);
    assert.deepEqual(appended, []);
  });
});

test("branches sharing the latest compaction can reuse its remote attachment", () => {
  const handlers = setup();
  const beforeRequest = handlers.get("before_provider_request");
  assert.ok(beforeRequest);
  const formal = {
    type: "compaction", id: "c-shared", parentId: "u1", timestamp,
    summary: "summary", firstKeptEntryId: "u1", tokensBefore: 900,
  };
  const remote = {
    type: "custom", id: "r-sibling", parentId: "c-shared", timestamp,
    customType: REMOTE_ENTRY_TYPE,
    data: {
      implementation: "responses_compaction_v2",
      provider: "openai",
      api: "openai-responses",
      model: "gpt-test",
      baseUrl: "https://different-endpoint.example/v1",
      replacementHistory: [{ type: "compaction", encrypted_content: "opaque" }],
      compactionEntryId: "c-shared",
      coverageThroughEntryId: "u1",
    },
  };
  const branch = [userEntry, formal];
  const ctx = context(branch, {
    model: openAIModel,
    sessionManager: {
      getLeafId: () => "c-shared",
      getBranch: () => branch,
      getEntries: () => [...branch, remote],
      getSessionId: () => "session",
    },
  });
  const payload = { input: [{ type: "message", role: "user", content: "local" }] };
  const first = beforeRequest({ payload }, ctx);
  const second = beforeRequest({ payload }, ctx);
  assert.deepEqual(first?.input, remote.data.replacementHistory);
  assert.deepEqual(second?.input, remote.data.replacementHistory);
});

test("thinking-level changes invalidate the cached request shape", async () => {
  await withAgentDir(undefined, async () => {
    const handlers = setup();
    const beforeRequest = handlers.get("before_provider_request");
    const thinkingLevelSelect = handlers.get("thinking_level_select");
    const beforeCompact = handlers.get("session_before_compact");
    const afterCompact = handlers.get("session_compact");
    assert.ok(beforeRequest && thinkingLevelSelect && beforeCompact && afterCompact);

    const branch: any[] = [userEntry];
    const ctx = context(branch, {
      model: openAIModel,
      thinkingLevel: "low",
      modelRegistry: {
        find: () => openAIModel,
        getProvider: () => undefined,
        getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "key" }),
      },
    });
    beforeRequest({ payload: { input: [], reasoning: { effort: "high", summary: "auto" } } }, ctx);
    thinkingLevelSelect({ level: "low", previousLevel: "high" }, ctx);

    const previousFetch = globalThis.fetch;
    let requestBody: any;
    globalThis.fetch = (async (_input, init) => {
      requestBody = JSON.parse(String(init?.body));
      const sse = [
        'data: {"type":"response.output_item.done","item":{"type":"compaction","encrypted_content":"opaque"}}',
        "",
        'data: {"type":"response.completed","response":{}}',
        "",
      ].join("\n");
      return new Response(sse, { status: 200 });
    }) as typeof fetch;
    try {
      assert.equal(await beforeCompact(compactEvent(branch), ctx), undefined);
      const compactionEntry = {
        type: "compaction", id: "c-thinking", parentId: "u1", timestamp,
        summary: "local", firstKeptEntryId: "u1", tokensBefore: 900,
      };
      branch.push(compactionEntry);
      await afterCompact({ reason: "manual", willRetry: false, compactionEntry }, ctx);
    } finally {
      globalThis.fetch = previousFetch;
    }
    assert.equal(requestBody.reasoning.effort, "low");
  });
});
