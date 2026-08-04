import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
const [extensionPath] = manifest.pi.extensions;
assert.equal(dirname(extensionPath), ".", "Pi package entry point must stay at the package root");
const { default: extension } = await import(pathToFileURL(join(root, extensionPath)).href);
assert.equal(typeof extension, "function");

console.log("smoke ok");
