/**
 * Shared body-composition helpers used by multiple scale adapters.
 *
 * Most consumer scales provide body-fat / water / muscle / bone directly
 * in their BLE frames.  The helpers here fill in the remaining BodyComposition
 * fields (BMI, BMR, metabolic age, physique rating) from the user profile.
 * BMI and the physique rating are always calculated; BMR and metabolic age are
 * too, unless the adapter passes the scale's own (ScaleBodyComp.bmr and
 * .metabolicAge, D078) with an accepted body fat value and inside their bands.
 */

import type { UserProfile, BodyComposition, ScaleReading } from '../interfaces/scale-adapter.js';
import { createLogger } from '../logger.js';
import { normalizeUuid } from '../ble/types.js';

const biaLog = createLogger('BIA');

export interface ScaleBodyComp {
  fat?: number; // %
  water?: number; // %
  muscle?: number; // %
  bone?: number; // kg
  visceralFat?: number;
  /** The scale's own BMR, kcal (D078). Used only with an accepted body fat value. */
  bmr?: number;
  /** The scale's own body age, years, exported as metabolic age (D078). Same rule. */
  metabolicAge?: number;
  /**
   * The scale's own skeletal muscle, % (#497). Same rule as `bmr`, but never
   * calculated: without an accepted body fat, or outside its band, the payload
   * has no skeletal muscle at all.
   */
  skeletalMuscle?: number;
  /**
   * The scale's segment impedances (#497). Raw measurements, not composition:
   * exported whether or not the rest of the set is accepted, each value on its
   * own, and never estimated.
   */
  segmentImpedance?: SegmentImpedance;
}

/** One body segment's impedance at the two frequencies, in ohm (#497). */
export interface SegmentPair {
  at20kHz: number;
  at100kHz: number;
}

/**
 * The five segments an eight-electrode scale measures (#497). For the QN
 * channels: LH -> leftArm, RH -> rightArm, LF -> leftLeg, RF -> rightLeg,
 * T -> trunk.
 */
export interface SegmentImpedance {
  trunk: SegmentPair;
  leftArm: SegmentPair;
  rightArm: SegmentPair;
  leftLeg: SegmentPair;
  rightLeg: SegmentPair;
}

/** The payload key of each segment at each frequency. */
const SEGMENT_KEYS = {
  trunk: ['impedanceTrunk20kHz', 'impedanceTrunk100kHz'],
  leftArm: ['impedanceLeftArm20kHz', 'impedanceLeftArm100kHz'],
  rightArm: ['impedanceRightArm20kHz', 'impedanceRightArm100kHz'],
  leftLeg: ['impedanceLeftLeg20kHz', 'impedanceLeftLeg100kHz'],
  rightLeg: ['impedanceRightLeg20kHz', 'impedanceRightLeg100kHz'],
} as const satisfies Record<keyof SegmentImpedance, readonly [string, string]>;

type SegmentImpedanceKey = (typeof SEGMENT_KEYS)[keyof SegmentImpedance][number];

/**
 * Exclusive upper bound on a segment impedance (#497): 0xFFFF read in 0.1 ohm,
 * the sentinel of a 16-bit field that measured nothing. No band beyond that:
 * a segment's impedance depends on the electrode path, and the QN channels
 * read higher at 100 kHz than at 20 kHz on the trunk where R-MSC04 reads lower.
 */
export const SEGMENT_IMPEDANCE_SENTINEL_OHM = 6553.5;

/** The segment impedances as flat payload keys, each kept only when it is a measurement. */
function segmentImpedanceKeys(
  seg: SegmentImpedance | undefined,
): Partial<Record<SegmentImpedanceKey, number>> {
  const out: Partial<Record<SegmentImpedanceKey, number>> = {};
  if (!seg) return out;
  for (const segment of Object.keys(SEGMENT_KEYS) as Array<keyof SegmentImpedance>) {
    const [k20, k100] = SEGMENT_KEYS[segment];
    const pair = seg[segment];
    for (const [key, ohm] of [
      [k20, pair?.at20kHz],
      [k100, pair?.at100kHz],
    ] as const) {
      if (typeof ohm === 'number' && ohm > 0 && ohm < SEGMENT_IMPEDANCE_SENTINEL_OHM) {
        out[key] = r2(ohm);
      }
    }
  }
  return out;
}

