/**
 * Compilateur déterministe d'entraînements et de protocoles pour WebPlanner.
 * Implémente les 10 archétypes de `docs/PHYSIO_RULES.md` dans la syntaxe native
 * Intervals.icu (`Warmup`, `Main set Nx` + ligne vide de clôture, `Cooldown`,
 * consignes TymeWear VE/Rf, `[TELEMETRY_JSON]` et passerelles `SISTER_APP_URLS`).
 */

import { DEFAULT_SISTER_APP_URLS } from "./plannerVault.js";

export const ARCHETYPE_IDS = Object.freeze([
  "ENDURANCE_SV1",
  "TEMPO_SST",
  "THRESHOLD_SV2",
  "VO2MAX_TABATA",
  "NEURO_SPRINT",
  "LONG_RIDE_FUELING",
  "KBOX_STRENGTH",
  "ANKLE_THORACIC_MOBILITY",
  "AUTONOMIC_RECOVERY",
  "MENTAL_JITAI",
]);

export const ARCHETYPES = Object.freeze({
  ENDURANCE_SV1: {
    id: "ENDURANCE_SV1",
    index: 1,
    label: "Endurance Fondamentale SV1",
    defaultCategory: "WORKOUT",
    defaultSport: "Ride",
    defaultIf: 0.66,
    sisterApp: "webbreath",
  },
  TEMPO_SST: {
    id: "TEMPO_SST",
    index: 2,
    label: "Tempo / SweetSpot Durabilité",
    defaultCategory: "WORKOUT",
    defaultSport: "Ride",
    defaultIf: 0.80,
    sisterApp: null,
  },
  THRESHOLD_SV2: {
    id: "THRESHOLD_SV2",
    index: 3,
    label: "Seuil Croisé SV2",
    defaultCategory: "WORKOUT",
    defaultSport: "Ride",
    defaultIf: 0.88,
    sisterApp: "webmental",
  },
  VO2MAX_TABATA: {
    id: "VO2MAX_TABATA",
    index: 4,
    label: "VO2max / Tabata",
    defaultCategory: "WORKOUT",
    defaultSport: "Ride",
    defaultIf: 0.90,
    sisterApp: "tabatapro-pwa",
  },
  NEURO_SPRINT: {
    id: "NEURO_SPRINT",
    index: 5,
    label: "Sprint Neuromusculaire",
    defaultCategory: "WORKOUT",
    defaultSport: "Ride",
    defaultIf: 0.78,
    sisterApp: "tabatapro-pwa",
  },
  LONG_RIDE_FUELING: {
    id: "LONG_RIDE_FUELING",
    index: 6,
    label: "Sortie Longue & Protocole Glucidique",
    defaultCategory: "WORKOUT",
    defaultSport: "Ride",
    defaultIf: 0.68,
    sisterApp: "reset-t6t7-pwa",
  },
  KBOX_STRENGTH: {
    id: "KBOX_STRENGTH",
    index: 7,
    label: "Force Excentrique Flywheel kBox",
    defaultCategory: "WORKOUT",
    defaultSport: "WeightTraining",
    defaultIf: 0.75,
    sisterApp: "webstrength",
  },
  ANKLE_THORACIC_MOBILITY: {
    id: "ANKLE_THORACIC_MOBILITY",
    index: 8,
    label: "Mobilité Cheville WBLT / Reset T6-T7",
    defaultCategory: "NOTE",
    defaultSport: "Workout",
    defaultIf: 0.35,
    sisterApp: "wblt-ankle-pwa",
  },
  AUTONOMIC_RECOVERY: {
    id: "AUTONOMIC_RECOVERY",
    index: 9,
    label: "Régulation Autonome WebBreath / WebRecovery",
    defaultCategory: "NOTE",
    defaultSport: "Workout",
    defaultIf: 0.30,
    sisterApp: "webrecovery",
  },
  MENTAL_JITAI: {
    id: "MENTAL_JITAI",
    index: 10,
    label: "Préparation Mentale JITAI",
    defaultCategory: "NOTE",
    defaultSport: "Workout",
    defaultIf: 0.25,
    sisterApp: "webmental",
  },
});

const SLOT_ALIAS_MAP = Object.freeze({
  EASY_Z1: "ENDURANCE_SV1",
  ENDURANCE_SV1: "ENDURANCE_SV1",
  LONG_Z1: "LONG_RIDE_FUELING",
  LONG_RIDE_FUELING: "LONG_RIDE_FUELING",
  KEY_Z2: "TEMPO_SST",
  TEMPO_SST: "TEMPO_SST",
  THRESHOLD_SV2: "THRESHOLD_SV2",
  KEY_Z3: "VO2MAX_TABATA",
  VO2MAX_TABATA: "VO2MAX_TABATA",
  NEURO_SPRINT: "NEURO_SPRINT",
  KBOX_STRENGTH: "KBOX_STRENGTH",
  ANKLE_THORACIC_MOBILITY: "ANKLE_THORACIC_MOBILITY",
  AUTONOMIC_RECOVERY: "AUTONOMIC_RECOVERY",
  MENTAL_JITAI: "MENTAL_JITAI",
});

/**
 * Borne un nombre dans `[min, max]`.
 * @param {number} val
 * @param {number} min
 * @param {number} max
 * @returns {number}
 */
function clip(val, min, max) {
  return Math.min(max, Math.max(min, val));
}

/**
 * Formate une durée en minutes vers la syntaxe Intervals.icu (`45m`, `1h30m`).
 * @param {number} minutes
 * @returns {string}
 */
export function formatIcuDuration(minutes) {
  const mins = Math.max(1, Math.round(minutes));
  if (mins < 60) return `${mins}m`;
  const h = Math.floor(mins / 60);
  const rem = mins % 60;
  return rem === 0 ? `${h}h` : `${h}h${rem}m`;
}

/**
 * Dérive les pourcentages FTP calibrés sur `sv1W`, `sv2W` et `ftpW` de l'athlète.
 * @param {Record<string, any>} [profile={}]
 */
function resolvePowerZonesPct(profile = {}) {
  const rawFtp = Number(profile?.ftpW);
  const rawSv1 = Number(profile?.sv1W);
  const rawSv2 = Number(profile?.sv2W);
  const ftp = Number.isFinite(rawFtp) && rawFtp > 50 ? rawFtp : 250;
  const sv1 = Number.isFinite(rawSv1) && rawSv1 > 40 ? rawSv1 : Math.round(ftp * 0.72);
  const sv2 = Number.isFinite(rawSv2) && rawSv2 > 40 ? rawSv2 : Math.round(ftp * 0.96);

  const sv1High = clip(Math.round((sv1 / ftp) * 100), 60, 78);
  const sv1Low = Math.max(52, sv1High - 10);
  const sv2High = clip(Math.round((sv2 / ftp) * 100) + 2, 88, 105);
  const sv2Low = Math.max(sv1High + 8, sv2High - 6);

  return { ftp, sv1, sv2, sv1Low, sv1High, sv2Low, sv2High };
}

/**
 * Résout une URL de passerelle depuis `SISTER_APP_URLS`.
 * @param {string | null} appKey
 * @param {Record<string, string>} [sisterAppUrls]
 * @returns {string}
 */
