/**
 * Inventory ledger.
 *
 * Consumption is tracked in MICROGRAMS, not millilitres. Volume only has
 * meaning once a vial is reconstituted, but a dose has a mass whatever state
 * the vial is in, so mass is the thing that depletes stock, and volume is
 * derived from it for display.
 */

import type { Peptide, Protocol, Route, Vial, VialState } from "../types";
import { DAY_MS, protocolDoseTimesBetween, scheduledDoseMcg } from "./schedule";
import { unitsFromDose, type SyringeScale } from "./reconstitution";

export const MCG_PER_MG = 1000;

/** Nominal mass the vial was labelled with. */
export function vialCapacityMcg(v: Pick<Vial, "strengthMg">) {
  return v.strengthMg * MCG_PER_MG;
}

/** Mass still in the vial. */
export function vialRemainingMcg(v: Pick<Vial, "strengthMg" | "drawnMcg">) {
  return Math.max(0, vialCapacityMcg(v) - (v.drawnMcg ?? 0));
}

export function vialFractionRemaining(v: Pick<Vial, "strengthMg" | "drawnMcg">) {
  const cap = vialCapacityMcg(v);
  return cap > 0 ? vialRemainingMcg(v) / cap : 0;
}

/** Concentration of a reconstituted vial, mcg/mL. NaN before reconstitution. */
export function vialConcentration(v: Pick<Vial, "strengthMg" | "diluentMl">) {
  if (!v.diluentMl || v.diluentMl <= 0) return NaN;
  return vialCapacityMcg(v) / v.diluentMl;
}

/** Solution left, in millilitres. Zero for a vial that is still sealed. */
export function vialRemainingMl(v: Pick<Vial, "strengthMg" | "diluentMl" | "drawnMcg">) {
  const conc = vialConcentration(v);
  if (!Number.isFinite(conc)) return 0;
  return vialRemainingMcg(v) / conc;
}

const DEAD_STATES: VialState[] = ["finished", "discarded"];

/**
 * States that hold no drug you can reach today.
 *
 * "on-order" is here rather than in DEAD_STATES because the two mean different
 * things: a finished vial is over, an ordered one has not started. They only
 * agree on the question this list answers, which is whether a dose can come out
 * of it now.
 */
const UNAVAILABLE_STATES: VialState[] = [...DEAD_STATES, "on-order"];

/** Past its beyond-use date, or past the manufacturer's date while sealed. */
export function vialExpired(v: Vial, nowMs: number) {
  if (v.ignoreExpiry) return false;
  if (v.budAt != null && v.budAt < nowMs) return true;
  if (v.state === "sealed" && v.expiresAt != null && v.expiresAt < nowMs) return true;
  return false;
}

/** A vial that can still supply a dose. */
export function vialUsable(v: Vial, nowMs: number) {
  return !UNAVAILABLE_STATES.includes(v.state) && !vialExpired(v, nowMs) && vialRemainingMcg(v) > 0;
}

/**
 * Which container a question is about.
 *
 * Defaults to a vial everywhere, which is what every row was before nasal
 * sprays existed and what every injection still wants. The default matters more
 * than the parameter: it means nothing that already asked these questions had
 * to learn a new one, and a spray bottle cannot quietly become the answer to
 * "which vial does this injection come from".
 *
 * That is the one place a shared container type could go badly wrong. A bottle
 * on a shelf reads fine next to a vial; a bottle handed to a syringe does not.
 */
export type ContainerKind = NonNullable<Vial["container"]>;

export function matchesContainer(v: Pick<Vial, "container">, want: ContainerKind = "vial") {
  return (v.container ?? "vial") === want;
}

/**
 * Which container a dose of this compound comes out of.
 *
 * Here rather than in the form because the form asked it in three places and
 * only one of them was taught about tablets. The two that were not went on
 * asking for a vial, so a compound sold as tablets had nothing selected and
 * the screen said there was no pack in stock while the pack sat on the shelf.
 * One rule, one place, one test.
 *
 * The route decides first and the preparation second, which is the order the
 * two facts deserve: a nasal dose comes out of a bottle whatever the library
 * says the compound is, while "oral" covers a solution somebody swallows out
 * of a syringe as well as a tablet, so it cannot decide anything on its own.
 */