/**
 * BIA impedance-based body fat estimation (BIA coefficients).
 * Used by scales that report raw impedance instead of pre-computed body fat.
 */
export function computeBiaFat(weight: number, impedance: number, p: UserProfile): number {
  let c1: number, c2: number, c3: number, c4: number;

  if (p.gender === 'male') {
    if (p.isAthlete) {
      [c1, c2, c3, c4] = [0.637, 0.205, -0.18, 12.5];
    } else {
      [c1, c2, c3, c4] = [0.503, 0.165, -0.158, 17.8];
    }
  } else {
    if (p.isAthlete) {
      [c1, c2, c3, c4] = [0.55, 0.18, -0.15, 8.5];
    } else {
      [c1, c2, c3, c4] = [0.49, 0.15, -0.13, 11.5];
    }
  }

  const h2r = p.height ** 2 / impedance;
  let lbm = c1 * h2r + c2 * weight + c3 * p.age + c4;

  if (lbm > weight) lbm = weight * 0.96;

  const bodyFatKg = weight - lbm;
  return Math.max(3, Math.min((bodyFatKg / weight) * 100, 60));
}

/**
 * Impedance band a whole-body foot-to-foot reading has to fall in before it is
 * allowed to drive the BIA equation.
 *
 * Established by the Hutbit adapter in #322 after a unit started publishing
 * nonsense, and re-used by Speediance. Adult foot-to-foot BIA on this class of
 * scale sits between roughly 300 and 900 ohm; the wider bound here rejects a
 * mis-framed notification without second-guessing an unusual body. Every
 * capture-backed impedance in this project is comfortably inside it: 437 ohm on
 * a Beurer (#211), 677 ohm on a Eufy P2, 529 ohm on a Silvergear.
 */
export const IMPEDANCE_MIN_OHM = 150;
export const IMPEDANCE_MAX_OHM = 1200;

/**
 * Whether an impedance may drive any body composition formula at all.
 *
 * The one definition of a usable impedance (ADR D028): the processor applies
 * it to every reading before `computeMetrics()` and replaces a failing value
 * with 0, and `biaFatIfPlausible` applies it again for callers outside the
 * processor. 0 (no measurement), a 0xFFFF sentinel and a mis-scaled field all
 * fail it alike.
 */
export function isPlausibleImpedance(impedance: number): boolean {
  return (
    Number.isFinite(impedance) && impedance >= IMPEDANCE_MIN_OHM && impedance <= IMPEDANCE_MAX_OHM
  );
}

/**
 * How long a GATT session waits for body composition after the weight is
 * final, before it completes with the weight alone (ADR D028, review D-07).
 *
 * A weigh-in in socks, a child or a short step-on gives the scale no
 * bioimpedance, and an adapter whose `isComplete` demanded impedance or a fat
 * value then never produced a reading: the session ran into its timeout and
 * the weigh-in was lost. Adapters that report composition in a later frame
 * than the weight use this as `completionHoldMs`, with `isComplete` on the
 * weight and `isFinal` on the composition, so a weigh-in with composition still
 * resolves the moment it arrives and one without it resolves after this wait.
 *
 * The GATT counterpart of the broadcast `IMPEDANCE_GRACE_MS`, deliberately
 * shorter: it only runs once the scale has already reported a final weight.
 * The length is a judgement, not a measurement, because none of the adapters
 * using it has a capture showing how long their scale takes between the weight
 * and the composition frame.
 */
export const WEIGHT_ONLY_HOLD_MS = 8_000;

/**
 * Upper bound on a body fat percentage this project will publish as measured.
 * Well above any real reading, and well below what a corrupted 16-bit field
 * produces. It rejects rather than clamps: a value this far out is not a
 * measurement to be trimmed, it is a frame that should fall back to the
 * estimate (#405).
 */
