import test from "node:test";
import assert from "node:assert";
import * as path from "path";
import { readFileLines, isBinaryFile, getFileMetadata } from "../harness/fs";

test("readFileLines - reads existing file with 1-indexed line numbers", async () => {
  const result = await readFileLines("package.json", 1, 5);
  assert.ok(result.includes("package.json"));
  assert.ok(result.includes("1 |"));
  assert.ok(result.includes("name"));
});

test("readFileLines - returns error message for non-existent file", async () => {
  const result = await readFileLines("does_not_exist.txt");
  assert.ok(result.includes("does not exist"));
});

test("isBinaryFile - detects binary extensions and text files", () => {
  assert.strictEqual(isBinaryFile("test.png"), true);
  assert.strictEqual(isBinaryFile("test.zip"), true);
  assert.strictEqual(isBinaryFile("test.ts"), false);
  assert.strictEqual(isBinaryFile("test.json"), false);
});

test("getFileMetadata - returns line count and size for text file", async () => {
  const meta = await getFileMetadata("package.json");
  assert.ok(typeof meta !== "string");
  if (typeof meta !== "string") {
    assert.strictEqual(meta.isBinary, false);
    assert.ok(meta.lineCount > 0);
    assert.ok(meta.sizeBytes > 0);
  }
});
