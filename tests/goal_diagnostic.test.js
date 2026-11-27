import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";

import {
  buildBlockReviewSummary,
  buildCoreDiagnosticQuestions,
  compileTrainingBlueprint,
  computeCapacityGapDiagnosis,
} from "../goalDiagnostic.js";
import {
  buildDeterministicFollowUpQuestions,
  generateDiagnosticFollowUpQuestionsWithGemini,
  refineBlueprintNarrativeWithGemini,
} from "../geminiCoach.js";
import { createPlannerStorage, DB_VERSION, STORE_NAMES } from "../storage.js";
import { buildWorkoutFromArchetype } from "../workoutBuilder.js";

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

function build22hWeeklyActivities(todayIso = "2026-11-27") {
  const activities = [];
  const baseDate = new Date(`${todayIso}T00:00:00Z`);
  for (let w = 0; w < 8; w += 1) {
    // 22.5 h sur chaque tranche glissante de 7 jours (4×150 min + 360 min + 390 min = 1350 min)
    const weekEntries = [
      { offset: 0, min: 150, tss: 120, dec: 2.1 },
      { offset: 1, min: 150, tss: 130, dec: 2.9 },
      { offset: 2, min: 360, tss: 270, dec: 6.4 },
      { offset: 3, min: 390, tss: 280, dec: 5.9 },
      { offset: 5, min: 150, tss: 125, dec: 3.1 },
      { offset: 6, min: 150, tss: 115, dec: 2.0 },
    ];
    for (let i = 0; i < weekEntries.length; i += 1) {
      const e = weekEntries[i];
      const d = new Date(baseDate.getTime());
      d.setUTCDate(d.getUTCDate() - (w * 7 + (6 - e.offset)));
      const ymd = d.toISOString().slice(0, 10);
      activities.push({
        id: `act_${w}_${i}`,
        type: "Ride",
        name: `Sortie ${ymd}`,
        start_date_local: `${ymd}T08:00:00`,
        moving_time: e.min * 60,
        icu_training_load: e.tss,
        decoupling: e.dec,
      });
    }
  }
  return activities;
}

