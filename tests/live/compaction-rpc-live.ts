#!/usr/bin/env node
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { supportsRemoteCompaction } from "../../src/remote-compaction.ts";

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

if (process.env.PI_SMART_COMPACTION_LIVE !== "1") {
  console.log("live RPC test skipped; set PI_SMART_COMPACTION_LIVE=1 to run it");
  process.exit(0);
}

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const extensionPath = join(repoRoot, "src", "index.ts");
const models = (process.env.PI_SMART_COMPACTION_LIVE_MODELS ??
  "deepseek/deepseek-v4-flash,openai-codex/gpt-5.6-luna")
  .split(",")
  .map((value) => value.trim())
  .filter(Boolean);
const timeoutMs = Number(process.env.PI_SMART_COMPACTION_LIVE_TIMEOUT_MS ?? 600_000);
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
  }) {
    this.child = spawn("pi", [
      "--mode", "rpc",
      "--approve",
      "--model", params.model,
      "--session-dir", params.sessionDir,
      "--no-extensions",
      "--extension", extensionPath,
      "--tools", "bash",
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

  async waitForEvent(
    predicate: (event: JsonRecord) => boolean,
    waitTimeout = timeoutMs,
  ): Promise<JsonRecord> {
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
      // Persistence can lag the RPC lifecycle by a short interval.
    }
    await delay(100);
  }
  throw new Error("Timed out waiting for persisted compaction state");
}

function rowsOfType(rows: JsonRecord[], type: string, customType?: string): JsonRecord[] {
  return rows.filter((row) => row.type === type && (!customType || row.customType === customType));
}

function assistantRows(rows: JsonRecord[]): JsonRecord[] {
  return rows.filter((row) =>
    row.type === "message" && isRecord(row.message) && row.message.role === "assistant",
  );
}

function userRows(rows: JsonRecord[]): JsonRecord[] {
  return rows.filter((row) =>
    row.type === "message" && isRecord(row.message) && row.message.role === "user",
  );
}

async function expectLastText(client: RpcClient, model: string, marker: string): Promise<void> {
  const response = await client.send({ type: "get_last_assistant_text" }, 30_000);
  expect(isRecord(response.data) && response.data.text === marker,
    `${model}: expected ${marker}, received ${String(isRecord(response.data) ? response.data.text : undefined)}`);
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
  const configPath = join(agentDir, "compaction.json");
  const configuredTarget = { model: compactionModel, reasoningEffort: "low" };
  await writeFile(join(agentDir, "settings.json"), JSON.stringify(settings, null, 2));
  await writeFile(configPath, JSON.stringify(configuredTarget, null, 2));

  const client = new RpcClient({ model, cwd: workspace, sessionDir, home, agentDir });
  try {
    await client.send({ type: "set_thinking_level", level: "max" }, 30_000);
    const initialState = await client.send({ type: "get_state" }, 30_000);
    expect(isRecord(initialState.data), `${model}: get_state returned no data`);
    expect(initialState.data.autoCompactionEnabled === true, `${model}: automatic compaction is not enabled`);
    expect(isRecord(initialState.data.model), `${model}: selected model missing`);
    expect(`${String(initialState.data.model.provider)}/${String(initialState.data.model.id)}` === model,
      `${model}: configured session model does not match`);
    const available = await client.send({ type: "get_available_models" }, 30_000);
    expect(isRecord(available.data) && Array.isArray(available.data.models),
      `${model}: available model catalogue is missing`);
    expect(available.data.models.some((candidate) =>
      isRecord(candidate) && `${String(candidate.provider)}/${String(candidate.id)}` === compactionModel,
    ), `${model}: compaction model ${compactionModel} is unavailable`);

    await client.send({
      type: "prompt",
      message:
        "Use the bash tool exactly once. Run this exact command: python3 -c \"print('LIVE-NATIVE-MARKER'); print('\\n'.join(f'item-{i:05d}' for i in range(6000))); print('LIVE-NATIVE-END')\". Do not inspect, verify, or call another tool afterward. After the tool result, reply with exactly LIVE-E2E-OK.",
    });
    await client.waitForEvent((event) => event.type === "agent_settled");
    await expectLastText(client, model, "LIVE-E2E-OK");

    const stateResponse = await client.send({ type: "get_state" }, 30_000);
    expect(isRecord(stateResponse.data) && typeof stateResponse.data.sessionFile === "string",
      `${model}: get_state returned no session file`);
    const sessionFile = stateResponse.data.sessionFile;
    const needsRemote = supportsRemoteCompaction(initialState.data.model);
    let rows = await waitForRows(sessionFile, (current) =>
      rowsOfType(current, "compaction").length === 1 &&
      (!needsRemote || rowsOfType(current, "custom", "pi-smart-compaction-remote").length === 1),
    );
    const compactions = rowsOfType(rows, "compaction");
    const firstCompaction = compactions[0];
    const automaticRoute = firstCompaction.fromHook === true ? "configured" : "built-in fallback";
    expect(typeof firstCompaction.summary === "string" && firstCompaction.summary.trim(),
      `${model}: native compaction summary is empty`);
    expect(typeof firstCompaction.tokensBefore === "number" && firstCompaction.tokensBefore > triggerTokens,
      `${model}: Pi threshold was not crossed before native compaction`);
    expect(rows.some((row) => row.id === firstCompaction.firstKeptEntryId),
      `${model}: native compaction retained an unknown entry`);
    expect(rowsOfType(rows, "custom", "pi-smart-compaction-shadow").length === 0,
      `${model}: native compaction persisted a shadow`);
    expect(userRows(rows).length === 1,
      `${model}: native compaction introduced a synthetic user continuation`);

    let remoteCount = rowsOfType(rows, "custom", "pi-smart-compaction-remote").length;
    if (needsRemote) {
      expect(remoteCount === 1, `${model}: expected one remote attachment`);
      const attachment = rowsOfType(rows, "custom", "pi-smart-compaction-remote")[0];
      expect(isRecord(attachment.data) && attachment.data.compactionEntryId === firstCompaction.id,
        `${model}: remote attachment does not bind to the native compaction`);
      expect(rows.indexOf(attachment) > rows.indexOf(firstCompaction),
        `${model}: remote attachment was not persisted after native compaction`);
    } else {
      expect(remoteCount === 0, `${model}: ordinary provider created a remote attachment`);
    }

    await client.send({
      type: "prompt",
      message: needsRemote
        ? "If LIVE-NATIVE-END occurred earlier in this session, reply with exactly LIVE-CONTINUITY-OK."
        : "If the earlier task required the exact final reply LIVE-E2E-OK, reply with exactly LIVE-CONTINUITY-OK.",
    });
    await client.waitForEvent((event) => event.type === "agent_settled");
    await expectLastText(client, model, "LIVE-CONTINUITY-OK");
    rows = await loadJsonl(sessionFile);
    expect(rowsOfType(rows, "compaction").length === 1,
      `${model}: stale post-compaction usage retriggered automatic compaction`);
    expect(userRows(rows).length === 2,
      `${model}: continuity introduced an unexpected user message`);

    const compactionsBeforePostTurns = compactions.length;
    await client.send({ type: "set_auto_compaction", enabled: false }, 30_000);
    const disabledState = await client.send({ type: "get_state" }, 30_000);
    expect(isRecord(disabledState.data) && disabledState.data.autoCompactionEnabled === false,
      `${model}: automatic compaction did not disable`);

    await client.send({
      type: "prompt",
      message: "Reply with exactly LIVE-POST-COMPACTION-OK.",
    });
    await client.waitForEvent((event) => event.type === "agent_settled");
    await expectLastText(client, model, "LIVE-POST-COMPACTION-OK");

    const fallbackPadding = Array.from({ length: 700 }, (_, index) =>
      `fallback-pad-${index.toString().padStart(4, "0")}`,
    ).join(" ");
    await client.send({
      type: "prompt",
      message:
        `<fallback-padding>${fallbackPadding}</fallback-padding>\n` +
        "Keep the payload available, but do not repeat it. Reply with exactly LIVE-FALLBACK-PADDING-OK and nothing else.",
    });
    await client.waitForEvent((event) => event.type === "agent_settled");
    await expectLastText(client, model, "LIVE-FALLBACK-PADDING-OK");

    const afterTurns = await loadJsonl(sessionFile);
    expect(rowsOfType(afterTurns, "compaction").length === compactionsBeforePostTurns,
      `${model}: automatic compaction ran after being disabled`);

    await writeFile(configPath, JSON.stringify({ model: "missing/compaction-model" }, null, 2));
    const beforeBuiltInFallback = rowsOfType(afterTurns, "compaction").length;
    const remoteBeforeBuiltInFallback = rowsOfType(
      afterTurns,
      "custom",
      "pi-smart-compaction-remote",
    ).length;
    await client.send({ type: "compact" });
    rows = await waitForRows(sessionFile, (current) =>
      rowsOfType(current, "compaction").length === beforeBuiltInFallback + 1 &&
      (!needsRemote || rowsOfType(current, "custom", "pi-smart-compaction-remote").length === remoteBeforeBuiltInFallback + 1),
    );
    const builtInFallback = rowsOfType(rows, "compaction").at(-1)!;
    expect(builtInFallback.fromHook !== true,
      `${model}: invalid configured target did not delegate to Pi built-in compaction`);
    remoteCount = rowsOfType(rows, "custom", "pi-smart-compaction-remote").length;
    expect(remoteCount === remoteBeforeBuiltInFallback + (needsRemote ? 1 : 0),
      `${model}: built-in fallback remote attachment count is incorrect`);

    await writeFile(configPath, JSON.stringify(configuredTarget, null, 2));
    const manualPadding = Array.from({ length: 700 }, (_, index) =>
      `manual-pad-${index.toString().padStart(4, "0")}`,
    ).join(" ");
    await client.send({
      type: "prompt",
      message:
        `<manual-padding>${manualPadding}</manual-padding>\n` +
        "Keep the payload available, but do not repeat it. Reply with exactly LIVE-MANUAL-PADDING-OK and nothing else.",
    });
    await client.waitForEvent((event) => event.type === "agent_settled");
    await expectLastText(client, model, "LIVE-MANUAL-PADDING-OK");

    const manualRows = await loadJsonl(sessionFile);
    const beforeConfiguredManual = rowsOfType(manualRows, "compaction").length;
    const remoteBeforeConfiguredManual = rowsOfType(
      manualRows,
      "custom",
      "pi-smart-compaction-remote",
    ).length;
    await client.send({
      type: "compact",
      customInstructions: "Preserve LIVE-MANUAL-PADDING-OK.",
    });
    rows = await waitForRows(
      sessionFile,
      (current) => rowsOfType(current, "compaction").length === beforeConfiguredManual + 1,
    );
    const configuredManual = rowsOfType(rows, "compaction").at(-1)!;
    const manualRoute = configuredManual.fromHook === true ? "configured" : "built-in fallback";
    expect(rowsOfType(rows, "custom", "pi-smart-compaction-shadow").length === 0,
      `${model}: manual compaction created a shadow`);
    expect(rowsOfType(rows, "custom", "pi-smart-compaction-remote").length ===
      remoteBeforeConfiguredManual,
    `${model}: focused manual compaction unexpectedly created a remote attachment`);

    console.log(
      `${model} with ${compactionModel}: native automatic (${automaticRoute}), explicit fallback, ` +
      `configured-route manual (${manualRoute}) and continuity passed`,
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
  const failures: string[] = [];
  for (let index = 0; index < models.length; index++) {
    const model = models[index];
    const compactionModel = configuredCompactionModels?.[index] ?? defaultCompactionModel(model);
    try {
      await runModel(model, compactionModel, artifacts);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      failures.push(`${model}: ${message}`);
      console.error(`${model}: live case failed: ${message}`);
    }
  }
  if (failures.length > 0) {
    throw new Error(`${failures.length} live case(s) failed:\n${failures.join("\n")}`);
  }
  console.log(`all ${models.length} native-lifecycle live RPC cases passed`);
  await rm(artifacts, { recursive: true, force: true });
} catch (error) {
  console.error(`live RPC failure; artifacts kept at ${artifacts}`);
  throw error;
}
