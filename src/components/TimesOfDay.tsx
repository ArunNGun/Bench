"use client";

/**
 * The times of day a dose day carries.
 *
 * One control, used by the protocol form and by every band inside it, because
 * a band that sets its own frequency has to be able to set its own times too.
 * It holds no schedule of its own: it is handed a list and reports a new one.
 *
 * The list is kept in the order it is typed rather than sorted on every
 * keystroke, which would move a field out from under the cursor. Order does not
 * matter to the maths, `scheduleTimes` sorts before anything is calculated.
 */

import { Plus, Trash2 } from "lucide-react";
import { formatDose, trim } from "@/lib/format";
import { splitDayDose } from "@/lib/calc/schedule";
import { NumberInput } from "@/components/ui";
import { useLang, type PluralBase, type TranslationKey, type Vars } from "@/lib/i18n";

/** What a caller has to hand over to get a sentence back. */
type Translate = (key: TranslationKey | PluralBase, vars?: Vars) => string;

/** More than a few times a day is a different kind of protocol than this app models. */
const MAX_TIMES = 6;

/**
 * What the split works out to, in words, or null when there is nothing to say.
 *
 * Takes `t` rather than reaching for it, because it is a plain function and
 * `PhaseEditor` calls it outside any component of its own.
 */
export function describeSplit(
  t: Translate,
  dailyMcg: number | undefined,
  times: string[],
  shares?: number[],
): string | null {
  const clean = times.filter(Boolean);
  if (clean.length < 2) return null;

  const known = dailyMcg != null && dailyMcg > 0;
  const parts = splitDayDose({ kind: "daily", timesOfDay: times, doseShares: shares }, known ? dailyMcg! : 1);
  // Uneven is said time by time, since there is no single "each" to name.
  if (parts.length > 1 && parts.some((p) => Math.abs(p.mcg - parts[0].mcg) > 1e-9)) {
    return known
      ? t("times_split_uneven", {
          daily: formatDose(dailyMcg!),
          parts: parts
            .map((p) => t("times_split_part", { dose: formatDose(p.mcg), time: p.time }))
            .join(` ${t("plan_and")} `),
        })
      : t("times_split_shares", {
          parts: parts
            .map((p) => t("times_split_part", { dose: `${trim(p.mcg * 100, 1)}%`, time: p.time }))
            .join(` ${t("plan_and")} `),
        });
  }

  const each = known ? dailyMcg! / clean.length : null;
  const when = [...clean].sort().join(` ${t("plan_and")} `);

  return each == null
    ? t("times_split_plain", { n: clean.length, when })
    : t("times_split_dose", {
        daily: formatDose(dailyMcg!),
        n: clean.length,
        each: formatDose(each),
        when,
      });
}

