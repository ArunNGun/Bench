"use client";
import { useLang } from "@/lib/i18n";

import { useEffect, useMemo, useState } from "react";
import { Trash2, X } from "lucide-react";
import { Badge, Button, Callout, Card, Field, NumberInput, Segmented, Select, TONE_SOLID, Textarea, useBackdropDismiss } from "./ui";
import Link from "next/link";
import { HelpNote } from "./HelpNote";
import { FEELING_TONE } from "@/lib/calc/feeling";
import { Syringe } from "./Syringe";
import { SiteMap } from "./SiteMap";
import { BlendBreakdown } from "./BlendBreakdown";
import { isBlend } from "@/lib/calc/blend";
import { allPeptides, findPeptide, useProfileData, useStore, vialStatus } from "@/lib/store";
import { AddCompoundInline } from "./AddCompoundInline";
import {
  containerForDose,
  drawableVials,
  pickVialForDose,
  stockFor,
  vialRemainingMcg,
} from "@/lib/calc/inventory";
import { isPack, mcgForTablets, mcgPerTablet, tabletsForDose, tabletsRemaining } from "@/lib/calc/tablet";
import {
  defaultRoute,
  mcgForSprays,
  mcgPerSpray,
  mlForSprays,
  routeChoices,
  spraysForDose,
} from "@/lib/calc/spray";
import { routeHasSite, suggestSite } from "@/lib/calc/sites";
import {
  calculateDraw,
  concentration,
  doseFromUnits,
  mcgPerUnitOfScale,
  mgToMcg,
  SYRINGES,
  syringeById,
  syringeForLog,
  unitsFromDose,
  type SyringeScale,
} from "@/lib/calc/reconstitution";
import { protocolDosesPerWeek, scheduledDoseNearMcg } from "@/lib/calc/schedule";
import {
  COMMON_SIDE_EFFECTS,
  FEELING_LABELS,
  INJECTION_SITES,
  ROUTE_LABEL,
  type InjectionSite,
  type Protocol,
  type Route,
} from "@/lib/types";

import { formatDose, fromDateTimeLocal, siteLabel, toDateTimeLocal, trim } from "@/lib/format";

/**
 * Logging a dose. Opens as a bottom sheet on mobile and a centred panel on
 * desktop, because on a phone this gets used one-handed right after injecting.
 */
/**
 * An explicit "this dose belongs to no plan", as distinct from "nothing picked
 * yet". Without the distinction there is no way to record a one-off dose of a
 * compound you also have a protocol for.
 */
const NO_PROTOCOL = "none";

