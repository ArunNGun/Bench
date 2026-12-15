"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { Pause, Pencil, Play, Plus, Trash2 } from "lucide-react";
import {
  Badge,
  Button,
  EmptyState,
  Field,
  NumberInput,
  Card,
  SectionLabel,
  Segmented,
  Select,
  Textarea,
  TextInput,
} from "@/components/ui";
import { PctPanel } from "@/components/PctPanel";
import { ProjectionPreview } from "@/components/ProjectionPreview";
import { allPeptides, findPeptide, useStore, useProfileData } from "@/lib/store";
import {
  dosesPerDoseDay,
  endOfLocalDay,
  everyTimeFilled,
  hasStarted,
  phaseSpanAt,
  protocolDoseTimesBetween,
  protocolDosesPerWeek,
  protocolNextDoseTime,
  protocolPhases,
  scheduleTimes,
  scheduledDailyMcg,
  splitDayDose,
  tidyTimes,
  timeShares,
  scheduledDoseMcg,
} from "@/lib/calc/schedule";
import {
  formatDose,
  formatDosePerDay,
  formatDate,
  formatWeekday,
  formatTime,
  fromDateInput,
  relativeTime,
  siteLabel,
  toDateInput,
  trim,
} from "@/lib/format";
import {
  INJECTION_SITES,
  ROUTE_LABEL,
  type InjectionSite,
  type Protocol,
  type Route,
  type ProtocolPhase,
  type Schedule,
  type ScheduleKind,
  type TitrationStep,
} from "@/lib/types";
import { assignColors, colorSubjects } from "@/lib/calc/palette";
import { routeChoices } from "@/lib/calc/spray";
import { PhaseEditor, type DoseUnit } from "@/components/PhaseEditor";
import { useLang } from "@/lib/i18n";
import { TimesOfDay } from "@/components/TimesOfDay";
import { DoseMarks } from "@/components/DoseMarks";
import { SiteMap } from "@/components/SiteMap";
import { StackWarnings } from "@/components/StackWarnings";
import { AddCompoundInline } from "@/components/AddCompoundInline";

/**
 * Sunday first, because the array is indexed by `Date.getDay()`. Keys rather
 * than words: `formatWeekday` elsewhere asks the browser, which answers in the
 * browser's language and not in the one this app is set to, and the two
 * disagreeing on the same screen is worse than either alone.
 */
const WEEKDAY_KEYS = [
  "weekday_sun",
  "weekday_mon",
  "weekday_tue",
  "weekday_wed",
  "weekday_thu",
  "weekday_fri",
  "weekday_sat",
] as const;

/** The `t` from `useLang`, for the two describe helpers below the component. */
type Translate = ReturnType<typeof useLang>["t"];

