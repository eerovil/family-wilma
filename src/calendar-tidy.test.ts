import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import Anthropic from "@anthropic-ai/sdk";
import { CalendarTidy, heldFrom, tidyView } from "./calendar-tidy.js";
import { AnalysisStore } from "./store.js";
import type { FetchedExam, SourceCalendarItem } from "./wilma.js";

const TODAY = "2026-12-01";
const EXAM_ID = "wilma-exam:school:1:1";

function exam(child: string): FetchedExam {
  return { sourceId: EXAM_ID, child, subject: "Matematiikka", description: "", date: "2026-12-10", teacher: "" };
}

function entry(id: string, title: string, date: string, more: Partial<SourceCalendarItem> = {}): SourceCalendarItem {
  return { sourceId: `wilma-message-group:${id}:0`, title, date, time: null, endTime: null, endDate: null, description: null, ...more };
}

interface Line { n: number; status: string; title: string; children: string[] }
type Answer = { repeats?: Array<{ keep: string; same: string[] }>; unwanted?: Record<string, string> };

/** Runs the step with invented entries; the fake AI names entries by title instead of number. */
function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "family-wilma-tidy-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const world = {
    dir,
    store: new AnalysisStore(dir),
    today: TODAY,
    items: [] as SourceCalendarItem[],
    superseded: [] as string[],
    google: [] as SourceCalendarItem[],
    exams: [] as FetchedExam[],
    calls: [] as Array<{ lines: Line[]; text: string }>,
    answer: (() => ({})) as () => Answer | string,
    stopReason: "end_turn",
    async run() {
      const anthropic = { messages: { create: async (request: Anthropic.MessageCreateParamsNonStreaming) => {
        const text = request.messages[0]!.content as string;
        const lines = text.split("\n").filter((line) => line.startsWith("{")).map((line) => JSON.parse(line) as Line);
        world.calls.push({ lines, text });
        const answer = world.answer();
        const n = (title: string) => lines.find((line) => line.title === title)?.n ?? 999;
        return {
          stop_reason: world.stopReason,
          content: [{ type: "text", text: typeof answer === "string" ? answer : JSON.stringify({
            repeats: (answer.repeats ?? []).map(({ keep, same }) => ({ keep: n(keep), same: same.map(n) })),
            unwanted: Object.entries(answer.unwanted ?? {}).map(([title, reason]) => ({ entry: n(title), reason })),
          }) }],
        };
      } } } as unknown as Pick<Anthropic, "messages">;
      await new CalendarTidy({
        store: world.store,
        anthropic,
        projection: () => ({ items: world.items, supersededSourcePrefixes: world.superseded }),
        exams: () => world.exams,
        calendarEvents: async () => world.google,
        today: () => world.today,
      }).run();
    },
    /** What the next sync would leave in the calendar. */
    shown(): string[] {
      const view = tidyView(world.store, world.today);
      const out = new Set([...world.store.droppedCalendarSources(), ...view.hidden.keys()]);
      return view.project(world.items, world.superseded).filter((item) => !out.has(item.sourceId)).map((item) => item.title).sort();
    },
    reason: (id: string) => tidyView(world.store, world.today).hidden.get(`wilma-message-group:${id}:0`),
  };
  return world;
}

test("repeats become one entry, the one with a time, for all the children", async (t) => {
  const world = setup(t);
  world.items = [
    entry("a", "Aada: Juhla", "2026-12-10"),
    entry("b", "Aada Esimerkki & Onni Esimerkki: Joulujuhla", "2026-12-10", { time: "18:00" }),
    entry("c", "Venla: Koulun juhla", "2026-12-10"),
  ];
  world.answer = () => ({ repeats: [{ keep: "Joulujuhla", same: ["Juhla", "Koulun juhla"] }] });
  await world.run();
  assert.deepEqual(world.shown(), ["Aada Esimerkki & Onni Esimerkki & Venla: Joulujuhla"]);
  assert.equal(world.reason("a"), "Sama kuin: 10.12.2026 Joulujuhla");
});

test("a merge that would lose a day or a different clock time is not made", async (t) => {
  const world = setup(t);
  world.items = [
    entry("a", "Aada: Loma alkaa", "2026-12-21"),
    entry("b", "Aada: Loma", "2026-12-21", { endDate: "2027-01-06" }),
    entry("c", "Aada: Juhla", "2026-12-10", { time: "18:00" }),
    entry("d", "Aada: Ilta", "2026-12-10", { time: "19:00" }),
    entry("e", "Aada: Retki", "2026-12-11"),
  ];
  world.answer = () => ({ repeats: [{ keep: "Loma alkaa", same: ["Loma"] }, { keep: "Juhla", same: ["Ilta", "Retki"] }] });
  await world.run();
  assert.equal(world.shown().length, 5);
});