const MAX_PLAUSIBLE_FAT_PCT = 75;

/**
 * Upper bounds for the other scale-reported fields (E-15). Like the fat bound,
 * far outside any real body and far inside what a corrupted field produces:
 * total body water runs roughly 35 to 75 %, bone mass a few kilograms, and
 * muscle is a share of body weight.
 */
const MAX_PLAUSIBLE_WATER_PCT = 80;
const MAX_PLAUSIBLE_BONE_KG = 10;
const MAX_PLAUSIBLE_MUSCLE_PCT = 100;

/**
 * Why a scale-reported composition cannot be used, or null when it can (D028).
 *
 * Judged as a WHOLE. The fields describe one body: a water percentage only
 * means something next to the fat percentage it was measured with, so one
 * field that is not a measurement (0, a sentinel) discards the set rather than
 * mixing what is left with an estimate. That mix is how a Yunmai frame with
 * `fat = 0` exported water and muscle for a body with no fat at all.
 *
 * A composition is fat plus, optionally, water, bone and muscle. Water, bone
 * or muscle without fat is rejected for the same reason. `visceralFat` is not
 * part of it: it is a 1 to 59 index that is clamped, not a share of the body.
 * Neither are `bmr` and `metabolicAge` (D078): each is checked on its own band
 * (isPlausibleBmr, isPlausibleMetabolicAge), but buildPayload takes them only
 * next to a body fat value this function accepted, because the scale derives
 * them from the same measurement.
 */
export function compositionRejection(comp: ScaleBodyComp): string | null {
  const { fat, water, bone, muscle } = comp;
  const others = water != null || bone != null || muscle != null;
  if (fat == null) return others ? 'water, bone or muscle without a body fat value' : null;
  if (!(fat > 0 && fat <= MAX_PLAUSIBLE_FAT_PCT)) {
    return `body fat ${fat} % is outside 0-${MAX_PLAUSIBLE_FAT_PCT} %`;
  }
  if (water != null && !(water > 0 && water <= MAX_PLAUSIBLE_WATER_PCT)) {
    return `water ${water} % is outside 0-${MAX_PLAUSIBLE_WATER_PCT} %`;
  }
  if (bone != null && !(bone > 0 && bone <= MAX_PLAUSIBLE_BONE_KG)) {
    return `bone mass ${bone} kg is outside 0-${MAX_PLAUSIBLE_BONE_KG} kg`;
  }
  if (muscle != null && !(muscle > 0 && muscle <= MAX_PLAUSIBLE_MUSCLE_PCT)) {
    return `muscle ${muscle} % is outside 0-${MAX_PLAUSIBLE_MUSCLE_PCT} %`;
  }
  return null;
}

/**
 * Bands a scale-reported BMR and body age have to fall in before they replace
 * the formulas (D078). Judgements, not measurements: far from any real body
 * and far from what a broken field gives (0, a 0xFFFF or 0xFF sentinel, a
 * value off by a factor of 10). The age floor is the 12 the metabolic age
 * formula in buildPayload clamps to.
 */
export const BMR_MIN_KCAL = 500;
export const BMR_MAX_KCAL = 5000;
export const METABOLIC_AGE_MIN = 12;
export const METABOLIC_AGE_MAX = 120;

/** Whether a scale-reported BMR (kcal) may be exported as is (D078). */
export function isPlausibleBmr(kcal: number): boolean {
  return Number.isFinite(kcal) && kcal >= BMR_MIN_KCAL && kcal <= BMR_MAX_KCAL;
}

/** Whether a scale-reported body age (years) may be exported as the metabolic age (D078). */
export function isPlausibleMetabolicAge(years: number): boolean {
  return Number.isFinite(years) && years >= METABOLIC_AGE_MIN && years <= METABOLIC_AGE_MAX;
}

