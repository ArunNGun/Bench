import { describe, expect, it } from "vitest";
import {
  daysOfSupply,
  daysOfSupplyForProtocol,
  diluentAfterTopUp,
  drawableVials,
  marksForDose,
  matchesContainer,
  drawFromVial,
  groupOnOrder,
  groupSealedVials,
  supplyOutlook,
  containerForDose,
  openPack,
  pickVialForDose,
  reconcileVials,
  returnToVial,
  canReopen,
  reopenedState,
  stockFor,
  vialCapacityMcg,
  vialConcentration,
  vialExpired,
  vialFractionRemaining,
  vialRemainingMcg,
  vialRemainingMl,
  vialUsable,
} from "./inventory";
import { totalSpend } from "./cost";
import type { Protocol, ProtocolPhase, Vial } from "../types";

const NOW = Date.UTC(2026, 6, 29, 12, 0, 0);
const DAY = 86_400_000;

const vial = (over: Partial<Vial> & { id: string }): Vial => ({
  profileId: "me",
  peptideId: "klow",
  strengthMg: 80,
  state: "sealed", ...over,
});

describe("vial mass arithmetic", () => {
  it("reads capacity from the label strength", () => {
    expect(vialCapacityMcg({ strengthMg: 80 })).toBe(80_000);
    expect(vialCapacityMcg({ strengthMg: 2.5 })).toBe(2500);
  });

  it("treats an untouched vial as completely full", () => {
    const v = vial({ id: "a" });
    expect(vialRemainingMcg(v)).toBe(80_000);
    expect(vialFractionRemaining(v)).toBe(1);
  });

  it("subtracts what has been drawn", () => {
    const v = vial({ id: "a", drawnMcg: 20_000 });
    expect(vialRemainingMcg(v)).toBe(60_000);
    expect(vialFractionRemaining(v)).toBeCloseTo(0.75, 12);
  });

  it("never reports a negative remainder", () => {
    expect(vialRemainingMcg(vial({ id: "a", drawnMcg: 999_999 }))).toBe(0);
    expect(vialFractionRemaining(vial({ id: "a", drawnMcg: 999_999 }))).toBe(0);
  });

  it("derives volume only once reconstituted", () => {
    expect(vialRemainingMl(vial({ id: "a" }))).toBe(0);
    const open = vial({ id: "a", state: "reconstituted", diluentMl: 4, drawnMcg: 20_000 });
    expect(vialConcentration(open)).toBe(20_000);
    expect(vialRemainingMl(open)).toBeCloseTo(3, 12);
  });
});

describe("vialUsable", () => {
  it("accepts a sealed vial with nothing drawn", () => {
    expect(vialUsable(vial({ id: "a" }), NOW)).toBe(true);
  });

  it("rejects finished and discarded vials", () => {
    expect(vialUsable(vial({ id: "a", state: "finished" }), NOW)).toBe(false);
    expect(vialUsable(vial({ id: "a", state: "discarded" }), NOW)).toBe(false);
  });

  it("rejects an empty vial even if still marked open", () => {
    expect(vialUsable(vial({ id: "a", state: "reconstituted", drawnMcg: 80_000 }), NOW)).toBe(false);
  });

  it("rejects a vial past its beyond-use date", () => {
    const v = vial({ id: "a", state: "reconstituted", diluentMl: 4, budAt: NOW - DAY });
    expect(vialExpired(v, NOW)).toBe(true);
    expect(vialUsable(v, NOW)).toBe(false);
  });

  it("rejects a sealed vial past the manufacturer date", () => {
    expect(vialUsable(vial({ id: "a", expiresAt: NOW - DAY }), NOW)).toBe(false);
  });
});

describe("pickVialForDose", () => {
  it("returns nothing when there is no stock", () => {
    expect(pickVialForDose([], "klow", 4000, NOW)).toBeNull();
  });

  it("ignores vials for a different peptide", () => {
    const v = [vial({ id: "a", peptideId: "bpc-157" })];
    expect(pickVialForDose(v, "klow", 4000, NOW)).toBeNull();
  });

  it("prefers an open vial over breaking into a sealed one", () => {
    const vials = [
      vial({ id: "sealed" }),
      vial({ id: "open", state: "reconstituted", diluentMl: 4, budAt: NOW + 20 * DAY }),
    ];
    expect(pickVialForDose(vials, "klow", 4000, NOW)?.id).toBe("open");
  });

  it("falls back to a sealed vial when nothing is open", () => {
    expect(pickVialForDose([vial({ id: "sealed" })], "klow", 4000, NOW)?.id).toBe("sealed");
  });

  it("uses the open vial that expires soonest", () => {
    const vials = [
      vial({ id: "later", state: "reconstituted", diluentMl: 4, budAt: NOW + 20 * DAY }),
      vial({ id: "sooner", state: "reconstituted", diluentMl: 4, budAt: NOW + 3 * DAY }),
    ];
    expect(pickVialForDose(vials, "klow", 4000, NOW)?.id).toBe("sooner");
  });

  it("prefers an open vial that can cover the whole dose", () => {
    const vials = [
      // Expires sooner but only has 1 mg left.
      vial({ id: "nearly-empty", state: "reconstituted", diluentMl: 4, drawnMcg: 79_000, budAt: NOW + 2 * DAY }),
      vial({ id: "full", state: "reconstituted", diluentMl: 4, budAt: NOW + 10 * DAY }),
    ];
    expect(pickVialForDose(vials, "klow", 4000, NOW)?.id).toBe("full");
  });

  it("uses up a partial vial rather than opening a new one when nothing else is open", () => {
    const vials = [
      vial({ id: "nearly-empty", state: "reconstituted", diluentMl: 4, drawnMcg: 79_000 }),
      vial({ id: "sealed" }),
    ];
    expect(pickVialForDose(vials, "klow", 4000, NOW)?.id).toBe("nearly-empty");
  });

  /*
   * Reversed, deliberately. This test used to say the opposite: skip an open
   * vial past its date and reach for a sealed one. The result was a dose logged
   * in one tap being drawn out of a vial nobody had made up, and the daily
   * overview losing its marks, the morning the open vial crossed its date.
   * Reported by somebody holding that open vial and four sealed spares, who
   * wanted the dose to come out of the one in his hand.
   */
  it("keeps drawing from an open vial past its date rather than breaking into a sealed one", () => {
    const vials = [
      vial({ id: "expired", state: "reconstituted", diluentMl: 4, budAt: NOW - DAY }),
      vial({ id: "sealed" }),
    ];
    expect(pickVialForDose(vials, "klow", 4000, NOW)?.id).toBe("expired");
  });

  it("still prefers an open vial within its date", () => {
    const vials = [
      vial({ id: "expired", state: "reconstituted", diluentMl: 4, budAt: NOW - DAY }),
      vial({ id: "fine", state: "reconstituted", diluentMl: 4, budAt: NOW + 10 * DAY }),
    ];
    expect(pickVialForDose(vials, "klow", 4000, NOW)?.id).toBe("fine");
  });

  it("takes the freshest of two open vials past their date", () => {
    const vials = [
      vial({ id: "old", state: "reconstituted", diluentMl: 4, budAt: NOW - 30 * DAY }),
      vial({ id: "recent", state: "reconstituted", diluentMl: 4, budAt: NOW - DAY }),
    ];
    expect(pickVialForDose(vials, "klow", 4000, NOW)?.id).toBe("recent");
  });

  /* Nobody is midway through it, and breaking into one is not the app's call. */
  it("never draws from a sealed vial past the manufacturer's date", () => {
    const vials = [vial({ id: "stale", expiresAt: NOW - DAY })];
    expect(pickVialForDose(vials, "klow", 4000, NOW)).toBeNull();
  });

  it("does not draw from an open vial past its date with nothing left", () => {
    const vials = [
      vial({ id: "drained", state: "reconstituted", diluentMl: 4, budAt: NOW - DAY, drawnMcg: 80_000 }),
      vial({ id: "sealed" }),
    ];
    expect(pickVialForDose(vials, "klow", 4000, NOW)?.id).toBe("sealed");
  });
});

