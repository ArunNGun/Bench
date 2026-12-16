/**
 * Turning a protocol's schedule into concrete dose times.
 *
 * All reasoning happens in local time, because "every Monday at 8am" means the
 * user's Monday, not UTC's. Dates are handled through Date's local accessors
 * rather than by adding fixed millisecond offsets, so daylight-saving shifts
 * keep a dose at the same wall-clock time.
 */

import type { Protocol, ProtocolPhase, Schedule, TitrationStep } from "../types";

export const DAY_MS = 86_400_000;

/** Midnight local time on the day containing `ms`. */
export function startOfLocalDay(ms: number) {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** The last instant of the local day containing `ms`. */
export function endOfLocalDay(ms: number) {
  const d = new Date(ms);
  d.setHours(23, 59, 59, 999);
  return d.getTime();
}

/** Add whole days in local time, surviving daylight-saving transitions. */
export function addLocalDays(ms: number, days: number) {
  const d = new Date(ms);
  d.setDate(d.getDate() + days);
  return d.getTime();
}

/** Whole local days between two instants, ignoring time of day. */
export function daysBetween(fromMs: number, toMs: number) {
  return Math.round((startOfLocalDay(toMs) - startOfLocalDay(fromMs)) / DAY_MS);
}

/** Apply "HH:MM" to a day, defaulting to 09:00 when unset. */
export function atTimeOfDay(dayMs: number, timeOfDay?: string) {
  const d = new Date(startOfLocalDay(dayMs));
  const [h, m] = (timeOfDay ?? "09:00").split(":").map(Number);
  d.setHours(Number.isFinite(h) ? h : 9, Number.isFinite(m) ? m : 0, 0, 0);
  return d.getTime();
}

/** "7:5" and "07:05" are the same time. Anything unreadable is nine o'clock. */
function normalizeTime(raw: string): string {
  const [h, m] = String(raw).split(":").map(Number);
  const hh = Number.isFinite(h) ? Math.min(23, Math.max(0, Math.trunc(h))) : 9;
  const mm = Number.isFinite(m) ? Math.min(59, Math.max(0, Math.trunc(m))) : 0;
  return `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
}

/**
 * Whether a list of time fields is finished being typed.
 *
 * Adding a time starts an empty field, so a blank is a normal state at the
 * keyboard and a bad one at the moment of saving. It used to be saved as
 * 09:00: `timeOfDay: clean[0] ?? "09:00"` in the protocol form and again in
 * the band editor. On a card that nine o'clock is indistinguishable from an
 * hour somebody chose, which is the trouble with a silent default that lands
 * in the record rather than staying in the maths.
 *
 * `scheduleTimes` below defaults for the same reason and that is correct:
 * there it is a reader making the best of what it was handed. Here it is a
 * writer inventing a fact.
 *
 * Lives beside the schedule rather than in the form, because it is a rule
 * about a schedule and a rule with a test is a rule that stays true.
 */
export function everyTimeFilled(times: string[]): boolean {
  return times.length > 0 && times.every((t) => t.trim() !== "");
}

/**
 * Every time a dose day carries, in order, deduplicated.
 *
 * The one place `timesOfDay` and `timeOfDay` are reconciled. Two fields for
 * one fact is a smell, and the alternative was migrating every protocol and
 * every phase inside it on the promise that no importer, no backup and no
 * older copy of the app would ever hand back the old shape. This is the
 * cheaper half of that trade, on the condition that nothing reads either field
 * directly, which is what makes this function the rule rather than a helper.
 */
export function scheduleTimes(schedule: Schedule): string[] {
  // Blanks are dropped rather than read as midnight or as nine o'clock: a time
  // field being edited is empty for a keystroke or two, and a schedule must not
  // grow a dose out of that.
  const listed = (schedule.timesOfDay ?? []).filter((t) => String(t).trim());
  const raw = listed.length ? listed : [schedule.timeOfDay ?? "09:00"];
  const seen = new Set<string>();

  for (const t of raw) seen.add(normalizeTime(t));
  return [...seen].sort();
}

/**
 * The weight each time of a dose day carries, by "HH:MM", in time order.
 *
 * Even unless `doseShares` gives one positive weight for every listed time.
 * Anything less is read as no split at all rather than as part of one: a
 * schedule half-edited, or written by a copy of the app that dropped a time
 * without its weight, should give the even doses it always gave, never a
 * dose of nothing at one of its times. The same time listed twice is one
 * time carrying both weights, so two injections at ten written twice are one
 * dose at ten of their sum.
 */
export function timeShares(schedule: Schedule): Map<string, number> {
  const times = scheduleTimes(schedule);
  const even = new Map(times.map((time) => [time, 1]));
  const listed = schedule.timesOfDay ?? [];
  const shares = schedule.doseShares;
  if (times.length < 2 || !shares || shares.length !== listed.length) return even;

  const sums = new Map<string, number>();
  for (let i = 0; i < listed.length; i++) {
    if (!String(listed[i]).trim()) continue;
    const weight = shares[i];
    if (!(Number.isFinite(weight) && weight > 0)) return even;
    const key = normalizeTime(listed[i]);
    sums.set(key, (sums.get(key) ?? 0) + weight);
  }
  if (times.some((time) => !sums.has(time))) return even;
  return new Map(times.map((time) => [time, sums.get(time)!]));
}

/**
 * A dose day's amount as it divides across its times, in time order.
 *
 * What the plan card and the form say when the split is uneven.
 */
export function splitDayDose(schedule: Schedule, dailyMcg: number): { time: string; mcg: number }[] {
  const shares = timeShares(schedule);
  const total = [...shares.values()].reduce((sum, w) => sum + w, 0);
  return [...shares.entries()].map(([time, w]) => ({ time, mcg: (dailyMcg * w) / total }));
}

/**
 * Times as typed, with their weights beside them, made fit to store.
 *
 * Blanks go, the same time typed twice becomes one carrying both weights, and
 * the list is sorted with its weights moving alongside. Weights that come out
 * all equal are dropped, so an even split is stored exactly as it was before
 * weights existed.
 */
export function tidyTimes(
  times: string[],
  shares?: number[]): { timesOfDay: string[]; doseShares?: number[] } {
  const weighted = !!shares && shares.length === times.length;
  const sums = new Map<string, number>();
  times.forEach((raw, i) => {
    const time = raw.trim();
    if (!time) return;
    sums.set(time, (sums.get(time) ?? 0) + (weighted ? shares![i] : 1));
  });
  const timesOfDay = [...sums.keys()].sort();
  const weights = timesOfDay.map((time) => sums.get(time)!);
  const uneven =
    weighted &&
    weights.every((w) => Number.isFinite(w) && w > 0) &&
    weights.some((w) => w !== weights[0]);
  return uneven ? { timesOfDay, doseShares: weights } : { timesOfDay };
}

/** How many injections a dose day asks for. Never zero, so it is safe to divide by. */
export function dosesPerDoseDay(schedule: Schedule): number {
  return schedule.kind === "as-needed" ? 1 : scheduleTimes(schedule).length;
}

/**
 * Whether a cycling protocol is in an "on" week on a given day.
 * A protocol with no cycle configured is always on.
 */
export function isOnCycle(schedule: Schedule, startedAt: number, dayMs: number) {
  const on = schedule.cycleWeeksOn ?? 0;
  const off = schedule.cycleWeeksOff ?? 0;
  if (on <= 0 || off <= 0) return true;

  const days = daysBetween(startedAt, dayMs);
  if (days < 0) return false;
  const period = (on + off) * 7;
  return days % period < on * 7;
}

/** Whether a dose is scheduled on a given local day. */
export function isDoseDay(schedule: Schedule, startedAt: number, dayMs: number) {
  const day = startOfLocalDay(dayMs);
  if (day < startOfLocalDay(startedAt)) return false;
  if (!isOnCycle(schedule, startedAt, day)) return false;

  switch (schedule.kind) {
    case "daily":
      return true;
    case "interval-days": {
      const n = schedule.intervalDays ?? 1;
      if (n < 1) return false;
      return daysBetween(startedAt, day) % n === 0;
    }
    case "days-of-week":
      return (schedule.daysOfWeek ?? []).includes(new Date(day).getDay());
    case "as-needed":
      return false;
  }
}

/** Scheduled dose times within a window, inclusive of both ends. */
export function doseTimesBetween(
  schedule: Schedule,
  startedAt: number,
  fromMs: number,
  toMs: number,
  endedAt?: number): number[] {
  if (schedule.kind === "as-needed") return [];
  const out: number[] = [];
  const limit = endedAt ?? Infinity;

  let day = startOfLocalDay(Math.max(fromMs, startedAt));
  const last = startOfLocalDay(toMs);
  // Guard against a pathological window rather than looping forever.
  let guard = 0;

  const times = scheduleTimes(schedule);

  while (day <= last && guard++ < 4000) {
    if (isDoseDay(schedule, startedAt, day)) {
      for (const time of times) {
        const t = atTimeOfDay(day, time);
        if (t >= fromMs && t <= toMs && t <= limit) out.push(t);
      }
    }
    day = addLocalDays(day, 1);
  }
  return out;
}

/** The next scheduled dose at or after `fromMs`. */
export function nextDoseTime(
  schedule: Schedule,
  startedAt: number,
  fromMs: number,
  endedAt?: number): number | null {
  if (schedule.kind === "as-needed") return null;

  const times = scheduleTimes(schedule);

  let day = startOfLocalDay(Math.max(fromMs, startedAt));
  for (let i = 0; i < 400; i++) {
    if (isDoseDay(schedule, startedAt, day)) {
      for (const time of times) {
        const t = atTimeOfDay(day, time);
        if (t >= fromMs && (endedAt == null || t <= endedAt)) return t;
      }
    }
    day = addLocalDays(day, 1);
  }
  return null;
}

/** The most recent scheduled dose at or before `fromMs`. */
export function previousDoseTime(
  schedule: Schedule,
  startedAt: number,
  fromMs: number): number | null {
  if (schedule.kind === "as-needed") return null;

  const times = [...scheduleTimes(schedule)].reverse();

  let day = startOfLocalDay(fromMs);
  const floor = startOfLocalDay(startedAt);
  for (let i = 0; i < 400 && day >= floor; i++) {
    if (isDoseDay(schedule, startedAt, day)) {
      for (const time of times) {
        const t = atTimeOfDay(day, time);
        if (t <= fromMs) return t;
      }
    }
    day = addLocalDays(day, -1);
  }
  return null;
}

/**
 * Scheduled doses per week, for burn-rate and inventory maths.
 *
 * Counts injections rather than dose days, because everything downstream of it
 * counts injections: doses left in a vial, days of supply, cost per week.
 */
export function dosesPerWeek(schedule: Schedule) {
  let base: number;
  switch (schedule.kind) {
    case "daily":
      base = 7;
      break;
    case "interval-days":
      base = 7 / Math.max(1, schedule.intervalDays ?? 1);
      break;
    case "days-of-week":
      base = (schedule.daysOfWeek ?? []).length;
      break;
    case "as-needed":
      return 0;
  }
  base *= scheduleTimes(schedule).length;

  const on = schedule.cycleWeeksOn ?? 0;
  const off = schedule.cycleWeeksOff ?? 0;
  if (on > 0 && off > 0) base *= on / (on + off);
  return base;
}

// ---------------------------------------------------------------------------
// Titration
// ---------------------------------------------------------------------------

/** Cumulative week at which each titration step begins. */
export function titrationStepStartWeeks(steps: TitrationStep[]) {
  const starts: number[] = [];
  let acc = 0;
  for (const s of steps) {
    starts.push(acc);
    acc += Math.max(0, s.weeks);
  }
  return starts;
}

export function titrationTotalWeeks(steps: TitrationStep[]) {
  return steps.reduce((sum, s) => sum + Math.max(0, s.weeks), 0);
}

/**
 * Which titration step applies at a given moment.
 * Past the end of the plan, the final step holds indefinitely.
 */
export function titrationStepAt(steps: TitrationStep[], startedAt: number, atMs: number) {
  if (!steps.length) return null;
  const days = daysBetween(startedAt, atMs);
  if (days < 0) return null;

  const week = Math.floor(days / 7);
  let acc = 0;
  for (let i = 0; i < steps.length; i++) {
    acc += Math.max(0, steps[i].weeks);
    if (week < acc) return { index: i, step: steps[i] };
  }
  return { index: steps.length - 1, step: steps[steps.length - 1] };
}

// ---------------------------------------------------------------------------
// Phases
//
// A phase list is the general form of a titration: weeks that each carry a dose
// and may carry their own frequency. Everything below resolves that list onto
// the calendar and then defers to the schedule primitives above, so a protocol
// with no phases takes exactly the same path it always did.
// ---------------------------------------------------------------------------

/** A phase placed on the calendar, ready to be asked for dose times. */
export interface PhaseSpan {
  index: number;
  phase: ProtocolPhase;
  /** The frequency in force, the phase's own or the protocol's. */
  schedule: Schedule;
  /**
   * What interval and cycle maths count from. Each phase counts from its own
   * beginning, so "from week 4, every 3 days" means every third day starting at
   * week 4 rather than a rhythm inherited from a start date months earlier.
   */
  anchor: number;
  /** First instant covered. */
  from: number;
  /** Last instant covered. Infinity for the final phase, which runs on. */
  to: number;
}

/**
 * The phase list governing a protocol, or null when none does.
 *
 * An auto-advancing titration is read as a phase list with no frequency of its
 * own, which is exactly what it is. That way one set of functions serves both
 * and there is no second code path to keep in step.
 */
export function protocolPhases(protocol: Protocol): ProtocolPhase[] | null {
  if (protocol.phases?.length) return protocol.phases;
  if (protocol.titration?.length && protocol.titrationAutoAdvance) {
    return protocol.titration.map((s) => ({
      step: s.step,
      doseMcg: s.doseMcg,
      weeks: s.weeks,
      note: s.note,
    }));
  }
  return null;
}

/**
 * What a band's frequency actually comes to.
 *
 * A band overrides only what it names. It was written as a whole copy of the
 * protocol's schedule taken at the moment the band was given a frequency of its
 * own, which means it silently pins whatever the protocol said that day, and
 * anything added to a schedule afterwards can never reach it.
 *
 * That is not theory. Times of day arrived after these copies existed: someone
 * with a plan in bands added an evening dose at the top of the form, the form
 * accepted it, the plan carried on dosing once a day, and nothing on screen
 * admitted the difference. Merging means an existing band picks up the evening
 * dose, and a band that sets its own times still keeps them.
 */
export function bandSchedule(protocol: Schedule, band?: Schedule): Schedule {
  return band ? { ...protocol, ...band } : protocol;
}

/**
 * Phases resolved onto the calendar.
 *
 * A protocol without phases yields a single span covering all of time, carrying
 * the protocol's own schedule and start. That is what keeps the phase-aware
 * functions bit for bit identical to the plain ones for existing data.
 */
export function phaseSpans(protocol: Protocol): PhaseSpan[] {
  const phases = protocolPhases(protocol);

  if (!phases) {
    return [
      {
        index: 0,
        phase: { step: 1, doseMcg: protocol.doseMcg, weeks: 0 },
        schedule: protocol.schedule,
        anchor: protocol.startedAt,
        from: protocol.startedAt,
        to: Infinity,
      },
    ];
  }

  const dayZero = startOfLocalDay(protocol.startedAt);
  const spans: PhaseSpan[] = [];
  let weeksSoFar = 0;

  for (let i = 0; i < phases.length; i++) {
    const phase = phases[i];
    const last = i === phases.length - 1;

    // The first phase begins when the protocol does, so that a protocol started
    // at midday does not appear to have begun at that morning's midnight.
    const anchor = i === 0 ? protocol.startedAt : addLocalDays(dayZero, weeksSoFar * 7);
    weeksSoFar += Math.max(0, phase.weeks);
    const to = last ? Infinity : addLocalDays(dayZero, weeksSoFar * 7) - 1;

    spans.push({
      index: i,
      phase,
      schedule: bandSchedule(protocol.schedule, phase.schedule),
      anchor,
      from: anchor,
      to,
    });
  }

  return spans;
}

/**
 * Whether a protocol has begun.
 *
 * By the local day rather than the minute, so a protocol started at nine this
 * morning counts as started at eight, which is what somebody looking at a card
 * at breakfast expects.
 *
 * One place, because this comparison was written inline in `phaseSpanAt` and
 * the Plan card needed the same question answered a second time. Two copies of
 * a boundary is how the two come to disagree, and a disagreement about this
 * particular boundary is what made a plan describe itself wrongly for a week.
 */
export function hasStarted(protocol: Protocol, atMs: number): boolean {
  return atMs >= startOfLocalDay(protocol.startedAt);
}

/**
 * The phase in force at a moment.
 *
 * Before the protocol starts, that is the first phase. It used to be null, and
 * every caller reads it the same way, `phaseSpanAt(p, now)?.schedule ??
 * p.schedule`, so null meant they all fell back to the protocol's own schedule.
 *
 * For a plan built in bands that schedule governs nothing. It is whatever the
 * top of the form happened to say when the bands were added, and the bands
 * override all of it. A plan starting next Monday, Monday to Friday at 06:30,
 * was drawn on the Plan page as every 4 days at 09:00, counted as 1.75 doses a
 * week instead of 5, and handed that rate to the stock forecast. The dose was
 * read the same way, so a first band that steps up from the protocol's figure
 * would have shown the wrong milligrams too.
 *
 * Nothing here decides whether a dose is due. `phaseSpans` is what the dose
 * times come from and its first span begins at `startedAt`, so no dose can
 * precede the start whatever this returns. Every caller of this function is
 * asking what the plan says, and before it starts the honest answer is the
 * band that will govern when it does.
 */
export function phaseSpanAt(protocol: Protocol, atMs: number): PhaseSpan | null {
  const spans = phaseSpans(protocol);
  if (!hasStarted(protocol, atMs)) return spans[0] ?? null;
  for (const span of spans) {
    if (atMs <= span.to) return span;
  }
  return spans[spans.length - 1] ?? null;
}

/**
 * Scheduled dose times for a protocol, phase by phase.
 *
 * Spans are consecutive and ordered, so concatenating their results keeps the
 * output sorted without a second pass.
 */
export function protocolDoseTimesBetween(
  protocol: Protocol,
  fromMs: number,
  toMs: number): number[] {
  const out: number[] = [];

  for (const span of phaseSpans(protocol)) {
    const lo = Math.max(fromMs, span.from);
    const hi = Math.min(toMs, span.to);
    if (lo > hi) continue;

    const limit = Math.min(protocol.endedAt ?? Infinity, span.to);
    out.push(
      ...doseTimesBetween(
        span.schedule,
        span.anchor,
        lo,
        hi,
        Number.isFinite(limit) ? limit : undefined));
  }

  return out;
}

/** The next scheduled dose for a protocol at or after `fromMs`. */
export function protocolNextDoseTime(protocol: Protocol, fromMs: number): number | null {
  for (const span of phaseSpans(protocol)) {
    if (span.to < fromMs) continue;

    const limit = Math.min(protocol.endedAt ?? Infinity, span.to);
    if (limit < fromMs) continue;

    const t = nextDoseTime(
      span.schedule,
      span.anchor,
      Math.max(fromMs, span.from),
      Number.isFinite(limit) ? limit : undefined);
    if (t != null) return t;
  }
  return null;
}

/** The most recent scheduled dose for a protocol at or before `fromMs`. */
export function protocolPreviousDoseTime(protocol: Protocol, fromMs: number): number | null {
  const spans = phaseSpans(protocol);

  for (let i = spans.length - 1; i >= 0; i--) {
    const span = spans[i];
    if (span.from > fromMs) continue;

    // Floored to the day rather than the instant, matching previousDoseTime's
    // own floor. A protocol started at three in the afternoon still counts that
    // morning's nine o'clock slot as its first scheduled dose.
    const t = previousDoseTime(span.schedule, span.anchor, Math.min(fromMs, span.to));
    if (t != null && t >= startOfLocalDay(span.from)) return t;
  }
  return null;
}

/**
 * Doses per week for a protocol as it stands at a moment.
 *
 * Deliberately the current phase's rate rather than an average over the plan.
 * This feeds burn rate and days of supply, and the question those answer is how
 * fast the vial is emptying now, not how fast it will empty on average.
 */
export function protocolDosesPerWeek(protocol: Protocol, atMs: number) {
  const span = phaseSpanAt(protocol, atMs);
  return dosesPerWeek(span?.schedule ?? protocol.schedule);
}

/**
 * The dose a protocol calls for on a dose day, before it is split.
 *
 * This is the figure a plan is written in and the one the form asks for. It is
 * not what goes in a syringe unless the day carries a single time, so almost
 * everything wants `scheduledDoseMcg` instead.
 */
export function scheduledDailyMcg(protocol: Protocol, atMs: number) {
  if (protocol.phases?.length) {
    const span = phaseSpanAt(protocol, atMs);
    if (span) return span.phase.doseMcg;
  }
  if (protocol.titration?.length && protocol.titrationAutoAdvance) {
    const current = titrationStepAt(protocol.titration, protocol.startedAt, atMs);
    if (current) return current.step.doseMcg;
  }
  return protocol.doseMcg;
}

/**
 * The dose for one injection at a given moment.
 *
 * A day's dose divided by the times that day carries. Every caller wants this
 * one: what to draw up, what to log, what to take off the vial, what to feed a
 * curve. A day with one time divides by one and is unchanged, which is why
 * nothing had to move when splitting arrived.
 */
export function scheduledDoseMcg(protocol: Protocol, atMs: number) {
  const span = phaseSpanAt(protocol, atMs);
  const schedule = span?.schedule ?? protocol.schedule;
  const per = dosesPerDoseDay(schedule);
  const daily = scheduledDailyMcg(protocol, atMs);
  if (per < 2) return daily;

  /*
   * A scheduled time is asked about at its exact minute, and gets its own
   * share. Any other moment, such as "now" on the Stock page working out how
   * long a vial lasts, gets the day's average, which is the right figure for
   * counting and the one every caller had before shares existed.
   */
  const time = exactClockTime(atMs);
  const shares = schedule.doseShares ? timeShares(schedule) : null;
  if (time && shares?.has(time)) {
    const total = [...shares.values()].reduce((sum, w) => sum + w, 0);
    return (daily * shares.get(time)!) / total;
  }
  return daily / per;
}

/**
 * The dose for the scheduled time nearest a moment on the same day.
 *
 * For the log form, where the moment is when somebody pressed a button and
 * not a scheduled minute. Logging the evening dose at five past nine should
 * offer the evening's amount, not the day's average.
 */
export function scheduledDoseNearMcg(protocol: Protocol, atMs: number) {
  const slots = protocolDoseTimesBetween(protocol, startOfLocalDay(atMs), endOfLocalDay(atMs));
  if (!slots.length) return scheduledDoseMcg(protocol, atMs);
  const nearest = slots.reduce((a, b) => (Math.abs(b - atMs) < Math.abs(a - atMs) ? b : a));
  return scheduledDoseMcg(protocol, nearest);
}

/** "HH:MM" when a moment falls exactly on a minute, which every scheduled time does. */
function exactClockTime(atMs: number): string | null {
  const d = new Date(atMs);
  if (d.getSeconds() !== 0 || d.getMilliseconds() !== 0) return null;
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

// ---------------------------------------------------------------------------
// Adherence
// ---------------------------------------------------------------------------

export interface AdherenceWindow {
  expected: number;
  taken: number;
  skipped: number;
  missed: number;
  /** Taken as a share of expected. 1 means every scheduled dose was logged. */
  rate: number;
}

/**
 * Compare scheduled doses against what was logged.
 *
 * A logged dose counts against the nearest scheduled time within
 * `toleranceHours`, so taking Monday's dose on Monday evening still counts.
 * Doses explicitly marked skipped are separated from ones simply never logged.
 */
/**
 * The doses belonging to a protocol.
 *
 * `adherence` cannot do this itself: it only sees timestamps, by design, so it
 * can be reused for anything with a schedule. That makes forgetting to filter
 * an easy and silent mistake, and a costly one. Passing every log matches other
 * compounds' doses against this protocol's schedule and reports adherence for a
 * compound that was never taken. Use this rather than filtering by hand.
 */
export function logsForProtocol<T extends { protocolId?: string; peptideId: string }>(
  protocol: Pick<Protocol, "id" | "peptideId">,
  logs: T[],
): T[] {
  return logs.filter((l) => l.protocolId === protocol.id || l.peptideId === protocol.peptideId);
}

/**
 * Compare scheduled doses against what was logged.
 *
 * **`logs` must already be narrowed to this protocol**, via `logsForProtocol`.
 * Anything else in the array will be matched against the schedule and counted.
 */
export function adherence(
  protocol: Protocol,
  logs: { at: number; skipped?: boolean }[],
  fromMs: number,
  toMs: number,
  toleranceHours = 36): AdherenceWindow {
  const scheduled = protocolDoseTimesBetween(protocol, fromMs, toMs);
  const tolerance = toleranceHours * 3_600_000;
  const unmatched = logs.filter((l) => l.at >= fromMs - tolerance && l.at <= toMs + tolerance);

  /*
   * Each scheduled dose, in time order, takes the earliest log it can still
   * reach. Not the nearest.
   *
   * Nearest is the intuitive rule and it loses doses. Someone dosing daily at
   * 22:30 who takes each one the following morning at 07:05 has a log 8.5 hours
   * after each scheduled time and 15.5 hours before the next. Nearest gives the
   * first scheduled dose the *second* morning's log, because it is closer, and
   * the theft cascades down the whole run until the last scheduled dose finds
   * nothing left inside its tolerance. Eleven doses taken, eleven doses
   * scheduled, one reported missed. This was found in a real history.
   *
   * Earliest cannot do that. Both sides are sorted, and every log is eligible
   * for a contiguous run of scheduled times, so handing each dose the oldest
   * log still in reach is the standard greedy for this shape and leaves the
   * largest number of doses matched. A dose that was actually taken is never
   * left uncredited because some other dose preferred its log.
   *
   * It is also cheaper. Logs are consumed strictly left to right, so the window
   * only ever moves forwards and the whole pass is linear. The version this
   * replaces compared every scheduled time against every log inside the
   * tolerance, which measured at over 5 ms across three protocols on a two year
   * history.
   *
   * The consequence to be honest about: a log matches the earliest dose it can
   * reach rather than the one it is closest to, so with 36 hours of tolerance
   * it may be counted against a dose it was not really taken for. The totals
   * are what this function reports, and those are now right more often. Which
   * particular dose a log is credited to is not reported anywhere.
   */
  const order = unmatched
    .map((l, i) => ({ at: l.at, skipped: l.skipped, i }))
    .sort((a, b) => a.at - b.at || a.i - b.i);

  let taken = 0;
  let skipped = 0;
  let windowStart = 0;

  for (const time of scheduled) {
    // Entries that can no longer reach this or any later scheduled time are
    // behind us for good, and so is anything already spoken for, because doses
    // claim them in the same order they are sorted in.
    while (windowStart < order.length && order[windowStart].at < time - tolerance) windowStart++;

    const candidate = order[windowStart];
    if (candidate && candidate.at <= time + tolerance) {
      windowStart++;
      if (candidate.skipped) skipped++;
      else taken++;
    }
  }

  const expected = scheduled.length;
  return {
    expected,
    taken,
    skipped,
    missed: expected - taken - skipped,
    rate: expected > 0 ? taken / expected : 1,
  };
}

/**
 * The doses in a window that nothing has been logged against.
 *
 * `dueStatus` answers "what is the one thing to do next", which is the right
 * question for a card and the wrong one for the rest of a day: a compound
 * taken morning and evening has an evening dose whether or not the morning one
 * is still outstanding, and asking about the next dose alone hides it.
 *
 * A dose counts as covered by a log inside the same early window `dueStatus`
 * uses, so the two cannot disagree about the same dose, and so a dose taken a
 * little ahead of its hour stops asking rather than sitting there until it is
 * late.
 *
 * A skipped log covers it too. Skipping is an answer to the question this
 * function asks, and it used to be read as silence: a weekly Mounjaro dose
 * recorded as skipped on Monday went on asking to be taken, and went on asking
 * on Tuesday, because the slot behind it was still the Monday one.
 *
 * `logs` must already be narrowed to this protocol, via `logsForProtocol`.
 */
export function unloggedDoseTimes(
  protocol: Protocol,
  logs: { at: number; skipped?: boolean }[],
  fromMs: number,
  toMs: number,
  toleranceHours = 12): number[] {
  const tolerance = toleranceHours * 3_600_000;

  return protocolDoseTimesBetween(protocol, fromMs, toMs).filter((at) => {
    // A slot from before the schedule moved is not a dose anybody was ever
    // asked for, so it is not one to ask for now. See `slotIsKnowable`.
    if (!slotIsKnowable(protocol, at)) return false;

    const before = protocolPreviousDoseTime(protocol, at - 1);
    const early = earlyWindowMs(before != null ? at - before : null, tolerance);
    return !logs.some((l) => l.at >= at - early && l.at <= at);
  });
}

/**
 * Times closer together than this open together.
 *
 * Two times a minute apart are one sitting written twice, which is how a
 * plan says "two injections at ten" while the form refuses the same time
 * twice. Measured from each other they would give the second a window of a
 * quarter of a minute, so both logged at half nine answered only the first.
 */
const SAME_SITTING_MS = 30 * 60_000;

/**
 * Today's dose times for a protocol that nothing logged has answered yet.
 *
 * Every time is its own answer to find, which is what `dueStatus` cannot say:
 * it knows one dose per protocol. The Now page listed that one and hid the
 * rest, so of two evening doses a minute apart one stood on its own up top and
 * the other sat in a different list below it.
 *
 * Each log answers one time and no more, unlike `unloggedDoseTimes`, where one
 * early log clears every time it falls near. A log goes to the latest time it
 * can belong to, so the evening dose logged on a day the morning was forgotten
 * clears the evening and leaves the morning asking, rather than the reverse.
 * Skipped logs answer too: a skip is a decision about that dose.
 *
 * Times from before the schedule last moved are left out, for the reason
 * given at `slotIsKnowable`.
 */
export function openDoseTimesToday(
  protocol: Protocol,
  logs: { at: number }[],
  nowMs: number,
  toleranceHours = 12): number[] {
  const tolerance = toleranceHours * 3_600_000;
  const slots = protocolDoseTimesBetween(protocol, startOfLocalDay(nowMs), endOfLocalDay(nowMs))
    .filter((at) => slotIsKnowable(protocol, at))
    .sort((a, b) => a - b);
  if (!slots.length) return [];

  const opensAt: number[] = [];
  slots.forEach((at, k) => {
    if (k > 0 && at - slots[k - 1] <= SAME_SITTING_MS) {
      opensAt.push(opensAt[k - 1]);
      return;
    }
    const before = protocolPreviousDoseTime(protocol, at - 1);
    opensAt.push(at - earlyWindowMs(before != null ? at - before : null, tolerance));
  });

  /*
   * Any log from today counts, including one stamped after `nowMs`. The Now
   * page reads the clock once a minute, so a dose logged with a tap is
   * usually a few seconds ahead of the `now` it is checked against. Cutting
   * at `nowMs` left the row standing under its own "logged" message until the
   * next tick, which read as a tap that had done nothing.
   */
  const answered = slots.map(() => false);
  const answers = logs
    .map((l) => l.at)
    .filter((at) => at >= opensAt[0] && at <= endOfLocalDay(nowMs))
    .sort((a, b) => a - b);

  for (const at of answers) {
    let k = slots.length - 1;
    while (k >= 0 && (answered[k] || opensAt[k] > at)) k--;
    if (k < 0) continue;
    // Within one sitting, the earliest of its times, so a log at nine clears
    // the nine o'clock row and the minute after it is the one still asking.
    while (k > 0 && !answered[k - 1] && opensAt[k - 1] === opensAt[k]) k--;
    answered[k] = true;
  }

  return slots.filter((_, k) => !answered[k]);
}

/**
 * Whether the app has any standing to say a dose at this moment was missed.
 *
 * It does not, for anything before the schedule was last moved. Past days are
 * recomputed from the current schedule rather than recorded, so a slot earlier
 * than `scheduleChangedAt` is one the app invented after the fact: it does not
 * know what the plan said that day, only what it says now. Reporting a miss
 * there is an accusation built on a slot that did not exist when the day
 * happened.
 *
 * Silence rather than credit. The dose is not marked taken, it is simply not
 * asked about, which is the honest position when the evidence is gone.
 */
export function slotIsKnowable(protocol: Protocol, atMs: number): boolean {
  return protocol.scheduleChangedAt == null || atMs >= protocol.scheduleChangedAt;
}

export type DueState = "overdue" | "due-now" | "upcoming" | "scheduled" | "none";

/**
 * What to call this state on screen.
 *
 * Finer than `DueState`, which lumps a paused protocol together with one that
 * has nothing scheduled. They are the same to the maths and different to a
 * reader, so the state stays as it is and the name is its own field.
 */
export type DueLabel =
  | "paused"
  | "due-now"
  | "overdue"
  | "none"
  | "due-today"
  | "scheduled";

export interface DueStatus {
  state: DueState;
  at: number | null;
  /** Hours until due; negative when overdue. */
  hoursAway: number;
  /** An id, translated by whoever renders it. This module writes no English. */
  label: DueLabel;
}

export interface DueOptions {
  /**
   * When the most recent dose was logged. Required to tell "overdue" from
   * "already taken, waiting for the next one", without it every protocol
   * would read as overdue for most of the gap between doses.
   *
   * Skipped logs belong in here as well. The question is whether the dose was
   * answered, not whether it went in, and a skip is an answer.
   */
  lastLoggedAt?: number | null;
  /** Hours either side of the scheduled time that still count as on time. */
  graceHours?: number;
  /** How close a log must be to a scheduled dose to be counted against it. */
  toleranceHours?: number;
}

/**
 * Whether a log taken before a scheduled dose was that dose.
 *
 * People take the morning injection when they get up, not when the plan says.
 * Log at half six for a seven o'clock dose and the log lands before the only
 * scheduled time it could belong to, so matching backwards counts it against
 * yesterday and leaves today's still asking to be taken. That reading is the
 * bug: the card said Due now for a dose already in the leg.
 *
 * Two conditions, both needed. The log has to be inside the same grace window
 * that already decides what counts as on time, which stops a dose taken very
 * late in the evening from quietly cancelling tomorrow morning's. And it has
 * to sit nearer to the coming dose than to the one behind it, so a log that
 * plainly belongs to the previous dose is never read as the next one.
 */
function loggedEarlyFor(
  next: number,
  prev: number | null,
  lastLoggedAt: number,
  graceMs: number): boolean {
  const early = next - lastLoggedAt;
  if (early < 0 || early > graceMs) return false;
  return prev == null || early < lastLoggedAt - prev;
}

/**
 * How long before a scheduled dose a log can be and still be that dose.
 *
 * A fixed twelve hours was half a day, which is fine for a weekly injection
 * and exactly wrong for a daily one: a dose taken at half eleven at night sits
 * seven hours before the seven o'clock dose, so the following morning read as
 * already taken and the compound quietly dropped off the Today page.
 *
 * A quarter of the gap to the dose before it keeps both. Daily allows six
 * hours, so an evening dose belongs to the evening it was taken in. Weekly
 * allows the full twelve, so a Sunday night injection still covers Monday
 * morning. Where there is no earlier dose to measure against, there is nothing
 * for the log to be confused with, and the plain tolerance stands.
 */
function earlyWindowMs(gapMs: number | null, capMs: number): number {
  return gapMs == null ? capMs : Math.min(capMs, gapMs / 4);
}

/**
 * How a protocol's next dose should be presented.
 *
 * The most recent scheduled dose is only overdue when nothing has been logged
 * against it. Once it is covered, attention moves to the next one.
 */
export function dueStatus(protocol: Protocol, nowMs: number, options: DueOptions = {}): DueStatus {
  const { lastLoggedAt = null, graceHours = 4, toleranceHours = 12 } = options;
  if (!protocol.active) return { state: "none", at: null, hoursAway: 0, label: "paused" };

  const grace = graceHours * 3_600_000;
  const tolerance = toleranceHours * 3_600_000;
  const prev = protocolPreviousDoseTime(protocol, nowMs);
  const before = prev != null ? protocolPreviousDoseTime(protocol, prev - 1) : null;
  const early = earlyWindowMs(prev != null && before != null ? prev - before : null, tolerance);
  const prevCovered = prev != null && lastLoggedAt != null && lastLoggedAt >= prev - early;

  if (
    prev != null &&
    !prevCovered &&
    slotIsKnowable(protocol, prev) &&
    (protocol.endedAt == null || prev <= protocol.endedAt)
  ) {
    const hoursAway = (prev - nowMs) / 3_600_000;
    if (nowMs - prev <= grace) {
      return { state: "due-now", at: prev, hoursAway, label: "due-now" };
    }
    return { state: "overdue", at: prev, hoursAway, label: "overdue" };
  }

  let next = protocolNextDoseTime(protocol, nowMs);
  // Taken ahead of the clock, so the one being asked for is the one after it.
  if (next != null && lastLoggedAt != null && loggedEarlyFor(next, prev, lastLoggedAt, grace)) {
    next = protocolNextDoseTime(protocol, next + 1);
  }
  if (next == null) return { state: "none", at: null, hoursAway: 0, label: "none" };

  const hours = (next - nowMs) / 3_600_000;
  if (hours <= graceHours) {
    return { state: "due-now", at: next, hoursAway: hours, label: "due-now" };
  }
  if (next <= endOfLocalDay(nowMs)) {
    return { state: "upcoming", at: next, hoursAway: hours, label: "due-today" };
  }
  return { state: "scheduled", at: next, hoursAway: hours, label: "scheduled" };
}
