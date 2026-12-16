// The SERVER's clock, as best this device knows it. An action taken offline is
// stamped with the moment it happened, and a phone set to the wrong time would
// otherwise file a register against the wrong day or a clock-in as late. Every
// reply from the server carries its own time (the `Date` header); the gap
// between that and this device is remembered and applied to every stamp.
let offsetMs = 0;

/** Learn the gap from a response's Date header (a one-second-resolution clock). */
export function learnServerClock(res: { headers: { get(name: string): string | null } }, deviceNow = Date.now()): void {
  const h = res.headers.get("date");
  if (!h) return;
  const server = Date.parse(h);
  if (Number.isNaN(server)) return;
  offsetMs = server - deviceNow;
  try {
    localStorage.setItem("maestro-clock-offset", String(offsetMs));
  } catch {
    /* storage unavailable — the in-memory value still serves this page */
  }
}

/** Now, on the server's clock. */
export function serverNow(deviceNow = Date.now()): number {
  if (offsetMs === 0) {
    try {
      offsetMs = Number(localStorage.getItem("maestro-clock-offset") ?? 0) || 0;
    } catch {
      /* ignore */
    }
  }
  return deviceNow + offsetMs;
}

/** Tests only. */
export function _setOffset(ms: number): void {
  offsetMs = ms;
}