/**
 * Band a scale-reported skeletal muscle percentage has to fall in before it is
 * exported (#497). A judgement like the D078 bands: far from any real body and
 * far from a broken field (0, a 0xFFFF sentinel read as 6553.5, a value off by
 * a factor of 10).
 */
export const SKELETAL_MUSCLE_MIN_PCT = 10;
export const SKELETAL_MUSCLE_MAX_PCT = 90;

/** Whether a scale-reported skeletal muscle percentage may be exported (#497). */
export function isPlausibleSkeletalMusclePercent(pct: number): boolean {
  return Number.isFinite(pct) && pct >= SKELETAL_MUSCLE_MIN_PCT && pct <= SKELETAL_MUSCLE_MAX_PCT;
}

/**
 * A scale-reported value as an integer, or undefined (and a debug line) when
 * it is outside its band, so the caller falls back to its formula.
 */
function scaleValueIfPlausible(
  value: number | undefined,
  plausible: (v: number) => boolean,
  what: string,
  band: string,
): number | undefined {
  if (value == null) return undefined;
  if (plausible(value)) return Math.trunc(value);
  biaLog.debug(`Scale-reported ${what} ${value} is outside ${band}; calculating it instead.`);
  return undefined;
}

/**
 * BIA body fat, or `undefined` when the number is not a body.
 *
 * `undefined` is exactly what `buildPayload`'s `comp.fat ?? estimateBodyFat()`
 * needs to fall back to the Deurenberg estimate, so a rejected impedance lands
 * on the same figure the adapter published before rather than somewhere new.
 *
 * Rejecting matters more than it looks. `computeBiaFat` bounds its OUTPUT but
 * not its input, and both directions produce a confident wrong answer rather
 * than an obvious one: a value far too high pins the 60 % ceiling, and a value
 * far too low drives `height^2 / Z` up until lean mass exceeds body weight, at
 * which point the cap inside `computeBiaFat` pins the 4 % floor. That second
 * one is the realistic failure here, because the fields at issue are vendor
 * scalings nobody has verified against a capture: a `* 0.1` that should not be
 * there, or a correction branch that divides by 6.
 */
export function biaFatIfPlausible(
  weight: number,
  impedance: number,
  p: UserProfile,
): number | undefined {
  if (!(impedance > 0)) return undefined;
  if (!isPlausibleImpedance(impedance)) {
    const instead =
      p.estimateBodyComposition === false
        ? 'is not computed from it, and with estimate_body_composition off none is estimated'
        : 'falls back to the BMI estimate rather than being computed from it';
    biaLog.debug(
      `Impedance ${impedance} ohm is outside ${IMPEDANCE_MIN_OHM}-${IMPEDANCE_MAX_OHM}, ` +
        `so body composition ${instead} (#386).`,
    );
    return undefined;
  }
  return computeBiaFat(weight, impedance, p);
}

/**
 * The words an adapter puts where its log line would say it uses the estimate,
 * when the user turned the estimate off (#497), or null when the estimate is
 * on and the line stays as it was.
 */
export function noEstimateNote(p: UserProfile): string | null {
  return p.estimateBodyComposition === false
    ? 'exporting no body composition (estimate_body_composition is off)'
    : null;
}

/** Mifflin-St Jeor BMR and the metabolic age derived from it: weight, height, age and sex only. */
function formulaMetabolism(weight: number, p: UserProfile): { bmr: number; metabolicAge: number } {
  const sexConstant = p.gender === 'male' ? 5 : -161;
  const baseBmr = 10 * weight + 6.25 * p.height - 5 * p.age;
  let bmr = baseBmr + sexConstant;
  if (p.isAthlete) bmr *= 1.05;

  // The reference is the same Mifflin-St Jeor BMR at age 25, so it has to use
  // the same sex constant. It used to hardcode the male +5, which read the
  // 166 kcal gap as ~11 extra years for every female user (#433).
  const idealBmr = 10 * weight + 6.25 * p.height - 5 * 25 + sexConstant;
  let metabolicAge = p.age + Math.trunc((idealBmr - bmr) / 15);
  if (metabolicAge < METABOLIC_AGE_MIN) metabolicAge = METABOLIC_AGE_MIN;
  if (p.isAthlete && metabolicAge > p.age) metabolicAge = p.age - 5;
  return { bmr: Math.trunc(bmr), metabolicAge };
}