function resolveSisterUrl(appKey, sisterAppUrls = DEFAULT_SISTER_APP_URLS) {
  if (!appKey) return "";
  const map =
    sisterAppUrls && typeof sisterAppUrls === "object"
      ? sisterAppUrls
      : DEFAULT_SISTER_APP_URLS;
  const candidate = String(map[appKey] ?? DEFAULT_SISTER_APP_URLS[appKey] ?? "").trim();
  if (!candidate) return "";
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol === "https:" && !parsed.username && !parsed.password) {
      return parsed.toString();
    }
  } catch {
    return "";
  }
  return "";
}

/**
 * Estime la charge TSS d'une séance selon sa durée et son Facteur d'Intensité moyen.
 * @param {number} durationMin
 * @param {number} intensityFactor
 * @returns {number}
 */
export function estimateTss(durationMin, intensityFactor) {
  const rawMin = Number(durationMin);
  const rawIf = Number(intensityFactor);
  const hours = Math.max(0, Number.isFinite(rawMin) ? rawMin : 0) / 60;
  const ifVal = clip(Number.isFinite(rawIf) ? rawIf : 0.65, 0.2, 1.3);
  return Math.round(hours * 100 * ifVal * ifVal);
}

const VALID_EFFORT_SIGNATURES = new Set([
  "steady_tte",
  "climbing_torque",
  "stochastic_surges",
  "all_round",
]);

function normalizeEffortSignature(val) {
  const s = String(val ?? "all_round").toLowerCase().trim();
  return VALID_EFFORT_SIGNATURES.has(s) ? s : "all_round";
}

function normalizePlacementMode(val) {
  return String(val ?? "fresh").toLowerCase().trim() === "fatigued_kj"
    ? "fatigued_kj"
    : "fresh";
}

function computePreloadKj(ftpW, minutes) {
  const wattsSv1 = Math.max(100, Math.round(ftpW * 0.67));
  return Math.round((wattsSv1 * Math.max(0, minutes) * 60) / 1000);
}

/**
 * Répartit l'endurance disponible autour d'un bloc clé sous fatigue pour
 * coller fidèlement à `preloadKjTarget` et placer l'éventuel reliquat après le bloc.
 */
function computeTargetPreloadSplit({
  availableEnduranceMin,
  warmupMin,
  ftpW,
  preloadKjTarget,
}) {
  const safeAvail = Math.max(0, Math.round(Number(availableEnduranceMin) || 0));
  if (safeAvail === 0) {
    return {
      preSv1: 0,
      postSv1: 0,
      preloadKjEstimated: computePreloadKj(ftpW, warmupMin),
    };
  }
  const sv1Watts = Math.max(100, Math.round(ftpW * 0.67));
  const targetPreloadMin = Math.ceil((preloadKjTarget * 1000) / (sv1Watts * 60));
  const totalWithAvail = warmupMin + safeAvail;
  const actualPreloadTotalMin = Math.min(
    totalWithAvail,
    Math.max(Math.min(totalWithAvail, 60), targetPreloadMin)
  );
  const preSv1 = Math.max(0, actualPreloadTotalMin - warmupMin);
  const postSv1 = Math.max(0, safeAvail - preSv1);
  return {
    preSv1,
    postSv1,
    preloadKjEstimated: computePreloadKj(ftpW, warmupMin + preSv1),
  };
}

/**
 * Compile un des 10 archétypes paramétrables vers un objet séance prêt pour
 * l'affichage UI et l'export Intervals.icu.
 * @param {string} archetypeOrAlias
 * @param {object} [params={}]
 * @param {string} [params.sport]
 * @param {number} [params.durationMin]
 * @param {number} [params.reps]
 * @param {string} [params.mode]
 * @param {number} [params.carbsGPerH]
 * @param {string} [params.sugarRatio]
 * @param {number} [params.kboxInertia]
 * @param {number} [params.hoursSinceStrength]
 * @param {boolean} [params.ankleWarning]
 * @param {boolean} [params.forceWorkoutCategory=false]
 * @param {"fresh" | "fatigued_kj"} [params.placementMode="fresh"]
 * @param {number} [params.preloadKjTarget=2000]
 * @param {"steady_tte" | "climbing_torque" | "stochastic_surges" | "all_round"} [params.effortSignature="all_round"]
 * @param {Record<string, any>} [params.athleteProfile={}]
 * @param {Record<string, string>} [params.sisterAppUrls=DEFAULT_SISTER_APP_URLS]
 * @param {Record<string, unknown> | null} [params.telemetryMeta=null]
 */
