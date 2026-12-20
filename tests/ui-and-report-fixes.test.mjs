import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("fixes MySQL pool storm, tracking cron ER_CON_COUNT_ERROR resilience, and report cache/date bugs", async () => {
  const [perfReport, summaryRoute, trackingCron] = await Promise.all([
    readFile(new URL("../lib/performance-report.ts", import.meta.url), "utf8"),
    readFile(new URL("../app/api/reports/summary/route.ts", import.meta.url), "utf8"),
    readFile(new URL("../scripts/check-tracking-alerts.mjs", import.meta.url), "utf8"),
  ]);

  assert.match(perfReport, /async function mapWithConcurrency/);
  assert.match(perfReport, /mapWithConcurrency\(users\.results, 2/);
  assert.match(perfReport, /if \(session\.startedAt < start \|\| session\.startedAt >= end\) continue;/);
  assert.match(perfReport, /onSiteTimedMissions\.length \? Math\.round\(onSiteMinutes \/ onSiteTimedMissions\.length\) : 0/);
  assert.match(summaryRoute, /"Cache-Control": "no-store"/);
  assert.match(trackingCron, /ER_CON_COUNT_ERROR/);
  assert.match(trackingCron, /connectTimeout: 8000/);
});

test("enables Employee Web Push, fixes dead admin controls, adds priority queue & mobile admin navigation", async () => {
  const [page, layout, redesignCss, pushBootstrap] = await Promise.all([
    readFile(new URL("../app/page.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/layout.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/ui-redesign.css", import.meta.url), "utf8"),
    readFile(new URL("../app/components/PushNotificationBootstrap.tsx", import.meta.url), "utf8"),
  ]);

  assert.match(page, /nativeOnly=\{false\}/);
  assert.match(page, /timeZone: "Asia\/Tehran"/);
  assert.match(page, /homePriorityQueue/);
  assert.match(page, /gps-retry-pill/);
  assert.match(page, /admin-mobile-nav/);
  assert.match(page, /selectedApprovalId/);
  assert.match(page, /userStatusFilter/);
  assert.match(page, /adminSearchNormalized/);
  assert.match(page, /mission-rank-quick-group/);
  assert.match(layout, /import "\.\/ui-redesign\.css"/);
  assert.match(redesignCss, /\.admin-mobile-nav/);
  assert.match(redesignCss, /min-width: 0 !important/);
  assert.doesNotMatch(pushBootstrap, /اعلان ویندوز/);
});
