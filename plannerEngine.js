/**
 * Moteur déterministe multi-horizons et solveur d'allocation de WebPlanner.
 * Implémente exactement les équations de `docs/QUANT_MODEL.md` (normalisation MAD,
 * fonction de transfert phi(0)=75, 4 sous-scores, inversion EWMA CTL/ATL,
 * affûtage exponentiel, solveur glouton 6 étapes) et les verrous de `docs/PHYSIO_RULES.md`.
 * Zéro aléa (`Math.random`), zéro dépendance externe.
 */

import { DEFAULT_SISTER_APP_URLS } from "./plannerVault.js";
import {
  buildWorkoutFromArchetype,
  estimateTss,
  formatIcuDuration,
} from "./workoutBuilder.js";

export const EWMA_GAMMA_CTL = 41 / 42;
export const EWMA_GAMMA_ATL = 6 / 7;
export const EWMA_WEEKLY_FACTOR = 1 - Math.pow(EWMA_GAMMA_CTL, 7);
export const MAD_GAUSSIAN_SCALE = 1.4826;

const DAY_KEYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];

const DOMAIN_WEIGHTS = Object.freeze({
  auto: 0.30,
  snc: 0.25,
  musc: 0.25,
  meta: 0.20,
});

const MODEL_RATIOS = Object.freeze({
  POLARIZED: [0.80, 0.05, 0.15],
  PYRAMIDAL: [0.75, 0.17, 0.08],
  THRESHOLD: [0.72, 0.20, 0.08],
  BLOCK: [0.70, 0.15, 0.15],
  HYBRID: [0.78, 0.12, 0.10],
  HEALTH: [0.85, 0.10, 0.05],
});

const PRIORS = Object.freeze({
  hrv: { sign: 1, mu0: 65.0, sigma0: 12.0, floor: 3.0 },
  restingHR: { sign: -1, mu0: 50.0, sigma0: 3.0, floor: 1.0 },
  sleepSecs: { sign: 1, mu0: 27000.0, sigma0: 2700.0, floor: 900.0 },
  PvtMedian: { sign: -1, mu0: 235.0, sigma0: 18.0, floor: 5.0 },
  PvtLapses: { sign: -1, mu0: 1.0, sigma0: 1.5, floor: 0.5 },
  StroopIES: { sign: -1, mu0: 750.0, sigma0: 60.0, floor: 15.0 },
  HandgripMean: { sign: 1, mu0: 48.0, sigma0: 3.0, floor: 1.0 },
  CogLoadUA: { sign: -1, mu0: 25.0, sigma0: 12.0, floor: 4.0 },
  OverallStress: { sign: -1, mu0: 2.0, sigma0: 1.2, floor: 0.5 },
  MuscularStress: { sign: -1, mu0: 2.0, sigma0: 1.2, floor: 0.5 },
  PhysicalCap: { sign: 1, mu0: 4.0, sigma0: 1.2, floor: 0.5 },
});

export const INTERFERENCE_MATRIX = Object.freeze({
  KEY_RIDE_LOW_KJ_TO_KBOX_HEAVY: Object.freeze({
    from: "KEY_RIDE",
    to: "KBOX_HEAVY",
    minHours: 4.5,
    maxWorkKj: 3000,
    requiresWbltGreen: true,
    profile: "PROFIL_A",
  }),
  KEY_RIDE_HIGH_KJ_OR_WBLT_TO_KBOX_HEAVY: Object.freeze({
    from: "KEY_RIDE",
    to: "KBOX_HEAVY",
    minHours: 18,
    minWorkKj: 3000,
    profile: "PROFIL_B",
    fallbackMode: "Overcoming Isometrics 4x6s / kBox OTG",
  }),
  Z1_Z2_RIDE_TO_KBOX_HEAVY: Object.freeze({
    from: "Z1_Z2_RIDE",
    to: "KBOX_HEAVY",
    minHours: 3,
    maxWorkKj: 2500,
    profile: "PROFIL_A",
  }),
  KBOX_HEAVY_TO_KEY_OR_RUN: Object.freeze({
    from: "KBOX_HEAVY",
    to: "KEY_RIDE_OR_RUN",
    minHours: 30,
    targetHours: 36,
    strict: true,
  }),
  KBOX_HEAVY_TO_CWI_COLD: Object.freeze({
    from: "KBOX_HEAVY",
    to: "CWI_COLD",
    minHours: 6,
    targetHours: 15,
    fallbackMode: "Dive Reflex / KAATSU",
  }),
  CWI_COLD_TO_KBOX_OR_SPRINT: Object.freeze({
    from: "CWI_COLD",
    to: "KBOX_HEAVY_OR_SPRINT",
    minHours: 1.5,
  }),
  RMT_K5_MAX_TO_KEY_RIDE: Object.freeze({
    from: "RMT_K5_MAX",
    to: "KEY_RIDE",
    minHours: 2,
    fallbackMode: "PAP 10 min",
  }),
  KEY_RIDE_TO_RMT_ISOCAPNIC: Object.freeze({
    from: "KEY_RIDE",
    to: "RMT_ISOCAPNIC",
    minHours: 18,
    z2Only: true,
    minHoursBeforeSleep: 3,
  }),
  HEAT_OR_HYPOXIA_TO_CWI_COLD: Object.freeze({
    from: "HEAT_OR_HYPOXIA",
    to: "CWI_COLD",
    minHours: 4,
  }),
});

/**
 * Évalue la contrainte d'interférence asymétrique directionnelle A -> B (hB >= hA).
 * @param {{ kind: string, h: number, workKj?: number }} evA
 * @param {{ kind: string, h: number }} evB
 * @param {{ wbltAlert?: boolean }} [ctx]
 */
export function evaluateDirectionalInterference(evA, evB, ctx = {}) {
  const deltaH = evB.h - evA.h;
  if (deltaH < 0) {
    return evaluateDirectionalInterference(evB, evA, ctx);
  }
  const wbltAlert = Boolean(ctx?.wbltAlert);
  const workKj = finiteOrNull(evA.workKj) ?? 1500;

  if (evA.kind === "KEY_RIDE" && evB.kind === "KBOX_HEAVY") {
    const highFatigue = workKj > 3000 || wbltAlert;
    const rule = highFatigue
      ? INTERFERENCE_MATRIX.KEY_RIDE_HIGH_KJ_OR_WBLT_TO_KBOX_HEAVY
      : INTERFERENCE_MATRIX.KEY_RIDE_LOW_KJ_TO_KBOX_HEAVY;
    const allowed = deltaH >= rule.minHours;
    return {
      allowed,
      minHours: rule.minHours,
      actualHours: Math.round(deltaH * 100) / 100,
      profile: rule.profile,
      degradedMode: !allowed && highFatigue ? rule.fallbackMode : null,
      rule: highFatigue ? "KEY_RIDE_HIGH_KJ_OR_WBLT_TO_KBOX_HEAVY" : "KEY_RIDE_LOW_KJ_TO_KBOX_HEAVY",
    };
  }
  if (evA.kind === "Z1_Z2_RIDE" && evB.kind === "KBOX_HEAVY") {
    const minHours = workKj > 2500 ? 6 : INTERFERENCE_MATRIX.Z1_Z2_RIDE_TO_KBOX_HEAVY.minHours;
    return {
      allowed: deltaH >= minHours,
      minHours,
      actualHours: Math.round(deltaH * 100) / 100,
      profile: "PROFIL_A",
      degradedMode: null,
      rule: "Z1_Z2_RIDE_TO_KBOX_HEAVY",
    };
  }
  if (evA.kind === "KBOX_HEAVY" && (evB.kind === "KEY_RIDE" || evB.kind === "RUN_TRAIL")) {
    const rule = INTERFERENCE_MATRIX.KBOX_HEAVY_TO_KEY_OR_RUN;
    return {
      allowed: deltaH >= rule.minHours,
      minHours: rule.minHours,
      actualHours: Math.round(deltaH * 100) / 100,
      profile: "STRICT_ECCENTRIC",
      degradedMode: null,
      rule: "KBOX_HEAVY_TO_KEY_OR_RUN",
    };
  }
  if (evA.kind === "KBOX_HEAVY" && evB.kind === "CWI_COLD") {
    const rule = INTERFERENCE_MATRIX.KBOX_HEAVY_TO_CWI_COLD;
    const allowed = deltaH >= rule.minHours;
    return {
      allowed,
      minHours: rule.minHours,
      actualHours: Math.round(deltaH * 100) / 100,
      profile: "MTORC1_GUARD",
      degradedMode: allowed ? null : rule.fallbackMode,
      rule: "KBOX_HEAVY_TO_CWI_COLD",
    };
  }
  if (evA.kind === "CWI_COLD" && (evB.kind === "KBOX_HEAVY" || evB.kind === "SPRINT")) {
    const rule = INTERFERENCE_MATRIX.CWI_COLD_TO_KBOX_OR_SPRINT;
    return {
      allowed: deltaH >= rule.minHours,
      minHours: rule.minHours,
      actualHours: Math.round(deltaH * 100) / 100,
      profile: "THERMAL_GUARD",
      degradedMode: null,
      rule: "CWI_COLD_TO_KBOX_OR_SPRINT",
    };
  }
  if (evA.kind === "RMT_K5_MAX" && evB.kind === "KEY_RIDE") {
    const rule = INTERFERENCE_MATRIX.RMT_K5_MAX_TO_KEY_RIDE;
    const allowed = deltaH >= rule.minHours;
    return {
      allowed,
      minHours: rule.minHours,
      actualHours: Math.round(deltaH * 100) / 100,
      profile: "RMT_GUARD",
      degradedMode: allowed ? null : rule.fallbackMode,
      rule: "RMT_K5_MAX_TO_KEY_RIDE",
    };
  }
  if (evA.kind === "KEY_RIDE" && evB.kind === "RMT_ISOCAPNIC") {
    const rule = INTERFERENCE_MATRIX.KEY_RIDE_TO_RMT_ISOCAPNIC;
    return {
      allowed: deltaH >= rule.minHours,
      minHours: rule.minHours,
      actualHours: Math.round(deltaH * 100) / 100,
      profile: "RMT_ISOCAPNIC_Z2",
      degradedMode: null,
      rule: "KEY_RIDE_TO_RMT_ISOCAPNIC",
    };
  }
  if (evA.kind === "HEAT_OR_HYPOXIA" && evB.kind === "CWI_COLD") {
    const rule = INTERFERENCE_MATRIX.HEAT_OR_HYPOXIA_TO_CWI_COLD;
    return {
      allowed: deltaH >= rule.minHours,
      minHours: rule.minHours,
      actualHours: Math.round(deltaH * 100) / 100,
      profile: "HEAT_ADAPT_GUARD",
      degradedMode: null,
      rule: "HEAT_OR_HYPOXIA_TO_CWI_COLD",
    };
  }
  return { allowed: true, minHours: 0, actualHours: deltaH, profile: "NONE", degradedMode: null, rule: null };
}

function clip(val, min, max) {
  return Math.min(max, Math.max(min, val));
}

function finiteOrNull(val) {
  if (typeof val === "number") {
    return Number.isFinite(val) ? val : null;
  }
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (!trimmed) return null;
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Fonction de transfert calibrée phi : [-3, +3] -> [0, 100] avec phi(0) = 75.
 * @param {number} z
 * @returns {number}
 */
export function phiTransfer(z) {
  let raw;
  if (z >= 0) {
    raw = 75 + (25 / 3) * z;
  } else if (z >= -1.5) {
    raw = 75 + (25 / 1.5) * z;
  } else {
    raw = 50 + (50 / 1.5) * (z + 1.5);
  }
  return clip(raw, 0, 100);
}

/**
 * Normalise une entrée statistique `{ count, median, mad }` pré-calculée.
 * @param {unknown} entry
 * @param {number} [scale=1]
 */
function parseBaselineEntry(entry, scale = 1) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    return null;
  }
  const rawCount = finiteOrNull(/** @type {Record<string, unknown>} */ (entry).count);
  const count = rawCount !== null ? Math.max(0, Math.round(rawCount)) : 0;
  const rawMed = finiteOrNull(/** @type {Record<string, unknown>} */ (entry).median);
  const rawMad = finiteOrNull(/** @type {Record<string, unknown>} */ (entry).mad);
  return {
    count,
    median: rawMed !== null ? rawMed * scale : null,
    mad: rawMad !== null ? Math.max(0, rawMad) * scale : null,
  };
}

/**
 * Extrait `{ count, median, mad }` depuis `baselineStats60d` (pré-calculé ou série brute).
 * Aligne aussi les asymétries inter-couches (`sleepHours` <-> `sleepSecs`, `HandgripGauche/Droit` <-> `HandgripMean`).
 * @param {Record<string, any> | Array<Record<string, any>> | null | undefined} baseline
 * @param {string} field
 */
function resolveBaselineStats(baseline, field) {
  if (!baseline || typeof baseline !== "object") {
    return { count: 0, median: null, mad: null };
  }

  if (!Array.isArray(baseline)) {
    const statsDict =
      baseline.biomarkers60d && typeof baseline.biomarkers60d === "object" && !baseline.hrv
        ? baseline.biomarkers60d
        : baseline.baselines60d && typeof baseline.baselines60d === "object" && !baseline.hrv
          ? baseline.baselines60d
          : baseline;

    const direct = parseBaselineEntry(statsDict[field], 1);
    if (direct && (direct.count > 0 || (field !== "sleepSecs" && field !== "HandgripMean"))) {
      return direct;
    }

    if (field === "sleepSecs") {
      const sleepH = parseBaselineEntry(statsDict.sleepHours, 3600);
      if (sleepH) return sleepH;
    }

    if (field === "HandgripMean") {
      const g = parseBaselineEntry(statsDict.HandgripGauche, 1);
      const d = parseBaselineEntry(statsDict.HandgripDroit, 1);
      const gValid = g && g.count > 0 && g.median !== null;
      const dValid = d && d.count > 0 && d.median !== null;
      if (gValid && dValid) {
        return {
          count: Math.min(g.count, d.count),
          median: (/** @type {number} */ (g.median) + /** @type {number} */ (d.median)) / 2,
          mad: ((g.mad ?? 0) + (d.mad ?? 0)) / 2,
        };
      }
      if (gValid) return g;
      if (dValid) return d;
    }

    return direct ?? { count: 0, median: null, mad: null };
  }

  const values = [];
  for (const row of baseline) {
    if (!row || typeof row !== "object") continue;
    let val = null;
    if (field === "HandgripMean") {
      const g = finiteOrNull(row.HandgripGauche);
      const d = finiteOrNull(row.HandgripDroit);
      if (g !== null && d !== null) val = (g + d) / 2;
      else val = g ?? d;
    } else if (field === "sleepSecs") {
      val = finiteOrNull(row.sleepSecs);
      if (val === null) {
        const sh = finiteOrNull(row.sleepHours);
        if (sh !== null && sh > 0) val = sh * 3600;
      }
    } else {
      val = finiteOrNull(row[field]);
    }
    if (val !== null) values.push(val);
  }

  if (!values.length) return { count: 0, median: null, mad: null };
  const med = median(values);
  const mad = median(values.map((v) => Math.abs(v - /** @type {number} */ (med))));
  return { count: values.length, median: med, mad };
}

/**
 * Calcule le Z-score robuste orienté et borné `[-3, +3]` via MAD * 1.4826 + priors.
 * @param {number | null} value
 * @param {string} field
 * @param {Record<string, any> | Array<Record<string, any>> | null | undefined} baselineStats60d
 */
export function computeRobustZScore(value, field, baselineStats60d) {
  const x = finiteOrNull(value);
  const prior = PRIORS[field];
  if (x === null || !prior) return null;

  const stats = resolveBaselineStats(baselineStats60d, field);
  const n = stats.count;
  const alpha = clip(n / 7, 0, 1);

  let muEff = prior.mu0;
  let sigmaEff = prior.sigma0;

  if (n >= 1 && stats.median !== null) {
    muEff = alpha * stats.median + (1 - alpha) * prior.mu0;
    const sigmaMad = MAD_GAUSSIAN_SCALE * (stats.mad ?? 0);
    sigmaEff = Math.max(
      alpha * sigmaMad + (1 - alpha) * prior.sigma0,
      prior.floor
    );
  }

  const z = clip(prior.sign * ((x - muEff) / sigmaEff), -3.0, 3.0);
  return { z, n, muEff, sigmaEff };
}

/**
 * Opérateur d'agrégation et renormalisation dynamique sur valeurs non-nulles.
 * @param {Array<[number | null, number]>} pairs
 * @returns {number | null}
 */
function renormDomainScore(pairs) {
  let wAvail = 0;
  let weightedSum = 0;
  for (const [u, w] of pairs) {
    if (u === null || !Number.isFinite(u) || w <= 0) continue;
    wAvail += w;
    weightedSum += w * u;
  }
  if (wAvail <= 0) return null;
  return clip(weightedSum / wAvail, 0, 100);
}

/**
 * Calcule le score de readiness multidimensionnel `R_t in [0, 100]` et les verrous durs.
 */