export default function PlanPage() {
  const hydrated = useStore((s) => s.hydrated);
  const { protocols } = useProfileData();
  const { t } = useLang();
  const custom = useStore((s) => s.customPeptides);
  const addProtocol = useStore((s) => s.addProtocol);
  const updateProtocol = useStore((s) => s.updateProtocol);
  const removeProtocol = useStore((s) => s.removeProtocol);

  const [adding, setAdding] = useState(false);
  // Which protocol is open for editing, if any. One at a time, because the
  // form replaces the card it belongs to and two open forms would be a puzzle.
  const [editingId, setEditingId] = useState<string | null>(null);
  const now = Date.now();

  if (!hydrated) {
    return <div className="py-20 text-center text-[14px] text-[var(--faint)]">{t("loading")}</div>;
  }

  return (
    <div className="mx-auto max-w-3xl space-y-6">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-[24px] font-extrabold tracking-tight text-[var(--ink)]">{t("plan_title")}</h1>
          <p className="mt-1 text-[13.5px] text-[var(--muted)]">
            {t("plan_subtitle")}
          </p>
        </div>
        <Button
          variant="primary"
          onClick={() => {
            setEditingId(null);
            setAdding(true);
          }}
        >
          <Plus size={16} /> {t("plan_new_protocol")}
        </Button>
      </header>

      {adding && (
        <ProtocolForm
          onCancel={() => setAdding(false)}
          onSave={(p) => {
            addProtocol(p);
            setAdding(false);
          }}
        />
      )}

      {!protocols.length && !adding && (
        <EmptyState
          title={t("plan_no_protocols")}
          action={
            <Button variant="primary" onClick={() => setAdding(true)}>{t("plan_create_one")}</Button>
          }
        >
          {t("plan_no_protocols_desc")}
        </EmptyState>
      )}

      <StackWarnings nowMs={now} />

      {protocols.some((p) => p.active) && <Upcoming />}

      {/* Below the schedule: this is about what happens after, not what runs now. */}
      <PctPanel nowMs={now} />

      <div className="space-y-2.5">
        {protocols.map((p) => {
          if (editingId === p.id) {
            return (
              <ProtocolForm
                key={p.id}
                initial={p}
                onCancel={() => setEditingId(null)}
                onSave={(patch) => {
                  updateProtocol(p.id, patch);
                  setEditingId(null);
                }}
              />
            );
          }

          const peptide = findPeptide(custom, p.peptideId);
          const target = scheduledDoseMcg(p, now);
          const next = p.active ? protocolNextDoseTime(p, now) : null;

          // One bar serves a published titration and a hand-built plan, because
          // by this point they are the same shape.
          const bands = protocolPhases(p);
          const current = bands ? phaseSpanAt(p, now) : null;
          // The frequency on show is the one in force now, which is not the
          // protocol's own once a phase overrides it.
          const showSchedule = current?.schedule ?? p.schedule;

          return (
            <Card key={p.id} className={`p-4 ${p.active ? "" : "opacity-60"}`}>
              <div className="flex flex-wrap items-start gap-3">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <Link
                      href={`/library/${p.peptideId}`}
                      className="text-[15px] text-[var(--ink)] hover:underline"
                    >
                      {peptide?.name ?? p.peptideId}
                    </Link>
                    {!p.active && <Badge>{t("plan_paused")}</Badge>}
                    {bands && current && (
                      <Badge tone="sky">
                        {p.phases?.length ? t("plan_week_band") : t("plan_step")} {current.index + 1}{" "}
                        {t("plan_of")} {bands.length}
                      </Badge>
                    )}
                  </div>
                  <p className="mt-1 text-[13px] text-[var(--muted)]">{p.name}</p>
                  <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-[12.5px]">
                    {/*
                      The amount that goes in one syringe, and how many of them
                      a dose day holds. Bare "250 mcg" beside a plan someone
                      entered as 500 reads as a contradiction rather than as a
                      split.
                    */}
                    <span className="tnum font-mono text-[var(--tangerine)]">
                      {/*
                        An uneven day is named time by time, "100 mcg + 200 mcg",
                        since "150 mcg × 2" would be an amount nobody injects.
                      */}
                      {showSchedule.doseShares
                        ? splitDayDose(showSchedule, scheduledDailyMcg(p, now))
                            .map((part) => formatDose(part.mcg))
                            .join(" + ")
                        : formatDosePerDay(target, dosesPerDoseDay(showSchedule))}
                    </span>
                    <span className="text-[var(--muted)]">{describeSchedule(t, showSchedule)}</span>
                    <span className="text-[var(--faint)]">
                      {trim(protocolDosesPerWeek(p, now), 2)} {t("plan_per_week")}
                    </span>
                    {next && (
                      <span className="text-[var(--muted)]">{t("plan_next")} {relativeTime(next, now)}</span>
                    )}
                  </div>
                  <p className="mt-1.5 text-[12px] text-[var(--faint)]">
                    {/*
                      A protocol dated next week has not started, and saying it
                      did is a false statement rather than an awkward tense.
                      The boundary comes from hasStarted so that this and the
                      phase in force can never disagree about it.
                    */}
                    {hasStarted(p, now) ? t("plan_started") : t("plan_starts")}{" "}
                    {formatDate(p.startedAt)}
                    {p.sites?.length ? ` · ${t("plan_rotating_sites", { n: p.sites.length })}` : ""}
                  </p>
                </div>

                <div className="flex gap-1.5">
                  <Button
                    onClick={() => {
                      setAdding(false);
                      setEditingId(p.id);
                    }}
                    className="px-2.5 py-2"
                    aria-label={t("plan_edit_named", { name: p.name })}
                  >
                    <Pencil size={15} />
                  </Button>
                  <Button
                    onClick={() => updateProtocol(p.id, { active: !p.active })}
                    className="px-2.5 py-2"
                    aria-label={p.active ? t("plan_pause_protocol") : t("plan_resume_protocol")}
                  >
                    {p.active ? <Pause size={15} /> : <Play size={15} />}
                  </Button>
                  <button
                    type="button"
                    onClick={() => removeProtocol(p.id)}
                    aria-label={t("plan_delete_named", { name: p.name })}
                    className="p-2 text-[var(--faint)] transition-colors hover:text-[var(--rose)] focus-visible:text-[var(--rose)]"
                  >
                    <Trash2 size={15} />
                  </button>
                </div>
              </div>

              {bands && bands.length > 0 && (
                <div className="mt-3.5 border-t border-[var(--line)] pt-3">
                  <div className="flex gap-1">
                    {bands.map((s, i) => (
                      <div
                        key={s.step}
                        title={describeBand(t, s, i === bands.length - 1)}
                        className={`h-1.5 flex-1 rounded-full ${
                          current && i <= current.index ? "bg-[var(--tangerine)]" : "bg-[var(--line)]"
                        }`}
                      />
                    ))}
                  </div>
                  <p className="mt-2 text-[12px] text-[var(--faint)]">
                    {p.phases?.length
                      ? t("plan_own_plan_bands", { n: bands.length })
                      : t("plan_dose_advances")}
                  </p>
                </div>
              )}

              {/* A titration held at a fixed dose is a reference, not a plan,
                  so it is drawn only when nothing else is governing. */}
              {!bands && p.titration && p.titration.length > 0 && (
                <div className="mt-3.5 border-t border-[var(--line)] pt-3">
                  <p className="text-[12px] text-[var(--faint)]">
                    {t("plan_fixed_dose_reference")}
                  </p>
                </div>
              )}
            </Card>
          );
        })}
      </div>
    </div>
  );
}