/*
 * The case that broke #143, exactly as it was found: Retatrutide, one open
 * 10 mg vial made up in 2 mL with 5.5 mg left, its beyond-use date two hours
 * gone, and four sealed vials in the fridge. The earlier fix only looked past
 * the date when nothing at all was drawable, and four sealed vials were.
 */
describe("an open vial past its date, with sealed spares beside it", () => {
  const open = vial({
    id: "open",
    peptideId: "retatrutide",
    strengthMg: 10,
    state: "reconstituted",
    diluentMl: 2,
    drawnMcg: 4500,
    budAt: NOW - 2 * 3_600_000,
  });
  const spares = ["a", "b", "c", "d"].map((id) =>
    vial({ id, peptideId: "retatrutide", strengthMg: 10 }));

  it("is where the dose comes from", () => {
    expect(pickVialForDose([...spares, open], "retatrutide", 1500, NOW)?.id).toBe("open");
  });

  it("gives the overview its marks", () => {
    // 10 mg in 2 mL is 5000 mcg/mL, so 1.5 mg is 0.3 mL: 30 marks on U-100.
    expect(marksForDose([...spares, open], "retatrutide", 1500, "U100", NOW)).toBeCloseTo(30, 9);
  });

  it("is offered in the log form, beside the spares", () => {
    const ids = drawableVials([...spares, open], "retatrutide", NOW).map((v) => v.id);
    expect(ids).toContain("open");
    expect(ids).toHaveLength(5);
  });

  /* Something will draw, so nobody should be told to make a vial up. */
  it("does not ask for a vial to be reconstituted", () => {
    expect(stockFor([...spares, open], "retatrutide", 1500, NOW).needsReconstitution).toBe(false);
  });

  /* The stock figures stay a statement about what is within date. */
  it("is not counted as stock within date", () => {
    const s = stockFor([...spares, open], "retatrutide", 1500, NOW);
    expect(s.availableMcg).toBe(40_000);
    expect(s.dosesExpired).toBe(3);
  });
});


describe("drawFromVial", () => {
  it("subtracts the dose mass", () => {
    const out = drawFromVial([vial({ id: "a" })], "a", 4000);
    expect(out[0].drawnMcg).toBe(4000);
    expect(vialRemainingMcg(out[0])).toBe(76_000);
  });

  it("accumulates across repeated draws", () => {
    let vials = [vial({ id: "a" })];
    for (let i = 0; i < 4; i++) vials = drawFromVial(vials, "a", 4000);
    expect(vials[0].drawnMcg).toBe(16_000);
    expect(vialRemainingMcg(vials[0])).toBe(64_000);
  });

  it("marks the vial finished once it is empty", () => {
    const out = drawFromVial([vial({ id: "a", strengthMg: 10, drawnMcg: 9500 })], "a", 500);
    expect(out[0].state).toBe("finished");
    expect(vialRemainingMcg(out[0])).toBe(0);
  });

  it("never draws past empty", () => {
    const out = drawFromVial([vial({ id: "a", strengthMg: 10 })], "a", 999_999);
    expect(out[0].drawnMcg).toBe(10_000);
    expect(vialRemainingMcg(out[0])).toBe(0);
  });

  it("leaves other vials alone and does not mutate the input", () => {
    const input = [vial({ id: "a" }), vial({ id: "b" })];
    const out = drawFromVial(input, "a", 4000);
    expect(out[1].drawnMcg).toBeUndefined();
    expect(input[0].drawnMcg).toBeUndefined();
  });

  it("ignores a zero or negative draw", () => {
    const input = [vial({ id: "a" })];
    expect(drawFromVial(input, "a", 0)).toBe(input);
  });
});

describe("returnToVial", () => {
  it("puts the mass back", () => {
    const out = returnToVial([vial({ id: "a", drawnMcg: 8000 })], "a", 4000);
    expect(out[0].drawnMcg).toBe(4000);
  });

  it("reopens a vial that had been auto-finished", () => {
    const out = returnToVial(
      [vial({ id: "a", strengthMg: 10, drawnMcg: 10_000, state: "finished", diluentMl: 2 })],
      "a",
      500);
    expect(out[0].state).toBe("reconstituted");
  });

  it("reopens an unreconstituted vial as sealed", () => {
    const out = returnToVial(
      [vial({ id: "a", strengthMg: 10, drawnMcg: 10_000, state: "finished" })],
      "a",
      500);
    expect(out[0].state).toBe("sealed");
  });

  it("never goes below zero drawn", () => {
    const out = returnToVial([vial({ id: "a", drawnMcg: 1000 })], "a", 9999);
    expect(out[0].drawnMcg).toBe(0);
  });

  it("round-trips a draw exactly", () => {
    const start = [vial({ id: "a", strengthMg: 10, state: "reconstituted", diluentMl: 2 })];
    const after = returnToVial(drawFromVial(start, "a", 2500), "a", 2500);
    expect(after[0].drawnMcg).toBe(0);
    expect(after[0].state).toBe("reconstituted");
  });
});