export function computeMultidimensionalReadiness({
  todayWellness = {},
  prevEveningWellness = {},
  recentActivities48h = [],
  baselineStats60d = {},
  athleteProfile = {},
  nowIso,
} = {}) {
  const today =
    todayWellness && typeof todayWellness === "object" && !Array.isArray(todayWellness)
      ? todayWellness
      : {};
  const prev =
    prevEveningWellness && typeof prevEveningWellness === "object" && !Array.isArray(prevEveningWellness)
      ? prevEveningWellness
      : {};
  const evalDate = nowIso ? new Date(nowIso) : new Date();
  const evalMs = Number.isNaN(evalDate.getTime()) ? Date.now() : evalDate.getTime();

  // --- 1. S_auto ---
  const hrvVal = finiteOrNull(today.hrv);
  const hrvZObj = computeRobustZScore(hrvVal, "hrv", baselineStats60d);
  const uHrv = hrvZObj ? phiTransfer(hrvZObj.z) : null;

  const rhrVal = finiteOrNull(today.restingHR);
  const rhrZObj = computeRobustZScore(rhrVal, "restingHR", baselineStats60d);
  const uRhr = rhrZObj ? phiTransfer(rhrZObj.z) : null;

  const sleepSecsVal = finiteOrNull(today.sleepSecs);
  const sleepZObj = computeRobustZScore(sleepSecsVal, "sleepSecs", baselineStats60d);
  const uSleep =
    sleepZObj && sleepSecsVal !== null
      ? Math.min(phiTransfer(sleepZObj.z), sleepSecsVal < 18000 ? 30 : 100)
      : null;

  const rawSleepHyg = prev.SleepHygiene ?? today.SleepHygiene;
  const sleepHygNum =
    typeof rawSleepHyg === "boolean"
      ? rawSleepHyg ? 1 : 0
      : finiteOrNull(rawSleepHyg);
  const uHyg = sleepHygNum === null ? null : sleepHygNum >= 1 ? 85 : 35;

  const hasObjectiveAuto = uHrv !== null || uRhr !== null || uSleep !== null;
  const sAuto = hasObjectiveAuto
    ? renormDomainScore([
        [uHrv, 0.40],
        [uRhr, 0.25],
        [uSleep, 0.25],
        [uHyg, 0.10],
      ])
    : null;

  // --- 2. S_snc ---
  const cogZRaw = finiteOrNull(today.CognitiveZ);
  const uCogZ = cogZRaw !== null ? phiTransfer(clip(cogZRaw, -3, 3)) : null;

  const pvtVal = finiteOrNull(today.PvtMedian ?? today.pvtMedianMs);
  const pvtZObj = computeRobustZScore(pvtVal, "PvtMedian", baselineStats60d);
  const uPvt = pvtZObj ? phiTransfer(pvtZObj.z) : null;

  const lapsesVal = finiteOrNull(today.PvtLapses ?? today.pvtLapses);
  const lapsesZObj = computeRobustZScore(lapsesVal, "PvtLapses", baselineStats60d);
  const uLapses =
    lapsesZObj && lapsesVal !== null
      ? Math.min(phiTransfer(lapsesZObj.z), lapsesVal >= 5 ? 25 : 100)
      : null;

  const stroopVal = finiteOrNull(today.StroopIES);
  const stroopZObj = computeRobustZScore(stroopVal, "StroopIES", baselineStats60d);
  const uStroop = stroopZObj ? phiTransfer(stroopZObj.z) : null;

  const hgLeft = finiteOrNull(today.HandgripGauche);
  const hgRight = finiteOrNull(today.HandgripDroit);
  const hgDirect = finiteOrNull(today.handgripMax ?? today.HandgripMean);
  const hgMean =
    hgLeft !== null && hgRight !== null
      ? (hgLeft + hgRight) / 2
      : hgLeft ?? hgRight ?? hgDirect;
  const hgAsymPct =
    hgLeft !== null && hgRight !== null && Math.max(hgLeft, hgRight) > 0
      ? (Math.abs(hgLeft - hgRight) / Math.max(hgLeft, hgRight)) * 100
      : null;
  const hgZObj = computeRobustZScore(hgMean, "HandgripMean", baselineStats60d);
  const uHg = hgZObj ? phiTransfer(hgZObj.z) : null;

  const cogLoadVal = finiteOrNull(prev.CogLoadUA ?? today.CogLoadUA);
  const cogLoadZObj = computeRobustZScore(cogLoadVal, "CogLoadUA", baselineStats60d);
  const uCogLoad = cogLoadZObj ? phiTransfer(cogLoadZObj.z) : null;

  const overallStressVal = finiteOrNull(prev.OverallStress ?? today.OverallStress);
  const stressZObj = computeRobustZScore(
    overallStressVal,
    "OverallStress",
    baselineStats60d
  );
  const uStress =
    overallStressVal === null
      ? null
      : (() => {
          const uAbs = clip(100 - 14 * overallStressVal, 0, 100);
          return stressZObj && stressZObj.n >= 7
            ? 0.5 * uAbs + 0.5 * phiTransfer(stressZObj.z)
            : uAbs;
        })();

  const sSnc = renormDomainScore([
    [uCogZ, 0.20],
    [uPvt, 0.15],
    [uLapses, 0.10],
    [uStroop, 0.15],
    [uHg, 0.15],
    [uCogLoad, 0.125],
    [uStress, 0.125],
  ]);

  // --- 3. S_musc + ResidualStrain ---
  const strengthActs = (Array.isArray(recentActivities48h) ? recentActivities48h : [])
    .filter((act) => act && act.type === "WeightTraining");

  let eRes36 = 0;
  let residualStrain48 = 0;
  let latestStrengthHours = null;
  let latestStrengthStrain = 0;
  let latestStrengthTut = 0;

  for (const act of strengthActs) {
    const strain = Math.max(
      0,
      finiteOrNull(act.EccentricStrainIndex) ??
        finiteOrNull(act.telemetryJson?.strain) ??
        0
    );
    const tut = Math.max(
      0,
      finiteOrNull(act.PpgEffectiveTut) ??
        finiteOrNull(act.telemetryJson?.tut) ??
        0
    );
    const actMs = Date.parse(String(act.start_date_local ?? act.start_date ?? ""));
    const deltaHours = Number.isFinite(actMs)
      ? Math.max(0, (evalMs - actMs) / 3600000)
      : 0;
    if (deltaHours <= 168) {
      eRes36 += strain * Math.exp(-deltaHours / 36.0);
    }
    if (deltaHours <= 96) {
      residualStrain48 += strain * Math.exp(-deltaHours / 48.0);
    }
    if (latestStrengthHours === null || deltaHours < latestStrengthHours) {
      latestStrengthHours = deltaHours;
      latestStrengthStrain = strain;
      latestStrengthTut = tut;
    }
  }

  const muscStressVal = finiteOrNull(prev.MuscularStress ?? today.MuscularStress);
  const muscZObj = computeRobustZScore(
    muscStressVal,
    "MuscularStress",
    baselineStats60d
  );
  const uMuscStress =
    muscStressVal === null
      ? null
      : (() => {
          const uAbs = clip(100 - 15 * muscStressVal, 0, 100);
          return muscZObj && muscZObj.n >= 7
            ? 0.5 * uAbs + 0.5 * phiTransfer(muscZObj.z)
            : uAbs;
        })();

  const physCapVal = finiteOrNull(prev.PhysicalCap ?? today.PhysicalCap);
  const pcapZObj = computeRobustZScore(physCapVal, "PhysicalCap", baselineStats60d);
  const uPhysCap =
    physCapVal === null
      ? null
      : (() => {
          const uAbs = clip(15 * physCapVal + 10, 0, 100);
          return pcapZObj && pcapZObj.n >= 7
            ? 0.5 * uAbs + 0.5 * phiTransfer(pcapZObj.z)
            : uAbs;
        })();

  const wbltG = finiteOrNull(today.WBLTG);
  const wbltD = finiteOrNull(today.WBLTD);
  const wbltMin =
    wbltG !== null && wbltD !== null ? Math.min(wbltG, wbltD) : wbltG ?? wbltD;
  const wbltAsym =
    finiteOrNull(today.WBLTAsym) ??
    (wbltG !== null && wbltD !== null ? Math.abs(wbltG - wbltD) : null);
  const raideur = finiteOrNull(today.RaideurCheville);

  const pAsym =
    wbltAsym === null || wbltAsym <= 1.0
      ? 0
      : 12.0 * clip((wbltAsym - 1.0) / 2.0, 0, 1.5);
  const pStiff =
    raideur === null || raideur <= 10.0
      ? 0
      : 15.0 * clip((raideur - 10.0) / 25.0, 0, 1.5);
  const piArt = Math.min(30.0, pAsym + pStiff);

  const hasMuscularSignal =
    strengthActs.length > 0 ||
    muscStressVal !== null ||
    physCapVal !== null ||
    wbltAsym !== null ||
    raideur !== null;

  const uEcc = hasMuscularSignal
    ? clip(80.0 - (eRes36 / 120.0) * 55.0, 0, 80.0)
    : null;

  const sMuscBase = renormDomainScore([
    [uEcc, 0.40],
    [uMuscStress, 0.30],
    [uPhysCap, 0.30],
  ]);
  const sMusc = sMuscBase === null ? null : clip(sMuscBase - piArt, 0, 100);

  // --- 4. S_meta ---
  const fuelingVal = finiteOrNull(prev.FuelingRecov ?? today.FuelingRecov);
  const uFuel = fuelingVal === null ? null : clip(25 * fuelingVal + 25, 0, 100);

  const ctl = finiteOrNull(today.ctl ?? prev.ctl);
  const atl = finiteOrNull(today.atl ?? prev.atl);
  const tsbMorning =
    finiteOrNull(today.tsb) ??
    (ctl !== null && atl !== null ? ctl - atl : null);
  const uTsb =
    tsbMorning === null
      ? null
      : (() => {
          const denom = Math.max(ctl ?? 20, 20.0);
          const rTsb = tsbMorning / denom;
          return clip(77.5 + 75.0 * rTsb, 0, 100);
        })();

  const sMeta = renormDomainScore([
    [uFuel, 0.50],
    [uTsb, 0.50],
  ]);

  // --- Agrégation globale R_t ---
  const domainPairs = [
    ["auto", sAuto, DOMAIN_WEIGHTS.auto],
    ["snc", sSnc, DOMAIN_WEIGHTS.snc],
    ["musc", sMusc, DOMAIN_WEIGHTS.musc],
    ["meta", sMeta, DOMAIN_WEIGHTS.meta],
  ];

  let conf = 0;
  let scoreSum = 0;
  for (const [, sVal, omega] of domainPairs) {
    if (sVal !== null) {
      conf += omega;
      scoreSum += omega * sVal;
    }
  }
  conf = Math.round(conf * 1000) / 1000;
  const globalScore =
    conf > 0 ? Math.round(clip(scoreSum / conf, 0, 100) * 10) / 10 : null;

  const minSubScore = domainPairs
    .map(([, s]) => s)
    .filter((s) => s !== null)
    .reduce((acc, s) => Math.min(acc, /** @type {number} */ (s)), Infinity);

  let tier = "INSUFFICIENT_DATA";
  if (globalScore !== null) {
    if (globalScore < 35) {
      tier = "RED_OFF_RECOVERY";
    } else if (
      globalScore < 50 ||
      (sAuto !== null && sAuto < 35) ||
      (sSnc !== null && sSnc < 35)
    ) {
      tier = "ORANGE_Z1_SV1";
    } else if (globalScore < 70 || conf < 0.40 || minSubScore < 45) {
      tier = "AMBER_ADJUST";
    } else {
      tier = "GREEN_NOMINAL";
    }
  }

  // --- Verrous durs PHYSIO_RULES.md ---
  const vetos = [];
  const triggers = [];

  // (A) Verrou post-kBox
  const lockedZ1Z2Only =
    residualStrain48 > 120 ||
    eRes36 > 120 ||
    (latestStrengthHours !== null &&
      latestStrengthHours < 36 &&
      latestStrengthStrain > 150) ||
    (latestStrengthHours !== null &&
      latestStrengthHours < 48 &&
      latestStrengthTut >= 360 &&
      muscStressVal !== null &&
      muscStressVal >= 5 &&
      physCapVal !== null &&
      physCapVal <= 1);

  const cautionTempoMax =
    !lockedZ1Z2Only &&
    ((residualStrain48 > 65 && residualStrain48 <= 120) ||
      (latestStrengthHours !== null &&
        latestStrengthHours < 36 &&
        latestStrengthTut >= 240));

  const gateEccentric = lockedZ1Z2Only
    ? "LOCKED_Z1_Z2_ONLY"
    : cautionTempoMax
      ? "CAUTION_TEMPO_MAX"
      : "OPEN";
  if (gateEccentric !== "OPEN") vetos.push(gateEccentric);

  // (B) Verrou cheville WBLT
  const wbltBaseStats = resolveBaselineStats(baselineStats60d, "WBLTG");
  const wbltDStats = resolveBaselineStats(baselineStats60d, "WBLTD");
  const wbltBaseMin =
    wbltBaseStats.median !== null && wbltDStats.median !== null
      ? Math.min(wbltBaseStats.median, wbltDStats.median)
      : wbltBaseStats.median ?? wbltDStats.median;
  const wbltDrop7d =
    wbltMin !== null && wbltBaseMin !== null ? wbltMin - wbltBaseMin : null;

  const asymThreshold = Number(athleteProfile?.wbltAsymAlertCm) || 0.5;
  const rawStiffStop = Number(athleteProfile?.ankleStiffnessAlertScore);
  const stiffStop =
    Number.isFinite(rawStiffStop) && rawStiffStop > 0
      ? Math.max(8, Math.min(30, rawStiffStop))
      : 15;

  const ankleStop =
    (wbltDrop7d !== null && wbltDrop7d < -1.0) ||
    (raideur !== null && raideur > stiffStop) ||
    (wbltMin !== null && wbltMin < 10.0) ||
    (wbltAsym !== null && wbltAsym >= 2.5);

  const ankleWarning =
    !ankleStop &&
    ((wbltDrop7d !== null && wbltDrop7d >= -1.0 && wbltDrop7d <= -0.6) ||
      (wbltAsym !== null && wbltAsym >= asymThreshold) ||
      (raideur !== null && raideur >= 5 && raideur <= 15) ||
      (wbltMin !== null && wbltMin >= 10.0 && wbltMin < 11.0));

  const ankleGate = ankleStop
    ? "ANKLE_WBLT_STOP"
    : ankleWarning
      ? "ANKLE_WBLT_WARNING"
      : "ANKLE_CLEAR";
  if (ankleGate !== "ANKLE_CLEAR") vetos.push(ankleGate);

  // (C) SNC / SNA critique
  const rhrDelta =
    rhrVal !== null && rhrZObj && rhrZObj.n >= 1
      ? rhrVal - rhrZObj.muEff
      : null;

  const sncSnaCritical =
    (hrvZObj !== null && hrvZObj.z <= -1.5) ||
    (rhrDelta !== null && rhrDelta >= 5.0) ||
    (hgZObj !== null && hgZObj.z <= -1.5) ||
    (hgAsymPct !== null && hgAsymPct >= 12.0) ||
    (sleepSecsVal !== null && sleepSecsVal < 21600) ||
    (muscStressVal !== null &&
      muscStressVal >= 5 &&
      physCapVal !== null &&
      physCapVal <= 1);
  if (sncSnaCritical) vetos.push("SNC_SNA_CRITICAL");

  // (D) Saturation corticale & métabolique
  const frustrationVal = finiteOrNull(prev.FrustrationTilt ?? today.FrustrationTilt);
  const corticalSaturation =
    (pvtZObj !== null && pvtZObj.z <= -1.2) ||
    (lapsesVal !== null && lapsesVal >= 2) ||
    (stroopZObj !== null && stroopZObj.z <= -1.2) ||
    (cogZRaw !== null && cogZRaw <= -1.0) ||
    (cogLoadVal !== null && cogLoadVal >= 30.0) ||
    (frustrationVal !== null && frustrationVal >= 6) ||
    (sleepHygNum === 0 && hrvZObj !== null && hrvZObj.z < -0.5);
  if (corticalSaturation) triggers.push("CORTICAL_SATURATION");

  const glycogenCost =
    fuelingVal !== null &&
    fuelingVal <= 1 &&
    physCapVal !== null &&
    physCapVal <= 2;
  if (glycogenCost) triggers.push("GLYCOGEN_INTERNAL_COST");

  const coldBathBlocked =
    latestStrengthHours !== null && latestStrengthHours < 6.0;

  // Cascade de priorité pour décision opérationnelle finale
  let effectiveDecision = tier;
  let maxAllowedIntensityTier = 3;
  let volumeMultiplier = 1.0;

  if (tier === "RED_OFF_RECOVERY" || sncSnaCritical) {
    maxAllowedIntensityTier = sncSnaCritical && tier !== "RED_OFF_RECOVERY" ? 1 : 0;
    volumeMultiplier = tier === "RED_OFF_RECOVERY" ? 0 : 0.6;
    if (tier === "GREEN_NOMINAL" || tier === "AMBER_ADJUST") {
      effectiveDecision = "ORANGE_Z1_SV1";
    }
  } else if (lockedZ1Z2Only) {
    maxAllowedIntensityTier = 1;
    volumeMultiplier = Math.min(volumeMultiplier, 0.85);
  } else if (tier === "ORANGE_Z1_SV1") {
    maxAllowedIntensityTier = 1;
    volumeMultiplier = 0.65;
  } else if (cautionTempoMax || tier === "AMBER_ADJUST" || glycogenCost) {
    maxAllowedIntensityTier = 2;
    volumeMultiplier = tier === "AMBER_ADJUST" ? 0.85 : 0.95;
  }

  return {
    score: globalScore,
    confidence: conf,
    tier,
    effectiveDecision,
    subScores: {
      auto: sAuto !== null ? Math.round(sAuto * 10) / 10 : null,
      snc: sSnc !== null ? Math.round(sSnc * 10) / 10 : null,
      musc: sMusc !== null ? Math.round(sMusc * 10) / 10 : null,
      meta: sMeta !== null ? Math.round(sMeta * 10) / 10 : null,
    },
    zScores: {
      hrv: hrvZObj ? Math.round(hrvZObj.z * 100) / 100 : null,
      restingHR: rhrZObj ? Math.round(rhrZObj.z * 100) / 100 : null,
      sleep: sleepZObj ? Math.round(sleepZObj.z * 100) / 100 : null,
      pvt: pvtZObj ? Math.round(pvtZObj.z * 100) / 100 : null,
      stroop: stroopZObj ? Math.round(stroopZObj.z * 100) / 100 : null,
      handgrip: hgZObj ? Math.round(hgZObj.z * 100) / 100 : null,
    },
    strain: {
      residual36h: Math.round(eRes36 * 10) / 10,
      residual48h: Math.round(residualStrain48 * 10) / 10,
      latestStrengthHours:
        latestStrengthHours !== null ? Math.round(latestStrengthHours * 10) / 10 : null,
    },
    gates: {
      eccentric: gateEccentric,
      ankle: ankleGate,
      sncSnaCritical,
      corticalSaturation,
      glycogenCost,
      coldBathBlocked,
      blockRunAndPlyo: ankleStop || ankleWarning || lockedZ1Z2Only,
      noIhht: hrvZObj !== null && hrvZObj.z < -2.0,
    },
    vetos,
    triggers,
    maxAllowedIntensityTier,
    volumeMultiplier,
  };
}

/**
 * Formule fermée exacte EWMA : budget TSS hebdomadaire pour un `rampRate` cible.
 * @param {number} ctl
 * @param {number} rampRate
 * @returns {number}
 */
export function computeWeeklyTssForRampRate(ctl, rampRate) {
  return 7 * (ctl + rampRate / EWMA_WEEKLY_FACTOR);
}

/**
 * Plafond de sécurité `rampRate` selon le CTL courant (`QUANT_MODEL.md` §2.2).
 * @param {number} ctl
 * @returns {number}
 */
export function getMaxSafeRampRate(ctl) {
  if (ctl < 50) return 7.0;
  if (ctl < 80) return 6.0;
  return 5.0;
}

/**
 * Facteur exponentiel d'affûtage `f_vol(u)` (`QUANT_MODEL.md` §2.3).
 * @param {number} dayIndexInTaper `0 .. durationDays - 1`
 * @param {number} durationDays
 * @param {{ aggressive?: boolean }} [options]
 * @returns {number}
 */
export function computeTaperVolumeFactor(
  dayIndexInTaper,
  durationDays,
  { aggressive = false } = {}
) {
  const d = Math.max(1, durationDays);
  const u = clip(dayIndexInTaper, 0, d - 1);
  const fMin = aggressive ? 0.25 : 0.35;
  const tau = (aggressive ? 0.24 : 0.32) * d;
  return fMin + (1 - fMin) * Math.exp(-u / tau);
}

/**
 * Simule 7 jours EWMA à charge moyenne constante et vérifie ACWR <= 1.35 et TSB/CTL >= -0.35.
 */
function checkWeeklySafetyProjection(ctl0, atl0, weeklyTss) {
  const dailyLoad = weeklyTss / 7;
  let ctl = ctl0;
  let atl = atl0;
  let maxAcwr = 0;
  let minTsbRatio = Infinity;

  for (let d = 0; d < 7; d++) {
    ctl = EWMA_GAMMA_CTL * ctl + (1 - EWMA_GAMMA_CTL) * dailyLoad;
    atl = EWMA_GAMMA_ATL * atl + (1 - EWMA_GAMMA_ATL) * dailyLoad;
    const denom = Math.max(ctl, 20);
    maxAcwr = Math.max(maxAcwr, atl / denom);
    minTsbRatio = Math.min(minTsbRatio, (ctl - atl) / denom);
  }

  return {
    safe: maxAcwr <= 1.35 && minTsbRatio >= -0.35,
    ctlEnd: ctl,
    atlEnd: atl,
    maxAcwr: Math.round(maxAcwr * 1000) / 1000,
    minTsbRatio: Math.round(minTsbRatio * 1000) / 1000,
  };
}

/**
 * Calcule l'ACWR découplé : moyenne quotidienne J-6..J0 divisée par moyenne J-27..J-7
 * (plancher de sécurité 20 pour éviter toute explosion sur faible charge chronique).
 * @param {Array<number>} dailyLoads
 */
export function computeDecoupledAcwr(dailyLoads = []) {
  const clean = (Array.isArray(dailyLoads) ? dailyLoads : []).map((v) => {
    const n = finiteOrNull(v);
    return n !== null && n > 0 ? n : 0;
  });
  if (clean.length === 0) {
    return { acuteAvg: 0, chronicAvg: 0, acwrDecoupled: 0 };
  }
  const acuteSlice = clean.slice(-7);
  const chronicSlice = clean.length > 7 ? clean.slice(-28, -7) : [];
  const acuteAvg =
    acuteSlice.reduce((s, v) => s + v, 0) / Math.max(1, acuteSlice.length);
  const chronicAvg =
    chronicSlice.length > 0
      ? chronicSlice.reduce((s, v) => s + v, 0) / chronicSlice.length
      : 0;
  const denom = Math.max(chronicAvg, 20);
  const acwrDecoupled = Math.round((acuteAvg / denom) * 1000) / 1000;
  return {
    acuteAvg: Math.round(acuteAvg * 100) / 100,
    chronicAvg: Math.round(chronicAvg * 100) / 100,
    acwrDecoupled,
  };
}

/**
 * Calcule la Monotonie (mu / sigma) et le Strain (charge_7j * monotonie) de Foster sur 7 jours.
 * Borne proprement la monotonie à 10.0 lorsque sigma -> 0 sur charge non nulle.
 * @param {Array<number>} dailyLoads7d
 */
export function computeFosterMonotonyStrain(dailyLoads7d = []) {
  const arr = (Array.isArray(dailyLoads7d) ? dailyLoads7d : [])
    .slice(-7)
    .map((v) => {
      const n = finiteOrNull(v);
      return n !== null && n > 0 ? n : 0;
    });
  while (arr.length < 7) arr.unshift(0);

  const weeklyLoad = arr.reduce((s, v) => s + v, 0);
  const mean = weeklyLoad / 7;
  if (weeklyLoad <= 0) {
    return {
      weeklyLoad: 0,
      fosterMonotony: 0,
      fosterStrain: 0,
      monotonyAlert: false,
    };
  }
  const variance = arr.reduce((s, v) => s + (v - mean) * (v - mean), 0) / 7;
  const std = Math.sqrt(Math.max(0, variance));
  const rawMonotony = std < 1e-6 ? 10.0 : clip(mean / std, 0, 10.0);
  const fosterMonotony = Math.round(rawMonotony * 100) / 100;
  const fosterStrain = Math.round(weeklyLoad * fosterMonotony);
  return {
    weeklyLoad: Math.round(weeklyLoad),
    fosterMonotony,
    fosterStrain,
    monotonyAlert: fosterMonotony > 2.0,
  };
}

/**
 * Normalise l'empreinte hebdomadaire réelle de l'athlète (`athleteFootprint`)
 * avec repli optionnel sur `horizonSnapshot`.
 */
function normalizeAthleteFootprint(athleteFootprint, horizonSnapshot = null) {
  const fp =
    athleteFootprint && typeof athleteFootprint === "object" ? athleteFootprint : null;
  const loadEnv =
    horizonSnapshot?.longTermLoadEnvelope ?? horizonSnapshot?.loadEnvelope ?? null;
  const weeklyVol = horizonSnapshot?.weeklyVolume ?? null;

  const rawMins = finiteOrNull(fp?.weeklyMinutesAvg);
  const rawHours =
    finiteOrNull(fp?.weeklyHoursAvg) ??
    (rawMins !== null && rawMins > 0 ? rawMins / 60 : null) ??
    finiteOrNull(weeklyVol?.avgWeeklyHours) ??
    finiteOrNull(loadEnv?.weeklyHoursAvg90d);

  const rawTss =
    finiteOrNull(fp?.weeklyTssAvg) ??
    finiteOrNull(weeklyVol?.avgWeeklyLoad) ??
    finiteOrNull(loadEnv?.weeklyTssAvg90d);

  const weeklyHoursAvg =
    rawHours !== null && rawHours > 0 ? clip(rawHours, 1, 45) : null;
  const weeklyMinutesAvg =
    weeklyHoursAvg !== null ? Math.round(weeklyHoursAvg * 60) : null;
  const weeklyTssAvg =
    rawTss !== null && rawTss > 0
      ? clip(Math.round(rawTss), 50, 3500)
      : weeklyHoursAvg !== null
        ? Math.round(weeklyHoursAvg * 100 * 0.68 * 0.68)
        : null;

  const rawLong = finiteOrNull(fp?.typicalLongSessionMin);
  const typicalLongSessionMin =
    rawLong !== null && rawLong > 0 ? clip(Math.round(rawLong), 60, 480) : null;

  const rawMid = finiteOrNull(fp?.typicalMidweekSessionMin);
  const typicalMidweekSessionMin =
    rawMid !== null && rawMid > 0 ? clip(Math.round(rawMid), 30, 300) : null;

  const byDayOfWeek =
    fp?.byDayOfWeek && typeof fp.byDayOfWeek === "object" ? fp.byDayOfWeek : null;

  return {
    hasExplicitFootprint:
      fp !== null && (weeklyHoursAvg !== null || weeklyTssAvg !== null),
    hasSnapshotVolume: weeklyHoursAvg !== null || weeklyTssAvg !== null,
    weeklyHoursAvg,
    weeklyMinutesAvg,
    weeklyTssAvg,
    typicalLongSessionMin,
    typicalMidweekSessionMin,
    byDayOfWeek,
  };
}

