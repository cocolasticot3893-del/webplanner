import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";

import {
  CLOUD_SYNC_SCHEMA,
  DB_VERSION,
  PROGRESSION_SYSTEM_KEYS,
  STORE_NAMES,
  createPlannerStorage,
  inferInitialProgressionLevelsFromActivities,
} from "../storage.js";
import {
  CLOUD_STATE_EXTERNAL_ID,
  CLOUD_STATE_SENTINEL_DATE,
  pullCloudStateFromIntervals,
  pushCloudStateToIntervals,
  syncIntervalsDatabase,
} from "../intervalsPlannerClient.js";
import { computeWeeklyNutritionPlan } from "../nutritionEngine.js";

function createMockLocalStorage() {
  const map = new Map();
  return {
    getItem(key) {
      return map.has(key) ? map.get(key) : null;
    },
    setItem(key, val) {
      map.set(String(key), String(val));
    },
    removeItem(key) {
      map.delete(String(key));
    },
    clear() {
      map.clear();
    },
  };
}

describe("storage.js v4 — progression_levels, créneaux cognitifs & bundle cloud LWW", () => {
  let prevStorage;
  beforeEach(() => {
    prevStorage = globalThis.localStorage;
    globalThis.localStorage = createMockLocalStorage();
  });
  afterEach(() => {
    globalThis.localStorage = prevStorage;
  });

  it("gère progression_levels (5 filières, bornage 1..10, deltas, inférence 6 sem.) et créneaux cognitifs", async () => {
    assert.equal(DB_VERSION, 4);
    assert.ok(STORE_NAMES.includes("progression_levels"));

    const storage = createPlannerStorage({
      fallbackStorageKey: "TEST_WP_V4_PROG",
    });

    const initialMap = await storage.getProgressionLevelsMap();
    assert.deepEqual(Object.keys(initialMap), PROGRESSION_SYSTEM_KEYS);
    assert.equal(initialMap.sv1_durability.level, 5.0);

    const inferred = inferInitialProgressionLevelsFromActivities(
      [
        { type: "Ride", name: "SV1 Endurance Longue", start_date_local: "2026-11-22T08:00:00", moving_time: 18000, icu_training_load: 240, average_watts: 215 },
        { type: "Ride", name: "Tempo SweetSpot", start_date_local: "2026-11-24T10:00:00", moving_time: 7200, icu_training_load: 140, average_watts: 255 },
        { type: "Ride", name: "SV2 Seuil 3x15", start_date_local: "2026-11-25T10:00:00", moving_time: 5400, icu_training_load: 110, average_watts: 285 },
        { type: "Ride", name: "VO2max 30/15", start_date_local: "2026-11-26T10:00:00", moving_time: 4200, icu_training_load: 95, icu_intensity: 105 },
        { type: "WeightTraining", name: "kBox Excentrique", start_date_local: "2026-11-23T18:00:00", moving_time: 2700, EccentricStrainIndex: 130 },
      ],
      { ftpW: 300 },
      { nowIso: "2026-11-27" }
    );
    for (const key of PROGRESSION_SYSTEM_KEYS) {
      assert.ok(inferred[key] >= 3.0 && inferred[key] <= 8.5);
    }

    await storage.saveProgressionLevelsMap(inferred, "init_6w");
    const afterDelta = await storage.applyProgressionLevelDeltas(
      { sv2_tte: 0.4, vo2max: -10.0, sv1_durability: 10.0 },
      "session_completed"
    );
    assert.equal(afterDelta.vo2max.level, 1.0);
    assert.equal(afterDelta.sv1_durability.level, 10.0);
    assert.ok(afterDelta.sv2_tte.history.length >= 2);

    const avail = await storage.saveAvailabilityTemplate({
      id: "default",
      days: {
        mon: {
          availableMinutes: 60,
          allowedSports: ["Ride"],
          cognitiveLoadSlot: "full_day_deep_work",
          cognitiveHours: 16, // sera borné à 14
        },
        tue: {
          availableMinutes: 90,
          cognitiveLoadSlot: "invalid_slot", // repli "none"
          cognitiveHours: 3.5,
        },
      },
    });
    assert.equal(avail.days.mon.cognitiveLoadSlot, "full_day_deep_work");
    assert.equal(avail.days.mon.cognitiveHours, 14);
    assert.equal(avail.days.tue.cognitiveLoadSlot, "none");
    assert.equal(avail.days.tue.cognitiveHours, 3.5);
  });

  it("exporte et fusionne le bundle cloud webplanner_cloud_v1 en LWW sans aucun secret", async () => {
    let clockMs = Date.parse("2026-11-27T10:00:00Z");
    const storageA = createPlannerStorage({
      fallbackStorageKey: "TEST_WP_CLOUD_A",
      now: () => new Date(clockMs),
    });
    await storageA.saveGoal({
      id: "g_sync_1",
      title: "Objectif local récent",
      horizon: "medium",
      category: "physio",
      priority: "A",
    });
    await storageA.saveTrainingBlueprint(
      {
        id: "bp_sync_1",
        title: "Cadre A",
        engineDirectives: { stimulusPlacement: "mixed", preloadKjTarget: 1900 },
      },
      { createNewVersion: true }
    );

    const bundleA = await storageA.exportCloudSyncBundle();
    assert.equal(bundleA.schema, CLOUD_SYNC_SCHEMA);
    assert.ok(new TextEncoder().encode(JSON.stringify(bundleA)).byteLength < 60 * 1024);
    assert.equal(JSON.stringify(bundleA).includes("API_KEY"), false);

    // Appareil B : objectif plus ancien et objectif plus récent + pollution __proto__
    const storageB = createPlannerStorage({
      fallbackStorageKey: "TEST_WP_CLOUD_B",
      now: () => new Date("2026-11-27T08:00:00Z"),
    });
    await storageB.saveGoal({
      id: "g_sync_1",
      title: "Ancien titre sur B",
      horizon: "medium",
      category: "physio",
      priority: "B",
    });
    await storageB.saveGoal({
      id: "g_local_newer",
      title: "Conservé car plus récent",
      horizon: "short",
      category: "volume",
      priority: "B",
    });

    // Injection d'un bundle distant avec g_local_newer PLUS ANCIEN et g_sync_1 PLUS RÉCENT
    const remotePoisoned = JSON.parse(
      JSON.stringify({
        ...bundleA,
        goals: [
          ...bundleA.goals,
          {
            id: "g_local_newer",
            title: "Ne doit pas écraser",
            horizon: "short",
            category: "volume",
            priority: "C",
            updatedAt: "2026-11-27T06:00:00Z",
          },
        ],
        __proto__: { evil: true },
      })
    );

    const mergeRes = await storageB.mergeCloudSyncBundle(remotePoisoned);
    assert.equal(mergeRes.merged, true);
    assert.equal(({}).evil, undefined);

    const goalsB = await storageB.listGoals();
    assert.equal(
      goalsB.find((g) => g.id === "g_sync_1")?.title,
      "Objectif local récent"
    );
    assert.equal(
      goalsB.find((g) => g.id === "g_local_newer")?.title,
      "Conservé car plus récent"
    );
    assert.equal((await storageB.getActiveTrainingBlueprint())?.title, "Cadre A");
  });
});

