// THE RULES, IN ONE PLACE, PURE.
//
// Imported by the challenge function and by the tests: what the pass, fail and
// month-end rules are is defined here once, so a locked result can never be
// decided two different ways.
const num = (v: any) => (typeof v === "number" && Number.isFinite(v) ? v : null);

export type Verdict = {
  status: string;
  locked: boolean;
  changed: boolean;
  multiple: number | null;
  reason?: string;
};

// status, starting_balance, target_balance, max_drawdown_pct, balance, equity,
// ends_at, now. A locked challenge is returned untouched — no re-evaluation.
export function evaluate(input: any): Verdict {
  const { status, starting_balance, target_balance, max_drawdown_pct, balance, equity, ends_at, now } = input || {};
  const multiple = num(balance) != null && num(starting_balance) ? (balance as number) / (starting_balance as number) : null;
  const achieved = multiple == null ? null : Math.round(multiple * 100) / 100;
  if (status === "passed" || status === "failed" || status === "ended") {
    return { status, locked: true, changed: false, multiple: achieved };
  }
  const target = num(target_balance) ?? (num(starting_balance) ? (starting_balance as number) * 10 : null);
  const floor =
    num(starting_balance) != null && num(max_drawdown_pct) ? (starting_balance as number) * (1 - (max_drawdown_pct as number) / 100) : null;
  const end = new Date(ends_at || 0).getTime();
  const stamp = Number.isFinite(now) ? now : Date.now();
  const day = new Date(stamp).toISOString().slice(0, 10);

  if (num(balance) != null && target != null && (balance as number) >= target) {
    return { status: "passed", locked: true, changed: status !== "passed", multiple: achieved, reason: `Reached ${achieved ?? "the target"}x on ${day}` };
  }
  // The breach is read on the BALANCE, never on equity: a broker's deposit
  // bonus sits inside equity, it is not the member's profit, and it must never
  // decide whether a challenge failed.
  if (floor != null && num(balance) != null && (balance as number) < floor) {
    return {
      status: "failed",
      locked: true,
      changed: status !== "failed",
      multiple: achieved,
      reason: `Drawdown limit breached on ${day} — balance fell below ${floor.toFixed(2)}`,
    };
  }
  if (Number.isFinite(end) && end > 0 && stamp >= end) {
    return { status: "ended", locked: true, changed: status !== "ended", multiple: achieved, reason: `The month ended at ${achieved ?? "an unknown"}x` };
  }
  return { status: num(starting_balance) != null ? "in_progress" : "not_started", locked: false, changed: false, multiple: achieved };
}

// The month's own window, in UTC: the first instant of the month to its last.
export function monthWindow(month: string) {
  const m = /^(\d{4})-(\d{2})$/.exec(String(month || ""));
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]) - 1;
  const starts = Date.UTC(y, mo, 1, 0, 0, 0);
  const ends = Date.UTC(y, mo + 1, 1, 0, 0, 0) - 1000;
  const mm = String(mo + 1).padStart(2, "0");
  const lastDay = new Date(Date.UTC(y, mo + 1, 0)).getUTCDate();
  return {
    month,
    starts_at: new Date(starts).toISOString(),
    ends_at: new Date(ends).toISOString(),
    label: `${mm}/${lastDay}/${y}`,
  };
}

// WHICH CHALLENGES THE MONTH-END RUN LOCKS.
//
// Pure: it reads the rows and decides, it never writes. A row already locked is
// never in the plan, so running the same month twice locks nothing the second
// time. A challenge that connected mid-month still ends on the same month end,
// because the window is the month's, not the row's.
export function planMonthEnd(rows: any[], month: string, now: number) {
  const win = monthWindow(month);
  const locks: Array<{ id: string; status: string; reason: string; multiple: number | null; final_balance: number | null }> = [];
  let skipped = 0;
  let untouched = 0;
  (rows || []).forEach((row) => {
    if (row?.status === "passed" || row?.status === "failed" || row?.status === "ended") {
      untouched += 1;
      return;
    }
    // A challenge that never connected has no result to lock: it is not "ended
    // without passing", it simply never happened.
    if (num(row?.starting_balance) == null && num(row?.balance) == null) {
      skipped += 1;
      return;
    }
    const verdict = evaluate({
      status: row?.status,
      starting_balance: row?.starting_balance,
      target_balance: row?.target_balance,
      max_drawdown_pct: row?.max_drawdown_pct,
      balance: row?.balance,
      equity: row?.equity,
      ends_at: win?.ends_at || row?.ends_at,
      now,
    });
    if (!verdict.locked) {
      skipped += 1;
      return;
    }
    locks.push({
      id: row.id,
      status: verdict.status,
      reason: verdict.reason || `The month ended at ${verdict.multiple ?? "an unknown"}x`,
      multiple: verdict.multiple,
      final_balance: num(row?.balance),
    });
  });
  return { locks, skipped, untouched, window: win };
}