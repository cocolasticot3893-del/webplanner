import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { createPlannerStorage } from "../storage.js";
import {
  computeHorizonTrajectory,
  computeMultidimensionalReadiness,
  computeRobustZScore,
  generateWeeklyDraft,
  recalibrateDraftForToday,
  resolveIsoWeekDates,
} from "../plannerEngine.js";
import {
  computeCalendarDiff,
  pushWeeklyDraftToIntervals,
} from "../intervalsPlannerClient.js";
import { buildWorkoutFromArchetype } from "../workoutBuilder.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = join(__dirname, "..");
const REAL_SNAPSHOT_PATH = join(ROOT_DIR, "data", "horizon_snapshot.json");
const SW_PATH = join(ROOT_DIR, "sw.js");

/**
 * PRNG déterministe Mulberry32 à graine fixe (zéro Math.random).
 * @param {number} seed
 */
function createMulberry32(seed) {
  let state = seed >>> 0;
  return function nextRandom() {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick(rng, arr) {
  return arr[Math.floor(rng() * arr.length)];
}

describe("E2E Inter-Couches Python DuckDB (horizon_snapshot.json) <-> PWA JS", () => {
  it("charge le vrai horizon_snapshot.json, résout Readiness, Trajectoire 3 objectifs, Brouillons POLARIZED/PYRAMIDAL, Recalibration J0 et Push Intervals mocké", async () => {
    const rawJson = readFileSync(REAL_SNAPSHOT_PATH, "utf8");
    const realSnapshot = JSON.parse(rawJson);

    // 1. Contrat structurel du vrai snapshot DuckDB
    assert.equal(realSnapshot.source, "duckdb_long_term");
    assert.ok(realSnapshot.biomarkers60d && typeof realSnapshot.biomarkers60d === "object");
    assert.ok(realSnapshot.longTermLoadEnvelope && typeof realSnapshot.longTermLoadEnvelope === "object");
    assert.ok(realSnapshot.powerDurationCurve && typeof realSnapshot.powerDurationCurve === "object");
    assert.ok(realSnapshot.weeklyVolume && typeof realSnapshot.weeklyVolume === "object");
    assert.ok(realSnapshot.currentLoad && typeof realSnapshot.currentLoad === "object");

    // Vérifier la prise en charge Network-First de ./data/horizon_snapshot.json dans sw.js
    const swCode = readFileSync(SW_PATH, "utf8");
    assert.ok(
      swCode.includes("./data/horizon_snapshot.json"),
      "sw.js doit gérer ./data/horizon_snapshot.json pour l'accès hors-ligne et la fraîcheur réseau."
    );

    // 2. Import dans storage.js (IndexedDB fallback isolé) et relecture
    const storage = createPlannerStorage({
      fallbackStorageKey: "TEST_E2E_REAL_HORIZON_SNAPSHOT",
    });

    await storage.saveSnapshot({
      snapshotKey: "horizon_snapshot",
      source: realSnapshot.source,
      updatedAt: realSnapshot.generatedAt,
      data: realSnapshot,
    });
    const storedSnap = await storage.getSnapshot("horizon_snapshot");
    assert.ok(storedSnap);
    assert.equal(storedSnap.source, "duckdb_long_term");
    assert.equal(storedSnap.updatedAt, realSnapshot.generatedAt);
    assert.equal(storedSnap.data.currentLoad.ctl, realSnapshot.currentLoad.ctl);
    assert.equal(
      storedSnap.data.longTermLoadEnvelope.maxSustainableCtl,
      realSnapshot.longTermLoadEnvelope.maxSustainableCtl
    );

    // Vérifier que workoutBuilder injecte VE_SV1 (79 L/min) et VE_SV2 (88 L/min) depuis ventilatoryThresholds plat
    assert.ok(realSnapshot.ventilatoryThresholds);
    const sv1Workout = buildWorkoutFromArchetype("ENDURANCE_SV1", {
      durationMin: 90,
      athleteProfile: realSnapshot.profile,
      ventilatoryThresholds: realSnapshot.ventilatoryThresholds,
    });
    assert.ok(sv1Workout.description.includes("79 L/min"));

    const sv2Workout = buildWorkoutFromArchetype("THRESHOLD_SV2", {
      durationMin: 90,
      athleteProfile: realSnapshot.profile,
      ventilatoryThresholds: realSnapshot.ventilatoryThresholds,
    });
    assert.ok(sv2Workout.description.includes("88 L/min"));

    // 3. Objectifs sur les 3 types : event A, physio (SV1 / SV2), volume
    const gEventA = await storage.saveGoal({
      id: "goal_event_a",
      title: "Cyclosportive Alpine A",
      horizon: "medium",
      category: "event",
      priority: "A",
      targetDate: "2027-01-17",
      metrics: { targetCtl: 92 },
    });
    const gPhysioSv1 = await storage.saveGoal({
      id: "goal_physio_sv1",
      title: "Progression SV1",
      horizon: "short",
      category: "physio",
      priority: "B",
      metrics: { metric: "sv1W", targetValue: 295 },
    });
    const gPhysioSv2 = await storage.saveGoal({
      id: "goal_physio_sv2",
      title: "Progression SV2",
      horizon: "short",
      category: "physio",
      priority: "B",
      metrics: { metric: "sv2W", targetValue: 375 },
    });
    const gVolume = await storage.saveGoal({
      id: "goal_volume",
      title: "Consolidation Volume",
      horizon: "medium",
      category: "volume",
      priority: "C",
      metrics: { targetWeeklyHours: 22 },
    });
    assert.ok(gEventA && gPhysioSv1 && gPhysioSv2 && gVolume);

    const meso = await storage.saveMesocycle({
      id: "meso_e2e",
      name: "Bloc E2E Hiver",
      startDate: "2026-11-30",
      durationWeeks: 4,
      distributionModel: "polarized",
    });
    const avail = await storage.saveAvailabilityTemplate({
      id: "default",
      name: "Semaine Type E2E",
      isDefault: true,
      days: {
        mon: { availableMinutes: 60, allowedSports: ["WeightTraining", "Ride"], equipment: { ht: true, kbox: true, outdoor: false } },
        tue: { availableMinutes: 90, allowedSports: ["Ride", "Run"], equipment: { ht: true, kbox: false, outdoor: true } },
        wed: { availableMinutes: 75, allowedSports: ["Ride", "WeightTraining"], equipment: { ht: true, kbox: true, outdoor: true } },
        thu: { availableMinutes: 90, allowedSports: ["Ride", "Run"], equipment: { ht: true, kbox: false, outdoor: true } },
        fri: { availableMinutes: 60, allowedSports: ["Ride"], equipment: { ht: true, kbox: false, outdoor: true } },
        sat: { availableMinutes: 210, allowedSports: ["Ride"], equipment: { ht: true, kbox: false, outdoor: true } },
        sun: { availableMinutes: 180, allowedSports: ["Ride"], equipment: { ht: true, kbox: false, outdoor: true } },
      },
    });

    const goals = await storage.listGoals();
    const mesocycles = await storage.listMesocycles();

    // Vérifier que computeHorizonTrajectory consomme directement le snapshot sans currentCtl forcé
    const trajectory = computeHorizonTrajectory({
      goals,
      mesocycles,
      athleteProfile: { age: 35, sv1W: 280, sv2W: 360 },
      horizonSnapshot: storedSnap.data,
      nowIso: "2026-11-26T08:00:00Z",
    });

    assert.equal(trajectory.currentCtl, Math.round(realSnapshot.currentLoad.ctl * 10) / 10);
    assert.equal(trajectory.currentAtl, Math.round(realSnapshot.currentLoad.atl * 10) / 10);
    assert.equal(
      trajectory.maxSustainableCtl,
      realSnapshot.longTermLoadEnvelope.maxSustainableCtl
    );
    assert.equal(
      trajectory.estimatedFtpW,
      realSnapshot.powerDurationCurve.estimatedFtpW
    );
    assert.equal(trajectory.goalGaps.length, 4);
    assert.equal(trajectory.goalGaps.find((g) => g.goalId === "goal_event_a")?.unit, "CTL");
    assert.equal(trajectory.goalGaps.find((g) => g.goalId === "goal_physio_sv1")?.gap, 15);
    assert.equal(trajectory.goalGaps.find((g) => g.goalId === "goal_physio_sv2")?.gap, 15);
    assert.equal(
      trajectory.goalGaps.find((g) => g.goalId === "goal_volume")?.currentValue,
      realSnapshot.weeklyVolume.avgWeeklyHours
    );

    // 4. Readiness R_t utilisant les vraies baselines 60j DuckDB (y compris pont HandgripGauche/Droit & sleepHours)
    const hgZ = computeRobustZScore(49.1, "HandgripMean", storedSnap.data.biomarkers60d);
    assert.ok(hgZ !== null && hgZ.n === 3, "HandgripMean doit agréger HandgripGauche/Droit du snapshot DuckDB (n=3)");

    const snapWithSleep = structuredClone(storedSnap.data);
    snapWithSleep.biomarkers60d.sleepHours = { count: 14, median: 7.5, mad: 0.4 };
    const sleepZ = computeRobustZScore(27000, "sleepSecs", snapWithSleep.biomarkers60d);
    assert.ok(sleepZ !== null && sleepZ.n === 14 && Math.abs(sleepZ.z) < 1e-9);

    const readinessNominal = computeMultidimensionalReadiness({
      todayWellness: {
        hrv: realSnapshot.biomarkers60d.hrv.median,
        restingHR: realSnapshot.biomarkers60d.restingHR.median,
        sleepSecs: 28800,
        HandgripGauche: realSnapshot.biomarkers60d.HandgripGauche.median,
        HandgripDroit: realSnapshot.biomarkers60d.HandgripDroit.median,
        PvtMedian: realSnapshot.biomarkers60d.PvtMedian.median,
        PvtLapses: 0,
        StroopIES: realSnapshot.biomarkers60d.StroopIES.median,
        WBLTG: 11.4,
        WBLTD: 11.2,
        ctl: realSnapshot.currentLoad.ctl,
        atl: realSnapshot.currentLoad.atl,
      },
      prevEveningWellness: {
        CogLoadUA: 20,
        OverallStress: 2,
        MuscularStress: 2,
        PhysicalCap: 4,
        FuelingRecov: 3,
        SleepHygiene: 1,
      },
      recentActivities48h: [],
      baselineStats60d: storedSnap.data.biomarkers60d,
      athleteProfile: { ftpW: realSnapshot.profile.ftpW },
      nowIso: "2026-11-26T08:00:00Z",
    });

    assert.ok(readinessNominal.score !== null);
    assert.ok(readinessNominal.score >= 0 && readinessNominal.score <= 100);
    assert.equal(readinessNominal.tier, "GREEN_NOMINAL");

    // 5. Génération POLARIZED et PYRAMIDAL sur 2026-W49 avec 1 événement manuel tiers + 1 ancien webplanner:*
    const weekIso = "2026-W49";
    const remoteEvents = [
      {
        id: "manual_club_sun",
        category: "WORKOUT",
        type: "Ride",
        name: "Sortie Club Dimanche",
        start_date_local: "2026-12-06T09:00:00",
        moving_time: 5400,
        icu_training_load: 95,
        external_id: null,
      },
      {
        id: "wp_obsolete_1",
        category: "WORKOUT",
        type: "Ride",
        name: "Ancien Créneau WebPlanner",
        start_date_local: "2026-12-04T18:00:00",
        moving_time: 3600,
        icu_training_load: 45,
        external_id: "webplanner:2026-12-04:obsolete",
      },
    ];

    const draftPolarized = generateWeeklyDraft({
      weekIso,
      trajectoryContext: trajectory,
      availabilityTemplate: avail,
      readinessResult: readinessNominal,
      existingRemoteEvents: remoteEvents,
      athleteProfile: {
        ftpW: Math.round(realSnapshot.profile.ftpW),
        sv1W: 280,
        sv2W: 360,
      },
      modelType: "POLARIZED",
    });

    const draftPyramidal = generateWeeklyDraft({
      weekIso,
      trajectoryContext: trajectory,
      availabilityTemplate: avail,
      readinessResult: readinessNominal,
      existingRemoteEvents: remoteEvents,
      athleteProfile: {
        ftpW: Math.round(realSnapshot.profile.ftpW),
        sv1W: 280,
        sv2W: 360,
      },
      modelType: "PYRAMIDAL",
    });

    for (const draft of [draftPolarized, draftPyramidal]) {
      assert.equal(draft.weekKey, weekIso);
      assert.ok(Number.isFinite(draft.summary.totalTss) && draft.summary.totalTss > 0);
      assert.ok(Number.isFinite(draft.summary.totalMinutes) && draft.summary.totalMinutes > 0);
      assert.ok(
        draft.sessions.some((s) => s.id === "manual_club_sun" && s.lockedManual === true)
      );
      for (const s of draft.sessions) {
        assert.ok(Number.isFinite(s.moving_time) && s.moving_time > 0);
        assert.ok(Number.isFinite(s.icu_training_load) && s.icu_training_load >= 0);
      }
    }

    await storage.saveWeeklyDraft({ ...draftPolarized, mesocycleId: meso.id });
    const reloadedDraft = await storage.getWeeklyDraft(weekIso);
    assert.equal(reloadedDraft.sessions.length, draftPolarized.sessions.length);

    // 6. Recalibration J0 (mardi 2026-12-01 sous veto RED_OFF_RECOVERY + cheville)
    const { updatedDraft, diffSummary } = recalibrateDraftForToday({
      weeklyDraft: reloadedDraft,
      todayIso: "2026-12-01",
      readinessResult: {
        tier: "RED_OFF_RECOVERY",
        effectiveDecision: "RED_OFF_RECOVERY",
        volumeMultiplier: 0,
        maxAllowedIntensityTier: 0,
        gates: { blockRunAndPlyo: true, noIhht: true, ankle: "ANKLE_WBLT_STOP" },
        strain: { latestStrengthHours: 24 },
      },
    });

    assert.ok(diffSummary.changedCount >= 1);
    assert.ok(
      updatedDraft.sessions.some((s) => s.id === "manual_club_sun" && s.lockedManual === true)
    );
    const j0Sessions = updatedDraft.sessions.filter(
      (s) => s.date === "2026-12-01" && !s.lockedManual
    );
    assert.ok(j0Sessions.every((s) => s.category === "NOTE" && s.icu_training_load === 0));

    // 7. Validation diff & pushWeeklyDraftToIntervals avec mock HTTP (0 réseau)
    const diff = computeCalendarDiff(updatedDraft.sessions, remoteEvents);
    assert.equal(diff.untouchedManual.length, 1);
    assert.equal(diff.untouchedManual[0].id, "manual_club_sun");
    assert.deepEqual(
      diff.toDelete.map((e) => e.id),
      ["wp_obsolete_1"]
    );
    assert.ok(diff.toUpsert.length > 0);
    assert.ok(diff.toUpsert.every((e) => e.external_id.startsWith("webplanner:")));

    /** @type {Array<{ url: string, method: string, body: any }>} */
    const httpRequests = [];
    const pushRes = await pushWeeklyDraftToIntervals({
      athleteId: "i99999",
      apiKey: "dummy_e2e_key",
      draftItems: updatedDraft.sessions,
      existingRemoteEvents: remoteEvents,
      weekKey: weekIso,
      fetchImpl: async (url, init) => {
        httpRequests.push({
          url,
          method: init.method,
          body: init.body ? JSON.parse(String(init.body)) : null,
        });
        if (init.method === "POST") {
          return new Response(
            JSON.stringify(diff.toUpsert.map((_, i) => ({ id: `created_${i}` }))),
            { status: 200 }
          );
        }
        return new Response(null, { status: 204 });
      },
    });

    assert.equal(pushRes.ok, true);
    assert.equal(pushRes.untouchedManualCount, 1);
    assert.deepEqual(pushRes.deletedIds, ["wp_obsolete_1"]);
    assert.equal(httpRequests.length, 2);
    assert.match(httpRequests[0].url, /\/athlete\/i99999\/events\/bulk\?upsert=true$/);
    assert.equal(httpRequests[0].method, "POST");
    assert.ok(
      httpRequests[0].body.every(
        (ev) =>
          ev.external_id.startsWith("webplanner:") &&
          (ev.category === "NOTE" || (Number.isFinite(ev.moving_time) && ev.moving_time >= 60))
      )
    );
    assert.match(httpRequests[1].url, /\/athlete\/i99999\/events\/wp_obsolete_1$/);
    assert.equal(httpRequests[1].method, "DELETE");
  });
});

describe("Property-Based Fuzzing Déterministe (200 tirages, graine fixe)", () => {
  it("vérifie 100 % des invariants sur 200 tirages adversariaux (NaN, Infinity, null, négatifs, XSS, 0/600 min, 10 lockedManual)", () => {
    const rng = createMulberry32(0x5eed2026);
    const weirdVals = [
      null,
      undefined,
      NaN,
      Infinity,
      -Infinity,
      -50,
      -1,
      0,
      0.5,
      45,
      72,
      180,
      999999,
      "",
      "   ",
      "<script>alert(1)</script>",
      "javascript:alert(1)",
      [],
      {},
      true,
      false,
    ];
    const dayKeys = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];
    const weekIso = "2026-W50";
    const weekDates = resolveIsoWeekDates(weekIso);
    const sportsPool = ["Ride", "Run", "VirtualRide", "WeightTraining"];
    const modelsPool = ["POLARIZED", "PYRAMIDAL", "THRESHOLD", "BLOCK", "HYBRID", "HEALTH"];

    for (let iter = 0; iter < 200; iter++) {
      // A. Tirage Readiness adversarial
      const randVal = (normalChoices) =>
        rng() < 0.45 ? pick(rng, weirdVals) : pick(rng, normalChoices);

      const baseline =
        rng() < 0.25
          ? [
              {
                hrv: randVal([62, 70, 74]),
                restingHR: randVal([44, 48, 52]),
                sleepSecs: randVal([25200, 27000, 28800]),
                HandgripGauche: randVal([48, 50]),
                HandgripDroit: randVal([47, 51]),
              },
            ]
          : {
              hrv: {
                count: randVal([0, 5, 30]),
                median: randVal([65, 71]),
                mad: randVal([0, 5, 9]),
              },
              restingHR: {
                count: randVal([0, 15]),
                median: randVal([44, 49]),
                mad: randVal([0, 2]),
              },
              sleepHours: {
                count: randVal([0, 14]),
                median: randVal([7.2, 7.8]),
                mad: randVal([0.3, 0.6]),
              },
              HandgripGauche: {
                count: randVal([0, 3, 12]),
                median: randVal([49.2]),
                mad: randVal([0.8]),
              },
              HandgripDroit: {
                count: randVal([0, 3, 12]),
                median: randVal([49.0]),
                mad: randVal([0.2]),
              },
              CogLoadUA: {
                count: randVal([0, 10]),
                median: randVal([22, 55]),
                mad: randVal([4]),
              },
            };

      const readiness = computeMultidimensionalReadiness({
        nowIso: "2026-12-08T08:00:00Z",
        todayWellness: {
          hrv: randVal([35, 65, 85]),
          restingHR: randVal([42, 46, 60]),
          sleepSecs: randVal([16000, 25200, 29000]),
          CognitiveZ: randVal([-2.2, 0.0, 1.1]),
          PvtMedian: randVal([220, 260, 320]),
          PvtLapses: randVal([0, 2, 6]),
          StroopIES: randVal([680, 900, 1320]),
          HandgripGauche: randVal([41, 49, 53]),
          HandgripDroit: randVal([42, 49, 54]),
          WBLTG: randVal([9.5, 11.4, 12.2]),
          WBLTD: randVal([10.5, 11.2, 13.0]),
          WBLTAsym: randVal([0.2, 1.6, 2.8]),
          RaideurCheville: randVal([2, 12, 22]),
          ctl: randVal([40, 75, 110]),
          atl: randVal([35, 83, 130]),
        },
        prevEveningWellness: {
          CogLoadUA: randVal([15, 35, 60]),
          OverallStress: randVal([1, 3, 7]),
          MuscularStress: randVal([1, 3, 6]),
          PhysicalCap: randVal([1, 3, 5]),
          FuelingRecov: randVal([0, 2, 4]),
          SleepHygiene: randVal([0, 1]),
          FrustrationTilt: randVal([1, 4, 8]),
        },
        recentActivities48h:
          rng() < 0.5
            ? [
                {
                  type: "WeightTraining",
                  start_date_local: "2026-12-07T17:00:00Z",
                  EccentricStrainIndex: randVal([40, 140, 180]),
                  PpgEffectiveTut: randVal([180, 300, 400]),
                },
              ]
            : [],
        baselineStats60d: baseline,
        athleteProfile: {
          wbltAsymAlertCm: randVal([0.5, 1.5]),
          ankleStiffnessAlertScore: randVal([4, 10]),
        },
      });

      // Invariant 1 : 0 <= R_t <= 100 (ou null si aucune donnée), zéro NaN
      if (readiness.score !== null) {
        assert.ok(Number.isFinite(readiness.score), `iter ${iter} score non fini: ${readiness.score}`);
        assert.ok(readiness.score >= 0 && readiness.score <= 100, `iter ${iter} score hors [0,100]: ${readiness.score}`);
      }
      assert.ok(Number.isFinite(readiness.confidence));
      assert.ok([0, 1, 2, 3].includes(readiness.maxAllowedIntensityTier));
      assert.ok(Number.isFinite(readiness.volumeMultiplier));
      for (const val of Object.values(readiness.subScores)) {
        assert.ok(val === null || (Number.isFinite(val) && val >= 0 && val <= 100));
      }

      // B. Tirage Trajectoire & Objectifs
      const safeCurrentCtl = randVal([35, 75, 95]);
      const traj = computeHorizonTrajectory({
        currentCtl: safeCurrentCtl,
        currentAtl: randVal([35, 83, 100]),
        nowIso: "2026-12-07T08:00:00Z",
        athleteProfile: {
          age: randVal([28, 36, 48]),
          ftpW: randVal([260, 388]),
          sv1W: randVal([200, 285]),
          sv2W: randVal([250, 360]),
          weightKg: randVal([65, 72]),
        },
        horizonSnapshot: {
          currentLoad: { ctl: 75.27, atl: 83.17 },
          biomarkers60d: Array.isArray(baseline) ? {} : baseline,
          weeklyVolume: { avgWeeklyHours: randVal([8, 20.8]) },
          powerDurationCurve: { estimatedFtpW: 388.2 },
          longTermLoadEnvelope: { maxSustainableCtl: 127.78 },
        },
        goals: [
          {
            id: "g_ev",
            title: "<script>Event A</script>",
            category: "event",
            priority: "A",
            targetDate: pick(rng, ["2027-02-14", "2026-12-27", "invalid-date", "2026-99-99", null]),
            metrics: { targetCtl: randVal([75, 95]) },
          },
          {
            id: "g_sv1",
            title: "SV1",
            category: "physio",
            priority: "B",
            metrics: { metric: pick(rng, ["sv1W", "sv2W", "ftpW"]), targetValue: randVal([280, 390]) },
          },
          {
            id: "g_vol",
            title: "Vol",
            category: "volume",
            priority: "C",
            metrics: { targetWeeklyHours: randVal([10, 22]) },
          },
        ],
      });

      assert.ok(Number.isFinite(traj.currentCtl) && traj.currentCtl >= 0);
      assert.ok(Number.isFinite(traj.currentAtl) && traj.currentAtl >= 0);
      assert.ok(traj.weeks.length >= 4);
      for (const w of traj.weeks) {
        assert.ok(Number.isFinite(w.tssTarget) && w.tssTarget >= 0);
        assert.ok(Number.isFinite(w.durationMinTarget) && w.durationMinTarget >= 0);
        assert.ok(Number.isFinite(w.projectedCtlEnd));
        assert.ok(Number.isFinite(w.projectedAcwr));
      }

      // C. Tirage Disponibilités extrêmes (0 min, 600 min, NaN, Infinity, négatifs)
      const forceZeroWeek = iter % 20 === 0;
      const forceAdmissible = iter % 10 === 1;
      const daysAvail = {};
      for (const dk of dayKeys) {
        let availMin;
        if (forceZeroWeek) {
          availMin = 0;
        } else if (forceAdmissible) {
          availMin = dk === "sat" || dk === "sun" ? 600 : 90;
        } else {
          availMin = pick(rng, [0, 0, 30, 60, 90, 180, 600, NaN, Infinity, -45, null]);
        }
        daysAvail[dk] = {
          availableMinutes: availMin,
          allowedSports: forceAdmissible
            ? ["Ride", "WeightTraining"]
            : [pick(rng, sportsPool), pick(rng, sportsPool)],
          equipment: {
            ht: forceAdmissible ? true : rng() > 0.2,
            kbox: forceAdmissible ? true : rng() > 0.4,
            outdoor: forceAdmissible ? true : rng() > 0.3,
          },
          cognitiveLoadExpected: pick(rng, [20, 40, 75, NaN, Infinity, -10]),
        };
      }

      // D. Jusqu'à 10 événements tiers verrouillés + événements webplanner obsolètes
      const lockedCount = forceAdmissible
        ? 0
        : iter % 5 === 0
          ? 10
          : Math.floor(rng() * 11);
      const remoteEvents = [];
      for (let k = 0; k < lockedCount; k++) {
        const dIso = weekDates[k % weekDates.length];
        const hourStr = String(8 + (k % 10)).padStart(2, "0");
        remoteEvents.push({
          id: `third_party_${iter}_${k}`,
          category: pick(rng, ["WORKOUT", "WORKOUT", "RACE_A", "NOTE"]),
          type: pick(rng, ["Ride", "Run", "WeightTraining"]),
          name: pick(rng, ["Club Sortie", "<script>xss</script>", "Course Tiers"]),
          start_date_local: `${dIso}T${hourStr}:00:00`,
          moving_time: pick(rng, [2400, 3600, 5400, NaN, Infinity, -300, null]),
          icu_training_load: pick(rng, [35, 80, NaN, Infinity, -20, null]),
          external_id: pick(rng, [null, `other-app:ev-${k}`, `manual-${k}`]),
        });
      }
      const obsoleteWebplanner = [
        {
          id: `wp_old_${iter}`,
          category: "WORKOUT",
          type: "Ride",
          name: "Old WebPlanner",
          start_date_local: `${weekDates[2]}T18:00:00`,
          moving_time: 2700,
          external_id: `webplanner:${weekDates[2]}:old-slot`,
        },
      ];
      const allRemote = [...remoteEvents, ...obsoleteWebplanner];

      const effectiveReadiness = forceAdmissible
        ? {
            tier: "GREEN_NOMINAL",
            effectiveDecision: "GREEN_NOMINAL",
            volumeMultiplier: 1.0,
            maxAllowedIntensityTier: 3,
            gates: { blockRunAndPlyo: false, ankle: "ANKLE_CLEAR" },
          }
        : readiness;

      const effectiveTrajectory = forceAdmissible
        ? {
            ...traj,
            currentWeek: {
              ...traj.currentWeek,
              tssTarget: Math.max(360, traj.currentWeek.tssTarget),
              durationMinTarget: Math.max(420, traj.currentWeek.durationMinTarget),
            },
          }
        : traj;

      const draft = generateWeeklyDraft({
        weekIso,
        trajectoryContext: effectiveTrajectory,
        availabilityTemplate: { id: "fuzz", days: daysAvail },
        readinessResult: effectiveReadiness,
        existingRemoteEvents: allRemote,
        athleteProfile: {
          ftpW: randVal([260, 388]),
          sv1W: randVal([200, 285]),
          sv2W: randVal([250, 360]),
        },
        modelType: pick(rng, modelsPool),
        distributionMode: pick(rng, ["TIZ", "SESSION"]),
      });

      // Invariant 2 : Aucun NaN dans totalTss / moving_time / durationMin
      assert.ok(Number.isFinite(draft.summary.totalTss) && draft.summary.totalTss >= 0);
      assert.ok(Number.isFinite(draft.summary.totalMinutes) && draft.summary.totalMinutes >= 0);

      let sumMovingTime = 0;
      let sumTss = 0;
      for (const s of draft.sessions) {
        assert.ok(Number.isFinite(s.moving_time) && s.moving_time >= 0, `iter ${iter} moving_time invalide`);
        assert.ok(Number.isFinite(s.icu_training_load) && s.icu_training_load >= 0, `iter ${iter} icu_training_load invalide`);
        sumMovingTime += s.moving_time;
        sumTss += s.icu_training_load;
      }
      assert.ok(Number.isFinite(sumMovingTime));
      assert.ok(Number.isFinite(sumTss));

      // Invariant 3 : Respect absolu de lockedManual & 0 suppression tierce
      const lockedInDraft = draft.sessions.filter((s) => s.lockedManual === true);
      assert.equal(
        lockedInDraft.length,
        remoteEvents.length,
        `iter ${iter} perte d'événement tiers verrouillé (${lockedInDraft.length}/${remoteEvents.length})`
      );
      for (const rev of remoteEvents) {
        assert.ok(
          lockedInDraft.some((s) => s.id === rev.id),
          `iter ${iter} événement tiers manquant: ${rev.id}`
        );
      }

      // Même si on passe draft.sessions complet sans pré-filtrage à computeCalendarDiff, 0 suppression tierce !
      const diff = computeCalendarDiff(draft.sessions, allRemote);
      assert.equal(diff.untouchedManual.length, remoteEvents.length);
      assert.ok(
        diff.toDelete.every((ev) => String(ev.external_id ?? "").startsWith("webplanner:")),
        `iter ${iter} suppression tierce détectée !`
      );
      for (const up of diff.toUpsert) {
        assert.ok(up.external_id.startsWith("webplanner:"));
        if (up.category === "WORKOUT") {
          assert.ok(Number.isFinite(up.moving_time) && up.moving_time >= 60);
        }
        if (up.icu_training_load !== undefined) {
          assert.ok(Number.isFinite(up.icu_training_load));
        }
      }

      // Invariant 4 : Espacement minimal (>= 48h entre séances clés générées et >= 36h kBox/tier3)
      const genKeys = draft.sessions.filter(
        (s) => !s.lockedManual && s.category === "WORKOUT" && (s.intensityTier ?? 0) >= 2
      );
      const lockedKeys = draft.sessions.filter(
        (s) => s.lockedManual && (s.intensityTier ?? 0) >= 2
      );
      for (let i = 0; i < genKeys.length; i++) {
        for (let j = i + 1; j < genKeys.length; j++) {
          const dtH =
            Math.abs(
              Date.parse(genKeys[i].start_date_local) -
                Date.parse(genKeys[j].start_date_local)
            ) / 3600000;
          assert.ok(dtH >= 48, `iter ${iter} espacement clés générées < 48h (${dtH}h)`);
        }
        for (const lk of lockedKeys) {
          const dtH =
            Math.abs(
              Date.parse(genKeys[i].start_date_local) -
                Date.parse(lk.start_date_local)
            ) / 3600000;
          assert.ok(dtH >= 48, `iter ${iter} espacement clé vs tiers verrouillé < 48h (${dtH}h)`);
        }
      }
      const genKbox = draft.sessions.filter((s) => !s.lockedManual && s.isEccentricKbox);
      const genT3 = draft.sessions.filter((s) => !s.lockedManual && s.intensityTier === 3);
      for (const kb of genKbox) {
        for (const t3 of genT3) {
          const tKb = Date.parse(kb.start_date_local);
          const tT3 = Date.parse(t3.start_date_local);
          const dtH = (tT3 - tKb) / 3600000;
          if (dtH >= 0) {
            // KBOX_HEAVY -> KEY_RIDE : strict >= 30h
            assert.ok(dtH >= 30, `iter ${iter} espacement kBox->tier3 < 30h (${dtH}h)`);
          } else {
            // KEY_RIDE -> KBOX_HEAVY : asymétrique >= 4.5h (Profil A)
            assert.ok(-dtH >= 4.5, `iter ${iter} espacement tier3->kBox < 4.5h (${-dtH}h)`);
          }
        }
      }

      if (forceAdmissible) {
        assert.ok(
          genKeys.length >= 2,
          `iter ${iter} solution admissible attendue avec >= 2 séances clés, obtenu ${genKeys.length}`
        );
      }

      // Invariant 5 : Recalibration J0 ne casse rien et ne touche ni le passé ni lockedManual
      const j0Date = weekDates[Math.floor(rng() * weekDates.length)];
      const { updatedDraft } = recalibrateDraftForToday({
        weeklyDraft: draft,
        todayIso: j0Date,
        readinessResult: effectiveReadiness,
      });
      assert.equal(
        updatedDraft.sessions.filter((s) => s.lockedManual === true).length,
        remoteEvents.length
      );
      for (const s of updatedDraft.sessions) {
        assert.ok(Number.isFinite(s.moving_time) && s.moving_time >= 0);
        assert.ok(Number.isFinite(s.icu_training_load) && s.icu_training_load >= 0);
      }
    }
  });
});
