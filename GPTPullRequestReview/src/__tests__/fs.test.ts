import test from "node:test";
import assert from "node:assert";
import {
  readFileLines,
  isBinaryFile,
  getFileMetadata,
  getFileLineLength,
  listDirectory,
  discoverRepoGuidelines,
} from "../harness/fs";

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

test("getFileLineLength - returns line character length and handles out-of-bounds", () => {
  const len = getFileLineLength("package.json", 1);
  assert.strictEqual(len, 1); // "{"
  assert.strictEqual(getFileLineLength("package.json", 99999), undefined);
  assert.strictEqual(getFileLineLength("does_not_exist.txt", 1), undefined);
});

test("listDirectory - traverses up to depth 3 while ignoring node_modules and dist", async () => {
  const listing = await listDirectory("src", 3);
  assert.ok(listing.includes("harness/git.ts"));
  assert.ok(!listing.includes("node_modules"));
  assert.ok(!listing.includes("dist/"));
});

test("discoverRepoGuidelines - returns array cleanly without throwing", async () => {
  const guidelines = await discoverRepoGuidelines();
  assert.ok(Array.isArray(guidelines));
});
