import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Model } from "@earendil-works/pi-ai";
import smartCompactionExtension from "../src/index.ts";
import { SHADOW_ENTRY_TYPE } from "../src/checkpoint.ts";

const model: Model<any> = {
  id: "current", name: "Current", provider: "test", api: "test-api",
  baseUrl: "https://example.test/v1", reasoning: true, input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 1000, maxTokens: 100,
};
const timestamp = "2026-01-01T00:00:00Z";
const userEntry = {
  type: "message", id: "u1", parentId: null, timestamp,
  message: { role: "user", content: "old", timestamp: 1 },
};
const shadowEntry = {
  type: "custom", id: "s1", parentId: "u1", timestamp,
  customType: SHADOW_ENTRY_TYPE,
  data: {
    summary: "summary", firstKeptEntryId: "u1", tokensBefore: 900,
    sourceLeafId: "u1", coverageThroughEntryId: "u1",
    localModel: { provider: "test", model: "current", reasoningEffort: "low" },
  },
};

function setup() {
  const handlers = new Map<string, (...args: any[]) => any>();
  smartCompactionExtension({
    on: (name: string, handler: (...args: any[]) => any) => handlers.set(name, handler),
    registerEntryRenderer: () => {},
    getAllTools: () => [], getActiveTools: () => [], appendEntry: () => {},
  } as never);
  return handlers;
}

function context(branch: any[], overrides: Record<string, unknown> = {}) {
  return {
    cwd: process.cwd(), model, thinkingLevel: "medium", signal: undefined,
    modelRegistry: {
      find: () => model,
      getProvider: () => undefined,
      getApiKeyAndHeaders: async () => ({ ok: true }),
    },
    sessionManager: {
      getLeafId: () => branch.at(-1)?.id ?? null,
      getBranch: () => branch,
      getSessionId: () => "session",
    },
    isProjectTrusted: () => false, getSystemPrompt: () => "system",
    isIdle: () => true, compact: () => {}, hasUI: false, ui: { notify: () => {} },
    ...overrides,
  };
}

test("an already-aborted formal request cancels before no-config or shadow handling", async () => {
  const handler = setup().get("session_before_compact");
  assert.ok(handler);
  const controller = new AbortController();
  controller.abort();
  for (const branch of [[userEntry], [userEntry, shadowEntry]]) {
    const result = await handler({
      branchEntries: branch, reason: "manual", preparation: {}, signal: controller.signal,
    }, context(branch));
    assert.deepEqual(result, { cancel: true });
  }
});

test("manual compaction refreshes an oversized shadow even when automatic compaction is disabled", async () => {
  const previous = process.env.PI_CODING_AGENT_DIR;
  const dir = mkdtempSync(join(tmpdir(), "smart-compaction-shadow-refresh-"));
  process.env.PI_CODING_AGENT_DIR = dir;
  writeFileSync(join(dir, "settings.json"), JSON.stringify({
    compaction: { enabled: false, reserveTokens: 500, keepRecentTokens: 100 },
  }));
  try {
    const handler = setup().get("session_before_compact");
    assert.ok(handler);
    const largeUser = {
      ...userEntry,
      message: { role: "user", content: "x".repeat(4_000), timestamp: 1 },
    };
    const finalAssistant = {
      type: "message", id: "a1", parentId: "s1", timestamp,
      message: {
        role: "assistant", provider: "test", api: "test-api", model: "current",
        content: [{ type: "text", text: "done" }], stopReason: "stop",
        usage: { input: 900, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 910, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        timestamp: 2,
      },
    };
    const branch = [largeUser, shadowEntry, finalAssistant];
    const result = await handler({
      branchEntries: branch, reason: "manual", preparation: {},
      signal: new AbortController().signal,
    }, context(branch));
    assert.equal(result, undefined);
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("agent_settled waits for formalization and skips it when the agent is busy", async () => {
  const handler = setup().get("agent_settled");
  assert.ok(handler);
  const branch = [userEntry, shadowEntry];
  let idle = false;
  let compactCalls = 0;
  let options: { onError(): void } | undefined;
  const ctx = context(branch, {
    isIdle: () => idle,
    compact: (value: { onError(): void }) => { compactCalls++; options = value; },
  });
  await handler({}, ctx);
  assert.equal(compactCalls, 0);

  idle = true;
  let settled = false;
  const pending = handler({}, ctx).then(() => { settled = true; });
  await Promise.resolve();
  assert.equal(compactCalls, 1);
  assert.equal(settled, false);
  options?.onError();
  await pending;
  assert.equal(settled, true);
});

test("a stream failure after HTTP 200 disables the active remote checkpoint", () => {
  const handlers = setup();
  const beforeRequest = handlers.get("before_provider_request");
  const afterResponse = handlers.get("after_provider_response");
  const messageEnd = handlers.get("message_end");
  assert.ok(beforeRequest && afterResponse && messageEnd);
  const codexModel = {
    ...model,
    id: "gpt-test",
    provider: "openai-codex",
    api: "openai-codex-responses",
    baseUrl: "https://chatgpt.com/backend-api",
  } as Model<any>;
  const formal = {
    type: "compaction", id: "c1", parentId: "u1", timestamp,
    summary: "summary", firstKeptEntryId: "u1", tokensBefore: 900,
  };
  const remote = {
    type: "custom", id: "r1", parentId: "c1", timestamp,
    customType: "pi-smart-compaction-remote",
    data: {
      implementation: "responses_compaction_v2",
      provider: "openai-codex",
      api: "openai-codex-responses",
      model: "gpt-test",
      baseUrl: "https://chatgpt.com/backend-api",
      replacementHistory: [{ type: "compaction", encrypted_content: "opaque" }],
      compactionEntryId: "c1",
      coverageThroughEntryId: "u1",
    },
  };
  const nextUser = {
    type: "message", id: "u2", parentId: "r1", timestamp,
    message: { role: "user", content: "continue", timestamp: 2 },
  };
  const branch = [userEntry, formal, remote, nextUser];
  const ctx = context(branch, { model: codexModel });
  const first = beforeRequest({ payload: { input: [{ type: "message", role: "user", content: "local" }] } }, ctx);
  assert.ok(first);
  afterResponse({ status: 200, headers: {} }, ctx);
  messageEnd({ message: { role: "assistant", content: [], stopReason: "error" } }, ctx);
  const second = beforeRequest({ payload: { input: [{ type: "message", role: "user", content: "local" }] } }, ctx);
  assert.equal(second, undefined);
});

test("formal compaction skips an extension request for the built-in target", async () => {
  const previous = process.env.PI_CODING_AGENT_DIR;
  const dir = mkdtempSync(join(tmpdir(), "smart-compaction-dedup-"));
  process.env.PI_CODING_AGENT_DIR = dir;
  writeFileSync(join(dir, "compaction.json"), JSON.stringify({
    model: "test/current", reasoningEffort: "medium",
  }));
  try {
    const handler = setup().get("session_before_compact");
    assert.ok(handler);
    let authCalls = 0;
    const ctx = context([userEntry], {
      modelRegistry: {
        find: () => model,
        getProvider: () => undefined,
        getApiKeyAndHeaders: async () => { authCalls++; return { ok: true }; },
      },
    });
    const result = await handler({
      branchEntries: [userEntry], reason: "manual", preparation: {},
      signal: new AbortController().signal,
    }, ctx);
    assert.equal(result, undefined);
    assert.equal(authCalls, 0);
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});