describe("stockFor", () => {
  it("is empty when nothing is held", () => {
    const s = stockFor([], "klow", 4000, NOW);
    expect(s.dosesRemaining).toBe(0);
    expect(s.needsReconstitution).toBe(false);
  });

  it("counts sealed vials at full strength", () => {
    // The reported case: two sealed 80 mg vials at a 4 mg dose.
    const vials = [vial({ id: "a" }), vial({ id: "b" })];
    const s = stockFor(vials, "klow", 4000, NOW);
    expect(s.availableMcg).toBe(160_000);
    expect(s.dosesRemaining).toBe(40);
    expect(s.sealedCount).toBe(2);
    expect(s.needsReconstitution).toBe(true);
  });

  it("drops by one dose for every dose drawn, the bug that was reported", () => {
    let vials: Vial[] = [vial({ id: "a" }), vial({ id: "b" })];
    expect(stockFor(vials, "klow", 4000, NOW).dosesRemaining).toBe(40);

    for (let i = 0; i < 4; i++) {
      const target = pickVialForDose(vials, "klow", 4000, NOW)!;
      vials = drawFromVial(vials, target.id, 4000);
    }

    expect(stockFor(vials, "klow", 4000, NOW).dosesRemaining).toBe(36);
  });

  it("empties one vial then moves on to the next", () => {
    let vials: Vial[] = [
      vial({ id: "a", strengthMg: 10, state: "reconstituted", diluentMl: 2 }),
      vial({ id: "b", strengthMg: 10 }),
    ];
    // Ten 1 mg doses exactly empties the open vial.
    for (let i = 0; i < 10; i++) {
      const target = pickVialForDose(vials, "klow", 1000, NOW)!;
      vials = drawFromVial(vials, target.id, 1000);
    }
    expect(vials.find((v) => v.id === "a")!.state).toBe("finished");
    expect(stockFor(vials, "klow", 1000, NOW).dosesRemaining).toBe(10);

    // The next dose has to come from the sealed one.
    expect(pickVialForDose(vials, "klow", 1000, NOW)!.id).toBe("b");
  });

  it("separates what is open from what is still sealed", () => {
    const vials = [
      vial({ id: "open", state: "reconstituted", diluentMl: 4, drawnMcg: 40_000 }),
      vial({ id: "sealed" }),
    ];
    const s = stockFor(vials, "klow", 4000, NOW);
    expect(s.dosesInOpenVials).toBe(10);
    expect(s.dosesRemaining).toBe(30);
    expect(s.needsReconstitution).toBe(false);
  });

  it("excludes expired and finished vials from the count", () => {
    const vials = [
      vial({ id: "good" }),
      vial({ id: "expired", state: "reconstituted", diluentMl: 4, budAt: NOW - DAY }),
      vial({ id: "done", state: "finished" }),
    ];
    expect(stockFor(vials, "klow", 4000, NOW).dosesRemaining).toBe(20);
  });

  it("rounds down to whole doses", () => {
    const vials = [vial({ id: "a", strengthMg: 10 })];
    expect(stockFor(vials, "klow", 3000, NOW).dosesRemaining).toBe(3);
  });

  it("returns zero doses rather than dividing by zero", () => {
    expect(stockFor([vial({ id: "a" })], "klow", 0, NOW).dosesRemaining).toBe(0);
  });
});

describe("marksForDose", () => {
  // 5 mg in 2 mL is 2500 mcg/mL, so 250 mcg is 0.1 mL, which is 10 marks on a
  // U-100 barrel and 4 on a U-40 one.
  const open = vial({
    id: "open",
    peptideId: "bpc-157",
    strengthMg: 5,
    state: "reconstituted",
    diluentMl: 2,
  });

  it("converts the dose at the open vial's concentration", () => {
    expect(marksForDose([open], "bpc-157", 250, "U100", NOW)).toBeCloseTo(10, 9);
    expect(marksForDose([open], "bpc-157", 250, "U40", NOW)).toBeCloseTo(4, 9);
  });

  it("says nothing when the only vial is still sealed", () => {
    const sealed = vial({ id: "sealed", peptideId: "bpc-157", strengthMg: 5 });
    expect(marksForDose([sealed], "bpc-157", 250, "U100", NOW)).toBeNull();
  });

  it("says nothing when there is no vial of that compound at all", () => {
    expect(marksForDose([open], "kpv", 250, "U100", NOW)).toBeNull();
    expect(marksForDose([], "bpc-157", 250, "U100", NOW)).toBeNull();
  });

  it("says nothing for a vial opened without recording the water", () => {
    const noWater = vial({ id: "x", peptideId: "bpc-157", strengthMg: 5, state: "reconstituted" });
    expect(marksForDose([noWater], "bpc-157", 250, "U100", NOW)).toBeNull();
  });

  it("follows the vial the app would actually draw from", () => {
    // Two open vials, made up differently. The one expiring soonest is the one
    // a dose comes out of, so it is the one the marks have to describe.
    const soon = vial({
      id: "soon",
      peptideId: "bpc-157",
      strengthMg: 5,
      state: "reconstituted",
      diluentMl: 1,
      budAt: NOW + 2 * DAY,
    });
    const later = { ...open, budAt: NOW + 20 * DAY };
    expect(marksForDose([later, soon], "bpc-157", 250, "U100", NOW)).toBeCloseTo(5, 9);
  });

  /*
   * Reported as marks disappearing from the daily overview the day a vial went
   * past its beyond-use date, while the Stock page went on showing them,
   * because a row reads its own vial rather than asking the picker.
   *
   * Reading and drawing are different questions. The picker answers the
   * drawing one and refuses a vial past its date, which is right. Marks decide
   * nothing: they follow from the concentration, and a date does not change a
   * concentration.
   */
  it("still reads a vial that is past its date", () => {
    const expired = { ...open, budAt: NOW - DAY };
    expect(marksForDose([expired], "bpc-157", 250, "U100", NOW)).toBeCloseTo(10, 9);
  });

  it("prefers one that is not, when there is one", () => {
    const expired = {
      ...open,
      id: "expired",
      diluentMl: 1,
      budAt: NOW - DAY,
    };
    const fine = { ...open, budAt: NOW + 20 * DAY };
    // 2 mL rather than 1, so the two give different readings for one dose.
    expect(marksForDose([expired, fine], "bpc-157", 250, "U100", NOW)).toBeCloseTo(10, 9);
  });

  /* The freshest of the expired ones, which is the one in the fridge door. */
  it("reads the one that passed most recently", () => {
    const old = { ...open, id: "old", diluentMl: 1, budAt: NOW - 40 * DAY };
    const recent = { ...open, id: "recent", diluentMl: 2, budAt: NOW - DAY };
    expect(marksForDose([old, recent], "bpc-157", 250, "U100", NOW)).toBeCloseTo(10, 9);
  });

  it("still says nothing for an expired vial with nothing left in it", () => {
    const drained = { ...open, budAt: NOW - DAY, drawnMcg: 5000 };
    expect(marksForDose([drained], "bpc-157", 250, "U100", NOW)).toBeNull();
  });

  /* A date does not resurrect a vial that was finished or thrown away. */
  it("still says nothing for a vial that is gone", () => {
    const binned = { ...open, budAt: NOW - DAY, state: "discarded" as const };
    expect(marksForDose([binned], "bpc-157", 250, "U100", NOW)).toBeNull();
  });
});

describe("daysOfSupply", () => {
  it("converts doses into days at the protocol's rate", () => {
    const s = stockFor([vial({ id: "a", strengthMg: 80 })], "klow", 4000, NOW);
    expect(s.dosesRemaining).toBe(20);
    expect(daysOfSupply(s, 7)).toBeCloseTo(20, 10);
    expect(daysOfSupply(s, 1)).toBeCloseTo(140, 10);
  });

  it("has no answer for an as-needed protocol", () => {
    expect(daysOfSupply(stockFor([], "klow", 4000, NOW), 0)).toBeNull();
  });
});

