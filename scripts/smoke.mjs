import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const { default: extension } = await import(pathToFileURL(join(root, "src", "index.ts")).href);
assert.equal(typeof extension, "function");

const handlers = new Map();
const entryRenderers = new Map();
const api = {
  on(name, handler) {
    handlers.set(name, handler);
  },
  registerEntryRenderer(name, renderer) {
    entryRenderers.set(name, renderer);
  },
  getAllTools() { return []; },
  getActiveTools() { return []; },
  appendEntry() {},
};
extension(api);
assert.equal(typeof entryRenderers.get("pi-smart-compaction-shadow"), "function", "missing shadow renderer");
for (const name of [
  "context",
  "session_before_compact",
  "session_compact",
  "agent_settled",
  "before_provider_request",
]) {
  assert.equal(typeof handlers.get(name), "function", `missing ${name} hook`);
}

const remote = await import(pathToFileURL(join(root, "src", "remote-compaction.ts")).href);
assert.equal(typeof remote.callRemoteCompaction, "function");
assert.equal(typeof remote.parseRemoteCompactionEvents, "function");
console.log("smoke ok");
