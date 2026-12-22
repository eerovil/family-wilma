import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { withoutDiaryDoubles } from "./homework-view.js";
import { groupMessages } from "./message-group.js";
import { renderNowPage, type NowPageData } from "./now-view.js";
import { AnalysisStore, type SavedTodo } from "./store.js";
import type { FetchedHomework } from "./wilma.js";

// Monday 11 January 2027, 9:00 in Helsinki.
const NOW = new Date("2027-01-11T07:00:00Z");

function page(overrides: Partial<NowPageData>): string {
  return renderNowPage({
    now: NOW, problems: "", openTodos: [], doneTodos: [], messages: [], exams: [], droppedSourceIds: new Set(),
    schoolDays: [], homework: [], pedanet: [], ...overrides,
  });
}

function homework(overrides: Partial<FetchedHomework>): FetchedHomework {
  return {
    accountId: "school", studentNumber: "1", child: "Aino", date: "2027-01-08", subject: "Matematiikka",
    subjectCode: "MA", homework: "s. 12", teacher: "", teacherCode: "", ...overrides,
  };
}

function message(subject: string, sentAt: string, messageId: number) {
  return groupMessages([{
    accountId: "school", studentNumber: "1", child: "Aino", messageId, subject, sender: "Opettaja",
    sentAt: new Date(sentAt), content: `Body of ${subject}`,
  }])[0]!;
}

function todo(overrides: Partial<SavedTodo>): SavedTodo {
  return {
    id: "m:0", messageKey: "m:", children: ["Aino"], title: "Palauta lupa", deadline: null, subject: "Retki",
    sentAt: "2027-01-08T08:00:00.000Z", doneAt: null, createdAt: null, ...overrides,
  };
}