describe("goalDiagnostic.js — pré-diagnostic Intervals, questionnaire adaptatif et compilation blueprint", () => {
  it("pré-diagnostique un profil 21–25h/semaine et génère 5 questions socles même avec barre vide", () => {
    const activities = build22hWeeklyActivities("2026-11-29");
    const wellness = [
      { id: "2026-11-27", ctl: 102, atl: 105, hrv: 72, CogLoadUA: 32, WBLTAsym: 0.7 },
      { id: "2026-11-28", ctl: 103, atl: 108, hrv: 70, CogLoadUA: 30, WBLTAsym: 0.6 },
      { id: "2026-11-29", ctl: 104, atl: 106, hrv: 71, CogLoadUA: 29, WBLTAsym: 0.3 },
    ];

    const diagnosis = computeCapacityGapDiagnosis({
      activities,
      wellness,
      athleteProfile: { ftpW: 320, sv1W: 220, sv2W: 295, wbltAsymAlertCm: 0.5 },
      nowIso: "2026-11-29",
    });

    assert.ok(
      diagnosis.metricsSummary.weeklyHoursAvg >= 21 &&
        diagnosis.metricsSummary.weeklyHoursAvg <= 25
    );
    assert.ok(diagnosis.metricsSummary.typicalLongSessionMin >= 360);
    assert.ok(diagnosis.metricsSummary.avgDecouplingLongRidesPct > 5);
    assert.equal(diagnosis.metricsSummary.kboxPerWeekObserved, 0);
    assert.ok(
      diagnosis.observedLimiters.some((l) => l.code === "HIGH_PA_HR_DECOUPLING")
    );
    assert.ok(
      diagnosis.observedLimiters.some((l) => l.code === "LOW_KBOX_EXPOSURE")
    );
    assert.equal(diagnosis.recommendedDefaults.q_limiter, "durability_kj");

    // Barre vide : 5 questions socles valides avec suggestions intelligentes
    const coreQuestions = buildCoreDiagnosticQuestions({
      seedPrompt: "",
      capacityDiagnosis: diagnosis,
    });
    assert.equal(coreQuestions.length, 5);
    assert.deepEqual(
      coreQuestions.map((q) => q.id),
      [
        "q_horizon",
        "q_signature",
        "q_limiter",
        "q_stimulus_volume",
        "q_rhythm_holistic",
      ]
    );
    assert.equal(coreQuestions[2].suggestedValue, "durability_kj");
    assert.equal(coreQuestions[3].suggestedValue, "fatigued_maintain");
    assert.equal(coreQuestions[4].suggestedValue, "rhythm_2_1_high_recov");
  });

  it("adapte les 5 questions socles lorsqu'une phrase complexe est fournie", () => {
    const core = buildCoreDiagnosticQuestions({
      seedPrompt:
        "Préparer l'Étape du Tour 2027-07-18 en montagne, monter SV2 355W (4.6 W/kg) avec durabilité après 2200 kJ en gardant 22h/semaine",
      capacityDiagnosis: null,
    });
    assert.equal(core[0].suggestedValue, "event_peak");
    assert.equal(core[1].suggestedValue, "ultra_durability");
    assert.equal(core[2].suggestedValue, "durability_kj");
    assert.equal(core[3].suggestedValue, "fatigued_maintain");
  });

  it("génère des questions complémentaires via Gemini (auto-switch + anti-XSS) et repli déterministe", async () => {
    const offlineFollowUps = buildDeterministicFollowUpQuestions({
      seedPrompt: "Cols longs en montagne 2027-07-18",
      capacityDiagnosis: {
        metricsSummary: {
          weeklyHoursAvg: 22.5,
          typicalLongSessionMin: 360,
          avgCogLoadUA: 31,
        },
      },
    });
    assert.equal(offlineFollowUps.source, "deterministic");
    assert.ok(offlineFollowUps.questions.length >= 2 && offlineFollowUps.questions.length <= 3);

    const geminiFollowUps = await generateDiagnosticFollowUpQuestionsWithGemini({
      seedPrompt: "Préparer un cap montagne 22h/semaine",
      capacityDiagnosis: { metricsSummary: { weeklyHoursAvg: 22.5 } },
      apiKey: "gem_test_key",
      model: "auto",
      fetchImpl: async (url) => {
        if (url.includes("gemini-4-hydrogen:generateContent")) {
          return new Response("Not found", { status: 404 });
        }
        if (url.includes("/v1beta/models?key=")) {
          return new Response(
            JSON.stringify({
              models: [{ name: "models/gemini-3.5-flash", supportedGenerationMethods: ["generateContent"] }],
            }),
            { status: 200 }
          );
        }
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        questions: [
                          {
                            id: "fu_altitude",
                            dimensionLabel: "Terrain & Altitude",
                            question:
                              "<script>alert(1)</script>Quelle durée moyenne de col cible ?",
                            rationaleHint: "Calibre la durée des répétitions tempo.",
                            suggestedValue: "col_45",
                            options: [
                              {
                                value: "col_45",
                                label: "Cols de 40–60 min",
                                transferImpact: "Blocs continus 20–30 min.",
                              },
                              {
                                value: "col_15",
                                label: "Cols courts 15–20 min",
                                transferImpact: "Blocs SV2 12–15 min.",
                              },
                            ],
                          },
                        ],
                      }),
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200 }
        );
      },
    });

    assert.equal(geminiFollowUps.source, "gemini");
    assert.equal(geminiFollowUps.modelUsed, "gemini-3.5-flash");
    assert.equal(geminiFollowUps.switchedFrom, "gemini-4-hydrogen");
    assert.equal(geminiFollowUps.questions.length, 1);
    assert.equal(geminiFollowUps.questions[0].question.includes("<script>"), false);
  });

  it("compile un TrainingBlueprint déterministe avec contrat engineDirectives ancré sur 22.5h/sem et borne Gemini", async () => {
    const activities = build22hWeeklyActivities("2026-11-29");
    const diagnosis = computeCapacityGapDiagnosis({
      activities,
      athleteProfile: { ftpW: 320, sv2W: 295, weightKg: 70 },
      nowIso: "2026-11-29",
    });

    const blueprint = compileTrainingBlueprint({
      seedPrompt: "Durabilité montagne 22h/semaine",
      capacityDiagnosis: diagnosis,
      coreAnswers: {
        q_horizon: "open_consistency",
        q_signature: "ultra_durability",
        q_limiter: "durability_kj",
        q_stimulus_volume: "fatigued_maintain",
        q_rhythm_holistic: "block_issurin_perf",
      },
      followUpAnswers: [{ id: "fu_gut_fueling", value: "carb_85_90" }],
      athleteProfile: { ftpW: 320, sv2W: 295, weightKg: 70 },
      todayIso: "2026-11-29",
    });

    assert.equal(blueprint.engineDirectives.stimulusPlacement, "fatigued_kj");
    assert.ok(
      blueprint.engineDirectives.preloadKjTarget >= 1800 &&
        blueprint.engineDirectives.preloadKjTarget <= 2600
    );
    assert.equal(blueprint.engineDirectives.effortSignature, "climbing_torque");
    assert.equal(blueprint.engineDirectives.primaryLimiter, "durability_kj");
    assert.equal(blueprint.engineDirectives.periodizationRhythm, "block_issurin");
    assert.equal(blueprint.engineDirectives.volumeDirective.strategy, "maintain");
    assert.ok(blueprint.engineDirectives.volumeDirective.targetWeeklyHours >= 21);
    assert.equal(blueprint.engineDirectives.holisticQuotas.kboxPerWeek, 2);
    assert.equal(blueprint.mesocycleSequence.length, 3);
    assert.equal(blueprint.mesocycleSequence[0].phase, "accumulation");
    assert.equal(blueprint.mesocycleSequence[1].phase, "transmutation");
    assert.equal(blueprint.mesocycleSequence[2].phase, "realization");
    assert.ok(blueprint.hierarchy.longTermOutcome.length >= 1);
    assert.ok(blueprint.hierarchy.mediumTermPerformance.length >= 1);
    assert.ok(blueprint.hierarchy.shortTermProcess.length >= 1);
    assert.ok(blueprint.transferMatrix.length >= 3);

    // Bornage strict si Gemini hallucine des chiffres hors limites
    const refined = await refineBlueprintNarrativeWithGemini({
      blueprint,
      apiKey: "gem_test_key",
      model: "gemini-3.5-flash",
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        coachSynthesis: "Synthèse raffinée durabilité kJ.",
                        adjustedPreloadKjTarget: 99999,
                        adjustedTargetWeeklyHours: 80,
                      }),
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200 }
        ),
    });

    assert.equal(refined.enrichmentSource, "gemini");
    assert.equal(refined.engineDirectives.preloadKjTarget, 3000);
    assert.ok(refined.engineDirectives.volumeDirective.targetWeeklyHours <= 25.5);
  });

  it("gère le bilan fin de bloc sur 28 jours (buildBlockReviewSummary)", () => {
    const activities = build22hWeeklyActivities("2026-11-29");
    const wellness = [
      { id: "2026-11-05", hrv: 78 },
      { id: "2026-11-12", hrv: 76 },
      { id: "2026-11-22", hrv: 75 },
      { id: "2026-11-29", hrv: 58 }, // Chute marquée > 15%
    ];
    const activeBlueprint = compileTrainingBlueprint({
      coreAnswers: {
        q_stimulus_volume: "fatigued_maintain",
        q_rhythm_holistic: "rhythm_3_1_balanced",
      },
      athleteFootprint: { weeklyHoursAvg: 22.5, typicalLongSessionMin: 360 },
      todayIso: "2026-11-29",
    });

    const review = buildBlockReviewSummary({
      activeBlueprint,
      activities,
      wellness,
      todayIso: "2026-11-29",
    });

    assert.equal(review.status, "RECOVERY_NEEDED");
    assert.equal(review.nextVersionPatch.suggestedRhythm, "2:1");
    assert.ok(review.realizedWeeklyHours >= 21);
    assert.ok(review.avgDecouplingLongRidesPct > 5);
  });
});

