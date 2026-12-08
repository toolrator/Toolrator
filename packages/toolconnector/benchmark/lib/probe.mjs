// Top-N check (--probe-top N): is the server at place 1, 2, 3 able to do the
// task? The normal run stops at the first answer that works and follows the
// model's own order, so it cannot say whether place 1 would have worked. This
// mode tries each of the first N results on its own, with the same picking,
// guards, calls and checks, and records one outcome per place.

/** What one place's try came to, from the same counters the normal run keeps. */
export function placeOutcome(state, worked) {
  if (worked) return "works";
  if (state.capped && state.attempts === 0) return "unknown_call_limit";
  if (state.picked === 0) return "does_not_fit";
  if (state.okCalls > 0) return "wrong_answer";
  if (state.walls > 0 && state.attempts === state.walls) return "wall";
  if (state.attempts === 0) return state.walls > 0 ? "wall" : "needs_input";
  return "call_failed";
}

export const PLACE_OUTCOMES = ["fits", "works", "does_not_fit", "wall", "call_failed", "wrong_answer", "needs_input", "list_failed", "unknown_call_limit"];

/**
 * A result that fits the task: everything but "does not fit", an unreadable
 * tool list and "not tried". A wall or a broken call is the server's problem;
 * the ranking put a fitting server there.
 */
const FITTING = new Set(["fits", "works", "wall", "call_failed", "wrong_answer", "needs_input"]);

/** Counts per place, and how often place 1 / any of the top N fits or works. */
export function summarizeProbe(results, n) {
  const probed = results.filter((r) => Array.isArray(r.places));
  const perPlace = [];
  for (let i = 0; i < n; i++) {
    const counts = Object.fromEntries(PLACE_OUTCOMES.map((o) => [o, 0]));
    let shown = 0;
    for (const r of probed) {
      const p = r.places[i];
      if (!p) continue;
      shown++;
      counts[p.outcome] = (counts[p.outcome] ?? 0) + 1;
    }
    perPlace.push({ place: i + 1, shown, ...counts });
  }
  const works = (r, k) => r.places.slice(0, k).some((p) => p.outcome === "works");
  const fits = (r, k) => r.places.slice(0, k).some((p) => FITTING.has(p.outcome));
  const firstFit = {};
  for (const r of probed) {
    const i = r.places.findIndex((p) => FITTING.has(p.outcome));
    const key = i < 0 ? "none" : String(i + 1);
    firstFit[key] = (firstFit[key] ?? 0) + 1;
  }
  const first_fit_place = Object.fromEntries(Object.entries(firstFit).sort(([a], [b]) => (a === "none" ? 1e9 : Number(a)) - (b === "none" ? 1e9 : Number(b))));
  return {
    tasks: probed.length,
    place_1_fits: probed.filter((r) => fits(r, 1)).length,
    top_3_has_one_that_fits: probed.filter((r) => fits(r, Math.min(3, n))).length,
    top_n_has_one_that_fits: probed.filter((r) => fits(r, n)).length,
    first_fit_place,
    place_1_works: probed.filter((r) => works(r, 1)).length,
    top_3_has_one_that_works: probed.filter((r) => works(r, Math.min(3, n))).length,
    top_n_has_one_that_works: probed.filter((r) => works(r, n)).length,
    per_place: perPlace,
  };
}