test("todos keep their tick, outlive the message and leave after the deadline", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "family-wilma-todos-"));
  try {
    const source = { messageKey: "m:", children: ["Aino"], subject: "Retki", sentAt: "2027-01-08T08:00:00.000Z" };
    const items = [{ title: "Undated", deadline: null }, { title: "Late", deadline: "2027-02-20" }, { title: "Soon", deadline: "2027-01-11" }];
    const store = new AnalysisStore(dataDir);
    store.saveTodos(source, items);
    assert.deepEqual(store.openTodos("2027-01-11").map((item) => item.title), ["Soon", "Late", "Undated"]);
    assert.deepEqual(store.openTodos("2027-01-12").map((item) => item.title), ["Late", "Undated"]);

    store.setTodoDone("m:0", true, NOW);
    // The same answer is saved again on every page view, also after a restart.
    const restarted = new AnalysisStore(dataDir);
    restarted.saveTodos({ ...source, children: ["Aino", "Eetu"] }, items);
    assert.deepEqual(restarted.openTodos("2027-01-12").map((item) => item.title), ["Late"]);
    assert.deepEqual(restarted.openTodos("2027-01-12")[0]?.children, ["Aino", "Eetu"]);
    assert.deepEqual(restarted.doneTodos().map((item) => [item.title, item.doneAt]), [["Undated", NOW.toISOString()]]);
    restarted.setTodoDone("m:0", false);
    assert.deepEqual(restarted.doneTodos(), []);
    assert.equal(restarted.openTodos("2027-01-12").length, 2);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("a homework row goes away only when the same child's diary row has its text", () => {
  const diary = homework({ source: "diary", homework: "Jakolasku.\nLäksy:  S. 12 ja 13" });
  const left = (row: FetchedHomework) => withoutDiaryDoubles([row, diary]).length;
  assert.equal(left(homework({})), 1);
  assert.equal(left(homework({ homework: "s. 1" })), 2);
  assert.equal(left(homework({ child: "Eetu" })), 2);
  assert.equal(left(homework({ date: "2027-01-07" })), 2);
  assert.equal(left(homework({ subject: "Englanti" })), 2);
  assert.equal(left(homework({ homework: " " })), 2);
  assert.equal(left(homework({ homework: "s. 12 (a+b)" })), 2);
});

test("a todo keeps the time it was first saved, and those from before that time have none", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "family-wilma-created-"));
  try {
    const old = new DatabaseSync(join(dataDir, "family-wilma.sqlite"));
    old.exec(`CREATE TABLE todos (todo_id TEXT PRIMARY KEY, message_key TEXT NOT NULL, children_json TEXT NOT NULL,
      title TEXT NOT NULL, deadline TEXT, subject TEXT NOT NULL, sent_at TEXT NOT NULL, done_at TEXT);
      INSERT INTO todos VALUES ('m:0', 'm:', '["Aino"]', 'Old', NULL, 'Retki', '2027-01-08T08:00:00.000Z', NULL)`);
    old.close();
    const source = { messageKey: "m:", children: ["Aino"], subject: "Retki", sentAt: "2027-01-08T08:00:00.000Z" };
    const items = [{ title: "Old", deadline: null }, { title: "New", deadline: null }];
    new AnalysisStore(dataDir).saveTodos(source, items, NOW);
    const restarted = new AnalysisStore(dataDir);
    restarted.saveTodos({ ...source, children: ["Aino", "Eetu"] }, items, new Date("2027-01-12T07:00:00Z"));
    assert.deepEqual(restarted.openTodos("2027-01-11").map((item) => [item.title, item.createdAt]), [["Old", null], ["New", NOW.toISOString()]]);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("the front page shows todos, summaries and what has not been read", () => {
  const read = message("Retki", "2027-01-10T08:00:00Z", 1);
  const old = message("Vanha tapa", "2027-01-09T08:00:00Z", 2);
  const unread = message("Uusi <asia>", "2027-01-11T06:00:00Z", 3);
  const lastMonth = message("Viime kuussa", "2026-12-20T08:00:00Z", 4);
  const html = page({
    openTodos: [todo({ deadline: "2027-01-12" }), todo({ id: "m:1", title: "Vastaa kyselyyn" })],
    doneTodos: [todo({ id: "m:2", title: "Maksa retki", doneAt: "2027-01-10T08:00:00.000Z" })],
    messages: [
      { message: read, analysis: { calendarItems: [], hasOtherContent: true, summary: "Retki on perjantaina.", todos: [] } },
      { message: old, analysis: { calendarItems: [], hasOtherContent: true } },
      { message: unread, analysis: null },
      { message: lastMonth, analysis: { calendarItems: [], hasOtherContent: true, summary: "Kuukauden takaa.", todos: [] } },
    ],
  });
  assert.match(html, /Palauta lupa<\/label>.*Viimeistään <span class="when soon">huomenna/);
  assert.match(html, /Vastaa kyselyyn<\/label>.*Ei määräaikaa/);
  assert.match(html, /Tehdyt \(1\).*checked.*Maksa retki/);
  assert.match(html, /Retki on perjantaina\./);
  assert.match(html, /Vanha tapa/);
  assert.match(html, /Uusi &lt;asia&gt; <span class="muted">tänään · ei vielä luettu/);
  assert.match(html, /1 viesti on vielä lukematta/);
  assert.match(html, /1 viesti on luettu ennen tehtävälistaa/);
  assert.doesNotMatch(html, /Kuukauden takaa/);
});

test("the front page lists coming exams and the next school morning of each child", () => {
  const exam = (sourceId: string, date: string, subject: string) => ({ sourceId, child: "Aino", subject, date, description: "", teacher: "" });
  const html = page({
    exams: [exam("c", "2027-01-20", "Historia"), exam("a", "2027-01-11", "Englanti"), exam("b", "2027-01-10", "Mennyt"), exam("d", "2027-01-15", "Poistettu")],
    droppedSourceIds: new Set(["d"]),
    schoolDays: [
      { child: "Aino", date: "2027-01-11", firstLessonStart: "08:15", absent: false },
      { child: "Aino", date: "2027-01-12", firstLessonStart: "09:00", absent: true },
      { child: "Eetu", date: "2027-01-11", firstLessonStart: "10:15", absent: false },
      { child: "Iida", date: "2027-01-11", firstLessonStart: null, absent: false },
    ],
  });
  assert.ok(html.indexOf("Englanti") < html.indexOf("Historia"));
  assert.doesNotMatch(html, /Mennyt|Poistettu/);
  assert.match(html, /Aino<\/span><span class="when">huomenna klo 9\.00<\/span> · merkitty poissaolevaksi/);
  assert.match(html, /Eetu<\/span><span class="when">tänään klo 10\.15/);
  assert.match(html, /Iida<\/span>Ei koulua lähipäivinä/);
});

test("the front page keeps each child's two latest homework days without doubles", () => {
  const html = page({
    homework: [
      homework({}), homework({ source: "diary", homework: "Läksy s. 12" }),
      homework({ date: "2027-01-07", homework: "Toiseksi uusin" }),
      homework({ date: "2027-01-05", homework: "Liian vanha" }),
      homework({ child: "Eetu", date: "2027-01-04", homework: "Eetun uusin" }),
    ],
  });
  assert.equal(html.match(/s\. 12/g)?.length, 1);
  assert.match(html, /Toiseksi uusin/);
  assert.match(html, /Eetun uusin/);
  assert.doesNotMatch(html, /Liian vanha/);
});
