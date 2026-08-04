import assert from "node:assert/strict";
import test from "node:test";
import {
  findActiveRemoteCheckpoint,
  hasForeignAssistantTurn,
  messagesAfterCoverage,
  REMOTE_ENTRY_TYPE,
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

function message(
  id: string,
  parentId: string | null,
  role: "user" | "assistant",
  text: string,
  identity = {
    provider: "openai-codex",
    api: "openai-codex-responses",
    model: "gpt-test",
  },
) {
  return {
    type: "message" as const,
    id,
    parentId,
    timestamp,
    message: role === "user"
      ? { role, content: text, timestamp: 1 }
      : {
          role,
          content: [{ type: "text" as const, text }],
          timestamp: 1,
          ...identity,
          stopReason: "stop" as const,
          usage: {
            input: 1,
            output: 1,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 2,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
        },
  };
}

function compaction(id: string, parentId: string) {
  return {
    type: "compaction" as const,
    id,
    parentId,
    timestamp,
    summary: `summary ${id}`,
    firstKeptEntryId: "u1",
    tokensBefore: 10,
  };
}

function attachment(id: string, parentId: string, compactionEntryId: string) {
  return {
    type: "custom" as const,
    id,
    parentId,
    timestamp,
    customType: REMOTE_ENTRY_TYPE,
    data: { ...remote, compactionEntryId, coverageThroughEntryId: "u1" },
  };
}

test("remote attachment must bind to the latest formal compaction", () => {
  const branch = [
    message("u1", null, "user", "old"),
    compaction("c1", "u1"),
    attachment("r1", "c1", "c1"),
  ];
  assert.equal(findActiveRemoteCheckpoint(branch)?.checkpointId, "r1");

  branch.push(compaction("c2", "r1"));
  assert.equal(findActiveRemoteCheckpoint(branch), undefined);
  branch.push(attachment("r2", "c2", "c1"));
  assert.equal(findActiveRemoteCheckpoint(branch), undefined);
  branch.push(attachment("r3", "r2", "c2"));
  assert.equal(findActiveRemoteCheckpoint(branch)?.checkpointId, "r3");
});

test("an attachment bound to the latest branch compaction can live outside the branch", () => {
  const branch = [
    message("u1", null, "user", "old"),
    compaction("c1", "u1"),
  ];
  const allEntries = [...branch, attachment("r1", "c1", "c1")];
  assert.equal(findActiveRemoteCheckpoint(branch, allEntries)?.checkpointId, "r1");
});

test("malformed and missing-coverage attachments are ignored", () => {
  const branch: any[] = [
    message("u1", null, "user", "old"),
    compaction("c1", "u1"),
    {
      type: "custom" as const,
      id: "bad",
      parentId: "c1",
      timestamp,
      customType: REMOTE_ENTRY_TYPE,
      data: { implementation: "responses_compaction_v2", compactionEntryId: "c1" },
    },
  ];
  assert.equal(findActiveRemoteCheckpoint(branch), undefined);

  branch.push({
    ...attachment("missing", "bad", "c1"),
    data: { ...remote, compactionEntryId: "c1", coverageThroughEntryId: "unknown" },
  });
  assert.equal(findActiveRemoteCheckpoint(branch), undefined);
});

test("messages after remote coverage are reconstructed without the local summary", () => {
  const branch = [
    message("u1", null, "user", "old"),
    compaction("c1", "u1"),
    attachment("r1", "c1", "c1"),
    message("u2", "r1", "user", "continue"),
    message("a2", "u2", "assistant", "new reply"),
  ];
  const checkpoint = findActiveRemoteCheckpoint(branch);
  assert.ok(checkpoint);
  const tail = messagesAfterCoverage(branch, checkpoint);
  assert.deepEqual(tail.map((entry) => entry.role), ["user", "assistant"]);
  assert.match(JSON.stringify(tail), /continue/);
  assert.match(JSON.stringify(tail), /new reply/);
  assert.doesNotMatch(JSON.stringify(tail), /summary c1/);
});

test("foreign assistant turns disable a remote replay", () => {
  const identity = {
    provider: remote.provider,
    api: remote.api,
    model: remote.model,
    baseUrl: remote.baseUrl,
  };
  assert.equal(hasForeignAssistantTurn([
    message("a1", null, "assistant", "same").message,
  ], identity), false);
  assert.equal(hasForeignAssistantTurn([
    message("a2", null, "assistant", "foreign", {
      provider: "deepseek",
      api: "anthropic-messages",
      model: "deepseek-v4",
    }).message,
  ], identity), true);
});

test("legacy shadow entries do not affect remote replay", () => {
  const branch = [
    message("u1", null, "user", "old"),
    compaction("c1", "u1"),
    attachment("r1", "c1", "c1"),
    {
      type: "custom" as const,
      id: "legacy",
      parentId: "r1",
      timestamp,
      customType: "pi-smart-compaction-shadow",
      data: { malformed: true },
    },
  ];
  assert.equal(findActiveRemoteCheckpoint(branch)?.checkpointId, "r1");
});
