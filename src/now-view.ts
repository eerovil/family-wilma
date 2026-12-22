import { createHash } from "node:crypto";
import { withoutDiaryDoubles } from "./homework-view.js";
import { canonicalMessageSourcePrefix } from "./message-calendar.js";
import type { GroupedMessage } from "./message-group.js";
import { escapeHtml, messageAnchor } from "./message-view.js";
import type { PedanetHomework } from "./pedanet-homework.js";
import { addDaysToDate, helsinkiDate, type SchoolDay } from "./school-days.js";
import type { MessageAnalysis, SavedTodo } from "./store.js";
import type { FetchedExam, FetchedHomework } from "./wilma.js";

export const NOW_VIEW_CSS = ".now-nav{display:flex;gap:10px;margin:0 0 18px}.now-nav .button{padding:11px 12px;font-size:.98rem}.now h2{margin:0 0 8px;font-size:1.15rem}.now ul{list-style:none;margin:0;padding:0}.now li{padding:9px 0;border-top:1px solid #eef0f4;line-height:1.4}.now li:first-child{border-top:0}.now h3{margin:14px 0 0;font-size:1rem}.now .when{font-weight:700}.now .soon{color:#b91c1c}.now-todo{display:flex;align-items:flex-start;gap:11px}.now-todo input[type=checkbox]{width:22px;height:22px;margin:1px 0 0;flex:none}.now-todo div{min-width:0}.now-todo label{font-weight:600}.now-todo label.dropped{text-decoration:line-through}.now-todo noscript button{width:auto;padding:4px 10px;font-size:.82rem}.now summary{cursor:pointer}.now .message-body{margin:10px 0;padding:10px;background:#f5f7fb;border-radius:9px}.now-text{white-space:pre-wrap}.now .error{margin:0 0 14px}";

/** Messages this recent are listed as new. */
const NEW_MESSAGE_DAYS = 7;
/** How many of each child's latest homework days are listed. */
const HOMEWORK_DAYS = 2;

export interface NowPageData {
  now: Date;
  /** Ready-made HTML that tells what is missing or old. */
  problems: string;
  openTodos: SavedTodo[];
  doneTodos: SavedTodo[];
  messages: Array<{ message: GroupedMessage; analysis: MessageAnalysis | null }>;
  exams: FetchedExam[];
  droppedSourceIds: ReadonlySet<string>;
  schoolDays: SchoolDay[];
  homework: FetchedHomework[];
  pedanet: PedanetHomework[];
}

export function renderNowPage(data: NowPageData): string {
  const today = helsinkiDate(data.now);
  return `<div class="now" data-now-page><h1>Nyt</h1>
<nav class="now-nav"><a class="button secondary" href="/homework">Kotitehtävät</a><a class="button secondary" href="/messages">Viestit</a></nav>
${data.problems}${todoSection(data, today)}${examSection(data, today)}${morningSection(data, today)}${homeworkSection(data, today)}${messageSection(data, today)}</div>`;
}

function section(title: string, content: string): string {
  return `<section class="card"><h2>${title}</h2>${content}</section>`;
}

function pills(names: string[]): string {
  return names.map((name) => `<span class="pill">${escapeHtml(name)}</span>`).join("");
}

function dayLabel(date: string, today: string): string {
  if (date === today) return "tänään";
  if (date === addDaysToDate(today, 1)) return "huomenna";
  const value = new Date(`${date}T00:00:00Z`);
  return Number.isNaN(value.getTime())
    ? date
    : new Intl.DateTimeFormat("fi-FI", { weekday: "short", day: "numeric", month: "numeric", timeZone: "UTC" }).format(value);
}

function when(date: string, today: string): string {
  const soon = date <= addDaysToDate(today, 1);
  return `<span class="when${soon ? " soon" : ""}">${escapeHtml(dayLabel(date, today))}</span>`;
}

function todoSection(data: NowPageData, today: string): string {
  const linkable = new Set(data.messages.map(({ message }) => canonicalMessageSourcePrefix(message)));
  const row = (todo: SavedTodo) => {
    const id = `todo-${createHash("sha256").update(todo.id).digest("hex").slice(0, 16)}`;
    const done = todo.doneAt !== null;
    const source = linkable.has(todo.messageKey)
      ? `<a class="toplink" href="/messages#${messageAnchor(todo.messageKey)}">${escapeHtml(todo.subject)}</a>`
      : escapeHtml(todo.subject);
    const time = done
      ? `Tehty ${escapeHtml(dayLabel(helsinkiDate(new Date(todo.doneAt!)), today))}`
      : todo.deadline ? `Viimeistään ${when(todo.deadline, today)}` : "Ei määräaikaa";
    return `<li><form class="now-todo" method="post" action="/todos/done"><input type="hidden" name="id" value="${escapeHtml(todo.id)}">`
      + `<input type="checkbox" id="${id}" name="done" value="1"${done ? " checked" : ""} data-autosubmit>`
      + `<div><label for="${id}"${done ? ' class="muted dropped"' : ""}>${escapeHtml(todo.title)}</label>`
      + `<div>${pills(todo.children)}${time}</div><div class="muted">${source}</div>`
      + `<noscript><button type="submit">Tallenna</button></noscript></div></form></li>`;
  };
  const unread = data.messages.filter(({ analysis }) => !analysis).length;
  const withoutTodos = data.messages.filter(({ analysis }) => analysis && !analysis.todos).length;
  const notes = [
    unread ? `${unread === 1 ? "1 viesti on" : `${unread} viestiä on`} vielä lukematta, joten tehtäviä voi puuttua.` : "",
    withoutTodos ? `${withoutTodos === 1 ? "1 viesti" : `${withoutTodos} viestiä`} on luettu ennen tehtävälistaa. ${withoutTodos === 1 ? "Sen" : "Niiden"} tehtävät eivät ole tässä.` : "",
  ].filter(Boolean).map((note) => `<p class="muted">${note}</p>`).join("");
  const open = data.openTodos.length ? `<ul>${data.openTodos.map(row).join("")}</ul>` : "<p>Ei avoimia tehtäviä.</p>";
  const done = data.doneTodos.length
    ? `<details><summary class="muted">Tehdyt (${data.doneTodos.length})</summary><ul>${data.doneTodos.map(row).join("")}</ul></details>`
    : "";
  return section("Tehtävää", `${open}${notes}${done}`);
}