/**
 * Résout la durée habituelle (min) d'un jour de la semaine depuis l'empreinte réelle.
 */
function resolveDayTypicalMin(footprint, dayIndex) {
  if (!footprint || typeof footprint !== "object") return null;
  const byDay = footprint.byDayOfWeek;
  if (byDay && typeof byDay === "object") {
    const dayKey = DAY_KEYS[dayIndex];
    const entry = Array.isArray(byDay)
      ? byDay[dayIndex]
      : (byDay[dayKey] ?? byDay[String(dayIndex)]);
    if (typeof entry === "number" && Number.isFinite(entry) && entry > 0) {
      return clip(Math.round(entry), 20, 600);
    }
    if (entry && typeof entry === "object") {
      const val =
        finiteOrNull(entry.typicalDurationMin) ??
        finiteOrNull(entry.avgDurationMin) ??
        finiteOrNull(entry.durationMin) ??
        finiteOrNull(entry.avgMinutes) ??
        finiteOrNull(entry.typicalMinutes);
      if (val !== null && val > 0) {
        return clip(Math.round(val), 20, 600);
      }
    }
  }
  const isWeekend = dayIndex === 5 || dayIndex === 6;
  const fallback = isWeekend
    ? finiteOrNull(footprint.typicalLongSessionMin)
    : finiteOrNull(footprint.typicalMidweekSessionMin);
  return fallback !== null && fallback > 0 ? clip(Math.round(fallback), 20, 600) : null;
}

const VALID_STIMULUS_PLACEMENTS = new Set(["fresh", "fatigued_kj", "mixed"]);
const VALID_EFFORT_SIGNATURES = new Set([
  "steady_tte",
  "climbing_torque",
  "stochastic_surges",
  "all_round",
]);
const VALID_LIMITERS = new Set([
  "durability_kj",
  "sv2_tte",
  "vo2_ceiling",
  "sv1_fatmax",
  "neuromuscular",
]);
const VALID_RHYTHMS = new Set(["3:1", "2:1", "block_issurin"]);
const VALID_VOLUME_STRATEGIES = new Set(["maintain", "build", "consolidate"]);

/**
 * Normalise l'objet `engineDirectives` issu d'un Cadre d'Entraînement (`trainingBlueprint`).
 */
function normalizeEngineDirectives(rawDirectives) {
  if (!rawDirectives || typeof rawDirectives !== "object") return null;

  const rawPlacement = String(rawDirectives.stimulusPlacement ?? "fresh")
    .toLowerCase()
    .trim();
  const stimulusPlacement = VALID_STIMULUS_PLACEMENTS.has(rawPlacement)
    ? rawPlacement
    : "fresh";

  const rawPreload = finiteOrNull(rawDirectives.preloadKjTarget);
  const preloadKjTarget =
    rawPreload !== null && rawPreload > 0
      ? clip(Math.round(rawPreload), 400, 5000)
      : 2000;

  const rawSig = String(rawDirectives.effortSignature ?? "all_round")
    .toLowerCase()
    .trim();
  const effortSignature = VALID_EFFORT_SIGNATURES.has(rawSig)
    ? rawSig
    : "all_round";

  const rawLimiter = String(rawDirectives.primaryLimiter ?? "durability_kj")
    .toLowerCase()
    .trim();
  const primaryLimiter = VALID_LIMITERS.has(rawLimiter)
    ? rawLimiter
    : "durability_kj";

  const rawRhythm = String(rawDirectives.periodizationRhythm ?? "3:1")
    .toLowerCase()
    .trim();
  const periodizationRhythm = VALID_RHYTHMS.has(rawRhythm) ? rawRhythm : "3:1";

  const rawModel = String(rawDirectives.intensityModel ?? "POLARIZED")
    .toUpperCase()
    .trim();
  const intensityModel = MODEL_RATIOS[rawModel] ? rawModel : "POLARIZED";

  let volumeDirective = null;
  if (rawDirectives.volumeDirective && typeof rawDirectives.volumeDirective === "object") {
    const vd = rawDirectives.volumeDirective;
    const rawStrat = String(vd.strategy ?? "maintain").toLowerCase().trim();
    const strategy = VALID_VOLUME_STRATEGIES.has(rawStrat) ? rawStrat : "maintain";
    const baseH = finiteOrNull(vd.baselineHours);
    const targetH = finiteOrNull(vd.targetWeeklyHours);
    const rampPct = finiteOrNull(vd.maxWeeklyRampPct);
    volumeDirective = {
      strategy,
      baselineHours: baseH !== null && baseH > 0 ? clip(baseH, 1, 45) : null,
      targetWeeklyHours: targetH !== null && targetH > 0 ? clip(targetH, 1, 45) : null,
      maxWeeklyRampPct: rampPct !== null ? clip(rampPct, 0, 15) : 10,
    };
  }

  const hq =
    rawDirectives.holisticQuotas && typeof rawDirectives.holisticQuotas === "object"
      ? rawDirectives.holisticQuotas
      : {};
  const holisticQuotas = {
    kboxPerWeek: clip(Math.round(finiteOrNull(hq.kboxPerWeek) ?? 2), 0, 2),
    mobilityPerWeek: clip(Math.round(finiteOrNull(hq.mobilityPerWeek) ?? 2), 0, 5),
    breathRecoveryPerWeek: clip(
      Math.round(finiteOrNull(hq.breathRecoveryPerWeek) ?? 2),
      0,
      5
    ),
    mentalPerWeek: clip(Math.round(finiteOrNull(hq.mentalPerWeek) ?? 1), 0, 4),
  };

  return {
    stimulusPlacement,
    preloadKjTarget,
    effortSignature,
    primaryLimiter,
    periodizationRhythm,
    intensityModel,
    volumeDirective,
    holisticQuotas,
  };
}

const VALID_COGNITIVE_SLOTS = new Set([
  "none",
  "morning_grind",
  "afternoon_grind",
  "evening_grind",
  "full_day_deep_work",
]);

function normalizeCognitiveSlot(val) {
  const s = String(val ?? "none").toLowerCase().trim();
  return VALID_COGNITIVE_SLOTS.has(s) ? s : "none";
}

function resolveCognitiveTiming(slot, defaultHour) {
  if (slot === "afternoon_grind" || slot === "evening_grind") {
    return { startHour: 8, startMinute: 30 };
  }
  if (slot === "morning_grind") {
    return { startHour: 17, startMinute: 30 };
  }
  return { startHour: defaultHour, startMinute: 0 };
}

/**
 * Construit un libellé court reliant la séance générée à l'existant et à l'objectif.
 */
function buildSessionEvolutionNote({
  slotType,
  compiledName,
  durationMin,
  dayTypicalMin,
  footprint,
  trajectoryContext,
  directives = null,
  transferApplied = null,
  cognitiveLoadSlot = "none",
}) {
  const baseLabel =
    dayTypicalMin !== null
      ? `Base habituelle ${formatIcuDuration(dayTypicalMin)}`
      : footprint?.weeklyHoursAvg
        ? `Base ${Math.round(footprint.weeklyHoursAvg * 10) / 10}h/sem`
        : "Calibrage trajectoire";

  const cogNote =
    cognitiveLoadSlot === "afternoon_grind" || cognitiveLoadSlot === "evening_grind"
      ? ` · Placé à 08h30 avant ${cognitiveLoadSlot} (préservation préfrontale)`
      : cognitiveLoadSlot === "morning_grind"
        ? " · Placé à 17h30 après morning_grind + NSDR"
        : cognitiveLoadSlot === "full_day_deep_work"
          ? " · Jour deep work allégé"
          : "";

  if (directives && transferApplied) {
    const placeTxt =
      transferApplied.placementMode === "fatigued_kj" &&
      transferApplied.preloadKjEstimated > 0
        ? `post-${transferApplied.preloadKjEstimated} kJ (Durabilité)`
        : "Frais";
    const blockMatch = String(compiledName ?? "").match(
      /\b(\d+x\d+m|\d+x\(\d+m\+\d+m\)|30\/15|Tabata|\d+x12s)\b/i
    );
    const blockTxt = blockMatch ? blockMatch[1] : formatIcuDuration(durationMin);
    if (slotType === "LONG_Z1") {
      return `${baseLabel} · Cadre : Sortie longue ${formatIcuDuration(durationMin)} ${placeTxt}${cogNote}`;
    }
    if (slotType === "KEY_Z2" || slotType === "KEY_Z3") {
      return `${baseLabel} · Cadre : ${compiledName.split("·")[0].trim()} ${blockTxt} ${placeTxt}${cogNote}`;
    }
    if (slotType === "KBOX_STRENGTH") {
      return `${baseLabel} · Cadre : Force kBox (${directives.primaryLimiter})${cogNote}`;
    }
    return `${baseLabel} · Cadre : Endurance SV1 (${formatIcuDuration(durationMin)})${cogNote}`;
  }

  const physioGaps = Array.isArray(trajectoryContext?.goalGaps)
    ? trajectoryContext.goalGaps.filter((g) => g.category === "physio")
    : [];
  const physioLabel = physioGaps.length
    ? physioGaps
        .map((g) =>
          g.metric === "sv2W"
            ? "SV2"
            : g.metric === "sv1W"
              ? "SV1"
              : g.metric === "ftpW"
                ? "FTP"
                : g.metric
        )
        .join("/")
    : "SV2/FTP";

  if (slotType === "LONG_Z1") {
    return `${baseLabel} · Sortie longue ${formatIcuDuration(durationMin)} (durabilité & oxydation lipidique)${cogNote}`;
  }
  if (slotType === "KEY_Z2" || slotType === "KEY_Z3") {
    const blockMatch = String(compiledName ?? "").match(/\b(\d+x\d+m|30\/15|Tabata)\b/i);
    const blockTxt = blockMatch ? blockMatch[1] : slotType === "KEY_Z3" ? "VO2max" : "Seuil/SST";
    return `${baseLabel} · Évolution ${physioLabel} : +${blockTxt} intégré sur socle SV1 (${formatIcuDuration(durationMin)})${cogNote}`;
  }
  if (slotType === "KBOX_STRENGTH") {
    return `${baseLabel} · Force excentrique flywheel & résilience musculo-tendineuse${cogNote}`;
  }
  return `${baseLabel} · Consolidation aérobie SV1 (${formatIcuDuration(durationMin)})${cogNote}`;
}

/**
 * Calcule la trajectoire Macro -> Méso -> Micro et les écarts aux objectifs.
 */
export function computeHorizonTrajectory({
  currentCtl = null,
  currentAtl = null,
  goals = [],
  mesocycles = [],
  athleteProfile = {},
  horizonSnapshot = null,
  athleteFootprint = null,
  trainingBlueprint = null,
  nowIso,
} = {}) {
  const safeNow = nowIso ? new Date(nowIso) : new Date();
  const baseDate = Number.isNaN(safeNow.getTime()) ? new Date() : safeNow;
  const baseYmd = baseDate.toISOString().slice(0, 10);

  const loadEnv =
    horizonSnapshot?.longTermLoadEnvelope ??
    horizonSnapshot?.loadEnvelope ??
    null;
  const powerCurve =
    horizonSnapshot?.powerDurationCurve ??
    horizonSnapshot?.powerCurve ??
    null;
  const bio60 =
    horizonSnapshot?.biomarkers60d ??
    horizonSnapshot?.baselines60d ??
    null;

  const directives = normalizeEngineDirectives(trainingBlueprint?.engineDirectives);
  const normFp = normalizeAthleteFootprint(athleteFootprint, horizonSnapshot);

  const ctl0 = Math.max(
    0,
    finiteOrNull(currentCtl) ??
      finiteOrNull(horizonSnapshot?.currentLoad?.ctl) ??
      finiteOrNull(loadEnv?.currentCtl) ??
      50
  );
  const atl0 = Math.max(
    0,
    finiteOrNull(currentAtl) ??
      finiteOrNull(horizonSnapshot?.currentLoad?.atl) ??
      finiteOrNull(loadEnv?.currentAtl) ??
      ctl0
  );

  const cogLoadMedian = finiteOrNull(bio60?.CogLoadUA?.median) ?? 0;
  const age = finiteOrNull(athleteProfile?.age) ?? 35;
  const isIssurinBlock = directives?.periodizationRhythm === "block_issurin";
  const cycleLength =
    directives?.periodizationRhythm === "2:1" || isIssurinBlock
      ? 3
      : directives?.periodizationRhythm === "3:1"
        ? 4
        : age >= 45 || ctl0 >= 85 || cogLoadMedian > 50
          ? 3
          : 4; // 2:1 vs 3:1

  const activeGoals = (Array.isArray(goals) ? goals : []).filter(
    (g) => g && g.status !== "archived" && g.status !== "completed"
  );

  const prioRank = { A: 0, B: 1, C: 2 };
  const sortedByPrio = (list) =>
    [...list].sort(
      (a, b) => (prioRank[a?.priority] ?? 9) - (prioRank[b?.priority] ?? 9)
    );

  // Trouver le prochain événement A ou B daté et valide
  const datedEvents = activeGoals
    .filter(
      (g) =>
        g.category === "event" &&
        typeof g.targetDate === "string" &&
        /^\d{4}-\d{2}-\d{2}$/.test(g.targetDate) &&
        Number.isFinite(Date.parse(`${g.targetDate}T00:00:00Z`)) &&
        g.targetDate >= baseYmd
    )
    .sort((a, b) => a.targetDate.localeCompare(b.targetDate));
  const primaryEvent =
    datedEvents.find((g) => g.priority === "A") ??
    datedEvents.find((g) => g.priority === "B") ??
    datedEvents[0] ??
    null;

  const volumeGoals = sortedByPrio(
    activeGoals.filter(
      (g) =>
        g.category === "volume" &&
        finiteOrNull(g.metrics?.targetWeeklyHours) !== null &&
        finiteOrNull(g.metrics?.targetWeeklyHours) > 0
    )
  );
  const primaryVolumeGoal = volumeGoals[0] ?? null;
  const targetVolumeHours = primaryVolumeGoal
    ? clip(finiteOrNull(primaryVolumeGoal.metrics.targetWeeklyHours), 1, 45)
    : null;
  const physioGoals = sortedByPrio(
    activeGoals.filter((g) => g.category === "physio")
  );

  const rawWeeks = primaryEvent
    ? Math.ceil(
        (Date.parse(`${primaryEvent.targetDate}T00:00:00Z`) -
          Date.parse(`${baseYmd}T00:00:00Z`)) /
          (7 * 86400000)
      ) + 1
    : 8;
  const horizonWeeks = Number.isFinite(rawWeeks)
    ? Math.max(4, Math.min(16, rawWeeks))
    : 8;

  const activeMeso =
    (Array.isArray(mesocycles) ? mesocycles : []).find(
      (m) => m.status === "active"
    ) ??
    mesocycles?.[0] ??
    null;

  const directiveVol = directives?.volumeDirective ?? null;
  const anchoredBaselineHours =
    normFp.weeklyHoursAvg ?? directiveVol?.baselineHours ?? null;
  const anchoredBaselineTss =
    normFp.weeklyTssAvg ??
    (anchoredBaselineHours !== null
      ? Math.round(anchoredBaselineHours * 100 * 0.68 * 0.68)
      : null);
  const useFootprintAnchor =
    (normFp.hasSnapshotVolume || directiveVol !== null) &&
    anchoredBaselineHours !== null &&
    anchoredBaselineTss !== null;

  const effectiveTargetVolHours =
    directiveVol?.targetWeeklyHours ?? targetVolumeHours;
  const maxRampRatio =
    directiveVol?.maxWeeklyRampPct != null
      ? directiveVol.maxWeeklyRampPct / 100
      : 0.10;

  let simCtl = ctl0;
  let simAtl = atl0;
  let simHours = anchoredBaselineHours ?? 0;
  let peakBlockTss = useFootprintAnchor
    ? Math.max(anchoredBaselineTss, 7 * ctl0)
    : 7 * ctl0;
  let peakBlockHours = anchoredBaselineHours ?? 0;
  const weeks = [];

  const volumeDeltaRatio =
    useFootprintAnchor && effectiveTargetVolHours !== null
      ? Math.abs(effectiveTargetVolHours - anchoredBaselineHours) /
        Math.max(1, anchoredBaselineHours)
      : 0;
  const isExplicitVolumeFocus =
    useFootprintAnchor &&
    (directiveVol?.strategy === "build" ||
      (effectiveTargetVolHours !== null &&
        volumeDeltaRatio > 0.05 &&
        (!primaryEvent ||
          (prioRank[primaryVolumeGoal?.priority] ?? 9) <=
            (prioRank[primaryEvent?.priority] ?? 9) ||
          effectiveTargetVolHours > anchoredBaselineHours)));

  for (let w = 0; w < horizonWeeks; w++) {
    const weekStart = new Date(baseDate.getTime() + w * 7 * 86400000);
    const weekEnd = new Date(weekStart.getTime() + 6 * 86400000);
    const weekStartYmd = weekStart.toISOString().slice(0, 10);
    const weekEndYmd = weekEnd.toISOString().slice(0, 10);

    let daysToEvent = null;
    if (primaryEvent?.targetDate) {
      daysToEvent = Math.round(
        (Date.parse(`${primaryEvent.targetDate}T00:00:00Z`) -
          weekStart.getTime()) /
          86400000
      );
    }

    const taperDays =
      primaryEvent?.priority === "A"
        ? 14
        : primaryEvent?.priority === "B"
          ? 6
          : 0;
    const inTaper =
      taperDays > 0 &&
      daysToEvent !== null &&
      daysToEvent >= 0 &&
      daysToEvent < taperDays + 7;
    const isDeload = !inTaper && !isIssurinBlock && (w + 1) % cycleLength === 0;
    const issurinLabels = ["Accumulation", "Transmutation", "Réalisation"];
    const issurinBlock =
      isIssurinBlock && !inTaper ? issurinLabels[w % 3] : null;

    let phase = "BASE";
    let ifTarget = 0.68;
    let modelType =
      directives?.intensityModel ||
      activeMeso?.distributionModel?.toUpperCase?.() ||
      "POLARIZED";
    let plannedRamp = Math.min(4.0, getMaxSafeRampRate(simCtl));
    let weeklyTss;
    let durationMinTarget;

    if (inTaper) {
      phase = "TAPER";
      ifTarget = 0.76;
      const uMid = Math.max(0, taperDays - Math.max(1, daysToEvent ?? 3));
      const factor = computeTaperVolumeFactor(uMid, taperDays);
      if (useFootprintAnchor) {
        const taperBaseTss = Math.max(anchoredBaselineTss, peakBlockTss);
        const taperBaseHours = Math.max(anchoredBaselineHours, peakBlockHours);
        weeklyTss = Math.max(120, Math.round(taperBaseTss * factor));
        durationMinTarget = Math.max(90, Math.round(taperBaseHours * 60 * factor));
      } else {
        weeklyTss = Math.max(120, Math.round(peakBlockTss * factor));
        durationMinTarget = Math.round(
          (weeklyTss / (100 * ifTarget * ifTarget)) * 60
        );
      }
    } else if (isDeload) {
      phase = "DELOAD";
      ifTarget = 0.64;
      modelType = "HEALTH";
      if (useFootprintAnchor) {
        weeklyTss = Math.max(120, Math.round(peakBlockTss * 0.65));
        durationMinTarget = Math.max(90, Math.round(peakBlockHours * 60 * 0.65));
      } else {
        weeklyTss = Math.max(120, Math.round(peakBlockTss * 0.65));
        durationMinTarget = Math.round(
          (weeklyTss / (100 * ifTarget * ifTarget)) * 60
        );
      }
    } else {
      if (issurinBlock) {
        if (issurinBlock === "Accumulation") {
          phase = "ACCUMULATION";
          ifTarget = 0.69;
        } else if (issurinBlock === "Transmutation") {
          phase = "TRANSMUTATION";
          ifTarget = 0.74;
        } else {
          phase = "REALISATION";
          ifTarget = 0.76;
        }
      } else if (daysToEvent !== null && daysToEvent <= 28) {
        phase = "SPECIFIC";
        ifTarget = 0.74;
        if (!directives?.intensityModel) modelType = "PYRAMIDAL";
      } else if (daysToEvent !== null && daysToEvent <= 56) {
        phase = "BUILD";
        ifTarget = 0.72;
      }

      if (useFootprintAnchor) {
        let nextHours;
        if (issurinBlock === "Réalisation") {
          nextHours = anchoredBaselineHours * 0.80;
        } else if (issurinBlock === "Transmutation") {
          nextHours = anchoredBaselineHours * 0.96;
        } else if (directiveVol?.strategy === "consolidate") {
          nextHours = anchoredBaselineHours * 0.90;
        } else if (directiveVol?.strategy === "maintain") {
          nextHours = anchoredBaselineHours;
        } else if (
          (directiveVol?.strategy === "build" || isExplicitVolumeFocus) &&
          effectiveTargetVolHours !== null &&
          phase !== "SPECIFIC"
        ) {
          nextHours =
            effectiveTargetVolHours >= simHours
              ? Math.min(effectiveTargetVolHours, simHours * (1 + maxRampRatio))
              : Math.max(effectiveTargetVolHours, simHours * 0.90);
        } else if (phase === "SPECIFIC") {
          nextHours = anchoredBaselineHours * 0.95;
        } else if (phase === "BUILD" || physioGoals.length > 0) {
          nextHours = Math.min(
            anchoredBaselineHours * 1.03,
            Math.max(anchoredBaselineHours, simHours * 1.02)
          );
        } else {
          nextHours = anchoredBaselineHours;
        }
        nextHours = clip(nextHours, 1, 45);
        simHours = nextHours;

        const intensityAdj =
          issurinBlock === "Réalisation"
            ? 1.06
            : issurinBlock === "Transmutation" || phase === "SPECIFIC"
              ? 1.05
              : phase === "BUILD" || physioGoals.length > 0
                ? 1.03
                : 1.0;
        const rawAnchoredTss = Math.round(
          anchoredBaselineTss *
            (nextHours / Math.max(1, anchoredBaselineHours)) *
            intensityAdj
        );
        const maxRampedTss = Math.round(peakBlockTss * (1 + Math.max(0.10, maxRampRatio)));
        weeklyTss = Math.max(120, Math.min(rawAnchoredTss, maxRampedTss));
        peakBlockHours = Math.max(peakBlockHours, simHours);
        peakBlockTss = Math.max(peakBlockTss, weeklyTss);
        durationMinTarget = Math.max(60, Math.round(simHours * 60));
      } else {
        const maxSafe = getMaxSafeRampRate(simCtl);
        let candidateRamp = Math.min(plannedRamp, maxSafe);
        let candidateTss = computeWeeklyTssForRampRate(simCtl, candidateRamp);
        let proj = checkWeeklySafetyProjection(simCtl, simAtl, candidateTss);

        while (!proj.safe && candidateRamp > -2.0) {
          candidateRamp -= 0.5;
          candidateTss = computeWeeklyTssForRampRate(simCtl, candidateRamp);
          proj = checkWeeklySafetyProjection(simCtl, simAtl, candidateTss);
        }
        plannedRamp = candidateRamp;
        weeklyTss = Math.max(120, Math.round(candidateTss));
        if (issurinBlock === "Réalisation") {
          weeklyTss = Math.max(120, Math.round(peakBlockTss * 0.80));
        }
        peakBlockTss = Math.max(peakBlockTss, weeklyTss);
        durationMinTarget = Math.round(
          (weeklyTss / (100 * ifTarget * ifTarget)) * 60
        );
      }
    }

    const projFinal = checkWeeklySafetyProjection(simCtl, simAtl, weeklyTss);
    plannedRamp = Math.round((projFinal.ctlEnd - simCtl) * 10) / 10;
    simCtl = Math.round(projFinal.ctlEnd * 10) / 10;
    simAtl = Math.round(projFinal.atlEnd * 10) / 10;

    weeks.push({
      weekIndex: w,
      startDate: weekStartYmd,
      endDate: weekEndYmd,
      phase,
      issurinBlock,
      isDeload,
      inTaper,
      modelType,
      targetRampRate: plannedRamp,
      tssTarget: weeklyTss,
      durationMinTarget,
      projectedCtlEnd: simCtl,
      projectedAtlEnd: simAtl,
      projectedAcwr: projFinal.maxAcwr,
    });
  }

  // Écarts chiffrés aux 3 types d'objectifs
  const goalGaps = activeGoals.map((goal) => {
    if (goal.category === "event") {
      const targetCtl = finiteOrNull(goal.metrics?.targetCtl) ?? ctl0 + 10;
      return {
        goalId: goal.id,
        title: goal.title,
        category: "event",
        priority: goal.priority,
        currentValue: Math.round(ctl0 * 10) / 10,
        targetValue: targetCtl,
        gap: Math.round((targetCtl - ctl0) * 10) / 10,
        unit: "CTL",
      };
    }
    if (goal.category === "physio") {
      const metricKey = String(goal.metrics?.metric ?? "ftpW");
      const currentVal =
        finiteOrNull(athleteProfile?.[metricKey]) ??
        finiteOrNull(horizonSnapshot?.profile?.[metricKey]) ??
        (metricKey === "ftpW" ? finiteOrNull(powerCurve?.estimatedFtpW) : null) ??
        0;
      const targetVal = finiteOrNull(goal.metrics?.targetValue) ?? currentVal;
      return {
        goalId: goal.id,
        title: goal.title,
        category: "physio",
        priority: goal.priority,
        metric: metricKey,
        currentValue: currentVal,
        targetValue: targetVal,
        gap: Math.round((targetVal - currentVal) * 10) / 10,
        unit: metricKey === "weightKg" ? "kg" : "W",
      };
    }
    const currentHours =
      finiteOrNull(normFp.weeklyHoursAvg) ??
      finiteOrNull(horizonSnapshot?.weeklyVolume?.avgWeeklyHours) ??
      finiteOrNull(loadEnv?.weeklyHoursAvg90d) ??
      0;
    const targetHours = finiteOrNull(goal.metrics?.targetWeeklyHours) ?? 8;
    return {
      goalId: goal.id,
      title: goal.title,
      category: goal.category,
      priority: goal.priority,
      currentValue: currentHours,
      targetValue: targetHours,
      gap: Math.round((targetHours - currentHours) * 10) / 10,
      unit: "h/sem",
    };
  });

  const w0 = weeks[0];
  const baselineHours =
    anchoredBaselineHours !== null
      ? Math.round(anchoredBaselineHours * 10) / 10
      : Math.round((w0.durationMinTarget / 60) * 10) / 10;
  const baselineTss =
    anchoredBaselineTss !== null ? anchoredBaselineTss : w0.tssTarget;
  const targetHours = Math.round((w0.durationMinTarget / 60) * 10) / 10;
  const targetTss = w0.tssTarget;
  const deltaHours = Math.round((targetHours - baselineHours) * 10) / 10;
  const deltaPct =
    baselineHours > 0
      ? Math.round(((targetHours - baselineHours) / baselineHours) * 1000) / 10
      : 0;

  let objectiveFocus = "MAINTENANCE";
  let rationale = `Maintien du socle réel (${baselineHours}h/sem, ${baselineTss} TSS).`;
  if (w0.inTaper) {
    objectiveFocus = "EVENT_A_B_TAPER";
    rationale = `Affûtage pré-événement ${primaryEvent?.priority ?? "A/B"} : réduction exponentielle depuis ${baselineHours}h/sem (${deltaPct >= 0 ? "+" : ""}${deltaPct} %).`;
  } else if (directiveVol?.strategy === "consolidate") {
    objectiveFocus = "CONSOLIDATION";
    rationale = `Consolidation qualitative (${targetHours}h/sem, ${deltaPct} %) pour fraîcheur neuromusculaire.`;
  } else if (isExplicitVolumeFocus) {
    objectiveFocus = "VOLUME";
    rationale = `Objectif volume ${effectiveTargetVolHours}h/sem : rampe sécurisée max +${Math.round(maxRampRatio * 100)} %/sem depuis ${baselineHours}h/sem (cible S1 : ${targetHours}h).`;
  } else if (physioGoals.length > 0) {
    objectiveFocus = "PHYSIO_SV1_SV2_FTP";
    const metricsTxt = physioGoals
      .map((g) => g.metrics?.metric ?? "FTP")
      .join("/");
    rationale = `Développement physio (${metricsTxt}) : volume réel conservé (${targetHours}h/sem, ${deltaPct >= 0 ? "+" : ""}${deltaPct} %) et spécificité injectée dans les séances clés.`;
  } else if (primaryEvent) {
    objectiveFocus = "EVENT_BUILD";
    rationale = `Préparation ${primaryEvent.title ?? "événement"} : volume ancré sur ${baselineHours}h/sem (cible S1 : ${targetHours}h, ${targetTss} TSS).`;
  }

  const evolutionDelta = {
    baselineHours,
    targetHours,
    deltaHours,
    deltaPct,
    baselineTss,
    targetTss,
    objectiveFocus,
    rationale,
  };

  return {
    cyclePattern: isIssurinBlock ? "block_issurin" : cycleLength === 3 ? "2:1" : "3:1",
    currentCtl: Math.round(ctl0 * 10) / 10,
    currentAtl: Math.round(atl0 * 10) / 10,
    maxSustainableCtl: finiteOrNull(loadEnv?.maxSustainableCtl),
    estimatedFtpW: finiteOrNull(
      powerCurve?.estimatedFtpW ?? horizonSnapshot?.profile?.ftpW
    ),
    baselineWeeklyHours: baselineHours,
    baselineWeeklyTss: baselineTss,
    athleteFootprint: normFp.hasExplicitFootprint ? athleteFootprint : null,
    activeDirectives: directives,
    objectiveFocus,
    evolutionDelta,
    primaryEvent,
    currentWeek: weeks[0],
    weeks,
    goalGaps,
  };
}

