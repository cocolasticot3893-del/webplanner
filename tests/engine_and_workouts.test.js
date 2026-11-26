import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { DEFAULT_SISTER_APP_URLS } from "../plannerVault.js";
import {
  ARCHETYPE_IDS,
  buildWorkoutFromArchetype,
} from "../workoutBuilder.js";
import {
  EWMA_GAMMA_CTL,
  allocateWeeklyPlan,
  computeHorizonTrajectory,
  computeMultidimensionalReadiness,
  computeTaperVolumeFactor,
  computeWeeklyTssForRampRate,
  generateWeeklyDraft,
  phiTransfer,
  recalibrateDraftForToday,
} from "../plannerEngine.js";
import {
  buildDeterministicCoachBriefing,
  generateCoachBriefingWithGemini,
} from "../geminiCoach.js";

describe("workoutBuilder.js — 10 archétypes Intervals.icu et passerelles PWA", () => {
  it("compile les 10 archétypes avec syntaxe native Intervals.icu et liens SISTER_APP_URLS", () => {
    assert.equal(ARCHETYPE_IDS.length, 10);

    for (const id of ARCHETYPE_IDS) {
      const w = buildWorkoutFromArchetype(id, {
        durationMin: 60,
        athleteProfile: { ftpW: 280, sv1W: 205, sv2W: 265 },
      });
      assert.equal(w.archetypeId, id);
      assert.ok(w.description.includes("Warmup"));
      assert.ok(w.description.includes("Main set"));
      if (w.category === "NOTE") {
        assert.match(w.name, /^\[PROTOCOLE\] /);
        assert.equal(w.icu_training_load, 0);
      } else {
        assert.equal(w.category, "WORKOUT");
        assert.ok(w.icu_training_load > 0);
      }
      if (w.sisterApp) {
        assert.equal(w.sisterAppUrl, DEFAULT_SISTER_APP_URLS[w.sisterApp]);
      }
    }

    // Clôture par ligne vide après Main set Nx
    const sst = buildWorkoutFromArchetype("TEMPO_SST", { reps: 3 });
    assert.match(sst.description, /Main set 3x\n(?:- .+\n)+\nCooldown/);

    // Sortie longue glucidique végétarienne/pesco sans gélatine
    const longRide = buildWorkoutFromArchetype("LONG_RIDE_FUELING", {
      durationMin: 150,
      carbsGPerH: 88,
      sugarRatio: "1:0.8",
    });
    assert.ok(longRide.description.includes("88 g/h"));
    assert.ok(longRide.description.includes("1:0.8"));
    assert.equal(longRide.nutritionProtocol.dietMatrix, "vegetarienne_pesco_sans_gelatine");

    // kBox + [TELEMETRY_JSON] + zéro bain froid < 4h
    const kbox = buildWorkoutFromArchetype("KBOX_STRENGTH", {
      ankleWarning: true,
    });
    assert.equal(kbox.type, "WeightTraining");
    assert.equal(kbox.coldBathAllowed, false);
    assert.ok(kbox.description.includes("[TELEMETRY_JSON]"));
    assert.equal(kbox.description.includes("KBOX_CALF_ECC"), false);

    // Récupération < 4h post-muscu + surcharge forceWorkoutCategory
    const recov = buildWorkoutFromArchetype("AUTONOMIC_RECOVERY", {
      hoursSinceStrength: 2,
      forceWorkoutCategory: true,
    });
    assert.equal(recov.coldBathAllowed, false);
    assert.equal(recov.category, "WORKOUT");
  });
});