test("the AI is told that two schools' events on one day are two entries", async (t) => {
  const world = setup(t);
  world.items = [
    entry("a", "Aada: Lukukausi alkaa", "2027-01-07", { description: "Wilma-viesti: Koulu" }),
    entry("b", "Aada: Kevätlukukausi alkaa", "2027-01-07", { description: "Wilma-viesti: Musiikkikoulu" }),
  ];
  await world.run();
  assert.equal(world.shown().length, 2);
  assert.match(world.calls[0]!.text, /Wilma-viesti: Musiikkikoulu/);
});

test("the next school year waits until June, also when its message is gone by then", async (t) => {
  assert.deepEqual(["2026-12-31", "2027-05-31", "2027-06-01"].map(heldFrom), ["2027-08-01", "2027-08-01", "2028-08-01"]);
  const world = setup(t);
  world.items = [entry("a", "Aada: Koulu alkaa", "2027-08-11"), entry("b", "Aada: Koulu päättyy", "2027-06-05")];
  await world.run();
  assert.deepEqual(world.shown(), ["Aada: Koulu päättyy"]);
  assert.match(world.reason("a")!, /kesäkuussa/);
  assert.deepEqual(world.calls[0]!.lines.map((line) => line.title), ["Koulu päättyy"]);
  world.items = [];
  world.today = "2027-06-01";
  assert.deepEqual(world.shown(), ["Aada: Koulu alkaa"]);
});

test("an entry like the unticked ones is left out with a reason, and Eero's tick brings it back for good", async (t) => {
  const world = setup(t);
  world.store.put({ accountId: "logical-message", studentNumber: "2026-10-01", messageId: 0, content: "Text", analyzerVersion: "v" }, {
    calendarItems: [{ title: "Vanhempien kurssi", date: "2026-10-02", time: null, endDate: null, description: null }], hasOtherContent: false,
  });
  world.store.setCalendarSourceDropped("wilma-message-group:2026-10-01:0", true);
  world.items = [entry("a", "Aada: Kurssi vanhemmille", "2026-12-12"), entry("b", "Aada: Retki", "2026-12-14")];
  world.answer = () => ({ unwanted: { "Kurssi vanhemmille": "Vanhempien kurssi." } });
  await world.run();
  assert.deepEqual(world.shown(), ["Aada: Retki"]);
  assert.equal(world.reason("a"), "Vanhempien kurssi.");

  world.store.setCalendarSourceDropped("wilma-message-group:a:0", false);
  assert.deepEqual(world.shown(), ["Aada: Kurssi vanhemmille", "Aada: Retki"]);
  world.items.push(entry("c", "Aada: Kurssi", "2026-12-12"));
  world.answer = () => ({ repeats: [{ keep: "Kurssi", same: ["Kurssi vanhemmille"] }] });
  await world.run();
  assert.deepEqual(world.shown(), ["Aada: Kurssi vanhemmille", "Aada: Retki"]);
});

test("an entry Eero unticked stays out, and so do its repeats", async (t) => {
  const world = setup(t);
  world.items = [entry("a", "Aada: Kirjasto kiinni", "2026-12-12")];
  world.store.setCalendarSourceDropped("wilma-message-group:a:0", true);
  await world.run();
  assert.equal(world.calls.length, 0);
  world.items.push(entry("b", "Aada: Kirjasto suljettu", "2026-12-12"));
  world.answer = () => ({ repeats: [{ keep: "Kirjasto kiinni", same: ["Kirjasto suljettu"] }] });
  await world.run();
  assert.deepEqual(world.shown(), []);
  assert.match(world.reason("b")!, /^Sama on jo poistettu/);
});

test("an old message's event gives way to a new repeat and returns once when ticked", async (t) => {
  const world = setup(t);
  world.google = [
    entry("old", "Aada: Konsertti", "2026-12-12"),
    { ...entry("x", "Aada: Koe", "2026-12-12"), sourceId: "wilma-exam:school:1:1" },
  ];
  world.items = [entry("a", "Aada: Joulukonsertti", "2026-12-12", { time: "17:00" })];
  world.answer = () => ({ repeats: [{ keep: "Joulukonsertti", same: ["Konsertti"] }] });
  await world.run();
  assert.deepEqual(world.calls[0]!.lines.map((line) => [line.title, line.status]), [["Joulukonsertti", "new"], ["Konsertti", "new"]]);
  assert.deepEqual(world.shown(), ["Aada: Joulukonsertti"]);
  world.store.setCalendarSourceDropped("wilma-message-group:old:0", false);
  assert.equal(world.shown().filter((title) => title === "Aada: Konsertti").length, 1);
});

