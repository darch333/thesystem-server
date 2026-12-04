// WHAT TO DO WITH A BAR THAT SITS IN THE WRONG PLACE.
//
// Pure: it reads bars and answers with a plan, so the audit, the repair and the
// unit checks all agree. A repair acts only on what this returns.
import { classifyGap, type BreakRange } from "./gaps.ts";

export interface FloatPlan {
  remove: { t: number; cause: string; bar: any }[];
  move: { t: number; to: number; cause: string; bar: any }[];
  keep: { t: number; cause: string; why: string }[];
}

const HOUR = 3_600_000;

export function planFloats(
  bars: any[],
  stepMs: number,
  ranges: BreakRange[],
  crypto: boolean,
  isOnGrid: (t: number) => boolean,
): FloatPlan {
  const plan: FloatPlan = { remove: [], move: [], keep: [] };
  const list = (bars || []).slice().sort((a, b) => a.t - b.t);
  const held = new Set(list.map((b) => b.t));

  for (let i = 0; i < list.length; i += 1) {
    const b = list[i];
    const o = Number(b.o), h = Number(b.h), l = Number(b.l), c = Number(b.c);
    // A bar the market cannot have printed: prices that are not numbers, or a
    // high below its low.
    if (![o, h, l, c].every(Number.isFinite) || h < l) {
      plan.remove.push({ t: b.t, cause: "impossible range", bar: b });
      continue;
    }
    // A bar inside a stretch the pattern says was shut is KEPT, always. The
    // pattern is a heuristic, and acting on it deleted real bars from open
    // afternoons. A repair never removes a bar for a session reason; a closure
    // is drawn as a strip by the chart, never by deleting data.
    if (classifyGap({ from: b.t, to: b.t }, stepMs, ranges, crypto) === "closure") {
      plan.keep.push({ t: b.t, cause: "inside a closed session", why: "kept: a repair never deletes for a session reason" });
      continue;
    }
    if (!isOnGrid(b.t)) {
      // A copy stamped by the old one-hour clock offset: if its true slot is
      // free, move it there; if the right slot already holds a bar, drop it.
      const back = b.t - HOUR;
      if (isOnGrid(back) && !held.has(back)) {
        plan.move.push({ t: b.t, to: back, cause: "off-grid stamp", bar: b });
      } else {
        plan.remove.push({ t: b.t, cause: "off-grid stamp", bar: b });
      }
      continue;
    }
    if (h === l) {
      // A flat bar the broker really printed carries volume and is kept. One
      // with no volume is a folded placeholder that never traded.
      const real = b.v != null && Number(b.v) > 0;
      if (real) plan.keep.push({ t: b.t, cause: "zero range", why: "a real flat bar from the broker, with volume" });
      else plan.keep.push({ t: b.t, cause: "zero range, no volume", why: "kept: a repair only ever removes a proven duplicate" });
      continue;
    }
    const left = i > 0 ? b.t - list[i - 1].t : 0;
    const right = i < list.length - 1 ? list[i + 1].t - b.t : 0;
    if (left > stepMs * 1.5 && right > stepMs * 1.5) {
      // Alone between two gaps: the holes around it are repaired first, then
      // this bar is re-checked on the next pass.
      plan.keep.push({ t: b.t, cause: "isolated between two gaps", why: "left until the hole around it is filled" });
    }
  }
  return plan;
}