describe("reconcileVials, editing a logged dose", () => {
  const open = (id: string, drawnMcg = 0) =>
    vial({ id, strengthMg: 10, state: "reconstituted", diluentMl: 2, drawnMcg });

  it("leaves stock alone when nothing about the consumption changed", () => {
    const v = [open("a", 2000)];
    const same = { vialId: "a", doseMcg: 500 };
    expect(reconcileVials(v, same, same)[0].drawnMcg).toBe(2000);
  });

  it("applies the difference when the dose is increased", () => {
    const v = [open("a", 2000)];
    const out = reconcileVials(v, { vialId: "a", doseMcg: 500 }, { vialId: "a", doseMcg: 750 });
    expect(out[0].drawnMcg).toBe(2250);
  });

  it("applies the difference when the dose is reduced", () => {
    const v = [open("a", 2000)];
    const out = reconcileVials(v, { vialId: "a", doseMcg: 500 }, { vialId: "a", doseMcg: 250 });
    expect(out[0].drawnMcg).toBe(1750);
  });

  it("moves the draw when the vial is changed", () => {
    const v = [open("a", 2000), open("b", 1000)];
    const out = reconcileVials(v, { vialId: "a", doseMcg: 500 }, { vialId: "b", doseMcg: 500 });
    expect(out.find((x) => x.id === "a")!.drawnMcg).toBe(1500);
    expect(out.find((x) => x.id === "b")!.drawnMcg).toBe(1500);
  });

  it("gives the mass back when a dose is marked skipped", () => {
    const v = [open("a", 2000)];
    const out = reconcileVials(
      v,
      { vialId: "a", doseMcg: 500 },
      { vialId: "a", doseMcg: 500, skipped: true });
    expect(out[0].drawnMcg).toBe(1500);
  });

  it("takes the mass back out when a skip is undone", () => {
    const v = [open("a", 1500)];
    const out = reconcileVials(
      v,
      { vialId: "a", doseMcg: 500, skipped: true },
      { vialId: "a", doseMcg: 500 });
    expect(out[0].drawnMcg).toBe(2000);
  });

  it("releases the vial when attribution is removed", () => {
    const v = [open("a", 2000)];
    const out = reconcileVials(v, { vialId: "a", doseMcg: 500 }, { doseMcg: 500 });
    expect(out[0].drawnMcg).toBe(1500);
  });

  it("claims a vial when attribution is added", () => {
    const v = [open("a", 2000)];
    const out = reconcileVials(v, { doseMcg: 500 }, { vialId: "a", doseMcg: 500 });
    expect(out[0].drawnMcg).toBe(2500);
  });

  it("handles creation and deletion as one-sided reconciliations", () => {
    const v = [open("a", 2000)];
    expect(reconcileVials(v, null, { vialId: "a", doseMcg: 500 })[0].drawnMcg).toBe(2500);
    expect(reconcileVials(v, { vialId: "a", doseMcg: 500 }, null)[0].drawnMcg).toBe(1500);
  });

  it("reopens a vial that an edit takes back below empty", () => {
    const v = [vial({ id: "a", strengthMg: 10, state: "finished", diluentMl: 2, drawnMcg: 10_000 })];
    const out = reconcileVials(v, { vialId: "a", doseMcg: 2000 }, { vialId: "a", doseMcg: 500 });
    expect(out[0].drawnMcg).toBe(8500);
    expect(out[0].state).toBe("reconstituted");
  });

  it("finishes a vial that an edit empties", () => {
    const v = [open("a", 9000)];
    const out = reconcileVials(v, { vialId: "a", doseMcg: 500 }, { vialId: "a", doseMcg: 1500 });
    expect(out[0].drawnMcg).toBe(10_000);
    expect(out[0].state).toBe("finished");
  });

  it("never lets an edit push a vial below zero", () => {
    const v = [open("a", 100)];
    const out = reconcileVials(v, { vialId: "a", doseMcg: 9999 }, null);
    expect(out[0].drawnMcg).toBe(0);
  });

  it("round-trips: an edit and its reverse restore the original", () => {
    const start = [open("a", 3000), open("b", 500)];
    const edited = reconcileVials(start, { vialId: "a", doseMcg: 500 }, { vialId: "b", doseMcg: 750 });
    const back = reconcileVials(edited, { vialId: "b", doseMcg: 750 }, { vialId: "a", doseMcg: 500 });
    expect(back.find((x) => x.id === "a")!.drawnMcg).toBe(3000);
    expect(back.find((x) => x.id === "b")!.drawnMcg).toBe(500);
  });

  it("keeps total stock conserved when a dose moves between vials", () => {
    const start = [open("a", 2000), open("b", 1000)];
    const total = (vs: typeof start) => vs.reduce((s, v) => s + vialRemainingMcg(v), 0);
    const before = total(start);
    const out = reconcileVials(start, { vialId: "a", doseMcg: 500 }, { vialId: "b", doseMcg: 500 });
    expect(total(out)).toBe(before);
  });
});

describe("daysOfSupplyForProtocol", () => {
  /** A Monday, so weekly dosing lands on the same weekday throughout. */
  const start = new Date(2026, 0, 5, 9, 0, 0, 0).getTime();

  const protocol = (over: Partial<Protocol> = {}): Protocol => ({
    id: "p1",
    profileId: "me",
    peptideId: "klow",
    name: "Test",
    active: true,
    startedAt: start,
    doseMcg: 1000,
    route: "subcutaneous",
    schedule: { kind: "interval-days", intervalDays: 7, timeOfDay: "09:00" },
    titrationAutoAdvance: false, ...over,
  });

  /** Stock is the only field the calculation reads. */
  const stockOf = (availableMcg: number) => ({
    availableMcg,
    sealedCount: 1,
    openCount: 0,
    dosesRemaining: 0,
    dosesInOpenVials: 0,
    needsReconstitution: false,
    dosesExpired: 0,
  });

  it("agrees with the flat calculation when the dose never changes", () => {
    // 10 weekly doses of 1000 mcg, so the eleventh is the one that cannot be
    // paid for, 70 days out.
    //
    // Rounded, because the answer is a count of elapsed hours and a window that
    // crosses a daylight-saving change contains one fewer of them. In
    // America/New_York this lands on 69.96 rather than 70. Doses hold their
    // wall-clock time, which is the behaviour wanted, and a "days left" figure
    // shown as "about 70 d" has no use for the hour either way.
    const days = daysOfSupplyForProtocol(stockOf(10_000), protocol(), start);
    expect(Math.round(days!)).toBe(70);
  });

  it("spends the stock faster once the plan steps up", () => {
    const ladder: ProtocolPhase[] = [
      { step: 1, doseMcg: 1000, weeks: 4 },
      { step: 2, doseMcg: 2000, weeks: 4 },
    ];
    // 4 doses at 1 mg is 4000, leaving 6000 for 2 mg doses, which is 3 of them.
    // The seventh dose falls at day 49 and cannot be paid for.
    const days = daysOfSupplyForProtocol(stockOf(10_000), protocol({ phases: ladder }), start);
    expect(Math.round(days!)).toBe(49);
  });

  it("is shorter than the flat figure for a rising plan, which is the point", () => {
    const ladder: ProtocolPhase[] = [
      { step: 1, doseMcg: 1000, weeks: 4 },
      { step: 2, doseMcg: 2000, weeks: 4 },
    ];
    const flat = daysOfSupplyForProtocol(stockOf(10_000), protocol(), start)!;
    const stepped = daysOfSupplyForProtocol(stockOf(10_000), protocol({ phases: ladder }), start)!;
    expect(stepped).toBeLessThan(flat);
  });

  it("has no answer for an as-needed protocol", () => {
    const p = protocol({ schedule: { kind: "as-needed" } });
    expect(daysOfSupplyForProtocol(stockOf(10_000), p, start)).toBeNull();
  });

  it("runs out immediately when nothing is left", () => {
    expect(daysOfSupplyForProtocol(stockOf(0), protocol(), start)).toBeCloseTo(0, 5);
  });

  it("caps rather than walking to the end of time on a deep stock", () => {
    expect(daysOfSupplyForProtocol(stockOf(10_000_000), protocol(), start, 365)).toBe(365);
  });
});

