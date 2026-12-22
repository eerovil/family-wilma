import { createHash } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { SourceCalendarItem } from "./wilma.js";

export interface CalendarItem {
  title: string;
  date: string;
  time: string | null;
  endDate: string | null;
  description: string | null;
}

export interface TodoItem {
  title: string;
  /** Last day to do it, YYYY-MM-DD. */
  deadline: string | null;
}

export interface MessageAnalysis {
  calendarItems: CalendarItem[];
  hasOtherContent: boolean;
  /** One line for the front page. Messages read before it existed have neither this nor todos. */
  summary?: string;
  todos?: TodoItem[];
}

/** One thing to do, kept apart from the 30-day message copy because a deadline can be later. */
export interface SavedTodo extends TodoItem {
  id: string;
  children: string[];
  /** The message it came from: its calendar source prefix and its title. */
  messageKey: string;
  subject: string;
  sentAt: string;
  doneAt: string | null;
  /** When it was first saved. Null for those saved before this was kept: they are never new. */
  createdAt: string | null;
}

/** A coming message entry as the tidy-up saw it. The copy lets it return after its message has left the 30-day list. */
export interface CalendarEntry {
  sourceId: string;
  /** Its title has no children's names; they are kept apart so that repeats can be merged. */
  item: SourceCalendarItem;
  children: string[];
  /** Was left out at some point: for the next school year, as a repeat or as unwanted. */
  held: boolean;
  decided: boolean;
  /** The entry this one repeats. */
  sameAs: string | null;
  /** Why it was left out, in Finnish. */
  reason: string | null;
  /** Paid answers that could not be used while this was undecided. */
  tries: number;
}

export interface AnalysisIdentity {
  accountId: string;
  studentNumber: string;
  messageId: number;
  content: string;
  analyzerVersion: string;
}

export interface AnalysisBatchStatus {
  batchId: string;
  status: string;
  total: number;
  succeeded: number;
  failed: number;
  imported: number;
  updatedAt: string;
}

export type SyncErrorCategory =
  | "analysis_failed"
  | "wilma_failed"
  | "google_not_connected"
  | "google_login_expired"
  | "google_failed";

/** The outcome of the last finished analyse-and-sync run, kept across restarts. */
export interface LastCalendarSync {
  finishedAt: string;
  state: "success" | "error";
  result: { created: number; updated: number; unchanged: number; deleted: number; skipped: number } | null;
  errorCategory: SyncErrorCategory | null;
  /** Some messages could not be read in this run; the sync itself still ran. */
  analysisFailed?: boolean;
}

export interface PendingAnalysisBatch {
  batchId: string;
  providerBatchId: string;
}