export function containerForDose(
  preparation: Peptide["preparation"],
  route: Route): ContainerKind {
  if (route === "intranasal") return "spray";
  return preparation === "tablet" ? "pack" : "vial";
}

/**
 * Every container this dose could honestly come out of.
 *
 * Something to take, which rules out finished, discarded, on order and empty.
 * And either within its date, or already open. An open vial past its
 * beyond-use date is still the one in the fridge door and still the one being
 * drawn from, and the decision to stop is the owner's: the date is shown in
 * red on every screen that shows the vial, which is the app's whole part in
 * it. A sealed vial past the manufacturer's date stays out. Nobody is midway
 * through it, and breaking into one is a choice the app should not make for
 * anybody.
 *
 * One list for every screen that offers a choice and for the picker that
 * makes one, so the log form can never pre-select a vial its own list does
 * not contain.
 */
export function drawableVials(
  vials: Vial[],
  peptideId: string,
  nowMs: number,
  container: ContainerKind = "vial"): Vial[] {
  return vials.filter(
    (v) =>
      v.peptideId === peptideId &&
      matchesContainer(v, container) &&
      !UNAVAILABLE_STATES.includes(v.state) &&
      vialRemainingMcg(v) > 0 &&
      (!vialExpired(v, nowMs) || v.state === "reconstituted"));
}

/**
 * Which vial a dose should come out of.
 *
 * Prefers an already-open vial over breaking into a sealed one, and among
 * equals prefers whichever expires soonest, so stock gets used before it has
 * to be thrown away. Falls back to an open vial with a partial amount left
 * rather than opening a new one for the remainder.
 *
 * An open vial past its date comes next, ahead of every sealed one. This used
 * to be the other way round, with a test saying so, and the result was worse
 * than a refusal: the morning a vial crossed its beyond-use date, a dose
 * logged in one tap was drawn out of a sealed vial nobody had made up, and the
 * daily overview lost its marks, because a sealed vial has no concentration to
 * read. Reported twice, the second time by somebody holding the open vial and
 * four sealed spares, who wanted the dose to come out of the one in his hand.
 */
export function pickVialForDose(
  vials: Vial[],
  peptideId: string,
  doseMcg: number,
  nowMs: number,
  container: ContainerKind = "vial"): Vial | null {
  const candidates = drawableVials(vials, peptideId, nowMs, container);
  if (!candidates.length) return null;

  const byDeadline = (a: Vial, b: Vial) =>
    (a.budAt ?? a.expiresAt ?? Infinity) - (b.budAt ?? b.expiresAt ?? Infinity);

  const inDate = candidates.filter((v) => !vialExpired(v, nowMs));

  const open = inDate.filter((v) => v.state === "reconstituted");
  const fullEnough = open.filter((v) => vialRemainingMcg(v) >= doseMcg - 1e-6);
  if (fullEnough.length) return [...fullEnough].sort(byDeadline)[0];
  if (open.length) return [...open].sort(byDeadline)[0];

  // The freshest of them, by the date it passed: the one in the fridge door.
  const openPast = candidates.filter((v) => v.state === "reconstituted" && vialExpired(v, nowMs));
  if (openPast.length) {
    return [...openPast].sort(
      (a, b) => (b.budAt ?? b.expiresAt ?? 0) - (a.budAt ?? a.expiresAt ?? 0))[0];
  }

  const sealed = inDate.filter((v) => v.state === "sealed");
  if (sealed.length) return [...sealed].sort(byDeadline)[0];

  return [...inDate].sort(byDeadline)[0] ?? null;
}

/**
 * A pack that has been opened.
 *
 * "reconstituted" is the state every container in use has, and it has meant
 * that rather than its literal self since spray bottles: a bottle is filled,
 * not made up, and it takes the same state. A pack is opened. The name is
 * historical and the position in the sequence is what it is for, which is why
 * this returns that state rather than growing a fourth one that every filter
 * in the app would have to learn.
 *
 * No beyond-use date, unlike a vial. A BUD runs from first puncture, because
 * what starts then is a sterile solution sitting at room temperature. Nothing
 * about a foil strip changes on the day you press the first tablet out, so the
 * only date a pack has is the manufacturer's.
 */