function examSection(data: NowPageData, today: string): string {
  const exams = data.exams
    .filter((exam) => exam.date >= today && !data.droppedSourceIds.has(exam.sourceId))
    .sort((left, right) => left.date.localeCompare(right.date) || left.child.localeCompare(right.child, "fi"));
  return section("Tulevat kokeet", exams.length
    ? `<ul>${exams.map((exam) => `<li>${pills([exam.child])}${when(exam.date, today)} · ${escapeHtml(exam.subject)}${exam.description ? `<div class="muted now-text">${escapeHtml(exam.description)}</div>` : ""}</li>`).join("")}</ul>`
    : "<p>Ei tulevia kokeita.</p>");
}

function morningSection(data: NowPageData, today: string): string {
  const time = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Helsinki", hour: "2-digit", minute: "2-digit" }).format(data.now);
  const children = [...new Set(data.schoolDays.map((day) => day.child))];
  const rows = children.map((child) => {
    const next = data.schoolDays
      .filter((day) => day.child === child && day.firstLessonStart
        && (day.date > today || (day.date === today && day.firstLessonStart > time)))
      .sort((left, right) => left.date.localeCompare(right.date))[0];
    return `<li>${pills([child])}${next
      ? `<span class="when">${escapeHtml(dayLabel(next.date, today))} klo ${escapeHtml(next.firstLessonStart!.replace(/^0/, "").replace(":", "."))}</span>${next.absent ? " · merkitty poissaolevaksi" : ""}`
      : "Ei koulua lähipäivinä"}</li>`;
  });
  return section("Seuraava kouluaamu", rows.length ? `<ul>${rows.join("")}</ul>` : "<p>Lukujärjestystä ei ole haettu.</p>");
}

function homeworkSection(data: NowPageData, today: string): string {
  const rows = [
    ...withoutDiaryDoubles(data.homework).map((item) => ({
      child: item.child, date: item.date, subject: item.subject || item.subjectCode, text: item.homework,
    })),
    // The class page belongs to this one child; the homework page names it the same way.
    ...data.pedanet.map((item) => ({ child: "Einari · Peda.net", date: item.date, subject: "Läksyt", text: item.content })),
  ];
  const children = [...new Set(rows.map((row) => row.child))].sort((left, right) => left.localeCompare(right, "fi"));
  return section("Uusimmat läksyt", children.map((child) => {
    const own = rows.filter((row) => row.child === child).sort((left, right) => right.date.localeCompare(left.date));
    const days = [...new Set(own.map((row) => row.date))].slice(0, HOMEWORK_DAYS);
    return `<h3>${escapeHtml(child)}</h3><ul>${own.filter((row) => days.includes(row.date)).map((row) =>
      `<li><strong>${escapeHtml(row.subject)}</strong> <span class="muted">${escapeHtml(dayLabel(row.date, today))}</span><div class="now-text">${escapeHtml(row.text)}</div></li>`).join("")}</ul>`;
  }).join("") || "<p>Ei läksyjä viime päiviltä.</p>");
}

function messageSection(data: NowPageData, today: string): string {
  const from = addDaysToDate(today, 1 - NEW_MESSAGE_DAYS);
  const rows = data.messages.flatMap(({ message, analysis }) => {
    const date = helsinkiDate(message.displaySentAt);
    if (date < from) return [];
    const anchor = messageAnchor(canonicalMessageSourcePrefix(message));
    return [`<li><details><summary>${pills(message.children)}${escapeHtml(analysis?.summary ?? message.subject)} <span class="muted">${escapeHtml(dayLabel(date, today))}${analysis ? "" : " · ei vielä luettu"}</span></summary>`
      + `<div class="message-body"><strong>${escapeHtml(message.subject)}</strong>\n<span class="muted">${escapeHtml(message.sender)}</span>\n\n${escapeHtml(message.content)}</div>`
      + `<a class="toplink" href="/messages#${anchor}">Avaa viestisivulla</a></details></li>`];
  });
  return section("Uudet viestit", rows.length ? `<ul>${rows.join("")}</ul>` : "<p>Ei viestejä viimeisen viikon ajalta.</p>");
}
