import assert from "node:assert/strict";
import test from "node:test";
import type { Model } from "@earendil-works/pi-ai";
import { estimateTokens, type CompactionResult } from "@earendil-works/pi-coding-agent";
import {
  compactionTargetsEquivalent,
  configuredTargetMatchesCurrent,
  runConfiguredLocalCompaction,
  runCurrentLocalCompaction,
} from "../src/local-compaction.ts";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import smartCompactionExtension from "../src/index.ts";
import { estimateContextTokens, prepareMidTurnCompaction, type CompactionPreparation } from "../src/preparation.ts";

const currentModel: Model<any> = {
  id: "current",
  name: "Current",
  provider: "test",
  api: "openai-responses",
  baseUrl: "https://example.test/v1",
  reasoning: true,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 1000,
  maxTokens: 100,
};

const preparation: CompactionPreparation = {
  firstKeptEntryId: "keep",
  messagesToSummarize: [{ role: "user", content: "old", timestamp: 1 }],
  turnPrefixMessages: [],
  isSplitTurn: false,
  tokensBefore: 900,
  fileOps: { read: new Set(), written: new Set(), edited: new Set() },
  settings: { enabled: true, reserveTokens: 100, keepRecentTokens: 100 },
};

test("configured local compaction uses public compact inputs and resolved auth", async () => {
  const calls: unknown[][] = [];
  const result = await runConfiguredLocalCompaction({
    config: { reasoningEffort: "low" },
    preparation,
    ctx: {
      model: currentModel,
      thinkingLevel: "high",
      modelRegistry: {
        find: () => undefined,
        getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "key", headers: { x: "y" }, env: { A: "B" } }),
        getProvider: () => ({ marker: "provider", streamSimple(this: { marker: string }) { assert.equal(this.marker, "provider"); } }),
      } as never,
    },
    compactFn: (async (...args: unknown[]) => {
      calls.push(args);
      return { summary: "summary", firstKeptEntryId: "keep", tokensBefore: 900 };
    }) as never,
  });
  assert.equal(result.result.summary, "summary");
  assert.equal(result.target.reasoningEffort, "low");
  assert.equal(calls.length, 1);
  assert.equal(calls[0][2], "key");
  assert.deepEqual(calls[0][3], { x: "y" });
  assert.equal(typeof calls[0][7], "function");
  (calls[0][7] as () => void)();
  assert.deepEqual(calls[0][8], { A: "B" });
});

test("equivalent configured and current targets are deduplicated", () => {
  const registry = { find: () => ({ ...currentModel, baseUrl: "https://example.test/v1/" }) } as never;
  assert.equal(configuredTargetMatchesCurrent(
    { model: "test/current", reasoningEffort: "medium" },
    { model: currentModel, thinkingLevel: "medium", modelRegistry: registry },
  ), true);
  assert.equal(compactionTargetsEquivalent(
    { model: currentModel, reasoningEffort: "low" },
    { model: currentModel, reasoningEffort: "high" },
  ), false);
});

test("a configured failure can hand off to a single current-model attempt", async () => {
  let currentCalls = 0;
  await assert.rejects(() => runConfiguredLocalCompaction({
    config: { model: "missing/model" },
    preparation,
    ctx: {
      model: currentModel,
      thinkingLevel: "medium",
      modelRegistry: { find: () => undefined } as never,
    },
  }));

  const fallback = await runCurrentLocalCompaction({
    preparation,
    ctx: {
      model: currentModel,
      thinkingLevel: "medium",
      modelRegistry: { getApiKeyAndHeaders: async () => ({ ok: true }) } as never,
    },
    compactFn: (async () => {
      currentCalls++;
      return { summary: "fallback", firstKeptEntryId: "keep", tokensBefore: 900 } satisfies CompactionResult;
    }) as never,
  });
  assert.equal(fallback.result.summary, "fallback");
  assert.equal(currentCalls, 1);
});

