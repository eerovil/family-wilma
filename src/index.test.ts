import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { analysisIdentity } from "./analysis.js";
import { wilmaCacheIdentity } from "./homework-cache.js";
import { MessageCacheStore } from "./message-cache.js";
import { groupMessages } from "./message-group.js";
import { AnalysisStore } from "./store.js";

async function availablePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      if (!address || typeof address === "string") return reject(new Error("No test port"));
      probe.close((error) => error ? reject(error) : resolve(address.port));
    });
  });
}

test("health stays public while application pages require Google sign-in", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "family-wilma-http-"));
  const port = await availablePort();
  const cachedMessage = {
    accountId: "school",
    studentNumber: "1",
    child: "Test child",
    messageId: 42,
    subject: "Cached message",
    sender: "Teacher",
    sentAt: new Date(),
    content: "Visible without waiting for Wilma.",
  };
  new MessageCacheStore(dataDir, wilmaCacheIdentity([])).put({
    messages: [cachedMessage],
    structuredCalendarItems: [],
  }, new Date().toISOString());
  const analysisStore = new AnalysisStore(dataDir);
  analysisStore.reserveBatch("stale-completed-batch", [{
    customId: "message_0",
    identity: analysisIdentity(groupMessages([cachedMessage])[0]!),
  }]);
  analysisStore.finishBatch("stale-completed-batch", { succeeded: 1, failed: 0 });
  analysisStore.reserveBatch("fresh-completed-batch", [{
    customId: "message_0",
    identity: analysisIdentity({ ...groupMessages([cachedMessage])[0]!, messageId: 43 }),
  }]);
  analysisStore.finishBatch("fresh-completed-batch", { succeeded: 1, failed: 0 });
  const staleDb = new DatabaseSync(join(dataDir, "family-wilma.sqlite"));
  staleDb.prepare("UPDATE analysis_batches SET updated_at = ? WHERE batch_id = ?")
    .run("2026-09-15T00:00:00.000Z", "stale-completed-batch");
  staleDb.close();
  const child = spawn(process.execPath, [join(dirname(fileURLToPath(import.meta.url)), "index.js")], {
    env: {
      ...process.env,
      PORT: String(port),
      APP_BASE_URL: `http://127.0.0.1:${port}`,
      DATA_DIR: dataDir,
      ANTHROPIC_API_KEY: "test",
      GOOGLE_CLIENT_ID: "test-client",
      GOOGLE_CLIENT_SECRET: "test-secret",
      GOOGLE_ALLOWED_EMAIL: "owner@example.com",
      GOOGLE_ALLOWED_LOGIN_EMAILS: "owner@example.com,member@example.com",
      WILMA_ACCOUNTS_JSON: "[]",
      // The startup refresh would replace the seeded snapshot this test reads.
      BACKGROUND_REFRESH_HOURS: "0",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  try {
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("server did not start")), 10_000);
      child.once("exit", (code) => reject(new Error(`server exited ${code}`)));
      child.stdout.on("data", (chunk: Buffer) => {
        if (chunk.toString().includes("listening")) {
          clearTimeout(timeout);
          resolve();
        }
      });
    });

    const health = await fetch(`http://127.0.0.1:${port}/healthz`);
    assert.equal(health.status, 200);

    const manifestResponse = await fetch(`http://127.0.0.1:${port}/manifest.webmanifest`);
    assert.equal(manifestResponse.status, 200);
    assert.match(manifestResponse.headers.get("content-type") ?? "", /application\/manifest\+json/);
    assert.equal(manifestResponse.headers.get("cache-control"), "no-cache");
    assert.equal((await manifestResponse.json() as { name: string }).name, "Family Wilma");

    // Without HOME_ASSISTANT_TOKEN the Home Assistant address does not exist, and never redirects to Google.
    const homeAssistant = await fetch(`http://127.0.0.1:${port}/api/home-assistant/school-days`, { redirect: "manual" });
    assert.equal(homeAssistant.status, 404);

    const workerResponse = await fetch(`http://127.0.0.1:${port}/sw.js`);
    assert.equal(workerResponse.status, 200);
    assert.match(workerResponse.headers.get("content-type") ?? "", /text\/javascript/);
    assert.equal(workerResponse.headers.get("service-worker-allowed"), "/");
    assert.match(await workerResponse.text(), /family-wilma-/);

    const iconResponse = await fetch(`http://127.0.0.1:${port}/icon-192.png`);
    assert.equal(iconResponse.status, 200);
    assert.equal(iconResponse.headers.get("content-type"), "image/png");
    assert.ok((await iconResponse.arrayBuffer()).byteLength > 1_000);

    for (const [method, path] of [
      ["GET", "/"],
      ["GET", "/homework"],
      ["GET", "/messages"],
      ["GET", "/setup"],
      ["GET", "/oauth/google/calendar/start"],
      ["GET", "/setup/discover?account=school"],
      ["POST", "/homework/refresh"],
      ["POST", "/messages/refresh"],
      ["POST", "/messages/analyze"],
      ["POST", "/mfa"],
      ["POST", "/logout"],
      ["POST", "/todos/done"],
      ["POST", "/setup/calendar-tidy"],
    ] as const) {
      const response = await fetch(`http://127.0.0.1:${port}${path}`, { method, redirect: "manual" });
      assert.equal(response.status, 303, `${method} ${path}`);
      assert.match(response.headers.get("location") ?? "", /^\/oauth\/google\/start/);
    }

    const start = await fetch(`http://127.0.0.1:${port}/oauth/google/start?returnTo=%2Fsetup`, { redirect: "manual" });
    assert.equal(start.status, 303);
    assert.match(start.headers.get("set-cookie") ?? "", /^family_wilma_oauth_state=/);
    const googleUrl = new URL(start.headers.get("location") ?? "");
    assert.equal(googleUrl.hostname, "accounts.google.com");
    assert.ok(googleUrl.searchParams.get("state"));
    assert.match(googleUrl.searchParams.get("scope") ?? "", /openid/);
    assert.doesNotMatch(googleUrl.searchParams.get("scope") ?? "", /calendar\.app\.created/);

    const invalidCallback = await fetch(`http://127.0.0.1:${port}/oauth/google/callback?code=fake`, { redirect: "manual" });
    assert.equal(invalidCallback.status, 400);

    const token = "test-session-token";
    const now = Math.floor(Date.now() / 1000);
    const db = new DatabaseSync(join(dataDir, "family-wilma.sqlite"));
    db.prepare(`
      INSERT INTO user_sessions (token_hash, expires_at, created_at, last_seen_at, email)
      VALUES (?, ?, ?, ?, ?)
    `).run(createHash("sha256").update(token).digest("hex"), now + 3600, now, now, "owner@example.com");
    db.prepare(`
      INSERT INTO user_sessions (token_hash, expires_at, created_at, last_seen_at, email)
      VALUES (?, ?, ?, ?, ?)
    `).run(createHash("sha256").update("removed-member-token").digest("hex"), now + 3600, now, now, "removed@example.com");
    db.close();

    const removedMember = await fetch(`http://127.0.0.1:${port}/setup`, {
      headers: { cookie: "family_wilma_session=removed-member-token" },
      redirect: "manual",
    });
    assert.equal(removedMember.status, 303);
    assert.match(removedMember.headers.get("location") ?? "", /^\/oauth\/google\/start/);

    const signedIn = await fetch(`http://127.0.0.1:${port}/setup`, {
      headers: { cookie: `family_wilma_session=${token}` },
    });
    assert.equal(signedIn.status, 200);
    assert.match(await signedIn.text(), /Kirjaudu ulos/);

    const calendarStart = await fetch(`http://127.0.0.1:${port}/oauth/google/calendar/start?returnTo=%2Fsetup`, {
      headers: { cookie: `family_wilma_session=${token}` },
      redirect: "manual",
    });
    assert.equal(calendarStart.status, 303);
    const calendarGoogleUrl = new URL(calendarStart.headers.get("location") ?? "");
    assert.match(calendarGoogleUrl.searchParams.get("scope") ?? "", /calendar\.app\.created/);
    assert.match(calendarGoogleUrl.searchParams.get("scope") ?? "", /calendar\.acls/);

    const signedInHome = await fetch(`http://127.0.0.1:${port}/`, {
      headers: { cookie: `family_wilma_session=${token}` },
    });
    assert.equal(signedInHome.status, 200);
    const signedInHomeHtml = await signedInHome.text();
    assert.match(signedInHomeHtml, /href="\/homework">Kotitehtävät/);
    assert.match(signedInHomeHtml, /Kotitehtävät: ei vielä haettu\./);
    assert.match(signedInHomeHtml, /Sivu haettu \d/);
    assert.match(signedInHomeHtml, /href="\/messages">Viestit/);
    assert.doesNotMatch(signedInHomeHtml, /calendar\/sync/);
    assert.match(signedInHomeHtml, /rel="manifest" href="\/manifest\.webmanifest"/);
    assert.match(signedInHomeHtml, /<script defer src="\/pwa\.js"><\/script>/);

    const homeworkStartedAt = Date.now();
    const homework = await fetch(`http://127.0.0.1:${port}/homework`, {
      headers: { cookie: `family_wilma_session=${token}` },
    });
    assert.equal(homework.status, 200);
    assert.ok(Date.now() - homeworkStartedAt < 1_000, "homework page must not wait for refresh");
    const homeworkHtml = await homework.text();
    assert.match(homeworkHtml, /Kotitehtävät/);
    assert.match(homeworkHtml, /action="\/homework\/refresh"/);
    assert.match(homeworkHtml, /Päivitä nyt|Päivitetään…/);

    const messages = await fetch(`http://127.0.0.1:${port}/messages`, {
      headers: { cookie: `family_wilma_session=${token}` },
    });
    assert.equal(messages.status, 200);
    const messagesHtml = await messages.text();
    assert.match(messagesHtml, /30 päivää/);
    assert.match(messagesHtml, /Cached message/);
    assert.match(messagesHtml, /action="\/messages\/refresh"/);
    assert.match(messagesHtml, /Analysoi kaikki ja synkkaa kalenteri/);
    assert.match(messagesHtml, /data-message-filter="account:school"/);
    assert.match(messagesHtml, /data-message-filter="child:Test child"/);
    assert.match(messagesHtml, /data-transient-status="analysis-batch:fresh-completed-batch"/);
    assert.doesNotMatch(messagesHtml, /data-transient-status="analysis-batch:stale-completed-batch"/);
    assert.match(messagesHtml, /<script defer src="\/message-status\.js"><\/script>/);
    assert.match(messagesHtml, /<script defer src="\/message-filters\.js"><\/script>/);
    assert.doesNotMatch(messagesHtml, /type="checkbox"/);

    const groupedMessage = groupMessages([cachedMessage])[0];
    assert.ok(groupedMessage);
    new AnalysisStore(dataDir).put(analysisIdentity(groupedMessage), { calendarItems: [], hasOtherContent: false });
    const analyzedMessages = await fetch(`http://127.0.0.1:${port}/messages`, {
      headers: { cookie: `family_wilma_session=${token}` },
    });
    assert.equal(analyzedMessages.status, 200);
    // Nothing left to analyse still offers a sync: that is how a dropped
    // calendar item reaches Google.
    assert.match(await analyzedMessages.text(), /<button type="submit">Synkkaa kalenteri<\/button>/);
    new AnalysisStore(dataDir).saveLastCalendarSync({
      finishedAt: "2026-10-05T08:00:00.000Z", state: "error", result: null, errorCategory: "google_login_expired",
    });
    const afterFailedSync = await (await fetch(`http://127.0.0.1:${port}/messages`, {
      headers: { cookie: `family_wilma_session=${token}` },
    })).text();
    assert.match(afterFailedSync, /href="\/oauth\/google\/calendar\/start\?returnTo=%2Fmessages">Yhdistä Google Calendar<\/a>/);
    const setupHtml = await (await fetch(`http://127.0.0.1:${port}/setup`, {
      headers: { cookie: `family_wilma_session=${token}` },
    })).text();
    assert.match(setupHtml, /href="\/oauth\/google\/calendar\/start\?returnTo=%2Fsetup">Yhdistä Google Calendar<\/a>/);
    assert.match(afterFailedSync, /data-last-calendar-sync="error">Viimeisin synkronointi .* epäonnistui\. Google Calendarin kirjautuminen on vanhentunut/);
    // An entry whose message is gone can still be put back from its own folded list, until the tidy-up is switched off.
    const tidied = new AnalysisStore(dataDir);
    const nextYear = `${new Date().getFullYear() + 2}-08-11`;
    tidied.saveCalendarEntries([{
      sourceId: "wilma-message-group:gone:0", children: ["Test child"], held: true,
      item: { sourceId: "wilma-message-group:gone:0", title: "Koulu alkaa", date: nextYear, time: null, endDate: null, description: null },
    }]);
    const page = async (path: string) => await (await fetch(`http://127.0.0.1:${port}${path}`, { headers: { cookie: `family_wilma_session=${token}` } })).text();
    const tidiedList = await page("/messages");
    assert.match(tidiedList, /Vanhojen viestien siivotut merkinnät \(1\)/);
    assert.match(tidiedList, /value="wilma-message-group:gone:0"/);
    assert.match(tidiedList, /Tulee kalenteriin kesäkuussa/);
    assert.match(await page("/setup"), /Kytke pois/);
    const switchedOff = await fetch(`http://127.0.0.1:${port}/setup/calendar-tidy`, {
      method: "POST",
      headers: { cookie: `family_wilma_session=${token}`, "content-type": "application/x-www-form-urlencoded" },
      body: "enabled=0",
      redirect: "manual",
    });
    assert.equal(switchedOff.status, 303);
    assert.match(await page("/setup"), /Kytke päälle/);
    assert.doesNotMatch(await page("/messages"), /siivotut merkinnät/);
    const syncOnly = await fetch(`http://127.0.0.1:${port}/messages/analyze`, {
      method: "POST",
      headers: { cookie: `family_wilma_session=${token}` },
      redirect: "manual",
    });
    assert.equal(syncOnly.status, 303);
    assert.equal(syncOnly.headers.get("location"), "/oauth/google/calendar/start?returnTo=%2Fmessages");

    const logout = await fetch(`http://127.0.0.1:${port}/logout`, {
      method: "POST",
      headers: { cookie: `family_wilma_session=${token}` },
    });
    assert.equal(logout.status, 200);
    assert.match(logout.headers.get("set-cookie") ?? "", /Max-Age=0/);
    const afterLogout = await fetch(`http://127.0.0.1:${port}/`, {
      headers: { cookie: `family_wilma_session=${token}` },
      redirect: "manual",
    });
    assert.equal(afterLogout.status, 303);
  } finally {
    child.kill("SIGTERM");
    await new Promise((resolve) => child.once("exit", resolve));
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("the timer reads a new message without a button, and the page tells when reading failed", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "family-wilma-timed-"));
  const port = await availablePort();
  const aiPort = await availablePort();
  // Wilma answers nothing here, so the saved message list stays in use.
  const account = { id: "school", baseUrl: `http://127.0.0.1:${await availablePort()}`, username: "u", password: "p", profiles: [], includeLessons: true };
  const seeded = {
    accountId: "school", studentNumber: "1", child: "Test child", messageId: 7,
    subject: "New message", sender: "Teacher", sentAt: new Date(), content: "Trip on 20 May.",
  };
  new MessageCacheStore(dataDir, wilmaCacheIdentity([account])).put({ messages: [seeded], structuredCalendarItems: [] }, "2026-01-01T00:00:00.000Z");
  const store = new AnalysisStore(dataDir);
  const sent: Array<{ requests: Array<{ params: { model: string } }> }> = [];
  const tidied: string[] = [];
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Helsinki" }).format(new Date());
  const ai = createHttpServer((req, res) => {
    let body = "";
    req.on("data", (chunk: Buffer) => { body += chunk.toString(); });
    req.on("end", () => {
      const batch = {
        id: "batch-1", type: "message_batch", processing_status: "ended", results_url: `http://127.0.0.1:${aiPort}/results`,
        request_counts: { succeeded: 1, errored: 0, canceled: 0, expired: 0, processing: 0 },
      };
      if (req.method === "POST" && !req.url?.includes("batches")) tidied.push(body);
      else if (req.method === "POST") sent.push(JSON.parse(body) as (typeof sent)[number]);
      const results = req.url?.includes("results");
      res.writeHead(200, { "content-type": results ? "application/x-jsonl" : "application/json" });
      res.end(results
        ? `${JSON.stringify({ custom_id: "message_0", result: { type: "succeeded", message: { stop_reason: "end_turn", content: [{ type: "text", text: '{"calendarItems":[{"title":"Trip","date":"TODAY","time":null,"endDate":null,"description":null}],"hasOtherContent":false,"summary":"Trip in May.","todos":[{"title":"Return the slip","deadline":null}]}'.replace("TODAY", today) }] } } })}\n`
        : JSON.stringify(batch));
    });
  });
  await new Promise<void>((resolve) => ai.listen(aiPort, "127.0.0.1", resolve));
  const child = spawn(process.execPath, [join(dirname(fileURLToPath(import.meta.url)), "index.js")], {
    env: {
      ...process.env,
      PORT: String(port), APP_BASE_URL: `http://127.0.0.1:${port}`, DATA_DIR: dataDir,
      ANTHROPIC_API_KEY: "test", ANTHROPIC_BASE_URL: `http://127.0.0.1:${aiPort}`,
      GOOGLE_CLIENT_ID: "test-client", GOOGLE_CLIENT_SECRET: "test-secret",
      GOOGLE_ALLOWED_EMAIL: "owner@example.com", GOOGLE_ALLOWED_LOGIN_EMAILS: "owner@example.com",
      WILMA_ACCOUNTS_JSON: JSON.stringify([account]), BACKGROUND_REFRESH_HOURS: "3", HOME_ASSISTANT_TOKEN: "kitchen-secret",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  try {
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("the timed run did not finish")), 30_000);
      child.once("exit", (code) => reject(new Error(`server exited ${code}`)));
      child.stdout.on("data", (chunk: Buffer) => {
        if (/calendar sync (done|failed)/.test(chunk.toString())) {
          clearTimeout(timeout);
          resolve();
        }
      });
    });
    // The outcome is saved just after that log line.
    for (let tries = 0; !store.lastCalendarSync() && tries < 100; tries += 1) await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(sent.length, 1);
    // What was just read is compared with the other coming entries once; an unusable answer does not stop the sync.
    assert.equal(tidied.length, 1);
    assert.match(tidied[0]!, /Trip/);
    assert.equal(sent[0]?.requests.length, 1);
    assert.equal(sent[0]?.requests[0]?.params.model, "claude-sonnet-5-6");
    assert.equal(store.get(analysisIdentity(groupMessages([seeded])[0]!))?.calendarItems[0]?.title, "Trip");
    assert.equal(store.lastCalendarSync()?.analysisFailed, false);

    store.saveLastCalendarSync({
      finishedAt: "2026-10-05T08:00:00.000Z", state: "success", errorCategory: null, analysisFailed: true,
      result: { created: 1, updated: 0, unchanged: 0, deleted: 0, skipped: 0 },
    });
    const now = Math.floor(Date.now() / 1000);
    const db = new DatabaseSync(join(dataDir, "family-wilma.sqlite"));
    db.prepare("INSERT INTO user_sessions (token_hash, expires_at, created_at, last_seen_at, email) VALUES (?, ?, ?, ?, ?)")
      .run(createHash("sha256").update("timed-token").digest("hex"), now + 3600, now, now, "owner@example.com");
    db.close();
    const page = await (await fetch(`http://127.0.0.1:${port}/messages`, { headers: { cookie: "family_wilma_session=timed-token" } })).text();
    assert.match(page, /data-analysis-failed>Osaa viesteistä ei saatu luettua/);
    assert.match(page, /data-last-calendar-sync="success"/);

    const home = async () => await (await fetch(`http://127.0.0.1:${port}/`, { headers: { cookie: "family_wilma_session=timed-token" } })).text();
    const tick = async (id: string, done: boolean) => await fetch(`http://127.0.0.1:${port}/todos/done`, {
      method: "POST", redirect: "manual", body: new URLSearchParams({ id, ...(done ? { done: "1" } : {}) }),
      headers: { cookie: "family_wilma_session=timed-token", "x-family-wilma-async": "1" },
    });
    const before = await home();
    assert.match(before, /Trip in May\./);
    assert.match(before, /Return the slip/);
    assert.match(before, /Viestit: tiedot ovat vanhoja/);
    assert.match(before, /data-analysis-failed/);
    const kitchen = async () => await fetch(`http://127.0.0.1:${port}/api/kitchen/messages`, { headers: { authorization: "Bearer kitchen-secret" } });
    const reply = await (await kitchen()).json() as { fetchedAt: string; messages: Array<{ summary: string }>; todos: Array<{ title: string; createdAt: string }> };
    assert.equal(reply.fetchedAt, "2026-01-01T00:00:00.000Z");
    assert.equal(reply.messages[0]?.summary, "Trip in May.");
    assert.equal(reply.todos[0]?.title, "Return the slip");
    assert.ok(Date.parse(reply.todos[0]!.createdAt) <= Date.now());
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/kitchen/messages`, { redirect: "manual" })).status, 401);
    const todoId = store.openTodos("2026-01-01")[0]!.id;
    assert.equal((await tick(todoId, true)).status, 204);
    assert.deepEqual((await (await kitchen()).json() as { todos: unknown[] }).todos, []);
    assert.match(await home(), /Ei avoimia tehtäviä.*Tehdyt \(1\).*Return the slip/s);
    assert.equal((await tick(todoId, false)).status, 204);
    assert.doesNotMatch(await home(), /Tehdyt \(/);
    assert.equal((await tick("", true)).status, 400);
  } finally {
    child.kill("SIGTERM");
    await new Promise((resolve) => child.once("exit", resolve));
    ai.closeAllConnections();
    await new Promise((resolve) => ai.close(resolve));
    rmSync(dataDir, { recursive: true, force: true });
  }
});