describe("supplyOutlook", () => {
  /** A Monday, so weekly dosing lands on the same weekday throughout. */
  const start = new Date(2026, 0, 5, 9, 0, 0, 0).getTime();

  const protocol = (over: Partial<Protocol> = {}): Protocol => ({
    id: "p1",
    profileId: "me",
    peptideId: "klow",
    name: "Test",
    active: true,
    startedAt: start,
    doseMcg: 1000,
    route: "subcutaneous",
    schedule: { kind: "interval-days", intervalDays: 7, timeOfDay: "09:00" },
    titrationAutoAdvance: false, ...over,
  });

  const stockOf = (availableMcg: number) => ({
    availableMcg,
    sealedCount: 1,
    openCount: 0,
    dosesRemaining: 0,
    dosesInOpenVials: 0,
    needsReconstitution: false,
    dosesExpired: 0,
  });

  it("gives the date the stock is spent", () => {
    // The same ten weekly doses as above, so the answer is the same instant the
    // day count describes, seventy days out.
    const out = supplyOutlook(stockOf(10_000), protocol(), start);
    expect(out.kind).toBe("runs-out");
    if (out.kind !== "runs-out") return;
    expect(Math.round((out.at - start) / 86_400_000)).toBe(70);
  });

  it("agrees exactly with the day count it is derived from", () => {
    // A date that disagreed with the figure on the Today screen would be worse
    // than no date at all.
    const days = daysOfSupplyForProtocol(stockOf(10_000), protocol(), start, 365)!;
    const out = supplyOutlook(stockOf(10_000), protocol(), start);
    if (out.kind !== "runs-out") throw new Error("expected a date");
    expect(out.at).toBeCloseTo(start + days * 86_400_000, 3);
  });

  it("says beyond the horizon rather than inventing a distant date", () => {
    // The dangerous case: the walk returns the horizon itself, which reads as a
    // real answer and is not one.
    expect(supplyOutlook(stockOf(10_000_000), protocol(), start).kind).toBe("beyond-horizon");
  });

  it("knows nothing when there is no schedule to spend against", () => {
    const p = protocol({ schedule: { kind: "as-needed" } });
    expect(supplyOutlook(stockOf(10_000), p, start).kind).toBe("unknown");
  });

  it("knows nothing when there is no stock", () => {
    // Distinct from running out today. There is nothing to make a claim about,
    // and "runs out now" on an empty shelf is noise on every empty compound.
    expect(supplyOutlook(stockOf(0), protocol(), start).kind).toBe("unknown");
  });

  it("brings the date forward when the plan steps up", () => {
    const ladder: ProtocolPhase[] = [
      { step: 1, doseMcg: 1000, weeks: 4 },
      { step: 2, doseMcg: 2000, weeks: 4 },
    ];
    const flat = supplyOutlook(stockOf(10_000), protocol(), start);
    const stepped = supplyOutlook(stockOf(10_000), protocol({ phases: ladder }), start);
    if (flat.kind !== "runs-out" || stepped.kind !== "runs-out") throw new Error("expected dates");
    expect(stepped.at).toBeLessThan(flat.at);
  });
});

describe("vials on order", () => {
  /*
   * The rule this whole state exists for: paid for, not here, and therefore
   * counted in what you have spent and in nothing else. An app that says three
   * weeks of stock remain when half of it is with a courier is worse than one
   * that says nothing.
   */
  const ordered = vial({ id: "post", state: "on-order", strengthMg: 10, cost: 40 });
  const here = vial({ id: "fridge", state: "sealed", strengthMg: 10, cost: 40 });

  it("cannot supply a dose", () => {
    expect(vialUsable(ordered, NOW)).toBe(false);
    expect(vialUsable(here, NOW)).toBe(true);
  });

  it("is never reached for by pickVialForDose", () => {
    expect(pickVialForDose([ordered], "klow", 1000, NOW)).toBeNull();
    expect(pickVialForDose([ordered, here], "klow", 1000, NOW)?.id).toBe("fridge");
  });

  it("adds nothing to available mass or dose count", () => {
    const withoutIt = stockFor([here], "klow", 1000, NOW);
    const withIt = stockFor([here, ordered], "klow", 1000, NOW);
    expect(withIt.availableMcg).toBe(withoutIt.availableMcg);
    expect(withIt.dosesRemaining).toBe(withoutIt.dosesRemaining);
    expect(withIt.sealedCount).toBe(withoutIt.sealedCount);
  });

  it("does not make an empty shelf look stocked", () => {
    const stock = stockFor([ordered], "klow", 1000, NOW);
    expect(stock.availableMcg).toBe(0);
    expect(stock.dosesRemaining).toBe(0);
    // Nothing to reconstitute either, so the prompt to do so must stay away.
    expect(stock.needsReconstitution).toBe(false);
  });

  it("still counts towards what has been spent", () => {
    // The money has gone, whatever the courier is doing.
    const spend = totalSpend([here, ordered], "EUR");
    expect(spend.byCurrency).toEqual([{ currency: "EUR", total: 80, vials: 2 }]);
    expect(spend.pricedVials).toBe(2);
  });

  it("is not grouped with the sealed vials on the shelf", () => {
    // Same compound and strength, different question. One you can open today.
    const groups = groupSealedVials([here, ordered]);
    expect(groups).toHaveLength(1);
    expect(groups[0].count).toBe(1);
    expect(groups[0].vials[0].id).toBe("fridge");
  });

  it("becomes ordinary stock the moment it is marked arrived", () => {
    const arrived = { ...ordered, state: "sealed" as const };
    expect(vialUsable(arrived, NOW)).toBe(true);
    expect(stockFor([arrived], "klow", 1000, NOW).availableMcg).toBe(10_000);
  });
});

