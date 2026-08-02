import assert from "node:assert/strict";
import test from "node:test";
import type { Model } from "@earendil-works/pi-ai";
import { extractRequestShape, rewriteProviderPayload } from "../src/openai.ts";

function model(provider = "openai", api = "openai-responses"): Model<any> {
  return {
    id: "gpt-test", name: "GPT Test", provider, api,
    baseUrl: provider === "openai" ? "https://api.openai.com/v1" : "https://chatgpt.com/backend-api",
    reasoning: true, input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 1000, maxTokens: 100,
  };
}

const artifact = { type: "compaction", encrypted_content: "opaque" };
const active = {
  checkpointId: "checkpoint",
  identity: {
    provider: "openai", api: "openai-responses", model: "gpt-test",
    baseUrl: "https://api.openai.com/v1",
  },
  explicitHistory: [artifact],
};

test("request shape extraction replaces absent reasoning and text with an empty shape", () => {
  assert.deepEqual(extractRequestShape({ input: [] }), { reasoning: undefined, text: undefined });
  assert.deepEqual(extractRequestShape({ reasoning: { effort: "high" }, text: { verbosity: "low" } }), {
    reasoning: { effort: "high" }, text: { verbosity: "low" },
  });
});

test("direct OpenAI replay always uses explicit history with local-only storage", () => {
  const result = rewriteProviderPayload({
    payload: {
      model: "gpt-test",
      input: [{ type: "message", role: "user", content: "local" }],
      previous_response_id: "old",
      store: true,
    },
    model: model(), active,
  });
  assert.ok(result);
  assert.deepEqual(result.payload.input, [artifact]);
  assert.equal("previous_response_id" in result.payload, false);
  assert.equal(result.payload.store, false);
});

test("replay sends the complete newly accumulated explicit history", () => {
  const user = { type: "message", role: "user", content: [{ type: "input_text", text: "two" }] };
  const result = rewriteProviderPayload({
    payload: { input: [{ type: "message", role: "user", content: "local" }], previous_response_id: "resp" },
    model: model(),
    active: { ...active, explicitHistory: [artifact, user] },
  });
  assert.ok(result);
  assert.deepEqual(result.payload.input, [artifact, user]);
  assert.equal(result.payload.store, false);
  assert.equal("previous_response_id" in result.payload, false);
});

test("Codex also keeps store false and emits full explicit history", () => {
  const codexModel = model("openai-codex", "openai-codex-responses");
  const result = rewriteProviderPayload({
    payload: { input: [{ type: "message", role: "user", content: "local" }], previous_response_id: "old" },
    model: codexModel,
    active: {
      ...active,
      identity: { provider: "openai-codex", api: "openai-codex-responses", model: "gpt-test", baseUrl: "https://chatgpt.com/backend-api" },
    },
  });
  assert.ok(result);
  assert.equal(result.payload.store, false);
  assert.equal("previous_response_id" in result.payload, false);
  assert.deepEqual(result.payload.input, [artifact]);
});