/** Build a full BodyComposition from scale-provided body-comp values + user profile. */
export function buildPayload(
  weight: number,
  impedance: number,
  comp: ScaleBodyComp,
  p: UserProfile,
): BodyComposition {
  const heightM = p.height / 100;
  const bmi = weight / (heightM * heightM);

  // A scale-provided composition is used as given, but only as a whole and only
  // if every part of it is a measurement (D028, E-15). Nothing downstream
  // bounds it: lean mass is weight * (1 - fat/100), so 6553.5 % (the 0xFFFF
  // sentinel, or any other corrupted 16-bit field) makes lean mass negative and
  // exports a negative bone mass, water percentage and muscle mass. The
  // sentinel is rejected at the decoders now, but this is the sink they all
  // drain into, and a decoder added later should not be able to reintroduce it
  // (#405).
  //
  // A rejected composition falls back the way a reading without one would
  // have: BIA when the impedance is usable, the BMI estimate otherwise.
  const rejection = compositionRejection(comp);
  if (rejection) {
    biaLog.debug(
      `Scale-reported composition discarded (${rejection}); ` +
        (p.estimateBodyComposition === false
          ? 'using the impedance if it is usable, and no estimate (estimate_body_composition is off).'
          : 'estimating instead.'),
    );
  }
  const measured: ScaleBodyComp = rejection ? {} : comp;
  const measuredFat =
    measured.fat ?? (rejection ? biaFatIfPlausible(weight, impedance, p) : undefined);

  // Nothing measured and the user turned the BMI estimate off (#497): the six
  // values that would come from the estimated body fat are withheld, null,
  // and the rest is what the weight, the height and the profile give.
  // Withheld as a whole, a scale's visceral fat included, so a weigh-in never
  // mixes measured and missing composition. Segment impedances are raw
  // measurements and stay.
  if (measuredFat === undefined && p.estimateBodyComposition === false) {
    return {
      weight: r2(weight),
      impedance: r2(impedance),
      bmi: r2(bmi),
      bodyFatPercent: null,
      waterPercent: null,
      boneMass: null,
      muscleMass: null,
      visceralFat: null,
      physiqueRating: null,
      ...formulaMetabolism(weight, p),
      ...segmentImpedanceKeys(comp.segmentImpedance),
    };
  }
  const bodyFatPercent = measuredFat ?? estimateBodyFat(bmi, p);
  const lbm = weight * (1 - bodyFatPercent / 100);

  const waterPercent = measured.water ?? ((lbm * (p.isAthlete ? 0.74 : 0.73)) / weight) * 100;

  const boneMass = measured.bone ?? lbm * 0.042;

  // Skeletal muscle estimate: roughly the portion of lean mass that is skeletal
  // muscle. This is NOT what the muscleMass field means (see below), but the
  // physique rating's thresholds are calibrated against it, so it is kept as
  // that heuristic's input rather than silently re-scaled.
  const skeletalMuscleEstimate = estimateSkeletalMuscleKg(lbm, p.isAthlete);

  // Muscle mass is fat-free mass minus bone, which is what the vendor apps mean
  // by the term. Garmin Connect's muscle field is skeletal muscle instead, so
  // the Garmin exporter sends that (#568). This used to fall back to the skeletal
  // muscle estimate above, which under-reports by roughly a third of body weight
  // on every impedance-only scale (#253).
  //
  // Verified against two Renpho app sessions posted in #253, where the app's own
  // numbers are internally consistent with this definition and not with the old
  // one: 65.50 kg fat-free mass - 3.28 kg bone = 62.22 vs the app's 62.20 muscle
  // mass, and 65.00 - 3.25 = 61.75 vs the app's 61.80.
  const muscleMass = measured.muscle != null ? (measured.muscle / 100) * weight : lbm - boneMass;

  let visceralFat: number;
  if (comp.visceralFat != null) {
    visceralFat = Math.max(1, Math.min(Math.trunc(comp.visceralFat), 59));
  } else if (bodyFatPercent > 10) {
    visceralFat = Math.max(1, Math.min(Math.trunc(bodyFatPercent * 0.55 - 4 + p.age * 0.08), 59));
  } else {
    visceralFat = 1;
  }

  // Always the skeletal estimate, also when the scale reported a muscle value
  // (D002, E-06). The thresholds are calibrated on the skeletal estimate, and a
  // vendor muscle percentage is fat-free mass minus bone or something close to
  // it, at 0.55 to 0.70 of body weight: fed that, the rating saturated at 9
  // below 18 % fat and at 6 between 18 and 25 %, whatever the body.
  const physiqueRating = computePhysiqueRating(bodyFatPercent, skeletalMuscleEstimate, weight);

  const { bmr, metabolicAge } = formulaMetabolism(weight, p);

  // The scale's own BMR and body age replace the two formulas only here, at
  // the end (D078). The formula metabolic age above has to come from the
  // formula BMR: fed the scale's BMR, it would compare the scale's figure with
  // a formula reference. Taken from `measured` and only next to a measured
  // body fat, so a rejected composition, or none, takes them with it. As sent
  // (truncated to whole numbers): the athlete factor and the age clamps are
  // the formulas' own.
  const withFat = measured.fat != null;
  const scaleBmr = scaleValueIfPlausible(
    withFat ? measured.bmr : undefined,
    isPlausibleBmr,
    'BMR',
    `${BMR_MIN_KCAL}-${BMR_MAX_KCAL} kcal`,
  );
  const scaleAge = scaleValueIfPlausible(
    withFat ? measured.metabolicAge : undefined,
    isPlausibleMetabolicAge,
    'metabolic age',
    `${METABOLIC_AGE_MIN}-${METABOLIC_AGE_MAX} years`,
  );

  // The scale's own skeletal muscle percentage goes by the same rule, but has
  // no formula to fall back to: out of its band, or without a measured body
  // fat, the key is left out rather than estimated (#497).
  const skeletalMusclePercent = scaleSkeletalMuscle(withFat ? measured.skeletalMuscle : undefined);

  return {
    weight: r2(weight),
    impedance: r2(impedance),
    bmi: r2(bmi),
    bodyFatPercent: r2(bodyFatPercent),
    waterPercent: r2(waterPercent),
    boneMass: r2(boneMass),
    muscleMass: r2(muscleMass),
    visceralFat,
    physiqueRating,
    bmr: scaleBmr ?? bmr,
    metabolicAge: scaleAge ?? metabolicAge,
    ...(skeletalMusclePercent !== undefined && { skeletalMusclePercent }),
    // From `comp`, not `measured`: raw measurements, not part of the
    // composition a rejection discards (#497).
    ...segmentImpedanceKeys(comp.segmentImpedance),
  };
}

