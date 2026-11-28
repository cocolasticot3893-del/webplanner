import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  INTERFERENCE_MATRIX,
  allocateWeeklyPlan,
  computeDecoupledAcwr,
  computeFosterMonotonyStrain,
  computeMultidimensionalReadiness,
  computeQuinzaineBasket,
  evaluateDirectionalInterference,
  generateQuinzaineDraft,
  generateWeeklyDraft,
  pruneQuinzaineByMed,
  recalibrateDraftForToday,
  resolveDissociatedArbitration,
} from "../plannerEngine.js";

function makeBaseDays(overrides = {}) {
  const dates = [
    "2026-11-30",
    "2026-12-01",
    "2026-12-02",
    "2026-12-03",
    "2026-12-04",
    "2026-12-05",
    "2026-12-06",
  ];
  return dates.map((dateISO, dayIndex) => ({
    dayIndex,
    dateISO,
    maxMinutes: 120,
    allowedSports: ["Ride", "WeightTraining"],
    availableEquipment: ["kbox"],
    cognitiveLoadExpected: 25,
    startHourDefault: 18,
    ...(overrides[dayIndex] ?? {}),
  }));
}

function makeMulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("Lot 2A — solveur combinatoire exact, unification horaire, constraintAudit & decisionLog", () => {
  it("évalue la frontière exacte 30h00 vs 29h30 (kBox -> SV2+) à la minute près (startMinute)", () => {
    // Locked kBox le lundi à 14:30 (h = 14.5).
    // Mardi seul créneau SV2+ possible à 20:00 (h = 24 + 20 = 44.0 => écart = 29.5h < 30h -> interdit)
    const days29h30 = makeBaseDays({
      0: { startHourDefault: 14, maxMinutes: 120, allowedSports: ["WeightTraining"], availableEquipment: ["kbox"] },
      1: { startHourDefault: 20, maxMinutes: 90, allowedSports: ["Ride"], availableEquipment: [] },
      2: { maxMinutes: 0, availableEquipment: [] },
      3: { maxMinutes: 0, availableEquipment: [] },
      4: { maxMinutes: 0, availableEquipment: [] },
      5: { maxMinutes: 0, availableEquipment: [] },
      6: { maxMinutes: 0, availableEquipment: [] },
    });
    const res29h30 = allocateWeeklyPlan({
      targets: { tssTarget: 150, durationMinTarget: 120, kboxCount: 1, minRestDays: 0, maxAllowedIntensityTier: 3, zoneRatio: [0.8, 0.0, 0.2] },
      days: days29h30,
      lockedEvents: [
        { dayIndex: 0, type: "KBOX_STRENGTH", sport: "WeightTraining", intensityTier: 0, isEccentricKbox: true, durationMin: 45, tss: 33, startHour: 14, startMinute: 30 },
      ],
    });
    assert.equal(res29h30.summary.keysPlaced, 0);

    // Même verrou kBox à 14:00 (h = 14.0) => écart = 30.0h exact -> SV2+ autorisée !
    const res30h00 = allocateWeeklyPlan({
      targets: { tssTarget: 150, durationMinTarget: 120, kboxCount: 1, minRestDays: 0, maxAllowedIntensityTier: 3, zoneRatio: [0.8, 0.0, 0.2] },
      days: days29h30,
      lockedEvents: [
        { dayIndex: 0, type: "KBOX_STRENGTH", sport: "WeightTraining", intensityTier: 0, isEccentricKbox: true, durationMin: 45, tss: 33, startHour: 14, startMinute: 0 },
      ],
    });
    assert.equal(res30h00.summary.keysPlaced, 1);
  });

  it("empêche une séance KEY_Z3 d'affamer le dernier créneau kBox admissible (backtracking)", () => {
    // Seul mercredi (dayIndex=2) possède l'équipement kBox.
    // Lundi (0) a cogLoad=0 (très attractif pour KEY_Z3 en glouton si mardi avait été choisi, mais ici mardi (1) a cogLoad=0 et 24h de mercredi -> bloquerait kBox).
    const days = makeBaseDays({
      0: { cognitiveLoadExpected: 40, availableEquipment: [] },
      1: { cognitiveLoadExpected: 0, availableEquipment: [] },
      2: { cognitiveLoadExpected: 20, allowedSports: ["WeightTraining"], availableEquipment: ["kbox"] },
      3: { cognitiveLoadExpected: 10, availableEquipment: [] },
      4: { cognitiveLoadExpected: 30, availableEquipment: [] },
      5: { cognitiveLoadExpected: 20, availableEquipment: [] },
      6: { cognitiveLoadExpected: 20, availableEquipment: [] },
    });
    const res = allocateWeeklyPlan({
      targets: {
        tssTarget: 420,
        durationMinTarget: 420,
        kboxCount: 1,
        minRestDays: 1,
        maxAllowedIntensityTier: 3,
        zoneRatio: [0.8, 0.0, 0.2],
      },
      days,
    });
    assert.equal(res.summary.kboxPlaced, 1);
    assert.equal(res.constraintAudit.violations.length, 0);
    assert.ok(Array.isArray(res.decisionLog) && res.decisionLog.length > 0);
  });

  it("garantit minRestDays sous semaine dense lorsque réalisable", () => {
    const days = makeBaseDays({
      0: { maxMinutes: 90 },
      1: { maxMinutes: 90 },
      2: { maxMinutes: 90 },
      3: { maxMinutes: 90 },
      4: { maxMinutes: 90 },
      5: { maxMinutes: 150 },
      6: { maxMinutes: 150 },
    });
    const res = allocateWeeklyPlan({
      targets: {
        tssTarget: 450,
        durationMinTarget: 450,
        kboxCount: 2,
        minRestDays: 2,
        maxAllowedIntensityTier: 3,
      },
      days,
    });
    const freeDays = res.days.filter((d) => d.events.length === 0).length;
    assert.ok(freeDays >= 2, `Attendu >= 2 jours OFF, obtenu ${freeDays}`);
    assert.equal(res.constraintAudit.violations.filter((v) => v.rule === "MIN_REST_DAYS").length, 0);
  });

  it("audite les lockedEvents en conflit sans jamais les déplacer", () => {
    const days = makeBaseDays();
    const res = allocateWeeklyPlan({
      targets: { tssTarget: 350, durationMinTarget: 350, kboxCount: 1, minRestDays: 1 },
      days,
      lockedEvents: [
        { dayIndex: 1, type: "KEY_Z3", sport: "Ride", intensityTier: 3, durationMin: 60, tss: 80, startHour: 18, startMinute: 0 },
        { dayIndex: 2, type: "KEY_Z2", sport: "Ride", intensityTier: 2, durationMin: 60, tss: 70, startHour: 18, startMinute: 0 },
      ],
    });
    assert.ok(res.constraintAudit.lockedConflicts.some((c) => c.rule === "KEY_48H"));
    assert.ok(res.days[1].events.some((e) => e.locked && e.type === "KEY_Z3"));
    assert.ok(res.days[2].events.some((e) => e.locked && e.type === "KEY_Z2"));
  });

  it("attache constraintAudit et decisionLog sur generateWeeklyDraft et recalibrateDraftForToday", () => {
    const draft = generateWeeklyDraft({
      weekIso: "2026-W49",
      availability: makeBaseDays(),
      trajectoryContext: { targetWeeklyTss: 380, targetWeeklyMinutes: 360, currentCtl: 55 },
      readinessResult: { maxAllowedIntensityTier: 3, volumeMultiplier: 1.0 },
    });
    assert.ok(draft.constraintAudit && Array.isArray(draft.constraintAudit.violations));
    assert.ok(Array.isArray(draft.decisionLog) && draft.decisionLog.length > 0);

    const recal = recalibrateDraftForToday({
      weeklyDraft: draft,
      todayIso: draft.sessions[0]?.date ?? "2026-11-30",
      readinessResult: {
        maxAllowedIntensityTier: 1,
        volumeMultiplier: 0.7,
        gates: { blockRunAndPlyo: false },
        reason: "Veto Z-score HRV",
      },
    });
    assert.ok(Array.isArray(recal.decisionLog));
    assert.ok(Array.isArray(recal.updatedDraft.decisionLog));
  });

  it("fuzzing déterministe (300 semaines aléatoires) : 100 % des invariants respectés si violations vide", () => {
    const rand = makeMulberry32(20261128);
    let zeroViolationWeeks = 0;

    for (let w = 0; w < 300; w++) {
      const minRestDays = rand() < 0.5 ? 1 : 2;
      const kboxCount = Math.floor(rand() * 3); // 0..2
      const tssTarget = 220 + Math.floor(rand() * 350);
      const durationMinTarget = 240 + Math.floor(rand() * 360);

      const days = makeBaseDays();
      for (let d = 0; d < 7; d++) {
        const isZero = rand() < 0.12;
        days[d].maxMinutes = isZero ? 0 : 60 + Math.floor(rand() * 140);
        days[d].cognitiveLoadExpected = Math.floor(rand() * 85);
        days[d].startHourDefault = 7 + Math.floor(rand() * 13);
        days[d].availableEquipment = rand() < 0.75 ? ["kbox"] : [];
      }

      const lockedEvents = [];
      if (rand() < 0.45) {
        const ld = Math.floor(rand() * 7);
        if (days[ld].maxMinutes >= 60) {
          const isKboxLock = rand() < 0.3 && days[ld].availableEquipment.includes("kbox");
          lockedEvents.push({
            dayIndex: ld,
            type: isKboxLock ? "KBOX_STRENGTH" : "KEY_Z3",
            sport: isKboxLock ? "WeightTraining" : "Ride",
            intensityTier: isKboxLock ? 0 : 3,
            isEccentricKbox: isKboxLock,
            durationMin: 45,
            tss: isKboxLock ? 33 : 65,
            startHour: days[ld].startHourDefault,
            startMinute: rand() < 0.5 ? 0 : 30,
          });
        }
      }

      const res = allocateWeeklyPlan({
        targets: {
          tssTarget,
          durationMinTarget,
          kboxCount,
          minRestDays,
          maxAllowedIntensityTier: 3,
        },
        days,
        lockedEvents,
      });

      // Verrous toujours intacts et 0 min sur jour bloqué
      for (const le of lockedEvents) {
        assert.ok(
          res.days[le.dayIndex].events.some((e) => e.locked && e.type === le.type),
          `Semaine ${w}: verrou perdu jour ${le.dayIndex}`
        );
      }
      for (let d = 0; d < 7; d++) {
        if (days[d].maxMinutes === 0) {
          const totalMin = res.days[d].events.reduce((s, e) => s + e.durationMin, 0);
          assert.equal(totalMin, 0, `Semaine ${w}: séance sur jour bloqué ${d}`);
        }
      }

      if (res.constraintAudit.violations.length === 0) {
        zeroViolationWeeks += 1;
        const freeDays = res.days.filter((d) => d.events.length === 0).length;
        assert.ok(
          freeDays >= minRestDays,
          `Semaine ${w}: minRestDays violé (${freeDays} < ${minRestDays})`
        );

        const absH = (dIdx, ev) => dIdx * 24 + (ev.startHour ?? 18) + (ev.startMinute ?? 0) / 60;
        const nonLockedKeys = [];
        const allTier3 = [];
        const allKbox = [];
        for (const ds of res.days) {
          for (const ev of ds.events) {
            const h = absH(ds.dayIndex, ev);
            if (!ev.locked && (ev.intensityTier ?? 0) >= 2) nonLockedKeys.push(h);
            if (ev.intensityTier === 3) allTier3.push({ h, locked: Boolean(ev.locked) });
            if (ev.isEccentricKbox) allKbox.push({ h, locked: Boolean(ev.locked) });
          }
        }
        for (let i = 0; i < nonLockedKeys.length; i++) {
          for (let j = i + 1; j < nonLockedKeys.length; j++) {
            assert.ok(
              Math.abs(nonLockedKeys[i] - nonLockedKeys[j]) >= 48 - 1e-6,
              `Semaine ${w}: écart clés < 48h`
            );
          }
        }
        for (const kb of allKbox) {
          for (const t3 of allTier3) {
            if (kb.locked && t3.locked) continue;
            const delta = t3.h - kb.h;
            if (delta >= 0) {
              assert.ok(
                delta >= 30 - 1e-6,
                `Semaine ${w}: écart kBox->SV2+ < 30h (${delta}h)`
              );
            } else {
              assert.ok(
                -delta >= 4.5 - 1e-6,
                `Semaine ${w}: écart SV2+->kBox < 4.5h (${-delta}h)`
              );
            }
          }
        }
      }
    }

    assert.ok(zeroViolationWeeks > 100, `Trop peu de semaines sans violation: ${zeroViolationWeeks}`);
  });

  it("Lot 2B — expose searchTruncated et priorise keyCount > kboxCount sous contrainte stricte", () => {
    // 2 jours dispo uniquement (Lun & Mar), minRestDays=5 -> au plus 2 jours actifs.
    // On demande 1 clé + 1 kBox, mais sur 1 seul jour dispo (Lun uniquement, minRestDays=6, 60 min):
    // keyCount doit primer sur kboxCount.
    const days = makeBaseDays({
      0: { maxMinutes: 60, allowedSports: ["Ride", "WeightTraining"], availableEquipment: ["kbox"] },
      1: { maxMinutes: 0, availableEquipment: [] },
      2: { maxMinutes: 0, availableEquipment: [] },
      3: { maxMinutes: 0, availableEquipment: [] },
      4: { maxMinutes: 0, availableEquipment: [] },
      5: { maxMinutes: 0, availableEquipment: [] },
      6: { maxMinutes: 0, availableEquipment: [] },
    });
    const res = allocateWeeklyPlan({
      targets: { tssTarget: 120, durationMinTarget: 60, kboxCount: 1, minRestDays: 6, maxAllowedIntensityTier: 3 },
      days,
    });
    assert.equal(typeof res.constraintAudit.searchTruncated, "boolean");
    assert.equal(res.constraintAudit.searchTruncated, false);
    assert.equal(res.summary.keysPlaced, 1);
    assert.equal(res.summary.kboxPlaced, 0);
  });

  it("Lot 2B — ACWR découplé et Monotonie/Strain de Foster (y compris sigma=0 et charge nulle)", () => {
    // 21 jours chroniques à 50 TSS/j, 7 jours aigus à 75 TSS/j => ACWR découplé = 75 / 50 = 1.5
    const loads = [...Array(21).fill(50), ...Array(7).fill(75)];
    const acwr = computeDecoupledAcwr(loads);
    assert.equal(acwr.acuteAvg, 75);
    assert.equal(acwr.chronicAvg, 50);
    assert.equal(acwr.acwrDecoupled, 1.5);

    // Plancher 20 si chronique = 0 ou NaN
    const acwrFloor = computeDecoupledAcwr([NaN, 0, 40]);
    assert.ok(Number.isFinite(acwrFloor.acwrDecoupled));

    // Foster sigma = 0 (charge constante non nulle) -> monotonie bornée à 10.0, alerte true
    const constFoster = computeFosterMonotonyStrain([50, 50, 50, 50, 50, 50, 50]);
    assert.equal(constFoster.fosterMonotony, 10.0);
    assert.equal(constFoster.fosterStrain, 3500);
    assert.equal(constFoster.monotonyAlert, true);

    // Foster charge nulle -> 0, alerte false
    const zeroFoster = computeFosterMonotonyStrain([0, 0, 0, 0, 0, 0, 0]);
    assert.equal(zeroFoster.fosterMonotony, 0);
    assert.equal(zeroFoster.fosterStrain, 0);
    assert.equal(zeroFoster.monotonyAlert, false);
  });

  it("Lot 2B — Z-scores Handgrip/PVT dans computeMultidimensionalReadiness (présents vs null)", () => {
    const baseline = {
      HandgripMean: { count: 30, median: 50, mad: 2 },
      PvtMedian: { count: 30, median: 230, mad: 10 },
      PvtLapses: { count: 30, median: 0, mad: 0.5 },
    };
    const rWith = computeMultidimensionalReadiness({
      todayWellness: { hrv: 65, handgripMax: 52, pvtMedianMs: 225, pvtLapses: 0 },
      baselineStats60d: baseline,
    });
    const rDegraded = computeMultidimensionalReadiness({
      todayWellness: { hrv: 65, handgripMax: 38, pvtMedianMs: 290, pvtLapses: 6 },
      baselineStats60d: baseline,
    });
    const rNull = computeMultidimensionalReadiness({
      todayWellness: { hrv: 65, handgripMax: null, pvtMedianMs: null, pvtLapses: null },
      baselineStats60d: baseline,
    });
    assert.ok(rWith.subScores.snc !== null);
    assert.ok(rDegraded.subScores.snc < rWith.subScores.snc);
    assert.equal(rNull.subScores.snc, null);
    assert.ok(Number.isFinite(rNull.score));
  });

  it("Lot 3A — matrice d'interférence asymétrique (4.5h Profil A, 18h >3000kJ, 30h kBox->KEY, modes dégradés)", () => {
    assert.ok(INTERFERENCE_MATRIX.KEY_RIDE_LOW_KJ_TO_KBOX_HEAVY.minHours === 4.5);
    // KEY_RIDE <= 3000 kJ & WBLT vert -> KBOX_HEAVY autorisé à 4.5h
    const profA = evaluateDirectionalInterference(
      { kind: "KEY_RIDE", h: 8, workKj: 1800 },
      { kind: "KBOX_HEAVY", h: 12.5 },
      { wbltAlert: false }
    );
    assert.equal(profA.allowed, true);
    assert.equal(profA.profile, "PROFIL_A");

    // KEY_RIDE > 3000 kJ -> KBOX_HEAVY bloqué < 18h avec mode dégradé
    const highKj = evaluateDirectionalInterference(
      { kind: "KEY_RIDE", h: 8, workKj: 3400 },
      { kind: "KBOX_HEAVY", h: 16 },
      { wbltAlert: false }
    );
    assert.equal(highKj.allowed, false);
    assert.equal(highKj.minHours, 18);
    assert.ok(String(highKj.degradedMode).includes("Overcoming Isometrics"));

    // KBOX_HEAVY -> KEY_RIDE bloqué < 30h (strict)
    const revBlocked = evaluateDirectionalInterference(
      { kind: "KBOX_HEAVY", h: 18 },
      { kind: "KEY_RIDE", h: 42 }
    );
    assert.equal(revBlocked.allowed, false);
    assert.equal(revBlocked.minHours, 30);

    // KBOX_HEAVY -> CWI_COLD < 6h -> mode dégradé Dive Reflex / KAATSU
    const cwiDeg = evaluateDirectionalInterference(
      { kind: "KBOX_HEAVY", h: 10 },
      { kind: "CWI_COLD", h: 12 }
    );
    assert.equal(cwiDeg.allowed, false);
    assert.ok(String(cwiDeg.degradedMode).includes("Dive Reflex"));
  });

  it("Lot 3A — cohérence TSS/Volume unique et génération sur semaine courante partielle", () => {
    const draft = generateWeeklyDraft({
      weekIso: "2026-W49",
      todayIso: "2026-12-05", // Samedi de W49 -> reste Samedi & Dimanche
      availabilityTemplate: {
        days: {
          mon: { availableMinutes: 90, allowedSports: ["Ride"], equipment: { ht: true, kbox: false, outdoor: true } },
          tue: { availableMinutes: 90, allowedSports: ["Ride"], equipment: { ht: true, kbox: false, outdoor: true } },
          wed: { availableMinutes: 90, allowedSports: ["Ride"], equipment: { ht: true, kbox: false, outdoor: true } },
          thu: { availableMinutes: 90, allowedSports: ["Ride"], equipment: { ht: true, kbox: false, outdoor: true } },
          fri: { availableMinutes: 90, allowedSports: ["Ride"], equipment: { ht: true, kbox: false, outdoor: true } },
          sat: { availableMinutes: 150, allowedSports: ["Ride"], equipment: { ht: true, kbox: false, outdoor: true } },
          sun: { availableMinutes: 150, allowedSports: ["Ride"], equipment: { ht: true, kbox: false, outdoor: true } },
        },
      },
      trajectoryContext: { targetWeeklyTss: 420, targetWeeklyMinutes: 420, currentCtl: 55 },
      readinessResult: { maxAllowedIntensityTier: 3, volumeMultiplier: 1.0 },
    });

    const workouts = draft.sessions.filter((s) => s.category !== "NOTE");
    assert.ok(workouts.length > 0, "Doit planifier des séances sur les jours restants");
    for (const w of workouts) {
      assert.ok(w.date >= "2026-12-05", `Aucune séance ne doit être dans le passé: ${w.date}`);
    }
    const sumTss = workouts.reduce((a, s) => a + Math.round(s.icu_training_load ?? 0), 0);
    assert.equal(draft.summary.totalTss, sumTss);
    assert.equal(draft.summary.baselineComparison.plannedTss, sumTss);
  });

  it("Lot 3B — Panier de quinzaine WAVE_3D, WAVE_4D et POLARIZED_Q (12j actifs + 2-3j repos) & zéro empilement heat+hypoxia", () => {
    for (const waveProfile of ["WAVE_3D", "WAVE_4D", "POLARIZED_Q"]) {
      const q = generateQuinzaineDraft({
        startDateIso: "2026-11-30",
        totalDays: 14,
        restDays: 2,
        waveProfile,
        monthlyLeverPriorities: {
          kbox: "PRIORITY",
          heat: "PRIORITY",
          rmt: "MAINTENANCE",
          cwi: "MAINTENANCE",
          hypoxia: "MAINTENANCE",
        },
      });
      assert.equal(q.dates.length, 14);
      assert.equal(q.quinzaineBasket.activeDays, 12);
      assert.equal(q.quinzaineBasket.restDays, 2);
      assert.equal(q.quinzaineBasket.allostaticCapActive, true);
      // Plafond allostatique : leviers MAINTENANCE réduits à leur borne basse
      assert.equal(q.quinzaineBasket.targets.rmt, 1);
      assert.equal(q.quinzaineBasket.targets.hypoxia, 1);

      // Jours de repos fin de quinzaine strictement vides
      const restDates = new Set(q.dates.slice(12));
      for (const s of q.sessions) {
        assert.equal(restDates.has(s.date), false, `Séance sur jour de repos ${s.date}`);
      }

      // Zéro empilement heat + hypoxia le même jour
      const byDate = new Map();
      for (const s of q.sessions) {
        const list = byDate.get(s.date) ?? [];
        list.push(s.kind);
        byDate.set(s.date, list);
      }
      for (const [d, kinds] of byDate.entries()) {
        assert.equal(
          kinds.includes("HEAT_CORE") && kinds.includes("HYPOXIA"),
          false,
          `Empilement interdit heat+hypoxia le ${d}`
        );
      }
    }
  });

  it("Lot 3B — Arbitrage dissocié SNA vs SNC/Tendon", () => {
    const sampleDraft = {
      sessions: [
        { date: "2026-12-01", kind: "RMT_ISOCAPNIC", name: "Isocapnic VIH" },
        { date: "2026-12-01", kind: "CWI_COLD", name: "CWI 10°C" },
        { date: "2026-12-01", kind: "KEY_RIDE", intensityTier: 3, name: "VO2max" },
        { date: "2026-12-01", kind: "KBOX_HEAVY", isEccentricKbox: true, durationMin: 45, name: "kBox4 Lourde" },
        { date: "2026-12-01", kind: "RUN_TRAIL", name: "Trail Sprint" },
      ],
    };

    const snaRed = resolveDissociatedArbitration({
      sna: "RED",
      snc: "GREEN",
      tendon: "GREEN",
      draft: sampleDraft,
    });
    assert.ok(snaRed.actions.includes("cut_isocapnic_vih"));
    assert.ok(snaRed.actions.includes("downgrade_cwi_to_dive_reflex"));
    assert.ok(snaRed.actions.includes("defer_sv2_vo2"));
    assert.ok(snaRed.actions.includes("allow_short_neural_kbox"));

    const sncRed = resolveDissociatedArbitration({
      sna: "GREEN",
      snc: "RED",
      tendon: "GREEN",
      draft: sampleDraft,
    });
    assert.ok(sncRed.actions.includes("downgrade_kbox_to_isometrics"));
    assert.ok(sncRed.actions.includes("cut_sprint_or_trail"));
  });

  it("Lot 3B — Coupe MED protège PRIORITY et élague MAINTENANCE dans l'ordre strict (CWI -> RMT -> kBox)", () => {
    const basket = computeQuinzaineBasket({
      kbox: "MAINTENANCE",
      rmt: "MAINTENANCE",
      cwi: "MAINTENANCE",
      heat: "PRIORITY",
      hypoxia: "MAINTENANCE",
    });
    const { basket: pruned, decisionLog } = pruneQuinzaineByMed(basket, "test_overflow");
    assert.equal(pruned.medPruned, true);
    assert.equal(pruned.targets.heat, 4, "Le levier PRIORITY (heat) doit être protégé");
    assert.deepEqual(
      decisionLog.map((d) => d.lever),
      ["cwi", "rmt", "kbox"]
    );
    assert.equal(pruned.targets.rmt, 1);
    assert.equal(pruned.targets.kbox, 1);
  });
});
