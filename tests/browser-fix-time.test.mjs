import test from "node:test";
import assert from "node:assert/strict";
import {loadTypescript} from "./helpers/load-typescript.mjs";
const {browserFixTime,isVisitFix} = await loadTypescript(new URL("../lib/browser-fix-time.ts",import.meta.url));
const now = Date.parse("2026-12-25T10:00:00Z");
test("visit rejects a cached pre-shift fix even when it is only five seconds old", () => {
  const fix = {recordedAt:new Date(now-5000).toISOString(),accuracy:6};
  const started = new Date(now).toISOString();
  assert.equal(isVisitFix(fix,started,now),false);
  assert.equal(isVisitFix(fix,null,now),false);
  assert.equal(isVisitFix({...fix,recordedAt:started},started,now),true);
  assert.equal(isVisitFix({...fix,recordedAt:started,accuracy:101},started,now),false);
  assert.equal(isVisitFix({...fix,recordedAt:started},started,now+120001),false);
});
test("geolocation preserves capture time in both browser timestamp formats", () => {
  for (const scale of [1,1000]) {
    assert.equal(browserFixTime((now-1456)*scale,now), "2026-12-25T09:59:58.544Z");
    assert.equal(browserFixTime((now-120001)*scale,now), null);
    assert.equal(browserFixTime((now+120001)*scale,now), null);
  }
});
test("invalid or missing fix timestamps never become a fresh location", () => {
  for (const input of [undefined,NaN,Infinity,-1,0,now/1000]) assert.equal(browserFixTime(input,now),null);
});