describe("storage.js v3 — training_blueprints versionnés & sauvegarde complète", () => {
  let prevStorage;
  beforeEach(() => {
    prevStorage = globalThis.localStorage;
    globalThis.localStorage = createMockLocalStorage();
  });
  afterEach(() => {
    globalThis.localStorage = prevStorage;
  });

  it("gère le versioning v1 -> v2, édition sur place, réactivation v1 et export/import sécurisé", async () => {
    assert.equal(DB_VERSION, 4);
    assert.ok(STORE_NAMES.includes("training_blueprints"));

    const storage = createPlannerStorage({
      fallbackStorageKey: "TEST_WP_BLUEPRINTS",
    });

    const bp1 = compileTrainingBlueprint({
      seedPrompt: "Version 1 base",
      todayIso: "2026-11-27",
    });
    const savedV1 = await storage.saveTrainingBlueprint(bp1, {
      createNewVersion: true,
    });
    assert.equal(savedV1.versionNumber, 1);
    assert.equal(savedV1.status, "active");

    const bp2 = compileTrainingBlueprint({
      seedPrompt: "Version 2 durabilité",
      coreAnswers: { q_stimulus_volume: "fatigued_maintain" },
      todayIso: "2026-11-27",
    });
    const savedV2 = await storage.saveTrainingBlueprint(
      { ...bp2, id: savedV1.id },
      { createNewVersion: true }
    );
    assert.notEqual(savedV2.id, savedV1.id);
    assert.equal(savedV2.versionNumber, 2);
    assert.equal(savedV2.status, "active");

    const allAfterV2 = await storage.listTrainingBlueprints();
    assert.deepEqual(
      allAfterV2.map((b) => b.versionNumber),
      [2, 1]
    );
    assert.equal(allAfterV2[1].status, "superseded");
    assert.equal((await storage.getActiveTrainingBlueprint())?.id, savedV2.id);

    // Édition sur place de v2
    const editedV2 = await storage.saveTrainingBlueprint(
      { ...savedV2, title: "Version 2 éditée" },
      { createNewVersion: false }
    );
    assert.equal(editedV2.id, savedV2.id);
    assert.equal(editedV2.versionNumber, 2);
    assert.equal(editedV2.title, "Version 2 éditée");

    // Restauration de v1
    const reactivatedV1 = await storage.activateTrainingBlueprintVersion(savedV1.id);
    assert.equal(reactivatedV1.status, "active");
    assert.equal((await storage.getActiveTrainingBlueprint())?.id, savedV1.id);
    const listAfterRestore = await storage.listTrainingBlueprints();
    assert.equal(
      listAfterRestore.find((b) => b.id === savedV2.id)?.status,
      "superseded"
    );

    // Export & import avec anti-pollution
    const exported = JSON.parse(await storage.exportAllPlannerData());
    assert.equal(exported.stores.training_blueprints.length, 2);

    const storageB = createPlannerStorage({
      fallbackStorageKey: "TEST_WP_BLUEPRINTS_B",
    });
    await storageB.importAllPlannerData(JSON.stringify(exported), {
      mode: "replace",
    });
    assert.equal((await storageB.listTrainingBlueprints()).length, 2);
    assert.equal((await storageB.getActiveTrainingBlueprint())?.id, savedV1.id);

    assert.equal(await storage.deleteTrainingBlueprint(savedV2.id), true);
    assert.equal((await storage.listTrainingBlueprints()).length, 1);
  });

  it("borne la pré-charge kJ à preloadKjTarget sur très longue sortie (356 min) et place le reliquat après le bloc clé", () => {
    const longRide = buildWorkoutFromArchetype("LONG_RIDE_FUELING", {
      durationMin: 356,
      placementMode: "fatigued_kj",
      preloadKjTarget: 2200,
      effortSignature: "climbing_torque",
      athleteProfile: { ftpW: 320 },
    });
    assert.equal(longRide.durationMin, 356);
    assert.equal(longRide.transferApplied.placementMode, "fatigued_kj");
    assert.ok(
      longRide.transferApplied.preloadKjEstimated >= 2150 &&
        longRide.transferApplied.preloadKjEstimated <= 2250
    );
    assert.ok(longRide.description.includes("Endurance souple SV1 retour post-bloc"));
  });
});