describe("intervalsPlannerClient.js — sync multi-appareils zéro-serveur via Intervals.icu (2099-12-31)", () => {
  let prevStorage;
  beforeEach(() => {
    prevStorage = globalThis.localStorage;
    globalThis.localStorage = createMockLocalStorage();
  });
  afterEach(() => {
    globalThis.localStorage = prevStorage;
  });

  it("pousse et tire la note sentinelle 2099-12-31 (LWW Intervals vs Drive) et fusionne dans syncIntervalsDatabase", async () => {
    const storageSrc = createPlannerStorage({
      fallbackStorageKey: "TEST_WP_SYNC_SRC",
      now: () => new Date("2026-11-27T12:00:00Z"),
    });
    await storageSrc.saveGoal({
      id: "g_cloud",
      title: "Étape du Tour 2027",
      horizon: "long",
      category: "event",
      priority: "A",
      targetDate: "2027-07-18",
    });
    const bundle = await storageSrc.exportCloudSyncBundle();

    let storedIntervalsNote = null;
    const mockFetch = async (url, init = {}) => {
      if (url.includes("/events/bulk?upsert=true") && init.method === "POST") {
        const arr = JSON.parse(String(init.body));
        storedIntervalsNote = arr[0];
        return new Response(JSON.stringify([{ id: 9999, ...storedIntervalsNote }]), {
          status: 200,
        });
      }
      if (url.includes("oldest=2099-12-30") && url.includes("newest=2099-12-31")) {
        return new Response(
          JSON.stringify(storedIntervalsNote ? [storedIntervalsNote] : []),
          { status: 200 }
        );
      }
      if (url.endsWith("/athlete/0")) {
        return new Response(JSON.stringify({ id: "i123", ftp: 320, weight: 70 }), {
          status: 200,
        });
      }
      if (url.includes("/wellness")) {
        return new Response(
          JSON.stringify([{ id: "2026-11-27", hrv: 74, ctl: 95, atl: 92 }]),
          { status: 200 }
        );
      }
      if (url.includes("/activities")) {
        return new Response(
          JSON.stringify([
            { id: "act_1", type: "Ride", start_date_local: "2026-11-27T08:00:00", moving_time: 7200, icu_training_load: 110 },
          ]),
          { status: 200 }
        );
      }
      if (url.includes("/events?")) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      return new Response("Not Found", { status: 404 });
    };

    const pushRes = await pushCloudStateToIntervals({
      athleteId: "0",
      apiKey: "secret_key",
      cloudBundle: bundle,
      fetchImpl: mockFetch,
    });
    assert.equal(pushRes.ok, true);
    assert.equal(storedIntervalsNote.external_id, CLOUD_STATE_EXTERNAL_ID);
    assert.equal(storedIntervalsNote.start_date_local, CLOUD_STATE_SENTINEL_DATE);
    assert.equal(storedIntervalsNote.category, "NOTE");

    // Simulation d'un backup Drive encore plus récent
    const newerDriveBundle = {
      ...bundle,
      updatedAt: "2026-11-27T14:00:00Z",
      goals: [
        ...bundle.goals,
        {
          id: "g_drive_newer",
          title: "Objectif depuis Drive plus récent",
          horizon: "short",
          category: "volume",
          priority: "B",
          updatedAt: "2026-11-27T14:00:00Z",
        },
      ],
    };

    const mockDrive = {
      pullJsonSnapshotFromDrive: async () => ({
        ok: true,
        found: true,
        data: newerDriveBundle,
      }),
    };

    const pulled = await pullCloudStateFromIntervals({
      athleteId: "0",
      apiKey: "secret_key",
      driveSyncInstance: mockDrive,
      driveWebhookUrl: "https://script.google.com/macros/s/abc/exec",
      fetchImpl: mockFetch,
    });
    assert.equal(pulled.found, true);
    assert.equal(pulled.source, "drive");
    assert.equal(pulled.bundle.goals.length, 2);

    // Nouveau téléphone vide qui exécute syncIntervalsDatabase => fusion automatique depuis Intervals 2099-12-31
    const phoneStorage = createPlannerStorage({
      fallbackStorageKey: "TEST_WP_PHONE_SYNC",
    });
    const syncRes = await syncIntervalsDatabase({
      athleteId: "0",
      apiKey: "secret_key",
      todayIso: "2026-11-27",
      storageApi: phoneStorage,
      fetchImpl: mockFetch,
    });
    assert.equal(syncRes.cloudSync.ok, true);
    assert.equal(syncRes.cloudSync.found, true);
    assert.equal((await phoneStorage.listGoals()).length, 1);
    assert.equal((await phoneStorage.listGoals())[0].title, "Étape du Tour 2027");
  });
});