/**
 * Calcule les 7 dates ISO (Lun..Dim) correspondant à une semaine ISO `YYYY-Www`.
 * @param {string} weekIso
 * @returns {string[]}
 */
export function resolveIsoWeekDates(weekIso) {
  const match = String(weekIso ?? "").trim().match(/^(\d{4})-W(0[1-9]|[1-4]\d|5[0-3])$/);
  if (!match) {
    throw new Error(`Clé de semaine ISO invalide : "${weekIso}".`);
  }
  const year = Number(match[1]);
  const week = Number(match[2]);
  const jan4 = new Date(Date.UTC(year, 0, 4));
  const jan4Day = jan4.getUTCDay() || 7;
  const mondayW1 = new Date(jan4.getTime() - (jan4Day - 1) * 86400000);
  const mondayTarget = new Date(mondayW1.getTime() + (week - 1) * 7 * 86400000);

  return DAY_KEYS.map((_, idx) =>
    new Date(mondayTarget.getTime() + idx * 86400000).toISOString().slice(0, 10)
  );
}

/**
 * Solveur déterministe glouton sous contraintes (`QUANT_MODEL.md` §3.4).
 */
export function allocateWeeklyPlan(input) {
  const {
    targets = {},
    days = [],
    lockedEvents = [],
    priorContext = {},
    athleteFootprint = null,
  } = input ?? {};
  const normFp =
    athleteFootprint && typeof athleteFootprint === "object"
      ? normalizeAthleteFootprint(athleteFootprint)
      : null;
  const hasFp = Boolean(normFp && normFp.hasExplicitFootprint);
  const minRestDays = clip(Math.round(finiteOrNull(targets.minRestDays) ?? 1), 0, 7);
  const zoneMode = targets.zoneMode ?? "TIZ";
  const rawRatio = Array.isArray(targets.zoneRatio) && targets.zoneRatio.length === 3
    ? targets.zoneRatio.map((r, i) => finiteOrNull(r) ?? MODEL_RATIOS.POLARIZED[i])
    : MODEL_RATIOS.POLARIZED;
  const [p1, p2, p3] = rawRatio;
  const safeTssTarget = Math.max(0, finiteOrNull(targets.tssTarget) ?? 0);
  const safeDurTarget = Math.max(0, finiteOrNull(targets.durationMinTarget) ?? 0);
  const safeKboxCount = Math.max(0, Math.round(finiteOrNull(targets.kboxCount) ?? 0));
  const safeMaxTier = clip(Math.round(finiteOrNull(targets.maxAllowedIntensityTier) ?? 3), 0, 3);

  const dayState = (Array.isArray(days) ? days : []).map((d, idx) => {
    const safeMaxMin = clip(Math.round(finiteOrNull(d?.maxMinutes) ?? 0), 0, 1440);
    const safeCog = clip(finiteOrNull(d?.cognitiveLoadExpected) ?? 30, 0, 100);
    const safeHour = clip(Math.round(finiteOrNull(d?.startHourDefault) ?? 18), 0, 23);
    const cognitiveLoadSlot = normalizeCognitiveSlot(d?.cognitiveLoadSlot);
    const cognitiveHours = clip(finiteOrNull(d?.cognitiveHours) ?? 0, 0, 14);
    const isHeavyDeepWork =
      cognitiveLoadSlot === "full_day_deep_work" || cognitiveHours >= 6;
    const timing = resolveCognitiveTiming(cognitiveLoadSlot, safeHour);
    return {
      dayIndex: d?.dayIndex ?? idx,
      dateISO: d?.dateISO,
      maxMinutes: safeMaxMin,
      remMinutes: safeMaxMin,
      allowedSports: new Set(Array.isArray(d?.allowedSports) ? d.allowedSports : ["Ride"]),
      availableEquipment: new Set(Array.isArray(d?.availableEquipment) ? d.availableEquipment : []),
      cogLoad: safeCog,
      cognitiveLoadSlot,
      cognitiveHours,
      isHeavyDeepWork,
      startHour: timing.startHour,
      startMinute: timing.startMinute,
      events: [],
      notes: [],
      tssUsed: 0,
    };
  });

  const absHour = (dayIdx, hour = 18, minute = 0) => dayIdx * 24 + hour + minute / 60;
  const keyHours = [];
  const tier3Hours = [];
  const kboxHours = [];

  for (const prev of Array.isArray(priorContext.recentEvents) ? priorContext.recentEvents : []) {
    if (!prev || typeof prev !== "object") continue;
    const prevDay = finiteOrNull(prev.dayIndex);
    if (prevDay === null) continue;
    const h = absHour(
      prevDay,
      finiteOrNull(prev.startHour) ?? 18,
      finiteOrNull(prev.startMinute) ?? 0
    );
    if ((finiteOrNull(prev.intensityTier) ?? 0) >= 2) keyHours.push(h);
    if (prev.intensityTier === 3) tier3Hours.push(h);
    if (prev.isEccentricKbox) kboxHours.push(h);
  }

  let tssRem = safeTssTarget;
  let durRem = safeDurTarget;
  let hasLongRide = false;
  let longDayIdx = -1;
  let placedKbox = 0;

  const lockedConflicts = [];
  const decisionLog = [];

  const wbltAlert = Boolean(priorContext?.wbltAlert);
  const estimateWorkKj = (durMin, tier) => {
    const rate = tier === 3 ? 14 : tier === 2 ? 12 : 10;
    return Math.round((finiteOrNull(durMin) ?? 60) * rate);
  };
  const checkKeyKboxAllowed = (hKey, keyWorkKj, hKbox) => {
    const evKey = { kind: "KEY_RIDE", h: hKey, workKj: keyWorkKj };
    const evKbox = { kind: "KBOX_HEAVY", h: hKbox };
    return evaluateDirectionalInterference(evKey, evKbox, { wbltAlert });
  };

  for (const ev of Array.isArray(lockedEvents) ? lockedEvents : []) {
    if (!ev || typeof ev !== "object") continue;
    const ds = dayState[ev.dayIndex];
    if (!ds) continue;
    const evDur = clip(Math.round(finiteOrNull(ev.durationMin) ?? 0), 0, 1440);
    const evTss = Math.max(0, finiteOrNull(ev.tss) ?? 0);
    const evHour = clip(Math.round(finiteOrNull(ev.startHour) ?? ds.startHour), 0, 23);
    const evMinute = clip(
      Math.round(finiteOrNull(ev.startMinute) ?? ds.startMinute ?? 0),
      0,
      59
    );
    const h = absHour(ev.dayIndex, evHour, evMinute);

    if ((finiteOrNull(ev.intensityTier) ?? 0) >= 2) {
      for (const kh of keyHours) {
        const gap = Math.abs(h - kh);
        if (gap < 48) {
          lockedConflicts.push({
            rule: "KEY_48H",
            dayIndex: ev.dayIndex,
            dateISO: ds.dateISO ?? null,
            hoursGap: Math.round(gap * 100) / 100,
            reason: `Séance clé verrouillée à ${Math.round(gap * 10) / 10}h d'une autre séance clé (< 48h).`,
          });
        }
      }
    }
    if (ev.intensityTier === 3) {
      for (const kb of kboxHours) {
        const gap = Math.abs(h - kb);
        if (gap < 36) {
          lockedConflicts.push({
            rule: "KBOX_SV2_36H",
            dayIndex: ev.dayIndex,
            dateISO: ds.dateISO ?? null,
            hoursGap: Math.round(gap * 100) / 100,
            reason: `Séance SV2+ verrouillée à ${Math.round(gap * 10) / 10}h d'une séance kBox (< 36h).`,
          });
        }
      }
    }
    if (ev.isEccentricKbox) {
      for (const t3 of tier3Hours) {
        const gap = Math.abs(h - t3);
        if (gap < 36) {
          lockedConflicts.push({
            rule: "KBOX_SV2_36H",
            dayIndex: ev.dayIndex,
            dateISO: ds.dateISO ?? null,
            hoursGap: Math.round(gap * 100) / 100,
            reason: `Séance kBox verrouillée à ${Math.round(gap * 10) / 10}h d'une séance SV2+ (< 36h).`,
          });
        }
      }
      for (const kb of kboxHours) {
        const gap = Math.abs(h - kb);
        if (gap < 48) {
          lockedConflicts.push({
            rule: "KBOX_48H",
            dayIndex: ev.dayIndex,
            dateISO: ds.dateISO ?? null,
            hoursGap: Math.round(gap * 100) / 100,
            reason: `Séance kBox verrouillée à ${Math.round(gap * 10) / 10}h d'une autre kBox (< 48h).`,
          });
        }
      }
    }

    ds.events.push({
      ...ev,
      durationMin: evDur,
      tss: evTss,
      startHour: evHour,
      startMinute: evMinute,
      locked: true,
    });
    ds.remMinutes = Math.max(0, ds.remMinutes - evDur);
    ds.tssUsed += evTss;
    tssRem -= evTss;
    durRem -= evDur;
    if ((finiteOrNull(ev.intensityTier) ?? 0) >= 2) keyHours.push(h);
    if (ev.intensityTier === 3) tier3Hours.push(h);
    if (ev.isEccentricKbox) {
      kboxHours.push(h);
      placedKbox += 1;
    }
    if (ev.intensityTier === 1 && evDur >= 90) {
      hasLongRide = true;
      longDayIdx = ev.dayIndex;
    }
    decisionLog.push({
      dayIndex: ev.dayIndex,
      dateISO: ds.dateISO ?? null,
      type: ev.type ?? "LOCKED",
      action: "locked_preserved",
      reason: "Séance verrouillée préservée sans déplacement.",
    });
  }

  const ctl0 = Math.max(0, finiteOrNull(priorContext.ctl0) ?? 50);
  const dailyTssCap = Math.max(1.8 * ctl0 + 40, 0.42 * safeTssTarget);
  const pickEnduranceSport = (ds) =>
    ["Ride", "VirtualRide", "Run", "Swim"].find((sp) =>
      ds.allowedSports.has(sp)
    ) ?? null;

  // Préparation des cibles du squelette (Sortie Longue + Séances Clés + kBox)
  const maxTier = safeMaxTier;
  const availCardioDays = dayState.filter(
    (ds) => pickEnduranceSport(ds) && ds.maxMinutes >= 30
  ).length;
  const approxSessions = Math.max(3, availCardioDays - minRestDays);
  const rawKeysTarget =
    zoneMode === "TIZ"
      ? Math.round(((p2 + p3) * safeDurTarget) / 22)
      : Math.round((p2 + p3) * approxSessions);
  const minAdmissibleKeys =
    availCardioDays >= 5 && safeTssTarget >= 200 && p2 + p3 >= 0.15 ? 2 : 1;
  const totalKeysTarget =
    maxTier <= 1 ? 0 : Math.min(3, Math.max(minAdmissibleKeys, rawKeysTarget));

  const shareZ3 = p2 + p3 > 0 ? p3 / (p2 + p3) : 0.5;
  let targetZ3 = maxTier >= 3 ? Math.round(totalKeysTarget * shareZ3) : 0;
  let targetZ2 = maxTier >= 2 ? Math.max(0, totalKeysTarget - targetZ3) : 0;
  const primaryLimiter = String(targets.primaryLimiter ?? "").toLowerCase();
  if (primaryLimiter === "vo2_ceiling" && maxTier >= 3 && totalKeysTarget >= 1) {
    targetZ3 = Math.max(targetZ3, Math.min(2, totalKeysTarget));
    targetZ2 = Math.max(0, totalKeysTarget - targetZ3);
  } else if (
    (primaryLimiter === "sv2_tte" || primaryLimiter === "sv1_fatmax") &&
    maxTier >= 2 &&
    totalKeysTarget >= 1
  ) {
    targetZ2 = Math.max(targetZ2, Math.min(2, totalKeysTarget));
    targetZ3 = maxTier >= 3 ? Math.max(0, totalKeysTarget - targetZ2) : 0;
  } else if (primaryLimiter === "neuromuscular" && maxTier >= 3 && totalKeysTarget >= 1) {
    targetZ3 = Math.max(1, targetZ3);
    targetZ2 = maxTier >= 2 ? Math.max(0, totalKeysTarget - targetZ3) : 0;
  }
  const lockedZ3 = (Array.isArray(lockedEvents) ? lockedEvents : []).filter(
    (e) => e && e.intensityTier === 3
  ).length;
  const lockedZ2 = (Array.isArray(lockedEvents) ? lockedEvents : []).filter(
    (e) => e && e.intensityTier === 2
  ).length;
  const nZ3 = Math.max(0, targetZ3 - lockedZ3);
  const nZ2 = Math.max(0, targetZ2 - lockedZ2);
  const keyQueue = [
    ...Array(nZ3).fill({ kind: "KEY", tier: 3, ifVal: 0.88, durNom: 60, type: "KEY_Z3" }),
    ...Array(nZ2).fill({ kind: "KEY", tier: 2, ifVal: 0.80, durNom: 65, type: "KEY_Z2" }),
  ];

  const kboxWanted = Math.max(0, safeKboxCount - placedKbox);
  const needLong = !hasLongRide && durRem >= 75;

  const resolveKeyPlan = (tpl, ds, remMin) => {
    const dayTyp = resolveDayTypicalMin(normFp, ds.dayIndex);
    const midweekTyp = normFp?.typicalMidweekSessionMin ?? null;
    const impliedMidweek =
      normFp?.weeklyHoursAvg && normFp.weeklyHoursAvg >= 12
        ? clip(
            Math.round((safeDurTarget * 0.65) / Math.max(3, approxSessions - 1)),
            75,
            210
          )
        : null;
    const targetDur = hasFp
      ? (dayTyp ?? midweekTyp ?? impliedMidweek ?? tpl.durNom)
      : tpl.durNom;
    const dur = Math.min(
      remMin,
      Math.max(
        Math.min(tpl.durNom, remMin),
        clip(Math.round(targetDur), tpl.durNom, 240)
      )
    );
    const coreDur = Math.min(dur, tpl.durNom);
    const extraSv1 = Math.max(0, dur - coreDur);
    const effectiveIf =
      dur > 0
        ? Math.sqrt(
            (coreDur * tpl.ifVal * tpl.ifVal + extraSv1 * 0.66 * 0.66) / dur
          )
        : tpl.ifVal;
    const tss = Math.round((dur / 60) * 100 * effectiveIf * effectiveIf);
    return { dur, tss };
  };

  // Étapes 1-3 unifiées : recherche combinatoire exacte par backtracking borné sur 7 jours
  const skeletonItems = [
    ...(needLong ? [{ kind: "LONG", type: "LONG_Z1" }] : []),
    ...keyQueue,
    ...Array.from({ length: kboxWanted }, () => ({ kind: "KBOX", type: "KBOX_STRENGTH" })),
  ];

  const initRemMin = dayState.map((d) => d.remMinutes);
  const initTssUsed = dayState.map((d) => d.tssUsed);
  const initEventCount = dayState.map((d) => d.events.length);
  const initFreeDays = initEventCount.filter((c) => c === 0).length;

  let bestSol = {
    restDeficit: Math.max(0, minRestDays - initFreeDays),
    kboxCount: 0,
    keyCount: 0,
    longCount: 0,
    score: -Infinity,
    placements: [],
  };

  const isBetterSol = (cand, best) => {
    if (cand.restDeficit !== best.restDeficit) return cand.restDeficit < best.restDeficit;
    if (cand.keyCount !== best.keyCount) return cand.keyCount > best.keyCount;
    if (cand.longCount !== best.longCount) return cand.longCount > best.longCount;
    if (cand.kboxCount !== best.kboxCount) return cand.kboxCount > best.kboxCount;
    return cand.score > best.score;
  };

  const MAX_BT_NODES = 15000;
  let btNodes = 0;

  const remMinArr = [...initRemMin];
  const tssUsedArr = [...initTssUsed];
  const eventCountArr = [...initEventCount];
  const btKeyHours = [...keyHours];
  const btTier3Hours = [...tier3Hours];
  const btKboxHours = [...kboxHours];
  const curPlacements = [];

  function backtrack(
    idx,
    curTssRem,
    curLongIdx,
    freeDaysNow,
    kboxCnt,
    keyCnt,
    longCnt,
    scoreAcc,
    lastDayByType
  ) {
    if (++btNodes > MAX_BT_NODES) return;

    const restDeficit = Math.max(0, minRestDays - freeDaysNow);
    if (restDeficit > bestSol.restDeficit) return;

    if (idx >= skeletonItems.length) {
      const cand = {
        restDeficit,
        kboxCount: kboxCnt,
        keyCount: keyCnt,
        longCount: longCnt,
        score: scoreAcc,
        placements: curPlacements.slice(),
      };
      if (isBetterSol(cand, bestSol)) {
        bestSol = cand;
      }
      return;
    }

    const item = skeletonItems[idx];
    const minDayStart =
      idx > 0 && skeletonItems[idx - 1].type === item.type
        ? (lastDayByType[item.type] ?? -1) + 1
        : 0;

    // 1. Essayer de placer l'item sur chaque jour admissible
    for (let dIdx = minDayStart; dIdx < dayState.length; dIdx++) {
      const ds = dayState[dIdx];
      const willConsumeFreeDay = eventCountArr[dIdx] === 0 ? 1 : 0;
      const nextFreeDays = freeDaysNow - willConsumeFreeDay;
      if (Math.max(0, minRestDays - nextFreeDays) > bestSol.restDeficit) {
        continue;
      }

      if (item.kind === "LONG") {
        const sp = pickEnduranceSport(ds);
        if (!sp || remMinArr[dIdx] < 75) continue;
        const fpLongMin =
          normFp?.typicalLongSessionMin ??
          (normFp?.weeklyHoursAvg && normFp.weeklyHoursAvg >= 15
            ? Math.round(normFp.weeklyHoursAvg * 11)
            : null);
        const longCap = Math.max(210, Math.round((fpLongMin ?? 180) * 1.1));
        const rawLongTarget = Math.max(
          90,
          Math.min(longCap, Math.round(0.32 * safeDurTarget))
        );
        const dur = Math.round(Math.min(remMinArr[dIdx], rawLongTarget));
        const tss = Math.round((dur / 60) * 100 * 0.66 * 0.66);
        const isWeekend = ds.dayIndex === 5 || ds.dayIndex === 6 ? 1 : 0;
        const dayTyp = resolveDayTypicalMin(normFp, ds.dayIndex);
        const sScore =
          remMinArr[dIdx] +
          45 * isWeekend +
          5 * (ds.dayIndex === 6 ? 1 : 0) +
          (dayTyp !== null ? 0.25 * dayTyp : 0) -
          0.5 * ds.cogLoad;

        remMinArr[dIdx] -= dur;
        tssUsedArr[dIdx] += tss;
        eventCountArr[dIdx] += 1;
        curPlacements.push({ kind: "LONG", dIdx, sp, dur, tss, score: sScore });
        backtrack(
          idx + 1,
          curTssRem - tss,
          ds.dayIndex,
          nextFreeDays,
          kboxCnt,
          keyCnt,
          longCnt + 1,
          scoreAcc + sScore,
          { ...lastDayByType, [item.type]: dIdx }
        );
        curPlacements.pop();
        eventCountArr[dIdx] -= 1;
        tssUsedArr[dIdx] -= tss;
        remMinArr[dIdx] += dur;
      } else if (item.kind === "KEY") {
        if (curTssRem < 35) continue;
        const sp = pickEnduranceSport(ds);
        if (!sp || remMinArr[dIdx] < 45) continue;
        const h = absHour(ds.dayIndex, ds.startHour, ds.startMinute);
        const { dur, tss } = resolveKeyPlan(item, ds, remMinArr[dIdx]);
        if (tssUsedArr[dIdx] + tss > dailyTssCap) continue;
        if (btKeyHours.some((kh) => Math.abs(h - kh) < 48)) continue;
        const candWorkKj = estimateWorkKj(dur, item.tier);
        if (
          item.tier === 3 &&
          btKboxHours.some((kb) => !checkKeyKboxAllowed(h, candWorkKj, kb).allowed)
        ) {
          continue;
        }

        const minKeyGap = btKeyHours.length
          ? Math.min(72, ...btKeyHours.map((kh) => Math.abs(h - kh)))
          : 72;
        const deepWorkPenalty =
          (ds.isHeavyDeepWork ? 140 : 0) + 2.5 * ds.cognitiveHours;
        const sScore =
          2.0 * minKeyGap -
          (ds.dayIndex === curLongIdx ? 45 : 0) -
          (ds.dayIndex === curLongIdx - 1 ? 45 : 0) -
          0.4 * ds.cogLoad -
          deepWorkPenalty +
          20 * (remMinArr[dIdx] / Math.max(1, ds.maxMinutes));

        remMinArr[dIdx] -= dur;
        tssUsedArr[dIdx] += tss;
        eventCountArr[dIdx] += 1;
        btKeyHours.push(h);
        if (item.tier === 3) btTier3Hours.push(h);
        curPlacements.push({
          kind: "KEY",
          dIdx,
          sp,
          tier: item.tier,
          type: item.type,
          dur,
          tss,
          h,
          score: sScore,
        });
        backtrack(
          idx + 1,
          curTssRem - tss,
          curLongIdx,
          nextFreeDays,
          kboxCnt,
          keyCnt + 1,
          longCnt,
          scoreAcc + sScore,
          { ...lastDayByType, [item.type]: dIdx }
        );
        curPlacements.pop();
        if (item.tier === 3) btTier3Hours.pop();
        btKeyHours.pop();
        eventCountArr[dIdx] -= 1;
        tssUsedArr[dIdx] -= tss;
        remMinArr[dIdx] += dur;
      } else if (item.kind === "KBOX") {
        if (
          !ds.allowedSports.has("WeightTraining") ||
          !ds.availableEquipment.has("kbox")
        ) {
          continue;
        }
        if (remMinArr[dIdx] < 40) continue;
        const h = absHour(ds.dayIndex, ds.startHour, ds.startMinute);
        if (
          btTier3Hours.some((t3) => !checkKeyKboxAllowed(t3, 1200, h).allowed)
        ) {
          continue;
        }
        if (btKboxHours.some((kb) => Math.abs(h - kb) < 48)) continue;

        const minT3Gap = btTier3Hours.length
          ? Math.min(...btTier3Hours.map((t3) => Math.abs(h - t3)))
          : 72;
        const isPostKeyDay = btKeyHours.some((kh) => h - kh >= 18 && h - kh <= 30)
          ? 1
          : 0;
        const sScore =
          1.5 * minT3Gap +
          15 * isPostKeyDay -
          (ds.dayIndex === curLongIdx - 1 ? 20 : 0) -
          0.2 * ds.cogLoad;
        const dur = Math.min(45, remMinArr[dIdx]);
        const tss = 33;

        remMinArr[dIdx] -= dur;
        tssUsedArr[dIdx] += tss;
        eventCountArr[dIdx] += 1;
        btKboxHours.push(h);
        curPlacements.push({ kind: "KBOX", dIdx, dur, tss, h, score: sScore });
        backtrack(
          idx + 1,
          curTssRem - tss,
          curLongIdx,
          nextFreeDays,
          kboxCnt + 1,
          keyCnt,
          longCnt,
          scoreAcc + sScore,
          { ...lastDayByType, [item.type]: dIdx }
        );
        curPlacements.pop();
        btKboxHours.pop();
        eventCountArr[dIdx] -= 1;
        tssUsedArr[dIdx] -= tss;
        remMinArr[dIdx] += dur;
      }
    }

    // 2. Branche « ne pas placer cet item » (compromis si sur-contrainte)
    backtrack(
      idx + 1,
      curTssRem,
      curLongIdx,
      freeDaysNow,
      kboxCnt,
      keyCnt,
      longCnt,
      scoreAcc,
      lastDayByType
    );
  }

  backtrack(0, tssRem, longDayIdx, initFreeDays, 0, 0, 0, 0, {});

  // Application du meilleur squelette trouvé sur dayState
  let placedKeysBySolver = 0;
  let placedKboxBySolver = 0;
  for (const p of bestSol.placements) {
    const ds = dayState[p.dIdx];
    if (p.kind === "LONG") {
      ds.events.push({
        type: "LONG_Z1",
        sport: p.sp,
        intensityTier: 1,
        durationMin: p.dur,
        tss: p.tss,
        startHour: ds.startHour,
        startMinute: ds.startMinute,
        locked: false,
      });
      ds.remMinutes -= p.dur;
      ds.tssUsed += p.tss;
      tssRem -= p.tss;
      durRem -= p.dur;
      longDayIdx = ds.dayIndex;
      decisionLog.push({
        dayIndex: ds.dayIndex,
        dateISO: ds.dateISO ?? null,
        type: "LONG_Z1",
        action: "placed",
        reason: `Sortie longue Z1 (${p.dur} min) placée par backtracking.`,
      });
    } else if (p.kind === "KEY") {
      ds.events.push({
        type: p.type,
        sport: p.sp,
        intensityTier: p.tier,
        durationMin: p.dur,
        tss: p.tss,
        startHour: ds.startHour,
        startMinute: ds.startMinute,
        locked: false,
      });
      ds.remMinutes -= p.dur;
      ds.tssUsed += p.tss;
      tssRem -= p.tss;
      durRem -= p.dur;
      keyHours.push(p.h);
      if (p.tier === 3) tier3Hours.push(p.h);
      placedKeysBySolver += 1;
      decisionLog.push({
        dayIndex: ds.dayIndex,
        dateISO: ds.dateISO ?? null,
        type: p.type,
        action: "placed",
        reason:
          p.tier === 3
            ? "Séance clé SV2+ placée (≥48h clés, ≥36h kBox)."
            : "Séance clé Z2 placée (≥48h clés).",
      });
    } else if (p.kind === "KBOX") {
      ds.events.push({
        type: "KBOX_STRENGTH",
        sport: "WeightTraining",
        intensityTier: 0,
        isEccentricKbox: true,
        eccentricStrainEst: 140,
        durationMin: p.dur,
        tss: p.tss,
        startHour: ds.startHour,
        startMinute: ds.startMinute,
        locked: false,
      });
      ds.remMinutes -= p.dur;
      ds.tssUsed += p.tss;
      tssRem -= p.tss;
      durRem -= p.dur;
      kboxHours.push(p.h);
      placedKboxBySolver += 1;
      decisionLog.push({
        dayIndex: ds.dayIndex,
        dateISO: ds.dateISO ?? null,
        type: "KBOX_STRENGTH",
        action: "placed",
        reason: "Renforcement kBox placé (≥36h SV2+, ≥48h inter-kBox).",
      });
    }
  }

  // Étape 4 : Remplissage Endurance Z1 & Calibration TSS
  const restCandidates = [...dayState]
    .filter((ds) => ds.events.length === 0)
    .sort(
      (a, b) =>
        a.maxMinutes - b.maxMinutes ||
        b.cogLoad - a.cogLoad ||
        a.dayIndex - b.dayIndex
    );
  const restDaysSet = new Set(
    restCandidates.slice(0, minRestDays).map((ds) => ds.dayIndex)
  );

  const z1RatePerMin = (100 * 0.65 * 0.65) / 60;
  while (tssRem > 15 || (hasFp && durRem > 45)) {
    let bestDay = null;
    let bestScore = -Infinity;
    for (const ds of dayState) {
      if (restDaysSet.has(ds.dayIndex)) continue;
      const sp = pickEnduranceSport(ds);
      if (
        !sp ||
        ds.remMinutes < 30 ||
        ds.events.some((e) => e.intensityTier >= 1)
      ) {
        continue;
      }
      if (ds.tssUsed + 22 > dailyTssCap) continue;
      const dayTyp = resolveDayTypicalMin(normFp, ds.dayIndex);
      const score =
        ds.remMinutes +
        (dayTyp !== null ? 0.4 * dayTyp : 0) -
        0.3 * ds.cogLoad;
      if (score > bestScore) {
        bestScore = score;
        bestDay = { ds, sp };
      }
    }
    if (!bestDay) break;
    const { ds, sp } = bestDay;
    const maxAllowedTss = Math.max(0, dailyTssCap - ds.tssUsed);
    const maxMinByTss = Math.floor(maxAllowedTss / z1RatePerMin);
    const dayTyp = resolveDayTypicalMin(normFp, ds.dayIndex);
    const z1Cap = hasFp
      ? Math.max(
          120,
          Math.round((dayTyp ?? normFp?.typicalMidweekSessionMin ?? 180) * 1.15),
          240
        )
      : Math.max(90, Math.min(210, Math.round(safeDurTarget * 0.2)));

    const neededByTss =
      tssRem > 0
        ? Math.round(Math.min(tssRem, maxAllowedTss) / z1RatePerMin)
        : 0;
    const neededByDur = hasFp && durRem > 0 ? Math.round(durRem) : 0;
    const targetNeed = Math.max(neededByTss, neededByDur);
    if (targetNeed < 30 || maxMinByTss < 30) break;

    let dur = Math.max(
      30,
      Math.min(z1Cap, ds.remMinutes, maxMinByTss, targetNeed)
    );
    if (
      hasFp &&
      dayTyp !== null &&
      dayTyp >= 90 &&
      ds.remMinutes >= dayTyp &&
      maxMinByTss >= dayTyp &&
      durRem >= dayTyp * 0.8
    ) {
      dur = Math.max(dur, Math.min(z1Cap, ds.remMinutes, maxMinByTss, dayTyp));
    }
    const tss = Math.round(dur * z1RatePerMin);
    ds.events.push({
      type: "EASY_Z1",
      sport: sp,
      intensityTier: 1,
      durationMin: dur,
      tss,
      startHour: ds.startHour,
      startMinute: ds.startMinute,
      locked: false,
    });
    ds.remMinutes -= dur;
    ds.tssUsed += tss;
    tssRem -= tss;
    durRem -= dur;
  }

  if (Math.abs(tssRem) > 10) {
    for (const ds of dayState) {
      if (Math.abs(tssRem) <= 5) break;
      const ev = ds.events.find((e) => !e.locked && e.intensityTier === 1);
      if (!ev) continue;
      const maxAddMin = Math.min(
        ds.remMinutes,
        Math.floor((dailyTssCap - ds.tssUsed) / z1RatePerMin)
      );
      const minSubMin = Math.max(0, ev.durationMin - 30);
      const desiredDeltaMin = Math.round(tssRem / z1RatePerMin);
      if (desiredDeltaMin < 0 && hasFp && durRem >= -15) continue;
      const deltaMin =
        desiredDeltaMin > 0
          ? Math.min(maxAddMin, Math.round(ev.durationMin * 0.25), desiredDeltaMin)
          : -Math.min(minSubMin, Math.round(ev.durationMin * 0.20), -desiredDeltaMin);
      if (deltaMin !== 0) {
        const deltaTss = Math.round(deltaMin * z1RatePerMin);
        ev.durationMin += deltaMin;
        ev.tss += deltaTss;
        ds.remMinutes -= deltaMin;
        ds.tssUsed += deltaTss;
        tssRem -= deltaTss;
        durRem -= deltaMin;
      }
    }
  }

  // Étape 5 : Briques NOTE hors-charge
  for (const ds of dayState) {
    const hasHiit = ds.events.some((e) => e.intensityTier === 3);
    const hasKbox = ds.events.some((e) => e.isEccentricKbox);
    const hasRun = ds.events.some((e) => e.sport === "Run");
    const isOff = ds.events.length === 0;

    if (hasHiit) {
      ds.notes.push({
        archetypeId: "AUTONOMIC_RECOVERY",
        mode: "post_hiit",
        hoursSinceStrength: hasKbox ? 2 : 24,
        reason: hasKbox
          ? "Post-HIIT sans froid (<4h kBox)"
          : "Clairance vagale post-HIIT",
      });
    }
    if (hasKbox && !hasHiit) {
      ds.notes.push({
        archetypeId: "AUTONOMIC_RECOVERY",
        mode: "vagal",
        hoursSinceStrength: 1,
        reason: "Préservation mTORC1 (zéro froid <4h)",
      });
    }
    if (ds.cogLoad >= 65 || (ds.cognitiveLoadSlot === "morning_grind" && ds.events.length > 0)) {
      ds.notes.push({
        archetypeId: "MENTAL_JITAI",
        mode: "cns_decomp",
        reason:
          ds.cognitiveLoadSlot === "morning_grind"
            ? "Décompression NSDR post-morning_grind avant séance 17h30"
            : "Tampon stress cognitif élevé (NSDR / 0.1 Hz)",
      });
      if (ds.cogLoad >= 65) {
        ds.notes.push({
          archetypeId: "ANKLE_THORACIC_MOBILITY",
          mode: "EXPRESS",
          reason: "Décompression T6-T7 post-charge bureau",
        });
      }
    }
    if (hasRun || ds.dayIndex === longDayIdx + 1) {
      ds.notes.push({
        archetypeId: "ANKLE_THORACIC_MOBILITY",
        mode: "WBLT_ONLY",
        reason: "Drainage & dorsiflexion WBLT (wblt-ankle-pwa)",
      });
    }
    if (isOff) {
      ds.notes.push({
        archetypeId: "AUTONOMIC_RECOVERY",
        mode: "vagal",
        reason: "Perfusion microvasculaire jour OFF",
      });
    }
  }

  const totalTss = dayState.reduce((acc, d) => acc + d.tssUsed, 0);
  const totalMinutes = dayState.reduce(
    (acc, d) => acc + d.events.reduce((s, e) => s + e.durationMin, 0),
    0
  );
  const warnings = [];
  const violations = [];
  const restDaysActual = dayState.filter((d) => d.events.length === 0).length;
  if (restDaysActual < minRestDays) {
    violations.push({
      rule: "MIN_REST_DAYS",
      cause: `Seulement ${restDaysActual}/${minRestDays} jour(s) de repos disponibles sous les verrous/disponibilités.`,
      slot: null,
      expected: minRestDays,
      actual: restDaysActual,
    });
    decisionLog.push({
      dayIndex: null,
      dateISO: null,
      type: "REST",
      action: "violation",
      reason: `Quota minRestDays non atteint (${restDaysActual}/${minRestDays}).`,
    });
  }
  if (placedKbox + placedKboxBySolver < safeKboxCount) {
    warnings.push(`KBOX_PARTIAL:${placedKbox + placedKboxBySolver}/${safeKboxCount}`);
    violations.push({
      rule: "KBOX_QUOTA",
      cause: `Impossible de placer ${safeKboxCount} séance(s) kBox sous les contraintes 36h SV2+ / 48h inter-kBox / équipement.`,
      slot: "kbox",
      expected: safeKboxCount,
      actual: placedKbox + placedKboxBySolver,
    });
    decisionLog.push({
      dayIndex: null,
      dateISO: null,
      type: "KBOX_STRENGTH",
      action: "violation",
      reason: `Quota kBox partiel (${placedKbox + placedKboxBySolver}/${safeKboxCount}).`,
    });
  }
  if (placedKeysBySolver < keyQueue.length && safeTssTarget >= 35) {
    violations.push({
      rule: "KEY_QUOTA",
      cause: `Seulement ${placedKeysBySolver}/${keyQueue.length} séance(s) clé(s) placée(s) sous contrainte 48h / minRestDays / budget TSS.`,
      slot: "key",
      expected: keyQueue.length,
      actual: placedKeysBySolver,
    });
  }
  if (Math.abs(totalTss - safeTssTarget) > Math.max(25, 0.12 * safeTssTarget)) {
    warnings.push(`TSS_DEVIATION:${totalTss - safeTssTarget}`);
  }

  const foster = computeFosterMonotonyStrain(dayState.map((d) => d.tssUsed));
  const searchTruncated = btNodes >= MAX_BT_NODES;

  return {
    days: dayState,
    summary: {
      totalTss,
      tssDelta: totalTss - safeTssTarget,
      totalMinutes,
      durationDelta: totalMinutes - safeDurTarget,
      kboxPlaced: placedKbox + placedKboxBySolver,
      keysPlaced: keyHours.length,
      fosterMonotony: foster.fosterMonotony,
      fosterStrain: foster.fosterStrain,
      monotonyAlert: foster.monotonyAlert,
      warnings,
    },
    constraintAudit: {
      lockedConflicts,
      violations,
      searchTruncated,
    },
    decisionLog,
  };
}