describe("diluentAfterTopUp", () => {
  /** The vial from the report: 50 mg in 2.5 mL, 46 mg left, so 2.3 mL left. */
  const ghk = { strengthMg: 50, diluentMl: 2.5, drawnMcg: 4_000 };

  const concentrationAfter = (v: typeof ghk, added: number) => {
    const diluentMl = diluentAfterTopUp(v, added)!;
    return vialConcentration({ strengthMg: v.strengthMg, diluentMl });
  };

  it("gives mass over volume, not label over total diluent", () => {
    // 46 mg in 2.3 + 0.5 mL is 16.43 mg/mL. Dividing the label by the new total
    // would say 16.67, and that is the number this function exists to avoid.
    expect(concentrationAfter(ghk, 0.5)).toBeCloseTo(16_428.57, 1);
    expect(concentrationAfter(ghk, 0.5)).not.toBeCloseTo(16_666.67, 1);
  });

  it("leaves the mass in the vial alone", () => {
    const diluentMl = diluentAfterTopUp(ghk, 0.5)!;
    const after = { ...ghk, diluentMl };
    expect(vialRemainingMcg(after)).toBe(vialRemainingMcg(ghk));
  });

  it("adds exactly the volume that went in", () => {
    const before = vialRemainingMl(ghk);
    const diluentMl = diluentAfterTopUp(ghk, 0.5)!;
    expect(vialRemainingMl({ ...ghk, diluentMl })).toBeCloseTo(before + 0.5, 9);
  });

  it("agrees with the simple answer on an untouched vial", () => {
    // Nothing drawn yet, so mass over volume and label over total diluent are
    // the same statement. This is the case that hides the bug.
    const fresh = { strengthMg: 50, diluentMl: 2.5, drawnMcg: 0 };
    expect(diluentAfterTopUp(fresh, 0.5)).toBeCloseTo(3, 9);
    expect(concentrationAfter(fresh, 0.5)).toBeCloseTo(16_666.67, 1);
  });

  it("diverges further the emptier the vial is", () => {
    // With 10 mg of 50 left, the naive figure is out by two thirds, which would
    // be a real instruction to draw the wrong number of units.
    const nearlyEmpty = { strengthMg: 50, diluentMl: 2.5, drawnMcg: 40_000 };
    expect(concentrationAfter(nearlyEmpty, 0.5)).toBeCloseTo(10_000, 6);
    expect(50_000 / (2.5 + 0.5)).toBeCloseTo(16_666.67, 1);
  });

  it("can be applied twice and still add up", () => {
    const once = { ...ghk, diluentMl: diluentAfterTopUp(ghk, 0.5)! };
    const twice = { ...once, diluentMl: diluentAfterTopUp(once, 0.5)! };
    expect(vialRemainingMl(twice)).toBeCloseTo(vialRemainingMl(ghk) + 1, 9);
    expect(vialRemainingMcg(twice)).toBe(vialRemainingMcg(ghk));
  });

  it("has no answer for a vial that is not open", () => {
    expect(diluentAfterTopUp({ strengthMg: 50, drawnMcg: 0 }, 0.5)).toBeNull();
  });

  it("has no answer for an empty vial", () => {
    // No mass to spread over the new volume, so no concentration to state.
    expect(diluentAfterTopUp({ strengthMg: 50, diluentMl: 2.5, drawnMcg: 50_000 }, 0.5)).toBeNull();
  });

  it("refuses an amount that is not a volume", () => {
    expect(diluentAfterTopUp(ghk, 0)).toBeNull();
    expect(diluentAfterTopUp(ghk, -1)).toBeNull();
    expect(diluentAfterTopUp(ghk, Number.NaN)).toBeNull();
  });
});

describe("keeping sprays and syringes apart", () => {
  const NOW = Date.UTC(2026, 8, 5, 9, 0, 0);
  const shelf = [
    vial({ id: "v", state: "reconstituted", strengthMg: 5, diluentMl: 2 }),
    vial({
      id: "spray",
      state: "reconstituted",
      strengthMg: 5,
      diluentMl: 5,
      container: "spray",
      mlPerSpray: 0.1,
    }),
  ];

  it("treats a row with no container as a vial, which every old row is", () => {
    expect(matchesContainer({})).toBe(true);
    expect(matchesContainer({ container: "vial" })).toBe(true);
    expect(matchesContainer({ container: "spray" })).toBe(false);
    expect(matchesContainer({ container: "spray" }, "spray")).toBe(true);
  });

  it("never hands a spray bottle to an injection", () => {
    expect(pickVialForDose(shelf, "klow", 250, NOW)!.id).toBe("v");
  });

  it("never hands a vial to a nasal dose", () => {
    expect(pickVialForDose(shelf, "klow", 250, NOW, "spray")!.id).toBe("spray");
  });

  it("finds nothing rather than the wrong thing", () => {
    // A shelf holding only a spray must not offer it to a syringe, even though
    // it is the only stock of that compound there is.
    const onlySpray = [shelf[1]];
    expect(pickVialForDose(onlySpray, "klow", 250, NOW)).toBeNull();
  });

  it("counts each container's stock on its own", () => {
    expect(stockFor(shelf, "klow", 250, NOW).availableMcg).toBe(5000);
    expect(stockFor(shelf, "klow", 250, NOW, "spray").availableMcg).toBe(5000);
  });

  it("refuses to read marks off a spray bottle", () => {
    // Marks are a reading off a barrel and a nasal dose never meets one, so
    // this has to be null rather than a number nobody can act on.
    expect(marksForDose([shelf[1]], "klow", 250, "U100", NOW)).toBeNull();
  });
});

/**
 * Why a shelf with something on it can report nothing.
 *
 * Reported from a real record: the Stock page showed 2.85 mg and eleven doses
 * left in a KPV vial, and the Now card beside it said 0 doses. Both were
 * right. The vial was one day past its beyond-use date, so nothing counts it
 * as supply, and the card had no way to say so.
 */
describe("stock held back by a date", () => {
  const inDate = vial({
    id: "in",
    peptideId: "kpv",
    strengthMg: 10,
    state: "reconstituted",
    diluentMl: 2,
    budAt: NOW + DAY,
  });
  const past = { ...inDate, id: "past", budAt: NOW - DAY };

  it("counts nothing towards supply", () => {
    expect(stockFor([past], "kpv", 250, NOW).dosesRemaining).toBe(0);
  });

  /* In doses, because that is the unit the card is already speaking in. */
  it("counts what the date is holding back", () => {
    expect(stockFor([past], "kpv", 250, NOW).dosesExpired).toBe(40);
  });

  it("says nothing is held back when the vial is in date", () => {
    const stock = stockFor([inDate], "kpv", 250, NOW);
    expect(stock.dosesRemaining).toBeGreaterThan(0);
    expect(stock.dosesExpired).toBe(0);
  });

  /*
   * A finished vial is empty and a discarded one was thrown away. Neither is
   * something the reader is being denied, and explaining a zero with either
   * would be explaining it with the wrong vial.
   */
  it("ignores vials that are gone rather than merely out of date", () => {
    const finished = { ...past, state: "finished" as const };
    expect(stockFor([finished], "kpv", 250, NOW).dosesExpired).toBe(0);
  });
});