export function TimesOfDay({
  times,
  onChange,
  shares,
  dailyMcg,
  setsDaily = false,
  unit = "mcg",
  label,
  variant = "band",
}: {
  times: string[];
  /**
   * The times as typed, their weights in the same order when the split is
   * uneven, and the day's new dose when an amount typed here changed it. One
   * call for all three, because a band that patched them one at a time would
   * write the second over the first.
   */
  onChange: (next: string[], shares?: number[], dailyMcg?: number) => void;
  /** One weight per entry of `times`, or absent for an even split. See `Schedule.doseShares`. */
  shares?: number[];
  /**
   * The dose for a whole dose day, so the control can say what each injection
   * comes to. Left out where the form does not know it yet.
   */
  dailyMcg?: number;
  /**
   * Whether typing an amount at one time may change the day's total. With it,
   * each time takes an amount; without it, or with no dose known, a percentage.
   */
  setsDaily?: boolean;
  /** What the amounts at each time are typed in. IU is typed in mcg here. */
  unit?: "mcg" | "mg" | "IU";
  /** Defaults to "Times of day" in the reader's language. */
  label?: string;
  /** Headings sit differently inside a band than they do in the form. */
  variant?: "field" | "band";
}) {
  const { t } = useLang();
  const heading = label ?? t("times_label");
  const weights = shares && shares.length === times.length ? shares : times.map(() => 1);
  const split = describeSplit(t, dailyMcg, times, shares);

  /*
   * An amount at each time, once there is more than one.
   *
   * Asked for as "100 in the morning and 200 at night", which the even split
   * could only fake by listing the night twice a minute apart. Amounts are
   * typed and proportions are kept: the day's dose becomes their sum, and
   * each time remembers its part of it, so a band that later doubles the dose
   * doubles both. Without a dose to work from (a plan in bands sets it per
   * band) the same field takes a percentage.
   */
  const inAmounts = setsDaily && dailyMcg != null && dailyMcg > 0;
  const scale = unit === "mg" ? 1000 : 1;
  const totalWeight = weights.reduce((sum, w) => sum + (w > 0 ? w : 0), 0) || 1;
  const shownAt = (i: number) =>
    inAmounts
      ? trim((dailyMcg! * weights[i]) / totalWeight / scale, 3)
      : trim((weights[i] / totalWeight) * 100, 1);

  function setAmount(i: number, typed: number) {
    if (!(typed > 0)) return;
    if (inAmounts) {
      const amounts = weights.map((w, x) => (x === i ? typed * scale : (dailyMcg! * w) / totalWeight));
      onChange(times, amounts, amounts.reduce((sum, a) => sum + a, 0));
      return;
    }
    // A percentage moves this time's part and leaves the others in their
    // proportions to each other, filling what is left.
    const rest = weights.reduce((sum, w, x) => (x === i ? sum : sum + w), 0);
    const share = Math.min(typed, 99) / 100;
    onChange(times, weights.map((w, x) => (x === i ? share : rest > 0 ? ((1 - share) * w) / rest : 0)));
  }

  return (
    <div className={variant === "field" ? "space-y-1.5" : "space-y-2"}>
      <span
        className={
          variant === "field"
            ? "block text-[13px] font-semibold text-[var(--ink)]"
            : "block text-[11.5px] text-[var(--muted)]"
        }
      >
        {heading}
      </span>

      <div className="flex flex-wrap items-center gap-2">
        {times.map((time, i) => (
          <div key={i} className="flex items-center gap-1">
            <input
              type="time"
              value={time}
              aria-label={
                times.length > 1
                  ? t("times_nth", { n: i + 1, total: times.length })
                  : heading
              }
              onChange={(e) => onChange(times.map((t, x) => (x === i ? e.target.value : t)), shares)}
              className="rounded border border-[var(--line)] bg-[var(--sunken)] px-3 py-2.5 text-[15px] text-[var(--ink)] focus:border-[var(--tangerine)] focus:outline-none"
            />
            {times.length > 1 && (
              // The shared field, for its draft: typing "0.5" passes through
              // "0." on the way, and a field fed straight from the weights
              // would snap back before the five arrived.
              <div className="w-[118px]">
                <NumberInput
                  min={0}
                  value={shownAt(i)}
                  suffix={inAmounts ? (unit === "mg" ? "mg" : "mcg") : "%"}
                  aria-label={t("times_amount_at", {
                    time: time || t("times_nth", { n: i + 1, total: times.length }),
                  })}
                  onChange={(e) => setAmount(i, Number(e.target.value))}
                  className="py-2.5 text-[15px]"
                />
              </div>
            )}
            {times.length > 1 && (
              <button
                type="button"
                aria-label={time ? t("times_remove", { time }) : t("times_remove_empty")}
                onClick={() =>
                  onChange(
                    times.filter((_, x) => x !== i),
                    shares && shares.length === times.length ? shares.filter((_, x) => x !== i) : undefined)
                }
                className="p-1 text-[var(--faint)] transition-colors hover:text-[var(--rose)]"
              >
                <Trash2 size={14} />
              </button>
            )}
          </div>
        ))}

        {times.length < MAX_TIMES && (
          <button
            type="button"
            // A new time joins at the average part, so adding one splits the
            // day the way adding one always has.
            onClick={() =>
              onChange(
                [...times, ""],
                shares && shares.length === times.length
                  ? [...shares, shares.reduce((sum, w) => sum + w, 0) / shares.length]
                  : undefined)
            }
            className="inline-flex items-center gap-1 rounded border border-[var(--line)] px-2.5 py-2 text-[12.5px] text-[var(--muted)] transition-colors hover:text-[var(--ink)]"
          >
            <Plus size={14} /> {t("times_add")}
          </button>
        )}
      </div>

      {/*
        The dose you type is the day's, so with two times it is not the number
        that ends up in the syringe. Saying so here, where both numbers are on
        screen at once, is the only place it cannot be missed.
      */}
      {split && <p className="text-[12px] text-[var(--faint)]">{split}</p>}
    </div>
  );
}