const ARCHETYPE_SECTOR_MAP = Object.freeze({
  ENDURANCE_SV1: "endurance",
  LONG_RIDE_FUELING: "endurance",
  LONG_Z1: "endurance",
  EASY_Z1: "endurance",
  TEMPO_SST: "tempo",
  KEY_Z2: "tempo",
  THRESHOLD_SV2: "threshold",
  VO2MAX_TABATA: "vo2max",
  KEY_Z3: "vo2max",
  NEURO_SPRINT: "sprint",
});

function resolveMesoProgressionLevel({
  progressionLevels,
  archetypeId,
  mesocycleWeekIndex = 1,
  isDeload = false,
}) {
  const sector = ARCHETYPE_SECTOR_MAP[archetypeId] ?? null;
  const rawBase =
    (progressionLevels && typeof progressionLevels === "object"
      ? finiteOrNull(progressionLevels[archetypeId]) ??
        (sector ? finiteOrNull(progressionLevels[sector]) : null)
      : null);
  const weekIdx = Math.max(1, Math.round(finiteOrNull(mesocycleWeekIndex) ?? 1));
  if (rawBase === null && weekIdx === 1 && !isDeload) {
    return undefined;
  }
  const base = rawBase !== null ? clip(rawBase, 1.0, 10.0) : 5.0;
  const delta =
    isDeload || weekIdx === 4
      ? -1.5
      : weekIdx === 2
        ? 0.5
        : weekIdx >= 3
          ? 1.0
          : 0.0;
  return clip(Math.round((base + delta) * 10) / 10, 1.0, 10.0);
}

