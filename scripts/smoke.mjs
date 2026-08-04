import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const { default: extension } = await import(pathToFileURL(join(root, "src", "index.ts")).href);
assert.equal(typeof extension, "function");

console.log("smoke ok");