/** Tooltip for one band of the plan bar. */
function describeBand(t: Translate, phase: ProtocolPhase, isLast: boolean) {
  const dose = formatDose(phase.doseMcg);
  const span = isLast ? t("onwards") : t("plan_band_weeks", { n: phase.weeks });
  /*
   * The frequency is no longer lowercased on the way in. It was, to read as
   * part of the sentence, and German capitalises nouns, so lowercasing a
   * translated string quietly damages it. A comma does the same joining work
   * without touching the words.
   */
  const freq = phase.schedule ? `, ${describeSchedule(t, phase.schedule)}` : "";
  return `${dose} ${span}${freq}`;
}

function describeSchedule(t: Translate, s: Schedule) {
  const base =
    s.kind === "daily"
      ? t("plan_every_day")
      : s.kind === "interval-days"
        ? s.intervalDays === 7
          ? t("plan_weekly")
          : s.intervalDays === 1
            ? t("plan_every_day")
            : t("plan_every_n_days", { n: s.intervalDays ?? 0 })
        : s.kind === "days-of-week"
          ? (s.daysOfWeek ?? []).map((d) => t(WEEKDAY_KEYS[d])).join(", ") || t("plan_no_days")
          : t("plan_as_needed");
  const cycle =
    s.cycleWeeksOn && s.cycleWeeksOff
      ? `, ${t("plan_cycle", { on: s.cycleWeeksOn, off: s.cycleWeeksOff })}`
      : "";
  // Silent about the hour when the schedule never named one, rather than
  // reporting the nine o'clock the maths falls back to as though it were chosen.
  const named = s.kind !== "as-needed" && (s.timesOfDay?.length || s.timeOfDay);
  const at = named
    ? ` ${t("plan_at_times", { times: scheduleTimes(s).join(` ${t("plan_and")} `) })}`
    : "";

  return base + cycle + at;
}

/**
 * Marks titration steps that came from somewhere other than the current
 * peptide's published plans, an import for example. Selecting it means "leave
 * the steps as they are", which is the only honest option when there is no
 * plan to name them by.
 */
const EXISTING_TITRATION = "__existing__";

/** How a protocol decides its dose over time. */
type PlanMode = "fixed" | "titration" | "phases";

function sameSteps(a: TitrationStep[], b: TitrationStep[]) {
  return (
    a.length === b.length &&
    a.every((s, i) => s.step === b[i].step && s.doseMcg === b[i].doseMcg && s.weeks === b[i].weeks));
}

/**
 * Compared field by field rather than by JSON, because an absent key and a key
 * set to undefined are the same schedule but different strings.
 */
function sameSchedule(a: Schedule, b: Schedule) {
  return (
    a.kind === b.kind &&
    (a.intervalDays ?? null) === (b.intervalDays ?? null) &&
    scheduleTimes(a).join() === scheduleTimes(b).join() &&
    (a.cycleWeeksOn ?? null) === (b.cycleWeeksOn ?? null) &&
    (a.cycleWeeksOff ?? null) === (b.cycleWeeksOff ?? null) &&
    (a.daysOfWeek ?? []).join() === (b.daysOfWeek ?? []).join());
}

/**
 * Steps are 1, 2, 3 on the way out, whatever adding and removing left behind,
 * and a band's times are tidied on the way out too.
 *
 * While a band is being edited its times are held exactly as typed, blanks
 * included, so that a time just added has somewhere to be typed into. None of
 * that belongs in saved data.
 */
function renumberPhases(phases: ProtocolPhase[]) {
  return phases.map((p, i) => {
    const step = i + 1;
    if (!p.schedule?.timesOfDay) return { ...p, step };

    const { timesOfDay: clean, doseShares } = tidyTimes(p.schedule.timesOfDay, p.schedule.doseShares);
    return {
      ...p,
      step,
      schedule: {
        ...p.schedule,
        timeOfDay: clean[0] ?? p.schedule.timeOfDay ?? "09:00",
        // A band keeps its list even at one time, because an absent list means
        // "whatever the protocol says" rather than "once a day".
        timesOfDay: clean.length ? clean : undefined,
        doseShares: clean.length > 1 ? doseShares : undefined,
      },
    };
  });
}

/**
 * Phase lists are equal when their bands are. A band that only differs by an
 * absent versus an equivalent schedule counts as unchanged, so simply opening
 * the form and saving does not claim to have moved anything.
 */
function samePhases(a?: ProtocolPhase[], b?: ProtocolPhase[]) {
  if (!a?.length && !b?.length) return true;
  if (!a?.length || !b?.length) return false;
  if (a.length !== b.length) return false;

  return a.every((phase, i) => {
    const other = b[i];
    if (phase.doseMcg !== other.doseMcg || phase.weeks !== other.weeks) return false;
    if (!phase.schedule && !other.schedule) return true;
    if (!phase.schedule || !other.schedule) return false;
    return sameSchedule(phase.schedule, other.schedule);
  });
}