/**
 * Génère le brouillon hebdomadaire complet compilé (`WORKOUT` + `NOTE`) pour une semaine ISO.
 */
export function generateWeeklyDraft({
  weekIso,
  trajectoryContext = null,
  availabilityTemplate = null,
  readinessResult = null,
  existingRemoteEvents = [],
  athleteProfile = {},
  athleteFootprint = null,
  trainingBlueprint = null,
  overrideModelType = false,
  progressionLevels = null,
  horizonSnapshot = null,
  mesocycleWeekIndex = 1,
  sisterAppUrls = DEFAULT_SISTER_APP_URLS,
  distributionMode = "TIZ",
  modelType = "POLARIZED",
  priorContext = {},
  todayIso = null,
} = {}) {
  const weekDates = resolveIsoWeekDates(weekIso);
  const safeTodayIso =
    typeof todayIso === "string" && /^\d{4}-\d{2}-\d{2}$/.test(todayIso.slice(0, 10))
      ? todayIso.slice(0, 10)
      : null;
  const isPartialCurrentWeek = Boolean(
    safeTodayIso &&
      safeTodayIso > weekDates[0] &&
      safeTodayIso <= weekDates[6]
  );
  const remainingDaysCount = isPartialCurrentWeek
    ? weekDates.filter((d) => d >= safeTodayIso).length
    : 7;
  const blockRun = Boolean(readinessResult?.gates?.blockRunAndPlyo);
  const ankleStop = readinessResult?.gates?.ankle === "ANKLE_WBLT_STOP";
  const ankleWarn = readinessResult?.gates?.ankle === "ANKLE_WBLT_WARNING";

  const directives = normalizeEngineDirectives(
    trainingBlueprint?.engineDirectives ?? trajectoryContext?.activeDirectives ?? null
  );
  const effectiveModelType =
    directives && !overrideModelType ? directives.intensityModel : modelType;

  const resolvedFootprint =
    athleteFootprint ?? trajectoryContext?.athleteFootprint ?? null;
  const normResolvedFp =
    resolvedFootprint && typeof resolvedFootprint === "object"
      ? normalizeAthleteFootprint(resolvedFootprint)
      : null;

  const lateRideDecayFactor = clip(
    finiteOrNull(horizonSnapshot?.durabilityProfile?.recommendedLateRideFactor) ?? 1.0,
    0.88,
    1.0
  );
  const ventilatoryThresholds =
    horizonSnapshot?.ventilatoryThresholds &&
    typeof horizonSnapshot.ventilatoryThresholds === "object"
      ? horizonSnapshot.ventilatoryThresholds
      : null;
  const latestThreshHist = Array.isArray(horizonSnapshot?.thresholdHistory)
    ? horizonSnapshot.thresholdHistory[horizonSnapshot.thresholdHistory.length - 1]
    : null;
  const cpW =
    finiteOrNull(athleteProfile?.cpW) ??
    finiteOrNull(latestThreshHist?.cpW) ??
    finiteOrNull(athleteProfile?.ftpW);
  const wPrimeJ =
    finiteOrNull(athleteProfile?.wPrimeJ) ??
    finiteOrNull(latestThreshHist?.wPrimeJ);

  const daysInput = weekDates.map((dateISO, idx) => {
    const dayTpl = availabilityTemplate?.days?.[DAY_KEYS[idx]] ?? {};
    const rawSports = Array.isArray(dayTpl.allowedSports) && dayTpl.allowedSports.length
      ? [...dayTpl.allowedSports]
      : ["Ride", "WeightTraining"];
    const allowedSports = blockRun
      ? rawSports.map((sp) => (sp === "Run" ? "Ride" : sp))
      : rawSports;
    const eqObj = dayTpl.equipment ?? { ht: true, kbox: true, outdoor: true };
    const availableEquipment = [];
    if (eqObj.ht) availableEquipment.push("ht");
    if (eqObj.kbox) availableEquipment.push("kbox");
    if (eqObj.outdoor) availableEquipment.push("outdoor");

    const availMin = finiteOrNull(dayTpl.availableMinutes);
    const cogExp = finiteOrNull(dayTpl.cognitiveLoadExpected);
    const cognitiveLoadSlot = normalizeCognitiveSlot(dayTpl.cognitiveLoadSlot);
    const cognitiveHours = clip(finiteOrNull(dayTpl.cognitiveHours) ?? 0, 0, 14);
    const fpDayMin = resolveDayTypicalMin(normResolvedFp, idx);
    const defaultMaxMin =
      fpDayMin !== null
        ? Math.max(idx >= 5 ? 150 : 75, Math.round(fpDayMin * 1.15))
        : idx >= 5
          ? 150
          : 75;
    const isPastDay = Boolean(isPartialCurrentWeek && dateISO < safeTodayIso);
    return {
      dayIndex: idx,
      dateISO,
      maxMinutes: isPastDay
        ? 0
        : availMin !== null
          ? clip(Math.round(availMin), 0, 1440)
          : defaultMaxMin,
      allowedSports: [...new Set(allowedSports)],
      availableEquipment,
      cognitiveLoadExpected: cogExp !== null ? clip(cogExp, 0, 100) : 35,
      cognitiveLoadSlot,
      cognitiveHours,
      startHourDefault: idx >= 5 ? 9 : 18,
    };
  });

  // Extraire les événements distants verrouillés (tout sauf `webplanner:*`)
  const lockedEvents = [];
  for (const ev of Array.isArray(existingRemoteEvents) ? existingRemoteEvents : []) {
    if (!ev || typeof ev !== "object") continue;
    const extId = typeof ev.external_id === "string" ? ev.external_id.trim() : "";
    if (extId.startsWith("webplanner:")) continue;
    const datePart = String(ev.start_date_local ?? "").slice(0, 10);
    const dayIndex = weekDates.indexOf(datePart);
    if (dayIndex === -1) continue;
    const rawMoving = finiteOrNull(ev.moving_time);
    const durMin = clip(
      Math.round((rawMoving !== null && rawMoving > 0 ? rawMoving : 3600) / 60),
      15,
      1440
    );
    const rawLoad = finiteOrNull(ev.icu_training_load);
    const tssVal = Math.max(
      0,
      Math.round(rawLoad !== null ? rawLoad : estimateTss(durMin, 0.72))
    );
    const hourMatch = String(ev.start_date_local ?? "").match(/T(\d{2})/);
    const startHour = hourMatch ? clip(Number(hourMatch[1]), 0, 23) : 9;
    const sport =
      typeof ev.type === "string" && ev.type.trim() ? ev.type.trim() : "Ride";
    lockedEvents.push({
      id: ev.id,
      external_id: extId || null,
      name: typeof ev.name === "string" && ev.name.trim() ? ev.name : "Événement manuel",
      sport,
      type: sport,
      category: ev.category ?? "WORKOUT",
      dayIndex,
      startHour,
      durationMin: durMin,
      moving_time: durMin * 60,
      tss: tssVal,
      icu_training_load: tssVal,
      intensityTier: ev.category === "RACE_A" ? 3 : 1,
      isEccentricKbox: sport === "WeightTraining",
      locked: true,
    });
  }

  const currentWeekTraj = trajectoryContext?.currentWeek ?? {};
  const ratio =
    MODEL_RATIOS[String(effectiveModelType).toUpperCase()] ?? MODEL_RATIOS.POLARIZED;
  const volMult = clip(finiteOrNull(readinessResult?.volumeMultiplier) ?? 1.0, 0, 1.5);

  const partialRatio = isPartialCurrentWeek ? remainingDaysCount / 7 : 1;
  const rawBaseTss = finiteOrNull(currentWeekTraj.tssTarget);
  const baseTss =
    rawBaseTss !== null && rawBaseTss > 0
      ? Math.round(rawBaseTss * partialRatio)
      : Math.round(340 * partialRatio);
  const rawBaseDur = finiteOrNull(currentWeekTraj.durationMinTarget);
  const baseDur =
    rawBaseDur !== null && rawBaseDur > 0
      ? Math.round(rawBaseDur * partialRatio)
      : Math.round(420 * partialRatio);
  const safeMaxTier = clip(
    Math.round(finiteOrNull(readinessResult?.maxAllowedIntensityTier) ?? 3),
    0,
    3
  );
  const safeCtl0 = Math.max(0, finiteOrNull(trajectoryContext?.currentCtl) ?? 50);
  const redVeto =
    readinessResult?.tier === "RED_OFF_RECOVERY" ||
    readinessResult?.gates?.sncSnaCritical;
  const kboxTargetCount = redVeto
    ? 0
    : directives
      ? directives.holisticQuotas.kboxPerWeek
      : 2;

  const solved = allocateWeeklyPlan({
    targets: {
      tssTarget: Math.round(baseTss * volMult),
      durationMinTarget: Math.round(baseDur * volMult),
      zoneMode: distributionMode,
      zoneRatio: ratio,
      kboxCount: kboxTargetCount,
      minRestDays: 1,
      maxAllowedIntensityTier: safeMaxTier,
      primaryLimiter: directives?.primaryLimiter ?? null,
    },
    days: daysInput,
    lockedEvents,
    priorContext: {
      ctl0: safeCtl0,
      wbltAlert: ankleStop || ankleWarn,
      ...priorContext,
    },
    athleteFootprint: resolvedFootprint,
  });

  const hasSv2OrFtpGoal =
    Array.isArray(trajectoryContext?.goalGaps) &&
    trajectoryContext.goalGaps.some(
      (g) =>
        g &&
        g.category === "physio" &&
        (g.metric === "sv2W" || g.metric === "ftpW") &&
        (g.gap ?? 0) > 0
    );
  const useThresholdArchetypeForZ2 =
    directives?.primaryLimiter === "sv2_tte" ||
    (directives?.primaryLimiter !== "sv1_fatmax" &&
      (hasSv2OrFtpGoal || String(effectiveModelType).toUpperCase() === "THRESHOLD"));

  // Détermination du placement intra-séance (fresh vs fatigued_kj) selon stimulusPlacement
  const keySlotRefs = [];
  for (const ds of solved.days) {
    for (const ev of ds.events) {
      if (!ev.locked && (ev.intensityTier ?? 0) >= 2) {
        keySlotRefs.push({ dayIndex: ds.dayIndex, ev });
      }
    }
  }
  let mixedFatiguedKeyRef = null;
  if (directives?.stimulusPlacement === "mixed" && keySlotRefs.length > 0) {
    const eligibleKeys = keySlotRefs.filter((r) => r.ev.durationMin >= 110);
    const pool = eligibleKeys.length > 0 ? eligibleKeys : keySlotRefs;
    mixedFatiguedKeyRef = pool.reduce((best, cur) => {
      if (!best) return cur;
      if (cur.ev.durationMin !== best.ev.durationMin) {
        return cur.ev.durationMin > best.ev.durationMin ? cur : best;
      }
      return cur.dayIndex > best.dayIndex ? cur : best;
    }, null)?.ev;
  }

  // Greffe équilibrée des quotas holistiques du Cadre d'Entraînement (si présent)
  if (directives?.holisticQuotas) {
    const countNoteArchetype = (archId) =>
      solved.days.reduce(
        (acc, d) => acc + d.notes.filter((n) => n.archetypeId === archId).length,
        0
      );
    const injectBalancedNotes = (archId, quota, pickCandidate) => {
      const missing = Math.max(0, quota - countNoteArchetype(archId));
      for (let i = 0; i < missing; i++) {
        const candidates = solved.days
          .filter((d) => !d.notes.some((n) => n.archetypeId === archId))
          .sort((a, b) => pickCandidate(a, b));
        const chosen = candidates[0];
        if (!chosen) break;
        const hasKey = chosen.events.some((e) => (e.intensityTier ?? 0) >= 2);
        const hasHiit = chosen.events.some((e) => e.intensityTier === 3);
        const hasKbox = chosen.events.some((e) => e.isEccentricKbox);
        if (archId === "ANKLE_THORACIC_MOBILITY") {
          chosen.notes.push({
            archetypeId: archId,
            mode: chosen.maxMinutes >= 90 ? "FULL" : "EXPRESS",
            reason: "Quota mobilité Cadre d'Entraînement",
          });
        } else if (archId === "AUTONOMIC_RECOVERY") {
          chosen.notes.push({
            archetypeId: archId,
            mode: hasHiit ? "post_hiit" : "vagal",
            hoursSinceStrength: hasKbox ? 2 : 24,
            reason: "Quota régulation autonome Cadre d'Entraînement",
          });
        } else {
          chosen.notes.push({
            archetypeId: archId,
            mode: hasKey ? "pre_comp" : chosen.cogLoad >= 55 ? "cns_decomp" : "focus_lock",
            reason: "Quota préparation mentale JITAI Cadre d'Entraînement",
          });
        }
      }
    };

    injectBalancedNotes(
      "ANKLE_THORACIC_MOBILITY",
      directives.holisticQuotas.mobilityPerWeek,
      (a, b) =>
        a.notes.length - b.notes.length ||
        (b.events.length > 0 ? 1 : 0) - (a.events.length > 0 ? 1 : 0) ||
        a.dayIndex - b.dayIndex
    );
    injectBalancedNotes(
      "AUTONOMIC_RECOVERY",
      directives.holisticQuotas.breathRecoveryPerWeek,
      (a, b) =>
        a.notes.length - b.notes.length ||
        (b.events.some((e) => (e.intensityTier ?? 0) >= 2) ? 1 : 0) -
          (a.events.some((e) => (e.intensityTier ?? 0) >= 2) ? 1 : 0) ||
        a.dayIndex - b.dayIndex
    );
    injectBalancedNotes(
      "MENTAL_JITAI",
      directives.holisticQuotas.mentalPerWeek,
      (a, b) =>
        (b.events.some((e) => (e.intensityTier ?? 0) >= 2) ? 1 : 0) -
          (a.events.some((e) => (e.intensityTier ?? 0) >= 2) ? 1 : 0) ||
        a.notes.length - b.notes.length ||
        a.dayIndex - b.dayIndex
    );
  }

  // Compilation finale via workoutBuilder.js
  const sessions = [];
  let neuroSprintUsed = false;
  let fatiguedKjSessionsCount = 0;
  let freshKeySessionsCount = 0;
  let kboxPlacedCount = 0;

  for (const ds of solved.days) {
    let slotCounter = 0;
    const dayTypMin = resolveDayTypicalMin(normResolvedFp, ds.dayIndex);
    for (const ev of ds.events) {
      if (ev.locked) {
        sessions.push({
          ...ev,
          date: ds.dateISO,
          start_date_local: `${ds.dateISO}T${String(ev.startHour ?? 9).padStart(2, "0")}:00:00`,
          lockedManual: true,
        });
        continue;
      }

      slotCounter += 1;
      let archetypeArg = ev.type;
      if (ev.type === "KEY_Z2") {
        archetypeArg = useThresholdArchetypeForZ2 ? "THRESHOLD_SV2" : "TEMPO_SST";
      } else if (ev.type === "KEY_Z3") {
        if (directives?.primaryLimiter === "neuromuscular" && !neuroSprintUsed) {
          archetypeArg = "NEURO_SPRINT";
          neuroSprintUsed = true;
        } else {
          archetypeArg = "VO2MAX_TABATA";
        }
      }

      let placementMode = "fresh";
      if (directives && ev.durationMin >= 110) {
        if (ev.type === "LONG_Z1") {
          placementMode =
            directives.stimulusPlacement === "fatigued_kj" ||
            directives.stimulusPlacement === "mixed" ||
            directives.primaryLimiter === "durability_kj"
              ? "fatigued_kj"
              : "fresh";
        } else if ((ev.intensityTier ?? 0) >= 2) {
          if (directives.stimulusPlacement === "fatigued_kj") {
            placementMode = "fatigued_kj";
          } else if (
            directives.stimulusPlacement === "mixed" &&
            ev === mixedFatiguedKeyRef
          ) {
            placementMode = "fatigued_kj";
          }
        }
      }

      const resolvedProgLevel = resolveMesoProgressionLevel({
        progressionLevels,
        archetypeId: archetypeArg,
        mesocycleWeekIndex,
        isDeload: Boolean(currentWeekTraj?.isDeload),
      });

      const compiled = buildWorkoutFromArchetype(archetypeArg, {
        sport: ev.sport,
        durationMin: ev.durationMin,
        ankleWarning: ankleStop || ankleWarn,
        placementMode,
        preloadKjTarget: directives?.preloadKjTarget ?? 2000,
        effortSignature: directives?.effortSignature ?? "all_round",
        progressionLevel: resolvedProgLevel,
        lateRideDecayFactor,
        ventilatoryThresholds,
        cpW,
        wPrimeJ,
        athleteProfile,
        sisterAppUrls,
      });

      if (compiled.transferApplied?.placementMode === "fatigued_kj") {
        fatiguedKjSessionsCount += 1;
      } else if ((ev.intensityTier ?? 0) >= 2) {
        freshKeySessionsCount += 1;
      }
      if (ev.isEccentricKbox) {
        kboxPlacedCount += 1;
      }

      const slotSlug = `${ev.type.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-${slotCounter}`;
      const evolutionNote = buildSessionEvolutionNote({
        slotType: ev.type,
        compiledName: compiled.name,
        durationMin: compiled.durationMin,
        dayTypicalMin: dayTypMin,
        footprint: normResolvedFp,
        trajectoryContext,
        directives,
        transferApplied: compiled.transferApplied,
        cognitiveLoadSlot: ds.cognitiveLoadSlot,
      });
      const hh = String(ev.startHour ?? ds.startHour ?? 18).padStart(2, "0");
      const mm = String(ev.startMinute ?? ds.startMinute ?? 0).padStart(2, "0");
      sessions.push({
        ...compiled,
        date: ds.dateISO,
        slot: slotSlug,
        start_date_local: `${ds.dateISO}T${hh}:${mm}:00`,
        external_id: `webplanner:${ds.dateISO}:${slotSlug}`,
        intensityTier: ev.intensityTier,
        isEccentricKbox: Boolean(ev.isEccentricKbox),
        cognitiveLoadSlot: ds.cognitiveLoadSlot,
        evolutionNote,
        lockedManual: false,
      });
    }

    // Injection éventuelle WBLT si alerte cheville (sans doublon sur le même jour)
    if (
      (ankleStop || ankleWarn) &&
      !ds.notes.some((n) => n.archetypeId === "ANKLE_THORACIC_MOBILITY")
    ) {
      ds.notes.push({
        archetypeId: "ANKLE_THORACIC_MOBILITY",
        mode: "WBLT_ONLY",
        reason: `Protocole cheville (${readinessResult?.gates?.ankle})`,
      });
    }

    let noteCounter = 0;
    for (const noteSpec of ds.notes) {
      noteCounter += 1;
      const compiledNote = buildWorkoutFromArchetype(noteSpec.archetypeId, {
        mode: noteSpec.mode,
        hoursSinceStrength: noteSpec.hoursSinceStrength,
        athleteProfile,
        sisterAppUrls,
      });
      const slotSlug = `note-${noteCounter}`;
      sessions.push({
        ...compiledNote,
        date: ds.dateISO,
        slot: slotSlug,
        start_date_local: `${ds.dateISO}T20:00:00`,
        external_id: `webplanner:${ds.dateISO}:${slotSlug}`,
        reason: noteSpec.reason,
        evolutionNote: `Soutien récupération & régulation autonome (${noteSpec.reason})`,
        lockedManual: false,
      });
    }
  }

  const workoutSessions = sessions.filter(
    (s) => String(s.category ?? "").toUpperCase() !== "NOTE"
  );
  const finalTotalMinutes = workoutSessions.reduce(
    (acc, s) => acc + Math.round(finiteOrNull(s.durationMin) ?? 0),
    0
  );
  const finalTotalTss = workoutSessions.reduce(
    (acc, s) => acc + Math.round(finiteOrNull(s.icu_training_load) ?? 0),
    0
  );
  const dailyFinalTss = weekDates.map((dIso) =>
    workoutSessions
      .filter((s) => String(s.date ?? s.start_date_local ?? "").slice(0, 10) === dIso)
      .reduce((acc, s) => acc + Math.round(finiteOrNull(s.icu_training_load) ?? 0), 0)
  );
  const finalFoster = computeFosterMonotonyStrain(dailyFinalTss);

  const plannedHours = Math.round((finalTotalMinutes / 60) * 10) / 10;
  const plannedTss = finalTotalTss;
  const baselineHours =
    finiteOrNull(normResolvedFp?.weeklyHoursAvg) ??
    finiteOrNull(trajectoryContext?.evolutionDelta?.baselineHours) ??
    finiteOrNull(trajectoryContext?.baselineWeeklyHours) ??
    Math.round((baseDur / 60) * 10) / 10;
  const baselineTss =
    finiteOrNull(normResolvedFp?.weeklyTssAvg) ??
    finiteOrNull(trajectoryContext?.evolutionDelta?.baselineTss) ??
    finiteOrNull(trajectoryContext?.baselineWeeklyTss) ??
    baseTss;

  const baselineComparison = {
    baselineHours: Math.round(baselineHours * 10) / 10,
    plannedHours,
    deltaHours: Math.round((plannedHours - baselineHours) * 10) / 10,
    baselineTss: Math.round(baselineTss),
    plannedTss: Math.round(plannedTss),
    deltaTss: Math.round(plannedTss - baselineTss),
    objectiveSummary:
      trajectoryContext?.evolutionDelta?.rationale ??
      `Plan ${effectiveModelType} calibré (${plannedHours}h / ${plannedTss} TSS).`,
  };

  const blueprintTransfer = directives
    ? {
        active: true,
        stimulusPlacement: directives.stimulusPlacement,
        preloadKjTarget: directives.preloadKjTarget,
        effortSignature: directives.effortSignature,
        primaryLimiter: directives.primaryLimiter,
        periodizationRhythm: directives.periodizationRhythm,
        intensityModel: effectiveModelType,
        volumeStrategy: directives.volumeDirective?.strategy ?? null,
        fatiguedKjSessionsCount,
        freshKeySessionsCount,
        holisticQuotasTarget: directives.holisticQuotas,
        holisticQuotasPlaced: {
          kboxPerWeek: kboxPlacedCount,
          mobilityPerWeek: sessions.filter(
            (s) => s.archetypeId === "ANKLE_THORACIC_MOBILITY"
          ).length,
          breathRecoveryPerWeek: sessions.filter(
            (s) => s.archetypeId === "AUTONOMIC_RECOVERY"
          ).length,
          mentalPerWeek: sessions.filter(
            (s) => s.archetypeId === "MENTAL_JITAI"
          ).length,
        },
      }
    : null;

  return {
    weekKey: weekIso,
    status: "draft",
    modelType: effectiveModelType,
    distributionMode,
    sessions,
    summary: {
      ...solved.summary,
      totalTss: finalTotalTss,
      totalMinutes: finalTotalMinutes,
      fosterMonotony: finalFoster.fosterMonotony,
      fosterStrain: finalFoster.fosterStrain,
      monotonyAlert: finalFoster.monotonyAlert,
      baselineComparison,
      blueprintTransfer,
    },
    constraintAudit: solved.constraintAudit,
    decisionLog: solved.decisionLog,
  };
}