/** The scale's skeletal muscle percentage to 0.01, or undefined (and a debug line) out of band. */
function scaleSkeletalMuscle(pct: number | undefined): number | undefined {
  if (pct == null) return undefined;
  if (isPlausibleSkeletalMusclePercent(pct)) return r2(pct);
  biaLog.debug(
    `Scale-reported skeletal muscle ${pct} % is outside ` +
      `${SKELETAL_MUSCLE_MIN_PCT}-${SKELETAL_MUSCLE_MAX_PCT} %; not exported.`,
  );
  return undefined;
}

/** Body fat from a plausible impedance through BIA, the BMI estimate otherwise (#386). */
export function biaPayload(reading: ScaleReading, profile: UserProfile): BodyComposition {
  const fat = biaFatIfPlausible(reading.weight, reading.impedance, profile);
  return buildPayload(reading.weight, reading.impedance, { fat }, profile);
}

/**
 * Age at or below which Deurenberg's children's equation applies. The paper
 * fits children and adults separately because the BMI to body fat relation
 * differs ("children aged 15 years and younger"); its sample starts at 7, so
 * younger children get the children's equation as the nearest one available.
 */
const DEURENBERG_CHILD_MAX_AGE = 15;

/**
 * Deurenberg formula, the fallback when no scale body fat is available.
 *
 * Deurenberg, Weststrate and Seidell 1991, Br J Nutr 65:105-114 (sex: male 1,
 * female 0): adults `1.20 BMI + 0.23 age - 10.8 sex - 5.4`, children (15 and
 * younger) `1.51 BMI - 0.70 age - 3.6 sex + 1.4`. Only the adult equation was
 * used before, for every age the config accepts (E-14): for a 10-year-old girl
 * at BMI 17 that is 17.3 % against the children's equation's 20.1 %.
 */
