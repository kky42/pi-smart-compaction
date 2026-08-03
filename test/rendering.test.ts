import assert from "node:assert/strict";
import test from "node:test";
import { stripVTControlCharacters } from "node:util";
import { initTheme, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerShadowCheckpointRenderer } from "../src/rendering.ts";
import { SHADOW_ENTRY_TYPE, type ShadowCheckpoint } from "../src/checkpoint.ts";

initTheme("dark");

const localCheckpoint: ShadowCheckpoint = {
  summary: "## Summary\n\nKept the important state.",
  firstKeptEntryId: "keep",
  tokensBefore: 12_345,
  sourceLeafId: "source",
  coverageThroughEntryId: "source",
  localModel: {
    provider: "deepseek",
    model: "deepseek-v4-flash",
    reasoningEffort: "high",
  },
};

const remoteCheckpoint: ShadowCheckpoint = {
  ...localCheckpoint,
  remote: {
    implementation: "responses_compaction_v2",
    provider: "openai-codex",
    api: "openai-codex-responses",
    model: "gpt-5.6-sol",
    baseUrl: "https://chatgpt.com/backend-api",
    replacementHistory: [{ type: "compaction", encrypted_content: "opaque-secret" }],
  },
};

function setupRenderer() {
  let renderer: ((entry: any, options: any, theme: any) => any) | undefined;
  const pi = {
    registerEntryRenderer: (customType: string, value: typeof renderer) => {
      assert.equal(customType, SHADOW_ENTRY_TYPE);
      renderer = value;
    },
  } as unknown as ExtensionAPI;
  registerShadowCheckpointRenderer(pi);
  assert.ok(renderer);
  return renderer;
}

const theme = {
  bg: (_color: string, text: string) => text,
  fg: (_color: string, text: string) => text,
  bold: (text: string) => text,
};

function render(checkpoint: unknown, expanded = false): string {
  const renderer = setupRenderer();
  const component = renderer({ data: checkpoint }, { expanded }, theme);
  assert.ok(component);
  return stripVTControlCharacters(component.render(120).join("\n"));
}

test("renders a native-style local compaction checkpoint", () => {
  const collapsed = render(localCheckpoint);
  assert.match(collapsed, /\[local compaction\]/);
  assert.match(collapsed, /Compacted from 12,345 tokens with deepseek\/deepseek-v4-flash/);
  assert.match(collapsed, /to expand/);
  assert.doesNotMatch(collapsed, /Summary/);

  const expanded = render(localCheckpoint, true);
  assert.match(expanded, /Local model: deepseek\/deepseek-v4-flash \(high\)/);
  assert.match(expanded, /Kept the important state/);
});

test("renders a remote checkpoint without exposing its opaque artifact", () => {
  const collapsed = render(remoteCheckpoint);
  assert.match(collapsed, /\[remote compaction\]/);
  assert.match(collapsed, /Compacted from 12,345 tokens with OpenAI Responses v2/);
  assert.match(collapsed, /to expand/);

  const expanded = render(remoteCheckpoint, true);
  assert.match(expanded, /Remote: OpenAI Responses v2 on openai-codex\/gpt-5.6-sol/);
  assert.match(expanded, /Local fallback: deepseek\/deepseek-v4-flash \(high\)/);
  assert.doesNotMatch(expanded, /opaque-secret/);
});

test("ignores malformed shadow data", () => {
  const renderer = setupRenderer();
  assert.equal(renderer({ data: { tokensBefore: 1 } }, { expanded: false }, theme), undefined);
});
