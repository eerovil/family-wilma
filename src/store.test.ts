import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AnalysisStore } from "./store.js";

test("analysis cache reuses unchanged content and misses changed content", () => {
  const dir = mkdtempSync(join(tmpdir(), "family-wilma-"));
  try {
    const store = new AnalysisStore(dir);
    const identity = {
      accountId: "school-a",
      studentNumber: "42",
      messageId: 123,
      content: "Retki tiistaina",
      analyzerVersion: "v1",
    };
    assert.equal(store.get(identity), null);
    store.put(identity, {
      calendarItems: [{ title: "Retki", date: "2026-09-15", time: null, endDate: null, description: null }],
      hasOtherContent: true,
    });
    assert.equal(store.get(identity)?.calendarItems[0]?.title, "Retki");
    assert.equal(store.get({ ...identity, content: "Retki keskiviikkona" }), null);
    assert.equal(store.get({ ...identity, analyzerVersion: "v2" }), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("analysis batches persist pending identities and import results idempotently", () => {
  const dir = mkdtempSync(join(tmpdir(), "family-wilma-batch-"));
  try {
    const store = new AnalysisStore(dir);
    const identity = {
      accountId: "school-a",
      studentNumber: "42",
      messageId: 123,
      content: "Retki tiistaina",
      analyzerVersion: "v1",
    };
    store.reserveBatch("submission-1", [{ customId: "message_0", identity }]);
    assert.equal(store.hasPending(identity), true);
    assert.deepEqual(store.pendingBatches(), []);
    store.attachProviderBatch("submission-1", "batch-1");
    assert.deepEqual(store.pendingBatches(), [{ batchId: "submission-1", providerBatchId: "batch-1" }]);

    store.putBatchResult("submission-1", "message_0", {
      calendarItems: [],
      hasOtherContent: true,
    });
    store.putBatchResult("submission-1", "message_0", {
      calendarItems: [],
      hasOtherContent: true,
    });
    store.finishBatch("submission-1", { succeeded: 1, failed: 0 });

    assert.equal(store.get(identity)?.hasOtherContent, true);
    assert.equal(store.hasPending(identity), false);
    assert.deepEqual(store.pendingBatches(), []);
    const status = store.batchStatuses()[0]!;
    assert.deepEqual({ ...status, updatedAt: "valid" }, {
      batchId: "submission-1",
      status: "ended",
      total: 1,
      succeeded: 1,
      failed: 0,
      imported: 1,
      updatedAt: "valid",
    });
    assert.ok(Number.isFinite(Date.parse(status.updatedAt)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("dropped calendar sources are remembered and can be checked back", () => {
  const dir = mkdtempSync(join(tmpdir(), "family-wilma-drop-"));
  try {
    const store = new AnalysisStore(dir);
    assert.deepEqual(store.droppedCalendarSources(), []);
    store.setCalendarSourceDropped("wilma-exam:school:101:7", true);
    store.setCalendarSourceDropped("wilma-exam:school:101:7", true);
    assert.deepEqual(store.droppedCalendarSources(), ["wilma-exam:school:101:7"]);

    // The same store reopened keeps the drop, and unchecking removes it.
    assert.deepEqual(new AnalysisStore(dir).droppedCalendarSources(), ["wilma-exam:school:101:7"]);
    store.setCalendarSourceDropped("wilma-exam:school:101:7", false);
    assert.deepEqual(store.droppedCalendarSources(), []);
    assert.throws(() => store.setCalendarSourceDropped("  ", true), /cannot be empty/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a box ticked by hand is remembered apart from one never touched", () => {
  const dir = mkdtempSync(join(tmpdir(), "family-wilma-keep-"));
  try {
    const store = new AnalysisStore(dir);
    const identity = { accountId: "school", studentNumber: "1", messageId: 5, content: "Text", analyzerVersion: "v" };
    store.put(identity, { calendarItems: [{ title: "Kurssi", date: "2026-10-02", time: null, endDate: null, description: null }], hasOtherContent: false });
    assert.deepEqual(store.keptCalendarSources(), []);
    store.setCalendarSourceDropped("wilma-message:school:1:5:0", true);
    store.setCalendarSourceDropped("wilma-message:gone:1:5:0", true);
    assert.deepEqual(store.removedCalendarTitles(10), ["Kurssi"]);
    store.setCalendarSourceDropped("wilma-message:school:1:5:0", false);
    assert.deepEqual(new AnalysisStore(dir).keptCalendarSources(), ["wilma-message:school:1:5:0"]);
    assert.deepEqual(store.removedCalendarTitles(10), []);
    store.setCalendarSourceDropped("wilma-message:school:1:5:0", true);
    assert.deepEqual(store.keptCalendarSources(), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the last calendar sync survives reopening the database", () => {
  const dir = mkdtempSync(join(tmpdir(), "family-wilma-"));
  try {
    const first = new AnalysisStore(dir);
    assert.equal(first.lastCalendarSync(), null);
    first.saveLastCalendarSync({ finishedAt: "2026-10-05T08:00:00.000Z", state: "error", result: null, errorCategory: "google_login_expired" });
    const success = { finishedAt: "2026-10-05T09:00:00.000Z", state: "success" as const, result: { created: 1, updated: 0, unchanged: 2, deleted: 0, skipped: 1 }, errorCategory: null };
    first.saveLastCalendarSync(success);
    assert.deepEqual(new AnalysisStore(dir).lastCalendarSync(), success);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