export function buildWorkoutFromArchetype(archetypeOrAlias, params = {}) {
  const key = SLOT_ALIAS_MAP[archetypeOrAlias] ?? archetypeOrAlias;
  const meta = ARCHETYPES[key];
  if (!meta) {
    throw new Error(`Archétype WebPlanner inconnu : "${archetypeOrAlias}".`);
  }

  const profile = params.athleteProfile ?? {};
  const zones = resolvePowerZonesPct(profile);
  const sisterAppUrls = params.sisterAppUrls ?? DEFAULT_SISTER_APP_URLS;
  const sport = params.sport ?? meta.defaultSport;
  const forceWorkout = params.forceWorkoutCategory === true;
  const category = forceWorkout ? "WORKOUT" : meta.defaultCategory;

  const requestedPlacement = normalizePlacementMode(params.placementMode);
  const rawPreloadKj = Number(params.preloadKjTarget);
  const preloadKjTarget = clip(
    Math.round(Number.isFinite(rawPreloadKj) && rawPreloadKj > 0 ? rawPreloadKj : 2000),
    400,
    5000
  );
  const effortSignature = normalizeEffortSignature(params.effortSignature);

  let name = meta.label;
  const rawDur = Number(params.durationMin);
  let durationMin = clip(
    Math.round(Number.isFinite(rawDur) && rawDur > 0 ? rawDur : 60),
    1,
    1440
  );
  let estimatedIf = meta.defaultIf;
  let sisterApp = meta.sisterApp;
  /** @type {string[]} */
  let lines = [];
  /** @type {string[]} */
  let cues = [];
  let nutritionProtocol = null;
  let coldBathAllowed = true;
  let effectivePlacementMode = "fresh";
  let preloadKjEstimated = 0;

  switch (meta.id) {
    case "ENDURANCE_SV1": {
      const mainMin = Math.max(20, durationMin - 15);
      const isRun = sport === "Run" || sport === "Walk";
      name = isRun
        ? `Endurance Fondamentale SV1 (${durationMin}m)`
        : `Endurance SV1 Vélo (${durationMin}m)`;
      cues = [
        "Respiration nasale stricte (Rf < 30 rpm TymeWear).",
        "Capteur cardiaque ECG TymeWear <= FC_SV1 - 3 bpm, DFA a1 > 0.75.",
      ];
      lines = isRun
        ? [
            "Warmup",
            "- Echauffement progressif nasal 10m 65-72% Pace",
            "",
            "Main set",
            `- Endurance SV1 (ECG < FC_SV1, DFA a1 > 0.75) ${formatIcuDuration(mainMin)} 74-81% Pace`,
            "",
            "Cooldown",
            "- Retour au calme marche/trot nasal 5m 65% Pace",
          ]
        : [
            "Warmup",
            "- Echauffement progressif 10m ramp 50-65% 88rpm",
            "",
            "Main set",
            `- Endurance SV1 (DFA a1 > 0.75, Rf < 30 rpm TymeWear) ${formatIcuDuration(mainMin)} ${zones.sv1Low}-${zones.sv1High}% 88-94rpm`,
            "",
            "Cooldown",
            "- Retour au calme 5m ramp 60-45% 85rpm",
          ];
      break;
    }

    case "TEMPO_SST": {
      const targetDur = durationMin;
      const isFatigued = requestedPlacement === "fatigued_kj" && targetDur >= 110;
      const isSteady = effortSignature === "steady_tte";
      const isTorque = effortSignature === "climbing_torque";
      const isSurges = effortSignature === "stochastic_surges";

      if (targetDur <= 85 && effortSignature === "all_round") {
        const reps = clip(Math.round(Number(params.reps) || 3), 2, 5);
        const workMin = clip(Math.round((targetDur - 25 - (reps - 1) * 5) / reps), 8, 20);
        durationMin = 25 + reps * workMin + Math.max(0, reps - 1) * 5;
        name = `Tempo / SweetSpot Durabilité ${reps}x${workMin}m`;
        cues = [
          "Pôle Z2 Seiler (0.55 < DFA a1 <= 0.75).",
          "Surveiller dérive Pa:Hr < 5 % et stabilité Rf/VT TymeWear.",
        ];
        lines = [
          "Warmup",
          "- Echauffement progressif 15m ramp 50-72% 90rpm",
          "",
          `Main set ${reps}x`,
          `- Tempo/SweetSpot durabilite ${workMin}m 84-92% 88-92rpm`,
          "- Recup active Z1 5m 55-62% 85rpm",
          "",
          "Cooldown",
          "- Retour au calme 10m ramp 62-45% 85rpm",
        ];
      } else {
        const reps = isSteady
          ? targetDur >= 100
            ? 2
            : 1
          : isSurges
            ? targetDur >= 110
              ? 4
              : 3
            : clip(Math.round(Number(params.reps) || (targetDur >= 150 ? 4 : 3)), 2, 4);
        const workMin = isSteady
          ? targetDur >= 100
            ? 30
            : 40
          : isSurges
            ? 4
            : clip(Math.round(Number(params.workMin) || 15), 10, 20);
        const recupMin = isSteady ? (reps > 1 ? 5 : 0) : isSurges ? 4 : 5;
        const blockMin = isSurges
          ? reps * 8
          : reps * workMin + Math.max(0, reps - 1) * recupMin;
        const cooldownMin = isFatigued ? 12 : 10;
        const warmupBaseMin = 15;
        const extraSv1 = Math.max(0, targetDur - warmupBaseMin - cooldownMin - blockMin);

        if (isFatigued) {
          effectivePlacementMode = "fatigued_kj";
        }
        const fatiguedSplit = isFatigued
          ? computeTargetPreloadSplit({
              availableEnduranceMin: extraSv1,
              warmupMin: warmupBaseMin,
              ftpW: zones.ftp,
              preloadKjTarget,
            })
          : null;
        const preSv1 = fatiguedSplit ? fatiguedSplit.preSv1 : Math.round(extraSv1 * 0.45);
        const postSv1 = fatiguedSplit ? fatiguedSplit.postSv1 : extraSv1 - preSv1;
        if (fatiguedSplit) {
          preloadKjEstimated = fatiguedSplit.preloadKjEstimated;
        }

        durationMin = warmupBaseMin + cooldownMin + blockMin + extraSv1;
        const intensityMin = reps * workMin;
        estimatedIf = Number(
          clip(
            Math.sqrt(
              (intensityMin * (isSurges ? 0.96 : 0.88) * (isSurges ? 0.96 : 0.88) +
                (durationMin - intensityMin) * 0.68 * 0.68) /
                durationMin
            ),
            0.68,
            0.90
          ).toFixed(2)
        );

        const cadenceSpec = isTorque ? "65rpm" : "88-92rpm";
        const mainLines = isSurges
          ? [
              `Main set ${reps}x`,
              "- Over-Under Tempo soutenu 3m 94% 90rpm",
              "- Relance seuil course 1m 108% 95rpm",
              "- Recup active Z1 4m 58% 85rpm",
            ]
          : isSteady
            ? [
                `Main set ${reps > 1 ? `${reps}x` : ""}`.trim(),
                `- Tempo TTE continu ${workMin}m 88-91% ${cadenceSpec}`,
                ...(recupMin > 0 ? [`- Recup active Z1 ${recupMin}m 55-62% 85rpm`] : []),
              ]
            : [
                `Main set ${reps}x`,
                `- ${isTorque ? "Tempo couple col (65rpm)" : "Tempo/SweetSpot durabilite"} ${workMin}m 84-92% ${cadenceSpec}`,
                "- Recup active Z1 5m 55-62% 85rpm",
              ];

        const sigLabel = isSurges
          ? `Over-Unders ${reps}x(3m+1m)`
          : isSteady
            ? `Tempo TTE ${reps}x${workMin}m`
            : isTorque
              ? `Tempo Couple Col ${reps}x${workMin}m`
              : `Tempo / SweetSpot ${reps}x${workMin}m`;
        name = isFatigued
          ? `${sigLabel} · Durabilité post-${preloadKjEstimated} kJ (${formatIcuDuration(durationMin)})`
          : extraSv1 > 0
            ? `${sigLabel} + Socle SV1 (${formatIcuDuration(durationMin)})`
            : sigLabel;
        cues = [
          isFatigued
            ? `Durabilité post-${preloadKjEstimated} kJ : contrôle dérive ECG TymeWear & apport glucidique 85 g/h dès la 1re heure.`
            : "Pôle Z2 Seiler (0.55 < DFA a1 <= 0.75) encadré par du volume aérobie SV1 (durabilité).",
          isTorque
            ? "Couple sous-maximal col à 65 rpm : maintien bassin stable sans tirage lombaire."
            : "Surveiller dérive Pa:Hr < 5 % et stabilité Rf/VT TymeWear sur la fin de sortie.",
        ];
        lines = [
          "Warmup",
          "- Echauffement progressif 15m ramp 50-72% 90rpm",
          ...(preSv1 > 0
            ? [
                isFatigued
                  ? `- Pre-charge aerobie SV1 (~${preloadKjEstimated} kJ accumules, 85 g/h glucides) ${formatIcuDuration(preSv1)} 62-72% 88-92rpm`
                  : `- Endurance aerobie SV1 pre-bloc ${formatIcuDuration(preSv1)} ${zones.sv1Low}-${zones.sv1High}% 88-92rpm`,
              ]
            : []),
          "",
          ...mainLines,
          "",
          ...(postSv1 > 0
            ? [
                "Main set",
                `- Endurance durabilite SV1 post-bloc ${formatIcuDuration(postSv1)} ${zones.sv1Low}-${zones.sv1High}% 88-92rpm`,
                "",
              ]
            : []),
          "Cooldown",
          `- Retour au calme ${cooldownMin}m ramp 62-45% 85rpm`,
        ];
      }
      break;
    }

    case "THRESHOLD_SV2": {
      const targetDur = durationMin;
      const isRun = sport === "Run";
      const isFatigued = requestedPlacement === "fatigued_kj" && targetDur >= 110;
      const isSteady = effortSignature === "steady_tte";
      const isTorque = effortSignature === "climbing_torque";
      const isSurges = effortSignature === "stochastic_surges";

      if (targetDur <= 85 && effortSignature === "all_round") {
        const reps = clip(Math.round(Number(params.reps) || 4), 2, 6);
        const workMin = clip(Math.round((targetDur - 30 - reps * 4) / reps), 5, 12);
        durationMin = 30 + reps * (workMin + 4);
        name = `Seuil Croisé SV2 ${reps}x${workMin}m`;
        cues = [
          "Point de bascule SV2 (DFA a1 ~ 0.45-0.55).",
          "Réduire la consigne de 5-10 W si hyperventilation précoce VE/VCO2.",
        ];
        lines = isRun
          ? [
              "Warmup",
              "- Echauffement progressif 15m 68-78% Pace",
              "- Acceleration seuil 1m 95% Pace",
              "- Recup trottinee 4m 65% Pace",
              "",
              `Main set ${reps}x`,
              `- Seuil SV2 (a1 ~ 0.50) ${workMin}m 96-102% Pace`,
              "- Recup Z1 4m 68% Pace",
              "",
              "Cooldown",
              "- Retour au calme 10m 65% Pace",
            ]
          : [
              "Warmup",
              "- Echauffement 15m ramp 50-75% 90rpm",
              "- Deblocage court 1m 105% 95rpm",
              "- Recup 4m 55% 85rpm",
              "",
              `Main set ${reps}x`,
              `- Seuil SV2 (cible DFA a1 ~ 0.50, veille TymeWear Rf/VT) ${workMin}m ${zones.sv2Low}-${zones.sv2High}% 90rpm`,
              "- Contre-effort Z1 4m 52-58% 85rpm",
              "",
              "Cooldown",
              "- Retour au calme 10m ramp 60-45% 85rpm",
            ];
      } else {
        const reps = isSteady
          ? clip(Math.round(Number(params.reps) || 2), 2, 3)
          : isSurges
            ? targetDur >= 110
              ? 4
              : 3
            : clip(Math.round(Number(params.reps) || 3), 2, 4);
        const workMin = isSteady
          ? targetDur >= 120 && reps === 2
            ? 20
            : 15
          : isSurges
            ? 4
            : clip(Math.round(Number(params.workMin) || (targetDur >= 150 ? 15 : 10)), 8, 15);
        const recupMin = isSteady ? 5 : 4;
        const blockMin = isSurges ? reps * 8 : reps * (workMin + recupMin);
        const warmupBaseMin = 20; // 15m + 1m + 4m
        const cooldownMin = isFatigued ? 12 : 10;
        const coreDur = warmupBaseMin + blockMin + cooldownMin;
        const extraSv1 = Math.max(0, targetDur - coreDur);

        if (isFatigued) {
          effectivePlacementMode = "fatigued_kj";
        }
        const fatiguedSplit = isFatigued
          ? computeTargetPreloadSplit({
              availableEnduranceMin: extraSv1,
              warmupMin: 15,
              ftpW: zones.ftp,
              preloadKjTarget,
            })
          : null;
        const preSv1 = fatiguedSplit ? fatiguedSplit.preSv1 : Math.round(extraSv1 * 0.45);
        const postSv1 = fatiguedSplit ? fatiguedSplit.postSv1 : extraSv1 - preSv1;
        if (fatiguedSplit) {
          preloadKjEstimated = fatiguedSplit.preloadKjEstimated;
        }

        durationMin = coreDur + extraSv1;
        const intensityMin = reps * workMin;
        estimatedIf = Number(
          clip(
            Math.sqrt(
              (intensityMin * (isSurges ? 0.99 : 0.95) * (isSurges ? 0.99 : 0.95) +
                (durationMin - intensityMin) * 0.68 * 0.68) /
                durationMin
            ),
            0.68,
            0.92
          ).toFixed(2)
        );

        const cadenceSpec = isTorque ? "65rpm" : "90rpm";
        const sv2PctRange = isSteady ? "98-100%" : `${zones.sv2Low}-${zones.sv2High}%`;
        const mainLines = isRun
          ? [
              `Main set ${reps}x`,
              `- Seuil SV2 (a1 ~ 0.50) ${workMin}m 96-102% Pace`,
              `- Recup Z1 ${recupMin}m 68% Pace`,
            ]
          : isSurges
            ? [
                `Main set ${reps}x`,
                "- Over-Under seuil 3m 94% 92rpm",
                "- Surge attaque course 1m 108% 98rpm",
                `- Contre-effort Z1 ${recupMin}m 52-58% 85rpm`,
              ]
            : [
                `Main set ${reps}x`,
                `- ${isTorque ? "Seuil couple col SV2 (65rpm, couple sous-maximal ascension)" : isSteady ? "Seuil TTE SV2 continu (DFA a1 ~ 0.50)" : "Seuil SV2 (cible DFA a1 ~ 0.50, veille TymeWear Rf/VT)"} ${workMin}m ${sv2PctRange} ${cadenceSpec}`,
                `- Contre-effort Z1 ${recupMin}m 52-58% 85rpm`,
              ];

        const baseTitle = isSurges
          ? `Seuil Over-Unders ${reps}x(3m+1m)`
          : isSteady
            ? `Seuil TTE ${reps}x${workMin}m`
            : isTorque
              ? `Seuil Couple Col ${reps}x${workMin}m`
              : `Seuil SV2 ${reps}x${workMin}m`;
        name = isFatigued
          ? `${baseTitle} · Durabilité post-${preloadKjEstimated} kJ (${formatIcuDuration(durationMin)})`
          : extraSv1 > 0
            ? `${baseTitle} + Durabilité SV1 (${formatIcuDuration(durationMin)})`
            : baseTitle;
        cues = [
          isFatigued
            ? `Durabilité post-${preloadKjEstimated} kJ : bloc SV2 en fin de sortie, veille dérive ECG TymeWear & 85 g/h glucides.`
            : `Bloc SV2 borné (${intensityMin} min effectives, DFA a1 ~ 0.45-0.55) intégré sur base SV1.`,
          isTorque
            ? "Couple sous-maximal col 65 rpm : poussée régulière assis en côte."
            : "Réduire la consigne de 5-10 W si hyperventilation précoce VE/VCO2.",
        ];
        lines = isRun
          ? [
              "Warmup",
              "- Echauffement progressif 15m 68-78% Pace",
              ...(preSv1 > 0
                ? [`- Endurance SV1 pre-seuil ${formatIcuDuration(preSv1)} 74-80% Pace`]
                : []),
              "- Acceleration seuil 1m 95% Pace",
              "- Recup trottinee 4m 65% Pace",
              "",
              ...mainLines,
              "",
              ...(postSv1 > 0
                ? [
                    "Main set",
                    `- Endurance durabilite SV1 post-seuil ${formatIcuDuration(postSv1)} 74-80% Pace`,
                    "",
                  ]
                : []),
              "Cooldown",
              `- Retour au calme ${cooldownMin}m 65% Pace`,
            ]
          : [
              "Warmup",
              "- Echauffement 15m ramp 50-75% 90rpm",
              ...(preSv1 > 0
                ? [
                    isFatigued
                      ? `- Pre-charge aerobie SV1 (~${preloadKjEstimated} kJ accumules, 85 g/h glucides) ${formatIcuDuration(preSv1)} 62-72% 88-92rpm`
                      : `- Endurance SV1 pre-seuil ${formatIcuDuration(preSv1)} ${zones.sv1Low}-${zones.sv1High}% 88-92rpm`,
                  ]
                : []),
              "- Deblocage court 1m 105% 95rpm",
              "- Recup 4m 55% 85rpm",
              "",
              ...mainLines,
              "",
              ...(postSv1 > 0
                ? [
                    "Main set",
                    `- Endurance durabilite SV1 post-seuil ${formatIcuDuration(postSv1)} ${zones.sv1Low}-${zones.sv1High}% 88-92rpm`,
                    "",
                  ]
                : []),
              "Cooldown",
              `- Retour au calme ${cooldownMin}m ramp 60-45% 85rpm`,
            ];
      }
      break;
    }

    case "VO2MAX_TABATA": {
      const mode = String(params.mode ?? "30_15").toLowerCase();
      const isTabata = mode === "tabata";
      const isSurges = effortSignature === "stochastic_surges";
      const isTorque = effortSignature === "climbing_torque";
      const isFatigued = requestedPlacement === "fatigued_kj" && durationMin >= 110;
      const surgeSeries = isSurges && durationMin >= 150 ? 3 : 2;
      const baseCoreMin = isSurges
        ? surgeSeries === 3
          ? 67
          : 53
        : isTabata
          ? 43
          : 47;
      durationMin = Math.max(isTabata ? 35 : 45, durationMin);
      const cooldownMin = isFatigued ? 12 : 10;
      const extraSv1 =
        durationMin > 65
          ? Math.max(0, durationMin - baseCoreMin - (cooldownMin - 10))
          : 0;

      if (isFatigued) {
        effectivePlacementMode = "fatigued_kj";
      }
      const fatiguedSplit = isFatigued
        ? computeTargetPreloadSplit({
            availableEnduranceMin: extraSv1,
            warmupMin: 15,
            ftpW: zones.ftp,
            preloadKjTarget,
          })
        : null;
      const preSv1 = fatiguedSplit ? fatiguedSplit.preSv1 : Math.round(extraSv1 * 0.40);
      const postSv1 = fatiguedSplit ? fatiguedSplit.postSv1 : extraSv1 - preSv1;
      if (fatiguedSplit) {
        preloadKjEstimated = fatiguedSplit.preloadKjEstimated;
      }

      if (extraSv1 > 0 || isSurges) {
        const redZoneMin = isSurges ? surgeSeries * 6 : isTabata ? 6 : 8;
        estimatedIf = Number(
          clip(
            Math.sqrt(
              (redZoneMin * 1.15 * 1.15 +
                (durationMin - redZoneMin) * 0.68 * 0.68) /
                durationMin
            ),
            0.68,
            0.92
          ).toFixed(2)
        );
      }

      if (isSurges) {
        const cadVo2 = isTorque ? "65rpm" : "98rpm";
        const baseName = `VO2max Laursen 30/15 (${surgeSeries}x12x)`;
        name = isFatigued
          ? `${baseName} · Durabilité post-${preloadKjEstimated} kJ (${formatIcuDuration(durationMin)})`
          : extraSv1 > 0
            ? `${baseName} + SV1 (${formatIcuDuration(durationMin)})`
            : baseName;
        cues = [
          isFatigued
            ? `Durabilité post-${preloadKjEstimated} kJ : intermittent Laursen 30/15 en fin de sortie, veille ECG TymeWear & 85 g/h.`
            : "Intermittent Laursen 30/15 à 122 % FTP pour maximiser temps à VO2max.",
          "Surveiller VE/Rf TymeWear sans dérive posturale.",
        ];
        const seriesBlocks = [];
        for (let s = 1; s <= surgeSeries; s++) {
          if (s > 1) {
            seriesBlocks.push("Main set", "- Recup inter-bloc 5m 50% 85rpm", "");
          }
          seriesBlocks.push(
            "Main set 12x",
            `- VO2max Laursen 30/15 Bloc ${s} 30s 122% ${cadVo2}`,
            "- Recup active 15s 55% 85rpm",
            ""
          );
        }
        lines = [
          "Warmup",
          "- Echauffement progressif 15m ramp 50-75% 92rpm",
          ...(preSv1 > 0
            ? [
                isFatigued
                  ? `- Pre-charge aerobie SV1 (~${preloadKjEstimated} kJ accumules, 85 g/h glucides) ${formatIcuDuration(preSv1)} 62-72% 88-92rpm`
                  : `- Endurance SV1 pre-VO2 ${formatIcuDuration(preSv1)} ${zones.sv1Low}-${zones.sv1High}% 88-92rpm`,
              ]
            : []),
          "- Mise en action 2m 95% 95rpm",
          "- Recup 3m 52% 85rpm",
          "",
          ...seriesBlocks,
          ...(postSv1 > 0
            ? [
                "Main set",
                `- Endurance durabilite SV1 post-VO2 ${formatIcuDuration(postSv1)} ${zones.sv1Low}-${zones.sv1High}% 88-92rpm`,
                "",
              ]
            : []),
          "Cooldown",
          `- Retour au calme ${cooldownMin}m ramp 58-45% 85rpm`,
        ];
      } else if (isTabata) {
        const cadTabata = isTorque ? "65rpm" : "105rpm";
        name = isFatigued
          ? `Tabata / VO2max · Durabilité post-${preloadKjEstimated} kJ (${formatIcuDuration(durationMin)})`
          : extraSv1 > 0
            ? `Tabata / VO2max Court + SV1 (${formatIcuDuration(durationMin)})`
            : "Tabata / VO2max Court (tabatapro-pwa)";
        cues = [
          isFatigued
            ? `Durabilité post-${preloadKjEstimated} kJ : contrôle dérive ECG TymeWear & glucides 85 g/h dès la 1re heure.`
            : "Efforts < 3 min : piloter exclusivement à la puissance (% FTP) et cadence.",
          extraSv1 > 0
            ? "Volume rouge >SV2 borné (~5m20s effectives), entouré d'endurance SV1 (durabilité)."
            : "Lancer l'automate chrono via tabatapro-pwa.",
        ];
        lines = [
          "Warmup",
          "- Echauffement progressif 15m ramp 50-75% 92rpm",
          ...(preSv1 > 0
            ? [
                isFatigued
                  ? `- Pre-charge aerobie SV1 (~${preloadKjEstimated} kJ accumules, 85 g/h glucides) ${formatIcuDuration(preSv1)} 62-72% 88-92rpm`
                  : `- Endurance SV1 pre-VO2 ${formatIcuDuration(preSv1)} ${zones.sv1Low}-${zones.sv1High}% 88-92rpm`,
              ]
            : []),
          "- Deblocage 2m 95% 95rpm",
          "- Recup 3m 52% 85rpm",
          "",
          "Main set 8x",
          `- Tabata VO2max (puissance/cadence pures) 20s 130-150% ${cadTabata}`,
          "- Recup legere 10s 40% 80rpm",
          "",
          "Main set",
          "- Recup inter-bloc 5m 50% 85rpm",
          "",
          "Main set 8x",
          `- Tabata VO2max Bloc 2 20s 130-150% ${cadTabata}`,
          "- Recup legere 10s 40% 80rpm",
          "",
          ...(postSv1 > 0
            ? [
                "Main set",
                `- Endurance durabilite SV1 post-VO2 ${formatIcuDuration(postSv1)} ${zones.sv1Low}-${zones.sv1High}% 88-92rpm`,
                "",
              ]
            : []),
          "Cooldown",
          `- Retour au calme ${cooldownMin}m ramp 58-45% 85rpm`,
        ];
      } else {
        const cadVo2 = isTorque ? "65rpm" : "98rpm";
        name = isFatigued
          ? `VO2max 30/15 · Durabilité post-${preloadKjEstimated} kJ (${formatIcuDuration(durationMin)})`
          : extraSv1 > 0
            ? `VO2max Intermittent 30/15 + SV1 (${formatIcuDuration(durationMin)})`
            : "VO2max Intermittent 30/15 (Pôle Z3)";
        cues = [
          isFatigued
            ? `Durabilité post-${preloadKjEstimated} kJ : bloc 30/15 en fin de sortie, contrôle ECG TymeWear & 85 g/h glucides.`
            : "Pôle Z3 Seiler (DFA a1 < 0.50), maintien cadence haute 95-100 rpm.",
          extraSv1 > 0
            ? "Temps en zone rouge >SV2 borné à 8 min effectives, entouré d'endurance SV1."
            : "Surveiller VE/Rf TymeWear sans dérive posturale.",
        ];
        lines = [
          "Warmup",
          "- Echauffement progressif 15m ramp 50-75% 92rpm",
          ...(preSv1 > 0
            ? [
                isFatigued
                  ? `- Pre-charge aerobie SV1 (~${preloadKjEstimated} kJ accumules, 85 g/h glucides) ${formatIcuDuration(preSv1)} 62-72% 88-92rpm`
                  : `- Endurance SV1 pre-VO2 ${formatIcuDuration(preSv1)} ${zones.sv1Low}-${zones.sv1High}% 88-92rpm`,
              ]
            : []),
          "- Mise en action 2m 95% 95rpm",
          "- Recup 3m 52% 85rpm",
          "",
          "Main set 8x",
          `- VO2max 30/15 Bloc 1 30s 115-125% ${cadVo2}`,
          "- Recup active 15s 50% 85rpm",
          "",
          "Main set",
          "- Recup inter-bloc 5m 50% 85rpm",
          "",
          "Main set 8x",
          `- VO2max 30/15 Bloc 2 30s 115-125% ${cadVo2}`,
          "- Recup active 15s 50% 85rpm",
          "",
          ...(postSv1 > 0
            ? [
                "Main set",
                `- Endurance durabilite SV1 post-VO2 ${formatIcuDuration(postSv1)} ${zones.sv1Low}-${zones.sv1High}% 88-92rpm`,
                "",
              ]
            : []),
          "Cooldown",
          `- Retour au calme ${cooldownMin}m ramp 58-45% 85rpm`,
        ];
      }
      break;
    }

    case "NEURO_SPRINT": {
      const reps = clip(Math.round(Number(params.reps) || 6), 4, 8);
      const isFatigued = requestedPlacement === "fatigued_kj" && durationMin >= 110;
      const isTorque = effortSignature === "climbing_torque";
      const coreDur = 25 + reps * 4 + 10;
      if (isFatigued) {
        effectivePlacementMode = "fatigued_kj";
        const cooldownMin = 12;
        const availableEnduranceMin = Math.max(20, durationMin - 15 - (6 + reps * 4) - cooldownMin);
        const { preSv1, postSv1, preloadKjEstimated: estKj } = computeTargetPreloadSplit({
          availableEnduranceMin,
          warmupMin: 15,
          ftpW: zones.ftp,
          preloadKjTarget,
        });
        preloadKjEstimated = estKj;
        durationMin = 15 + preSv1 + (6 + reps * 4) + postSv1 + cooldownMin;
        estimatedIf = Number(
          clip(
            Math.sqrt((8 * 1.15 * 1.15 + (durationMin - 8) * 0.68 * 0.68) / durationMin),
            0.68,
            0.85
          ).toFixed(2)
        );
        name = `Sprint Neuromusculaire ${reps}x12s · Durabilité post-${preloadKjEstimated} kJ (${formatIcuDuration(durationMin)})`;
        cues = [
          `Durabilité post-${preloadKjEstimated} kJ : sprints alactiques en fin de sortie (recrutement fibres sous fatigue, 85 g/h glucides).`,
          "Récupération complète 4 min Z1 entre chaque sprint, piloter au pic de watts.",
        ];
        lines = [
          "Warmup",
          "- Echauffement 15m ramp 50-70% 90rpm",
          `- Pre-charge aerobie SV1 (~${preloadKjEstimated} kJ accumules, 85 g/h glucides) ${formatIcuDuration(preSv1)} 62-72% 88-92rpm`,
          "",
          "Main set 3x",
          "- Acceleration progressive 10s 120% 105rpm",
          "- Recup 1m50s 55% 85rpm",
          "",
          `Main set ${reps}x`,
          `- ${isTorque ? "Sprint gros braquet couple max (depart 65rpm -> 95rpm)" : "Sprint maximal assis/danseuse"} 12s 160-220% ${isTorque ? "65rpm" : "110rpm"}`,
          "- Recup complete Z1 4m 50% 85rpm",
          "",
          ...(postSv1 > 0
            ? [
                "Main set",
                `- Endurance souple SV1 retour post-sprints ${formatIcuDuration(postSv1)} ${zones.sv1Low}-${zones.sv1High}% 88-92rpm`,
                "",
              ]
            : []),
          "Cooldown",
          `- Retour au calme ${cooldownMin}m ramp 58-45% 85rpm`,
        ];
      } else {
        durationMin = Math.max(45, coreDur);
        name = isTorque
          ? `Sprint Couple Gros Braquet ${reps}x12s`
          : `Sprint Neuromusculaire ${reps}x12s`;
        cues = [
          "Récupération complète 4 min Z1 entre chaque sprint (filière alactique).",
          isTorque
            ? "Départ couple maximal gros braquet 65 rpm -> relance progressive."
            : "Zéro lag cardio pris en compte : piloter au pic de watts & cadence 110+ rpm.",
        ];
        lines = [
          "Warmup",
          "- Echauffement 15m ramp 50-70% 90rpm",
          "",
          "Main set 3x",
          "- Acceleration progressive 10s 120% 105rpm",
          "- Recup 1m50s 55% 85rpm",
          "",
          `Main set ${reps}x`,
          `- ${isTorque ? "Sprint couple gros braquet" : "Sprint maximal assis/danseuse"} 12s 160-220% ${isTorque ? "65rpm" : "110rpm"}`,
          "- Recup complete Z1 4m 50% 85rpm",
          "",
          "Cooldown",
          "- Retour au calme 10m ramp 58-45% 85rpm",
        ];
      }
      break;
    }

    case "LONG_RIDE_FUELING": {
      durationMin = Math.max(75, durationMin);
      const isFatigued = requestedPlacement === "fatigued_kj" && durationMin >= 110;
      const isSteady = effortSignature === "steady_tte";
      const isTorque = effortSignature === "climbing_torque";
      const isSurges = effortSignature === "stochastic_surges";
      const carbsGPerH = clip(Math.round(Number(params.carbsGPerH) || 85), 80, 90);
      const sugarRatio = params.sugarRatio === "2:1" ? "2:1" : "1:0.8";
      const recallReps = durationMin >= 270 ? 4 : durationMin >= 150 ? 3 : 2;
      const mainBlockDur = isSteady ? 30 : recallReps * 15;
      const cooldownMin = isFatigued ? 12 : 10;
      const warmupMin = 15;
      const mainMin = Math.max(25, durationMin - warmupMin - cooldownMin - mainBlockDur);
      const totalHours = durationMin / 60;
      const totalCarbsG = Math.round(carbsGPerH * totalHours);
      const totalHydrationMl = Math.round(600 * totalHours);
      const totalSodiumMg = Math.round(500 * totalHours);
      nutritionProtocol = {
        carbsGPerH,
        totalCarbsG,
        sugarRatio,
        hydrationMlPerH: 600,
        totalHydrationMl,
        sodiumMgPerH: 500,
        totalSodiumMg,
        dietMatrix: "vegetarienne_pesco_sans_gelatine",
      };

      let preLongMin = mainMin;
      let postLongMin = 0;
      if (isFatigued) {
        effectivePlacementMode = "fatigued_kj";
        const split = computeTargetPreloadSplit({
          availableEnduranceMin: mainMin,
          warmupMin,
          ftpW: zones.ftp,
          preloadKjTarget,
        });
        preLongMin = split.preSv1;
        postLongMin = split.postSv1;
        preloadKjEstimated = split.preloadKjEstimated;
      }

      const cadenceRecall = isTorque ? "65rpm" : "85rpm";
      const endBlockLines = isSteady
        ? [
            "Main set",
            `- Fin de sortie Tempo TTE continu sous fatigue (${carbsGPerH} g/h maintenus) 25m 84-88% ${isTorque ? "65rpm" : "88rpm"}`,
            "- Retour Z1 metabolique 5m 60-66% 88rpm",
          ]
        : isSurges
          ? [
              `Main set ${recallReps}x`,
              "- Rappel relance course Z2/Z4 (1m 105% + 4m 82%) 5m 82-105% 92rpm",
              "- Retour Z1 metabolique 10m 62-68% 90rpm",
            ]
          : [
              `Main set ${recallReps}x`,
              `- Rappel ${isTorque ? "couple col 65rpm Z2 bas" : "cadence/couple Z2 bas (toutes les 45-60 min)"} 5m 78-84% ${cadenceRecall}`,
              "- Retour Z1 metabolique 10m 62-68% 90rpm",
            ];

      name = isFatigued
        ? `Sortie Longue ${formatIcuDuration(durationMin)} · Durabilité post-${preloadKjEstimated} kJ (${carbsGPerH} g/h · ${totalCarbsG} g)`
        : `Sortie Longue ${formatIcuDuration(durationMin)} (${carbsGPerH} g/h · ${totalCarbsG} g ${sugarRatio})`;
      cues = [
        `Protocole glucidique ${carbsGPerH} g/h x ${totalHours.toFixed(1)}h = ${totalCarbsG} g glucides totaux Malto:Fructose ${sugarRatio} (zéro gélatine animale).`,
        isFatigued
          ? `Durabilité post-${preloadKjEstimated} kJ : bloc final sous fatigue accumulée, veille dérive ECG TymeWear & hydratation ${totalHydrationMl} ml.`
          : "Protéines post-effort végétariennes/pesco (whey, œufs, tempeh ou poisson).",
      ];
      lines = isFatigued
        ? [
            "Warmup",
            "- Echauffement progressif 15m ramp 50-65% 88rpm",
            `- Pre-charge aerobie SV1 (~${preloadKjEstimated} kJ accumules, ${carbsGPerH} g/h = ${totalCarbsG} g glucides totaux, ${totalHydrationMl} ml + ${totalSodiumMg} mg Na+) ${formatIcuDuration(preLongMin)} 62-72% 90rpm`,
            "",
            ...endBlockLines,
            "",
            ...(postLongMin > 0
              ? [
                  "Main set",
                  `- Endurance souple SV1 retour post-bloc ${formatIcuDuration(postLongMin)} ${zones.sv1Low}-${zones.sv1High}% 88-90rpm`,
                  "",
                ]
              : []),
            "Cooldown",
            `- Retour au calme ${cooldownMin}m ramp 60-45% 85rpm`,
          ]
        : [
            "Warmup",
            "- Echauffement progressif 15m ramp 50-65% 88rpm",
            "",
            "Main set",
            `- Endurance longue (${carbsGPerH} g/h = ${totalCarbsG} g glucides totaux, Malto:Fructose ${sugarRatio}, matrice vegetarienne/pesco sans gelatine, ${totalHydrationMl} ml + ${totalSodiumMg} mg Na+) ${formatIcuDuration(mainMin)} ${zones.sv1Low}-${zones.sv1High}% 90rpm`,
            "",
            ...endBlockLines,
            "",
            "Cooldown",
            `- Retour au calme ${cooldownMin}m ramp 60-45% 85rpm`,
          ];
      break;
    }

    case "KBOX_STRENGTH": {
      const rawInertia = Number(params.kboxInertia);
      const inertia = Number.isFinite(rawInertia) && rawInertia > 0 ? rawInertia : 0.05;
      const reps = clip(Math.round(Number(params.reps) || 3), 2, 4);
      durationMin = Math.max(30, Math.min(60, durationMin || 45));
      coldBathAllowed = false;
      const includeCalf = params.ankleWarning !== true;
      name = `Force Excentrique kBox (${inertia.toFixed(3)} kg.m2)`;
      cues = [
        "Interdiction absolue de bain froid dans les 4h post-séance (signalisation mTORC1).",
        includeCalf
          ? "Contrôle excentrique lent sur KBOX_CALF_ECC."
          : "KBOX_CALF_ECC retiré par garde-fou cheville (WBLT).",
      ];
      const telemetryBlock = JSON.stringify(
        params.telemetryMeta ?? {
          gate: "OPEN",
          inertia,
          strain: 140,
          tut: 270,
          ex: includeCalf
            ? ["KBOX_SQUAT_HARNESS", "KBOX_RDL", "KBOX_CALF_ECC"]
            : ["KBOX_SQUAT_HARNESS", "KBOX_RDL"],
        }
      );
      lines = [
        "Warmup",
        "- Mobilite hanches/chevilles + activation CORE_MCGILL_BIG3 10m",
        "",
        `Main set ${reps}x`,
        `- KBOX_SQUAT_HARNESS (${inertia.toFixed(3)} kg.m2, RIR 2, tempo excentrique controle) 45s`,
        "- Recup complete 3m",
        "",
        "Main set 3x",
        "- KBOX_RDL ou KBOX_SPLIT_SQUAT (unilateral chaine posterieure) 40s",
        "- Recup 2m30s",
        "",
        ...(includeCalf
          ? [
              "Main set 3x",
              "- KBOX_CALF_ECC (soleaire/Achille controle) 45s",
              "- Recup 2m",
              "",
            ]
          : []),
        "Cooldown",
        "- Retour au calme respiratoire nasal 5m",
        "",
        `[TELEMETRY_JSON] ${telemetryBlock}`,
      ];
      break;
    }

    case "ANKLE_THORACIC_MOBILITY": {
      const mode = String(params.mode ?? "FULL").toUpperCase();
      const isExpress = mode === "EXPRESS";
      const isWbltOnly = mode === "WBLT_ONLY";
      sisterApp = isWbltOnly ? "wblt-ankle-pwa" : "reset-t6t7-pwa";
      durationMin = isExpress ? 8 : isWbltOnly ? 12 : 20;
      name = isWbltOnly
        ? "Mobilité Cheville WBLT & Isométrie Soléaire"
        : `Reset T6-T7 (${isExpress ? "EXPRESS 7.5m" : "FULL 20m"}) + WBLT`;
      cues = [
        "Dorsiflexion talocrurale WBLT + décompression costo-vertébrale T6-T7.",
        "Couplage diaphragmatique ZOA 90/90 nasal sans apnée forcée.",
      ];
      lines = isWbltOnly
        ? [
            "Warmup",
            "- Test WBLT bilatéral à froid (wblt-ankle-pwa) 3m",
            "",
            "Main set 4x",
            "- Isometrie soleaire lourd genou 90 degres (ou antalgique 120 deg) 45s",
            "- Recup 45s",
            "",
            "Cooldown",
            "- Mobilisation douce en charge talocrurale 3m",
          ]
        : isExpress
          ? [
              "Warmup",
              "- Auto-evaluation raideur T6-T7 post-velo 1m",
              "",
              "Main set",
              "- Reset T6-T7 Express Cote gauche / anse de seau 3m",
              "- Reset T6-T7 Express Piston diaphragmatique ZOA 90/90 4m",
            ]
          : [
              "Warmup",
              "- Test WBLT a froid + eval raideur T6-T7 3m",
              "",
              "Main set",
              "- Reset T6-T7 Etape 1 Liberation antero-laterale sterno-costale (4s IN / 6s EX) 4m",
              "- Reset T6-T7 Etape 2 Decompression Peanut Ball T6-T7 (5s IN / 6s EX) 4m",
              "- Reset T6-T7 Etape 3 Piston diaphragmatique ZOA 90/90 (4s IN / 3s HOLD / 8s EX) 5m",
              "- Reset T6-T7 Etape 4 Ouverture Anse de Seau (2x 6 reps/cote) 4m",
              "",
              "Cooldown",
              "- Reset T6-T7 Etape 5 Integration autonome (4s IN / 8s EX nasal) 3m",
            ];
      break;
    }

    case "AUTONOMIC_RECOVERY": {
      const hoursSinceStrength = Number(params.hoursSinceStrength);
      coldBathAllowed = !(Number.isFinite(hoursSinceStrength) && hoursSinceStrength < 4);
      const mode = String(params.mode ?? "vagal").toLowerCase();
      sisterApp = mode === "vagal" ? "webbreath" : "webrecovery";
      durationMin = mode === "vagal" ? 12 : 20;
      name = !coldBathAllowed
        ? "Récupération Vagal/NSDR (SANS BAIN FROID <4h kBox)"
        : mode === "hrv_low"
          ? "Récupération HRV Basse (Sans IHHT)"
          : "Régulation Parasympathique WebBreath / WebRecovery";
      cues = [
        !coldBathAllowed
          ? "GARDE-FOU : zéro bain froid dans les 4h après musculation excentrique."
          : "Cohérence vagale 4s IN / 8s EX nasal pur.",
        mode === "hrv_low"
          ? "IHHT suspendu si HRV très basse : privilégier bolster + pressothérapie."
          : "Si IHHT actif : arrêt strict si SpO2 <= 85 %.",
      ];
      lines = [
        "Warmup",
        "- Mesure baseline FC ECG & SpO2 (>= 96%) 2m",
        "",
        "Main set",
        "- WebBreath Vagal Mobility (nasal pur, 4s IN / 0s HOLD / 8s EX) 10m",
        coldBathAllowed
          ? "- WebRecovery NSDR ou KAATSU Cycle 2.0 jambes (<= 8 cycles 30s ON / 5s OFF) 8m"
          : "- WebRecovery NSDR + bolster decompression (Zéro bain froid <4h post-kBox) 8m",
        "",
        "Cooldown",
        "- Controle remplissage capillaire (< 2s) & retour au calme 2m",
      ];
      break;
    }

    case "MENTAL_JITAI": {
      const mode = String(params.mode ?? "pre_comp").toLowerCase();
      sisterApp = mode === "bet" ? "neuro-readiness" : "webmental";
      durationMin = mode === "cns_decomp" ? 12 : mode === "post_fail" ? 6 : 5;
      name =
        mode === "cns_decomp"
          ? "Décompression Corticale NSDR (WebMental)"
          : mode === "focus_lock"
            ? "Verrouillage Attentionnel Quiet Eye"
            : "Amorçage Mental JITAI PETTLEP";
      cues = [
        "Régulation de l'activation autonome et réduction charge préfrontale.",
        "Formuler 1 plan Si-Alors concret avant la séance clé.",
      ];
      lines = [
        "Warmup",
        "- Scan somatique & relachement trapezes 1m",
        "",
        "Main set",
        mode === "cns_decomp"
          ? "- WebMental NSDR Decompression CNS & respiration lente (4s IN / 8s EX) 10m"
          : "- WebMental PETTLEP imagerie 1:1 & plans Si-Alors (4s IN / 5s EX) 3m",
        "",
        "Cooldown",
        "- Verrouillage attentionnel Quiet Eye 1m",
      ];
      break;
    }
  }

  const sisterAppUrl = resolveSisterUrl(sisterApp, sisterAppUrls);
  const finalName =
    category === "NOTE" && !name.startsWith("[PROTOCOLE]")
      ? `[PROTOCOLE] ${name}`
      : name;
  const description = lines.join("\n").trim();

  return {
    archetypeId: meta.id,
    category,
    type: sport,
    name: finalName,
    description,
    durationMin,
    moving_time: durationMin * 60,
    icu_training_load: category === "NOTE" ? 0 : estimateTss(durationMin, estimatedIf),
    estimatedIf,
    sisterApp,
    sisterAppUrl,
    cues,
    nutritionProtocol,
    coldBathAllowed,
    transferApplied: {
      placementMode: effectivePlacementMode,
      preloadKjEstimated,
      effortSignature,
    },
  };
}