/**
 * Recalibre J0 (et J+1 si veto actif) d'un brouillon existant sans modifier
 * les jours passés ni les séances verrouillées.
 */
export function recalibrateDraftForToday({
  weeklyDraft,
  todayIso,
  readinessResult,
  athleteProfile = {},
  sisterAppUrls = DEFAULT_SISTER_APP_URLS,
} = {}) {
  if (!weeklyDraft || !Array.isArray(weeklyDraft.sessions)) {
    throw new Error("Brouillon hebdomadaire invalide pour recalibration.");
  }

  const rawToday = String(todayIso ?? "").slice(0, 10);
  const parsedToday = /^\d{4}-\d{2}-\d{2}$/.test(rawToday)
    ? new Date(`${rawToday}T00:00:00Z`)
    : new Date();
  const safeTodayDate = Number.isNaN(parsedToday.getTime()) ? new Date() : parsedToday;
  const today = safeTodayDate.toISOString().slice(0, 10);
  const tomorrowDate = new Date(safeTodayDate.getTime() + 86400000);
  const tomorrow = tomorrowDate.toISOString().slice(0, 10);

  const changes = [];
  const nextSessions = [];

  const blockRun = Boolean(readinessResult?.gates?.blockRunAndPlyo);
  const maxTier = clip(
    Math.round(finiteOrNull(readinessResult?.maxAllowedIntensityTier) ?? 3),
    0,
    3
  );
  const volMult = clip(finiteOrNull(readinessResult?.volumeMultiplier) ?? 1.0, 0, 1.5);

  for (const session of weeklyDraft.sessions) {
    const sDate = String(session.date ?? session.start_date_local ?? "").slice(0, 10);

    // Ne jamais modifier le passé, les séances verrouillées, ni J+2..J+6
    if (
      session.lockedManual ||
      session.locked ||
      sDate < today ||
      (sDate !== today && sDate !== tomorrow)
    ) {
      nextSessions.push(session);
      continue;
    }

    // Sur J+1 : n'intervenir que si veto dur (course bloquée ou tier > maxTier)
    if (sDate === tomorrow) {
      const needsTomorrowCap =
        (session.type === "Run" && blockRun) ||
        ((session.intensityTier ?? 0) > maxTier && maxTier <= 1);
      if (!needsTomorrowCap || session.category === "NOTE") {
        nextSessions.push(session);
        continue;
      }
    }

    if (session.category === "NOTE") {
      nextSessions.push(session);
      continue;
    }

    // Jour J0 (ou J+1 bloqué par veto dur)
    if (sDate === today && (maxTier === 0 || readinessResult?.tier === "RED_OFF_RECOVERY")) {
      const recoveryNote = buildWorkoutFromArchetype("AUTONOMIC_RECOVERY", {
        mode: readinessResult?.gates?.noIhht ? "hrv_low" : "vagal",
        hoursSinceStrength: readinessResult?.strain?.latestStrengthHours ?? 24,
        athleteProfile,
        sisterAppUrls,
      });
      const replacement = {
        ...recoveryNote,
        date: sDate,
        slot: session.slot ?? "recov-j0",
        start_date_local: `${sDate}T18:00:00`,
        external_id: session.external_id ?? `webplanner:${sDate}:recov-j0`,
        lockedManual: false,
      };
      changes.push({
        date: sDate,
        external_id: replacement.external_id,
        beforeName: session.name,
        afterName: replacement.name,
        beforeTss: session.icu_training_load ?? 0,
        afterTss: 0,
        reason: `Bascule OFF cardio (${readinessResult?.tier})`,
      });
      nextSessions.push(replacement);
      continue;
    }

    let targetArchetype = session.archetypeId ?? "ENDURANCE_SV1";
    let targetSport = session.type ?? "Ride";
    const baseSessionDur = finiteOrNull(session.durationMin) ?? 45;
    let targetDur = Math.max(25, Math.round(baseSessionDur * volMult));
    let reason = `Ajustement readiness (${readinessResult?.effectiveDecision})`;

    if (targetSport === "Run" && blockRun) {
      targetSport = "Ride";
      targetArchetype = "ENDURANCE_SV1";
      reason = `Substitution Run -> Ride (${readinessResult?.gates?.ankle})`;
    }

    if ((session.intensityTier ?? 0) > maxTier) {
      targetArchetype = maxTier === 2 ? "TEMPO_SST" : "ENDURANCE_SV1";
      reason = `Plafonnement intensité tier <= ${maxTier}`;
    }

    if (
      targetArchetype === session.archetypeId &&
      targetSport === session.type &&
      targetDur === session.durationMin
    ) {
      nextSessions.push(session);
      continue;
    }

    const recompiled = buildWorkoutFromArchetype(targetArchetype, {
      sport: targetSport,
      durationMin: targetDur,
      ankleWarning: blockRun,
      athleteProfile,
      sisterAppUrls,
    });
    const updated = {
      ...recompiled,
      date: sDate,
      slot: session.slot,
      start_date_local: session.start_date_local,
      external_id: session.external_id,
      intensityTier: Math.min(session.intensityTier ?? 1, maxTier),
      evolutionNote: session.evolutionNote
        ? `${session.evolutionNote} · Recalibré (${reason})`
        : reason,
      lockedManual: false,
    };

    changes.push({
      date: sDate,
      external_id: updated.external_id,
      beforeName: session.name,
      afterName: updated.name,
      beforeTss: session.icu_training_load ?? 0,
      afterTss: updated.icu_training_load ?? 0,
      reason,
    });
    nextSessions.push(updated);
  }

  const decisionLog = changes.map((c) => ({
    dateISO: c.date,
    external_id: c.external_id,
    action: "recalibrated",
    beforeName: c.beforeName,
    afterName: c.afterName,
    reason: c.reason,
  }));

  return {
    updatedDraft: {
      ...weeklyDraft,
      status: changes.length > 0 ? "modified" : weeklyDraft.status,
      sessions: nextSessions,
      decisionLog: [
        ...(Array.isArray(weeklyDraft.decisionLog) ? weeklyDraft.decisionLog : []),
        ...decisionLog,
      ],
    },
    diffSummary: {
      changedCount: changes.length,
      changedDays: [...new Set(changes.map((c) => c.date))],
      changes,
    },
    decisionLog,
  };
}

/**
 * Normalise une activité réalisée (Intervals.icu ou locale) pour la boucle fermée.
 */
function normalizeCompletedActivity(act, idx) {
  const date = String(act?.start_date_local ?? act?.date ?? "").slice(0, 10);
  const rawMoving = finiteOrNull(act?.moving_time);
  const rawDurMin = finiteOrNull(act?.durationMin);
  const durationMin = Math.max(
    0,
    Math.round(
      rawDurMin !== null
        ? rawDurMin
        : rawMoving !== null
          ? rawMoving / 60
          : 0
    )
  );
  const tss = Math.max(
    0,
    Math.round(finiteOrNull(act?.icu_training_load) ?? finiteOrNull(act?.tss) ?? 0)
  );
  const rawDec =
    finiteOrNull(act?.decoupling) ??
    finiteOrNull(act?.decouplingPct) ??
    finiteOrNull(act?.paHrDecoupling);
  const decouplingPct = rawDec !== null ? Math.round(rawDec * 10) / 10 : null;
  const hourMatch = String(act?.start_date_local ?? "").match(/T(\d{2})/);
  const startHour = hourMatch ? clip(Number(hourMatch[1]), 0, 23) : 10;
  const sport =
    typeof act?.type === "string" && act.type.trim() ? act.type.trim() : "Ride";
  const rawIf = finiteOrNull(act?.icu_intensity) ?? finiteOrNull(act?.intensityFactor);
  const intensityFactor =
    rawIf !== null
      ? rawIf > 3
        ? rawIf / 100
        : rawIf
      : durationMin > 0
        ? Math.sqrt((tss / Math.max(0.25, durationMin / 60)) / 100)
        : 0.65;

  return {
    id: act?.id ?? `act_${idx}`,
    name: act?.name ?? sport,
    date,
    sport,
    durationMin,
    tss,
    decouplingPct,
    startHour,
    intensityFactor: Math.round(intensityFactor * 100) / 100,
  };
}

/**
 * Évalue la boucle fermée hebdomadaire Prévu vs Réalisé et propose les deltas
 * d'ajustement des Progression Levels par filière énergétique.
 */
export function evaluateWeeklyClosedLoop({
  weeklyDraft,
  completedActivities = [],
  weekIso = null,
  todayIso = null,
  progressionLevels = {},
} = {}) {
  const resolvedWeekIso = weekIso ?? weeklyDraft?.weekKey;
  const weekDates = resolveIsoWeekDates(resolvedWeekIso);
  const weekSet = new Set(weekDates);

  const rawToday = String(todayIso ?? "").slice(0, 10);
  const today = /^\d{4}-\d{2}-\d{2}$/.test(rawToday) ? rawToday : weekDates[6];

  const plannedWorkouts = (Array.isArray(weeklyDraft?.sessions) ? weeklyDraft.sessions : [])
    .filter((s) => s && s.category !== "NOTE")
    .map((s) => ({
      ...s,
      date: String(s.date ?? s.start_date_local ?? "").slice(0, 10),
      durationMin: Math.max(0, Math.round(finiteOrNull(s.durationMin) ?? 0)),
      tss: Math.max(0, Math.round(finiteOrNull(s.icu_training_load) ?? finiteOrNull(s.tss) ?? 0)),
    }))
    .filter((s) => weekSet.has(s.date));

  const normalizedActs = (Array.isArray(completedActivities) ? completedActivities : [])
    .map((a, idx) => normalizeCompletedActivity(a, idx))
    .filter((a) => weekSet.has(a.date) && (a.durationMin > 0 || a.tss > 0));

  const usedActIds = new Set();
  const items = [];
  const sectorDeltas = {
    endurance: 0,
    tempo: 0,
    threshold: 0,
    vo2max: 0,
    sprint: 0,
  };
  let highDecouplingDetected = false;

  for (const pw of plannedWorkouts) {
    const candidates = normalizedActs
      .filter((a) => !usedActIds.has(a.id) && a.date === pw.date)
      .sort((a, b) => {
        const aSame = a.sport === pw.type ? 1 : 0;
        const bSame = b.sport === pw.type ? 1 : 0;
        return bSame - aSame || b.durationMin - a.durationMin;
      });
    const matched = candidates[0] ?? null;
    const sector = ARCHETYPE_SECTOR_MAP[pw.archetypeId] ?? "endurance";

    if (matched) {
      usedActIds.add(matched.id);
      const durRatio = matched.durationMin / Math.max(1, pw.durationMin);
      const tssRatio = pw.tss > 0 ? matched.tss / pw.tss : durRatio;
      const isCompliant =
        durRatio >= 0.80 && durRatio <= 1.25 && tssRatio >= 0.75 && tssRatio <= 1.30;
      const status = isCompliant ? "COMPLETED_COMPLIANT" : "COMPLETED_MODIFIED";
      const highDec = matched.decouplingPct !== null && matched.decouplingPct > 6.0;
      if (highDec) highDecouplingDetected = true;

      let delta = 0;
      if (highDec) {
        delta = matched.decouplingPct > 10.0 ? -0.2 : 0;
      } else if (status === "COMPLETED_COMPLIANT") {
        delta = sector === "endurance" ? 0.3 : 0.4;
      } else if (durRatio < 0.65) {
        delta = -0.4;
      } else {
        delta = 0.2;
      }
      sectorDeltas[sector] = Math.round((sectorDeltas[sector] + delta) * 10) / 10;

      items.push({
        date: pw.date,
        status,
        plannedId: pw.external_id ?? pw.id ?? null,
        plannedName: pw.name,
        archetypeId: pw.archetypeId ?? null,
        sector,
        plannedDurationMin: pw.durationMin,
        plannedTss: pw.tss,
        activityId: matched.id,
        activityName: matched.name,
        actualDurationMin: matched.durationMin,
        actualTss: matched.tss,
        decouplingPct: matched.decouplingPct,
        levelDelta: delta,
      });
    } else if (pw.date < today) {
      sectorDeltas[sector] = Math.round((sectorDeltas[sector] - 0.4) * 10) / 10;
      items.push({
        date: pw.date,
        status: "MISSED",
        plannedId: pw.external_id ?? pw.id ?? null,
        plannedName: pw.name,
        archetypeId: pw.archetypeId ?? null,
        sector,
        plannedDurationMin: pw.durationMin,
        plannedTss: pw.tss,
        activityId: null,
        actualDurationMin: 0,
        actualTss: 0,
        decouplingPct: null,
        levelDelta: -0.4,
      });
    } else {
      items.push({
        date: pw.date,
        status: "UPCOMING",
        plannedId: pw.external_id ?? pw.id ?? null,
        plannedName: pw.name,
        archetypeId: pw.archetypeId ?? null,
        sector,
        plannedDurationMin: pw.durationMin,
        plannedTss: pw.tss,
        activityId: null,
        actualDurationMin: 0,
        actualTss: 0,
        decouplingPct: null,
        levelDelta: 0,
      });
    }
  }

  for (const act of normalizedActs) {
    if (usedActIds.has(act.id)) continue;
    if (act.decouplingPct !== null && act.decouplingPct > 6.0) {
      highDecouplingDetected = true;
    }
    items.push({
      date: act.date,
      status: "UNPLANNED_EXTRA",
      plannedId: null,
      plannedName: null,
      archetypeId: null,
      sector: act.intensityFactor >= 0.88 ? "vo2max" : act.intensityFactor >= 0.78 ? "threshold" : "endurance",
      plannedDurationMin: 0,
      plannedTss: 0,
      activityId: act.id,
      activityName: act.name,
      actualDurationMin: act.durationMin,
      actualTss: act.tss,
      decouplingPct: act.decouplingPct,
      levelDelta: 0,
    });
  }

  items.sort((a, b) => a.date.localeCompare(b.date));

  const plannedToDateItems = plannedWorkouts.filter(
    (pw) => pw.date < today || items.some((it) => it.date === pw.date && it.activityId && it.date <= today)
  );
  const actualToDateActs = normalizedActs.filter((a) => a.date <= today);

  const plannedTssToDate = plannedToDateItems.reduce((s, p) => s + p.tss, 0);
  const actualTssToDate = actualToDateActs.reduce((s, a) => s + a.tss, 0);
  const plannedMinToDate = plannedToDateItems.reduce((s, p) => s + p.durationMin, 0);
  const actualMinToDate = actualToDateActs.reduce((s, a) => s + a.durationMin, 0);

  const suggestedLevelDeltas = {};
  const updatedProgressionLevels = {};
  for (const sec of ["endurance", "tempo", "threshold", "vo2max", "sprint"]) {
    const d = clip(Math.round(sectorDeltas[sec] * 10) / 10, -0.8, 0.8);
    suggestedLevelDeltas[sec] = d;
    const base = finiteOrNull(progressionLevels?.[sec]) ?? 5.0;
    updatedProgressionLevels[sec] = clip(Math.round((base + d) * 10) / 10, 1.0, 10.0);
  }

  return {
    weekKey: resolvedWeekIso,
    today,
    items,
    plannedTssToDate,
    actualTssToDate,
    tssVariance: actualTssToDate - plannedTssToDate,
    plannedHoursToDate: Math.round((plannedMinToDate / 60) * 10) / 10,
    actualHoursToDate: Math.round((actualMinToDate / 60) * 10) / 10,
    highDecouplingDetected,
    suggestedLevelDeltas,
    updatedProgressionLevels,
  };
}

/**
 * Ré-optimise dynamiquement la fin de semaine (`todayIso..Dim`) en fonction du réalisé :
 * - Figer le passé (< todayIso) et todayIso si une activité a déjà été enregistrée.
 * - Déduire le réalisé du budget hebdo sans jamais empiler punitivement un rattrapage
 *   (garde-fou `dailyTssCap` + espacement >= 48h depuis la dernière grosse séance réelle).
 */
