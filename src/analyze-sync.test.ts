import assert from "node:assert/strict";
import test from "node:test";
import type { CalendarSyncResult } from "./google.js";
import { AnalyzeSyncJob, formatDuration, startTimedAnalyzeSync } from "./analyze-sync.js";
import type { LastCalendarSync } from "./store.js";

const message = {
  accountId: "school", studentNumber: "1", child: "Child", messageId: 1,
  subject: "Subject", sender: "Teacher", sentAt: new Date("2026-09-15T10:00:00Z"), content: "Body",
};
const result: CalendarSyncResult = { created: 1, updated: 2, deleted: 3, unchanged: 4, skipped: 0 };

test("combined job analyzes every message before calendar sync", async () => {
  const submitted: number[][] = [];
  let pending = true;
  let syncCalls = 0;
  const states: string[] = [];
  const job = new AnalyzeSyncJob({
    submit: async (messages) => { submitted.push(messages.map((item) => item.messageId)); },
    refresh: async () => { states.push("refresh"); pending = false; },
    pending: () => pending,
    unread: () => false,
    sync: async () => { states.push("sync"); syncCalls += 1; return result; },
    pause: async () => {},
    now: () => new Date("2026-09-16T08:00:00.000Z"),
  });

  assert.equal(job.start([message, { ...message, messageId: 2 }]), true);
  assert.equal(job.start([message]), false);
  await job.wait();

  assert.deepEqual(submitted, [[1, 2]]);
  assert.deepEqual(states, ["refresh", "sync"]);
  assert.equal(syncCalls, 1);
  assert.deepEqual(job.snapshot(), { state: "success", result, error: null, mfaAccountId: null, finishedAt: "2026-09-16T08:00:00.000Z" });
});

test("a batch whose sending ended unclearly stops neither the new messages nor the sync", async () => {
  const reported: unknown[] = [];
  const saved: LastCalendarSync[] = [];
  const answering = new Set([2]);
  let syncCalls = 0;
  const job = new AnalyzeSyncJob({
    submit: async () => {},
    refresh: async () => { answering.clear(); },
    pending: (item) => answering.has(item.messageId),
    unread: () => false,
    sync: async () => { syncCalls += 1; return result; },
    reportError: (error) => reported.push(error),
    saveResult: (sync) => saved.push(sync),
    pause: async () => {},
  });

  job.start([message, { ...message, messageId: 2 }]);
  await job.wait();
  assert.equal(answering.size, 0);
  assert.equal(syncCalls, 1);
  assert.deepEqual(reported, []);
  assert.equal(saved[0]?.analysisFailed, false);
});

test("combined job resumes only the calendar phase after MFA", async () => {
  const mfa = new Error("MFA");
  let submitCalls = 0;
  let syncCalls = 0;
  const job = new AnalyzeSyncJob({
    submit: async () => { submitCalls += 1; },
    refresh: async () => {},
    pending: () => false,
    unread: () => false,
    sync: async () => {
      syncCalls += 1;
      if (syncCalls === 1) throw mfa;
      return result;
    },
    mfaAccountId: (error) => error === mfa ? "school" : null,
  });

  job.start([message]);
  await job.wait();
  assert.equal(job.snapshot().state, "mfa");
  assert.equal(job.claimMfa("other"), false);
  assert.equal(job.claimMfa("school"), true);
  assert.equal(job.start([]), true);
  await job.wait();
  assert.equal(submitCalls, 1);
  assert.equal(syncCalls, 2);
  assert.equal(job.snapshot().state, "success");
});

