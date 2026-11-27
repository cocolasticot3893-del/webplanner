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
      if (targetDur <= 85) {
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
        // Longue séance clé (90–240+ min) : bloc SST borné + volume aérobie SV1 avant/après
        const reps = clip(Math.round(Number(params.reps) || (targetDur >= 150 ? 4 : 3)), 2, 4);
        const workMin = clip(Math.round(Number(params.workMin) || 15), 10, 20);
        const blockMin = reps * workMin + Math.max(0, reps - 1) * 5;
        const extraSv1 = Math.max(0, targetDur - 25 - blockMin);
        const preSv1 = Math.round(extraSv1 * 0.45);
        const postSv1 = extraSv1 - preSv1;
        durationMin = 25 + blockMin + extraSv1;
        const intensityMin = reps * workMin;
        estimatedIf = Number(
          clip(
            Math.sqrt(
              (intensityMin * 0.88 * 0.88 +
                (durationMin - intensityMin) * 0.68 * 0.68) /
                durationMin
            ),
            0.68,
            0.88
          ).toFixed(2)
        );
        name = `Tempo / SweetSpot ${reps}x${workMin}m + Socle SV1 (${formatIcuDuration(durationMin)})`;
        cues = [
          "Pôle Z2 Seiler (0.55 < DFA a1 <= 0.75) encadré par du volume aérobie SV1 (durabilité).",
          "Surveiller dérive Pa:Hr < 5 % et stabilité Rf/VT TymeWear sur la fin de sortie.",
        ];
        lines = [
          "Warmup",
          "- Echauffement progressif 15m ramp 50-72% 90rpm",
          ...(preSv1 > 0
            ? [`- Endurance aerobie SV1 pre-bloc ${formatIcuDuration(preSv1)} ${zones.sv1Low}-${zones.sv1High}% 88-92rpm`]
            : []),
          "",
          `Main set ${reps}x`,
          `- Tempo/SweetSpot durabilite ${workMin}m 84-92% 88-92rpm`,
          "- Recup active Z1 5m 55-62% 85rpm",
          "",
          ...(postSv1 > 0
            ? [
                "Main set",
                `- Endurance durabilite SV1 post-bloc ${formatIcuDuration(postSv1)} ${zones.sv1Low}-${zones.sv1High}% 88-92rpm`,
                "",
              ]
            : []),
          "Cooldown",
          "- Retour au calme 10m ramp 62-45% 85rpm",
        ];
      }
      break;
    }

    case "THRESHOLD_SV2": {
      const targetDur = durationMin;
      const isRun = sport === "Run";
      if (targetDur <= 85) {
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
        // Longue séance seuil SV2 (90–240+ min) : intensité SV2 bornée <= 45 min + volume SV1
        const reps = clip(Math.round(Number(params.reps) || 3), 2, 4);
        const workMin = clip(Math.round(Number(params.workMin) || (targetDur >= 150 ? 15 : 10)), 8, 15);
        const coreDur = 30 + reps * (workMin + 4);
        const extraSv1 = Math.max(0, targetDur - coreDur);
        const preSv1 = Math.round(extraSv1 * 0.45);
        const postSv1 = extraSv1 - preSv1;
        durationMin = coreDur + extraSv1;
        const intensityMin = reps * workMin;
        estimatedIf = Number(
          clip(
            Math.sqrt(
              (intensityMin * 0.95 * 0.95 +
                (durationMin - intensityMin) * 0.68 * 0.68) /
                durationMin
            ),
            0.68,
            0.90
          ).toFixed(2)
        );
        name = `Seuil SV2 ${reps}x${workMin}m + Durabilité SV1 (${formatIcuDuration(durationMin)})`;
        cues = [
          `Bloc SV2 borné (${intensityMin} min effectives, DFA a1 ~ 0.45-0.55) intégré sur base SV1.`,
          "Réduire la consigne de 5-10 W si hyperventilation précoce VE/VCO2.",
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
              `Main set ${reps}x`,
              `- Seuil SV2 (a1 ~ 0.50) ${workMin}m 96-102% Pace`,
              "- Recup Z1 4m 68% Pace",
              "",
              ...(postSv1 > 0
                ? [
                    "Main set",
                    `- Endurance durabilite SV1 post-seuil ${formatIcuDuration(postSv1)} 74-80% Pace`,
                    "",
                  ]
                : []),
              "Cooldown",
              "- Retour au calme 10m 65% Pace",
            ]
          : [
              "Warmup",
              "- Echauffement 15m ramp 50-75% 90rpm",
              ...(preSv1 > 0
                ? [`- Endurance SV1 pre-seuil ${formatIcuDuration(preSv1)} ${zones.sv1Low}-${zones.sv1High}% 88-92rpm`]
                : []),
              "- Deblocage court 1m 105% 95rpm",
              "- Recup 4m 55% 85rpm",
              "",
              `Main set ${reps}x`,
              `- Seuil SV2 (cible DFA a1 ~ 0.50, veille TymeWear Rf/VT) ${workMin}m ${zones.sv2Low}-${zones.sv2High}% 90rpm`,
              "- Contre-effort Z1 4m 52-58% 85rpm",
              "",
              ...(postSv1 > 0
                ? [
                    "Main set",
                    `- Endurance durabilite SV1 post-seuil ${formatIcuDuration(postSv1)} ${zones.sv1Low}-${zones.sv1High}% 88-92rpm`,
                    "",
                  ]
                : []),
              "Cooldown",
              "- Retour au calme 10m ramp 60-45% 85rpm",
            ];
      }
      break;
    }

    case "VO2MAX_TABATA": {
      const mode = String(params.mode ?? "30_15").toLowerCase();
      const isTabata = mode === "tabata";
      const baseCoreMin = isTabata ? 43 : 47;
      durationMin = Math.max(isTabata ? 35 : 45, durationMin);
      const extraSv1 = durationMin > 65 ? Math.max(0, durationMin - baseCoreMin) : 0;
      const preSv1 = Math.round(extraSv1 * 0.40);
      const postSv1 = extraSv1 - preSv1;

      if (extraSv1 > 0) {
        const redZoneMin = isTabata ? 6 : 8;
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

      if (isTabata) {
        name =
          extraSv1 > 0
            ? `Tabata / VO2max Court + SV1 (${formatIcuDuration(durationMin)})`
            : "Tabata / VO2max Court (tabatapro-pwa)";
        cues = [
          "Efforts < 3 min : piloter exclusivement à la puissance (% FTP) et cadence.",
          extraSv1 > 0
            ? "Volume rouge >SV2 borné (~5m20s effectives), entouré d'endurance SV1 (durabilité)."
            : "Lancer l'automate chrono via tabatapro-pwa.",
        ];
        lines = [
          "Warmup",
          "- Echauffement progressif 15m ramp 50-75% 92rpm",
          ...(preSv1 > 0
            ? [`- Endurance SV1 pre-VO2 ${formatIcuDuration(preSv1)} ${zones.sv1Low}-${zones.sv1High}% 88-92rpm`]
            : []),
          "- Deblocage 2m 95% 95rpm",
          "- Recup 3m 52% 85rpm",
          "",
          "Main set 8x",
          "- Tabata VO2max (puissance/cadence pures) 20s 130-150% 105rpm",
          "- Recup legere 10s 40% 80rpm",
          "",
          "Main set",
          "- Recup inter-bloc 5m 50% 85rpm",
          "",
          "Main set 8x",
          "- Tabata VO2max Bloc 2 20s 130-150% 105rpm",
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
          "- Retour au calme 10m ramp 58-45% 85rpm",
        ];
      } else {
        name =
          extraSv1 > 0
            ? `VO2max Intermittent 30/15 + SV1 (${formatIcuDuration(durationMin)})`
            : "VO2max Intermittent 30/15 (Pôle Z3)";
        cues = [
          "Pôle Z3 Seiler (DFA a1 < 0.50), maintien cadence haute 95-100 rpm.",
          extraSv1 > 0
            ? "Temps en zone rouge >SV2 borné à 8 min effectives, entouré d'endurance SV1."
            : "Surveiller VE/Rf TymeWear sans dérive posturale.",
        ];
        lines = [
          "Warmup",
          "- Echauffement progressif 15m ramp 50-75% 92rpm",
          ...(preSv1 > 0
            ? [`- Endurance SV1 pre-VO2 ${formatIcuDuration(preSv1)} ${zones.sv1Low}-${zones.sv1High}% 88-92rpm`]
            : []),
          "- Mise en action 2m 95% 95rpm",
          "- Recup 3m 52% 85rpm",
          "",
          "Main set 8x",
          "- VO2max 30/15 Bloc 1 30s 115-125% 98rpm",
          "- Recup active 15s 50% 85rpm",
          "",
          "Main set",
          "- Recup inter-bloc 5m 50% 85rpm",
          "",
          "Main set 8x",
          "- VO2max 30/15 Bloc 2 30s 115-125% 98rpm",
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
          "- Retour au calme 10m ramp 58-45% 85rpm",
        ];
      }
      break;
    }

    case "NEURO_SPRINT": {
      const reps = clip(Math.round(Number(params.reps) || 6), 4, 8);
      durationMin = Math.max(45, 25 + reps * 4 + 10);
      name = `Sprint Neuromusculaire ${reps}x12s`;
      cues = [
        "Récupération complète 4 min Z1 entre chaque sprint (filière alactique).",
        "Zéro lag cardio pris en compte : piloter au pic de watts & cadence 110+ rpm.",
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
        "- Sprint maximal assis/danseuse 12s 160-220% 110rpm",
        "- Recup complete Z1 4m 50% 85rpm",
        "",
        "Cooldown",
        "- Retour au calme 10m ramp 58-45% 85rpm",
      ];
      break;
    }

    case "LONG_RIDE_FUELING": {
      durationMin = Math.max(75, durationMin);
      const carbsGPerH = clip(Math.round(Number(params.carbsGPerH) || 85), 80, 90);
      const sugarRatio = params.sugarRatio === "2:1" ? "2:1" : "1:0.8";
      const recallReps = durationMin >= 270 ? 4 : durationMin >= 150 ? 3 : 2;
      const mainMin = Math.max(25, durationMin - 25 - recallReps * 15);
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
      name = `Sortie Longue ${formatIcuDuration(durationMin)} (${carbsGPerH} g/h · ${totalCarbsG} g ${sugarRatio})`;
      cues = [
        `Protocole glucidique ${carbsGPerH} g/h x ${totalHours.toFixed(1)}h = ${totalCarbsG} g glucides totaux Malto:Fructose ${sugarRatio} (zéro gélatine animale).`,
        "Protéines post-effort végétariennes/pesco (whey, œufs, tempeh ou poisson).",
      ];
      lines = [
        "Warmup",
        "- Echauffement progressif 15m ramp 50-65% 88rpm",
        "",
        "Main set",
        `- Endurance longue (${carbsGPerH} g/h = ${totalCarbsG} g glucides totaux, Malto:Fructose ${sugarRatio}, matrice vegetarienne/pesco sans gelatine, ${totalHydrationMl} ml + ${totalSodiumMg} mg Na+) ${formatIcuDuration(mainMin)} ${zones.sv1Low}-${zones.sv1High}% 90rpm`,
        "",
        `Main set ${recallReps}x`,
        "- Rappel cadence/couple Z2 bas (toutes les 45-60 min) 5m 78-84% 85rpm",
        "- Retour Z1 metabolique 10m 62-68% 90rpm",
        "",
        "Cooldown",
        "- Retour au calme 10m ramp 60-45% 85rpm",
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
  };
}