/*
 * The rule that decides where a dose comes from. It lived in the form, written
 * out three times, and one of those copies was the only one that had heard of
 * tablets: a compound sold as tablets therefore had nothing selected and the
 * screen said no pack was in stock while the pack sat on the shelf.
 */
describe("containerForDose", () => {
  it("sends an injection to a vial", () => {
    expect(containerForDose(undefined, "subcutaneous")).toBe("vial");
    expect(containerForDose("powder", "intramuscular")).toBe("vial");
    expect(containerForDose("solution", "subcutaneous")).toBe("vial");
  });

  it("sends a tablet to a pack", () => {
    expect(containerForDose("tablet", "oral")).toBe("pack");
    expect(containerForDose("tablet", "subcutaneous")).toBe("pack");
  });

  /*
   * Oral does not mean tablet. A solution somebody swallows out of a syringe
   * is oral and still comes out of a vial, which is why the preparation and
   * not the route is what decides here.
   */
  it("leaves an oral solution in its vial", () => {
    expect(containerForDose("solution", "oral")).toBe("vial");
    expect(containerForDose(undefined, "oral")).toBe("vial");
  });

  /* The route wins over the preparation, not the other way round. */
  it("sends a nasal dose to a bottle whatever the library says", () => {
    expect(containerForDose(undefined, "intranasal")).toBe("spray");
    expect(containerForDose("powder", "intranasal")).toBe("spray");
    expect(containerForDose("tablet", "intranasal")).toBe("spray");
  });
});

/*
 * A box of tablets that has been dosed from all week sat at the bottom of the
 * Stock page under Sealed, which it plainly was not.
 */
describe("opening a pack", () => {
  const pack = (over: Partial<Vial> = {}) =>
    vial({ id: "p", container: "pack", mgPerTablet: 10, strengthMg: 600, ...over });

  it("puts it in the state every container in use has", () => {
    const out = openPack(pack(), NOW);
    expect(out.state).toBe("reconstituted");
    expect(out.reconstitutedAt).toBe(NOW);
  });

  /* A BUD runs from first puncture. Nothing about foil changes on that day. */
  it("gives it no beyond-use date", () => {
    expect(openPack(pack(), NOW).budAt).toBeUndefined();
  });

  it("keeps the day it was first opened", () => {
    const out = openPack(pack({ reconstitutedAt: NOW - DAY }), NOW);
    expect(out.reconstitutedAt).toBe(NOW - DAY);
  });

  it("opens on the first dose, for anyone who never pressed the button", () => {
    const [out] = drawFromVial([pack()], "p", 10_000, NOW);
    expect(out.state).toBe("reconstituted");
    expect(out.reconstitutedAt).toBe(NOW);
    expect(out.drawnMcg).toBe(10_000);
  });

  /* The dose's own time, so a dose logged for yesterday opens it yesterday. */
  it("opens it when the dose says, not when the clock does", () => {
    const [out] = drawFromVial([pack()], "p", 10_000, NOW - 3 * DAY);
    expect(out.reconstitutedAt).toBe(NOW - 3 * DAY);
  });

  /*
   * The other half. A vial becomes open by being made up, which is a step with
   * its own data, and a dose drawn from one that never had that step is an
   * oddity worth leaving visible.
   */
  it("leaves a sealed vial sealed", () => {
    const [out] = drawFromVial([vial({ id: "v" })], "v", 10_000, NOW);
    expect(out.state).toBe("sealed");
    expect(out.reconstitutedAt).toBeUndefined();
  });

  it("still finishes a pack the last dose empties", () => {
    const [out] = drawFromVial([pack({ strengthMg: 10 })], "p", 10_000, NOW);
    expect(out.state).toBe("finished");
  });

  /* Undoing that dose does not put the tablets back in the foil. */
  it("reopens a finished pack rather than resealing it", () => {
    const emptied = drawFromVial([pack({ strengthMg: 10 })], "p", 10_000, NOW);
    const [out] = returnToVial(emptied, "p", 10_000);
    expect(out.state).toBe("reconstituted");
  });

  it("still reseals a finished vial that was never made up", () => {
    const emptied = drawFromVial([vial({ id: "v", strengthMg: 10 })], "v", 10_000, NOW);
    const [out] = returnToVial(emptied, "v", 10_000);
    expect(out.state).toBe("sealed");
  });

  /* An opened pack is reached for before a sealed one, like every open container. */
  it("is preferred over a sealed pack once open", () => {
    const vials = [
      pack({ id: "sealed" }),
      { ...openPack(pack({ id: "started" }), NOW), drawnMcg: 100_000 },
    ];
    expect(pickVialForDose(vials, "klow", 10_000, NOW, "pack")?.id).toBe("started");
  });
});

/*
 * The container has to be asked for. It defaults to a vial, and a screen that
 * leaves it out counts nothing for a compound sold as tablets: Today read
 * "0 doses" with a full pack on the shelf.
 */
describe("stockFor and the container", () => {
  const pack = (over: Partial<Vial> = {}) =>
    vial({ id: "p", container: "pack", mgPerTablet: 10, strengthMg: 600, state: "sealed", ...over });

  it("counts nothing for a pack when asked about vials", () => {
    expect(stockFor([pack()], "klow", 10_000, NOW).dosesRemaining).toBe(0);
  });

  it("counts the pack when asked about packs", () => {
    const s = stockFor([pack()], "klow", 10_000, NOW, "pack");
    expect(s.dosesRemaining).toBe(60);
    expect(s.availableMcg).toBe(600_000);
  });

  /* Nothing to make up, so nobody is told to reach for the water. */
  it("never asks for a pack to be reconstituted", () => {
    expect(stockFor([pack()], "klow", 10_000, NOW, "pack").needsReconstitution).toBe(false);
    expect(stockFor([vial({ id: "v" })], "klow", 10_000, NOW).needsReconstitution).toBe(true);
  });

  it("leaves a vial and a pack of the same compound out of each other's count", () => {
    const both = [pack(), vial({ id: "v", strengthMg: 10 })];
    expect(stockFor(both, "klow", 10_000, NOW, "pack").dosesRemaining).toBe(60);
    expect(stockFor(both, "klow", 10_000, NOW).dosesRemaining).toBe(1);
  });
});

/*
 * The pair, used together, because apart they are both right and the bug was
 * in the joint. Several days of SLU-PP-332 were logged in one tap each and the
 * pack on the shelf still read full: the attribution in the store asked for a
 * vial, found none, attributed the dose to nothing and drew nothing.
 *
 * Every screen that decides where a dose comes from has to compose these two.
 * A call to pickVialForDose with no container is a call that has not been
 * asked which compound it is talking about.
 */