export function estimateBodyFat(bmi: number, p: UserProfile): number {
  const sexFactor = p.gender === 'male' ? 1 : 0;
  let bf =
    p.age <= DEURENBERG_CHILD_MAX_AGE
      ? 1.51 * bmi - 0.7 * p.age - 3.6 * sexFactor + 1.4
      : 1.2 * bmi + 0.23 * p.age - 10.8 * sexFactor - 5.4;
  if (p.isAthlete) bf *= 0.85;
  return Math.max(3, Math.min(bf, 60));
}

/**
 * 1 to 9 physique rating.
 *
 * The `skeletalMuscleMass` argument is the SKELETAL muscle estimate, not the
 * `muscleMass` field that buildPayload() exports. The thresholds below (0.38 to
 * 0.45 of body weight) are calibrated against that quantity; fat-free mass minus
 * bone runs well above them for almost everyone, so passing it here would pin
 * nearly every user to the top branch (#253).
 */
export function computePhysiqueRating(
  bodyFatPercent: number,
  skeletalMuscleMass: number,
  weight: number,
): number {
  const muscleMass = skeletalMuscleMass;
  if (bodyFatPercent > 25) return muscleMass > weight * 0.4 ? 2 : 1;
  if (bodyFatPercent < 18) {
    if (muscleMass > weight * 0.45) return 9;
    if (muscleMass > weight * 0.4) return 8;
    return 7;
  }
  if (muscleMass > weight * 0.45) return 6;
  if (muscleMass < weight * 0.38) return 4;
  return 5;
}

/** Expand a 16-bit UUID to the full 128-bit BLE string. */
export function uuid16(code: number): string {
  return `0000${code.toString(16).padStart(4, '0')}00001000800000805f9b34fb`;
}

/**
 * Normalize a service UUID to the 32-char, no-dash form.
 *
 * Handlers pass UUIDs in short ('181b'), dashed, or already-normalized form,
 * so short 16- and 32-bit UUIDs are expanded against the Bluetooth base UUID
 * before they are compared.
 */
export function normalizeServiceUuid(uuid: string): string {
  return normalizeUuid(uuid);
}

/**
 * Skeletal muscle in kg, estimated as a share of lean body mass: 54 %, 60 % for
 * an athlete. A heuristic, unrounded: the physique rating's thresholds are
 * calibrated on it (D002), and the Garmin exporter sends it as Garmin's
 * skeletal muscle mass when the scale reports no skeletal muscle (#568).
 */
export function estimateSkeletalMuscleKg(leanMassKg: number, isAthlete: boolean): number {
  return leanMassKg * (isAthlete ? 0.6 : 0.54);
}

export function r2(v: number): number {
  return Math.round(v * 100) / 100;
}

/**
 * A scale-reported value, or undefined when the scale sent 0 (nothing measured).
 * compositionRejection treats a 0 as a rejection of the whole set, undefined as absent.
 */
export function positive(v: number): number | undefined {
  return v > 0 ? v : undefined;
}

/** XOR checksum over a range of buffer bytes. */
export function xorChecksum(buf: Buffer | number[], start: number, end: number): number {
  let xor = 0;
  for (let i = start; i < end; i++) xor ^= buf[i] & 0xff;
  return xor & 0xff;
}