describe("plannerEngine.js — Readiness MAD, EWMA, Solveur 6 étapes et Recalibration", () => {
  it("vérifie les points d'ancrage exacts de phiTransfer et la robustesse MAD=0 / données manquantes", () => {
    assert.equal(phiTransfer(0), 75);
    assert.equal(phiTransfer(-0.3), 70);
    assert.equal(phiTransfer(-1.5), 50);
    assert.equal(phiTransfer(-1.95), 35);
    assert.equal(phiTransfer(-3), 0);
    assert.equal(phiTransfer(3), 100);

    // Série constante (MAD = 0) + 75% de valeurs nulles -> aucun NaN, zéro division par zéro
    const constantBaseline = {
      hrv: { count: 20, median: 65, mad: 0 },
      restingHR: { count: 20, median: 50, mad: 0 },
    };
    const rNominalPartial = computeMultidimensionalReadiness({
      todayWellness: { hrv: 65, restingHR: 50, ctl: 60, atl: 60 },
      baselineStats60d: constantBaseline,
    });
    assert.ok(rNominalPartial.score >= 72 && rNominalPartial.score <= 79);
    assert.equal(Number.isNaN(rNominalPartial.score), false);

    // Données 100 % absentes -> INSUFFICIENT_DATA
    const rEmpty = computeMultidimensionalReadiness({
      todayWellness: {},
      prevEveningWellness: {},
      recentActivities48h: [],
    });
    assert.equal(rEmpty.score, null);
    assert.equal(rEmpty.tier, "INSUFFICIENT_DATA");

    // Faible couverture (< 0.40) plafonne GREEN_NOMINAL -> AMBER_ADJUST
    const rLowConf = computeMultidimensionalReadiness({
      todayWellness: { hrv: 90 },
      baselineStats60d: constantBaseline,
    });
    assert.ok(rLowConf.confidence < 0.40);
    assert.equal(rLowConf.tier, "AMBER_ADJUST");
  });

  it("articule les verrous durs post-kBox, cheville WBLT, SNC critique et saturation corticale", () => {
    const nowIso = "2026-11-26T08:00:00Z";
    const res = computeMultidimensionalReadiness({
      nowIso,
      todayWellness: {
        hrv: 40,
        restingHR: 58,
        sleepSecs: 19800, // 5.5h < 6h -> SNC_SNA_CRITICAL
        WBLTG: 9.8,
        WBLTD: 12.5, // asym = 2.7 >= 2.5 -> ANKLE_WBLT_STOP
        RaideurCheville: 20,
        PvtLapses: 3,
        ctl: 65,
        atl: 75,
      },
      prevEveningWellness: {
        CogLoadUA: 42,
        MuscularStress: 5,
        PhysicalCap: 1,
        FuelingRecov: 1,
        SleepHygiene: 0,
      },
      recentActivities48h: [
        {
          type: "WeightTraining",
          start_date_local: "2026-11-26T06:00:00Z", // 2h avant (<4h et <36h)
          EccentricStrainIndex: 170,
          PpgEffectiveTut: 390,
        },
      ],
      baselineStats60d: {
        hrv: { count: 30, median: 65, mad: 5 },
        restingHR: { count: 30, median: 49, mad: 2 },
        WBLTG: { count: 30, median: 11.5, mad: 0.2 },
        WBLTD: { count: 30, median: 11.6, mad: 0.2 },
      },
    });

    assert.equal(res.gates.eccentric, "LOCKED_Z1_Z2_ONLY");
    assert.equal(res.gates.ankle, "ANKLE_WBLT_STOP");
    assert.equal(res.gates.sncSnaCritical, true);
    assert.equal(res.gates.corticalSaturation, true);
    assert.equal(res.gates.glycogenCost, true);
    assert.equal(res.gates.coldBathBlocked, true);
    assert.equal(res.gates.blockRunAndPlyo, true);
    assert.ok(res.maxAllowedIntensityTier <= 1);
  });

  it("vérifie l'inversion EWMA à 1e-6 près, la périodisation 2:1 et l'affûtage exponentiel", () => {
    const ctl0 = 60;
    const targetRamp = 4.5;
    const weeklyTss = computeWeeklyTssForRampRate(ctl0, targetRamp);
    const dailyLoad = weeklyTss / 7;

    let simCtl = ctl0;
    for (let d = 0; d < 7; d++) {
      simCtl = EWMA_GAMMA_CTL * simCtl + (1 - EWMA_GAMMA_CTL) * dailyLoad;
    }
    assert.ok(Math.abs(simCtl - ctl0 - targetRamp) < 1e-6);

    // Affûtage exponentiel sur 14j : décroissance monotone dans [0.35, 1.0]
    const f0 = computeTaperVolumeFactor(0, 14);
    const fEnd = computeTaperVolumeFactor(13, 14);
    assert.equal(f0, 1);
    assert.ok(fEnd > 0.35 && fEnd < 0.50);

    const traj = computeHorizonTrajectory({
      currentCtl: 62,
      currentAtl: 60,
      nowIso: "2026-11-26T08:00:00Z",
      athleteProfile: { age: 46, ftpW: 270, weightKg: 70 }, // >= 45 ans -> 2:1
      goals: [
        { id: "g_ev", title: "Cyclosportive A", category: "event", priority: "A", targetDate: "2027-01-17", metrics: { targetCtl: 74 } },
        { id: "g_ph", title: "FTP 290W", category: "physio", priority: "B", metrics: { metric: "ftpW", targetValue: 290 } },
        { id: "g_vol", title: "Volume 10h", category: "volume", priority: "C", metrics: { targetWeeklyHours: 10 } },
      ],
    });

    assert.equal(traj.cyclePattern, "2:1");
    assert.ok(traj.weeks.some((w) => w.isDeload));
    assert.ok(traj.weeks.some((w) => w.inTaper));
    assert.ok(traj.weeks.every((w) => w.projectedAcwr <= 1.35));
    assert.equal(traj.goalGaps.length, 3);
    assert.equal(traj.goalGaps[1].gap, 20);
  });

  it("solveur allocateWeeklyPlan & generateWeeklyDraft respectent 48h clés, 36h kBox/tier3, verrous manuels et substitution cheville", () => {
    const template = {
      id: "tpl_1",
      days: {
        mon: { availableMinutes: 60, allowedSports: ["Run", "WeightTraining"], equipment: { ht: true, kbox: true, outdoor: true } },
        tue: { availableMinutes: 75, allowedSports: ["Ride", "Run"], equipment: { ht: true, kbox: false, outdoor: true } },
        wed: { availableMinutes: 60, allowedSports: ["Ride", "WeightTraining"], equipment: { ht: true, kbox: true, outdoor: true } },
        thu: { availableMinutes: 75, allowedSports: ["Ride"], equipment: { ht: true, kbox: false, outdoor: true } },
        fri: { availableMinutes: 45, allowedSports: ["Ride"], equipment: { ht: true, kbox: false, outdoor: true } },
        sat: { availableMinutes: 160, allowedSports: ["Ride"], equipment: { ht: true, kbox: false, outdoor: true } },
        sun: { availableMinutes: 120, allowedSports: ["Ride", "Run"], equipment: { ht: true, kbox: false, outdoor: true } },
      },
    };

    const readinessAnkleWarn = {
      tier: "AMBER_ADJUST",
      effectiveDecision: "AMBER_ADJUST",
      volumeMultiplier: 0.9,
      maxAllowedIntensityTier: 3,
      gates: {
        ankle: "ANKLE_WBLT_WARNING",
        blockRunAndPlyo: true,
      },
    };

    const remoteLocked = [
      {
        id: "manual_sun",
        category: "WORKOUT",
        type: "Ride",
        name: "Sortie Club Dimanche",
        start_date_local: "2026-12-06T09:00:00",
        moving_time: 5400,
        icu_training_load: 85,
        external_id: null,
      },
    ];

    const draft = generateWeeklyDraft({
      weekIso: "2026-W49",
      trajectoryContext: {
        currentCtl: 62,
        currentWeek: { tssTarget: 360, durationMinTarget: 440 },
      },
      availabilityTemplate: template,
      readinessResult: readinessAnkleWarn,
      existingRemoteEvents: remoteLocked,
      athleteProfile: { ftpW: 280, sv1W: 205, sv2W: 265 },
    });

    assert.equal(draft.weekKey, "2026-W49");

    // Aucun Run généré à cause du verrou cheville
    const generatedWorkouts = draft.sessions.filter(
      (s) => s.category === "WORKOUT" && !s.lockedManual
    );
    assert.ok(generatedWorkouts.length > 0);
    assert.equal(generatedWorkouts.some((s) => s.type === "Run"), false);
    assert.ok(generatedWorkouts.every((s) => s.external_id.startsWith("webplanner:")));

    // L'événement manuel tiers est intact
    assert.ok(
      draft.sessions.some((s) => s.name === "Sortie Club Dimanche" && s.lockedManual)
    );

    // Contraintes d'espacement >= 48h entre clés et >= 36h entre kBox et tier 3
    const keys = generatedWorkouts.filter((s) => (s.intensityTier ?? 0) >= 2);
    for (let i = 0; i < keys.length; i++) {
      for (let j = i + 1; j < keys.length; j++) {
        const dt = Math.abs(Date.parse(keys[i].start_date_local) - Date.parse(keys[j].start_date_local)) / 3600000;
        assert.ok(dt >= 48, `Espacement clés < 48h : ${dt}h`);
      }
    }
    const kboxes = generatedWorkouts.filter((s) => s.isEccentricKbox);
    const tier3 = generatedWorkouts.filter((s) => s.intensityTier === 3);
    for (const kb of kboxes) {
      for (const t3 of tier3) {
        const dt = Math.abs(Date.parse(kb.start_date_local) - Date.parse(t3.start_date_local)) / 3600000;
        assert.ok(dt >= 36, `Espacement kBox/tier3 < 36h : ${dt}h`);
      }
    }

    // Toutes les briques NOTE ont tss === 0
    const notes = draft.sessions.filter((s) => s.category === "NOTE");
    assert.ok(notes.length > 0);
    assert.ok(notes.every((n) => n.icu_training_load === 0));
  });

  it("recalibrateDraftForToday ne touche ni au passé ni aux séances verrouillées et produit diffSummary", () => {
    const draft = {
      weekKey: "2026-W49",
      status: "synced",
      sessions: [
        {
          date: "2026-11-30",
          slot: "past",
          category: "WORKOUT",
          type: "Ride",
          name: "Passé",
          durationMin: 60,
          icu_training_load: 50,
          external_id: "webplanner:2026-11-30:past",
          lockedManual: false,
        },
        {
          date: "2026-12-01",
          slot: "today",
          archetypeId: "VO2MAX_TABATA",
          category: "WORKOUT",
          type: "Ride",
          name: "VO2max J0",
          durationMin: 60,
          icu_training_load: 80,
          intensityTier: 3,
          start_date_local: "2026-12-01T18:00:00",
          external_id: "webplanner:2026-12-01:today",
          lockedManual: false,
        },
        {
          date: "2026-12-01",
          slot: "manual",
          category: "WORKOUT",
          type: "Ride",
          name: "Manuel Verrouillé",
          durationMin: 45,
          icu_training_load: 40,
          lockedManual: true,
        },
        {
          date: "2026-12-02",
          slot: "tomorrow",
          archetypeId: "THRESHOLD_SV2",
          category: "WORKOUT",
          type: "Run",
          name: "Run Seuil J+1",
          durationMin: 55,
          icu_training_load: 72,
          intensityTier: 3,
          start_date_local: "2026-12-02T18:00:00",
          external_id: "webplanner:2026-12-02:tomorrow",
          lockedManual: false,
        },
      ],
    };

    const { updatedDraft, diffSummary } = recalibrateDraftForToday({
      weeklyDraft: draft,
      todayIso: "2026-12-01",
      readinessResult: {
        tier: "RED_OFF_RECOVERY",
        effectiveDecision: "RED_OFF_RECOVERY",
        volumeMultiplier: 0.65,
        maxAllowedIntensityTier: 1,
        gates: { blockRunAndPlyo: true, noIhht: true, ankle: "ANKLE_WBLT_STOP" },
        strain: { latestStrengthHours: 24 },
      },
    });

    assert.equal(updatedDraft.status, "modified");
    assert.equal(diffSummary.changedCount, 2);
    // Passé inchangé
    assert.equal(updatedDraft.sessions[0].name, "Passé");
    // J0 basculé sur NOTE récupération sans IHHT
    assert.equal(updatedDraft.sessions[1].category, "NOTE");
    assert.equal(updatedDraft.sessions[1].icu_training_load, 0);
    // Manuel verrouillé inchangé
    assert.equal(updatedDraft.sessions[2].name, "Manuel Verrouillé");
    // J+1 Run substitué en Ride Z1
    assert.equal(updatedDraft.sessions[3].type, "Ride");
    assert.equal(updatedDraft.sessions[3].intensityTier, 1);
  });
});