export function openPack(v: Vial, atMs: number): Vial {
  return { ...v, state: "reconstituted", reconstitutedAt: v.reconstitutedAt ?? atMs };
}

/**
 * Take mass out of a vial.
 *
 * Never goes below empty, and marks the vial finished once it is. Returns a
 * new array; the input is untouched.
 *
 * A sealed pack is opened on the way. Asked for after a box of tablets that
 * had been dosed from all week sat at the bottom of the Stock page under
 * Sealed, which it plainly was not. A vial is deliberately left alone: it
 * becomes open by being made up, which is a step with its own data, and a
 * dose drawn from a vial that never had that step is an oddity worth leaving
 * visible rather than tidying away.
 */
export function drawFromVial(
  vials: Vial[],
  vialId: string,
  mcg: number,
  atMs = Date.now()): Vial[] {
  if (!(mcg > 0)) return vials;
  return vials.map((v) => {
    if (v.id !== vialId) return v;
    const capacity = vialCapacityMcg(v);
    const drawnMcg = Math.min(capacity, (v.drawnMcg ?? 0) + mcg);
    const emptied = drawnMcg >= capacity - 1e-6;
    const opened = matchesContainer(v, "pack") && v.state === "sealed" ? openPack(v, atMs) : v;
    return {
      ...opened,
      drawnMcg,
      state: emptied && v.state !== "discarded" ? ("finished" as VialState) : opened.state,
    };
  });
}

/**
 * Whether a vial marked empty still has something in it to go back to.
 *
 * Only for one marked empty by hand. One emptied by its doses has nothing left
 * to return to, and one thrown away was a decision about the vial rather than
 * a slip of the finger.
 */
export function canReopen(v: Vial): boolean {
  return v.state === "finished" && (v.drawnMcg ?? 0) < vialCapacityMcg(v) - 1e-6;
}

/**
 * The state a vial marked empty by mistake goes back to.
 *
 * Reported after ipamorelin was marked empty in place of the CJC beside it,
 * with no way back but deleting the record. Marking empty changes the state
 * and nothing else, so restoring the state restores the vial exactly: what was
 * drawn from it, its water and its dates were never touched. Open when it had
 * been made up or opened, the rule `returnToVial` already uses, and sealed
 * otherwise.
 */
export function reopenedState(v: Vial): VialState {
  return v.diluentMl || matchesContainer(v, "pack") ? "reconstituted" : "sealed";
}

/**
 * Put mass back, for when a logged dose is deleted.
 * Reopens a vial that had been auto-marked finished.
 */
export function returnToVial(vials: Vial[], vialId: string, mcg: number): Vial[] {
  if (!(mcg > 0)) return vials;
  return vials.map((v) => {
    if (v.id !== vialId) return v;
    const drawnMcg = Math.max(0, (v.drawnMcg ?? 0) - mcg);
    /*
     * A pack goes back to open rather than to sealed. Undoing the dose that
     * emptied it does not put the tablets back in the foil, and the row would
     * otherwise reappear under Sealed with a box that is half gone.
     */
    const state: VialState =
      v.state === "finished" && drawnMcg < vialCapacityMcg(v) - 1e-6
        ? v.diluentMl || matchesContainer(v, "pack")
          ? "reconstituted"
          : "sealed"
        : v.state;
    return { ...v, drawnMcg, state };
  });
}

/**
 * What a logged dose takes out of stock. A skipped dose, one with no vial
 * attributed, or a zero dose consumes nothing.
 */
export interface Consumption {
  vialId?: string;
  doseMcg: number;
  skipped?: boolean;
}

const consumes = (c: Consumption | null | undefined): c is Consumption =>
  !!c && !c.skipped && !!c.vialId && c.doseMcg > 0;