test("nothing new costs nothing; a changed date is judged again with its repeats", async (t) => {
  const world = setup(t);
  world.items = [entry("a", "Aada: Juhla", "2026-12-10", { time: "18:00" }), entry("b", "Aada: Juhlat", "2026-12-10")];
  world.answer = () => ({ repeats: [{ keep: "Juhla", same: ["Juhlat"] }] });
  await world.run();
  await world.run();
  assert.equal(world.calls.length, 1);
  assert.equal(world.shown().length, 1);
  world.items = [entry("a", "Aada: Juhla", "2026-12-11", { time: "18:00" }), world.items[1]!];
  world.answer = () => ({});
  await world.run();
  assert.equal(world.calls.length, 2);
  assert.equal(world.shown().length, 2);
});

test("a useless answer leaves new entries in the calendar and is paid at most three times", async (t) => {
  const world = setup(t);
  world.items = [entry("a", "Aada: Retki", "2026-12-10")];
  for (const [answer, stopReason] of [["{", "end_turn"], [{ unwanted: { Muu: "Ei ole" } }, "end_turn"], [{}, "max_tokens"], [{}, "end_turn"]] as const) {
    world.answer = () => answer as Answer | string;
    world.stopReason = stopReason;
    await world.run().catch(() => {});
    assert.deepEqual(world.shown(), ["Aada: Retki"]);
  }
  assert.equal(world.calls.length, 3);
});

test("a refused request is not counted as paid, a timed out one is", async (t) => {
  const world = setup(t);
  world.items = [entry("a", "Aada: Retki", "2026-12-10")];
  for (const [error, tries] of [
    [new Anthropic.APIConnectionError({ message: "down" }), 0],
    [new Anthropic.APIConnectionTimeoutError(), 1],
  ] as const) {
    world.answer = () => { throw error; };
    await assert.rejects(world.run());
    assert.equal(world.store.calendarEntries()[0]!.tries, tries);
  }
});

test("switched off, everything returns except what Eero unticked, and nothing is asked", async (t) => {
  const world = setup(t);
  world.items = [
    entry("a", "Aada: Juhla", "2026-12-10"), entry("b", "Onni: Juhlat", "2026-12-10"),
    entry("c", "Aada: Kurssi", "2026-12-11"), entry("d", "Aada: Koulu alkaa", "2027-08-11"), entry("e", "Aada: Haku", "2026-12-12"),
  ];
  world.store.setCalendarSourceDropped("wilma-message-group:e:0", true);
  world.answer = () => ({ repeats: [{ keep: "Juhla", same: ["Juhlat"] }], unwanted: { Kurssi: "Ei koske." } });
  await world.run();
  assert.deepEqual(world.shown(), ["Aada & Onni: Juhla"]);
  world.store.setCalendarTidyEnabled(false);
  world.items.push(entry("f", "Aada: Retki", "2026-12-15"));
  await world.run();
  assert.equal(world.calls.length, 1);
  assert.deepEqual(world.shown(), ["Aada: Juhla", "Aada: Koulu alkaa", "Aada: Kurssi", "Aada: Retki", "Onni: Juhlat"]);
  assert.equal(new AnalysisStore(world.dir).calendarTidyEnabled(), false);
});

test("past entries are left alone, and an entry on Wilma's exam list is not repeated", async (t) => {
  const world = setup(t);
  world.items = [entry("past", "Aada: Retki", "2026-11-20"), entry("a", "Aada: Matikan koe", "2026-12-10")];
  world.exams = [exam("Aada")];
  world.answer = () => ({ repeats: [{ keep: "Matematiikka", same: ["Matikan koe"] }] });
  await world.run();
  assert.deepEqual(world.calls[0]!.lines.map((line) => line.title), ["Matikan koe", "Matematiikka"]);
  assert.deepEqual(world.shown(), ["Aada: Retki"]);
  assert.match(world.reason("a")!, /koelistalla/);
});

test("an entry already in the calendar does not vanish behind a new one that is left out", async (t) => {
  const world = setup(t);
  world.items = [entry("a", "Aada: Konsertti", "2026-12-12")];
  await world.run();
  world.items.push(entry("b", "Aada: Joulukonsertti", "2026-12-12", { time: "17:00" }));
  world.answer = () => ({ repeats: [{ keep: "Joulukonsertti", same: ["Konsertti"] }], unwanted: { Joulukonsertti: "Epävarma." } });
  await world.run();
  assert.deepEqual(world.shown(), ["Aada: Joulukonsertti"]);
});