test("combined job stays in the analysis state until Wilma is free, then syncs and logs the batch", async () => {
  let release!: () => void;
  const turn = new Promise<void>((resolve) => { release = resolve; });
  const logged: string[] = [];
  let pending = true;
  let syncCalls = 0;
  const job = new AnalyzeSyncJob({
    submit: async () => {},
    refresh: async () => { pending = false; },
    pending: () => pending,
    unread: () => false,
    sync: async () => { syncCalls += 1; return result; },
    waitForWilmaTurn: async () => await turn,
    log: (line) => logged.push(line),
    pause: async () => {},
  });

  job.start([message]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(job.snapshot().state, "analyzing");
  assert.equal(syncCalls, 0);
  assert.match(logged[0] ?? "", /^analysis batch \d+\.\ds \(1 messages\)$/);

  release();
  await job.wait();
  assert.equal(syncCalls, 1);
  assert.equal(job.snapshot().state, "success");
});

test("durations read as seconds, minutes or hours", () => {
  assert.equal(formatDuration(4_349), "4.3s");
  assert.equal(formatDuration(38 * 60_000 + 12_000), "38m12s");
  assert.equal(formatDuration(3 * 3_600_000 + 5 * 60_000), "3h5m");
});

test("every finished run is saved and logged with what went wrong", async () => {
  const saved: unknown[] = [];
  const logged: string[] = [];
  const calendarFailure = new Error("invalid_grant");
  const failures: Array<Error | null> = [null, calendarFailure, new Error("Wilma down")];
  const job = new AnalyzeSyncJob({
    submit: async () => {},
    refresh: async () => {},
    pending: () => false,
    unread: () => false,
    sync: async () => {
      const failure = failures.shift();
      if (failure) throw failure;
      return { ...result, skipped: 2 };
    },
    errorCategory: (error) => error === calendarFailure ? "google_login_expired" : null,
    saveResult: (sync) => saved.push(sync),
    log: (line) => logged.push(line),
    now: () => new Date("2026-10-05T08:00:00.000Z"),
  });
  for (let run = 0; run < 3; run += 1) {
    job.start([]);
    await job.wait();
  }
  assert.deepEqual(saved, [
    { finishedAt: "2026-10-05T08:00:00.000Z", state: "success", result: { ...result, skipped: 2 }, errorCategory: null, analysisFailed: false },
    { finishedAt: "2026-10-05T08:00:00.000Z", state: "error", result: null, errorCategory: "google_login_expired", analysisFailed: false },
    { finishedAt: "2026-10-05T08:00:00.000Z", state: "error", result: null, errorCategory: "wilma_failed", analysisFailed: false },
  ]);
  assert.deepEqual(logged, [
    "calendar sync done: created 1, updated 2, deleted 3, unchanged 4, skipped 2",
    "calendar sync failed: google_login_expired",
    "calendar sync failed: wilma_failed",
  ]);
  assert.match(job.snapshot().error ?? "", /Wilman tietojen haku epäonnistui/);
});

test("a failed analysis is remembered but the calendar still syncs", async () => {
  const cases: Array<{ submit(): Promise<void>; refresh(): Promise<void>; pending: boolean; unread: boolean }> = [
    { submit: async () => { throw new Error("Anthropic down"); }, refresh: async () => {}, pending: false, unread: true },
    { submit: async () => {}, refresh: async () => { throw new Error("Batch lookup failed"); }, pending: true, unread: false },
    { submit: async () => {}, refresh: async () => {}, pending: false, unread: true },
  ];
  for (const failing of cases) {
    const saved: LastCalendarSync[] = [];
    const reported: unknown[] = [];
    const job = new AnalyzeSyncJob({
      submit: failing.submit,
      refresh: failing.refresh,
      pending: () => failing.pending,
      unread: () => failing.unread,
      sync: async () => result,
      reportError: (error) => reported.push(error),
      saveResult: (sync) => saved.push(sync),
    });
    job.start([message]);
    await job.wait();
    assert.equal(job.snapshot().state, "success");
    assert.deepEqual(saved.map((sync) => [sync.state, sync.errorCategory, sync.analysisFailed]), [["success", null, true]]);
    assert.equal(reported.length, 1);
  }
});

test("the tidy-up runs between reading and sync, and its failure stops nothing", async () => {
  const steps: string[] = [];
  const reported: unknown[] = [];
  const job = new AnalyzeSyncJob({
    submit: async () => { steps.push("read"); },
    refresh: async () => {},
    pending: () => false,
    unread: () => false,
    tidy: async () => { steps.push("tidy"); throw new Error("Anthropic down"); },
    sync: async () => { steps.push("sync"); return result; },
    reportError: (error) => reported.push(error),
  });
  job.start([message]);
  await job.wait();
  assert.deepEqual(steps, ["read", "tidy", "sync"]);
  assert.equal(job.snapshot().state, "success");
  assert.equal(reported.length, 1);
});

test("the timer starts the job without waiting, sends only what it may, and reports a login code", async () => {
  const mfa = new Error("MFA");
  const submitted: number[][] = [];
  let release!: () => void;
  const answer = new Promise<void>((resolve) => { release = resolve; });
  let pending = true;
  const job = new AnalyzeSyncJob({
    submit: async (messages) => { submitted.push(messages.map((item) => item.messageId)); },
    refresh: async () => { await answer; pending = false; },
    pending: () => pending,
    unread: () => false,
    sync: async () => { throw mfa; },
    mfaAccountId: () => "school",
  });
  let codes = 0;
  const options = { mayRead: (item: { messageId: number }) => item.messageId !== 2, onMfa: () => { codes += 1; } };

  startTimedAnalyzeSync(job, [], options);
  assert.equal(job.snapshot().state, "idle", "an empty message list must not reach the calendar");
  startTimedAnalyzeSync(job, [message, { ...message, messageId: 2 }], options);
  assert.equal(job.snapshot().state, "analyzing", "the refresh moves on while the batch is out");
  startTimedAnalyzeSync(job, [message], options);
  release();
  await job.wait();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(submitted, [[1]]);
  assert.equal(job.snapshot().state, "mfa");
  assert.equal(codes, 1);
});

test("a failed analysis is still told after a login code interrupts the sync", async () => {
  const saved: LastCalendarSync[] = [];
  let syncCalls = 0;
  const job = new AnalyzeSyncJob({
    submit: async () => { throw new Error("Anthropic down"); },
    refresh: async () => {},
    pending: () => false,
    unread: () => true,
    sync: async () => {
      syncCalls += 1;
      if (syncCalls === 1) throw new Error("MFA");
      return result;
    },
    mfaAccountId: (error) => (error as Error).message === "MFA" ? "school" : null,
    saveResult: (sync) => saved.push(sync),
  });
  job.start([message]);
  await job.wait();
  assert.equal(job.claimMfa("school"), true);
  job.start([]);
  await job.wait();
  job.start([]);
  await job.wait();
  assert.deepEqual(saved.map((sync) => sync.analysisFailed), [true, false]);
});