/**
 * Move stock from what a dose used to consume to what it consumes now.
 *
 * Editing a logged dose is the one place inventory can silently drift: change
 * the amount, the vial, or the skipped flag and the old draw has to be undone
 * before the new one is applied. Doing it in that order means an edit on the
 * same vial nets out correctly rather than double-counting.
 */
export function reconcileVials(
  vials: Vial[],
  before: Consumption | null,
  after: Consumption | null): Vial[] {
  let out = vials;
  if (consumes(before)) out = returnToVial(out, before.vialId!, before.doseMcg);
  if (consumes(after)) out = drawFromVial(out, after.vialId!, after.doseMcg);
  return out;
}

// ---------------------------------------------------------------------------
// Grouping identical vials
// ---------------------------------------------------------------------------

/** Sealed vials of one compound and strength, treated as a single line. */
export interface VialGroup {
  /** Stable across renders, and unique within a list. */
  key: string;
  peptideId: string;
  strengthMg: number;
  /**
   * Oldest first, so anything acting on "one of these" takes the vial that has
   * been waiting longest. That is the order a person reaches into a fridge in.
   */
  vials: Vial[];
  count: number;
  /** Mass left across the group. Sealed vials are whole, but drawnMcg is honoured. */
  remainingMcg: number;
  /** The soonest manufacturer expiry in the group, which is the one that bites. */
  expiresAt: number | null;
  /**
   * Summed cost of the vials that carry one, or null when they were bought in
   * more than one currency. Adding 40 dollars to 3000 rupees would be a number
   * with no meaning, and this app would rather say nothing than say that.
   */
  cost: number | null;
  currency: string | null;
  /** Vials in the group with no price recorded, so a total can be read honestly. */
  unpricedCount: number;
  /**
   * Who it came from, when every vial in the group says the same one.
   *
   * Null when they disagree or when nobody said, which are different facts and
   * the same silence: a row cannot name one supplier for two purchases, and it
   * must not pick whichever came first. For a delivery the question does not
   * arise, since a delivery comes from one place, which is why the on-order
   * list can show this and the shelf can only sometimes.
   */
  supplier: string | null;
}

/**
 * Collapse interchangeable vials into one line each.
 *
 * Only sealed vials are interchangeable. Two reconstituted vials of the same
 * compound differ in the things that decide what you do next, their
 * concentration and their beyond-use date, so folding them together would hide
 * exactly the figures the page exists to show.
 *
 * Groups come back in the order their first vial appeared, so turning the
 * setting on rearranges the list as little as possible.
 */
export function groupSealedVials(vials: Vial[]): VialGroup[] {
  return groupVials(
    vials.filter((v) => v.state === "sealed"),
    (v) => `${v.peptideId}:${v.strengthMg}`);
}

/**
 * Stock in the post, grouped by the delivery it is coming in.
 *
 * Reported as forty taps: forty vials ordered together were forty rows, each
 * with its own "It arrived", and arriving is one event that happened once.
 *
 * Keyed by the order and then by compound, so an order holding two different
 * things still reads as two lines rather than pretending they are one. In
 * practice a delivery is added one compound at a time, which is why the rule
 * this was asked for comes out as one row per thing added.
 *
 * Not behind the grouping setting, unlike the shelf. That setting is about how
 * densely somebody wants to read stock they already own, where a vial has a
 * date, a lot and a price of its own worth seeing. A row waiting in the post
 * has none of that yet: the only fact about it is how many, and showing one
 * arrival as forty is a claim about what happened rather than a way of
 * displaying it.
 */
export function groupOnOrder(vials: Vial[]): VialGroup[] {
  return groupVials(
    vials.filter((v) => v.state === "on-order"),
    (v) => `${v.orderId ?? v.id}:${v.peptideId}:${v.strengthMg}`);
}

/** The one value every row gave, or null the moment they differ or one is missing. */
function agreed(values: (string | undefined)[]): string | null {
  const first = values[0];
  if (!first) return null;
  return values.every((v) => v === first) ? first : null;
}

