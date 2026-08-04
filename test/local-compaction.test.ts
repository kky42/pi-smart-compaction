import assert from "node:assert/strict";
import test from "node:test";
import type { Model } from "@earendil-works/pi-ai";
import {
  isAbortFailure,
  runLocalCompaction,
  type CompactionPreparation,
} from "../src/local-compaction.ts";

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
  const result = await runLocalCompaction({
    target: { model: currentModel, reasoningEffort: "low" },
    preparation,
    ctx: {
      modelRegistry: {
        find: () => undefined,
        getApiKeyAndHeaders: async () => ({
          ok: true,
          apiKey: "key",
          headers: { x: "y" },
          env: { A: "B" },
        }),
        getProvider: () => ({
          marker: "provider",
          streamSimple(this: { marker: string }) {
            assert.equal(this.marker, "provider");
          },
        }),
      } as never,
    },
    customInstructions: "preserve decisions",
    compactFn: (async (...args: unknown[]) => {
      calls.push(args);
      return { summary: "summary", firstKeptEntryId: "keep", tokensBefore: 900 };
    }) as never,
  });
  assert.equal(result.summary, "summary");
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], preparation);
  assert.equal(calls[0][1], currentModel);
  assert.equal(calls[0][2], "key");
  assert.deepEqual(calls[0][3], { x: "y" });
  assert.equal(calls[0][4], "preserve decisions");
  assert.equal(calls[0][6], "low");
  assert.equal(typeof calls[0][7], "function");
  (calls[0][7] as () => void)();
  assert.deepEqual(calls[0][8], { A: "B" });
});

test("authentication failures remain failures for Pi to handle", async () => {
  await assert.rejects(() => runLocalCompaction({
    target: { model: currentModel, reasoningEffort: "low" },
    preparation,
    ctx: {
      modelRegistry: {
        getApiKeyAndHeaders: async () => ({ ok: false, error: "missing auth" }),
      } as never,
    },
  }), /missing auth/);
});

test("abort failures are distinguished from ordinary local failures", () => {
  const controller = new AbortController();
  assert.equal(isAbortFailure(new Error("request failed"), controller.signal), false);
  assert.equal(isAbortFailure(new Error("upstream operation was aborted"), controller.signal), false);
  assert.equal(isAbortFailure(new DOMException("aborted", "AbortError"), controller.signal), true);
  controller.abort();
  assert.equal(isAbortFailure(new Error("request failed"), controller.signal), true);
});
