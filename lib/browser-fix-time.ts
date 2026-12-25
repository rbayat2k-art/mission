// Geolocation uses epoch milliseconds. Some WebKit hosts supply epoch
// microseconds instead. Preserve the actual capture time, never substitute "now".
export function browserFixTime(timestamp: number, now = Date.now()): string | null {
  const ms = timestamp >= 1e15 ? timestamp / 1000 : timestamp;
  if (!Number.isFinite(ms) || Math.abs(ms - now) > 120_000) return null;
  return new Date(ms).toISOString();
}

// A cached fix can be fresh, yet predate the current work session.
// The destinations endpoint only accepts timestamps inside that session.
export function isVisitFix(
  fix: { recordedAt: string; accuracy: number } | null,
  startedAt: string | null,
  now = Date.now(),
): boolean {
  if (!fix || !startedAt || !(fix.accuracy >= 0 && fix.accuracy <= 100)) return false;
  const captured = Date.parse(fix.recordedAt);
  return captured >= Date.parse(startedAt) && Math.abs(now - captured) <= 120_000;
}