describe("nutritionEngine.js — Fuel for the Work Required 24h Pesco-Végétarien", () => {
  it("recalcule les macros sur le réel (séance manquée vs sortie 5h), applique le bonus veille J+1, kBox, thermique et reste 100% pesco-végétarien", () => {
    const weeklyDraft = {
      weekKey: "2026-W48", // 2026-11-23 (Lun) .. 2026-11-29 (Dim)
      sessions: [
        { date: "2026-11-23", category: "WORKOUT", type: "WeightTraining", archetypeId: "KBOX_STRENGTH", name: "Force kBox", durationMin: 45, estimatedIf: 0.72, intensityTier: 2 },
        { date: "2026-11-24", category: "WORKOUT", type: "Ride", archetypeId: "THRESHOLD_SV2", name: "Seuil SV2", durationMin: 90, estimatedIf: 0.86, intensityTier: 3 },
        { date: "2026-11-25", category: "WORKOUT", type: "Ride", archetypeId: "ENDURANCE_SV1", name: "SV1 Souple", durationMin: 60, estimatedIf: 0.66, intensityTier: 1 },
        { date: "2026-11-26", category: "WORKOUT", type: "Ride", archetypeId: "HEAT_ACCLIMATION_CORE", name: "Thermique CORE 38.5", durationMin: 60, estimatedIf: 0.68, intensityTier: 1 },
        { date: "2026-11-27", category: "WORKOUT", type: "Ride", archetypeId: "ENDURANCE_SV1", name: "Déblocage veille 5h", durationMin: 60, estimatedIf: 0.68, intensityTier: 1 },
        { date: "2026-11-28", category: "WORKOUT", type: "Ride", archetypeId: "LONG_RIDE_FUELING", name: "Sortie Longue 5h", durationMin: 300, estimatedIf: 0.73, intensityTier: 2 },
        { date: "2026-11-29", category: "NOTE", type: "Note", name: "Repos", durationMin: 0 },
      ],
    };

    // Mardi 2026-11-24 a été MANQUÉ (aucune activité loguée avant todayIso = 2026-11-26)
    const completedActivities = [
      { id: "c_mon", type: "WeightTraining", name: "Force kBox", start_date_local: "2026-11-23T18:00:00", moving_time: 2700, icu_training_load: 50 },
      { id: "c_wed", type: "Ride", name: "SV1 Souple", start_date_local: "2026-11-25T12:00:00", moving_time: 3600, average_watts: 205 },
    ];

    const plan = computeWeeklyNutritionPlan({
      weeklyDraft,
      completedActivities,
      athleteProfile: { weightKg: 70, ftpW: 300 },
      todayIso: "2026-11-26",
    });

    assert.equal(plan.days.length, 7);
    assert.equal(plan.dietProfile, "pesco_vegetarian");

    const mon = plan.days[0];
    const tueMissed = plan.days[1];
    const thuHeat = plan.days[3];
    const friPreload = plan.days[4];
    const satLong5h = plan.days[5];

    // kBox => majoration protéine (>= 2.1 g/kg)
    assert.equal(mon.source, "actual");
    assert.ok(mon.proteinPerKg >= 2.1);

    // Mardi manqué => recalcul immédiat en RECOVERY_METABOLIC (3.5..4.5 g/kg)
    assert.equal(tueMissed.source, "actual_missed");
    assert.equal(tueMissed.workKj, 0);
    assert.equal(tueMissed.tierId, "RECOVERY_METABOLIC");
    assert.ok(tueMissed.carbsPerKg >= 3.5 && tueMissed.carbsPerKg <= 4.5);

    // Jeudi thermique => majoration eau/sodium vs mercredi même durée (60 min)
    const wed = plan.days[2];
    assert.ok(thuHeat.waterLiters > wed.waterLiters);
    assert.ok(thuHeat.sodiumMg > wed.sodiumMg);

    // Vendredi veille de sortie 5h => bonus pré-charge glycogénique J+1
    assert.equal(friPreload.nextDayPreloadBonus, true);
    assert.ok(friPreload.carbsPerKg >= 6.0);

    // Samedi sortie longue 5h => HIGH_CARB_LOAD (8.0..10.5 g/kg)
    assert.equal(satLong5h.tierId, "HIGH_CARB_LOAD");
    assert.ok(satLong5h.workKj >= 2200);
    assert.ok(satLong5h.carbsPerKg >= 8.0 && satLong5h.carbsPerKg <= 10.5);

    // Zéro viande terrestre ni gélatine animale dans toute la semaine
    const forbiddenMeatRegex = /\b(b[oœ]uf|poulet|porc|dinde|lard|jambon|viande|g[eé]latine\s+animale|steak)\b/i;
    for (const day of plan.days) {
      const fullMealText = [
        day.mealTiming.preWorkout,
        day.mealTiming.intraWorkout,
        day.mealTiming.postWorkout60m,
        ...day.mealTiming.dailyPlatesPescoVeg,
      ].join(" ");
      assert.equal(
        forbiddenMeatRegex.test(fullMealText),
        false,
        `Terme non pesco-végétarien détecté : ${fullMealText}`
      );
    }
  });

  it("calcule un TDEE physiologiquement borné (OFF 2000-2600 kcal, 3000 kJ 4800-5800 kcal) sans double comptage", () => {
    const plan = computeWeeklyNutritionPlan({
      weekKey: "2026-W49",
      todayIso: "2026-12-01",
      athleteProfile: { weightKg: 70, ftpW: 280 },
      weeklyDraft: {
        sessions: [
          // Lundi OFF (0 kJ)
          // Mardi prévu ET réalisé (3000 kJ) -> ne doit pas être compté deux fois
          {
            date: "2026-12-01",
            type: "Ride",
            durationMin: 200,
            estimatedIf: 0.89,
            intensityTier: 2,
          },
        ],
      },
      completedActivities: [
        {
          start_date_local: "2026-12-01T08:00:00",
          type: "Ride",
          moving_time: 12000,
          icu_joules: 3000000,
          icu_training_load: 154,
        },
      ],
    });

    const monOff = plan.days[0];
    const tue3000 = plan.days[1];

    assert.equal(monOff.workKj, 0);
    assert.ok(
      monOff.tdeeKcal >= 2000 && monOff.tdeeKcal <= 2600,
      `TDEE OFF hors bornes: ${monOff.tdeeKcal}`
    );

    assert.equal(tue3000.workKj, 3000);
    assert.ok(
      tue3000.tdeeKcal >= 4800 && tue3000.tdeeKcal <= 5800,
      `TDEE 3000 kJ hors bornes: ${tue3000.tdeeKcal}`
    );
    assert.ok(tue3000.tdeeKcal < 6200);
    assert.equal(
      tue3000.targetIntakeKcal,
      Math.round(tue3000.carbsG * 4 + tue3000.proteinG * 4 + tue3000.fatG * 9)
    );
  });

  it("calcule un workKj réaliste (2000-3400 kJ) et un tdeeKcal cohérent (4300-5700 kcal) pour 200 min / 154 TSS", () => {
    const plan = computeWeeklyNutritionPlan({
      weekKey: "2026-W49",
      todayIso: "2026-12-01",
      athleteProfile: { weightKg: 70, ftpW: 320 },
      completedActivities: [
        {
          start_date_local: "2026-12-01T08:00:00",
          type: "Ride",
          moving_time: 12000, // 200 min
          icu_training_load: 154,
        },
      ],
    });
    const tue = plan.days[1];
    assert.ok(tue.workKj >= 2000 && tue.workKj <= 3400, `workKj hors bornes: ${tue.workKj}`);
    assert.ok(tue.tdeeKcal >= 4300 && tue.tdeeKcal <= 5700, `tdeeKcal hors bornes: ${tue.tdeeKcal}`);
  });

  it("déduplique les doublons multi-capteurs (Garmin + Zwift) le même jour pour éviter un TDEE ~6974 kcal", () => {
    const plan = computeWeeklyNutritionPlan({
      weekKey: "2026-W48",
      todayIso: "2026-11-28",
      athleteProfile: { weightKg: 70, ftpW: 300 },
      completedActivities: [
        {
          id: "garmin_1",
          start_date_local: "2026-11-28T09:00:00",
          type: "Ride",
          moving_time: 12000,
          icu_joules: 2339000,
          icu_training_load: 154,
        },
        {
          id: "zwift_1",
          start_date_local: "2026-11-28T09:02:00",
          type: "VirtualRide",
          moving_time: 12060,
          icu_joules: 2339000,
          icu_training_load: 154,
        },
      ],
    });
    const sat = plan.days.find((d) => d.date === "2026-11-28");
    assert.ok(sat);
    assert.equal(sat.workKj, 2339);
    assert.ok(sat.tdeeKcal < 5000, `TDEE doublé inattendu: ${sat.tdeeKcal}`);
  });

  it("calcule un TDEE < 6000 kcal pour 2026-11-29 (281 min / 204 TSS) à 70 kg même avec FTP élevée (388 W)", () => {
    const plan = computeWeeklyNutritionPlan({
      weeklyDraft: {
        weekKey: "2026-W48",
        sessions: [
          {
            date: "2026-11-29",
            category: "WORKOUT",
            type: "Ride",
            archetypeId: "LONG_RIDE_FUELING",
            name: "Sortie Longue 281 min",
            durationMin: 281,
            icu_training_load: 204,
            estimatedIf: 0.71,
            intensityTier: 2,
          },
        ],
      },
      completedActivities: [],
      athleteProfile: { weightKg: 70, ftpW: 388 },
      todayIso: "2026-11-29",
    });
    const sun = plan.days.find((d) => d.date === "2026-11-29");
    assert.ok(sun);
    assert.ok(sun.workKj < 4100, `workKj trop élevé: ${sun.workKj}`);
    assert.ok(sun.tdeeKcal < 6000, `tdeeKcal attendu < 6000, reçu: ${sun.tdeeKcal}`);
  });
});
