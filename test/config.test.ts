import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Model } from "@earendil-works/pi-ai";
import {
  hasConfiguredOverride,
  loadCompactionConfig,
  parseCompactionConfig,
  parseModelSelector,
  resolveConfiguredTarget,
} from "../src/config.ts";

function model(overrides: Partial<Model<any>> = {}): Model<any> {
  return {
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
    ...overrides,
  };
}

test("parses the two optional configuration fields", () => {
  assert.deepEqual(parseCompactionConfig("{}"), { config: {} });
  assert.deepEqual(parseCompactionConfig('{"model":"google/flash"}').config, { model: "google/flash" });
  assert.deepEqual(parseCompactionConfig('{"reasoningEffort":"low"}').config, { reasoningEffort: "low" });
  assert.deepEqual(
    parseCompactionConfig('{"model":"google/flash","reasoningEffort":"high","ignored":true}').config,
    { model: "google/flash", reasoningEffort: "high" },
  );
});

test("malformed configuration fails closed to an empty extension config", () => {
  assert.ok(parseCompactionConfig("{").warning);
  assert.deepEqual(parseCompactionConfig('{"reasoningEffort":"turbo"}').config, {});
  assert.ok(parseCompactionConfig('{"model":42}').warning);
  assert.match(parseCompactionConfig('{"model":"invalid"}').warning ?? "", /provider\/model/);
});

test("missing and blank files are treated as empty", () => {
  const dir = mkdtempSync(join(tmpdir(), "smart-compaction-config-"));
  try {
    assert.deepEqual(loadCompactionConfig(join(dir, "missing.json")), { config: {} });
    const path = join(dir, "blank.json");
    writeFileSync(path, "\n");
    assert.deepEqual(loadCompactionConfig(path), { config: {} });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolves provider/model selectors and clamps inherited effort", () => {
  const current = model();
  const configured = model({ id: "flash", provider: "google", thinkingLevelMap: { xhigh: null } });
  const target = resolveConfiguredTarget(
    { model: "google/flash" },
    {
      model: current,
      thinkingLevel: "xhigh",
      modelRegistry: { find: (provider: string, id: string) => provider === "google" && id === "flash" ? configured : undefined } as never,
    },
  );
  assert.equal(target.model, configured);
  assert.notEqual(target.reasoningEffort, "xhigh");
  assert.deepEqual(parseModelSelector("provider/model/with/slash"), {
    provider: "provider",
    modelId: "model/with/slash",
  });
  assert.equal(hasConfiguredOverride({ reasoningEffort: "off" }), true);
});
