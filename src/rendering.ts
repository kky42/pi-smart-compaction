import {
  getMarkdownTheme,
  keyText,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { Box, Markdown, Spacer, Text } from "@earendil-works/pi-tui";
import {
  isShadowCheckpoint,
  SHADOW_ENTRY_TYPE,
  type ShadowCheckpoint,
} from "./checkpoint.ts";

function modelSelector(provider: string, model: string): string {
  return `${provider}/${model}`;
}

function collapsedDescription(checkpoint: ShadowCheckpoint): string {
  const tokens = checkpoint.tokensBefore.toLocaleString("en-US");
  if (checkpoint.remote) {
    return `Compacted from ${tokens} tokens with OpenAI Responses v2`;
  }
  return `Compacted from ${tokens} tokens with ${modelSelector(
    checkpoint.localModel.provider,
    checkpoint.localModel.model,
  )}`;
}

function expandedDescription(checkpoint: ShadowCheckpoint): string {
  const tokens = checkpoint.tokensBefore.toLocaleString("en-US");
  const local = modelSelector(checkpoint.localModel.provider, checkpoint.localModel.model);
  if (checkpoint.remote) {
    const remote = modelSelector(checkpoint.remote.provider, checkpoint.remote.model);
    return [
      `**Compacted from ${tokens} tokens**`,
      "",
      `**Remote:** OpenAI Responses v2 on \`${remote}\``,
      `**Local fallback:** \`${local}\` (${checkpoint.localModel.reasoningEffort})`,
      "",
      checkpoint.summary,
    ].join("\n");
  }
  return [
    `**Compacted from ${tokens} tokens**`,
    "",
    `**Local model:** \`${local}\` (${checkpoint.localModel.reasoningEffort})`,
    "",
    checkpoint.summary,
  ].join("\n");
}

export function registerShadowCheckpointRenderer(pi: ExtensionAPI): void {
  pi.registerEntryRenderer<ShadowCheckpoint>(SHADOW_ENTRY_TYPE, (entry, { expanded }, theme) => {
    if (!isShadowCheckpoint(entry.data)) return undefined;
    const checkpoint = entry.data;
    const kind = checkpoint.remote ? "remote" : "local";
    const box = new Box(1, 1, (text) => theme.bg("customMessageBg", text));
    box.addChild(new Text(
      theme.fg("customMessageLabel", theme.bold(`[${kind} compaction]`)),
      0,
      0,
    ));
    box.addChild(new Spacer(1));
    if (expanded) {
      box.addChild(new Markdown(
        expandedDescription(checkpoint),
        0,
        0,
        getMarkdownTheme(),
        { color: (text) => theme.fg("customMessageText", text) },
      ));
    } else {
      box.addChild(new Text(
        theme.fg("customMessageText", `${collapsedDescription(checkpoint)} (`) +
          theme.fg("dim", keyText("app.tools.expand")) +
          theme.fg("customMessageText", " to expand)"),
        0,
        0,
      ));
    }
    return box;
  });
}