test("a copy whose message got a new id is not written again", async (t) => {
  const world = setup(t);
  world.items = [entry("a", "Aada: Juhla", "2026-12-10"), entry("b", "Aada: Juhlat", "2026-12-10")];
  world.answer = () => ({ repeats: [{ keep: "Juhla", same: ["Juhlat"] }] });
  await world.run();
  world.items = [entry("new", "Aada: Juhla", "2026-12-10")];
  world.superseded = ["wilma-message-group:a:"];
  assert.deepEqual(world.shown(), ["Aada: Juhla"]);
});

test("an exam hides only entries about its own child, also through a repeat", async (t) => {
  const world = setup(t);
  world.exams = [exam("Aada Esimerkki")];
  world.items = [entry("a", "Aada & Onni: Matikan koe", "2026-12-10")];
  world.answer = () => ({ repeats: [{ keep: "Matematiikka", same: ["Matikan koe"] }] });
  await world.run();
  assert.deepEqual(world.shown(), ["Aada & Onni: Matikan koe"]);

  const chained = setup(t);
  chained.exams = [exam("Aada Esimerkki")];
  chained.items = [entry("a", "Aada: Matikan koe", "2026-12-10"), entry("b", "Onni: Koe", "2026-12-10"), entry("c", "Aada: Matikka", "2026-12-10")];
  chained.answer = () => ({ repeats: [{ keep: "Matikan koe", same: ["Koe"] }, { keep: "Matematiikka", same: ["Matikan koe", "Matikka"] }] });
  await chained.run();
  assert.deepEqual(chained.shown(), ["Aada & Onni: Matikan koe"]);
  assert.match(chained.reason("c")!, /koelistalla/);
});

test("an exam unticked by hand does not hide the message's entry, before or after the merge", async (t) => {
  const world = setup(t);
  world.exams = [exam("Aada")];
  world.items = [entry("a", "Aada: Matikan koe", "2026-12-10")];
  world.answer = () => ({ repeats: [{ keep: "Matematiikka", same: ["Matikan koe"] }] });
  await world.run();
  assert.deepEqual(world.shown(), []);
  world.store.setCalendarSourceDropped(EXAM_ID, true);
  assert.deepEqual(world.shown(), ["Aada: Matikan koe"]);
  world.items = [];
  assert.deepEqual(world.shown(), ["Aada: Matikan koe"]);

  const before = setup(t);
  before.store.setCalendarSourceDropped(EXAM_ID, true);
  before.exams = [exam("Aada")];
  before.items = [entry("a", "Aada: Matikan koe", "2026-12-10")];
  await before.run();
  assert.deepEqual(before.calls[0]!.lines.map((line) => line.title), ["Matikan koe"]);
  assert.deepEqual(before.shown(), ["Aada: Matikan koe"]);
});

test("an entry returns when its exam leaves Wilma's list or the entry gets another child", async (t) => {
  for (const change of ["exam gone", "child added"]) {
    const world = setup(t);
    world.exams = [exam("Aada")];
    world.items = [entry("a", "Aada: Matikan koe", "2026-12-10")];
    world.answer = () => ({ repeats: [{ keep: "Matematiikka", same: ["Matikan koe"] }] });
    await world.run();
    await world.run();
    assert.equal(world.calls.length, 1);
    assert.deepEqual(world.shown(), []);
    if (change === "exam gone") world.exams = [];
    else world.items = [entry("a", "Aada & Onni: Matikan koe", "2026-12-10")];
    if (change === "exam gone") world.answer = () => ({});
    await world.run();
    assert.equal(world.shown().length, 1, change);
  }
});

test("a hidden repeat without a message returns when the kept entry moves to another day", async (t) => {
  const world = setup(t);
  world.google = [entry("old", "Aada: Konsertti", "2026-12-12")];
  world.items = [entry("a", "Aada: Joulukonsertti", "2026-12-12")];
  world.answer = () => ({ repeats: [{ keep: "Joulukonsertti", same: ["Konsertti"] }] });
  await world.run();
  assert.deepEqual(world.shown(), ["Aada: Joulukonsertti"]);
  world.google = [];
  world.items = [entry("a", "Aada: Joulukonsertti", "2026-12-13")];
  world.answer = () => ({});
  await world.run();
  assert.deepEqual(world.shown(), ["Aada: Joulukonsertti", "Aada: Konsertti"]);
  assert.ok(tidyView(world.store, TODAY).touched.some((row) => row.sourceId === "wilma-message-group:old:0"));
  world.store.setCalendarTidyEnabled(false);
  assert.deepEqual(world.shown(), ["Aada: Joulukonsertti", "Aada: Konsertti"]);
});