function groupVials(vials: Vial[], keyOf: (v: Vial) => string): VialGroup[] {
  const order: string[] = [];
  const bucket = new Map<string, Vial[]>();

  for (const v of vials) {
    const key = keyOf(v);
    if (!bucket.has(key)) {
      bucket.set(key, []);
      order.push(key);
    }
    bucket.get(key)!.push(v);
  }

  return order.map((key) => {
    const group = [...bucket.get(key)!].sort(
      (a, b) => (a.acquiredAt ?? 0) - (b.acquiredAt ?? 0) || a.id.localeCompare(b.id));

    const priced = group.filter((v) => v.cost != null);
    const currencies = new Set(priced.map((v) => v.currency ?? ""));
    const oneCurrency = currencies.size <= 1;

    const expiries = group.map((v) => v.expiresAt).filter((e): e is number => e != null);

    return {
      key,
      peptideId: group[0].peptideId,
      strengthMg: group[0].strengthMg,
      vials: group,
      count: group.length,
      remainingMcg: group.reduce((sum, v) => sum + vialRemainingMcg(v), 0),
      expiresAt: expiries.length ? Math.min(...expiries) : null,
      cost: priced.length && oneCurrency ? priced.reduce((sum, v) => sum + v.cost!, 0) : null,
      currency: priced.length && oneCurrency ? (priced[0].currency ?? null) : null,
      unpricedCount: group.length - priced.length,
      supplier: agreed(group.map((v) => v.supplier)),
    };
  });
}

export interface Stock {
  /** Mass available across every usable vial. */
  availableMcg: number;
  sealedCount: number;
  openCount: number;
  /** Whole doses left at the given dose size. */
  dosesRemaining: number;
  /** Doses left in already-open vials only. */
  dosesInOpenVials: number;
  /**
   * True when stock exists but no vial has a recorded reconstitution. Doses
   * still deplete correctly; what is missing is the concentration, without
   * which the app cannot tell you how far to draw the plunger.
   */
  needsReconstitution: boolean;
  /**
   * Doses sitting in vials that are excluded only because they are past a date.
   *
   * Zero doses with a full vial on the shelf reads as a bug from the Now page,
   * which said nothing about why. The Stock page shows the same vial with what
   * is in it and a past date badge, so the two screens disagreed with no
   * explanation on the one where the number matters.
   *
   * Counted in doses rather than in mass because the card speaks in doses
   * everywhere else, and a reader comparing "0 doses" with "2.85 mg" has been
   * handed two units and asked to do the division.
   *
   * Kept out of `dosesRemaining` deliberately. Supply days and the reorder
   * date are answers about what you can actually put in a syringe, and a vial
   * past its date is not that. This is only for saying so.
   */
  dosesExpired: number;
}

export function stockFor(
  vials: Vial[],
  peptideId: string,
  doseMcg: number,
  nowMs: number,
  container: ContainerKind = "vial"): Stock {
  const mine = vials.filter(
    (v) => v.peptideId === peptideId && matchesContainer(v, container));
  const usable = mine.filter((v) => vialUsable(v, nowMs));

  /*
   * Only the ones a date excluded. A discarded or finished vial holds nothing
   * the reader is being denied, so counting it here would explain a zero with
   * something that was never available.
   */
  const expiredMcg = mine
    .filter(
      (v) =>
        !UNAVAILABLE_STATES.includes(v.state) &&
        vialExpired(v, nowMs) &&
        vialRemainingMcg(v) > 0)
    .reduce((sum, v) => sum + vialRemainingMcg(v), 0);

  /*
   * An open vial past its date is still where the next dose comes from, so it
   * is not a reason to tell anybody to make one up. Its mass is not counted as
   * available, since the stock figures stay a statement about what is within
   * date; it is only the nudge that has to stop contradicting the picker.
   */
  const openPastDate = mine.some(
    (v) => v.state === "reconstituted" && vialExpired(v, nowMs) && vialRemainingMcg(v) > 0);

  let availableMcg = 0;
  let openMcg = 0;
  let sealedCount = 0;
  let openCount = 0;

  for (const v of usable) {
    const remaining = vialRemainingMcg(v);
    availableMcg += remaining;
    if (v.state === "reconstituted") {
      openMcg += remaining;
      openCount++;
    } else if (v.state === "sealed") {
      sealedCount++;
    }
  }

  const per = (mcg: number) => (doseMcg > 0 ? Math.floor(mcg / doseMcg) : 0);

  return {
    availableMcg,
    sealedCount,
    openCount,
    dosesRemaining: per(availableMcg),
    dosesInOpenVials: per(openMcg),
    /*
     * Only ever true of a vial. A pack and a spray bottle have nothing to make
     * up, so telling their owner to reach for the water would be advice about
     * a container they are not holding.
     */
    needsReconstitution:
      container === "vial" && openCount === 0 && sealedCount > 0 && !openPastDate,
    dosesExpired: per(expiredMcg),
  };
}

