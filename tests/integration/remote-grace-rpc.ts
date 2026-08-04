#!/usr/bin/env node
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { setTimeout as delay } from "node:timers/promises";

interface JsonRecord {
  [key: string]: unknown;
}

function expect(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const root = await mkdtemp(join(tmpdir(), "pi-smart-compaction-grace-integration-"));
const agentDir = join(root, "agent");
const sessionDir = join(root, "sessions");
const workspace = join(root, "workspace");
await Promise.all([
  mkdir(agentDir, { recursive: true }),
  mkdir(sessionDir, { recursive: true }),
  mkdir(workspace, { recursive: true }),
]);
await writeFile(join(agentDir, "settings.json"), JSON.stringify({
  compaction: { enabled: true, reserveTokens: 100, keepRecentTokens: 1 },
}));

let regularProviderCalls = 0;
let remoteStarted = false;
let remoteAborted = false;
const server = createServer((request, response) => {
  let rawBody = "";
  request.setEncoding("utf8");
  request.on("data", (chunk) => { rawBody += chunk; });
  request.on("end", () => {
    const body = JSON.parse(rawBody) as JsonRecord;
    const input = Array.isArray(body.input) ? body.input : [];
    const lastInput = input.at(-1);
    const isRemote = isRecord(lastInput) && lastInput.type === "compaction_trigger";
    if (isRemote) {
      remoteStarted = true;
      response.on("close", () => { remoteAborted = true; });
      return;
    }

    regularProviderCalls++;
    const text = regularProviderCalls === 1 ? "READY" : "LOCAL SUMMARY";
    const item = {
      id: `msg_${regularProviderCalls}`,
      type: "message",
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text, annotations: [] }],
    };
    const completed = {
      id: `resp_${regularProviderCalls}`,
      object: "response",
      created_at: 1,
      status: "completed",
      model: "hang-test",
      output: [item],
      usage: {
        input_tokens: 10,
        output_tokens: 3,
        total_tokens: 13,
        input_tokens_details: { cached_tokens: 0 },
        output_tokens_details: { reasoning_tokens: 0 },
      },
    };
    const events = [
      { type: "response.created", response: { ...completed, status: "in_progress", output: [] } },
      { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } },
      { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: text },
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response: completed },
    ];
    response.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });
    for (const event of events) response.write(`data: ${JSON.stringify(event)}\n\n`);
    response.end();
  });
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const address = server.address();
expect(address && typeof address === "object", "integration transport did not bind");

const providerPath = join(root, "provider.ts");
await writeFile(providerPath, `
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
export default function (pi: ExtensionAPI) {
  pi.registerProvider("openai", {
    baseUrl: "http://127.0.0.1:${address.port}",
    apiKey: "integration-key",
    api: "openai-responses",
    models: [{
      id: "hang-test", name: "Hang Test", reasoning: false, input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 1000, maxTokens: 100,
    }],
  });
}
`);

const wrapperPath = join(root, "smart-compaction-with-test-clock.ts");
const indexUrl = new URL("../../src/index.ts", import.meta.url).href;
await writeFile(wrapperPath, `
import { createSmartCompactionExtension } from ${JSON.stringify(indexUrl)};
export default createSmartCompactionExtension({
  remoteCompletionTimer: {
    setTimeout(callback: () => void, delayMs: number) {
      if (delayMs !== 120_000) throw new Error(\`unexpected grace delay: \${delayMs}\`);
      return setTimeout(callback, 25);
    },
    clearTimeout(handle: unknown) {
      clearTimeout(handle as ReturnType<typeof setTimeout>);
    },
  },
});
`);

class RpcClient {
  readonly child: ChildProcessWithoutNullStreams;
  readonly records: JsonRecord[] = [];
  stderr = "";
  private sequence = 0;

  constructor() {
    this.child = spawn("pi", [
      "--mode", "rpc",
      "--approve",
      "--offline",
      "--provider", "openai",
      "--model", "hang-test",
      "--thinking", "off",
      "--session-dir", sessionDir,
      "--no-extensions",
      "--extension", providerPath,
      "--extension", wrapperPath,
      "--no-tools",
    ], {
      cwd: workspace,
      env: {
        ...process.env,
        HOME: root,
        PI_CODING_AGENT_DIR: agentDir,
        PI_SKIP_VERSION_CHECK: "1",
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (chunk) => { this.stderr += String(chunk); });

    const decoder = new StringDecoder("utf8");
    let buffer = "";
    this.child.stdout.on("data", (chunk: Buffer) => {
      buffer += decoder.write(chunk);
      while (true) {
        const newline = buffer.indexOf("\n");
        if (newline < 0) break;
        const line = buffer.slice(0, newline).replace(/\r$/, "");
        buffer = buffer.slice(newline + 1);
        if (line.trim()) this.records.push(JSON.parse(line) as JsonRecord);
      }
    });
  }

  async send(type: string, fields: JsonRecord = {}, timeoutMs = 5_000): Promise<JsonRecord> {
    const id = `request-${++this.sequence}`;
    this.child.stdin.write(`${JSON.stringify({ id, type, ...fields })}\n`);
    return this.waitFor(
      (record) => record.type === "response" && record.id === id,
      timeoutMs,
    ).then((record) => {
      expect(record.success === true, `RPC ${type} failed: ${String(record.error)}`);
      return record;
    });
  }

  async waitFor(predicate: (record: JsonRecord) => boolean, timeoutMs = 5_000): Promise<JsonRecord> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const record = this.records.find(predicate);
      if (record) return record;
      await delay(10);
    }
    throw new Error(`timed out waiting for Pi RPC record; stderr=${this.stderr}`);
  }

  async close(): Promise<void> {
    this.child.stdin.end();
    this.child.kill("SIGTERM");
    await delay(50);
    if (this.child.exitCode === null) this.child.kill("SIGKILL");
  }
}

const client = new RpcClient();
try {
  await client.send("prompt", { message: "Reply with READY." });
  await client.waitFor((record) => record.type === "agent_settled");
  const state = await client.send("get_state");
  expect(isRecord(state.data) && typeof state.data.sessionFile === "string", "Pi returned no session file");

  const startedAt = Date.now();
  await client.send("compact");
  const elapsedMs = Date.now() - startedAt;
  expect(remoteStarted, "remote compaction transport did not start");

  const abortDeadline = Date.now() + 2_000;
  while (!remoteAborted && Date.now() < abortDeadline) await delay(10);
  expect(remoteAborted, "grace expiry did not close the remote transport");

  const rows = (await readFile(state.data.sessionFile, "utf8"))
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as JsonRecord);
  const compactions = rows.filter((row) => row.type === "compaction");
  const attachments = rows.filter((row) =>
    row.type === "custom" && row.customType === "pi-smart-compaction-remote",
  );
  expect(compactions.length === 1, `expected one local compaction, got ${compactions.length}`);
  expect(
    typeof compactions[0].summary === "string" && compactions[0].summary.includes("LOCAL SUMMARY"),
    `Pi did not preserve the local summary: ${JSON.stringify(compactions[0].summary)}`,
  );
  expect(attachments.length === 0, "timed-out remote artifact was attached");
  expect(elapsedMs < 2_000, `compact RPC remained blocked for ${elapsedMs}ms`);
  expect(regularProviderCalls === 2, `expected prompt plus local summary requests, got ${regularProviderCalls}`);

  console.log(`remote grace RPC integration passed (${elapsedMs}ms)`);
} finally {
  await client.close();
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await rm(root, { recursive: true, force: true });
}
