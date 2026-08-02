#!/usr/bin/env node
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { clampThinkingLevel, type Model } from "@earendil-works/pi-ai";

interface JsonRecord {
  [key: string]: unknown;
}

interface PendingRequest {
  resolve: (value: JsonRecord) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function expect(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const enabled = process.env.PI_SMART_COMPACTION_LIVE === "1";
if (!enabled) {
  console.log("live RPC test skipped; set PI_SMART_COMPACTION_LIVE=1 to run it");
  process.exit(0);
}

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const extensionPath = join(repoRoot, "src", "index.ts");
const midturnStageExtensionPath = join(repoRoot, "tests", "live", "midturn-stage-tool.ts");
const models = (process.env.PI_SMART_COMPACTION_LIVE_MODELS ??
  "deepseek/deepseek-v4-flash,openai-codex/gpt-5.6-luna")
  .split(",")
  .map((value) => value.trim())
  .filter(Boolean);
const timeoutMs = Number(process.env.PI_SMART_COMPACTION_LIVE_TIMEOUT_MS ?? 600_000);
const liveScenario = process.env.PI_SMART_COMPACTION_LIVE_SCENARIO ?? "all";
const configuredMidturnStageCount = Number(process.env.PI_SMART_COMPACTION_MIDTURN_STAGES ?? 6);
const midturnStageCount =
  Number.isInteger(configuredMidturnStageCount) &&
  configuredMidturnStageCount >= 2 &&
  configuredMidturnStageCount <= 12
    ? configuredMidturnStageCount
    : 6;
const configuredCompactionModels = process.env.PI_SMART_COMPACTION_LIVE_COMPACTION_MODELS
  ?.split(",")
  .map((value) => value.trim())
  .filter(Boolean);

function defaultCompactionModel(model: string): string {
  return model.startsWith("openai-codex/")
    ? "deepseek/deepseek-v4-flash"
    : "openai-codex/gpt-5.6-luna";
}

class RpcClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<string, PendingRequest>();
  private readonly events: JsonRecord[] = [];
  private readonly eventCounts = new Map<string, number>();
  private readonly eventWaiters: Array<{
    predicate: (event: JsonRecord) => boolean;
    resolve: (event: JsonRecord) => void;
    timer: NodeJS.Timeout;
  }> = [];
  private counter = 0;
  private closed = false;

  constructor(params: {
    model: string;
    cwd: string;
    sessionDir: string;
    home: string;
    agentDir: string;
    extraExtensions?: string[];
    tools?: string;
  }) {
    const extensionArgs = [extensionPath, ...(params.extraExtensions ?? [])]
      .flatMap((path) => ["--extension", path]);
    this.child = spawn("pi", [
      "--mode", "rpc",
      "--approve",
      "--model", params.model,
      "--session-dir", params.sessionDir,
      "--no-extensions",
      ...extensionArgs,
      "--tools", params.tools ?? "bash",
    ], {
      cwd: params.cwd,
      env: {
        ...process.env,
        HOME: params.home,
        PI_CODING_AGENT_DIR: params.agentDir,
        PI_SKIP_VERSION_CHECK: "1",
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (chunk) => process.stderr.write(String(chunk)));

    const decoder = new StringDecoder("utf8");
    let buffer = "";
    this.child.stdout.on("data", (chunk: Buffer) => {
      buffer += decoder.write(chunk);
      while (true) {
        const newline = buffer.indexOf("\n");
        if (newline < 0) break;
        let line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (line.endsWith("\r")) line = line.slice(0, -1);
        this.onLine(line);
      }
    });
    this.child.stdout.on("end", () => {
      buffer += decoder.end();
      if (buffer) this.onLine(buffer.endsWith("\r") ? buffer.slice(0, -1) : buffer);
    });
    this.child.on("close", (code, signal) => {
      this.closed = true;
      const error = new Error(`pi exited (code=${String(code)}, signal=${String(signal)})`);
      for (const request of this.pending.values()) {
        clearTimeout(request.timer);
        request.reject(error);
      }
      this.pending.clear();
    });
  }

  private onLine(line: string): void {
    if (!line.trim()) return;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      process.stderr.write(`unparseable pi stdout: ${line}\n`);
      return;
    }
    if (!isRecord(value)) return;
    if (value.type === "response" && typeof value.id === "string") {
      const request = this.pending.get(value.id);
      if (request) {
        clearTimeout(request.timer);
        this.pending.delete(value.id);
        request.resolve(value);
        return;
      }
    }
    if (typeof value.type === "string") {
      this.eventCounts.set(value.type, (this.eventCounts.get(value.type) ?? 0) + 1);
    }
    let delivered = false;
    for (let index = this.eventWaiters.length - 1; index >= 0; index--) {
      const waiter = this.eventWaiters[index];
      if (!waiter.predicate(value)) continue;
      clearTimeout(waiter.timer);
      this.eventWaiters.splice(index, 1);
      waiter.resolve(value);
      delivered = true;
    }
    if (!delivered) this.events.push(value);
  }

  async send(command: JsonRecord, commandTimeout = timeoutMs): Promise<JsonRecord> {
    expect(!this.closed, "pi RPC process is closed");
    const id = `request-${++this.counter}`;
    return new Promise<JsonRecord>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`RPC ${String(command.type)} timed out`));
      }, commandTimeout);
      this.pending.set(id, { resolve, reject, timer });
      this.child.stdin.write(`${JSON.stringify({ id, ...command })}\n`);
    }).then((response) => {
      if (response.success !== true) {
        throw new Error(`RPC ${String(command.type)} failed: ${String(response.error)}`);
      }
      return response;
    });
  }

  async waitForEvent(predicate: (event: JsonRecord) => boolean, waitTimeout = timeoutMs): Promise<JsonRecord> {
    const existingIndex = this.events.findIndex(predicate);
    if (existingIndex >= 0) return this.events.splice(existingIndex, 1)[0];
    return new Promise<JsonRecord>((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = this.eventWaiters.findIndex((waiter) => waiter.resolve === resolve);
        if (index >= 0) this.eventWaiters.splice(index, 1);
        reject(new Error("Timed out waiting for RPC event"));
      }, waitTimeout);
      this.eventWaiters.push({ predicate, resolve, timer });
    });
  }

  countEvents(type: string): number {
    return this.eventCounts.get(type) ?? 0;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.child.stdin.end();
    this.child.kill("SIGTERM");
    await delay(250);
    if (!this.closed) this.child.kill("SIGKILL");
  }
}