/**
 * Creates a protocol, or edits one that already exists.
 *
 * The two modes are the same form because they ask the same questions. Passing
 * `initial` seeds every field from the saved protocol and turns the save into a
 * patch. Fields the form does not ask about, `active` and `endedAt` and
 * `notes`, are carried through untouched, so editing a paused protocol does not
 * quietly restart it.
 */
function ProtocolForm({
  initial,
  onCancel,
  onSave,
}: {
  initial?: Protocol;
  onCancel: () => void;
  onSave: (p: Omit<Protocol, "id" | "profileId">) => void;
}) {
  const custom = useStore((s) => s.customPeptides);
  const { t } = useLang();
  const peptides = useMemo(() => allPeptides(custom), [custom]);
  // Only to know whether a spray bottle of this compound exists, which is what
  // puts intranasal on the list of routes.
  const { vials } = useProfileData();

  const [peptideId, setPeptideId] = useState(initial?.peptideId ?? peptides[0]?.id ?? "");
  const [name, setName] = useState(initial?.name ?? "");
  const [protocolNotes, setProtocolNotes] = useState(initial?.notes ?? "");
  const [doseMcg, setDoseMcg] = useState(initial?.doseMcg ?? 500);
  const [mainDoseUnit, setMainDoseUnit] = useState<DoseUnit>(initial?.doseUnit ?? "mcg");
  const [noInventory, setNoInventory] = useState(initial?.noInventory ?? false);
  const [kind, setKind] = useState<ScheduleKind>(initial?.schedule.kind ?? "interval-days");
  const [intervalDays, setIntervalDays] = useState(initial?.schedule.intervalDays ?? 7);
  const [daysOfWeek, setDaysOfWeek] = useState<number[]>(initial?.schedule.daysOfWeek ?? [1]);
  const [times, setTimes] = useState<string[]>(() => scheduleTimes(initial?.schedule ?? {
    kind: "daily",
  }));
  // Weights beside `times`, entry for entry, or absent for an even split.
  const [shares, setShares] = useState<number[] | undefined>(() => {
    if (!initial?.schedule.doseShares) return undefined;
    const byTime = timeShares(initial.schedule);
    return scheduleTimes(initial.schedule).map((time) => byTime.get(time) ?? 1);
  });
  const [startedAt, setStartedAt] = useState(() => initial?.startedAt ?? Date.now());
  const [cycleOn, setCycleOn] = useState(initial?.schedule.cycleWeeksOn ?? 0);
  const [cycleOff, setCycleOff] = useState(initial?.schedule.cycleWeeksOff ?? 0);
  const [sites, setSites] = useState<InjectionSite[]>(initial?.sites ?? []);

  // How the dose is decided. Three mutually exclusive answers, so one control
  // rather than a set of switches that could contradict each other.
  const [planMode, setPlanMode] = useState<PlanMode>(() => {
    if (initial?.phases?.length) return "phases";
    if (initial?.titration?.length) return "titration";
    return "fixed";
  });
  const [phases, setPhases] = useState<ProtocolPhase[]>(
    () => initial?.phases ?? [{ step: 1, doseMcg: initial?.doseMcg ?? 500, weeks: 4 }]);
  const [doseUnit, setDoseUnit] = useState<DoseUnit>(() =>
    (initial?.phases ?? []).some((p) => p.doseMcg >= 1000) ? "mg" : "mcg");

  // A saved protocol stores the titration steps, not the id of the plan they
  // came from, so the plan has to be recognised by its contents.
  const [titrationId, setTitrationId] = useState(() => {
    if (!initial?.titration?.length) return "";
    const owner = peptides.find((x) => x.id === initial.peptideId);
    const match = owner?.titrations?.find((t) => sameSteps(t.steps, initial.titration!));
    return match ? match.id : EXISTING_TITRATION;
  });

  const peptide = peptides.find((p) => p.id === peptideId);
  const titration = peptide?.titrations?.find((t) => t.id === titrationId);

  const usingPhases = planMode === "phases";
  const keepingExisting =
    planMode === "titration" && titrationId === EXISTING_TITRATION && !!initial?.titration?.length;

  const titrationSteps =
    planMode !== "titration"
      ? undefined
      : titration
        ? titration.steps
        : keepingExisting
          ? initial!.titration
          : undefined;
  const titrationAutoAdvance = titration ? true : keepingExisting ? initial!.titrationAutoAdvance : false;

  // Phases and titrations both fix the starting dose, so the plain dose field
  // has nothing left to decide and says so rather than accepting a contradiction.
  const lockedDose = usingPhases ? phases[0]?.doseMcg : titrationSteps?.[0]?.doseMcg;

  /*
   * The route is asked about now, and it has to be.
   *
   * It used to be inferred: an unchanged peptide kept what the protocol was
   * saved with and a changed one took the library's first route. That was fine
   * while every dose went through a syringe. Three compounds in the library name
   * intranasal, so filling a spray bottle with any of the others produced a
   * bottle that no protocol could be written against and no dose could be
   * logged from.
   *
   * The choices are the library's, plus intranasal once a bottle of this
   * compound exists. Evidence rather than permission.
   */
  const routes = useMemo(
    () => routeChoices(peptide?.routes ?? [], vials, peptideId, peptide?.preparation),
    [peptide?.routes, peptide?.preparation, vials, peptideId]);

  const [route, setRoute] = useState<Route>(initial?.route ?? "subcutaneous");

  // A route the new compound does not offer cannot stand, so it falls back to
  // that compound's first rather than silently staying wrong.
  useEffect(() => {
    if (!routes.includes(route)) setRoute(routes[0] ?? "subcutaneous");
  }, [routes, route]);

  const schedule: Schedule = useMemo(() => {
    // A half-typed or emptied field is not a time. Sorted here so that the
    // stored single time is the earliest one rather than whichever was typed
    // first, and so that a protocol with one time keeps exactly the shape it
    // had before any of this existed.
    const { timesOfDay: clean, doseShares } = tidyTimes(times, shares);

    return {
      kind,
      intervalDays: kind === "interval-days" ? intervalDays : undefined,
      daysOfWeek: kind === "days-of-week" ? daysOfWeek : undefined,
      /*
       * Unreachable now that the save is refused while a time field is empty,
       * and kept as a floor rather than a decision. It is what made a plan
       * report an hour nobody chose.
       */
      timeOfDay: kind === "as-needed" ? undefined : (clean[0] ?? "09:00"),
      timesOfDay: kind === "as-needed" || clean.length < 2 ? undefined : clean,
      doseShares: kind === "as-needed" || clean.length < 2 ? undefined : doseShares,
      cycleWeeksOn: cycleOn || undefined,
      cycleWeeksOff: cycleOff || undefined,
    };
  }, [kind, intervalDays, daysOfWeek, times, shares, cycleOn, cycleOff]);

  /**
   * A time field somewhere is empty.
   *
   * Adding a time starts an empty field, so this is an ordinary state while
   * typing and the save is what must refuse it. It used to be written as
   * 09:00, in the protocol and in every band, and on the card that hour is
   * indistinguishable from one somebody picked.
   */
  const missingTime =
    (kind !== "as-needed" && !everyTimeFilled(times)) ||
    (usingPhases &&
      phases.some(
        (p) =>
          p.schedule != null &&
          p.schedule.kind !== "as-needed" &&
          p.schedule.timesOfDay != null &&
          !everyTimeFilled(p.schedule.timesOfDay)));

  /**
   * True when a saved protocol's timing is being moved. Adherence and progress
   * count expected doses by replaying the current schedule over past dates, so
   * this is the one edit that reaches backwards.
   */
  const rewritesHistory =
    !!initial &&
    (!sameSchedule(schedule, initial.schedule) ||
      startedAt !== initial.startedAt ||
      !samePhases(usingPhases ? phases : undefined, initial.phases));

  /**
   * The protocol as currently described by the form, so the projection below
   * answers "what would this do" while the dose and interval are still being
   * chosen. That is when the answer is worth having.
   */
  const draft: Protocol = useMemo(
    () => ({
      id: initial?.id ?? "draft",
      profileId: initial?.profileId ?? "draft",
      peptideId,
      name: name.trim() || "draft",
      active: initial?.active ?? true,
      startedAt,
      doseMcg: lockedDose ?? doseMcg,
      route,
      schedule,
      titration: titrationSteps,
      titrationAutoAdvance,
      phases: usingPhases ? phases : undefined,
      doseUnit: mainDoseUnit !== "mcg" ? mainDoseUnit : undefined,
      noInventory: noInventory || undefined,
    }),
    [
      initial,
      peptideId,
      name,
      startedAt,
      lockedDose,
      doseMcg,
      route,
      schedule,
      usingPhases,
      phases,
      titrationSteps,
      titrationAutoAdvance,
      mainDoseUnit,
      noInventory,
    ]);

  function pick(id: string) {
    setPeptideId(id);
    setTitrationId("");
    const p = peptides.find((x) => x.id === id);
    const range = p?.doseRanges[0];
    if (range) {
      setDoseMcg(Math.round((range.lowMcg + range.highMcg) / 2));
      // Match the schedule to how the compound is actually dosed.
      if (range.perWeek >= 7) {
        setKind("daily");
      } else if (range.perWeek > 0) {
        setKind("interval-days");
        setIntervalDays(Math.max(1, Math.round(7 / range.perWeek)));
      }
    }
  }

  return (
    <Card className="space-y-4 p-4">
      <SectionLabel>{initial ? t("plan_edit_protocol") : t("plan_new_protocol_form")}</SectionLabel>

      <Field label={t("plan_peptide")}>
        <Select value={peptideId} onChange={(e) => pick(e.target.value)}>
          {peptides.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </Select>
        <AddCompoundInline onCreated={(p) => pick(p.id)} />
      </Field>

      {routes.length > 1 && (
        <Field
          label={t("plan_route")}
          hint={route === "intranasal" ? t("plan_route_hint_nasal") : t("plan_route_hint")}
        >
          <Select value={route} onChange={(e) => setRoute(e.target.value as Route)}>
            {routes.map((r) => (
              <option key={r} value={r}>
                {ROUTE_LABEL[r]}
              </option>
            ))}
          </Select>
        </Field>
      )}

      <Field
        label={t("plan_how_dose_decided")}
        hint={
          planMode === "phases"
            ? t("plan_mode_hint_phases")
            : planMode === "titration"
              ? t("plan_mode_hint_titration")
              : t("plan_mode_hint_fixed")
        }
      >
        <Segmented
          ariaLabel={t("plan_dose_plan")}
          options={[
            { value: "fixed", label: t("plan_fixed_short") },
            { value: "titration", label: t("plan_titration_short") },
            { value: "phases", label: t("plan_by_weeks") },
          ]}
          value={planMode}
          onChange={setPlanMode}
          className="w-full"
        />
      </Field>

      {planMode === "titration" &&
        ((peptide?.titrations && peptide.titrations.length > 0) || keepingExisting ? (
          <Field
            label={t("plan_titration_plan")}
            hint={titration?.note ?? t("plan_titration_hint")}
          >
            <Select value={titrationId} onChange={(e) => setTitrationId(e.target.value)}>
              <option value="">{t("plan_no_titration")}</option>
              {keepingExisting && (
                <option value={EXISTING_TITRATION}>
                  {t("plan_keep_existing", { n: initial!.titration!.length })}
                </option>
              )}
              {peptide?.titrations?.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}
                </option>
              ))}
            </Select>
          </Field>
        ) : (
          <p className="text-[12.5px] text-[var(--muted)]">
            {t("plan_no_published_titration", { name: peptide?.name ?? t("plan_this_compound") })}
          </p>
        ))}

      {usingPhases && (
        <Field label={t("plan_week_by_week")}>
          <PhaseEditor
            phases={phases}
            onChange={setPhases}
            unit={doseUnit}
            onUnitChange={setDoseUnit}
            protocolSchedule={schedule}
          />
        </Field>
      )}

      <div className="grid gap-4 sm:grid-cols-2">
        {/*
          With a week by week plan the dose is the first band's, so a second
          disabled box showing the same figure in a different unit is one place
          too many to read it from. The bands are directly above.
        */}
        {!usingPhases && (
          <Field
            label={lockedDose !== undefined ? t("plan_starting_dose") : t("plan_dose")}
            hint={
              lockedDose !== undefined
                ? t("plan_dose_set_by_plan", { dose: formatDose(lockedDose) })
                : peptide?.doseRanges[0]
                  ? t("plan_dose_typical", {
                      low: formatDose(peptide.doseRanges[0].lowMcg),
                      high: formatDose(peptide.doseRanges[0].highMcg),
                    })
                  : undefined
            }
          >
            <NumberInput
              value={
                lockedDose != null
                  ? lockedDose
                  : mainDoseUnit === "mg"
                    ? doseMcg / 1000
                    : doseMcg
              }
              min={0}
              step={mainDoseUnit === "mg" ? 0.1 : mainDoseUnit === "IU" ? 50 : 25}
              suffix={mainDoseUnit}
              disabled={lockedDose !== undefined}
              onChange={(e) => {
                const v = Number(e.target.value);
                setDoseMcg(mainDoseUnit === "mg" ? v * 1000 : v);
              }}
            />
            {lockedDose == null && (
              <div className="mt-2 flex gap-1.5">
                {(["mcg", "mg", "IU"] as const).map((u) => (
                  <button
                    key={u}
                    type="button"
                    onClick={() => {
                      if (u !== mainDoseUnit) setMainDoseUnit(u);
                    }}
                    className={`rounded px-2.5 py-1 text-[12px] font-medium transition-colors ${
                      mainDoseUnit === u
                        ? "bg-[var(--tangerine)] text-[#12181a]"
                        : "border border-[var(--line)] text-[var(--muted)] hover:text-[var(--ink)]"
                    }`}
                  >
                    {u}
                  </button>
                ))}
              </div>
            )}
          </Field>
        )}

        <Field label={t("plan_start_date")}>
          <input
            type="date"
            value={toDateInput(startedAt)}
            onChange={(e) => setStartedAt(fromDateInput(e.target.value))}
            className="w-full rounded border border-[var(--line)] bg-[var(--sunken)] px-3 py-2.5 text-[15px] text-[var(--ink)] focus:border-[var(--tangerine)] focus:outline-none"
          />
        </Field>
      </div>

      <Field
        label={t("plan_how_often")}
        hint={usingPhases ? t("plan_how_often_hint") : undefined}
      >
        <Segmented
          ariaLabel={t("plan_schedule_type")}
          options={[
            { value: "daily", label: t("plan_daily") },
            { value: "interval-days", label: t("plan_every_n_days_short") },
            { value: "days-of-week", label: t("plan_set_days") },
            { value: "as-needed", label: t("plan_as_needed") },
          ]}
          value={kind}
          onChange={setKind}
          className="w-full"
        />
      </Field>

      {kind === "interval-days" && (
        <Field label={t("plan_interval")}>
          <NumberInput
            value={intervalDays}
            min={1}
            max={90}
            step={1}
            suffix={t("days")}
            onChange={(e) => setIntervalDays(Number(e.target.value))}
          />
        </Field>
      )}

      {kind === "days-of-week" && (
        <Field label={t("plan_days")}>
          <div className="flex flex-wrap gap-1.5">
            {WEEKDAY_KEYS.map((key, i) => {
              const on = daysOfWeek.includes(i);
              return (
                <button
                  key={key}
                  type="button"
                  aria-pressed={on}
                  onClick={() =>
                    setDaysOfWeek((prev) =>
                      prev.includes(i) ? prev.filter((x) => x !== i) : [...prev, i].sort())
                  }
                  className={`rounded px-3 py-2 text-[13px] transition-colors ${
                    on
                      ? "bg-[var(--tangerine)] font-medium text-[#12181a]"
                      : "border border-[var(--line)] text-[var(--muted)] hover:text-[var(--ink)]"
                  }`}
                >
                  {t(key)}
                </button>
              );
            })}
          </div>
        </Field>
      )}

      {kind !== "as-needed" && (
        <div className="space-y-4">
          {/*
            The amount is only named here when one amount is in force. A plan
            in bands or steps has a different dose in each, and every band
            already spells out its own split, so quoting the first one here
            would be quoting the wrong one for most of the plan.
          */}
          <TimesOfDay
            times={times}
            shares={shares}
            onChange={(next, nextShares, daily) => {
              setTimes(next);
              setShares(nextShares);
              if (daily != null) setDoseMcg(daily);
            }}
            dailyMcg={lockedDose == null ? doseMcg : undefined}
            setsDaily={lockedDose == null}
            unit={mainDoseUnit}
            variant="field"
          />
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label={t("plan_weeks_on")} hint={t("plan_weeks_on_hint")}>
              <NumberInput
                value={cycleOn}
                min={0}
                max={52}
                onChange={(e) => setCycleOn(Number(e.target.value))}
              />
            </Field>
            <Field label={t("plan_weeks_off")}>
              <NumberInput
                value={cycleOff}
                min={0}
                max={52}
                onChange={(e) => setCycleOff(Number(e.target.value))}
              />
            </Field>
          </div>
        </div>
      )}

      <Field
        label={t("plan_sites_label")}
        hint={
          sites.length
            ? t("plan_sites_pinned", { n: sites.length })
            : t("plan_sites_hint_empty")
        }
      >
        <div className="flex flex-col gap-3 sm:flex-row sm:items-start">
          <div className="sm:w-44 sm:shrink-0">
            <SiteMap
              logs={[]}
              multi
              selected={sites}
              onSelect={(s) =>
                setSites((prev) =>
                  prev.includes(s) ? prev.filter((x) => x !== s) : [...prev, s])
              }
            />
          </div>
          <div className="flex flex-1 flex-wrap gap-1.5 self-center">
            {INJECTION_SITES.map((s) => {
              const on = sites.includes(s.id);
              return (
                <button
                  key={s.id}
                  type="button"
                  aria-pressed={on}
                  onClick={() =>
                    setSites((prev) =>
                      prev.includes(s.id) ? prev.filter((x) => x !== s.id) : [...prev, s.id])
                  }
                  className={`rounded px-2.5 py-1.5 text-[12.5px] transition-colors ${
                    on
                      ? "border border-[var(--leaf)] bg-[var(--leaf)]/15 text-[var(--ink)]"
                      : "border border-[var(--line)] text-[var(--muted)] hover:text-[var(--ink)]"
                  }`}
                >
                  {siteLabel(s.id)}
                </button>
              );
            })}
            {sites.length > 0 && (
              <button
                type="button"
                onClick={() => setSites([])}
                className="px-2 py-1.5 text-[12.5px] text-[var(--faint)] underline hover:text-[var(--ink)]"
              >
                {t("plan_clear_sites")}
              </button>
            )}
          </div>
        </div>
      </Field>

      <Field label={t("plan_name_it")} hint={t("plan_name_hint")}>
        <TextInput
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder={peptide ? t("plan_name_example", { name: peptide.name }) : t("plan_name_empty")}
        />
      </Field>

      <Field label={t("plan_dose_note")} hint={t("plan_dose_note_hint")}>
        <Textarea
          value={protocolNotes}
          onChange={(e) => setProtocolNotes(e.target.value)}
          placeholder={t("plan_dose_note_placeholder")}
          rows={2}
        />
      </Field>

      <label className="flex cursor-pointer items-start gap-3 rounded-[var(--r-inner)] border border-[var(--line)] px-3 py-2.5">
        <input
          type="checkbox"
          checked={noInventory}
          onChange={(e) => setNoInventory(e.target.checked)}
          className="mt-0.5 h-4 w-4 rounded accent-[var(--tangerine)]"
        />
        <span className="space-y-0.5">
          <span className="block text-[13.5px] font-medium text-[var(--ink)]">{t("plan_no_inventory")}</span>
          <span className="block text-[12px] text-[var(--muted)]">{t("plan_no_inventory_hint")}</span>
        </span>
      </label>

      <ProjectionPreview protocol={draft} peptide={peptide} />

      {missingTime && (
        <p className="rounded border border-[var(--rose)]/40 px-3 py-2.5 text-[12.5px] leading-snug text-[var(--rose-ink)]">
          {t("times_missing")}
        </p>
      )}

      {rewritesHistory && (
        <p className="rounded border border-[var(--line)] bg-[var(--sunken)] px-3 py-2.5 text-[12.5px] leading-snug text-[var(--muted)]">
          <span className="text-[var(--ink)]">{t("plan_rewrite_title")}</span>{" "}
          {t("plan_rewrite_body")}
        </p>
      )}

      <div className="flex gap-2.5">
        <Button variant="ghost" onClick={onCancel}>
          {t("cancel")}
        </Button>
        <Button
          variant="primary"
          disabled={!peptideId || missingTime}
          onClick={() =>
            onSave({
              peptideId,
              name: name.trim() || t("plan_name_example", { name: peptide?.name ?? t("plan_new_short") }),
              active: initial?.active ?? true,
              endedAt: initial?.endedAt,
              startedAt,
              doseMcg: lockedDose ?? doseMcg,
              route,
              schedule,
              /*
               * Stamped only when the timing actually moved, and left alone
               * otherwise, so renaming a protocol does not tell the app that
               * everything before now is unknowable. A new protocol has no past
               * to be wrong about and so carries nothing.
               */
              scheduleChangedAt: rewritesHistory ? Date.now() : initial?.scheduleChangedAt,
              titration: titrationSteps,
              titrationAutoAdvance,
              phases: usingPhases ? renumberPhases(phases) : undefined,
              sites: sites.length ? sites : undefined,
              notes: protocolNotes.trim() || undefined,
              doseUnit: mainDoseUnit !== "mcg" ? mainDoseUnit : undefined,
              noInventory: noInventory || undefined,
            })
          }
        >
          {initial ? t("plan_save_changes") : t("plan_create_protocol")}
        </Button>
      </div>
    </Card>
  );
}


