import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { AppConfig } from "./config.js";
import { CalendarSyncError, GoogleCalendarService, UnauthorizedGoogleAccountError } from "./google.js";
import type { SourceCalendarItem } from "./wilma.js";

function service(googleAllowedLoginEmails = ["eero@example.com"]) {
  const dataDir = mkdtempSync(join(tmpdir(), "family-wilma-google-"));
  const config: AppConfig = {
    pedanetHomeworkUrl: null,
    pedanetHomeworkModuleId: null,
    analysisMode: "anthropic",
    port: 3000,
    host: "127.0.0.1",
    baseUrl: "http://localhost:3000",
    dataDir,
    anthropicApiKey: "test",
    googleClientId: "test",
    googleClientSecret: "test",
    googleAllowedEmail: "eero@example.com",
    googleAllowedLoginEmails,
    wilmaAccounts: [],
    backgroundRefreshHours: 0,
    homeAssistantToken: null,
  };
  return {
    calendar: new GoogleCalendarService(config, { sleep: async () => {}, random: () => 0 }),
    dataDir,
  };
}

test("timed events stay one hour long across Helsinki winter time", () => {
  const { calendar, dataDir } = service();
  try {
    const item: SourceCalendarItem = {
      sourceId: "test:winter",
      title: "Winter event",
      date: "2026-12-15",
      time: "18:00",
      endTime: "19:30",
      endDate: null,
      description: null,
    };
    const event = (calendar as unknown as { eventFor(item: SourceCalendarItem): { start: { dateTime?: string }; end: { dateTime?: string } } }).eventFor(item);
    assert.equal(event.start.dateTime, "2026-12-15T18:00:00");
    assert.equal(event.end.dateTime, "2026-12-15T19:30:00");
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("Google offset timestamps compare equal to the desired Helsinki wall time", () => {
  const { calendar, dataDir } = service();
  try {
    const item: SourceCalendarItem = {
      sourceId: "test:summer",
      title: "Summer event",
      date: "2026-06-15",
      time: "18:00",
      endDate: null,
      description: "Description",
    };
    type Desired = {
      summary: string;
      description?: string;
      start: { date?: string; dateTime?: string; timeZone?: string };
      end: { date?: string; dateTime?: string; timeZone?: string };
    };
    const internals = calendar as unknown as {
      eventFor(item: SourceCalendarItem): Desired;
      sameEvent(existing: {
        summary?: string | null;
        description?: string | null;
        start?: { date?: string | null; dateTime?: string | null } | null;
        end?: { date?: string | null; dateTime?: string | null } | null;
      }, desired: Desired): boolean;
    };
    const desired = internals.eventFor(item);
    assert.equal(internals.sameEvent({
      summary: "Summer event",
      description: "Description",
      start: { dateTime: "2026-06-15T18:00:00+03:00" },
      end: { dateTime: "2026-06-15T19:00:00+03:00" },
    }, desired), true);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

type FakeOauthClient = {
  getToken(code: string): Promise<{ tokens: Record<string, unknown> }>;
  getTokenInfo(accessToken: string): Promise<{ scopes: string[] }>;
  verifyIdToken(options: { idToken: string; audience: string }): Promise<{
    getPayload(): { email?: string; email_verified?: boolean } | undefined;
  }>;
};

test("allowed Google sign-in preserves an existing refresh token", async () => {
  const { calendar, dataDir } = service();
  try {
    const tokenPath = join(dataDir, "google-oauth-token.json");
    writeFileSync(tokenPath, JSON.stringify({
      refresh_token: "keep-me",
      access_token: "old",
      family_wilma_calendar_scope: "calendar.app.created+calendar.acls",
      family_wilma_calendar_owner: "eero@example.com",
    }));
    (calendar as unknown as { oauth: () => FakeOauthClient }).oauth = () => ({
      async getToken() {
        return { tokens: { id_token: "verified-id-token", access_token: "new" } };
      },
      async getTokenInfo() {
        return { scopes: ["https://www.googleapis.com/auth/calendar.app.created", "https://www.googleapis.com/auth/calendar.acls"] };
      },
      async verifyIdToken() {
        return { getPayload: () => ({ email: "EERO@EXAMPLE.COM", email_verified: true }) };
      },
    });

    assert.equal(await calendar.handleCallback("code"), "eero@example.com");
    assert.deepEqual(JSON.parse(readFileSync(tokenPath, "utf8")), {
      refresh_token: "keep-me",
      access_token: "new",
      id_token: "verified-id-token",
      family_wilma_calendar_scope: "calendar.app.created+calendar.acls",
      family_wilma_calendar_owner: "eero@example.com",
    });
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("an allowed household member can sign in without replacing owner Calendar credentials", async () => {
  const { calendar, dataDir } = service(["eero@example.com", "anna@example.com"]);
  try {
    const tokenPath = join(dataDir, "google-oauth-token.json");
    const original = JSON.stringify({
      refresh_token: "owner-refresh",
      family_wilma_calendar_scope: "calendar.app.created+calendar.acls",
      family_wilma_calendar_owner: "eero@example.com",
    });
    writeFileSync(tokenPath, original);
    (calendar as unknown as { oauth: () => FakeOauthClient }).oauth = () => ({
      async getToken() { return { tokens: { id_token: "verified-id-token", access_token: "member-access" } }; },
      async getTokenInfo() { throw new Error("login must not inspect Calendar scopes"); },
      async verifyIdToken() {
        return { getPayload: () => ({ email: "ANNA@EXAMPLE.COM", email_verified: true }) };
      },
    });

    assert.equal(await calendar.handleCallback("code", "login"), "anna@example.com");
    assert.equal(readFileSync(tokenPath, "utf8"), original);
    await assert.rejects(calendar.handleCallback("code", "calendar"), UnauthorizedGoogleAccountError);
    assert.equal(readFileSync(tokenPath, "utf8"), original);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("all managed calendars are shared with household members exactly once", async () => {
  const { calendar, dataDir } = service(["eero@example.com", "anna@example.com"]);
  const shared = new Set<string>();
  const inserts: Array<{ calendarId: string; email: string; role: string }> = [];
  const fakeApi = {
    acl: {
      list: async ({ calendarId }: { calendarId: string }) => ({ data: { items: shared.has(calendarId)
        ? [{ id: `rule-${calendarId}`, role: "reader", scope: { type: "user", value: "ANNA@EXAMPLE.COM" } }]
        : [] } }),
      insert: async ({ calendarId, requestBody }: { calendarId: string; requestBody: { role: string; scope: { value: string } } }) => {
        inserts.push({ calendarId, email: requestBody.scope.value, role: requestBody.role });
        shared.add(calendarId);
        return { data: {} };
      },
      update: async () => { throw new Error("unexpected ACL update"); },
    },
  };
  try {
    const internals = calendar as unknown as {
      ensureCalendarSharing(api: unknown, ids: string[], previous: string[]): Promise<string[]>;
    };
    assert.deepEqual(await internals.ensureCalendarSharing(fakeApi, ["shared", "einari", "valtteri"], []), ["anna@example.com"]);
    assert.deepEqual(await internals.ensureCalendarSharing(
      fakeApi, ["shared", "einari", "valtteri"], ["anna@example.com"],
    ), ["anna@example.com"]);
    assert.deepEqual(inserts, [
      { calendarId: "shared", email: "anna@example.com", role: "reader" },
      { calendarId: "einari", email: "anna@example.com", role: "reader" },
      { calendarId: "valtteri", email: "anna@example.com", role: "reader" },
    ]);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("calendar sharing removes former members and reconciles current members to read-only", async () => {
  const { calendar, dataDir } = service(["eero@example.com", "anna@example.com"]);
  const updated: string[] = [];
  const deleted: string[] = [];
  const fakeApi = {
    acl: {
      list: async () => ({ data: { items: [
        { id: "anna-rule", role: "writer", scope: { type: "user", value: "anna@example.com" } },
        { id: "old-rule", role: "reader", scope: { type: "user", value: "old@example.com" } },
      ] } }),
      insert: async () => { throw new Error("unexpected ACL insert"); },
      update: async ({ ruleId, requestBody }: { ruleId: string; requestBody: { role: string } }) => {
        updated.push(`${ruleId}:${requestBody.role}`);
        return { data: {} };
      },
      delete: async ({ ruleId }: { ruleId: string }) => {
        deleted.push(ruleId);
        return { data: {} };
      },
    },
  };
  try {
    const internals = calendar as unknown as {
      ensureCalendarSharing(api: unknown, ids: string[], previous: string[]): Promise<string[]>;
    };
    assert.deepEqual(await internals.ensureCalendarSharing(
      fakeApi, ["shared"], ["anna@example.com", "old@example.com"],
    ), ["anna@example.com"]);
    assert.deepEqual(updated, ["anna-rule:reader"]);
    assert.deepEqual(deleted, ["old-rule"]);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("Calendar credentials are bound to the configured owner", async () => {
  const { calendar, dataDir } = service();
  try {
    writeFileSync(join(dataDir, "google-oauth-token.json"), JSON.stringify({
      access_token: "old-owner-token",
      family_wilma_calendar_scope: "calendar.app.created+calendar.acls",
      family_wilma_calendar_owner: "previous-owner@example.com",
    }));
    assert.equal(calendar.isConnected(), false);
    await assert.rejects(calendar.sync({
      sharedItems: [], lessonCalendars: [],
      lessonWindow: { start: "2026-09-14", end: "2027-03-15", deleteFrom: "2026-09-15" },
    }), /not connected/);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("Google sign-in is rejected when the calendar permission was not granted", async () => {
  const { calendar, dataDir } = service();
  try {
    (calendar as unknown as { oauth: () => FakeOauthClient }).oauth = () => ({
      async getToken() {
        return { tokens: { id_token: "verified-id-token", access_token: "new" } };
      },
      async getTokenInfo() {
        return { scopes: ["openid", "email"] };
      },
      async verifyIdToken() {
        return { getPayload: () => ({ email: "eero@example.com", email_verified: true }) };
      },
    });

    await assert.rejects(calendar.handleCallback("code"), /permission was not granted/);
    assert.equal(calendar.isConnected(), false);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("sync creates owned calendars, routes lessons separately, and removes stale lessons", async () => {
  const { calendar, dataDir } = service();
  const createdCalendars: string[] = [];
  const insertedEvents: Array<{ calendarId: string; summary: string }> = [];
  const deletedEvents: Array<{ calendarId: string; eventId: string }> = [];
  let calendarSequence = 0;
  const fakeApi = {
    calendars: {
      get: async () => ({ data: {} }),
      insert: async ({ requestBody }: { requestBody: { summary: string } }) => {
        createdCalendars.push(requestBody.summary);
        calendarSequence += 1;
        return { data: { id: `calendar-${calendarSequence}` } };
      },
    },
    events: {
      list: async ({ calendarId }: { calendarId: string }) => ({
        data: {
          items: calendarId === "calendar-2" ? [
            {
              id: "stale-lesson",
              summary: "Old lesson",
              start: { dateTime: "2026-09-16T08:00:00+03:00" },
              end: { dateTime: "2026-09-16T09:00:00+03:00" },
              extendedProperties: { private: {
                familyWilmaManagedBy: "family-wilma-v1",
                familyWilmaSourceId: "wilma-lesson:old",
              } },
            },
            {
              id: "past-lesson",
              summary: "Past lesson",
              start: { dateTime: "2026-09-14T08:00:00+03:00" },
              end: { dateTime: "2026-09-14T09:00:00+03:00" },
              extendedProperties: { private: {
                familyWilmaManagedBy: "family-wilma-v1",
                familyWilmaSourceId: "wilma-lesson:past",
              } },
            },
          ] : [],
        },
      }),
      insert: async ({ calendarId, requestBody }: { calendarId: string; requestBody: { summary: string } }) => {
        insertedEvents.push({ calendarId, summary: requestBody.summary });
      },
      update: async () => { throw new Error("unexpected update"); },
      delete: async ({ calendarId, eventId }: { calendarId: string; eventId: string }) => {
        deletedEvents.push({ calendarId, eventId });
      },
    },
  };

  try {
    writeFileSync(join(dataDir, "google-oauth-token.json"), JSON.stringify({
      access_token: "test",
      family_wilma_calendar_scope: "calendar.app.created+calendar.acls",
      family_wilma_calendar_owner: "eero@example.com",
    }));
    (calendar as unknown as { oauth: () => { setCredentials(value: unknown): void; on(): void } }).oauth = () => ({
      setCredentials() {},
      on() {},
    });
    (calendar as unknown as { api: () => unknown }).api = () => fakeApi;

    const result = await calendar.sync({
      sharedItems: [{
        sourceId: "wilma-exam:1", title: "Child: Exam", date: "2026-09-20",
        time: null, endDate: null, description: null,
      }],
      lessonCalendars: [{
        child: "Child",
        reconcile: true,
        items: [{
          sourceId: "wilma-lesson:1", title: "Math", date: "2026-09-16",
          time: "10:00", endTime: "11:30", endDate: null, description: null,
        }],
      }],
      lessonWindow: { start: "2026-09-14", end: "2027-03-15", deleteFrom: "2026-09-15" },
    });

    assert.deepEqual(createdCalendars, ["Family Wilma – yhteiset", "Child – Lukujärjestys"]);
    assert.deepEqual(insertedEvents, [
      { calendarId: "calendar-1", summary: "Child: Exam" },
      { calendarId: "calendar-2", summary: "Math" },
    ]);
    assert.deepEqual(deletedEvents, [{ calendarId: "calendar-2", eventId: "stale-lesson" }]);
    assert.deepEqual(result, { created: 2, updated: 0, unchanged: 0, deleted: 1, skipped: 0 });

    const persisted = JSON.parse(readFileSync(join(dataDir, "google-calendar-map.json"), "utf8"));
    assert.equal(persisted.shared, "calendar-1");
    assert.equal(persisted.lessons.Child, "calendar-2");
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("shared message sync updates the canonical event and deletes duplicate child aliases", async () => {
  const { calendar, dataDir } = service();
  const updated: string[] = [];
  const deleted: string[] = [];
  const existing = [
    {
      id: "canonical",
      summary: "Einari: Retki",
      start: { date: "2026-09-20" },
      end: { date: "2026-09-21" },
      extendedProperties: { private: {
        familyWilmaManagedBy: "family-wilma-v1",
        familyWilmaSourceId: "wilma-message:school:101:7:0",
      } },
    },
    {
      id: "duplicate",
      summary: "Valtteri: Retki",
      start: { date: "2026-09-20" },
      end: { date: "2026-09-21" },
      extendedProperties: { private: {
        familyWilmaManagedBy: "family-wilma-v1",
        familyWilmaSourceId: "wilma-message:school:202:19:0",
      } },
    },
  ];
  const fakeApi = {
    events: {
      list: async () => ({ data: { items: existing } }),
      insert: async () => { throw new Error("unexpected insert"); },
      update: async ({ eventId }: { eventId: string }) => { updated.push(eventId); },
      delete: async ({ eventId }: { eventId: string }) => { deleted.push(eventId); },
    },
  };

  try {
    const result = await (calendar as unknown as {
      syncCalendar(api: unknown, calendarId: string, items: SourceCalendarItem[], window: undefined, prefixes: string[]): Promise<{
        created: number; updated: number; unchanged: number; deleted: number;
      }>;
    }).syncCalendar(fakeApi, "shared", [{
      sourceId: "wilma-message-group:logical:0",
      supersededSourceIds: ["wilma-message:school:101:7:0", "wilma-message:school:202:19:0"],
      title: "Einari & Valtteri: Retki",
      date: "2026-09-20",
      time: null,
      endDate: null,
      description: null,
    }], undefined, ["wilma-message:school:101:7:", "wilma-message:school:202:19:"]);

    assert.deepEqual(updated, ["canonical"]);
    assert.deepEqual(deleted, ["duplicate"]);
    assert.deepEqual(result, { created: 0, updated: 1, unchanged: 0, deleted: 1, skipped: 0 });
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("shared message cleanup runs even when analysis now has no calendar items", async () => {
  const { calendar, dataDir } = service();
  const deleted: string[] = [];
  const fakeApi = {
    events: {
      list: async () => ({ data: { items: [{
        id: "obsolete",
        extendedProperties: { private: {
          familyWilmaManagedBy: "family-wilma-v1",
          familyWilmaSourceId: "wilma-message:school:202:19:0",
        } },
      }] } }),
      insert: async () => { throw new Error("unexpected insert"); },
      update: async () => { throw new Error("unexpected update"); },
      delete: async ({ eventId }: { eventId: string }) => { deleted.push(eventId); },
    },
  };

  try {
    const result = await (calendar as unknown as {
      syncCalendar(api: unknown, calendarId: string, items: SourceCalendarItem[], window: undefined, prefixes: string[]): Promise<{
        created: number; updated: number; unchanged: number; deleted: number;
      }>;
    }).syncCalendar(fakeApi, "shared", [], undefined, ["wilma-message:school:202:19:"]);

    assert.deepEqual(deleted, ["obsolete"]);
    assert.deepEqual(result, { created: 0, updated: 0, unchanged: 0, deleted: 1, skipped: 0 });
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("calendar writes are paced and retry only explicit rate-limit rejections", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "family-wilma-google-rate-limit-"));
  const config: AppConfig = {
    pedanetHomeworkUrl: null,
    pedanetHomeworkModuleId: null,
    analysisMode: "anthropic",
    port: 3000,
    host: "127.0.0.1",
    baseUrl: "http://localhost:3000",
    dataDir,
    anthropicApiKey: "test",
    googleClientId: "test",
    googleClientSecret: "test",
    googleAllowedEmail: "eero@example.com",
    googleAllowedLoginEmails: ["eero@example.com"],
    wilmaAccounts: [],
    backgroundRefreshHours: 0,
    homeAssistantToken: null,
  };
  const sleeps: number[] = [];
  const calendar = new GoogleCalendarService(config, {
    sleep: async (milliseconds) => { sleeps.push(milliseconds); },
    random: () => 0,
  });
  let attempts = 0;
  const fakeApi = {
    calendars: {
      get: async () => ({ data: {} }),
      insert: async () => ({ data: { id: "calendar" } }),
    },
    events: {
      list: async () => ({ data: { items: [] } }),
      insert: async () => {
        attempts += 1;
        if (attempts === 1) {
          throw Object.assign(new Error("private provider message"), {
            response: { status: 403, data: { error: { errors: [{ reason: "rateLimitExceeded" }] } } },
          });
        }
        return { data: {} };
      },
      update: async () => ({ data: {} }),
      delete: async () => ({ data: {} }),
    },
  };

  try {
    writeFileSync(join(dataDir, "google-oauth-token.json"), JSON.stringify({
      access_token: "test",
      family_wilma_calendar_scope: "calendar.app.created+calendar.acls",
      family_wilma_calendar_owner: "eero@example.com",
    }));
    writeFileSync(join(dataDir, "google-calendar-map.json"), JSON.stringify({
      shared: "calendar", lessons: {}, provisioning: null,
    }));
    (calendar as unknown as { oauth: () => { setCredentials(value: unknown): void; on(): void } }).oauth = () => ({
      setCredentials() {},
      on() {},
    });
    (calendar as unknown as { api: () => unknown }).api = () => fakeApi;

    const result = await calendar.sync({
      sharedItems: [{
        sourceId: "wilma-exam:1", title: "Exam", date: "2026-09-20",
        time: null, endDate: null, description: null,
      }],
      lessonCalendars: [],
      lessonWindow: { start: "2026-09-14", end: "2027-03-15", deleteFrom: "2026-09-15" },
    });

    assert.equal(attempts, 2);
    assert.deepEqual(sleeps, [250, 1_000]);
    assert.deepEqual(result, { created: 1, updated: 0, unchanged: 0, deleted: 0, skipped: 0 });

    let forbiddenAttempts = 0;
    await assert.rejects(
      (calendar as unknown as { writeRequest<T>(action: () => Promise<T>): Promise<T> }).writeRequest(async () => {
        forbiddenAttempts += 1;
        throw Object.assign(new Error("private provider message"), {
          response: { status: 403, data: { error: { errors: [{ reason: "forbidden" }] } } },
        });
      }),
      /private provider message/,
    );
    assert.equal(forbiddenAttempts, 1);
    assert.deepEqual(sleeps, [250, 1_000, 250]);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("sync fails closed on a corrupt calendar map", async () => {
  const { calendar, dataDir } = service();
  let created = 0;
  try {
    writeFileSync(join(dataDir, "google-oauth-token.json"), JSON.stringify({
      access_token: "test",
      family_wilma_calendar_scope: "calendar.app.created+calendar.acls",
      family_wilma_calendar_owner: "eero@example.com",
    }));
    writeFileSync(join(dataDir, "google-calendar-map.json"), "{");
    (calendar as unknown as { oauth: () => { setCredentials(value: unknown): void; on(): void } }).oauth = () => ({
      setCredentials() {},
      on() {},
    });
    (calendar as unknown as { api: () => unknown }).api = () => ({
      calendars: { insert: async () => { created += 1; return { data: { id: "unexpected" } }; } },
    });

    await assert.rejects(calendar.sync({
      sharedItems: [], lessonCalendars: [],
      lessonWindow: { start: "2026-09-14", end: "2027-03-15", deleteFrom: "2026-09-15" },
    }), SyntaxError);
    assert.equal(created, 0);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("sync recreates confirmed deleted mapped calendars", async () => {
  const { calendar, dataDir } = service();
  const created: string[] = [];
  try {
    writeFileSync(join(dataDir, "google-oauth-token.json"), JSON.stringify({
      access_token: "test",
      family_wilma_calendar_scope: "calendar.app.created+calendar.acls",
      family_wilma_calendar_owner: "eero@example.com",
    }));
    writeFileSync(join(dataDir, "google-calendar-map.json"), JSON.stringify({
      shared: "deleted-shared",
      lessons: { Child: "deleted-child" },
      provisioning: null,
    }));
    (calendar as unknown as { oauth: () => { setCredentials(value: unknown): void; on(): void } }).oauth = () => ({
      setCredentials() {},
      on() {},
    });
    (calendar as unknown as { api: () => unknown }).api = () => ({
      calendars: {
        get: async () => { throw { status: 404 }; },
        insert: async ({ requestBody }: { requestBody: { summary: string } }) => {
          created.push(requestBody.summary);
          return { data: { id: `new-${created.length}` } };
        },
      },
      events: {
        list: async () => ({ data: { items: [{
          id: "preserved",
          start: { dateTime: "2026-09-16T08:00:00+03:00" },
          extendedProperties: { private: { familyWilmaSourceId: "wilma-lesson:preserved" } },
        }] } }),
        delete: async () => { throw new Error("unsafe deletion"); },
      },
    });

    await calendar.sync({
      sharedItems: [],
      lessonCalendars: [{ child: "Child", items: [], reconcile: false }],
      lessonWindow: { start: "2026-09-14", end: "2027-03-15", deleteFrom: "2026-09-15" },
    });
    assert.deepEqual(created, ["Family Wilma – yhteiset", "Child – Lukujärjestys"]);
    assert.deepEqual(JSON.parse(readFileSync(join(dataDir, "google-calendar-map.json"), "utf8")), {
      shared: "new-1", lessons: { Child: "new-2" }, sharedWith: [], provisioning: null,
    });
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

function connectedService(api: unknown) {
  const { calendar, dataDir } = service();
  writeFileSync(join(dataDir, "google-oauth-token.json"), JSON.stringify({
    access_token: "test",
    family_wilma_calendar_scope: "calendar.app.created+calendar.acls",
    family_wilma_calendar_owner: "eero@example.com",
  }));
  (calendar as unknown as { oauth: () => { setCredentials(value: unknown): void; on(): void } }).oauth = () => ({
    setCredentials() {},
    on() {},
  });
  (calendar as unknown as { api: () => unknown }).api = () => api;
  return { calendar, dataDir };
}

const emptyPlan = {
  sharedItems: [], lessonCalendars: [],
  lessonWindow: { start: "2026-09-14", end: "2027-03-15", deleteFrom: "2026-09-15" },
};

test("the coming shared events read back as the items that made them", async () => {
  const items: SourceCalendarItem[] = [
    { sourceId: "wilma-message:a:1:1:0", title: "Child: Trip", date: "2026-12-10", time: "09:00", endTime: "10:30", endDate: null, description: "Message" },
    { sourceId: "wilma-message:a:1:1:1", title: "Child: Holiday", date: "2026-12-21", time: null, endTime: null, endDate: "2027-01-06", description: null },
    { sourceId: "wilma-message:a:1:1:2", title: "Child: Day off", date: "2026-12-07", time: null, endTime: null, endDate: null, description: null },
  ];
  const asked: string[] = [];
  const { calendar, dataDir } = connectedService({ events: { list: async ({ calendarId, timeMin }: { calendarId: string; timeMin: string }) => {
    asked.push(`${calendarId} ${timeMin}`);
    const make = (calendar as unknown as { eventFor(item: SourceCalendarItem): object }).eventFor.bind(calendar);
    return { data: { items: items.map((item, index) => ({ id: `event-${index}`, ...make(item) })) } };
  } } });
  try {
    assert.deepEqual(await calendar.comingEvents("2026-12-01"), []);
    writeFileSync(join(dataDir, "google-calendar-map.json"), JSON.stringify({ shared: "shared-id", lessons: {} }));
    assert.deepEqual(await calendar.comingEvents("2026-12-01"), items);
    assert.deepEqual(asked, ["shared-id 2026-12-01T00:00:00Z"]);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("an uncertain calendar creation adopts the calendar Google did create", async () => {
  let attempts = 0;
  let listed = 0;
  const { calendar, dataDir } = connectedService({
    calendars: {
      insert: async () => { attempts += 1; throw new Error("connection lost"); },
      get: async () => ({ data: {} }),
    },
    calendarList: {
      list: async () => {
        listed += 1;
        return { data: { items: [{ id: "other", summary: "Muu" }, { id: "made-anyway", summary: "Family Wilma – yhteiset" }] } };
      },
    },
    events: { list: async () => ({ data: { items: [] } }) },
  });
  try {
    await assert.rejects(calendar.sync(emptyPlan), /connection lost/);
    assert.deepEqual(JSON.parse(readFileSync(join(dataDir, "google-calendar-map.json"), "utf8")).provisioning, { kind: "shared" });
    assert.deepEqual(await calendar.sync(emptyPlan), { created: 0, updated: 0, unchanged: 0, deleted: 0, skipped: 0 });
    assert.equal(attempts, 1);
    assert.equal(listed, 1);
    const map = JSON.parse(readFileSync(join(dataDir, "google-calendar-map.json"), "utf8"));
    assert.equal(map.shared, "made-anyway");
    assert.equal(map.provisioning, null);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("an uncertain calendar creation is retried when Google lists no such calendar", async () => {
  let attempts = 0;
  const { calendar, dataDir } = connectedService({
    calendars: {
      insert: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error("connection lost");
        return { data: { id: "created" } };
      },
    },
    calendarList: { list: async () => { throw Object.assign(new Error("insufficient scope"), { status: 403 }); } },
    events: { list: async () => ({ data: { items: [] } }) },
  });
  try {
    await assert.rejects(calendar.sync(emptyPlan), /connection lost/);
    await calendar.sync(emptyPlan);
    assert.equal(attempts, 2);
    const map = JSON.parse(readFileSync(join(dataDir, "google-calendar-map.json"), "utf8"));
    assert.equal(map.shared, "created");
    assert.equal(map.provisioning, null);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("an expired Google login disconnects the calendar instead of failing every sync", async () => {
  const { calendar, dataDir } = connectedService({
    calendars: {
      insert: async () => {
        throw Object.assign(new Error("invalid_grant"), { status: 400, response: { status: 400, data: { error: "invalid_grant" } } });
      },
    },
  });
  try {
    assert.equal(calendar.isConnected(), true);
    await assert.rejects(calendar.sync(emptyPlan), (error) =>
      error instanceof CalendarSyncError && error.category === "google_login_expired");
    assert.equal(calendar.isConnected(), false);
    await assert.rejects(calendar.sync(emptyPlan), (error) =>
      error instanceof CalendarSyncError && error.category === "google_not_connected");
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("a permission that expires mid-sync fails the sync instead of skipping every item", async () => {
  const { calendar, dataDir } = connectedService({
    calendars: { insert: async () => ({ data: { id: "shared" } }) },
    events: {
      list: async () => ({ data: { items: [] } }),
      insert: async () => {
        throw Object.assign(new Error("invalid_grant"), { status: 400, response: { status: 400, data: { error: "invalid_grant" } } });
      },
    },
  });
  try {
    await assert.rejects(calendar.sync({
      ...emptyPlan,
      sharedItems: [{ sourceId: "a", title: "First", date: "2026-10-06", time: null, endDate: null, description: null }],
    }), (error) => error instanceof CalendarSyncError && error.category === "google_login_expired");
    assert.equal(calendar.isConnected(), false);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("a malformed item is skipped and every other event still reaches Google", async () => {
  const inserted: string[] = [];
  const logged: string[] = [];
  const { calendar, dataDir } = connectedService({
    calendars: { insert: async () => ({ data: { id: "shared" } }) },
    events: {
      list: async () => ({ data: { items: [] } }),
      insert: async ({ requestBody }: { requestBody: { summary: string } }) => {
        if (requestBody.summary === "Google refuses") {
          throw Object.assign(new Error("Bad Request"), {
            status: 400,
            response: { status: 400, data: { error: { message: "Invalid start time.", errors: [{ reason: "invalid" }] } } },
          });
        }
        inserted.push(requestBody.summary);
        return { data: {} };
      },
    },
  });
  (calendar as unknown as { dependencies: { log(line: string): void } }).dependencies.log = (line) => logged.push(line);
  const item = (sourceId: string, title: string, time: string | null): SourceCalendarItem => ({
    sourceId, title, date: "2026-10-06", time, endDate: null, description: null,
  });
  try {
    const result = await calendar.sync({
      sharedItems: [item("a", "First", "18:00"), item("b", "Bad time", "18.00"), item("c", "Google refuses", null), item("d", "Last", null)],
      lessonCalendars: [{ child: "Child", reconcile: false, items: [item("lesson", "Lesson", "08:15")] }],
      lessonWindow: { start: "2026-09-14", end: "2027-03-15", deleteFrom: "2026-09-15" },
    });
    assert.deepEqual(inserted, ["First", "Last", "Lesson"]);
    assert.deepEqual(result, { created: 3, updated: 0, unchanged: 0, deleted: 0, skipped: 2 });
    assert.equal(logged.filter((line) => line.startsWith("calendar item skipped:")).length, 2);
    assert.ok(logged.some((line) => line.includes("Invalid start time.")));
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("disallowed Google sign-in cannot overwrite Calendar credentials", async () => {
  const { calendar, dataDir } = service();
  try {
    const tokenPath = join(dataDir, "google-oauth-token.json");
    const original = JSON.stringify({ refresh_token: "keep-me", access_token: "old" });
    writeFileSync(tokenPath, original);
    (calendar as unknown as { oauth: () => FakeOauthClient }).oauth = () => ({
      async getToken() {
        return { tokens: { id_token: "verified-id-token", access_token: "attacker" } };
      },
      async getTokenInfo() {
        return { scopes: ["https://www.googleapis.com/auth/calendar.app.created", "https://www.googleapis.com/auth/calendar.acls"] };
      },
      async verifyIdToken() {
        return { getPayload: () => ({ email: "attacker@example.com", email_verified: true }) };
      },
    });

    await assert.rejects(calendar.handleCallback("code"), UnauthorizedGoogleAccountError);
    assert.equal(readFileSync(tokenPath, "utf8"), original);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("sync skips dropped sources and deletes the event they already created", async () => {
  const { calendar, dataDir } = service();
  const insertedEvents: Array<{ calendarId: string; summary: string }> = [];
  const deletedEvents: Array<{ calendarId: string; eventId: string }> = [];
  let calendarSequence = 0;
  const fakeApi = {
    calendars: {
      get: async () => ({ data: {} }),
      insert: async ({ requestBody }: { requestBody: { summary: string } }) => {
        calendarSequence += 1;
        return { data: { id: `calendar-${calendarSequence}` } };
      },
    },
    events: {
      list: async () => ({
        data: {
          items: [{
            id: "dropped-event",
            summary: "Child: Exam",
            start: { date: "2026-09-20" },
            end: { date: "2026-09-21" },
            extendedProperties: { private: {
              familyWilmaManagedBy: "family-wilma-v1",
              familyWilmaSourceId: "wilma-exam:school:101:7",
            } },
          }],
        },
      }),
      insert: async ({ calendarId, requestBody }: { calendarId: string; requestBody: { summary: string } }) => {
        insertedEvents.push({ calendarId, summary: requestBody.summary });
      },
      update: async () => { throw new Error("unexpected update"); },
      delete: async ({ calendarId, eventId }: { calendarId: string; eventId: string }) => {
        deletedEvents.push({ calendarId, eventId });
      },
    },
  };

  try {
    writeFileSync(join(dataDir, "google-oauth-token.json"), JSON.stringify({
      access_token: "test",
      family_wilma_calendar_scope: "calendar.app.created+calendar.acls",
      family_wilma_calendar_owner: "eero@example.com",
    }));
    (calendar as unknown as { oauth: () => { setCredentials(value: unknown): void; on(): void } }).oauth = () => ({
      setCredentials() {},
      on() {},
    });
    (calendar as unknown as { api: () => unknown }).api = () => fakeApi;

    const result = await calendar.sync({
      sharedItems: [
        {
          sourceId: "wilma-exam:school:101:7", title: "Child: Exam", date: "2026-09-20",
          time: null, endDate: null, description: null,
        },
        {
          sourceId: "wilma-exam:school:101:8", title: "Child: Kept exam", date: "2026-09-21",
          time: null, endDate: null, description: null,
        },
      ],
      droppedSourceIds: ["wilma-exam:school:101:7"],
      lessonCalendars: [],
      lessonWindow: { start: "2026-09-14", end: "2027-03-16", deleteFrom: "2026-09-16" },
    });

    assert.deepEqual(insertedEvents.map((event) => event.summary), ["Child: Kept exam"]);
    assert.deepEqual(deletedEvents.map((event) => event.eventId), ["dropped-event"]);
    assert.equal(result.deleted, 1);
    assert.equal(result.created, 1);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});
