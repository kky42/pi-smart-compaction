import assert from "node:assert/strict";
import test from "node:test";
import type { Model } from "@earendil-works/pi-ai";
import {
  buildRemoteCompactionHeaders,
  buildRemoteCompactionHistory,
  buildRemoteCompactionRequestBody,
  callRemoteCompaction,
  isDirectOpenAIResponsesModel,
  isOpenAICodexResponsesModel,
  isRemoteCompactionData,
  messagesToResponseItems,
  parseRemoteCompactionEvents,
  parseSseData,
  remoteCompactionEndpointUrl,
  remoteIdentityMatches,
} from "../src/remote-compaction.ts";

function model(overrides: Partial<Model<any>> = {}): Model<any> {
  return {
    id: "gpt-test",
    name: "GPT Test",
    provider: "openai",
    api: "openai-responses",
    baseUrl: "https://api.openai.com/v1",
    reasoning: true,
    input: ["text"],
    cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0 },
    contextWindow: 1000,
    maxTokens: 100,
    ...overrides,
  };
}

test("eligibility depends only on provider and Responses API", () => {
  assert.equal(isDirectOpenAIResponsesModel(model()), true);
  assert.equal(isDirectOpenAIResponsesModel(model({ baseUrl: "https://proxy.example/v1" })), true);
  assert.equal(isDirectOpenAIResponsesModel(model({ baseUrl: "not a URL" })), true);
  assert.equal(isDirectOpenAIResponsesModel(model({ provider: "other" })), false);
  assert.equal(isDirectOpenAIResponsesModel(model({ api: "openai-completions" })), false);

  const codex = { provider: "openai-codex", api: "openai-codex-responses" } as const;
  assert.equal(isOpenAICodexResponsesModel(model({ ...codex, baseUrl: "https://proxy.example" })), true);
  assert.equal(isOpenAICodexResponsesModel(model({ ...codex, baseUrl: "not a URL" })), true);
  assert.equal(isOpenAICodexResponsesModel(model({ ...codex, provider: "other" })), false);
});

test("remote identity matches provider, API, and model but not endpoint", () => {
  const identity = {
    provider: "openai",
    api: "openai-responses",
    model: "gpt-test",
    baseUrl: "https://old.example/v1",
  };
  assert.equal(remoteIdentityMatches(identity, model()), true);
  assert.equal(remoteIdentityMatches(identity, model({ id: "other" })), false);
  assert.equal(remoteIdentityMatches(identity, model({ provider: "other" })), false);
});

test("builds direct, custom, and Codex Responses endpoints", () => {
  assert.equal(remoteCompactionEndpointUrl(model()), "https://api.openai.com/v1/responses");
  assert.equal(
    remoteCompactionEndpointUrl(model({ baseUrl: "https://proxy.example/openai" })),
    "https://proxy.example/openai/v1/responses",
  );
  assert.equal(
    remoteCompactionEndpointUrl(model({ provider: "openai-codex", api: "openai-codex-responses", baseUrl: "https://chatgpt.com/backend-api" })),
    "https://chatgpt.com/backend-api/codex/responses",
  );
});

test("request body uses compaction_trigger without context_management", () => {
  const body = buildRemoteCompactionRequestBody({
    model: model(), input: [{ type: "message", role: "user", content: "hi" }],
    instructions: "system", tools: [], parallelToolCalls: true,
    reasoning: { effort: "high", summary: "auto" },
  });
  assert.deepEqual((body.input as unknown[]).at(-1), { type: "compaction_trigger" });
  assert.equal(body.store, false);
  assert.equal("context_management" in body, false);
  assert.deepEqual(body.include, ["reasoning.encrypted_content"]);
});

test("headers preserve auth, feature, identity and Codex account", () => {
  const direct = buildRemoteCompactionHeaders({ model: model(), apiKey: "sk-test", sessionId: "session" });
  assert.equal(direct.authorization, "Bearer sk-test");
  assert.equal(direct["x-codex-beta-features"], "remote_compaction_v2");
  assert.equal(direct.session_id, "session");

  const payload = Buffer.from(JSON.stringify({
    "https://api.openai.com/auth": { chatgpt_account_id: "acct" },
  })).toString("base64url");
  const token = `x.${payload}.y`;
  const codex = buildRemoteCompactionHeaders({
    model: model({ provider: "openai-codex", api: "openai-codex-responses", baseUrl: "https://chatgpt.com/backend-api" }),
    apiKey: token,
  });
  assert.equal(codex["chatgpt-account-id"], "acct");
  assert.equal(codex["OpenAI-Beta"], "responses=experimental");
});

