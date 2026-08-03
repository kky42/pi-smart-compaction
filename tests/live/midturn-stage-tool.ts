import { setTimeout as delay } from "node:timers/promises";
import { Type } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";

const configuredStageCount = Number(process.env.PI_SMART_COMPACTION_MIDTURN_STAGES ?? 6);
const STAGE_COUNT = Number.isInteger(configuredStageCount) && configuredStageCount >= 2 && configuredStageCount <= 12
  ? configuredStageCount
  : 6;
const configuredLaterStageDelayMs = Number(process.env.PI_SMART_COMPACTION_LATER_STAGE_DELAY_MS ?? 0);
const LATER_STAGE_DELAY_MS = Number.isFinite(configuredLaterStageDelayMs) && configuredLaterStageDelayMs > 0
  ? Math.min(configuredLaterStageDelayMs, 600_000)
  : 0;

const StageParams = Type.Object({
  stage: Type.Integer({ minimum: 1, maximum: STAGE_COUNT }),
});

interface StageDetails {
  stage: number;
  callIndex: number;
  calls: number[];
}

function stagePayload(stage: number): string {
  const rows = Array.from({ length: 1_500 }, (_, index) => {
    const sequence = index.toString().padStart(5, "0");
    const mixed = Math.imul(index + stage, 2_654_435_761)
      .toString(16)
      .slice(-8)
      .padStart(8, "0");
    return `stage-${stage.toString().padStart(2, "0")}-payload-${sequence}-${mixed}`;
  });
  return [
    `MIDTURN-STAGE-${stage}-BEGIN`,
    ...rows,
    `MIDTURN-STAGE-${stage}-END`,
    ...(stage === STAGE_COUNT
      ? [
          "MIDTURN-ALL-STAGES-COMPLETE",
          "Do not call compaction_stage again. Reply exactly MIDTURN-CONTINUATION-OK now.",
        ]
      : []),
  ].join("\n");
}

export default function midturnStageTool(pi: ExtensionAPI) {
  const calls: number[] = [];

  pi.registerTool<typeof StageParams, StageDetails>({
    name: "compaction_stage",
    label: "Compaction stage",
    description:
      `E2E-only sequential tool. Call stages 1 through ${STAGE_COUNT} in order. ` +
      "Call exactly one stage per assistant response and wait for its result before calling the next stage.",
    parameters: StageParams,
    executionMode: "sequential",

    async execute(_toolCallId, params, signal) {
      calls.push(params.stage);
      const callIndex = calls.length;
      if (params.stage !== callIndex || params.stage > STAGE_COUNT) {
        return {
          content: [{
            type: "text",
            text: `ORDER-ERROR: expected stage ${callIndex}, received stage ${params.stage}`,
          }],
          details: { stage: params.stage, callIndex, calls: [...calls] },
        };
      }
      if (params.stage > 1 && LATER_STAGE_DELAY_MS > 0) {
        await delay(LATER_STAGE_DELAY_MS, undefined, { signal });
      }
      return {
        content: [{ type: "text", text: stagePayload(params.stage) }],
        details: { stage: params.stage, callIndex, calls: [...calls] },
      };
    },

    renderCall(params, theme) {
      const title = theme.fg("toolTitle", theme.bold(`Tool call ${params.stage}`));
      return new Text(`${title}${theme.fg("muted", " · compaction_stage")}`, 0, 0);
    },

    renderResult(result, { isPartial }, theme) {
      if (isPartial) return new Text(theme.fg("warning", "Generating context..."), 0, 0);
      const errorText = result.content
        .filter((item) => item.type === "text")
        .map((item) => item.text)
        .find((text) => text.startsWith("ORDER-ERROR:"));
      if (errorText) return new Text(theme.fg("error", errorText), 0, 0);
      const details = result.details as StageDetails | undefined;
      if (!details) return new Text(theme.fg("error", "Stage details unavailable"), 0, 0);
      return new Text(
        theme.fg("success", `Generated 1,500 context rows for stage ${details.stage}`),
        0,
        0,
      );
    },
  });
}
