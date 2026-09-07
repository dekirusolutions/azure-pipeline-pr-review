import test from "node:test";
import assert from "node:assert";
import { formatCommentContent, AI_COMMENT_MARKER } from "../ado/client";

test("formatCommentContent - includes AI marker", () => {
  const result = formatCommentContent("This is a review comment.");
  assert.ok(result.includes(AI_COMMENT_MARKER));
  assert.ok(result.includes("This is a review comment."));
});

test("formatCommentContent - formats critical severity with caution alert", () => {
  const result = formatCommentContent("Severe memory leak detected", "critical");
  assert.ok(result.includes("> [!CAUTION]"));
  assert.ok(result.includes("Critical Issue Identified"));
  assert.ok(result.includes("Severe memory leak detected"));
});

test("formatCommentContent - formats warning severity with warning alert", () => {
  const result = formatCommentContent("Possible null pointer exception", "warning");
  assert.ok(result.includes("> [!WARNING]"));
  assert.ok(result.includes("Possible null pointer exception"));
});

test("formatCommentContent - formats suggestion severity with tip alert", () => {
  const result = formatCommentContent("Use const instead of let here", "suggestion");
  assert.ok(result.includes("> [!TIP]"));
  assert.ok(result.includes("Use const instead of let here"));
});