export class AnalysisStore {
  private readonly db: DatabaseSync;

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    chmodSync(dataDir, 0o700);
    const databasePath = join(dataDir, "family-wilma.sqlite");
    this.db = new DatabaseSync(databasePath);
    chmodSync(databasePath, 0o600);
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS message_analysis (
        cache_key TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        student_number TEXT NOT NULL,
        message_id INTEGER NOT NULL,
        content_hash TEXT NOT NULL,
        analyzer_version TEXT NOT NULL,
        analysis_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS analysis_batches (
        batch_id TEXT PRIMARY KEY,
        provider_batch_id TEXT,
        status TEXT NOT NULL,
        total INTEGER NOT NULL,
        succeeded INTEGER NOT NULL DEFAULT 0,
        failed INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS analysis_batch_items (
        batch_id TEXT NOT NULL,
        custom_id TEXT NOT NULL,
        cache_key TEXT NOT NULL,
        account_id TEXT NOT NULL,
        student_number TEXT NOT NULL,
        message_id INTEGER NOT NULL,
        content_hash TEXT NOT NULL,
        analyzer_version TEXT NOT NULL,
        imported INTEGER NOT NULL DEFAULT 0,
        unusable INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (batch_id, custom_id),
        FOREIGN KEY (batch_id) REFERENCES analysis_batches(batch_id)
      );
      CREATE INDEX IF NOT EXISTS analysis_batch_items_cache_key ON analysis_batch_items(cache_key);
      CREATE TABLE IF NOT EXISTS dropped_calendar_sources (
        source_id TEXT PRIMARY KEY,
        dropped_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS kept_calendar_sources (
        source_id TEXT PRIMARY KEY,
        kept_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS calendar_entries (
        source_id TEXT PRIMARY KEY,
        item_json TEXT NOT NULL,
        children_json TEXT NOT NULL,
        held INTEGER NOT NULL DEFAULT 0,
        decided INTEGER NOT NULL DEFAULT 0,
        same_as TEXT,
        reason TEXT,
        tries INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS settings (
        name TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS todos (
        todo_id TEXT PRIMARY KEY,
        message_key TEXT NOT NULL,
        children_json TEXT NOT NULL,
        title TEXT NOT NULL,
        deadline TEXT,
        subject TEXT NOT NULL,
        sent_at TEXT NOT NULL,
        done_at TEXT,
        created_at TEXT
      );
      CREATE TABLE IF NOT EXISTS last_calendar_sync (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        sync_json TEXT NOT NULL
      );
    `);
    const batchColumns = this.db.prepare("PRAGMA table_info(analysis_batches)").all() as unknown as Array<{ name: string }>;
    if (!batchColumns.some((column) => column.name === "provider_batch_id")) {
      this.db.exec("ALTER TABLE analysis_batches ADD COLUMN provider_batch_id TEXT");
      this.db.exec("UPDATE analysis_batches SET provider_batch_id = batch_id");
    }
    const itemColumns = this.db.prepare("PRAGMA table_info(analysis_batch_items)").all() as unknown as Array<{ name: string }>;
    if (!itemColumns.some((column) => column.name === "unusable")) {
      this.db.exec("ALTER TABLE analysis_batch_items ADD COLUMN unusable INTEGER NOT NULL DEFAULT 0");
    }
    const todoColumns = this.db.prepare("PRAGMA table_info(todos)").all() as unknown as Array<{ name: string }>;
    if (!todoColumns.some((column) => column.name === "created_at")) {
      this.db.exec("ALTER TABLE todos ADD COLUMN created_at TEXT");
    }
    this.db.exec("CREATE UNIQUE INDEX IF NOT EXISTS analysis_batches_provider_id ON analysis_batches(provider_batch_id)");
  }

  /**
   * Calendar sources the household has unchecked. Sync skips them and deletes
   * the managed event they already created, so a wrong AI guess or an exam that
   * does not belong in the calendar can be taken out and put back by hand.
   */
  droppedCalendarSources(): string[] {
    return (this.db.prepare("SELECT source_id FROM dropped_calendar_sources").all() as unknown as Array<{ source_id: string }>)
      .map((row) => row.source_id);
  }

  /** Sources ticked by hand. The tidy-up never hides these. */
  keptCalendarSources(): string[] {
    return (this.db.prepare("SELECT source_id FROM kept_calendar_sources").all() as unknown as Array<{ source_id: string }>)
      .map((row) => row.source_id);
  }

  setCalendarSourceDropped(sourceId: string, dropped: boolean, now = new Date()): void {
    if (!sourceId.trim()) throw new Error("Calendar source id cannot be empty");
    const [to, from, column] = dropped
      ? ["dropped_calendar_sources", "kept_calendar_sources", "dropped_at"]
      : ["kept_calendar_sources", "dropped_calendar_sources", "kept_at"];
    this.transaction(() => {
      this.db.prepare(`DELETE FROM ${from} WHERE source_id = ?`).run(sourceId);
      this.db.prepare(`INSERT INTO ${to} (source_id, ${column}) VALUES (?, ?) ON CONFLICT(source_id) DO NOTHING`)
        .run(sourceId, now.toISOString());
    });
  }

  /** Titles of message entries unticked by hand, newest first, so the tidy-up can learn from them. */
  removedCalendarTitles(limit: number): string[] {
    const rows = this.db.prepare("SELECT source_id FROM dropped_calendar_sources ORDER BY dropped_at DESC, source_id").all() as unknown as Array<{ source_id: string }>;
    const saved = this.db.prepare(`
      SELECT json_extract(analysis_json, ?) AS title FROM message_analysis
      WHERE account_id = ? AND student_number = ? AND message_id = ? ORDER BY created_at DESC LIMIT 1
    `);
    const titles = rows.flatMap(({ source_id }) => {
      const group = /^wilma-message-group:([^:]+):(\d+)$/.exec(source_id);
      const single = /^wilma-(message|notice):(.+):([^:]+):(\d+):(\d+)$/.exec(source_id);
      const row = group
        ? saved.get(`$.calendarItems[${group[2]}].title`, "logical-message", group[1]!, 0)
        : single
          ? saved.get(`$.calendarItems[${single[5]}].title`, `${single[2]}${single[1] === "notice" ? ":notice" : ""}`, single[3]!, Number(single[4]))
          : undefined;
      const title = (row as { title: string | null } | undefined)?.title;
      return title ? [title] : [];
    });
    return [...new Set(titles)].slice(0, limit);
  }

  calendarEntries(): CalendarEntry[] {
    const rows = this.db.prepare(`
      SELECT source_id AS sourceId, item_json AS item, children_json AS children, held, decided, same_as AS sameAs, reason, tries
      FROM calendar_entries ORDER BY json_extract(item_json, '$.date'), source_id
    `).all() as unknown as Array<Omit<CalendarEntry, "item" | "children" | "held" | "decided"> & Record<"item" | "children", string> & Record<"held" | "decided", number>>;
    return rows.map((row) => ({
      ...row,
      item: JSON.parse(row.item) as SourceCalendarItem,
      children: JSON.parse(row.children) as string[],
      held: Boolean(row.held),
      decided: Boolean(row.decided),
    }));
  }

  /** Repeating this changes nothing; an entry whose title or time changed is decided again, and so are its repeats. */
  saveCalendarEntries(entries: Array<Pick<CalendarEntry, "sourceId" | "item" | "children" | "held">>): void {
    const old = new Map(this.calendarEntries().map((row) => [row.sourceId, row]));
    const what = ({ title, date, time, endTime, endDate }: SourceCalendarItem) => JSON.stringify([title, date, time, endTime ?? null, endDate]);
    const save = this.db.prepare(`
      INSERT INTO calendar_entries (source_id, item_json, children_json, held) VALUES (?, ?, ?, ?)
      ON CONFLICT(source_id) DO UPDATE SET item_json = excluded.item_json, children_json = excluded.children_json,
        held = MAX(held, excluded.held)
    `);
    const changed: string[] = [];
    this.transaction(() => {
      for (const { sourceId, item, children, held } of entries) {
        save.run(sourceId, JSON.stringify(item), JSON.stringify(children), held ? 1 : 0);
        const before = old.get(sourceId);
        if (before && what(before.item) !== what(item)) changed.push(sourceId);
      }
      this.undecide(changed);
    });
  }

  /** These and their repeats are judged again. Until then they are shown. */
  undecideCalendarEntries(sourceIds: string[]): void {
    this.transaction(() => this.undecide(sourceIds));
  }

  private undecide(sourceIds: string[]): void {
    const undecide = this.db.prepare(`
      UPDATE calendar_entries SET held = MAX(held, same_as IS NOT NULL OR reason IS NOT NULL),
        decided = 0, same_as = NULL, reason = NULL, tries = 0
      WHERE source_id = ? OR same_as = ?
    `);
    for (const sourceId of sourceIds) undecide.run(sourceId, sourceId);
  }

  saveCalendarDecisions(decisions: Array<Pick<CalendarEntry, "sourceId" | "sameAs" | "reason">>): void {
    const save = this.db.prepare("UPDATE calendar_entries SET decided = 1, same_as = ?, reason = ? WHERE source_id = ?");
    this.transaction(() => { for (const { sourceId, sameAs, reason } of decisions) save.run(sameAs, reason, sourceId); });
  }

  countCalendarTidyTry(sourceIds: string[]): void {
    const count = this.db.prepare("UPDATE calendar_entries SET tries = tries + 1 WHERE source_id = ?");
    this.transaction(() => { for (const sourceId of sourceIds) count.run(sourceId); });
  }

  calendarTidyEnabled(): boolean {
    return !this.db.prepare("SELECT 1 FROM settings WHERE name = 'calendar_tidy' AND value = 'off'").get();
  }

  setCalendarTidyEnabled(enabled: boolean): void {
    this.db.prepare("INSERT INTO settings (name, value) VALUES ('calendar_tidy', ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value")
      .run(enabled ? "on" : "off");
  }

  private transaction(run: () => void): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      run();
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Safe to repeat: a saved row keeps its tick and the time it was first saved. */
  saveTodos(message: Pick<SavedTodo, "messageKey" | "children" | "subject" | "sentAt">, todos: TodoItem[], now = new Date()): void {
    const insert = this.db.prepare(`
      INSERT INTO todos (todo_id, message_key, children_json, title, deadline, subject, sent_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(todo_id) DO UPDATE SET children_json = excluded.children_json
      WHERE children_json <> excluded.children_json
    `);
    todos.forEach((todo, index) => insert.run(`${message.messageKey}${index}`, message.messageKey,
      JSON.stringify(message.children), todo.title, todo.deadline, message.subject, message.sentAt, now.toISOString()));
  }

  /** Not done and not past the deadline on the given Helsinki date; nearest deadline first, undated last. */
  openTodos(today: string): SavedTodo[] {
    return this.selectTodos("done_at IS NULL AND (deadline IS NULL OR deadline >= ?) ORDER BY deadline IS NULL, deadline, sent_at DESC, todo_id", today);
  }

  doneTodos(): SavedTodo[] {
    return this.selectTodos("done_at IS NOT NULL ORDER BY done_at DESC, todo_id");
  }

  setTodoDone(id: string, done: boolean, now = new Date()): void {
    this.db.prepare("UPDATE todos SET done_at = CASE WHEN ? THEN COALESCE(done_at, ?) END WHERE todo_id = ?")
      .run(done ? 1 : 0, now.toISOString(), id);
  }

  private selectTodos(where: string, ...values: string[]): SavedTodo[] {
    const rows = this.db.prepare(`
      SELECT todo_id AS id, message_key AS messageKey, children_json AS children, title, deadline, subject,
             sent_at AS sentAt, done_at AS doneAt, created_at AS createdAt
      FROM todos WHERE ${where}
    `).all(...values) as unknown as Array<Omit<SavedTodo, "children"> & { children: string }>;
    return rows.map((row) => ({ ...row, children: JSON.parse(row.children) as string[] }));
  }

  lastCalendarSync(): LastCalendarSync | null {
    const row = this.db.prepare("SELECT sync_json FROM last_calendar_sync WHERE id = 1").get() as
      | { sync_json: string }
      | undefined;
    if (!row) return null;
    try {
      return JSON.parse(row.sync_json) as LastCalendarSync;
    } catch {
      return null;
    }
  }

  saveLastCalendarSync(sync: LastCalendarSync): void {
    this.db.prepare(`
      INSERT INTO last_calendar_sync (id, sync_json) VALUES (1, ?)
      ON CONFLICT(id) DO UPDATE SET sync_json = excluded.sync_json
    `).run(JSON.stringify(sync));
  }

  key(identity: AnalysisIdentity): { key: string; contentHash: string } {
    const contentHash = createHash("sha256").update(identity.content).digest("hex");
    const key = createHash("sha256")
      .update([identity.accountId, identity.studentNumber, String(identity.messageId), contentHash, identity.analyzerVersion].join("\0"))
      .digest("hex");
    return { key, contentHash };
  }

  get(identity: AnalysisIdentity): MessageAnalysis | null {
    const { key } = this.key(identity);
    const row = this.db.prepare("SELECT analysis_json FROM message_analysis WHERE cache_key = ?").get(key) as
      | { analysis_json: string }
      | undefined;
    if (!row) return null;
    try {
      return JSON.parse(row.analysis_json) as MessageAnalysis;
    } catch {
      return null;
    }
  }

  put(identity: AnalysisIdentity, analysis: MessageAnalysis): void {
    const { key, contentHash } = this.key(identity);
    this.db.prepare(`
      INSERT OR REPLACE INTO message_analysis
        (cache_key, account_id, student_number, message_id, content_hash, analyzer_version, analysis_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      key,
      identity.accountId,
      identity.studentNumber,
      identity.messageId,
      contentHash,
      identity.analyzerVersion,
      JSON.stringify(analysis),
      new Date().toISOString(),
    );
  }

  reserveBatch(batchId: string, items: Array<{ customId: string; identity: AnalysisIdentity }>): void {
    const now = new Date().toISOString();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare(`
        INSERT INTO analysis_batches (batch_id, status, total, created_at, updated_at)
        VALUES (?, 'submitting', ?, ?, ?)
      `).run(batchId, items.length, now, now);
      const insert = this.db.prepare(`
        INSERT INTO analysis_batch_items
          (batch_id, custom_id, cache_key, account_id, student_number, message_id, content_hash, analyzer_version)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const item of items) {
        const { key, contentHash } = this.key(item.identity);
        insert.run(batchId, item.customId, key, item.identity.accountId, item.identity.studentNumber,
          item.identity.messageId, contentHash, item.identity.analyzerVersion);
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  attachProviderBatch(batchId: string, providerBatchId: string): void {
    this.db.prepare(`
      UPDATE analysis_batches
      SET provider_batch_id = ?, status = 'in_progress', updated_at = ?
      WHERE batch_id = ? AND status = 'submitting'
    `).run(providerBatchId, new Date().toISOString(), batchId);
  }

  /** "submitting" means the sending ended unclearly: it may have been paid for, but no answer will come. */
  hasPending(identity: AnalysisIdentity, statuses: Array<"submitting" | "in_progress"> = ["submitting", "in_progress"]): boolean {
    const { key } = this.key(identity);
    const row = this.db.prepare(`
      SELECT 1 AS present
      FROM analysis_batch_items i
      JOIN analysis_batches b ON b.batch_id = i.batch_id
      WHERE i.cache_key = ? AND b.status IN (${statuses.map(() => "?").join(", ")})
      LIMIT 1
    `).get(key, ...statuses) as { present: number } | undefined;
    return Boolean(row);
  }

  pendingBatches(): PendingAnalysisBatch[] {
    const rows = this.db.prepare(
      "SELECT batch_id, provider_batch_id FROM analysis_batches WHERE status = 'in_progress' ORDER BY created_at",
    ).all() as unknown as Array<{ batch_id: string; provider_batch_id: string }>;
    return rows.map((row) => ({ batchId: row.batch_id, providerBatchId: row.provider_batch_id }));
  }

  updateBatch(batchId: string, counts: { succeeded: number; failed: number }): void {
    this.db.prepare(`
      UPDATE analysis_batches SET succeeded = ?, failed = ?, updated_at = ? WHERE batch_id = ?
    `).run(counts.succeeded, counts.failed, new Date().toISOString(), batchId);
  }

  putBatchResult(batchId: string, customId: string, analysis: MessageAnalysis): void {
    const item = this.db.prepare(`
      SELECT cache_key, account_id, student_number, message_id, content_hash, analyzer_version
      FROM analysis_batch_items WHERE batch_id = ? AND custom_id = ?
    `).get(batchId, customId) as {
      cache_key: string;
      account_id: string;
      student_number: string;
      message_id: number;
      content_hash: string;
      analyzer_version: string;
    } | undefined;
    if (!item) throw new Error("Unknown analysis batch item");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare(`
        INSERT OR IGNORE INTO message_analysis
          (cache_key, account_id, student_number, message_id, content_hash, analyzer_version, analysis_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(item.cache_key, item.account_id, item.student_number, item.message_id, item.content_hash,
        item.analyzer_version, JSON.stringify(analysis), new Date().toISOString());
      this.db.prepare("UPDATE analysis_batch_items SET imported = 1 WHERE batch_id = ? AND custom_id = ?")
        .run(batchId, customId);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Remembers a paid answer that could not be used, so the timer does not buy it again and again. */
  markUnusable(batchId: string, customId: string): void {
    this.db.prepare("UPDATE analysis_batch_items SET unusable = 1 WHERE batch_id = ? AND custom_id = ?").run(batchId, customId);
  }

  unusableAnswers(identity: AnalysisIdentity): number {
    const row = this.db.prepare("SELECT COUNT(*) AS count FROM analysis_batch_items WHERE cache_key = ? AND unusable = 1")
      .get(this.key(identity).key) as { count: number };
    return row.count;
  }

  finishBatch(batchId: string, counts: { succeeded: number; failed: number }): void {
    this.db.prepare(`
      UPDATE analysis_batches SET status = 'ended', succeeded = ?, failed = ?, updated_at = ? WHERE batch_id = ?
    `).run(counts.succeeded, counts.failed, new Date().toISOString(), batchId);
  }

  batchStatuses(): AnalysisBatchStatus[] {
    const rows = this.db.prepare(`
      SELECT b.batch_id AS batchId, b.status, b.total, b.succeeded, b.failed, b.updated_at AS updatedAt,
             COALESCE(SUM(i.imported), 0) AS imported
      FROM analysis_batches b
      LEFT JOIN analysis_batch_items i ON i.batch_id = b.batch_id
      GROUP BY b.batch_id
      ORDER BY b.status = 'submitting' DESC, b.created_at DESC
      LIMIT 10
    `).all() as unknown as AnalysisBatchStatus[];
    return rows.map((row) => ({ ...row }));
  }
}