/** Days of supply left, given how often the protocol doses. */
/**
 * The barrel reading for a dose, taken from the vial it would come out of.
 *
 * A dose in micrograms is the honest unit and the useless one at the moment of
 * injecting: nobody measures micrograms, they count marks. The number depends
 * on the concentration, so it can only be answered for a vial that has actually
 * been made up, and the same 250 mcg is 25 marks or 12.5 depending on how much
 * water went in.
 *
 * Null rather than a guess when there is no open vial, or when the vial that is
 * open was never recorded as reconstituted. A made-up number here would be read
 * standing over a syringe.
 */
export function marksForDose(
  vials: Vial[],
  peptideId: string,
  doseMcg: number,
  scale: SyringeScale,
  nowMs: number): number | null {
  // Vials only, and not by omission. Marks are a reading off a barrel, and a
  // nasal dose never meets one, so a spray bottle must not be able to answer
  // this question even when it is the only stock of that compound on the shelf.
  //
  // The vial the dose would come out of, and nothing else. This briefly had a
  // fallback of its own for vials past their date, which only ran when nothing
  // at all was drawable, and so never ran for anybody with a sealed spare in
  // the fridge. The picker now answers that case, and two rules for one
  // question is how the first one went wrong.
  return marksFromVial(pickVialForDose(vials, peptideId, doseMcg, nowMs, "vial"), doseMcg, scale);
}

/**
 * The same reading, for a vial already in hand.
 *
 * Separate because two callers know exactly which vial they mean: a row on the
 * Stock page is about one vial, and a dose being logged has already been
 * attributed to one. Neither should go back through the picker and risk being
 * told about a different vial than the one on screen.
 */
export function marksFromVial(
  vial: Vial | null | undefined,
  doseMcg: number,
  scale: SyringeScale): number | null {
  if (!vial || vial.state !== "reconstituted") return null;

  const conc = vialConcentration(vial);
  if (!Number.isFinite(conc) || conc <= 0) return null;

  const units = unitsFromDose(doseMcg, conc, scale);
  return units > 0 ? units : null;
}

export function daysOfSupply(stock: Stock, dosesPerWeek: number) {
  if (dosesPerWeek <= 0) return null;
  return (stock.dosesRemaining / dosesPerWeek) * 7;
}

/**
 * Days of supply left, by spending the stock against the actual plan.
 *
 * `daysOfSupply` multiplies today's dose and today's frequency out to the
 * horizon, which is right for a protocol that never changes and wrong for one
 * that does. On a plan that steps from 1 mg to 2 mg, holding today's figures
 * constant overstates the runway by the better part of a factor of two, and
 * "126 days left" on a stock that covers seventy is the kind of wrong that gets
 * noticed at the wrong moment.
 *
 * So this walks the scheduled doses forward, subtracting each one at the dose
 * that will actually be drawn, and reports when the stock runs out.
 *
 * Returns null when nothing is scheduled, matching `daysOfSupply` for an
 * as-needed protocol, and caps at `horizonDays` rather than looping to the end
 * of time on a stock that outlives the question.
 */
export function daysOfSupplyForProtocol(
  stock: Stock,
  protocol: Protocol,
  nowMs: number,
  horizonDays = 730): number | null {
  const horizonMs = nowMs + horizonDays * 86_400_000;
  const times = protocolDoseTimesBetween(protocol, nowMs, horizonMs);
  if (!times.length) return null;

  let left = stock.availableMcg;
  for (const at of times) {
    const dose = scheduledDoseMcg(protocol, at);
    if (dose <= 0) continue;
    if (left < dose) return (at - nowMs) / 86_400_000;
    left -= dose;
  }

  return horizonDays;
}