describe("geminiCoach.js — surcouche IA optionnelle et repli déterministe", () => {
  const sampleDraft = {
    weekKey: "2026-W49",
    summary: { totalTss: 350 },
    sessions: [
      {
        date: "2026-12-01",
        category: "WORKOUT",
        type: "Ride",
        name: "Endurance SV1",
        durationMin: 60,
        archetypeId: "LONG_RIDE_FUELING",
      },
    ],
  };

  it("bascule immédiatement sur buildDeterministicCoachBriefing si désactivé ou sans clé", async () => {
    const disabled = await generateCoachBriefingWithGemini({
      enabled: false,
      apiKey: "should_not_be_used",
      weeklyDraft: sampleDraft,
      fetchImpl: async () => {
        throw new Error("Ne doit pas appeler fetch");
      },
    });
    assert.equal(disabled.source, "FALLBACK_DETERMINISTIC");
    assert.equal(disabled.fallbackReason, "AI_DISABLED");
    assert.ok(disabled.nutritionReminder.includes("80-90 g/h"));

    const noKey = buildDeterministicCoachBriefing({ weeklyDraft: sampleDraft });
    assert.equal(noKey.source, "FALLBACK_DETERMINISTIC");
  });

  it("filtre les blocs thought, nettoie HTML/injections et préserve les chiffres du brouillon", async () => {
    const res = await generateCoachBriefingWithGemini({
      enabled: true,
      apiKey: "gemini_key_demo",
      model: "gemini-3.5-flash",
      weeklyDraft: sampleDraft,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    { thought: true, text: "internal chain" },
                    {
                      text: JSON.stringify({
                        weekBriefing: "<b>Semaine solide</b><script>xss()</script>",
                        nutritionReminder: "85 g/h Malto:Fructose 1:0.8",
                        mentalCue: "Quiet Eye 2 min avant départ",
                        dayNotes: [
                          { date: "2026-12-01", note: "<i>Respiration nasale</i>" },
                          { date: "2099-01-01", note: "Hors fenêtre ignoré" },
                        ],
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

    assert.equal(res.source, "GEMINI");
    assert.equal(res.weekBriefing, "Semaine solide xss()");
    assert.equal(res.dayNotes["2026-12-01"], "Respiration nasale");
    assert.equal(res.dayNotes["2099-01-01"], undefined);
    // Chiffres déterministes du brouillon intacts
    assert.equal(sampleDraft.sessions[0].durationMin, 60);
    assert.equal(sampleDraft.summary.totalTss, 350);
  });
});