/**
 * The next fortnight of scheduled doses, merged across every active protocol
 * and grouped by day, so you can see a heavy day coming before it arrives.
 */
function Upcoming() {
  const { t } = useLang();
  const { protocols } = useProfileData();
  const custom = useStore((s) => s.customPeptides);
  const now = Date.now();

  const active = useMemo(() => protocols.filter((p) => p.active), [protocols]);

  /**
   * The same colours the chart on Today uses, from the same assignment.
   *
   * Counting through the protocols here and through the chart's lines there
   * would agree until the first blend or the first compound with no half-life,
   * and then quietly stop agreeing. A colour that means one compound on one
   * screen and another elsewhere is worse than no colour.
   */
  const palette = useMemo(
    () => assignColors(colorSubjects(active, (id) => findPeptide(custom, id), now)),
    [active, custom, now]);

  const days = useMemo(() => {
    const to = endOfLocalDay(now + 13 * 86_400_000);
    const rows = active
      .flatMap((p) =>
        protocolDoseTimesBetween(p, now, to).map((at) => ({
          at,
          protocolId: p.id,
          peptideId: p.peptideId,
          name: findPeptide(custom, p.peptideId)?.name ?? p.peptideId,
          route: p.route,
          doseMcg: scheduledDoseMcg(p, at),
        })))
      .sort((a, b) => a.at - b.at);

    const map = new Map<number, typeof rows>();
    for (const r of rows) {
      const d = new Date(r.at);
      d.setHours(0, 0, 0, 0);
      const key = d.getTime();
      if (!map.has(key)) map.set(key, []);
      map.get(key)!.push(r);
    }
    return [...map.entries()].sort((a, b) => a[0] - b[0]);
  }, [active, custom, now]);

  if (!days.length) return null;

  return (
    <Card className="p-4">
      <SectionLabel>{t("plan_next_two_weeks")}</SectionLabel>
      <ul className="space-y-1">
        {days.map(([day, rows]) => (
          <li key={day} className="flex gap-3 rounded px-2 py-2 odd:bg-[var(--sunken)]/40">
            <span className="w-20 shrink-0 pt-0.5 text-[12px] text-[var(--faint)]">
              {formatWeekday(day)} {formatDate(day)}
            </span>
            <div className="flex min-w-0 flex-1 flex-wrap gap-x-4 gap-y-1">
              {rows.map((r, i) => {
                const color = palette.byProtocol.get(r.protocolId);
                return (
                  <span key={i} className="flex items-center gap-1.5 text-[13px]">
                    <span className="tnum font-mono text-[var(--faint)]">{formatTime(r.at)}</span>
                    {color && (
                      <span
                        className="h-2 w-2 shrink-0 rounded-full"
                        style={{ background: color }}
                      />
                    )}
                    <span style={color ? { color } : undefined} className="font-medium">
                      {r.name}
                    </span>
                    {/*
                      The amount used to be tangerine for everything, and
                      tangerine is one of the compound colours, so a compound
                      that happened to be tangerine sat beside an amount in the
                      same colour meaning something else entirely. Neutral now:
                      the colour says which compound, the figure says how much.
                    */}
                    <span className="tnum font-mono text-[var(--ink)]">
                      {formatDose(r.doseMcg)}
                    </span>
                    <DoseMarks
                      peptideId={r.peptideId}
                      doseMcg={r.doseMcg}
                      nowMs={now}
                      route={r.route}
                      className="text-[12px] text-[var(--faint)]"
                    />
                  </span>
                );
              })}
            </div>
          </li>
        ))}
      </ul>
    </Card>
  );
}