test("formal custom failure returns undefined and abort returns cancel", async () => {
  const oldAgentDir = process.env.PI_CODING_AGENT_DIR;
  const agentDir = mkdtempSync(join(tmpdir(), "smart-compaction-formal-"));
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(join(agentDir, "compaction.json"), '{"reasoningEffort":"low"}');
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    const handlers = new Map<string, (...args: any[]) => any>();
    smartCompactionExtension({
      on: (name: string, handler: (...args: any[]) => any) => handlers.set(name, handler),
      registerEntryRenderer: () => {},
      getAllTools: () => [], getActiveTools: () => [], appendEntry: () => {},
    } as never);
    const handler = handlers.get("session_before_compact");
    assert.ok(handler);
    const branch = [{
      type: "message", id: "u1", parentId: null, timestamp: "2026-01-01T00:00:00Z",
      message: { role: "user", content: "old", timestamp: 1 },
    }];
    const context = {
      cwd: agentDir,
      model: currentModel,
      thinkingLevel: "medium",
      modelRegistry: { getApiKeyAndHeaders: async () => ({ ok: false, error: "missing auth" }) },
      sessionManager: {
        getLeafId: () => "u1", getBranch: () => branch, getSessionId: () => "session",
      },
      isProjectTrusted: () => false,
      getSystemPrompt: () => "system",
      hasUI: false,
      ui: { notify: () => {} },
    };
    const event = {
      preparation, branchEntries: branch, reason: "manual", willRetry: false,
      signal: new AbortController().signal,
    };
    assert.equal(await handler(event, context), undefined);

    const controller = new AbortController();
    controller.abort();
    assert.deepEqual(await handler({ ...event, signal: controller.signal }, context), { cancel: true });
  } finally {
    if (oldAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = oldAgentDir;
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("token estimation uses assistant usage plus trailing messages", () => {
  const messages = [
    { role: "user" as const, content: "old", timestamp: 1 },
    {
      role: "assistant" as const,
      content: [{ type: "text" as const, text: "reply" }],
      provider: "test",
      api: "openai-responses",
      model: "current",
      usage: {
        input: 100,
        output: 10,
        cacheRead: 20,
        cacheWrite: 0,
        totalTokens: 130,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop" as const,
      timestamp: 2,
    },
    { role: "user" as const, content: "x".repeat(40), timestamp: 3 },
  ];
  assert.equal(estimateContextTokens(messages), 140);
});

test("token estimation ignores assistant usage before the latest compaction summary", () => {
  const oldUsage = {
    role: "assistant" as const,
    content: [{ type: "text" as const, text: "old" }],
    provider: "test", api: "openai-responses", model: "current", stopReason: "stop" as const,
    usage: { input: 50_000, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 50_001, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    timestamp: 1,
  };
  const effective = [
    oldUsage,
    { role: "compactionSummary" as const, summary: "small summary", tokensBefore: 50_001, timestamp: 2 },
    { role: "user" as const, content: "new", timestamp: 3 },
  ];
  const expected = effective.reduce((total, message) => total + estimateTokens(message), 0);
  assert.equal(estimateContextTokens(effective), expected);
  assert.ok(estimateContextTokens(effective) < 50_001);
});

test("token estimation uses valid assistant usage after a compaction boundary", () => {
  const messages = [
    { role: "assistant" as const, content: [{ type: "text" as const, text: "old" }], provider: "test", api: "openai-responses", model: "current", stopReason: "stop" as const, usage: { input: 999, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 1000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, timestamp: 1 },
    { role: "compactionSummary" as const, summary: "summary", tokensBefore: 1000, timestamp: 2 },
    { role: "assistant" as const, content: [{ type: "text" as const, text: "new" }], provider: "test", api: "openai-responses", model: "current", stopReason: "stop" as const, usage: { input: 20, output: 5, cacheRead: 5, cacheWrite: 0, totalTokens: 30, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, timestamp: 3 },
    { role: "user" as const, content: "x".repeat(40), timestamp: 4 },
  ];
  assert.equal(estimateContextTokens(messages), 40);
});

test("mid-turn preparation handles a trailing oversized tool-result batch", () => {
  const entries = [
    { type: "model_change", id: "m1", parentId: null, timestamp: "2026-01-01T00:00:00Z", provider: "test", modelId: "current" },
    { type: "thinking_level_change", id: "r1", parentId: "m1", timestamp: "2026-01-01T00:00:01Z", thinkingLevel: "high" },
    { type: "message", id: "u1", parentId: "r1", timestamp: "2026-01-01T00:00:02Z", message: { role: "user", content: "run the tool", timestamp: 1 } },
    { type: "message", id: "a1", parentId: "u1", timestamp: "2026-01-01T00:00:03Z", message: {
      role: "assistant", provider: "test", api: "openai-responses", model: "current", stopReason: "toolUse",
      usage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 110, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      content: [{ type: "toolCall", id: "c1", name: "bash", arguments: { command: "generate" } }], timestamp: 2,
    } },
    { type: "message", id: "t1", parentId: "a1", timestamp: "2026-01-01T00:00:04Z", message: { role: "toolResult", toolCallId: "c1", toolName: "bash", content: [{ type: "text", text: "x".repeat(40_000) }], isError: false, timestamp: 3 } },
  ] as never;
  const result = prepareMidTurnCompaction({
    entries,
    settings: { enabled: true, reserveTokens: 997_000, keepRecentTokens: 256 },
    effectiveMessages: [],
  });
  assert.ok(result);
  assert.equal(result.firstKeptEntryId, "a1");
  assert.equal(result.isSplitTurn, true);
  assert.deepEqual(result.turnPrefixMessages.map((message) => message.role), ["user"]);
});

test("mid-turn preparation supports a second oversized tool batch in the same turn", () => {
  const entries = [
    { type: "model_change", id: "m1", parentId: null, timestamp: "2026-01-01T00:00:00Z", provider: "test", modelId: "current" },
    { type: "message", id: "u1", parentId: "m1", timestamp: "2026-01-01T00:00:01Z", message: { role: "user", content: "run both tools", timestamp: 1 } },
    { type: "message", id: "a1", parentId: "u1", timestamp: "2026-01-01T00:00:02Z", message: {
      role: "assistant", provider: "test", api: "openai-responses", model: "current", stopReason: "toolUse",
      usage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 110, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      content: [{ type: "toolCall", id: "c1", name: "bash", arguments: { command: "first" } }], timestamp: 2,
    } },
    { type: "message", id: "t1", parentId: "a1", timestamp: "2026-01-01T00:00:03Z", message: { role: "toolResult", toolCallId: "c1", toolName: "bash", content: [{ type: "text", text: "first result" }], isError: false, timestamp: 3 } },
    { type: "custom", id: "s1", parentId: "t1", timestamp: "2026-01-01T00:00:04Z", customType: "pi-smart-compaction-shadow", data: {} },
    { type: "message", id: "a2", parentId: "s1", timestamp: "2026-01-01T00:00:05Z", message: {
      role: "assistant", provider: "test", api: "openai-responses", model: "current", stopReason: "toolUse",
      usage: { input: 200, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 210, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      content: [{ type: "toolCall", id: "c2", name: "bash", arguments: { command: "second" } }], timestamp: 4,
    } },
    { type: "message", id: "t2", parentId: "a2", timestamp: "2026-01-01T00:00:06Z", message: { role: "toolResult", toolCallId: "c2", toolName: "bash", content: [{ type: "text", text: "x".repeat(40_000) }], isError: false, timestamp: 5 } },
  ] as never;
  const result = prepareMidTurnCompaction({
    entries,
    settings: { enabled: true, reserveTokens: 997_000, keepRecentTokens: 256 },
    effectiveMessages: [],
    previousBoundary: {
      summary: "first checkpoint",
      firstKeptEntryId: "a1",
      entryIndex: 4,
    },
  });
  assert.ok(result);
  assert.equal(result.firstKeptEntryId, "a2");
  assert.equal(result.isSplitTurn, false);
  assert.equal(result.previousSummary, "first checkpoint");
  assert.deepEqual(result.messagesToSummarize.map((message) => message.role), ["assistant", "toolResult"]);
  assert.deepEqual(result.turnPrefixMessages, []);
});

test("mid-turn preparation carries previous summary and cumulative file details", () => {
  const entries = [
    { type: "message", id: "u1", parentId: null, timestamp: "2026-01-01T00:00:00Z", message: { role: "user", content: "start", timestamp: 1 } },
    { type: "message", id: "a1", parentId: "u1", timestamp: "2026-01-01T00:00:01Z", message: {
      role: "assistant", provider: "test", api: "openai-responses", model: "current", stopReason: "toolUse",
      usage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 110, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      content: [{ type: "toolCall", id: "c1", name: "edit", arguments: { path: "src/new.ts", edits: [] } }], timestamp: 2,
    } },
    { type: "message", id: "t1", parentId: "a1", timestamp: "2026-01-01T00:00:02Z", message: { role: "toolResult", toolCallId: "c1", toolName: "edit", content: [{ type: "text", text: "ok" }], isError: false, timestamp: 3 } },
    { type: "message", id: "u2", parentId: "t1", timestamp: "2026-01-01T00:00:03Z", message: { role: "user", content: "recent", timestamp: 4 } },
  ] as never;
  const result = prepareMidTurnCompaction({
    entries,
    settings: { enabled: true, reserveTokens: 100, keepRecentTokens: 1 },
    effectiveMessages: [],
    previousBoundary: {
      summary: "previous",
      firstKeptEntryId: "u1",
      details: { readFiles: ["README.md"], modifiedFiles: ["old.ts"] },
      entryIndex: 0,
    },
  });
  assert.ok(result);
  assert.equal(result.previousSummary, "previous");
  assert.ok(result.fileOps.read.has("README.md"));
  assert.ok(result.fileOps.edited.has("old.ts"));
  assert.ok(result.fileOps.edited.has("src/new.ts"));
});
