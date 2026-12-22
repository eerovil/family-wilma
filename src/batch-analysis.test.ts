import Anthropic from "@anthropic-ai/sdk";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AnalysisBatchService } from "./batch-analysis.js";
import { analysisIdentity, MessageAnalyzer } from "./analysis.js";
import { AnalysisStore } from "./store.js";
import { groupMessages } from "./message-group.js";
import type { FetchedMessage } from "./wilma.js";

function message(messageId: number): FetchedMessage {
  return {
    accountId: "school",
    studentNumber: "101",
    child: "Child",
    messageId,
    subject: `Message ${messageId}`,
    sender: "Teacher",
    sentAt: new Date("2026-09-14T08:00:00Z"),
    content: "Content",
  };
}

test("selected uncached messages are submitted once and imported by custom id", async () => {
  const dir = mkdtempSync(join(tmpdir(), "family-wilma-batch-service-"));
  const created: unknown[] = [];
  const createOptions: unknown[] = [];
  const fakeAnthropic = {
    messages: {
      batches: {
        create: async (params: unknown, options: unknown) => {
          created.push(params);
          createOptions.push(options);
          return { id: "batch-1" };
        },
        retrieve: async () => ({
          processing_status: "ended",
          request_counts: { succeeded: 1, errored: 0, canceled: 0, expired: 0, processing: 0 },
        }),
        results: async () => ({
          async *[Symbol.asyncIterator]() {
            yield {
              custom_id: "message_0",
              result: {
                type: "succeeded",
                message: { stop_reason: "end_turn", content: [{ type: "text", text: '{"calendarItems":[],"hasOtherContent":true}' }] },
              },
            };
          },
        }),
      },
    },
  } as unknown as Anthropic;

  try {
    const store = new AnalysisStore(dir);
    const analyzer = new MessageAnalyzer("test", store, fakeAnthropic);
    const batches = new AnalysisBatchService(store, analyzer, fakeAnthropic);
    const grouped = groupMessages([
      message(1),
      { ...message(1), studentNumber: "202", child: "Other child", messageId: 99 },
    ]);
    assert.deepEqual(await batches.submit(grouped), { batchId: "batch-1", submitted: 1 });
    assert.equal(created.length, 1);
    assert.deepEqual(createOptions, [{ maxRetries: 0 }]);
    const request = created[0] as { requests: Array<{ custom_id: string; params: {
      output_config?: { format?: { type?: string } };
      messages: Array<{ content: string }>;
    } }> };
    assert.equal(request.requests.length, 1, "duplicate identities in one form must be submitted once");
    assert.equal(request.requests[0]?.custom_id, "message_0");
    assert.equal(request.requests[0]?.params.output_config?.format?.type, "json_schema");
    assert.match(request.requests[0]?.params.messages[0]?.content ?? "", /Child & Other child/);
    assert.equal(await batches.submit(grouped), null, "pending messages must not be charged twice");

    const restartedStore = new AnalysisStore(dir);
    const restartedAnalyzer = new MessageAnalyzer("test", restartedStore, fakeAnthropic);
    const restartedBatches = new AnalysisBatchService(restartedStore, restartedAnalyzer, fakeAnthropic);
    assert.equal(await restartedBatches.submit(grouped), null, "pending state must survive a restart");
    await restartedBatches.refresh();

    assert.equal(restartedAnalyzer.cached(grouped[0]!)?.hasOtherContent, true);
    assert.equal(restartedBatches.statuses()[0]?.status, "ended");
    assert.equal(restartedBatches.statuses()[0]?.imported, 1);
    assert.equal(await restartedBatches.submit(grouped), null, "cached messages must not be charged twice");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an uncertain provider response leaves a durable reservation instead of risking a duplicate charge", async () => {
  const dir = mkdtempSync(join(tmpdir(), "family-wilma-batch-uncertain-"));
  let createCalls = 0;
  const fakeAnthropic = {
    messages: {
      batches: {
        create: async () => {
          createCalls += 1;
          throw new Error("connection lost after request write");
        },
      },
    },
  } as unknown as Anthropic;

  try {
    const store = new AnalysisStore(dir);
    const analyzer = new MessageAnalyzer("test", store, fakeAnthropic);
    const batches = new AnalysisBatchService(store, analyzer, fakeAnthropic);
    await assert.rejects(batches.submit([message(2)]));
    assert.equal(store.hasPending(analysisIdentity(message(2))), true);
    assert.equal(store.batchStatuses()[0]?.status, "submitting");
    assert.equal(await batches.submit([message(2)]), null);
    assert.equal(createCalls, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a merged message reuses analysis cached under any affected child", async () => {
  const dir = mkdtempSync(join(tmpdir(), "family-wilma-batch-merged-cache-"));
  let createCalls = 0;
  const fakeAnthropic = {
    messages: { batches: { create: async () => { createCalls += 1; return { id: "unexpected" }; } } },
  } as unknown as Anthropic;

  try {
    const store = new AnalysisStore(dir);
    const analyzer = new MessageAnalyzer("test", store, fakeAnthropic);
    const batches = new AnalysisBatchService(store, analyzer, fakeAnthropic);
    const canonical = message(1);
    const other = { ...message(1), studentNumber: "202", child: "Other child", messageId: 99 };
    store.put(analysisIdentity(other), { calendarItems: [], hasOtherContent: true });
    const grouped = groupMessages([canonical, other]);

    assert.equal(analyzer.cached(grouped[0]!)?.hasOtherContent, true);
    assert.equal(store.get(analysisIdentity(grouped[0]!))?.hasOtherContent, true, "alias cache should be promoted to the logical identity");
    assert.equal(await batches.submit(grouped), null);
    assert.equal(createCalls, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a pending analysis for any merged child prevents a duplicate submission", async () => {
  const dir = mkdtempSync(join(tmpdir(), "family-wilma-batch-merged-pending-"));
  let createCalls = 0;
  const fakeAnthropic = {
    messages: { batches: { create: async () => { createCalls += 1; return { id: "unexpected" }; } } },
  } as unknown as Anthropic;

  try {
    const store = new AnalysisStore(dir);
    const analyzer = new MessageAnalyzer("test", store, fakeAnthropic);
    const batches = new AnalysisBatchService(store, analyzer, fakeAnthropic);
    const canonical = message(1);
    const other = { ...message(1), studentNumber: "202", child: "Other child", messageId: 99 };
    store.reserveBatch("existing", [{ customId: "message_0", identity: analysisIdentity(other) }]);
    store.attachProviderBatch("existing", "provider-existing");

    assert.equal(await batches.submit(groupMessages([canonical, other])), null);
    assert.equal(createCalls, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a refused, cut-off or off-schema answer is not saved, is counted, and can be sent again", async () => {
  const dir = mkdtempSync(join(tmpdir(), "family-wilma-batch-unusable-"));
  const reasons = ["refusal", "max_tokens", "schema_enforcement_failed", "end_turn"];
  let sent = 0;
  const fakeAnthropic = {
    messages: {
      batches: {
        create: async () => ({ id: `batch-${sent += 1}` }),
        retrieve: async () => ({
          processing_status: "ended",
          request_counts: { succeeded: 1, errored: 0, canceled: 0, expired: 0, processing: 0 },
        }),
        results: async () => ({
          async *[Symbol.asyncIterator]() {
            yield { custom_id: "message_0", result: { type: "succeeded", message: {
              stop_reason: reasons[sent - 1],
              content: [{ type: "thinking", thinking: "" }, { type: "text", text: '{"calendarItems":[],"hasOtherContent":true}' }],
            } } };
          },
        }),
      },
    },
  } as unknown as Anthropic;

  try {
    const store = new AnalysisStore(dir);
    const analyzer = new MessageAnalyzer("test", store, fakeAnthropic);
    const batches = new AnalysisBatchService(store, analyzer, fakeAnthropic);
    for (let round = 1; round <= 3; round += 1) {
      assert.equal((await batches.submit([message(3)]))?.submitted, 1);
      await batches.refresh();
      assert.equal(analyzer.cached(message(3)), null);
      assert.equal(store.unusableAnswers(analysisIdentity(message(3))), round);
      assert.equal(store.batchStatuses().filter((status) => status.failed === 1).length, round);
    }
    await batches.submit([message(3)]);
    await batches.refresh();
    assert.equal(analyzer.cached(message(3))?.hasOtherContent, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("messages the AI service turned away are sent again, and never count as paid answers", async () => {
  for (const status of [400, 429, 529]) {
    const dir = mkdtempSync(join(tmpdir(), "family-wilma-batch-refused-"));
    let createCalls = 0;
    const fakeAnthropic = {
      messages: { batches: { create: async () => {
        createCalls += 1;
        if (createCalls === 1) throw Object.assign(new Error("turned away"), { status });
        return { id: "batch-1" };
      } } },
    } as unknown as Anthropic;
    try {
      const store = new AnalysisStore(dir);
      const batches = new AnalysisBatchService(store, new MessageAnalyzer("test", store, fakeAnthropic), fakeAnthropic);
      await assert.rejects(batches.submit([message(4)]));
      assert.equal(store.hasPending(analysisIdentity(message(4))), false);
      assert.equal(store.unusableAnswers(analysisIdentity(message(4))), 0);
      assert.equal((await batches.submit([message(4)]))?.submitted, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("a batch that cannot be fetched does not hold back another batch's answers", async () => {
  const dir = mkdtempSync(join(tmpdir(), "family-wilma-batch-lookup-"));
  let sent = 0;
  const fakeAnthropic = {
    messages: {
      batches: {
        create: async () => ({ id: `batch-${sent += 1}` }),
        retrieve: async (id: string) => {
          if (id === "batch-1") throw new Error("lookup failed");
          return { processing_status: "ended", request_counts: { succeeded: 1, errored: 0, canceled: 0, expired: 0, processing: 0 } };
        },
        results: async () => ({
          async *[Symbol.asyncIterator]() {
            yield { custom_id: "message_0", result: { type: "succeeded", message: {
              stop_reason: "end_turn", content: [{ type: "text", text: '{"calendarItems":[],"hasOtherContent":false}' }],
            } } };
          },
        }),
      },
    },
  } as unknown as Anthropic;
  try {
    const store = new AnalysisStore(dir);
    const analyzer = new MessageAnalyzer("test", store, fakeAnthropic);
    const batches = new AnalysisBatchService(store, analyzer, fakeAnthropic);
    await batches.submit([message(5)]);
    await batches.submit([message(6)]);
    await assert.rejects(batches.refresh(), /lookup failed/);
    assert.ok(analyzer.cached(message(6)));
    assert.equal(store.hasPending(analysisIdentity(message(5)), ["in_progress"]), true, "the failed one is looked up again later");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