export function LogDoseSheet({
  open,
  onClose,
  defaultPeptideId,
  editId,
  anySite,
}: {
  open: boolean;
  onClose: () => void;
  defaultPeptideId?: string;
  /** Editing an existing dose rather than recording a new one. */
  editId?: string;
  /**
   * Open with every site on offer rather than only the protocol's pinned ones.
   *
   * For the one way in that has already said so: the "All sites" row at the
   * foot of the site panel on the overview. That row exists for the sites a
   * protocol has not pinned, and it used to open this form restricted to the
   * pinned ones, so the next thing anybody did was press "Inject somewhere
   * else" to undo it. Every other way in keeps the pinned list, which is where
   * rotation by plan belongs.
   */
  anySite?: boolean;
}) {
  const { t } = useLang();
  const custom = useStore((s) => s.customPeptides);
  const { protocols, vials, logs } = useProfileData();
  const settings = useStore((s) => s.settings);
  const addLog = useStore((s) => s.addLog);
  const updateLog = useStore((s) => s.updateLog);
  const removeLog = useStore((s) => s.removeLog);
  const editing = editId ? logs.find((l) => l.id === editId) : undefined;
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [feeling, setFeeling] = useState<number | undefined>();
  const [effects, setEffects] = useState<string[]>([]);

  const peptides = useMemo(() => allPeptides(custom), [custom]);

  /**
   * Fill the form from a protocol: its dose, its route, a vial that can supply
   * it and the site it is due to rotate to.
   *
   * Shared by both directions of the pair of dropdowns, so picking a protocol
   * and picking a peptide that happens to have one cannot drift apart.
   */
  /**
   * The rule above, asked with a peptide id rather than with a peptide.
   *
   * These handlers run before the render that computes `container`, so they
   * have to ask for themselves. They ask the same function.
   */
  const containerFor = (forPeptideId: string, forRoute: Route) =>
    containerForDose(findPeptide(custom, forPeptideId)?.preparation, forRoute);

  function applyProtocol(proto: Protocol | undefined, forPeptideId: string, atMs: number) {
    const dose = proto ? scheduledDoseNearMcg(proto, atMs) : 0;
    /*
     * A protocol says how it is taken. Without one, the stock says it instead:
     * if the only thing on the shelf for this compound is a spray bottle, the
     * dose being recorded is a nasal one, and defaulting to a syringe would put
     * the person in front of a form asking for units and a site with no vial to
     * draw from.
     */
    const onlySpray =
      !proto &&
      !pickVialForDose(vials, forPeptideId, dose, atMs, "vial") &&
      !!pickVialForDose(vials, forPeptideId, dose, atMs, "spray");
    const nextRoute =
      proto?.route ?? defaultRoute(findPeptide(custom, forPeptideId)?.preparation, onlySpray);
    setDoseMcg(dose);
    setRoute(nextRoute);
    // A nasal protocol draws from a bottle and never from a vial, and a
    // compound sold as tablets comes out of a pack whatever the route says, so
    // the container is decided by the rule rather than by whatever is nearest.
    setVialId(
      pickVialForDose(vials, forPeptideId, dose, atMs, containerFor(forPeptideId, nextRoute))
        ?.id ?? "");
    setSiteOverride(false);
    setSite(suggestSite(logs.filter((l) => l.peptideId === forPeptideId), atMs, 14, proto?.sites));
  }

  /** Selecting a compound, from the dropdown or straight after creating one. */
  function choosePeptide(id: string) {
    setPeptideId(id);
    // A protocol for a different compound cannot survive the change, so the
    // pick falls back to this peptide's own protocol or to none at all.
    const proto = protocols.find((p) => p.active && p.peptideId === id);
    setProtocolId(proto?.id ?? NO_PROTOCOL);
    applyProtocol(proto, id, at);
  }

  /**
   * Changing the route by hand, which also changes where the dose comes from.
   *
   * The container follows the route, and it has to follow it here rather than
   * only at the moment a protocol is chosen. Switching to a nasal dose with a
   * vial already selected used to leave that vial selected: it disappeared from
   * the list, so the dropdown read blank, and saving drew an injection's worth
   * of mass out of a vial for a dose that went up a nose.
   */
  function chooseRoute(next: Route) {
    setRoute(next);
    setVialId(
      pickVialForDose(vials, peptideId, doseMcg, at, containerFor(peptideId, next))?.id ?? "");
  }

  /**
   * Selecting a protocol, which is the short way in: the compound and the dose
   * both follow from it, so the peptide dropdown never has to be visited.
   */
  function chooseProtocol(id: string) {
    setProtocolId(id);
    if (id === NO_PROTOCOL) return;

    const proto = protocols.find((p) => p.id === id);
    if (!proto) return;

    setPeptideId(proto.peptideId);
    applyProtocol(proto, proto.peptideId, at);
  }

  const [peptideId, setPeptideId] = useState(defaultPeptideId ?? peptides[0]?.id ?? "");
  const [doseMcg, setDoseMcg] = useState(0);
  const [at, setAt] = useState(() => Date.now());
  const [site, setSite] = useState<InjectionSite | "">("");
  const [route, setRoute] = useState<Route>("subcutaneous");
  const [vialId, setVialId] = useState("");
  const [syringeId, setSyringeId] = useState(settings.defaultSyringeId ?? "u100-0.5");
  const [units, setUnits] = useState(0);
  const [notes, setNotes] = useState("");
  const [skipped, setSkipped] = useState(false);
  /** Whether the dose field is showing mg or mcg. Internally always mcg. */
  const [doseUnit, setDoseUnit] = useState<"mcg" | "mg">("mcg");
  // Lets the pinned set be bypassed when the shot actually went elsewhere.
  const [siteOverride, setSiteOverride] = useState(false);
  const [protocolId, setProtocolId] = useState(NO_PROTOCOL);

  const peptide = findPeptide(custom, peptideId);

  /**
   * Every running protocol, across all compounds, because the point of this
   * dropdown is to reach a dose without deciding on the peptide first. More
   * than one protocol can run the same peptide on different schedules, and
   * they appear separately for exactly that reason.
   */
  const activeProtocols = useMemo(
    () => protocols.filter((p) => p.active),
    [protocols]);

  /**
   * Explicit rather than inferred. An empty pick used to fall through to the
   * first protocol for the peptide, which left no way to record a dose taken
   * outside any plan.
   */
  const protocol = protocolId === NO_PROTOCOL
    ? undefined
    : protocols.find((p) => p.id === protocolId);
  const syringe = syringeById(syringeId) ?? SYRINGES[2];

  /*
   * A nasal dose has almost nothing in common with an injection at the moment
   * of taking it. No barrel, no marks, no site, and a count of presses rather
   * than a volume. Rather than a second form, the half of this one that is
   * about a syringe stands down, which keeps the compound, the dose, the time,
   * the notes and how you feel in one place.
   */
  const nasal = route === "intranasal";

  /*
   * Tablets stand the same half of the form down, for the same reason and on a
   * different test. A nasal dose is known by its route; a tablet is known by
   * how the compound is sold, because "oral" also covers a solution somebody
   * swallows out of a syringe, and that one does want a barrel. The pack is
   * therefore chosen by the preparation rather than by the route.
   */
  const tablets = peptide?.preparation === "tablet";
  /** No barrel, no marks. */
  const noBarrel = nasal || tablets;
  /**
   * Whether this dose goes into tissue, which is what a site is about.
   *
   * Not the same test as `noBarrel`, close as the two look: an oral solution
   * is drawn up with a syringe and swallowed, so it has a barrel and no site.
   */
  const hasSite = routeHasSite(route);
  const container = containerForDose(peptide?.preparation, route);
  const noInventory = protocol?.noInventory ?? false;
  const protocolUnit = protocol?.doseUnit;

  /*
   * What the library says, plus intranasal once a spray bottle of this compound
   * exists. Three compounds name that route, so without this a bottle made from
   * any of the others could not be logged from at all: the route it needs was
   * never on offer.
   */
  const routes = useMemo(
    () => routeChoices(peptide?.routes ?? [], vials, peptideId, peptide?.preparation),
    [peptide?.routes, peptide?.preparation, vials, peptideId]);

  // Sites pinned to this protocol, if any were chosen when it was set up.
  // Memoised so the identity is stable across renders, it feeds hook deps.
  const pinned = useMemo(() => protocol?.sites ?? [], [protocol?.sites]);
  const siteChoices = useMemo(
    () =>
      pinned.length && !siteOverride
        ? INJECTION_SITES.filter((s) => pinned.includes(s.id))
        : INJECTION_SITES,
    [pinned, siteOverride]);

  const peptideLogs = useMemo(
    () => logs.filter((l) => l.peptideId === peptideId),
    [logs, peptideId]);

  // Every vial that could supply this dose, open or still sealed. Restricting
  // this to reconstituted vials is what stopped stock from moving.
  //
  // The same list the picker chooses from, so the vial it pre-selects is always
  // among the options. An open vial past its date is in it, marked as such.
  const usableVials = useMemo(
    () => drawableVials(vials, peptideId, Date.now(), container),
    [vials, peptideId, container]);

  // Reset the form each time it opens, prefilled from the protocol.
  useEffect(() => {
    if (!open) return;
    setConfirmDelete(false);

    // Editing loads the recorded values verbatim rather than the protocol's.
    if (editing) {
      setPeptideId(editing.peptideId);
      setProtocolId(editing.protocolId ?? NO_PROTOCOL);
      setDoseMcg(editing.doseMcg);
      setAt(editing.at);
      setRoute(editing.route);
      setSite(editing.site ?? "");
      setVialId(editing.vialId ?? "");
      setNotes(editing.notes ?? "");
      setSkipped(!!editing.skipped);
      setFeeling(editing.feeling);
      setEffects(editing.sideEffects ?? []);
      setSiteOverride(true);
      const spec = syringeForLog(editing, settings.defaultSyringeId);
      if (spec) setSyringeId(spec.id);
      return;
    }

    const id = defaultPeptideId ?? peptides[0]?.id ?? "";
    setPeptideId(id);
    setAt(Date.now());
    setNotes("");
    setSkipped(false);
    setSite("");
    setSiteOverride(false);
    const proto = protocols.find((p) => p.active && p.peptideId === id);
    setProtocolId(proto?.id ?? NO_PROTOCOL);
    // Suggests the site used least recently, so rotation happens by default.
    applyProtocol(proto, id, Date.now());
    // After it, because applyProtocol is also what every protocol change runs
    // and it puts the pinned list back each time.
    if (anySite) setSiteOverride(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, defaultPeptideId, editId, anySite]);

  // If a pinned set is in force and the current pick falls outside it, treat
  // that as an override rather than silently logging the wrong site.
  useEffect(() => {
    if (!open || siteOverride || !pinned.length || !site) return;
    if (!pinned.includes(site)) setSiteOverride(true);
  }, [open, site, pinned, siteOverride]);

  const vial = vials.find((v) => v.id === vialId);

  // What the stock looks like once this dose is taken. This is the number the
  // user actually wants: how many more of these are left.
  const stock = stockFor(vials, peptideId, doseMcg, at, container);
  const willDeplete = !skipped && !!vialId && doseMcg > 0;
  const dosesAfter = Math.max(0, stock.dosesRemaining - (willDeplete ? 1 : 0));
  const vialLeftAfter = vial
    ? Math.max(0, vialRemainingMcg(vial) - (willDeplete ? doseMcg : 0))
    : 0;
  const vialDosesAfter = doseMcg > 0 ? Math.floor(vialLeftAfter / doseMcg) : 0;

  // Marks only mean something once the vial has a concentration.
  const concMcgPerMl =
    vial && vial.diluentMl ? concentration(mgToMcg(vial.strengthMg), vial.diluentMl) : NaN;
  const canConvert = Number.isFinite(concMcgPerMl) && concMcgPerMl > 0;

  /** Dose is the source of truth; the barrel reading follows it. */
  function setDoseAndUnits(mcg: number) {
    setDoseMcg(mcg);
    setUnits(canConvert ? unitsFromDose(mcg, concMcgPerMl, syringe.scale) : 0);
  }

  /** ...and the reverse, for when a reading is taken off the barrel. */
  function setUnitsAndDose(u: number) {
    setUnits(u);
    // Round to a hundredth of a microgram, a raw float here reads as noise.
    if (canConvert) setDoseMcg(Number(doseFromUnits(u, concMcgPerMl, syringe.scale).toFixed(2)));
  }

  /** Switching barrel keeps the dose fixed and re-reads the units. */
  function setScale(next: SyringeScale) {
    const spec =
      SYRINGES.find((s) => s.scale === next && s.capacityMl === syringe.capacityMl) ??
      SYRINGES.find((s) => s.scale === next)!;
    setSyringeId(spec.id);
    setUnits(canConvert ? unitsFromDose(doseMcg, concMcgPerMl, next) : 0);
  }

  // Recompute the reading whenever the vial or barrel changes under the dose.
  useEffect(() => {
    if (!open) return;
    setUnits(canConvert ? unitsFromDose(doseMcg, concMcgPerMl, syringe.scale) : 0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, vialId, syringeId, concMcgPerMl]);

  /*
   * A syringe reading, and only for a syringe. A spray bottle has a
   * concentration and would happily produce units and a barrel scale, and
   * recording those against a dose that went up a nose would be a number
   * nobody could act on and nobody asked for.
   */
  const draw =
    !noBarrel && vial && vial.diluentMl
      ? calculateDraw({
          vialMcg: mgToMcg(vial.strengthMg),
          diluentMl: vial.diluentMl,
          doseMcg,
          syringe,
        })
      : null;

  /*
   * The reading for a nasal dose, recorded rather than recomputed later.
   *
   * The form has shown presses since sprays arrived, and then wrote nothing
   * down, so the Log had only micrograms to show for a dose measured in pumps.
   * Working it out afterwards from the bottle would be answering with today's
   * concentration a question about last Tuesday's.
   */
  /*
   * The count of tablets this dose was, recorded rather than worked out later.
   * Same reasoning as the presses below it: the pack can be replaced by one
   * with a different tablet size, and a count derived afterwards would answer
   * with today's pack a question about last Tuesday's.
   */
  const tabletCount =
    tablets && vial && tabletsForDose(vial, doseMcg) > 0
      ? Number(tabletsForDose(vial, doseMcg).toFixed(3))
      : undefined;

  const nasalPresses =
    nasal && vial && spraysForDose(vial, doseMcg) > 0
      ? spraysForDose(vial, doseMcg)
      : // A bottle that has not been made up yet gives zero presses, which is
        // the absence of a reading rather than a reading of none.
        undefined;

  // Above the early return, because it holds a ref and a hook that only runs
  // sometimes is a hook that changes order between renders.
  const dismiss = useBackdropDismiss(onClose);

  if (!open) return null;

  function save() {
    if (!peptideId || (!skipped && !(doseMcg > 0))) return;

    if (editing) {
      updateLog(editing.id, {
        peptideId,
        protocolId: protocol?.id,
        at,
        doseMcg,
        route,
        // A dose that went nowhere near tissue carries no site, whatever the
        // form had suggested before the route was settled. A skipped one went
        // nowhere at all, and its site was landing in the Log as if it had.
        site: (hasSite && !skipped && site) || undefined,
        vialId: vialId || undefined,
        volumeMl: draw?.volumeRoundedMl,
        units: draw?.unitsRounded,
        presses: nasalPresses,
        tablets: tabletCount,
        // Both, and the id is the one that carries the capacity and the marks.
        // Scale stays because it is what the Log reads and what the CSV exports.
        syringeId: draw ? syringe.id : undefined,
        syringeScale: draw ? syringe.scale : undefined,
        skipped: skipped || undefined,
        notes: notes.trim() || undefined,
        feeling,
        sideEffects: effects.length ? effects : undefined,
      });
      onClose();
      return;
    }

    addLog({
      peptideId,
      protocolId: protocol?.id,
      at,
      doseMcg,
      route,
      site: (hasSite && !skipped && site) || undefined,
      vialId: vialId || undefined,
      volumeMl: draw?.volumeRoundedMl,
      units: draw?.unitsRounded,
      presses: nasalPresses,
      tablets: tabletCount,
      syringeId: draw ? syringe.id : undefined,
      syringeScale: draw ? syringe.scale : undefined,
      skipped: skipped || undefined,
      notes: notes.trim() || undefined,
      feeling,
      sideEffects: effects.length ? effects : undefined,
    });
    onClose();
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/55 backdrop-blur-[2px] sm:items-center"
      {...dismiss}
    >
      {/*
        No stopPropagation here any more. The backdrop now asks whether the
        press both started and ended on itself, which a click inside this card
        never does, so a second mechanism for the same job would only be
        somewhere else to look when it goes wrong.
      */}
      <Card
        className="max-h-[92dvh] w-full max-w-lg overflow-y-auto rounded-b-none sm:rounded"
        role="dialog"
        aria-modal="true"
        aria-label={t("log_dose_sheet_title")}
        style={{ paddingBottom: "env(safe-area-inset-bottom)" }}
      >
        <div className="sticky top-0 z-10 flex items-center gap-3 border-b border-[var(--line)] bg-[var(--card)] px-4 py-3">
          <h2 className="text-[16px] font-bold text-[var(--ink)]">
            {editing ? t("log_edit_dose_title") : t("log_log_a_dose")}
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label={t("close")}
            className="ml-auto text-[var(--muted)] hover:text-[var(--ink)]"
          >
            <X size={18} />
          </button>
        </div>

        <div className="space-y-4 p-4">
          {/*
            The protocol comes first because it answers the compound and the
            dose together, which is what someone recording a planned dose
            already knows. The peptide dropdown stays below it, still free, for
            the dose that belongs to no plan.
          */}
          {(activeProtocols.length > 0 || protocol) && (
            <Field
              label={t("log_protocol")}
              hint={
                protocol
                  ? t("log_protocol_sets")
                  : t("log_outside_plan")
              }
            >
              <Select value={protocolId} onChange={(e) => chooseProtocol(e.target.value)}>
                <option value={NO_PROTOCOL}>{t("log_no_protocol")}</option>
                {activeProtocols.map((p) => (
                  <option key={p.id} value={p.id}>
                    {findPeptide(custom, p.peptideId)?.name ?? p.peptideId}, {p.name},{" "}
                    {formatDose(scheduledDoseNearMcg(p, at))}
                  </option>
                ))}
                {/*
                  Editing an old dose can point at a protocol that has since
                  been paused or deleted. Listing it keeps the dropdown honest
                  about what the log actually says.
                */}
                {protocol && !protocol.active && (
                  <option value={protocol.id}>
                    {t("log_protocol_stopped", {
                      peptide: findPeptide(custom, protocol.peptideId)?.name ?? protocol.peptideId,
                      name: protocol.name,
                    })}
                  </option>
                )}
              </Select>
            </Field>
          )}

          <Field label={t("plan_peptide")}>
            <Select value={peptideId} onChange={(e) => choosePeptide(e.target.value)}>
              {peptides.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </Select>
            <AddCompoundInline onCreated={(p) => choosePeptide(p.id)} />
          </Field>

          <div className="grid gap-4 sm:grid-cols-2">
            <Field
              label={t("plan_dose")}
              hint={
                <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
                  {protocol && (
                    <span>{t("log_protocol_calls_for", { dose: formatDose(scheduledDoseNearMcg(protocol, at)) })}</span>
                  )}
                  {protocolUnit !== "IU" && (
                  <button
                    type="button"
                    onClick={() => setDoseUnit((u) => (u === "mcg" ? "mg" : "mcg"))}
                    className="rounded-full border border-[var(--line)] px-1.5 py-0.5 text-[10px] font-semibold leading-none text-[var(--muted)] hover:border-[var(--tangerine)] hover:text-[var(--tangerine)] transition-colors"
                    aria-label={t("log_switch_unit", { unit: doseUnit === "mcg" ? "mg" : "mcg" })}
                  >
                    {doseUnit === "mcg" ? t("log_switch_to_mg") : t("log_switch_to_mcg")}
                  </button>
                  )}
                </span>
              }
            >
              <NumberInput
                value={doseUnit === "mg" ? Number((doseMcg / 1000).toFixed(4)) : doseMcg}
                min={0}
                step={protocolUnit === "IU" ? 50 : doseUnit === "mg" ? 0.025 : 25}
                suffix={protocolUnit === "IU" ? "IU" : doseUnit}
                onChange={(e) => {
                  const raw = Number(e.target.value);
                  setDoseAndUnits(doseUnit === "mg" ? raw * 1000 : raw);
                }}
                disabled={skipped}
              />
            </Field>

            {tablets ? (
              /*
                Tablets, which is what a person counts out of a pack. Fractions
                are kept, because a scored tablet really is half a dose, and
                that is where a tablet parts company with a press.
              */
              <Field
                label={t("log_tablets")}
                hint={
                  /*
                    Three states, three sentences. The first version said "add
                    the tablet size to the pack" whether or not there was a pack
                    to add it to, which reads as an instruction with nowhere to
                    carry it out.
                  */
                  !vial
                    ? t("log_tablets_no_pack")
                    : mcgPerTablet(vial) > 0
                      ? t("log_per_tablet_hint", { dose: formatDose(mcgPerTablet(vial)) })
                      : t("log_no_tablet_size")
                }
              >
                <NumberInput
                  value={vial ? trim(tabletsForDose(vial, doseMcg), 2) : ""}
                  min={0}
                  step={0.5}
                  suffix={t("log_tablets_suffix")}
                  placeholder={vial ? undefined : t("log_na")}
                  disabled={skipped || !vial}
                  onChange={(e) => {
                    if (!vial) return;
                    setDoseMcg(Number(mcgForTablets(vial, Number(e.target.value)).toFixed(2)));
                  }}
                />
              </Field>
            ) : nasal ? (
              /*
                Presses, because that is what a person does and counts. Whole
                ones only: a pump delivers its volume or it fails, so half a
                press is a failed dose rather than half a dose.
              */
              <Field
                label={t("log_presses")}
                hint={
                  vial && mcgPerSpray(vial) > 0
                    ? t("log_per_press_hint", {
                        dose: formatDose(mcgPerSpray(vial)),
                        ml: trim(mlForSprays(vial, spraysForDose(vial, doseMcg)), 2),
                      })
                    : t("log_fill_spray_first")
                }
              >
                <NumberInput
                  value={vial ? spraysForDose(vial, doseMcg) : ""}
                  min={0}
                  step={1}
                  suffix={t("log_presses_suffix")}
                  placeholder={vial ? undefined : t("log_na")}
                  disabled={skipped || !vial}
                  onChange={(e) => {
                    if (!vial) return;
                    setDoseMcg(Number(mcgForSprays(vial, Math.round(Number(e.target.value))).toFixed(2)));
                  }}
                />
              </Field>
            ) : (
            <Field
              label={t("log_syringe_units")}
              hint={
                canConvert
                  ? t("log_unit_worth", {
                      mcg: trim(mcgPerUnitOfScale(concMcgPerMl, syringe.scale), 2),
                      marks: t("count_units", { n: syringe.graduationUnits }),
                    })
                  : t("log_reconstitute_first")
              }
            >
              <NumberInput
                value={canConvert ? Number(units.toFixed(2)) : ""}
                min={0}
                step={0.5}
                suffix={t("log_units_suffix")}
                placeholder={canConvert ? undefined : "n/a"}
                disabled={skipped || !canConvert}
                onChange={(e) => setUnitsAndDose(Number(e.target.value))}
              />
            </Field>
            )}
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            {!noBarrel && (
            <Field
              label={t("log_barrel")}
              hint={
                syringe.scale === "U40"
                  ? t("log_u40_hint")
                  : t("log_u100_hint")
              }
            >
              <Segmented
                ariaLabel={t("log_syringe_scale")}
                className="w-full"
                options={[
                  { value: "U100", label: "U-100", hint: "100 units to 1 mL" },
                  { value: "U40", label: "U-40", hint: "40 units to 1 mL, 2.5x the volume per unit" },
                ]}
                value={syringe.scale}
                onChange={(v) => setScale(v as SyringeScale)}
              />
            </Field>
            )}

            <Field label={t("log_when")}>
              <input
                type="datetime-local"
                value={toDateTimeLocal(at)}
                onChange={(e) => setAt(fromDateTimeLocal(e.target.value))}
                className="w-full rounded border border-[var(--line)] bg-[var(--sunken)] px-3 py-2.5 text-[15px] text-[var(--ink)] focus:border-[var(--tangerine)] focus:outline-none"
              />
            </Field>
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <Field label={t("plan_route")}>
              <Select value={route} onChange={(e) => chooseRoute(e.target.value as Route)}>
                {routes.map((r) => (
                  <option key={r} value={r}>
                    {ROUTE_LABEL[r]}
                  </option>
                ))}
              </Select>
            </Field>

            {hasSite && !skipped && (
            <Field
              label={t("log_site_short")}
              hint={
                pinned.length && !siteOverride
                  ? `Rotating through the ${pinned.length} sites pinned to this protocol.`
                  : t("log_green_ring")
              }
            >
              <Select value={site} onChange={(e) => setSite(e.target.value as InjectionSite)}>
                <option value="">{t("log_not_recorded")}</option>
                {siteChoices.map((s) => (
                  <option key={s.id} value={s.id}>
                    {siteLabel(s.id)}
                  </option>
                ))}
              </Select>
            </Field>
            )}
          </div>

          {/*
            Nothing about rotation applies to a nose, a mouth or a skin cream.
            Repeatedly injecting one spot builds tissue that absorbs
            erratically, which is the whole reason this map exists; none of the
            other routes does that, and asking which nostril, or which side a
            tablet went down, would invite a record nobody can act on.
          */}
          {hasSite && !skipped && (
          <div>
            <SiteMap
              logs={peptideLogs}
              selected={site}
              onSelect={(s) => {
                // Tapping a site outside the plan is a deliberate override.
                if (pinned.length && !pinned.includes(s)) setSiteOverride(true);
                setSite(s);
              }}
              allowed={siteOverride ? null : pinned}
              nowMs={at}
            />
            {pinned.length > 0 && (
              <div className="mt-2 text-center">
                <button
                  type="button"
                  onClick={() => setSiteOverride((v) => !v)}
                  className="text-[12px] text-[var(--sky)] underline underline-offset-2 hover:text-[var(--ink)]"
                >
                  {siteOverride
                    ? t("log_back_to_pinned")
                    : t("log_use_any_site")}
                </button>
              </div>
            )}
          </div>
          )}

          {!noInventory && (usableVials.length > 0 ? (
            <Field
              /*
                Three containers, three sets of words. Nothing is drawn out of
                a box of tablets, and the version that said so was one of the
                places where the pack had been added to the model without being
                added to the sentences around it.
              */
              label={nasal ? t("log_sprayed_from") : tablets ? t("log_taken_from") : t("log_drawn_from")}
              hint={t("log_vial_hint", {
                container: nasal
                  ? t("log_container_bottle")
                  : tablets
                    ? t("log_container_pack")
                    : t("log_container_vial"),
              })}
            >
              <Select value={vialId} onChange={(e) => setVialId(e.target.value)}>
                <option value="">{t("log_not_recorded_stock")}</option>
                {usableVials.map((v) => {
                  const st = vialStatus(v);
                  /*
                   * What is left, in the unit this container is counted in.
                   *
                   * The test used to be "has it any diluent", with everything
                   * else called sealed. A pack has no diluent and never will,
                   * so an opened box of tablets read "Sealed" every time it was
                   * offered, however many had been pressed out of it. Reported
                   * as exactly that, by somebody who had just corrected five
                   * doses against the same pack.
                   */
                  const left = isPack(v)
                    ? t("count_tablets", { n: tabletsRemaining(v) })
                    : v.state === "reconstituted" && v.diluentMl
                      ? t("log_ml_left", { ml: trim(st.remainingMl, 2) })
                      : t("stock_sealed");
                  // Offered, and said plainly. The choice is the owner's; the
                  // date is the app's to state.
                  const pastDate = st.expired ? ` · ${t("stock_past_date")}` : "";
                  return (
                    <option key={v.id} value={v.id}>
                      {v.strengthMg} mg · {left} ·{" "}
                      {t("log_mcg_remaining", { mcg: formatDose(st.remainingMcg) })}
                      {pastDate}
                    </option>
                  );
                })}
              </Select>
            </Field>
          ) : (
            <Callout tone="warn">
              {nasal
                ? t("log_no_spray_filled")
                : tablets
                  ? t("log_no_pack_in_stock")
                  : t("log_no_vial_in_stock")}
            </Callout>
          ))}

          {!noInventory && vialId && doseMcg > 0 && !skipped && (
            <div className="rounded border border-[var(--line)] bg-[var(--sunken)]/45 px-3 py-2.5">
              <div className="flex flex-wrap items-baseline gap-x-2 text-[13px]">
                <span className="tnum font-mono text-[17px] text-[var(--tangerine)]">
                  {vialDosesAfter}
                </span>
                <span className="text-[var(--muted)]">
                  {t("log_doses_left_in_vial", { n: vialDosesAfter, dose: formatDose(doseMcg) })}
                </span>
              </div>
              <p className="mt-1 text-[12px] text-[var(--faint)]">
                {t("log_remaining_in_vial", { left: formatDose(vialLeftAfter) })} ·{" "}
                <span className="tnum font-mono">{dosesAfter}</span>{" "}
                {t("log_across_your_stock")}
              </p>
            </div>
          )}

          {draw && !noBarrel && (
            <div className="rounded border border-[var(--line)] bg-[var(--sunken)]/45 p-3">
              <div className="mb-2 flex flex-wrap items-center gap-2">
                <Badge tone="tangerine">
                  {trim(draw.unitsRounded, 2)} {t("log_units_suffix")} ·{" "}
                  {trim(draw.volumeRoundedMl, 3)} mL
                </Badge>
                <Badge>{syringe.scale === "U100" ? "U-100" : "U-40"}</Badge>
                <Select
                  value={syringeId}
                  onChange={(e) => setSyringeId(e.target.value)}
                  className="ml-auto w-auto py-1 text-[12px]"
                  aria-label={t("log_syringe")}
                >
                  {SYRINGES.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.label}
                    </option>
                  ))}
                </Select>
              </div>
              <Syringe spec={syringe} units={draw.unitsRounded} ghostUnits={draw.units} />
            </div>
          )}

          {nasal && vial && mcgPerSpray(vial) > 0 && doseMcg > 0 && !skipped && (
            <div className="rounded border border-[var(--line)] bg-[var(--sunken)]/45 p-3">
              <div className="flex flex-wrap items-center gap-2">
                <Badge tone="grape">
                  {t("log_press_count", { n: spraysForDose(vial, doseMcg) })}
                </Badge>
                <Badge>
                  {trim(mlForSprays(vial, spraysForDose(vial, doseMcg)), 2)} mL ·{" "}
                  {formatDose(mcgForSprays(vial, spraysForDose(vial, doseMcg)))}
                </Badge>
              </div>
              <p className="mt-1.5 text-[12px] leading-relaxed text-[var(--faint)]">
                {t("log_nostrils_note")}
              </p>
            </div>
          )}

          {peptide && isBlend(peptide) && doseMcg > 0 && !skipped && (
            <div className="rounded border border-[var(--line)] bg-[var(--sunken)]/45 p-3">
              <p className="mb-2 text-[12px] text-[var(--muted)]">{t("log_this_dose_delivers")}</p>
              <BlendBreakdown
                blend={peptide}
                doseMcg={doseMcg}
                resolve={(id) => findPeptide(custom, id)}
                dosesPerWeek={protocol ? protocolDosesPerWeek(protocol, at) : undefined}
                compact
              />
            </div>
          )}

          {!skipped && (
            <div className="space-y-3 rounded-[var(--r-inner)] bg-[var(--sunken)] p-3">
              <div>
                <p className="mb-2 text-[13px] font-semibold text-[var(--ink)]">{t("log_how_do_you_feel")}</p>
                <div className="flex gap-1.5">
                  {[1, 2, 3, 4, 5].map((n) => {
                    const on = feeling === n;
                    return (
                      <button
                        key={n}
                        type="button"
                        aria-pressed={on}
                        aria-label={FEELING_LABELS[n]}
                        onClick={() => setFeeling(on ? undefined : n)}
                        className="press flex-1 rounded-[var(--r-btn)] py-2 text-[12px] font-semibold transition-colors"
                        style={{
                          background: on ? TONE_SOLID[FEELING_TONE[n]] : "var(--card)",
                          color: on ? "#fff" : "var(--muted)",
                          border: `1px solid ${on ? "transparent" : "var(--line)"}`,
                        }}
                      >
                        {FEELING_LABELS[n]}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div>
                <p className="mb-2 text-[13px] font-semibold text-[var(--ink)]">
                  {t("log_anything_to_note")}{" "}
                  <span className="font-normal text-[var(--faint)]">{t("optional")}</span>
                </p>
                <div className="flex flex-wrap gap-1.5">
                  {COMMON_SIDE_EFFECTS.map((e) => {
                    const on = effects.includes(e);
                    return (
                      <button
                        key={e}
                        type="button"
                        aria-pressed={on}
                        onClick={() =>
                          setEffects((prev) =>
                            prev.includes(e) ? prev.filter((x) => x !== e) : [...prev, e])
                        }
                        className="press rounded-[var(--r-pill)] px-2.5 py-1.5 text-[12px] font-medium transition-colors"
                        style={{
                          background: on ? "var(--rose-soft)" : "var(--card)",
                          color: on ? "var(--rose-ink)" : "var(--muted)",
                          border: `1px solid ${on ? "transparent" : "var(--line)"}`,
                        }}
                      >
                        {e}
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
          )}

          <Field label={t("labs_notes")}>
            <Textarea
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder={t("log_notes_placeholder")}
            />
          </Field>

          {/*
            Asked for because the phrase is not self-explanatory, and it is
            not: a skip is a record rather than the absence of one, which is
            the opposite of what "skipped" suggests.

            Short on purpose. The full account belongs on the About page, which
            this links to. Two sentences is what fits before the note becomes
            the thing you have to scroll past to reach Save.
          */}
          <HelpNote
            label={t("log_skipped_dose_label")}
            control={
              <label className="flex items-center gap-2.5 text-[13.5px] text-[var(--muted)]">
                <input
                  type="checkbox"
                  checked={skipped}
                  onChange={(e) => setSkipped(e.target.checked)}
                  className="h-4 w-4 accent-[var(--tangerine)]"
                />
                {t("log_record_skipped")}
              </label>
            }
          >
            <p>
              {t("log_skipped_why")}
            </p>
            <p>
              {t("log_skipped_effects")}
            </p>
            <Link
              href="/about#skipped"
              className="block font-semibold text-[var(--mint-ink)] underline decoration-dotted"
            >
              {t("log_what_else")}
            </Link>
          </HelpNote>
        </div>

        <div className="sticky bottom-0 space-y-2.5 border-t border-[var(--line)] bg-[var(--card)] px-4 py-3">
          {confirmDelete && editing && (
            <Callout tone="danger">
              {t("log_delete_returns", { dose: formatDose(editing.doseMcg) })}
            </Callout>
          )}

          <div className="flex gap-2.5">
            {editing && (
              <Button
                variant="danger"
                onClick={() => {
                  if (!confirmDelete) return setConfirmDelete(true);
                  removeLog(editing.id);
                  onClose();
                }}
              >
                <Trash2 size={15} />
                {confirmDelete ? "Confirm" : ""}
              </Button>
            )}
            <Button variant="ghost" onClick={onClose} className="flex-1">
              {t("cancel")}
            </Button>
            <Button variant="primary" onClick={save} className="flex-[2]" disabled={!peptideId}>
              {editing ? t("log_save_changes") : skipped ? t("log_record_skip") : t("log_save_dose")}
            </Button>
          </div>
        </div>
      </Card>
    </div>
  );
}
