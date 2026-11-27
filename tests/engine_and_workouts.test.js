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

describe("Lot B — Profil 25h/semaine, Ancrage Empreinte Réelle et Longues Séances Clés", () => {
  const footprint25h = {
    weeklyHoursAvg: 25,
    weeklyMinutesAvg: 1500,
    weeklyTssAvg: 1150,
    typicalLongSessionMin: 280,
    typicalMidweekSessionMin: 180,
    byDayOfWeek: {
      mon: { typicalDurationMin: 180 },
      tue: { typicalDurationMin: 180 },
      wed: { typicalDurationMin: 210 },
      thu: { typicalDurationMin: 180 },
      fri: { typicalDurationMin: 120 },
      sat: { typicalDurationMin: 300 },
      sun: { typicalDurationMin: 270 },
    },
  };

  it("workoutBuilder.js compile des séances clés longues (150–210m) sans gonfler la zone rouge et calcule les glucides jusqu'à 360m", () => {
    const profile = { ftpW: 360, sv1W: 265, sv2W: 345 };

    const longThresh = buildWorkoutFromArchetype("THRESHOLD_SV2", {
      durationMin: 180,
      athleteProfile: profile,
    });
    assert.equal(longThresh.durationMin, 180);
    assert.ok(longThresh.description.includes("3x") || longThresh.description.includes("15m"));
    assert.ok(longThresh.description.includes("Endurance SV1 pre-seuil"));
    assert.ok(longThresh.description.includes("Endurance durabilite SV1 post-seuil"));
    assert.ok(longThresh.estimatedIf < 0.80, `IF pondéré attendu < 0.80, reçu ${longThresh.estimatedIf}`);

    const longVo2 = buildWorkoutFromArchetype("VO2MAX_TABATA", {
      durationMin: 150,
      mode: "30_15",
      athleteProfile: profile,
    });
    assert.equal(longVo2.durationMin, 150);
    assert.ok(longVo2.description.includes("Endurance SV1 pre-VO2"));
    assert.ok(longVo2.description.includes("Endurance durabilite SV1 post-VO2"));
    // Toujours 2x8x 30/15 seulement (8 min effectives > SV2)
    assert.equal((longVo2.description.match(/Main set 8x/g) ?? []).length, 2);
    assert.ok(longVo2.estimatedIf < 0.78, `IF pondéré VO2+SV1 attendu < 0.78, reçu ${longVo2.estimatedIf}`);

    const longSst = buildWorkoutFromArchetype("TEMPO_SST", {
      durationMin: 180,
      athleteProfile: profile,
    });
    assert.equal(longSst.durationMin, 180);
    assert.ok(longSst.description.includes("Endurance durabilite SV1 post-bloc"));
    assert.ok(longSst.estimatedIf < 0.78);

    const megaLong = buildWorkoutFromArchetype("LONG_RIDE_FUELING", {
      durationMin: 360,
      carbsGPerH: 85,
      sugarRatio: "1:0.8",
      athleteProfile: profile,
    });
    assert.equal(megaLong.durationMin, 360);
    assert.equal(megaLong.nutritionProtocol.totalCarbsG, 510);
    assert.ok(megaLong.description.includes("510 g glucides totaux"));
  });

  it("computeHorizonTrajectory ancre sur 25h/sem et calcule evolutionDelta pour physio, volume et affûtage", () => {
    // 1. Développement physio SV2 : volume réel conservé (~95-105 %)
    const trajPhysio = computeHorizonTrajectory({
      currentCtl: 95,
      currentAtl: 92,
      nowIso: "2026-11-26T08:00:00Z",
      athleteProfile: { age: 32, ftpW: 360, sv1W: 265, sv2W: 345 },
      athleteFootprint: footprint25h,
      goals: [
        { id: "g_sv2", title: "Progression SV2", category: "physio", priority: "A", metrics: { metric: "sv2W", targetValue: 365 } },
      ],
    });
    assert.equal(trajPhysio.evolutionDelta.baselineHours, 25);
    assert.equal(trajPhysio.evolutionDelta.objectiveFocus, "PHYSIO_SV1_SV2_FTP");
    assert.ok(
      trajPhysio.evolutionDelta.targetHours >= 23.7 && trajPhysio.evolutionDelta.targetHours <= 26.3,
      `Volume physio attendu ~25h, reçu ${trajPhysio.evolutionDelta.targetHours}h`
    );

    // 2. Objectif Volume explicite (29h/sem) : convergence progressive max +10 %/sem
    const trajVol = computeHorizonTrajectory({
      currentCtl: 95,
      currentAtl: 92,
      nowIso: "2026-11-26T08:00:00Z",
      athleteProfile: { age: 32, ftpW: 360 },
      athleteFootprint: footprint25h,
      goals: [
        { id: "g_vol", title: "Cap 29h/sem", category: "volume", priority: "A", metrics: { targetWeeklyHours: 29 } },
      ],
    });
    assert.equal(trajVol.evolutionDelta.objectiveFocus, "VOLUME");
    assert.ok(trajVol.evolutionDelta.targetHours > 25 && trajVol.evolutionDelta.targetHours <= 27.5);
    assert.ok(trajVol.weeks[1].durationMinTarget > trajVol.weeks[0].durationMinTarget);

    // 3. Affûtage pré-événement A à J+10 depuis 25h/sem
    const trajTaper = computeHorizonTrajectory({
      currentCtl: 95,
      currentAtl: 92,
      nowIso: "2026-11-26T08:00:00Z",
      athleteProfile: { age: 32, ftpW: 360 },
      athleteFootprint: footprint25h,
      goals: [
        { id: "g_ev", title: "Course A", category: "event", priority: "A", targetDate: "2026-12-06", metrics: { targetCtl: 100 } },
      ],
    });
    assert.equal(trajTaper.evolutionDelta.objectiveFocus, "EVENT_A_B_TAPER");
    assert.ok(trajTaper.currentWeek.inTaper);
    assert.ok(trajTaper.evolutionDelta.targetHours < 25);
    assert.ok(trajTaper.evolutionDelta.deltaPct < 0);
  });

  it("generateWeeklyDraft Profil 25h/semaine génère >= 22h, sortie longue >= 240m, clés >= 120m, evolutionNote et baselineComparison", () => {
    const traj = computeHorizonTrajectory({
      currentCtl: 95,
      currentAtl: 92,
      nowIso: "2026-11-26T08:00:00Z",
      athleteProfile: { age: 32, ftpW: 360, sv1W: 265, sv2W: 345 },
      athleteFootprint: footprint25h,
      goals: [
        { id: "g_sv2", title: "Progression SV2", category: "physio", priority: "A", metrics: { metric: "sv2W", targetValue: 365 } },
      ],
    });

    const avail25h = {
      id: "tpl_25h",
      days: {
        mon: { availableMinutes: 210, allowedSports: ["Ride", "WeightTraining"], equipment: { ht: true, kbox: true, outdoor: true } },
        tue: { availableMinutes: 210, allowedSports: ["Ride"], equipment: { ht: true, kbox: false, outdoor: true } },
        wed: { availableMinutes: 240, allowedSports: ["Ride", "WeightTraining"], equipment: { ht: true, kbox: true, outdoor: true } },
        thu: { availableMinutes: 210, allowedSports: ["Ride"], equipment: { ht: true, kbox: false, outdoor: true } },
        fri: { availableMinutes: 150, allowedSports: ["Ride"], equipment: { ht: true, kbox: false, outdoor: true } },
        sat: { availableMinutes: 300, allowedSports: ["Ride"], equipment: { ht: true, kbox: false, outdoor: true } },
        sun: { availableMinutes: 300, allowedSports: ["Ride"], equipment: { ht: true, kbox: false, outdoor: true } },
      },
    };

    const draft = generateWeeklyDraft({
      weekIso: "2026-W49",
      trajectoryContext: traj,
      availabilityTemplate: avail25h,
      readinessResult: {
        tier: "GREEN_NOMINAL",
        effectiveDecision: "GREEN_NOMINAL",
        volumeMultiplier: 1.0,
        maxAllowedIntensityTier: 3,
        gates: {},
      },
      athleteProfile: { ftpW: 360, sv1W: 265, sv2W: 345 },
      athleteFootprint: footprint25h,
    });

    const plannedHours = draft.summary.totalMinutes / 60;
    assert.ok(plannedHours >= 22, `Volume planifié attendu >= 22h, reçu ${plannedHours.toFixed(1)}h`);

    const workouts = draft.sessions.filter((s) => s.category === "WORKOUT");
    const longRide = workouts.find((s) => s.archetypeId === "LONG_RIDE_FUELING");
    assert.ok(longRide, "Une sortie longue LONG_RIDE_FUELING doit être présente");
    assert.ok(longRide.durationMin >= 240, `Sortie longue attendue >= 240 min, reçu ${longRide.durationMin}`);

    const keySessions = workouts.filter((s) => (s.intensityTier ?? 0) >= 2);
    assert.ok(keySessions.length >= 2, "Au moins 2 séances clés attendues");
    for (const ks of keySessions) {
      assert.ok(ks.durationMin >= 120, `Séance clé attendue >= 120 min, reçu ${ks.durationMin}`);
      if (ks.archetypeId === "VO2MAX_TABATA") {
        // Temps en zone rouge > SV2 reste strictement borné (2x 8x 30s)
        assert.equal((ks.description.match(/Main set 8x/g) ?? []).length, 2);
      }
    }

    // Pas de micro-sortie d'endurance de 45-50 min quand l'athlète roule 2h-3h30
    const z1Rides = workouts.filter((s) => s.archetypeId === "ENDURANCE_SV1");
    assert.ok(z1Rides.length > 0);
    for (const r of z1Rides) {
      assert.ok(r.durationMin >= 110, `Endurance SV1 ne doit pas être fragmentée (${r.durationMin} min)`);
    }

    // Chaque séance générée possède evolutionNote
    for (const s of draft.sessions) {
      assert.ok(typeof s.evolutionNote === "string" && s.evolutionNote.length > 10, `evolutionNote manquante sur ${s.name}`);
    }

    // baselineComparison présent et cohérent
    const bc = draft.summary.baselineComparison;
    assert.ok(bc && typeof bc === "object");
    assert.equal(bc.baselineHours, 25);
    assert.ok(bc.plannedHours >= 22);
    assert.equal(bc.baselineTss, 1150);
    assert.ok(Number.isFinite(bc.deltaHours) && Number.isFinite(bc.deltaTss));
    assert.ok(typeof bc.objectiveSummary === "string" && bc.objectiveSummary.length > 10);
  });
});