describe("choosing what a dose comes out of", () => {
  const pack = vial({
    id: "pack",
    peptideId: "slu-pp-332",
    container: "pack",
    mgPerTablet: 10,
    strengthMg: 600,
    state: "sealed",
  });

  it("finds the pack for a compound that comes as tablets", () => {
    const want = containerForDose("tablet", "oral");
    expect(pickVialForDose([pack], "slu-pp-332", 10_000, NOW, want)?.id).toBe("pack");
  });

  /* The bug, preserved: ask for a vial and a pack is invisible. */
  it("finds nothing when asked for a vial, which is what went wrong", () => {
    expect(pickVialForDose([pack], "slu-pp-332", 10_000, NOW)).toBeNull();
  });

  it("still finds a vial for everything that is one", () => {
    const v = vial({ id: "v", state: "reconstituted", diluentMl: 2 });
    const want = containerForDose("powder", "subcutaneous");
    expect(pickVialForDose([v], "klow", 10_000, NOW, want)?.id).toBe("v");
  });

  it("finds the bottle for a nasal dose of the same compound", () => {
    const bottle = vial({ id: "b", container: "spray", state: "reconstituted", diluentMl: 5 });
    const v = vial({ id: "v", state: "reconstituted", diluentMl: 2 });
    expect(
      pickVialForDose([v, bottle], "klow", 1000, NOW, containerForDose("powder", "intranasal"))?.id,
    ).toBe("b");
  });
});

/*
 * Reported as forty taps. Forty vials ordered together were forty rows, each
 * with its own "It arrived", and arriving is one event that happened once.
 */
describe("groupOnOrder", () => {
  const coming = (id: string, over: Partial<Vial> = {}) =>
    vial({ id, state: "on-order", ...over });

  it("puts one delivery on one row", () => {
    const g = groupOnOrder([
      coming("a", { orderId: "o1" }),
      coming("b", { orderId: "o1" }),
      coming("c", { orderId: "o1" }),
    ]);
    expect(g).toHaveLength(1);
    expect(g[0].count).toBe(3);
    expect(g[0].vials.map((v) => v.id)).toEqual(["a", "b", "c"]);
  });

  it("keeps two deliveries apart", () => {
    const g = groupOnOrder([coming("a", { orderId: "o1" }), coming("b", { orderId: "o2" })]);
    expect(g.map((x) => x.count)).toEqual([1, 1]);
  });

  /* An order holding two different things is two lines, not one. */
  it("splits a delivery by what is in it", () => {
    const g = groupOnOrder([
      coming("a", { orderId: "o1" }),
      coming("b", { orderId: "o1", peptideId: "bpc-157" }),
    ]);
    expect(g).toHaveLength(2);
    expect(g.map((x) => x.peptideId)).toEqual(["klow", "bpc-157"]);
  });

  /* And so is the same compound at two strengths, since they are not the same thing. */
  it("splits a delivery by strength", () => {
    const g = groupOnOrder([
      coming("a", { orderId: "o1", strengthMg: 10 }),
      coming("b", { orderId: "o1", strengthMg: 5 }),
    ]);
    expect(g.map((x) => x.strengthMg)).toEqual([10, 5]);
  });

  /* A vial bought on its own carries no order and is still its own row. */
  it("gives a vial with no delivery a row of its own", () => {
    const g = groupOnOrder([coming("a"), coming("b")]);
    expect(g.map((x) => x.count)).toEqual([1, 1]);
  });

  it("ignores everything that is not still in the post", () => {
    expect(groupOnOrder([vial({ id: "s" }), vial({ id: "o", state: "reconstituted" })])).toEqual([]);
  });

  it("adds up what the delivery holds and what it cost", () => {
    const g = groupOnOrder([
      coming("a", { orderId: "o1", strengthMg: 10, cost: 30, currency: "EUR" }),
      coming("b", { orderId: "o1", strengthMg: 10, cost: 30, currency: "EUR" }),
    ]);
    expect(g[0].remainingMcg).toBe(20_000);
    expect(g[0].cost).toBe(60);
    expect(g[0].currency).toBe("EUR");
  });
});

/*
 * Asked for on the list of what is still in the post: the supplier was entered
 * when the order was placed and the list never said it. It was in the row all
 * along, and only for a row standing for one vial, because a group of
 * identical vials can hold two purchases from two places.
 */
describe("who a group came from", () => {
  it("names the supplier when every vial says the same one", () => {
    const g = groupSealedVials([
      vial({ id: "a", supplier: "Peptide Sciences" }),
      vial({ id: "b", supplier: "Peptide Sciences" }),
    ]);
    expect(g[0].supplier).toBe("Peptide Sciences");
  });

  /* Never whichever came first. A row cannot name one supplier for two. */
  it("says nothing when they disagree", () => {
    const g = groupSealedVials([vial({ id: "a", supplier: "One" }), vial({ id: "b", supplier: "Two" })]);
    expect(g[0].supplier).toBeNull();
  });

  it("says nothing when one of them never said", () => {
    const g = groupSealedVials([vial({ id: "a", supplier: "One" }), vial({ id: "b" })]);
    expect(g[0].supplier).toBeNull();
  });

  it("says nothing when nobody said", () => {
    expect(groupSealedVials([vial({ id: "a" })])[0].supplier).toBeNull();
  });

  /* A delivery comes from one place, which is why the list can rely on this. */
  it("names it for a delivery", () => {
    const g = groupOnOrder([
      vial({ id: "a", state: "on-order", orderId: "o1", supplier: "Peptide Sciences" }),
      vial({ id: "b", state: "on-order", orderId: "o1", supplier: "Peptide Sciences" }),
    ]);
    expect(g[0].supplier).toBe("Peptide Sciences");
    expect(g[0].count).toBe(2);
  });
});

describe("bringing back a vial marked empty", () => {
  it("offers it while something is left", () => {
    expect(canReopen(vial({ id: "a", state: "finished", drawnMcg: 4000, diluentMl: 2 }))).toBe(true);
  });

  it("does not offer one that its doses emptied", () => {
    expect(canReopen(vial({ id: "a", strengthMg: 10, state: "finished", drawnMcg: 10_000 }))).toBe(false);
  });

  it("does not offer one thrown away, or one still in use", () => {
    expect(canReopen(vial({ id: "a", state: "discarded", drawnMcg: 0 }))).toBe(false);
    expect(canReopen(vial({ id: "a", state: "reconstituted", drawnMcg: 0, diluentMl: 2 }))).toBe(false);
  });

  it("returns a made-up vial to open and an untouched one to sealed", () => {
    expect(reopenedState(vial({ id: "a", state: "finished", diluentMl: 2 }))).toBe("reconstituted");
    expect(reopenedState(vial({ id: "a", state: "finished" }))).toBe("sealed");
  });

  it("returns a pack to open", () => {
    expect(reopenedState(vial({ id: "a", state: "finished", container: "pack", mgPerTablet: 5 }))).toBe("reconstituted");
  });
});