/**
 * When the stock runs out, and whether that is a question worth answering.
 *
 * `daysOfSupplyForProtocol` returns a number, and a number cannot say which of
 * three quite different situations produced it. Nothing is scheduled, so there
 * is no burn rate and no answer. Or there is enough stock that the walk hit its
 * horizon, in which case the figure is the horizon rather than a prediction. Or
 * there is a real answer. A caller that cannot tell those apart ends up
 * printing "runs out in 2 years" for a stock that runs out in ten.
 */
export type SupplyOutlook =
  /** The stock is spent on this date. */
  | { kind: "runs-out"; at: number }
  /** More stock than the walk looked ahead. No date, and none needed. */
  | { kind: "beyond-horizon" }
  /** No schedule to spend it against, or no stock at all. */
  | { kind: "unknown" };

/**
 * The same walk, reported as a date.
 *
 * A date rather than a duration on purpose. "Lasts 40 days" invites the reader
 * to work out whether that covers the rest of the plan, and the answer changes
 * every morning. A date is the same fact tomorrow, and is what someone deciding
 * when to reorder actually wants.
 *
 * The horizon is deliberately shorter than the one used for the running total
 * on the Today screen. A date two years out is arithmetic, not information.
 */
export function supplyOutlook(
  stock: Stock,
  protocol: Protocol,
  nowMs: number,
  horizonDays = 365): SupplyOutlook {
  if (stock.availableMcg <= 0) return { kind: "unknown" };

  const days = daysOfSupplyForProtocol(stock, protocol, nowMs, horizonDays);
  if (days == null) return { kind: "unknown" };
  if (days >= horizonDays) return { kind: "beyond-horizon" };

  // Recovering the instant from the day count is exact: the walk produced it by
  // dividing that same difference.
  return { kind: "runs-out", at: nowMs + days * DAY_MS };
}

/**
 * The diluent basis after adding more solvent to a vial that is already open.
 *
 * People reconstitute too concentrated and find out at the injection site. The
 * fix in the room is to draw up more bacteriostatic water and add it, and the
 * app has to be able to record that or every figure it shows afterwards is
 * wrong: concentration, syringe units, millilitres left.
 *
 * The arithmetic is not "add it to the original diluent". Concentration here is
 * derived as label strength over total diluent, which is only true for an
 * untouched vial. On a part-used one the honest figure is the mass still in the
 * vial over the volume still in the vial:
 *
 *     new concentration = remaining mcg / (remaining mL + added mL)
 *
 * For a 50 mg vial at 20 mg/mL with 46 mg left, adding 0.5 mL gives 16.43
 * mg/mL, not the 16.67 that dividing the label by the new total would suggest.
 * The gap widens as the vial empties: with 10 mg left the naive figure is out
 * by two thirds, and the app would be telling someone to draw the wrong number
 * of units.
 *
 * Rather than add a field and teach every reader about it, this returns the
 * `diluentMl` that makes the existing formula produce the right answer. Mass is
 * untouched, `vialRemainingMl` comes out as the real new volume, and nothing
 * downstream needs to know a top up happened. The cost is that `diluentMl`
 * stops being "how much water went in first" and becomes the basis the
 * concentration is derived from, which is what it was always used as.
 *
 * Null when there is nothing sensible to compute: an unopened vial has no
 * concentration, and an empty one has no mass to spread over the new volume.
 */
export function diluentAfterTopUp(
  v: Pick<Vial, "strengthMg" | "diluentMl" | "drawnMcg">,
  addedMl: number): number | null {
  if (!Number.isFinite(addedMl) || addedMl <= 0) return null;

  const remainingMcg = vialRemainingMcg(v);
  if (!(remainingMcg > 0)) return null;

  const remainingMl = vialRemainingMl(v);
  if (!(remainingMl > 0)) return null;

  return vialCapacityMcg(v) * ((remainingMl + addedMl) / remainingMcg);
}