describe("Transfert Profond Blueprint -> Moteur & Workouts", () => {
  const sampleProfile = { ftpW: 360, sv1W: 260, sv2W: 345 };
  const sampleFootprint = {
    weeklyHoursAvg: 22,
    weeklyMinutesAvg: 1320,
    weeklyTssAvg: 1020,
    typicalLongSessionMin: 260,
    typicalMidweekSessionMin: 165,
    byDayOfWeek: {
      mon: { typicalDurationMin: 150 },
      tue: { typicalDurationMin: 165 },
      wed: { typicalDurationMin: 180 },
      thu: { typicalDurationMin: 165 },
      fri: { typicalDurationMin: 120 },
      sat: { typicalDurationMin: 270 },
      sun: { typicalDurationMin: 240 },
    },
  };

  it("workoutBuilder.js applique placementMode fatigued_kj (pré-charge kJ avant Main set) et les 3 effortSignature", () => {
    // 1. steady_tte + fatigued_kj sur THRESHOLD_SV2 (180 min)
    const threshFatigued = buildWorkoutFromArchetype("THRESHOLD_SV2", {
      durationMin: 180,
      placementMode: "fatigued_kj",
      preloadKjTarget: 1900,
      effortSignature: "steady_tte",
      athleteProfile: sampleProfile,
    });
    assert.equal(threshFatigued.transferApplied.placementMode, "fatigued_kj");
    assert.equal(threshFatigued.transferApplied.effortSignature, "steady_tte");
    assert.ok(threshFatigued.transferApplied.preloadKjEstimated >= 1400);
    assert.ok(threshFatigued.name.includes("Seuil TTE 2x20m"));
    assert.ok(threshFatigued.name.includes("Durabilité post-"));
    const idxPre = threshFatigued.description.indexOf("Pre-charge aerobie SV1");
    const idxMain = threshFatigued.description.indexOf("Main set 2x");
    const idxCool = threshFatigued.description.indexOf("Cooldown\n- Retour au calme 12m");
    assert.ok(idxPre > 0 && idxMain > idxPre && idxCool > idxMain, "Le Main set doit être placé sous fatigue avant un Cooldown court 12m");

    // 2. climbing_torque sur TEMPO_SST (150 min)
    const tempoTorque = buildWorkoutFromArchetype("TEMPO_SST", {
      durationMin: 150,
      placementMode: "fresh",
      effortSignature: "climbing_torque",
      athleteProfile: sampleProfile,
    });
    assert.equal(tempoTorque.transferApplied.placementMode, "fresh");
    assert.equal(tempoTorque.transferApplied.effortSignature, "climbing_torque");
    assert.ok(tempoTorque.description.includes("65rpm"));

    // 3. stochastic_surges sur THRESHOLD_SV2 et VO2MAX_TABATA
    const overUnder = buildWorkoutFromArchetype("THRESHOLD_SV2", {
      durationMin: 150,
      placementMode: "fatigued_kj",
      effortSignature: "stochastic_surges",
      athleteProfile: sampleProfile,
    });
    assert.ok(overUnder.description.includes("3m 94%"));
    assert.ok(overUnder.description.includes("1m 108%"));

    const laursen = buildWorkoutFromArchetype("VO2MAX_TABATA", {
      durationMin: 150,
      placementMode: "fatigued_kj",
      effortSignature: "stochastic_surges",
      athleteProfile: sampleProfile,
    });
    assert.ok(laursen.description.includes("Main set 12x"));
    assert.ok(laursen.description.includes("30s 122%"));
    assert.ok(laursen.description.includes("15s 55%"));
    assert.equal(laursen.transferApplied.placementMode, "fatigued_kj");

    // 4. fatigued_kj sur NEURO_SPRINT et LONG_RIDE_FUELING
    const sprintFatigued = buildWorkoutFromArchetype("NEURO_SPRINT", {
      durationMin: 150,
      placementMode: "fatigued_kj",
      effortSignature: "climbing_torque",
      athleteProfile: sampleProfile,
    });
    assert.equal(sprintFatigued.transferApplied.placementMode, "fatigued_kj");
    assert.ok(sprintFatigued.durationMin >= 145);
    assert.ok(sprintFatigued.description.includes("Pre-charge aerobie SV1"));

    const longFatigued = buildWorkoutFromArchetype("LONG_RIDE_FUELING", {
      durationMin: 240,
      placementMode: "fatigued_kj",
      effortSignature: "steady_tte",
      athleteProfile: sampleProfile,
    });
    assert.equal(longFatigued.transferApplied.placementMode, "fatigued_kj");
    assert.ok(longFatigued.description.includes("Fin de sortie Tempo TTE continu"));
    assert.ok(longFatigued.transferApplied.preloadKjEstimated >= 2000);
  });

  it("computeHorizonTrajectory applique periodizationRhythm (2:1 et block_issurin) et volumeDirective", () => {
    // 1. 2:1 + consolidate
    const traj21 = computeHorizonTrajectory({
      currentCtl: 90,
      currentAtl: 88,
      nowIso: "2026-11-26T08:00:00Z",
      athleteProfile: { age: 30, ftpW: 360 },
      athleteFootprint: sampleFootprint,
      trainingBlueprint: {
        engineDirectives: {
          stimulusPlacement: "mixed",
          preloadKjTarget: 1850,
          effortSignature: "steady_tte",
          primaryLimiter: "sv2_tte",
          periodizationRhythm: "2:1",
          intensityModel: "PYRAMIDAL",
          volumeDirective: {
            strategy: "consolidate",
            baselineHours: 22,
            targetWeeklyHours: 20,
            maxWeeklyRampPct: 6,
          },
          holisticQuotas: {
            kboxPerWeek: 1,
            mobilityPerWeek: 3,
            breathRecoveryPerWeek: 3,
            mentalPerWeek: 2,
          },
        },
      },
    });
    assert.equal(traj21.cyclePattern, "2:1");
    assert.equal(traj21.weeks[2].isDeload, true);
    assert.ok(traj21.activeDirectives && traj21.activeDirectives.periodizationRhythm === "2:1");
    assert.ok(traj21.evolutionDelta.targetHours < 22, "consolidate doit alléger légèrement le volume");

    // 2. block_issurin + build
    const trajIssurin = computeHorizonTrajectory({
      currentCtl: 90,
      currentAtl: 88,
      nowIso: "2026-11-26T08:00:00Z",
      athleteProfile: { age: 30, ftpW: 360 },
      athleteFootprint: sampleFootprint,
      trainingBlueprint: {
        engineDirectives: {
          stimulusPlacement: "fatigued_kj",
          preloadKjTarget: 2200,
          effortSignature: "stochastic_surges",
          primaryLimiter: "durability_kj",
          periodizationRhythm: "block_issurin",
          intensityModel: "POLARIZED",
          volumeDirective: {
            strategy: "build",
            baselineHours: 22,
            targetWeeklyHours: 26,
            maxWeeklyRampPct: 8,
          },
          holisticQuotas: {
            kboxPerWeek: 2,
            mobilityPerWeek: 4,
            breathRecoveryPerWeek: 4,
            mentalPerWeek: 2,
          },
        },
      },
    });
    assert.equal(trajIssurin.cyclePattern, "block_issurin");
    assert.equal(trajIssurin.weeks[0].issurinBlock, "Accumulation");
    assert.equal(trajIssurin.weeks[1].issurinBlock, "Transmutation");
    assert.equal(trajIssurin.weeks[2].issurinBlock, "Réalisation");
    assert.ok(trajIssurin.weeks[2].durationMinTarget < trajIssurin.weeks[0].durationMinTarget);
  });

  it("generateWeeklyDraft transfère mixed/fatigued_kj, primaryLimiter, intensityModel et holisticQuotas dans blueprintTransfer", () => {
    const blueprint = {
      engineDirectives: {
        stimulusPlacement: "mixed",
        preloadKjTarget: 1950,
        effortSignature: "steady_tte",
        primaryLimiter: "sv2_tte",
        periodizationRhythm: "3:1",
        intensityModel: "PYRAMIDAL",
        volumeDirective: {
          strategy: "maintain",
          baselineHours: 22,
          targetWeeklyHours: 22,
          maxWeeklyRampPct: 5,
        },
        holisticQuotas: {
          kboxPerWeek: 1,
          mobilityPerWeek: 3,
          breathRecoveryPerWeek: 3,
          mentalPerWeek: 2,
        },
      },
    };

    const traj = computeHorizonTrajectory({
      currentCtl: 90,
      currentAtl: 88,
      nowIso: "2026-11-26T08:00:00Z",
      athleteProfile: { age: 30, ...sampleProfile },
      athleteFootprint: sampleFootprint,
      trainingBlueprint: blueprint,
    });

    const avail = {
      id: "tpl_bp",
      days: {
        mon: { availableMinutes: 180, allowedSports: ["Ride", "WeightTraining"], equipment: { ht: true, kbox: true, outdoor: true } },
        tue: { availableMinutes: 180, allowedSports: ["Ride"], equipment: { ht: true, kbox: false, outdoor: true } },
        wed: { availableMinutes: 210, allowedSports: ["Ride", "WeightTraining"], equipment: { ht: true, kbox: true, outdoor: true } },
        thu: { availableMinutes: 180, allowedSports: ["Ride"], equipment: { ht: true, kbox: false, outdoor: true } },
        fri: { availableMinutes: 150, allowedSports: ["Ride"], equipment: { ht: true, kbox: false, outdoor: true } },
        sat: { availableMinutes: 300, allowedSports: ["Ride"], equipment: { ht: true, kbox: false, outdoor: true } },
        sun: { availableMinutes: 270, allowedSports: ["Ride"], equipment: { ht: true, kbox: false, outdoor: true } },
      },
    };

    const draft = generateWeeklyDraft({
      weekIso: "2026-W49",
      trajectoryContext: traj,
      availabilityTemplate: avail,
      readinessResult: {
        tier: "GREEN_NOMINAL",
        effectiveDecision: "GREEN_NOMINAL",
        volumeMultiplier: 1.0,
        maxAllowedIntensityTier: 3,
        gates: {},
      },
      athleteProfile: sampleProfile,
      athleteFootprint: sampleFootprint,
      trainingBlueprint: blueprint,
    });

    // intensityModel forcé par blueprint (PYRAMIDAL)
    assert.equal(draft.modelType, "PYRAMIDAL");

    // primaryLimiter sv2_tte + steady_tte -> présence de THRESHOLD_SV2 en Seuil TTE
    const keySessions = draft.sessions.filter(
      (s) => s.category === "WORKOUT" && (s.intensityTier ?? 0) >= 2
    );
    assert.ok(keySessions.length >= 2);
    assert.ok(keySessions.some((s) => s.archetypeId === "THRESHOLD_SV2"));

    // stimulusPlacement === "mixed" -> au moins 1 séance clé fatigued_kj ET 1 séance clé fresh
    const fatiguedKeys = keySessions.filter(
      (s) => s.transferApplied?.placementMode === "fatigued_kj"
    );
    const freshKeys = keySessions.filter(
      (s) => s.transferApplied?.placementMode === "fresh"
    );
    assert.ok(fatiguedKeys.length >= 1, "mixed doit placer au moins 1 séance clé en fatigued_kj");
    assert.ok(freshKeys.length >= 1, "mixed doit garder au moins 1 séance clé en fresh");

    // holisticQuotas respectés
    const bt = draft.summary.blueprintTransfer;
    assert.ok(bt && bt.active === true);
    assert.equal(bt.intensityModel, "PYRAMIDAL");
    assert.equal(bt.holisticQuotasPlaced.kboxPerWeek, 1);
    assert.ok(bt.holisticQuotasPlaced.mobilityPerWeek >= 3);
    assert.ok(bt.holisticQuotasPlaced.breathRecoveryPerWeek >= 3);
    assert.ok(bt.holisticQuotasPlaced.mentalPerWeek >= 2);

    // evolutionNote enrichie par le Cadre
    assert.ok(
      keySessions.some((s) => s.evolutionNote.includes("Cadre :")),
      "evolutionNote doit refléter le Cadre d'Entraînement"
    );

    // overrideModelType: true respecte le modèle passé explicitement
    const overridden = generateWeeklyDraft({
      weekIso: "2026-W49",
      trajectoryContext: traj,
      availabilityTemplate: avail,
      modelType: "POLARIZED",
      overrideModelType: true,
      athleteProfile: sampleProfile,
      athleteFootprint: sampleFootprint,
      trainingBlueprint: blueprint,
    });
    assert.equal(overridden.modelType, "POLARIZED");
  });
});
