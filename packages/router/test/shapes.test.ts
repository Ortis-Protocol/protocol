import { test } from "node:test";
import assert from "node:assert/strict";
import { matchShape } from "../src/shapes";

test("recognises a summarisation request as a batch shape", () => {
  const m = matchShape("summarize yesterday's meeting");
  assert.equal(m?.shape, "summarize");
  assert.equal(m?.latencyBudget, "batch");
});

test("recognises the German wording too", () => {
  assert.equal(matchShape("fasse das Protokoll zusammen")?.shape, "summarize");
});

test("recognises a translation request", () => {
  assert.equal(matchShape("translate this into English")?.shape, "translate");
});

test("returns null for an open-ended request", () => {
  assert.equal(matchShape("what should our strategy be for next quarter?"), null);
});

test("matching is case-insensitive", () => {
  assert.equal(matchShape("SUMMARIZE the call")?.shape, "summarize");
});

// Transcribe-cleanup tests
test("transcribe-cleanup: matches English 'clean up the transcript'", () => {
  const m = matchShape("clean up the transcript");
  assert.equal(m?.shape, "transcribe-cleanup");
  assert.equal(m?.latencyBudget, "batch");
});

test("transcribe-cleanup: matches German order-independent 'bereinige das Transkript'", () => {
  const m = matchShape("bereinige das Transkript");
  assert.equal(m?.shape, "transcribe-cleanup");
});

test("transcribe-cleanup: does NOT match 'please tidy up the TranscriptFactory class before merging' (regression)", () => {
  assert.equal(matchShape("please tidy up the TranscriptFactory class before merging"), null);
});

// Translate tests (regression for FIX 1)
test("translate: matches German 'übersetze das bitte' (regression for non-ASCII \\b)", () => {
  const m = matchShape("übersetze das bitte");
  assert.equal(m?.shape, "translate");
});

test("translate: matches uppercase German 'ÜBERSETZE DAS BITTE'", () => {
  const m = matchShape("ÜBERSETZE DAS BITTE");
  assert.equal(m?.shape, "translate");
});

// Classify tests
test("classify: matches 'classify these receipts'", () => {
  const m = matchShape("classify these receipts");
  assert.equal(m?.shape, "classify");
  assert.equal(m?.latencyBudget, "batch");
});

test("classify: does NOT match 'this document is classified' (passive, not action)", () => {
  assert.equal(matchShape("this document is classified"), null);
});

// Extract tests
test("extract: matches 'extract the fields from this table'", () => {
  const m = matchShape("extract the fields from this table");
  assert.equal(m?.shape, "extract");
  assert.equal(m?.latencyBudget, "batch");
});
