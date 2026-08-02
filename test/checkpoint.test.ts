import assert from "node:assert/strict";
import test from "node:test";
import {
  buildEffectiveLocalMessages,
  findActiveRemoteCheckpoint,
  findValidShadow,
  REMOTE_ENTRY_TYPE,
  SHADOW_ENTRY_TYPE,
} from "../src/checkpoint.ts";

const timestamp = "2026-01-01T00:00:00.000Z";
const remote = {
  implementation: "responses_compaction_v2" as const,
  provider: "openai-codex",
  api: "openai-codex-responses",
  model: "gpt-test",
  baseUrl: "https://chatgpt.com/backend-api",
  replacementHistory: [{ type: "compaction", encrypted_content: "opaque" }],
};

function message(id: string, parentId: string | null, role: "user" | "assistant", text: string) {
  return {
    type: "message" as const,
    id,
    parentId,
    timestamp,
    message: role === "user"
      ? { role, content: text, timestamp: 1 }
      : {
          role, content: [{ type: "text" as const, text }], timestamp: 1,
          provider: "openai-codex", api: "openai-codex-responses", model: "gpt-test",
          stopReason: "stop" as const,
          usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        },
  };
}

test("latest valid shadow replays local summary and retained tail", () => {
  const branch = [
    message("u1", null, "user", "old"),
    message("a1", "u1", "assistant", "old reply"),
    message("u2", "a1", "user", "retained"),
    {
      type: "custom" as const, id: "s1", parentId: "u2", timestamp,
      customType: SHADOW_ENTRY_TYPE,
      data: {
        summary: "canonical summary", firstKeptEntryId: "u2", tokensBefore: 900,
        sourceLeafId: "u2", coverageThroughEntryId: "u2",
        localModel: { provider: "test", model: "small", reasoningEffort: "low" },
        remote,
      },
    },
    message("a2", "s1", "assistant", "new reply"),
  ];
  const shadow = findValidShadow(branch);
  assert.ok(shadow);
  const effective = buildEffectiveLocalMessages(branch, shadow);
  assert.equal((effective[0] as { summary?: string }).summary, "canonical summary");
  assert.match(JSON.stringify(effective), /retained/);
  assert.match(JSON.stringify(effective), /new reply/);
  assert.doesNotMatch(JSON.stringify(effective), /old reply/);
});

test("a newer formal compaction invalidates an old shadow", () => {
  const branch = [
    message("u1", null, "user", "old"),
    {
      type: "custom" as const, id: "s1", parentId: "u1", timestamp,
      customType: SHADOW_ENTRY_TYPE,
      data: {
        summary: "summary", firstKeptEntryId: "u1", tokensBefore: 10,
        sourceLeafId: "u1", coverageThroughEntryId: "u1",
        localModel: { provider: "test", model: "small", reasoningEffort: "off" },
      },
    },
    { type: "compaction" as const, id: "c1", parentId: "s1", timestamp, summary: "formal", firstKeptEntryId: "u1", tokensBefore: 10 },
  ];
  assert.equal(findValidShadow(branch), undefined);
});

test("remote attachment must bind to the latest formal compaction", () => {
  const branch = [
    message("u1", null, "user", "old"),
    { type: "compaction" as const, id: "c1", parentId: "u1", timestamp, summary: "one", firstKeptEntryId: "u1", tokensBefore: 10 },
    {
      type: "custom" as const, id: "r1", parentId: "c1", timestamp,
      customType: REMOTE_ENTRY_TYPE,
      data: { ...remote, compactionEntryId: "c1", coverageThroughEntryId: "u1" },
    },
  ];
  assert.equal(findActiveRemoteCheckpoint(branch)?.checkpointId, "r1");
  branch.push({ type: "compaction", id: "c2", parentId: "r1", timestamp, summary: "two", firstKeptEntryId: "u1", tokensBefore: 10 });
  assert.equal(findActiveRemoteCheckpoint(branch), undefined);
});

test("a newer local-only shadow is a remote replay barrier", () => {
  const branch = [
    message("u1", null, "user", "old"),
    { type: "compaction" as const, id: "c1", parentId: "u1", timestamp, summary: "one", firstKeptEntryId: "u1", tokensBefore: 10 },
    {
      type: "custom" as const, id: "r1", parentId: "c1", timestamp,
      customType: REMOTE_ENTRY_TYPE,
      data: { ...remote, compactionEntryId: "c1", coverageThroughEntryId: "u1" },
    },
    message("u2", "r1", "user", "new"),
    {
      type: "custom" as const, id: "s2", parentId: "u2", timestamp,
      customType: SHADOW_ENTRY_TYPE,
      data: {
        summary: "local only", firstKeptEntryId: "u2", tokensBefore: 20,
        sourceLeafId: "u2", coverageThroughEntryId: "u2",
        localModel: { provider: "test", model: "small", reasoningEffort: "off" },
      },
    },
  ];
  assert.equal(findActiveRemoteCheckpoint(branch), undefined);
});

test("malformed custom entries are ignored", () => {
  const branch = [message("u1", null, "user", "old"), {
    type: "custom" as const, id: "bad", parentId: "u1", timestamp,
    customType: SHADOW_ENTRY_TYPE, data: { summary: "placeholder" },
  }];
  assert.equal(findValidShadow(branch), undefined);
});