test("SSE parser requires completion and exactly one artifact", () => {
  const events = parseSseData(
    'data: {"type":"response.output_item.done","item":{"type":"compaction","encrypted_content":"opaque"}}\r\n\r\n' +
    'data: {"type":"response.completed","response":{"usage":{"input_tokens":10,"output_tokens":2,"total_tokens":12}}}\r\n\r\n',
  );
  const parsed = parseRemoteCompactionEvents(events);
  assert.equal(parsed.compactionItem.type, "compaction");
  assert.throws(() => parseRemoteCompactionEvents([{ type: "response.completed", response: {} }]), /exactly one/);
  assert.throws(() => parseRemoteCompactionEvents([{ type: "response.output_item.done", item: parsed.compactionItem }]), /before response.completed/);
  assert.throws(() => parseRemoteCompactionEvents([
    { type: "response.output_item.done", item: parsed.compactionItem },
    { type: "response.output_item.done", item: parsed.compactionItem },
    { type: "response.completed", response: {} },
  ]), /got 2/);
});

test("SSE and compaction artifacts fail closed when malformed", () => {
  assert.throws(() => parseSseData("data: {not-json}\n\n"), /malformed SSE/);
  assert.throws(() => parseRemoteCompactionEvents([
    { type: "response.output_item.done", item: { type: "compaction", encrypted_content: "" } },
    { type: "response.completed", response: {} },
  ]), /invalid compaction item/);
  assert.equal(isRemoteCompactionData({
    implementation: "responses_compaction_v2",
    provider: "openai",
    api: "openai-responses",
    model: "gpt-test",
    replacementHistory: [{ type: "compaction", encrypted_content: " " }],
  }), false);
});

test("assistant response conversion preserves signed phase boundaries", () => {
  const items = messagesToResponseItems([{
    role: "assistant",
    provider: "openai",
    api: "openai-responses",
    model: "gpt-test",
    stopReason: "stop",
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    content: [
      { type: "text", text: "work", textSignature: JSON.stringify({ phase: "commentary" }) },
      { type: "text", text: "answer", textSignature: JSON.stringify({ phase: "final_answer" }) },
    ],
    timestamp: 1,
  }]);
  assert.deepEqual(items.map((item) => item.type === "message" ? [item.phase, item.content] : []), [
    ["commentary", [{ type: "output_text", text: "work" }]],
    ["final_answer", [{ type: "output_text", text: "answer" }]],
  ]);
});

test("remote history retains recent real users plus one opaque item", () => {
  const history = buildRemoteCompactionHistory([
    { type: "message", role: "user", content: [{ type: "input_text", text: "old" }] },
    { type: "message", role: "assistant", content: [{ type: "output_text", text: "reply" }] },
    { type: "message", role: "user", content: [{ type: "input_text", text: "new" }] },
  ], { type: "compaction", encrypted_content: "opaque" }, 10);
  assert.deepEqual(history.map((item) => item.type), ["message", "message", "compaction"]);
  assert.equal(history.filter((item) => item.type === "compaction").length, 1);
});

test("an abort signal cancels and settles a pending remote transport", async () => {
  const controller = new AbortController();
  let transportSettled = false;
  const pending = callRemoteCompaction({
    model: model(), apiKey: "key", input: [], tools: [], parallelToolCalls: true,
    keepRecentTokens: 10, signal: controller.signal,
    fetchFn: ((_input, init) => new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      const rejectAborted = () => {
        transportSettled = true;
        reject(signal?.reason);
      };
      if (signal?.aborted) rejectAborted();
      else signal?.addEventListener("abort", rejectAborted, { once: true });
    })) as typeof fetch,
  });
  controller.abort(new Error("cancel remote compaction"));
  await assert.rejects(pending, /cancel remote compaction/);
  assert.equal(transportSettled, true);
});

test("fetch transport parses a successful remote compaction", async () => {
  const sse = [
    'data: {"type":"response.output_item.done","item":{"type":"compaction","encrypted_content":"opaque"}}',
    '',
    'data: {"type":"response.completed","response":{"usage":{"input_tokens":10,"output_tokens":2,"total_tokens":12}}}',
    '',
  ].join("\n");
  const result = await callRemoteCompaction({
    model: model(), apiKey: "key", input: [{ type: "message", role: "user", content: "hi" }],
    tools: [], parallelToolCalls: true, keepRecentTokens: 10,
    fetchFn: async () => new Response(sse, { status: 200 }),
  });
  assert.equal(result.output.at(-1)?.type, "compaction");
  assert.equal("usage" in result, false);
});
