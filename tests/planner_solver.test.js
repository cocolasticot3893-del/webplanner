import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  allocateWeeklyPlan,
  computeDecoupledAcwr,
  computeFosterMonotonyStrain,
  computeMultidimensionalReadiness,
  generateWeeklyDraft,
  recalibrateDraftForToday,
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
  it("évalue la frontière exacte 36h00 vs 35h30 à la minute près (startMinute)", () => {
    // Locked SV2+ le lundi à 08:30 (h = 8.5).
    // Mardi seul créneau kBox possible à 20:00 (h = 24 + 20 = 44.0 => écart = 35.5h < 36h -> interdit)
    const days35h30 = makeBaseDays({
      0: { startHourDefault: 8, maxMinutes: 120, availableEquipment: [] },
      1: { startHourDefault: 20, maxMinutes: 90, allowedSports: ["WeightTraining"], availableEquipment: ["kbox"] },
      2: { maxMinutes: 0, availableEquipment: [] },
      3: { maxMinutes: 0, availableEquipment: [] },
      4: { maxMinutes: 0, availableEquipment: [] },
      5: { maxMinutes: 0, availableEquipment: [] },
      6: { maxMinutes: 0, availableEquipment: [] },
    });
    const res35h30 = allocateWeeklyPlan({
      targets: { tssTarget: 120, durationMinTarget: 120, kboxCount: 1, minRestDays: 0, maxAllowedIntensityTier: 3 },
      days: days35h30,
      lockedEvents: [
        { dayIndex: 0, type: "KEY_Z3", sport: "Ride", intensityTier: 3, durationMin: 60, tss: 75, startHour: 8, startMinute: 30 },
      ],
    });
    assert.equal(res35h30.summary.kboxPlaced, 0);
    assert.ok(res35h30.constraintAudit.violations.some((v) => v.rule === "KBOX_QUOTA"));

    // Même verrou à 08:00 (h = 8.0) => écart = 36.0h exact -> kBox autorisée !
    const res36h00 = allocateWeeklyPlan({
      targets: { tssTarget: 120, durationMinTarget: 120, kboxCount: 1, minRestDays: 0, maxAllowedIntensityTier: 3 },
      days: days35h30,
      lockedEvents: [
        { dayIndex: 0, type: "KEY_Z3", sport: "Ride", intensityTier: 3, durationMin: 60, tss: 75, startHour: 8, startMinute: 0 },
      ],
    });
    assert.equal(res36h00.summary.kboxPlaced, 1);
    assert.equal(res36h00.constraintAudit.violations.filter((v) => v.rule === "KBOX_QUOTA").length, 0);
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
            assert.ok(
              Math.abs(kb.h - t3.h) >= 36 - 1e-6,
              `Semaine ${w}: écart kBox/SV2+ < 36h`
            );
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
});