async function loadJsonl(path: string): Promise<JsonRecord[]> {
  return (await readFile(path, "utf8"))
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as JsonRecord);
}

async function waitForRows(
  path: string,
  predicate: (rows: JsonRecord[]) => boolean,
  waitMs = timeoutMs,
): Promise<JsonRecord[]> {
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    try {
      const rows = await loadJsonl(path);
      if (predicate(rows)) return rows;
    } catch {
      // The session file may not exist yet.
    }
    await delay(100);
  }
  throw new Error("Timed out waiting for persisted compaction state");
}

function rowsOfType(rows: JsonRecord[], type: string, customType?: string): JsonRecord[] {
  return rows.filter((row) => row.type === type && (!customType || row.customType === customType));
}

async function runModel(model: string, compactionModel: string, root: string): Promise<void> {
  const slug = model.replace(/[^a-z0-9]+/gi, "-").toLowerCase();
  const workspace = join(root, `${slug}-workspace`);
  const sessionDir = join(root, `${slug}-sessions`);
  const home = join(root, `${slug}-home`);
  const agentDir = join(home, ".pi", "agent");
  await mkdir(workspace, { recursive: true });
  await mkdir(sessionDir, { recursive: true });
  await mkdir(agentDir, { recursive: true });

  const sourceAgentDir = process.env.PI_CODING_AGENT_DIR ?? join(process.env.HOME ?? "", ".pi", "agent");
  try {
    await copyFile(join(sourceAgentDir, "auth.json"), join(agentDir, "auth.json"));
  } catch {
    // Environment credentials may provide authentication instead.
  }

  const preflight = new RpcClient({ model, cwd: workspace, sessionDir, home, agentDir });
  let contextWindow: number;
  try {
    const state = await preflight.send({ type: "get_state" }, 30_000);
    expect(isRecord(state.data) && isRecord(state.data.model), `${model}: get_state returned no model`);
    expect(typeof state.data.model.contextWindow === "number", `${model}: model has no context window`);
    contextWindow = state.data.model.contextWindow;
  } finally {
    await preflight.close();
  }

  const triggerTokens = Number(process.env.PI_SMART_COMPACTION_LIVE_TRIGGER_TOKENS ?? 3_000);
  const settings = {
    compaction: {
      enabled: true,
      reserveTokens: Math.max(1, contextWindow - triggerTokens),
      keepRecentTokens: 256,
    },
  };
  await writeFile(join(agentDir, "settings.json"), JSON.stringify(settings, null, 2));
  await writeFile(join(agentDir, "compaction.json"), JSON.stringify({
    model: compactionModel,
    reasoningEffort: "low",
  }, null, 2));

  const client = new RpcClient({ model, cwd: workspace, sessionDir, home, agentDir });
  try {
    await client.send({ type: "set_thinking_level", level: "max" }, 30_000);
    const initialState = await client.send({ type: "get_state" }, 30_000);
    expect(isRecord(initialState.data), `${model}: get_state returned no data`);
    expect(initialState.data.autoCompactionEnabled === true, `${model}: Pi automatic compaction is not enabled`);
    expect(isRecord(initialState.data.model), `${model}: selected model missing`);
    expect(`${String(initialState.data.model.provider)}/${String(initialState.data.model.id)}` === model,
      `${model}: configured session model does not match`);
    const availableResponse = await client.send({ type: "get_available_models" }, 30_000);
    expect(isRecord(availableResponse.data) && Array.isArray(availableResponse.data.models),
      `${model}: available model catalogue is missing`);
    const compactionTarget = availableResponse.data.models.find((candidate) =>
      isRecord(candidate) && `${String(candidate.provider)}/${String(candidate.id)}` === compactionModel,
    );
    expect(isRecord(compactionTarget), `${model}: compaction model ${compactionModel} is unavailable`);

    await client.send({
      type: "prompt",
      message:
        "Use the bash tool exactly once. Run this exact command: python3 -c \"print('LIVE-MIDTURN-MARKER'); print('\\n'.join(f'item-{i:05d}' for i in range(6000))); print('LIVE-MIDTURN-END')\". Do not inspect, verify, or call another tool afterward. After the tool result, reply with exactly LIVE-E2E-OK.",
    });
    await client.waitForEvent((event) => event.type === "agent_settled");
    const firstText = await client.send({ type: "get_last_assistant_text" }, 30_000);
    expect(isRecord(firstText.data) && firstText.data.text === "LIVE-E2E-OK",
      `${model}: unexpected first marker output: ${String(isRecord(firstText.data) ? firstText.data.text : undefined)}`);

    const stateResponse = await client.send({ type: "get_state" }, 30_000);
    expect(isRecord(stateResponse.data), "get_state returned no data");
    expect(typeof stateResponse.data.sessionFile === "string", "get_state returned no session file");
    const sessionFile = stateResponse.data.sessionFile;
    let rows = await waitForRows(sessionFile, (current) =>
      rowsOfType(current, "custom", "pi-smart-compaction-shadow").length >= 1 &&
      rowsOfType(current, "compaction").length === 1,
    );

    const shadows = rowsOfType(rows, "custom", "pi-smart-compaction-shadow");
    const compactions = rowsOfType(rows, "compaction");
    expect(shadows.length >= 1, `${model}: expected at least one automatic shadow checkpoint`);
    expect(compactions.length === 1, `${model}: expected one automatic formal checkpoint`);
    const shadowData = shadows[0].data;
    expect(isRecord(shadowData) && isRecord(shadowData.localModel), `${model}: shadow target metadata missing`);
    expect(shadows.every((shadow) =>
      isRecord(shadow.data) &&
      isRecord(shadow.data.localModel) &&
      `${String(shadow.data.localModel.provider)}/${String(shadow.data.localModel.model)}` === compactionModel
    ), `${model}: configured compaction model ${compactionModel} was not used for every shadow`);
    const expectedCompactionEffort = clampThinkingLevel(compactionTarget as unknown as Model<any>, "low");
    expect(shadowData.localModel.reasoningEffort === expectedCompactionEffort,
      `${model}: configured compaction effort was not clamped and used as expected`);
    expect(typeof shadowData.tokensBefore === "number" && shadowData.tokensBefore > triggerTokens,
      `${model}: Pi reserveTokens threshold was not crossed before shadow compaction`);
    const firstKept = rows.find((row) => row.id === shadowData.firstKeptEntryId);
    expect(isRecord(firstKept?.message) && firstKept.message.role === "assistant",
      `${model}: keepRecentTokens did not preserve the tool-call boundary`);
    expect(typeof compactions[0].summary === "string" && compactions[0].summary.trim(), `${model}: formal summary is empty`);

    const toolRows = rows.filter((row) =>
      row.type === "message" && isRecord(row.message) && row.message.role === "toolResult",
    );
    const retainedToolContent = toolRows.map((row) =>
      isRecord(row.message) ? row.message.content : undefined,
    );
    expect((JSON.stringify(retainedToolContent).match(/LIVE-MIDTURN-END/g) ?? []).length === 1,
      `${model}: retained tool-output marker count was not exactly one`);
    const toolIndex = rows.findIndex((row) => toolRows.includes(row));
    const firstShadowIndex = rows.indexOf(shadows[0]);
    const lastShadowIndex = rows.indexOf(shadows.at(-1)!);
    const formalIndex = rows.indexOf(compactions[0]);
    expect(toolIndex >= 0 && firstShadowIndex > toolIndex && formalIndex > lastShadowIndex,
      `${model}: tool, shadow, and formal checkpoint ordering is invalid`);

    let remoteAttachments = rowsOfType(rows, "custom", "pi-smart-compaction-remote");
    if (model.startsWith("openai-codex/")) {
      rows = await waitForRows(sessionFile, (current) =>
        rowsOfType(current, "custom", "pi-smart-compaction-remote").length === 1,
      );
      remoteAttachments = rowsOfType(rows, "custom", "pi-smart-compaction-remote");
      expect(rows.indexOf(remoteAttachments[0]) > rows.findIndex((row) => row.type === "compaction"),
        `${model}: remote attachment was not persisted after its formal checkpoint`);
    } else {
      expect(remoteAttachments.length === 0, `${model}: unexpected remote attachment for a non-OpenAI model`);
    }

    const assistantCountBeforeContinuity = rows.filter((row) =>
      row.type === "message" && isRecord(row.message) && row.message.role === "assistant",
    ).length;
    const compactionsBeforePostTurns = rowsOfType(rows, "compaction").length;
    await client.send({ type: "set_auto_compaction", enabled: false }, 30_000);
    const disabledState = await client.send({ type: "get_state" }, 30_000);
    expect(isRecord(disabledState.data) && disabledState.data.autoCompactionEnabled === false,
      `${model}: Pi compaction.enabled=false did not take effect`);

    await client.send({
      type: "prompt",
      message: model.startsWith("openai-codex/")
        ? "If LIVE-MIDTURN-END occurred earlier in this session, reply with exactly LIVE-CONTINUITY-OK."
        : "If the earlier task required the exact final reply LIVE-E2E-OK, reply with exactly LIVE-CONTINUITY-OK.",
    });
    await client.waitForEvent((event) => event.type === "agent_settled");
    const continuity = await client.send({ type: "get_last_assistant_text" }, 30_000);
    expect(isRecord(continuity.data) && continuity.data.text === "LIVE-CONTINUITY-OK",
      `${model}: post-compaction continuity failed`);

    if (model.startsWith("openai-codex/")) {
      const cachePadding = Array.from({ length: 1_500 }, (_, index) =>
        `cache-pad-${index.toString().padStart(4, "0")}`,
      ).join(" ");
      await client.send({
        type: "prompt",
        message: `Remember this stable cache padding and reply with exactly LIVE-CACHE-WARM-OK: ${cachePadding}`,
      });
      await client.waitForEvent((event) => event.type === "agent_settled");
      let cacheReply = await client.send({ type: "get_last_assistant_text" }, 30_000);
      expect(isRecord(cacheReply.data) && cacheReply.data.text === "LIVE-CACHE-WARM-OK",
        `${model}: cache warm-up response was unexpected`);

      for (const marker of ["LIVE-CACHE-HIT-ONE", "LIVE-CACHE-HIT-TWO"]) {
        await client.send({ type: "prompt", message: `Reply with exactly ${marker}.` });
        await client.waitForEvent((event) => event.type === "agent_settled");
        cacheReply = await client.send({ type: "get_last_assistant_text" }, 30_000);
        expect(isRecord(cacheReply.data) && cacheReply.data.text === marker,
          `${model}: cache observation response was unexpected`);
      }
    } else {
      const localPadding = Array.from({ length: 500 }, (_, index) =>
        `local-pad-${index.toString().padStart(4, "0")}`,
      ).join(" ");
      await client.send({
        type: "prompt",
        message: `Retain this padding and reply with exactly LIVE-LOCAL-PADDING-OK: ${localPadding}`,
      });
      await client.waitForEvent((event) => event.type === "agent_settled");
      const localReply = await client.send({ type: "get_last_assistant_text" }, 30_000);
      expect(isRecord(localReply.data) && localReply.data.text === "LIVE-LOCAL-PADDING-OK",
        `${model}: local post-compaction padding response was unexpected`);
    }

    const afterContinuity = await loadJsonl(sessionFile);
    expect(rowsOfType(afterContinuity, "compaction").length === compactionsBeforePostTurns,
      `${model}: automatic compaction ran after compaction.enabled=false`);
    if (model.startsWith("openai-codex/")) {
      const postCompactionAssistants = afterContinuity.filter((row) =>
        row.type === "message" && isRecord(row.message) && row.message.role === "assistant",
      ).slice(assistantCountBeforeContinuity);
      const cacheReads = postCompactionAssistants.map((row) => {
        const usage = isRecord(row.message) && isRecord(row.message.usage) ? row.message.usage : undefined;
        return typeof usage?.cacheRead === "number" ? usage.cacheRead : 0;
      });
      expect(cacheReads.some((tokens) => tokens > 0),
        `${model}: no post-compaction provider cache read was observed after warm-up`);
      console.log(`${model}: post-compaction cacheRead sequence ${cacheReads.join(", ")}`);
    }

    const beforeManual = rowsOfType(afterContinuity, "compaction").length;
    const remoteCountBeforeManual = rowsOfType(afterContinuity, "custom", "pi-smart-compaction-remote").length;
    await client.send({ type: "compact", customInstructions: "Preserve the LIVE marker and continuity result." });
    rows = await waitForRows(sessionFile, (current) => rowsOfType(current, "compaction").length === beforeManual + 1);
    const manualCompactions = rowsOfType(rows, "compaction");
    expect(manualCompactions.length === beforeManual + 1,
      `${model}: manual compact did not pass through the extension exactly once`);
    expect(manualCompactions.at(-1)?.fromHook === true,
      `${model}: manual compact did not use the extension local compaction result`);

    expect(rowsOfType(rows, "custom", "pi-smart-compaction-remote").length === remoteCountBeforeManual,
      `${model}: focused manual compaction unexpectedly created a remote attachment`);
    expect(settings.compaction.enabled && settings.compaction.reserveTokens > 0 && settings.compaction.keepRecentTokens === 256,
      `${model}: invalid initial Pi compaction settings in harness`);
    console.log(`${model} with ${compactionModel} compaction: live automatic, settings, manual, continuity, and cache validation passed`);
  } finally {
    await client.close();
  }
}