export function reoptimizeRemainingWeek({
  weeklyDraft,
  completedActivities = [],
  todayIso,
  trajectoryContext = null,
  availabilityTemplate = null,
  readinessResult = null,
  trainingBlueprint = null,
  existingRemoteEvents = [],
  athleteProfile = {},
  athleteFootprint = null,
  sisterAppUrls = DEFAULT_SISTER_APP_URLS,
  progressionLevels = {},
  horizonSnapshot = null,
} = {}) {
  if (!weeklyDraft || !weeklyDraft.weekKey || !Array.isArray(weeklyDraft.sessions)) {
    throw new Error("Brouillon hebdomadaire invalide pour ré-optimisation.");
  }

  const weekIso = weeklyDraft.weekKey;
  const weekDates = resolveIsoWeekDates(weekIso);
  const rawToday = String(todayIso ?? "").slice(0, 10);
  const today = /^\d{4}-\d{2}-\d{2}$/.test(rawToday) ? rawToday : weekDates[0];

  const closedLoop = evaluateWeeklyClosedLoop({
    weeklyDraft,
    completedActivities,
    weekIso,
    todayIso: today,
    progressionLevels,
  });

  const normalizedActs = (Array.isArray(completedActivities) ? completedActivities : [])
    .map((a, idx) => normalizeCompletedActivity(a, idx))
    .filter((a) => weekDates.includes(a.date) && (a.durationMin > 0 || a.tss > 0));

  const todayHasActivity = normalizedActs.some((a) => a.date === today);
  const frozenDates = new Set(
    weekDates.filter((d) => d < today || (d === today && todayHasActivity))
  );

  const frozenSessions = weeklyDraft.sessions.filter((s) => {
    const sDate = String(s.date ?? s.start_date_local ?? "").slice(0, 10);
    return frozenDates.has(sDate);
  });

  const frozenActs = normalizedActs.filter((a) => frozenDates.has(a.date));
  const actualTssDone = frozenActs.reduce((sum, a) => sum + a.tss, 0);
  const actualMinutesDone = frozenActs.reduce((sum, a) => sum + a.durationMin, 0);

  const volMult = clip(finiteOrNull(readinessResult?.volumeMultiplier) ?? 1.0, 0, 1.5);
  const baseWeeklyTss =
    finiteOrNull(trajectoryContext?.currentWeek?.tssTarget) ??
    finiteOrNull(weeklyDraft.summary?.baselineComparison?.baselineTss) ??
    finiteOrNull(weeklyDraft.summary?.totalTss) ??
    420;
  const baseWeeklyMin =
    finiteOrNull(trajectoryContext?.currentWeek?.durationMinTarget) ??
    finiteOrNull(weeklyDraft.summary?.totalMinutes) ??
    500;

  const remainingDaysList = weekDates.filter((d) => !frozenDates.has(d));
  const safeCtl0 = Math.max(0, finiteOrNull(trajectoryContext?.currentCtl) ?? 50);

  // Construire une disponibilité où les jours figés ont 0 min disponibles
  const remAvailability = {
    ...(availabilityTemplate ?? {}),
    days: {},
  };
  let remainingMaxMinutesSum = 0;
  let openRemainingDaysCount = 0;
  for (let idx = 0; idx < 7; idx++) {
    const dk = DAY_KEYS[idx];
    const dIso = weekDates[idx];
    const origDay = availabilityTemplate?.days?.[dk] ?? {};
    if (frozenDates.has(dIso)) {
      remAvailability.days[dk] = {
        ...origDay,
        availableMinutes: 0,
      };
    } else {
      const availMin = finiteOrNull(origDay.availableMinutes) ?? (idx >= 5 ? 180 : 90);
      if (availMin >= 30) openRemainingDaysCount += 1;
      remainingMaxMinutesSum += availMin;
      remAvailability.days[dk] = {
        ...origDay,
        availableMinutes: availMin,
      };
    }
  }

  // Plafond physiologique anti-rattrapage punitif sur les jours restants
  const maxSafeTssPerRemainingDay = Math.max(95, Math.round(safeCtl0 * 1.45));
  const maxSafeRemainingTss = openRemainingDaysCount * maxSafeTssPerRemainingDay;
  const rawRemainingTss = Math.max(0, Math.round(baseWeeklyTss * volMult) - actualTssDone);
  const remainingTargetTss = Math.min(rawRemainingTss, maxSafeRemainingTss);
  const rawRemainingMin = Math.max(0, Math.round(baseWeeklyMin * volMult) - actualMinutesDone);
  const remainingTargetMin = Math.min(rawRemainingMin, remainingMaxMinutesSum);

  // Convertir les grosses séances réalisées dans le passé en recentEvents pour espacement >= 48h
  const recentRealEvents = frozenActs.map((a) => {
    const dayIdx = weekDates.indexOf(a.date);
    const isHeavy = a.durationMin >= 150 || a.tss >= 140 || a.intensityFactor >= 0.82;
    const isTier3 = a.intensityFactor >= 0.88 || a.tss >= 190;
    return {
      dayIndex: dayIdx,
      startHour: a.startHour,
      intensityTier: isTier3 ? 3 : isHeavy ? 2 : 1,
      isEccentricKbox: a.sport === "WeightTraining",
    };
  });

  const remTrajectoryContext = {
    ...(trajectoryContext ?? {}),
    currentCtl: safeCtl0,
    currentWeek: {
      ...(trajectoryContext?.currentWeek ?? {}),
      tssTarget: Math.max(40, remainingTargetTss),
      durationMinTarget: Math.max(45, remainingTargetMin),
    },
  };

  const regenDraft =
    remainingDaysList.length > 0 && remainingTargetTss > 20 && remainingTargetMin >= 30
      ? generateWeeklyDraft({
          weekIso,
          trajectoryContext: remTrajectoryContext,
          availabilityTemplate: remAvailability,
          readinessResult,
          existingRemoteEvents: (Array.isArray(existingRemoteEvents) ? existingRemoteEvents : []).filter((ev) => {
            const d = String(ev?.start_date_local ?? "").slice(0, 10);
            return !frozenDates.has(d);
          }),
          athleteProfile,
          athleteFootprint,
          trainingBlueprint,
          progressionLevels: closedLoop.updatedProgressionLevels,
          horizonSnapshot,
          sisterAppUrls,
          modelType: weeklyDraft.modelType ?? "POLARIZED",
          distributionMode: weeklyDraft.distributionMode ?? "TIZ",
          priorContext: {
            recentEvents: recentRealEvents,
          },
        })
      : { sessions: [], summary: { totalTss: 0, totalMinutes: 0 } };

  const newRemainingSessions = regenDraft.sessions.filter((s) => {
    const sDate = String(s.date ?? s.start_date_local ?? "").slice(0, 10);
    return !frozenDates.has(sDate);
  });

  const mergedSessions = [...frozenSessions, ...newRemainingSessions].sort((a, b) =>
    String(a.date ?? "").localeCompare(String(b.date ?? ""))
  );

  const remainingPlannedTss = newRemainingSessions
    .filter((s) => s.category !== "NOTE")
    .reduce((sum, s) => sum + (finiteOrNull(s.icu_training_load) ?? 0), 0);
  const remainingPlannedMin = newRemainingSessions
    .filter((s) => s.category !== "NOTE")
    .reduce((sum, s) => sum + (finiteOrNull(s.durationMin) ?? 0), 0);

  return {
    updatedDraft: {
      ...weeklyDraft,
      status: "reoptimized",
      sessions: mergedSessions,
      summary: {
        ...(weeklyDraft.summary ?? {}),
        totalTss: actualTssDone + remainingPlannedTss,
        totalMinutes: actualMinutesDone + remainingPlannedMin,
        closedLoop,
      },
    },
    replanSummary: {
      today,
      frozenDates: [...frozenDates],
      remainingDates: remainingDaysList,
      actualTssDone,
      actualMinutesDone,
      remainingTargetTss,
      remainingTargetMin,
      remainingPlannedTss,
      remainingPlannedMin,
      newSessionsCount: newRemainingSessions.length,
      closedLoop,
    },
  };
}

// =========================================================================
// LOT 3B : QUINZAINE, VAGUES 3J/4J/POLARISÉ, BUDGET MENSUEL PONDÉRÉ & MED
// =========================================================================

export const LEVER_KEYS = Object.freeze(["kbox", "rmt", "cwi", "heat", "hypoxia"]);

export const DEFAULT_MONTHLY_LEVER_PRIORITIES = Object.freeze({
  kbox: "PRIORITY",
  rmt: "MAINTENANCE",
  cwi: "MAINTENANCE",
  heat: "MAINTENANCE",
  hypoxia: "MAINTENANCE",
});

const LEVER_QUOTA_BOUNDS = Object.freeze({
  kbox: { priority: 4, medLow: 1, medHigh: 2 },
  heat: { priority: 4, medLow: 1, medHigh: 2 },
  hypoxia: { priority: 4, medLow: 1, medHigh: 2 },
  rmt: { priority: 4, medLow: 1, medHigh: 2 },
  cwi: { priority: 6, medLow: 2, medHigh: 4 },
});

/**
 * Calcule le Panier de Quinzaine (12 j actifs + 2-3 j repos) selon les priorités mensuelles
 * (`PRIORITY` vs `MAINTENANCE` MED) avec plafond allostatique.
 */
export function computeQuinzaineBasket(
  monthlyLeverPriorities = DEFAULT_MONTHLY_LEVER_PRIORITIES,
  { totalDays = 14, restDays = 2 } = {}
) {
  const safeTotalDays = clip(Math.round(finiteOrNull(totalDays) ?? 14), 14, 15);
  const safeRestDays = clip(Math.round(finiteOrNull(restDays) ?? 2), 2, 3);
  const activeDays = Math.max(10, safeTotalDays - safeRestDays);

  const priorities = {};
  let priorityCount = 0;
  for (const key of LEVER_KEYS) {
    const raw = String(
      monthlyLeverPriorities?.[key] ?? DEFAULT_MONTHLY_LEVER_PRIORITIES[key]
    ).toUpperCase();
    const level = raw === "PRIORITY" ? "PRIORITY" : "MAINTENANCE";
    priorities[key] = level;
    if (level === "PRIORITY") priorityCount += 1;
  }

  const allostaticCapActive = priorityCount >= 2;
  const targets = {};
  for (const key of LEVER_KEYS) {
    const b = LEVER_QUOTA_BOUNDS[key];
    if (priorities[key] === "PRIORITY") {
      targets[key] = b.priority;
    } else {
      targets[key] = allostaticCapActive ? b.medLow : b.medHigh;
    }
  }

  return {
    totalDays: safeTotalDays,
    activeDays,
    restDays: safeRestDays,
    priorities,
    priorityCount,
    allostaticCapActive,
    targets,
    medPruned: false,
    substitutions: [],
  };
}

/**
 * Coupe automatique MED en cas de compression/débordement :
 * protège les leviers PRIORITY et élague MAINTENANCE dans l'ordre strict :
 * (1) CWI -50% (substitué par Dive Reflex + KAATSU), (2) RMT à 1/quinzaine, (3) kBox à 1/quinzaine.
 */
export function pruneQuinzaineByMed(basket, overflowReason = "compression_allostatique") {
  const next = {
    ...basket,
    targets: { ...(basket?.targets ?? {}) },
    priorities: { ...(basket?.priorities ?? {}) },
    substitutions: [...(basket?.substitutions ?? [])],
    medPruned: true,
  };
  const decisionLog = [];

  if (next.priorities.cwi !== "PRIORITY" && (next.targets.cwi ?? 0) > 1) {
    const before = next.targets.cwi;
    next.targets.cwi = Math.max(1, Math.floor(before * 0.5));
    next.substitutions.push({ lever: "cwi", substitute: "Dive Reflex + KAATSU" });
    decisionLog.push({
      lever: "cwi",
      action: "med_pruned",
      order: 1,
      before,
      after: next.targets.cwi,
      reason: `Coupe MED (${overflowReason}) : CWI -50% substitué par Dive Reflex + KAATSU.`,
    });
  }

  if (next.priorities.rmt !== "PRIORITY" && (next.targets.rmt ?? 0) > 1) {
    const before = next.targets.rmt;
    next.targets.rmt = 1;
    decisionLog.push({
      lever: "rmt",
      action: "med_pruned",
      order: 2,
      before,
      after: 1,
      reason: `Coupe MED (${overflowReason}) : Isocapnic VIH réduit à 1/quinzaine.`,
    });
  }

  if (next.priorities.kbox !== "PRIORITY" && (next.targets.kbox ?? 0) > 1) {
    const before = next.targets.kbox;
    next.targets.kbox = 1;
    decisionLog.push({
      lever: "kbox",
      action: "med_pruned",
      order: 3,
      before,
      after: 1,
      reason: `Coupe MED (${overflowReason}) : kBox4 réduit à 1 tous les 7–10 j.`,
    });
  }

  return { basket: next, decisionLog };
}

/**
 * Arbitrage dissocié SNA vs SNC/Tendon sur un brouillon :
 * - SNA=RED & SNC=GREEN : coupe Isocapnic VIH & CWI < 12°C (-> Dive Reflex / 16-18°C), reporte SV2+/VO2, autorise kBox4 neurale courte.
 * - SNC=RED ou tendon=RED : rétrograde kBox4 lourde (-> Overcoming Isometrics 4x6s / kBox OTG), coupe sprints/trail, conserve foncier vélo >90 rpm & CWI.
 */
export function resolveDissociatedArbitration({
  sna = "GREEN",
  snc = "GREEN",
  tendon = "GREEN",
  draft = { sessions: [] },
} = {}) {
  const snaState = String(sna).toUpperCase();
  const sncState = String(snc).toUpperCase();
  const tendonState = String(tendon).toUpperCase();

  const actions = [];
  const decisionLog = [];
  const nextSessions = [];

  const isSnaRedOnly = snaState === "RED" && sncState === "GREEN";
  const isSncOrTendonRed = sncState === "RED" || tendonState === "RED";

  for (const s of Array.isArray(draft?.sessions) ? draft.sessions : []) {
    const kind = String(s.kind ?? s.type ?? "").toUpperCase();
    const name = String(s.name ?? "");

    if (isSnaRedOnly) {
      if (kind.includes("ISOCAPNIC") || /isocapnic/i.test(name)) {
        actions.push("cut_isocapnic_vih");
        decisionLog.push({
          dateISO: s.date ?? null,
          action: "cut",
          reason: "SNA=RED & SNC=GREEN : coupe Isocapnic VIH.",
        });
        continue;
      }
      if (kind.includes("CWI") || /cwi/i.test(name)) {
        actions.push("downgrade_cwi_to_dive_reflex");
        decisionLog.push({
          dateISO: s.date ?? null,
          action: "downgraded",
          reason: "SNA=RED & SNC=GREEN : CWI < 12°C basculé vers CWI 16–18°C / Dive Reflex.",
        });
        nextSessions.push({
          ...s,
          name: "Dive Reflex / CWI 16–18°C",
          degradedMode: "Dive Reflex / CWI 16-18°C",
        });
        continue;
      }
      if ((s.intensityTier ?? 0) >= 3) {
        actions.push("defer_sv2_vo2");
        decisionLog.push({
          dateISO: s.date ?? null,
          action: "deferred",
          reason: "SNA=RED & SNC=GREEN : report SV2+/VO2.",
        });
        nextSessions.push({
          ...s,
          intensityTier: 1,
          name: "Endurance Z1 (SV2+ reporté)",
        });
        continue;
      }
      if (s.isEccentricKbox || kind.includes("KBOX")) {
        actions.push("allow_short_neural_kbox");
        decisionLog.push({
          dateISO: s.date ?? null,
          action: "preserved_short_neural",
          reason: "SNA=RED & SNC=GREEN : kBox4 neurale courte autorisée.",
        });
        nextSessions.push({ ...s, durationMin: Math.min(s.durationMin ?? 30, 30) });
        continue;
      }
    }

    if (isSncOrTendonRed) {
      if (s.isEccentricKbox || kind.includes("KBOX")) {
        actions.push("downgrade_kbox_to_isometrics");
        decisionLog.push({
          dateISO: s.date ?? null,
          action: "downgraded",
          reason: "SNC/Tendon=RED : kBox4 lourde rétrogradée vers Overcoming Isometrics 4x6s / kBox OTG.",
        });
        nextSessions.push({
          ...s,
          isEccentricKbox: false,
          name: "Overcoming Isometrics 4x6s / kBox OTG",
          degradedMode: "Overcoming Isometrics 4x6s / kBox OTG",
        });
        continue;
      }
      if (
        kind.includes("SPRINT") ||
        kind.includes("RUN") ||
        /sprint|trail/i.test(name)
      ) {
        actions.push("cut_sprint_or_trail");
        decisionLog.push({
          dateISO: s.date ?? null,
          action: "cut",
          reason: "SNC/Tendon=RED : coupe sprint/trail (foncier vélo > 90 rpm conservé).",
        });
        continue;
      }
    }

    nextSessions.push(s);
  }

  return {
    updatedDraft: {
      ...(draft ?? {}),
      sessions: nextSessions,
      decisionLog: [
        ...(Array.isArray(draft?.decisionLog) ? draft.decisionLog : []),
        ...decisionLog,
      ],
    },
    actions,
    decisionLog,
  };
}

/**
 * Génère un brouillon de Quinzaine (14–15 j : 12 j actifs + 2–3 j repos) selon
 * le profil de vague (`WAVE_3D`, `WAVE_4D`, `POLARIZED_Q`) et les priorités mensuelles.
 * Garantit zéro empilement `heat` + `hypoxia` le même jour et des `external_id` idempotents.
 */
export function generateQuinzaineDraft({
  startDateIso = "2026-11-30",
  totalDays = 14,
  restDays = 2,
  waveProfile = "WAVE_3D",
  monthlyLeverPriorities = DEFAULT_MONTHLY_LEVER_PRIORITIES,
  wbltAlert = false,
  weeklyHoursTarget = 12,
} = {}) {
  const basket = computeQuinzaineBasket(monthlyLeverPriorities, {
    totalDays,
    restDays,
  });
  const profile = ["WAVE_3D", "WAVE_4D", "POLARIZED_Q"].includes(waveProfile)
    ? waveProfile
    : "WAVE_3D";

  const baseDate = new Date(`${String(startDateIso).slice(0, 10)}T00:00:00Z`);
  const dates = Array.from({ length: basket.totalDays }, (_, i) => {
    const d = new Date(baseDate.getTime() + i * 86400000);
    return d.toISOString().slice(0, 10);
  });

  const activeCount = basket.activeDays;
  const sessions = [];
  const decisionLog = [];
  const placed = { kbox: 0, rmt: 0, cwi: 0, heat: 0, hypoxia: 0, keys: 0 };

  const pushEv = (dateISO, slot, ev) => {
    sessions.push({
      ...ev,
      date: dateISO,
      slot,
      start_date_local: `${dateISO}T${ev.time ?? "18:00:00"}`,
      external_id: `webplanner:${dateISO}:${slot}`,
    });
  };

  for (let i = 0; i < dates.length; i++) {
    const dateISO = dates[i];
    if (i >= activeCount) {
      decisionLog.push({
        dayIndex: i,
        dateISO,
        type: "REST",
        action: "rest_day",
        reason: "Jour de repos fixe de fin de quinzaine.",
      });
      continue;
    }

    let dayRole = "Z2";
    if (profile === "WAVE_3D") {
      const m = i % 3;
      dayRole = m === 0 ? "KEY" : m === 1 ? "Z2" : "VOL";
    } else if (profile === "WAVE_4D") {
      const m = i % 4;
      dayRole = m === 0 ? "KEY" : m === 1 ? "Z2_KBOX" : m === 2 ? "VOL" : "REC";
    } else {
      // POLARIZED_Q : J0..J5 Q1 Intensité/Force, J6..J11 Q2 Volume/Durabilité
      dayRole = i < 6 ? (i % 2 === 0 ? "KEY" : "Z2_KBOX") : i % 2 === 0 ? "VOL" : "Z2";
    }

    // 1. Séance endurance principale
    if (dayRole === "KEY") {
      placed.keys += 1;
      pushEv(dateISO, "key-am", {
        category: "WORKOUT",
        type: "Ride",
        kind: "KEY_RIDE",
        intensityTier: 3,
        name: "Séance Clé SV2+/VO2",
        durationMin: 75,
        icu_training_load: 90,
        time: "08:00:00",
      });
    } else if (dayRole === "VOL") {
      pushEv(dateISO, "vol", {
        category: "WORKOUT",
        type: "Ride",
        kind: "Z1_Z2_RIDE",
        intensityTier: 1,
        name: "Volume Foncier Z1/Z2",
        durationMin: 150,
        icu_training_load: 110,
        time: "09:00:00",
      });
    } else {
      pushEv(dateISO, "z2", {
        category: "WORKOUT",
        type: "Ride",
        kind: "Z1_Z2_RIDE",
        intensityTier: 1,
        name: dayRole === "REC" ? "Récupération Active Z1" : "Foncier Z2",
        durationMin: dayRole === "REC" ? 45 : 75,
        icu_training_load: dayRole === "REC" ? 28 : 55,
        time: "09:00:00",
      });
    }

    // 2. Leviers kBox, RMT, CWI, Heat, Hypoxia (zéro empilement heat + hypoxia le même jour)
    let hasKboxToday = false;
    const isFollowedByKeySoon =
      profile === "POLARIZED_Q" &&
      i < activeCount - 1 &&
      (i + 1) < 6 &&
      ((i + 1) % 2 === 0);
    const canKboxToday =
      placed.kbox < basket.targets.kbox &&
      !isFollowedByKeySoon &&
      ((profile === "WAVE_3D" && dayRole === "KEY" && !wbltAlert) ||
        (profile !== "WAVE_3D" && dayRole === "Z2_KBOX"));
    if (canKboxToday) {
      placed.kbox += 1;
      hasKboxToday = true;
      pushEv(dateISO, "kbox-pm", {
        category: "WORKOUT",
        type: "WeightTraining",
        kind: "KBOX_HEAVY",
        isEccentricKbox: true,
        intensityTier: 0,
        name: "kBox4 Force Excentrique",
        durationMin: 40,
        icu_training_load: 33,
        time: "17:30:00",
      });
    }

    if (placed.rmt < basket.targets.rmt && (dayRole === "Z2" || dayRole === "REC")) {
      placed.rmt += 1;
      pushEv(dateISO, "rmt", {
        category: "NOTE",
        kind: "RMT_ISOCAPNIC",
        name: "[PROTOCOLE] RMT Isocapnic VIH",
        time: "16:00:00",
      });
    }

    if (placed.cwi < basket.targets.cwi && !hasKboxToday && (dayRole === "KEY" || dayRole === "VOL" || dayRole === "Z2")) {
      placed.cwi += 1;
      pushEv(dateISO, "cwi", {
        category: "NOTE",
        kind: "CWI_COLD",
        name: "[PROTOCOLE] Froid CWI",
        time: "19:00:00",
      });
    }

    // Zéro empilement heat + hypoxia le même jour : alternance stricte
    let hasThermalToday = false;
    if (placed.heat < basket.targets.heat && (dayRole === "Z2" || dayRole === "VOL") && i % 2 === 0) {
      placed.heat += 1;
      hasThermalToday = true;
      pushEv(dateISO, "heat", {
        category: "NOTE",
        kind: "HEAT_CORE",
        name: "[PROTOCOLE] Chaleur CORE",
        time: "14:00:00",
      });
    }
    if (!hasThermalToday && placed.hypoxia < basket.targets.hypoxia && (dayRole === "Z2" || dayRole === "Z2_KBOX" || dayRole === "REC")) {
      placed.hypoxia += 1;
      pushEv(dateISO, "hypoxia", {
        category: "NOTE",
        kind: "HYPOXIA",
        name: "[PROTOCOLE] Hypoxie",
        time: "14:00:00",
      });
    }
  }

  const safeWeeklyHours = Math.max(1, finiteOrNull(weeklyHoursTarget) ?? 12);
  const quinzaineTargetMin = Math.round(safeWeeklyHours * 2 * 60);
  const rawTotalMinutes = sessions
    .filter((s) => s.category === "WORKOUT")
    .reduce((acc, s) => acc + (s.durationMin ?? 0), 0);
  const scaleFactor =
    rawTotalMinutes > 0 && Math.abs(safeWeeklyHours - 12) > 0.5
      ? Math.max(0.5, Math.min(2.2, quinzaineTargetMin / rawTotalMinutes))
      : 1.0;
  if (scaleFactor !== 1.0) {
    for (const s of sessions) {
      if (s.category === "WORKOUT" && typeof s.durationMin === "number") {
        s.durationMin = Math.max(20, Math.round(s.durationMin * scaleFactor));
        if (typeof s.icu_training_load === "number") {
          s.icu_training_load = Math.max(15, Math.round(s.icu_training_load * scaleFactor));
        }
      }
    }
  }
  const totalMinutes = sessions
    .filter((s) => s.category === "WORKOUT")
    .reduce((acc, s) => acc + (s.durationMin ?? 0), 0);

  return {
    horizonType: "QUINZAINE",
    waveProfile: profile,
    startDateIso: dates[0],
    endDateIso: dates[dates.length - 1],
    dates,
    sessions,
    quinzaineBasket: basket,
    placedCounts: {
      enduranceHours: Math.round((totalMinutes / 60) * 10) / 10,
      enduranceHoursTarget: Math.round(weeklyHoursTarget * 2 * 10) / 10,
      ...placed,
    },
    decisionLog,
  };
}