async function runMidturnContinuationCase(
  model: string,
  compactionModel: string,
  root: string,
): Promise<void> {
  const slug = `midturn-${model.replace(/[^a-z0-9]+/gi, "-").toLowerCase()}`;
  const workspace = join(root, `${slug}-workspace`);
  const sessionDir = join(root, `${slug}-sessions`);
  const home = join(root, `${slug}-home`);
  const agentDir = join(home, ".pi", "agent");
  await mkdir(workspace, { recursive: true });
  await mkdir(sessionDir, { recursive: true });
  await mkdir(agentDir, { recursive: true });

  const sourceAgentDir = process.env.PI_CODING_AGENT_DIR ?? join(process.env.HOME ?? "", ".pi", "agent");
  try {
    await copyFile(join(sourceAgentDir, "auth.json"), join(agentDir, "auth.json"));
  } catch {
    // Environment credentials may provide authentication instead.
  }

  const preflight = new RpcClient({ model, cwd: workspace, sessionDir, home, agentDir });
  let contextWindow: number;
  try {
    const state = await preflight.send({ type: "get_state" }, 30_000);
    expect(isRecord(state.data) && isRecord(state.data.model), `${model}: mid-turn preflight returned no model`);
    expect(typeof state.data.model.contextWindow === "number", `${model}: mid-turn model has no context window`);
    contextWindow = state.data.model.contextWindow;
  } finally {
    await preflight.close();
  }

  const triggerTokens = 10_000;
  const keepRecentTokens = 2_000;
  await writeFile(join(agentDir, "settings.json"), JSON.stringify({
    compaction: {
      enabled: true,
      reserveTokens: Math.max(1, contextWindow - triggerTokens),
      keepRecentTokens,
    },
  }, null, 2));
  await writeFile(join(agentDir, "compaction.json"), JSON.stringify({
    model: compactionModel,
    reasoningEffort: "low",
  }, null, 2));

  const client = new RpcClient({
    model,
    cwd: workspace,
    sessionDir,
    home,
    agentDir,
    extraExtensions: [midturnStageExtensionPath],
    tools: "compaction_stage",
  });
  try {
    await client.send({ type: "set_thinking_level", level: "max" }, 30_000);
    const stageSequence = Array.from({ length: midturnStageCount }, (_, index) => index + 1).join(", ");
    await client.send({
      type: "prompt",
      message:
        `Complete this as one uninterrupted agent run. Call compaction_stage for stages ${stageSequence} in order. ` +
        "Call exactly one stage per assistant response, wait for its tool result, and only then call the next stage. " +
        `After receiving stage ${midturnStageCount}, reply with exactly MIDTURN-CONTINUATION-OK. ` +
        "Do not skip, repeat, combine, parallelize, inspect, or verify stages. Do not send any other final text.",
    });
    await client.waitForEvent((event) => event.type === "agent_settled");
    const finalText = await client.send({ type: "get_last_assistant_text" }, 30_000);
    expect(isRecord(finalText.data) && finalText.data.text === "MIDTURN-CONTINUATION-OK",
      `${model}: agent did not finish after the mid-turn compactions`);

    const state = await client.send({ type: "get_state" }, 30_000);
    expect(isRecord(state.data) && typeof state.data.sessionFile === "string",
      `${model}: mid-turn get_state returned no session file`);
    const rows = await waitForRows(state.data.sessionFile, (current) =>
      rowsOfType(current, "custom", "pi-smart-compaction-shadow").length >= 1 &&
      rowsOfType(current, "compaction").length === 1,
    );

    const messages = rows.filter((row) => row.type === "message" && isRecord(row.message));
    const users = messages.filter((row) => isRecord(row.message) && row.message.role === "user");
    const assistants = messages.filter((row) => isRecord(row.message) && row.message.role === "assistant");
    const toolResults = messages.filter((row) =>
      isRecord(row.message) && row.message.role === "toolResult" && row.message.toolName === "compaction_stage",
    );
    const shadows = rowsOfType(rows, "custom", "pi-smart-compaction-shadow");
    const compactions = rowsOfType(rows, "compaction");

    expect(users.length === 1, `${model}: continuation introduced a synthetic user message`);
    expect(toolResults.length === midturnStageCount,
      `${model}: expected exactly ${midturnStageCount} sequential tool results`);
    expect(shadows.length === midturnStageCount,
      `${model}: expected one 10K shadow after every large tool result`);
    expect(compactions.length === 1, `${model}: expected one settled formal compaction`);
    expect(compactions[0].fromHook === true, `${model}: settled compaction did not use extension local logic`);
    expect(client.countEvents("agent_start") === 1, `${model}: continuation started another agent run`);
    expect(client.countEvents("agent_end") === 1, `${model}: continuation ended more than one agent run`);
    expect(client.countEvents("agent_settled") === 1, `${model}: continuation settled more than once`);
    expect(client.countEvents("turn_end") === midturnStageCount + 1,
      `${model}: unexpected number of Pi turns in the single agent run`);

    const calls = assistants.flatMap((row) => {
      const content = isRecord(row.message) && Array.isArray(row.message.content) ? row.message.content : [];
      return content.flatMap((part) => {
        if (!isRecord(part) || part.type !== "toolCall" || part.name !== "compaction_stage") return [];
        const args = isRecord(part.arguments) ? part.arguments : undefined;
        return typeof args?.stage === "number" ? [{ row, stage: args.stage }] : [];
      });
    });
    expect(calls.length === midturnStageCount,
      `${model}: expected exactly ${midturnStageCount} assistant tool calls`);
    expect(calls.every((call, index) => call.stage === index + 1),
      `${model}: tool stages were not called in order`);
    expect(new Set(calls.map((call) => call.row)).size === midturnStageCount,
      `${model}: multiple tool stages were emitted in one parallel assistant batch`);

    for (let index = 0; index < midturnStageCount; index++) {
      const stage = index + 1;
      const toolText = JSON.stringify((toolResults[index].message as JsonRecord).content);
      expect(
        toolText.includes(`MIDTURN-STAGE-${stage}-BEGIN`) &&
        toolText.includes(`MIDTURN-STAGE-${stage}-END`),
        `${model}: stage ${stage} payload was incomplete`,
      );
    }

    const userIndex = rows.indexOf(users[0]);
    const finalAssistant = assistants.at(-1)!;
    const finalAssistantIndex = rows.indexOf(finalAssistant);
    const formalIndex = rows.indexOf(compactions[0]);
    expect(userIndex < rows.indexOf(calls[0].row), `${model}: first tool call preceded the user message`);
    for (let index = 0; index < midturnStageCount; index++) {
      const callIndex = rows.indexOf(calls[index].row);
      const resultIndex = rows.indexOf(toolResults[index]);
      const shadowIndex = rows.indexOf(shadows[index]);
      const nextRequestIndex = index + 1 < midturnStageCount
        ? rows.indexOf(calls[index + 1].row)
        : finalAssistantIndex;
      expect(
        callIndex < resultIndex &&
        resultIndex < shadowIndex &&
        shadowIndex < nextRequestIndex,
        `${model}: stage ${index + 1} did not compact before the next LLM request`,
      );
    }
    expect(finalAssistantIndex < formalIndex,
      `${model}: formal compaction occurred before the final assistant response`);

    expect(shadows.every((shadow) => {
      if (!isRecord(shadow.data) || !isRecord(shadow.data.localModel)) return false;
      const target = `${String(shadow.data.localModel.provider)}/${String(shadow.data.localModel.model)}`;
      return target === compactionModel &&
        typeof shadow.data.tokensBefore === "number" &&
        shadow.data.tokensBefore > triggerTokens;
    }), `${model}: a shadow did not use the configured target at the 10K threshold`);

    const remoteAttachments = rowsOfType(rows, "custom", "pi-smart-compaction-remote");
    if (model.startsWith("openai-codex/")) {
      expect(shadows.every((shadow) => isRecord(shadow.data) && isRecord(shadow.data.remote)),
        `${model}: remote v2 was not present on every mid-turn shadow`);
      expect(remoteAttachments.length === 1,
        `${model}: settled remote attachment was not bound to the formal compaction`);
    } else {
      expect(shadows.every((shadow) => isRecord(shadow.data) && shadow.data.remote === undefined),
        `${model}: non-OpenAI continuation unexpectedly used remote compaction`);
      expect(remoteAttachments.length === 0,
        `${model}: non-OpenAI continuation persisted a remote attachment`);
    }

    console.log(
      `${model} with ${compactionModel} compaction: 10K long tool loop passed ` +
      `(stages=${midturnStageCount}, shadows=${shadows.length}, turns=${client.countEvents("turn_end")})`,
    );
  } finally {
    await client.close();
  }
}

const artifacts = await mkdtemp(join(tmpdir(), "pi-smart-compaction-live-"));
try {
  if (configuredCompactionModels && configuredCompactionModels.length !== models.length) {
    throw new Error("PI_SMART_COMPACTION_LIVE_COMPACTION_MODELS must match the working model count");
  }
  if (!["all", "standard", "midturn"].includes(liveScenario)) {
    throw new Error("PI_SMART_COMPACTION_LIVE_SCENARIO must be all, standard, or midturn");
  }
  for (let index = 0; index < models.length; index++) {
    const model = models[index];
    const compactionModel = configuredCompactionModels?.[index] ?? defaultCompactionModel(model);
    if (liveScenario === "all" || liveScenario === "standard") {
      await runModel(model, compactionModel, artifacts);
    }
    if (liveScenario === "all" || liveScenario === "midturn") {
      await runMidturnContinuationCase(model, compactionModel, artifacts);
    }
  }
  console.log(`all ${liveScenario} live RPC cases passed`);
  await rm(artifacts, { recursive: true, force: true });
} catch (error) {
  console.error(`live RPC failure; artifacts kept at ${artifacts}`);
  throw error;
}
