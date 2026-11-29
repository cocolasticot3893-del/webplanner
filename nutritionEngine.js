/**
 * Moteur nutritionnel 24h « Fuel for the Work Required » (type Hexis) pour WebPlanner.
 * Périodisation glucidique dynamique (réel effectué <= J0 vs planifié, bonus veille J+1),
 * hydratation/sodium (avec majoration thermique) et assiettes strictement
 * végétariennes / pesco-végétariennes à haute biodisponibilité (zéro viande terrestre,
 * zéro gélatine animale).
 */

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const ISO_WEEK_RE = /^(\d{4})-W(0[1-9]|[1-4]\d|5[0-3])$/;

export const NUTRITION_DAY_TIERS = Object.freeze({
  HIGH_CARB_LOAD: Object.freeze({
    id: "HIGH_CARB_LOAD",
    label: "Haute Charge Glucidique",
    minGPerKg: 8.0,
    maxGPerKg: 10.5,
  }),
  PERF_MODERATE_HIGH: Object.freeze({
    id: "PERF_MODERATE_HIGH",
    label: "Performance Modérée–Haute",
    minGPerKg: 6.0,
    maxGPerKg: 8.0,
  }),
  AEROBIC_MODERATE: Object.freeze({
    id: "AEROBIC_MODERATE",
    label: "Aérobie Modéré",
    minGPerKg: 4.5,
    maxGPerKg: 6.0,
  }),
  RECOVERY_METABOLIC: Object.freeze({
    id: "RECOVERY_METABOLIC",
    label: "Récupération & Flexibilité Métabolique",
    minGPerKg: 3.5,
    maxGPerKg: 4.5,
  }),
});

function clamp(val, min, max) {
  return Math.min(max, Math.max(min, val));
}

function round1(val) {
  return Math.round(Number(val) * 10) / 10;
}

function round2(val) {
  return Math.round(Number(val) * 100) / 100;
}

function resolveWeekDatesFromKeyOrToday(weekKey, todayIso) {
  const m = ISO_WEEK_RE.exec(String(weekKey ?? "").trim());
  if (m) {
    const year = Number(m[1]);
    const week = Number(m[2]);
    const jan4 = new Date(Date.UTC(year, 0, 4));
    const jan4Day = jan4.getUTCDay() || 7;
    const mondayW1 = new Date(jan4.getTime());
    mondayW1.setUTCDate(jan4.getUTCDate() - (jan4Day - 1));
    const targetMon = new Date(mondayW1.getTime());
    targetMon.setUTCDate(mondayW1.getUTCDate() + (week - 1) * 7);
    return Array.from({ length: 7 }, (_, i) => {
      const d = new Date(targetMon.getTime());
      d.setUTCDate(targetMon.getUTCDate() + i);
      return d.toISOString().slice(0, 10);
    });
  }

  const safeToday = ISO_DATE_RE.test(String(todayIso).slice(0, 10))
    ? String(todayIso).slice(0, 10)
    : new Date().toISOString().slice(0, 10);
  const d = new Date(`${safeToday}T00:00:00Z`);
  const day = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() - (day - 1));
  return Array.from({ length: 7 }, (_, i) => {
    const cur = new Date(d.getTime());
    cur.setUTCDate(d.getUTCDate() + i);
    return cur.toISOString().slice(0, 10);
  });
}

function isStrengthOrKbox(item) {
  if (!item || typeof item !== "object") return false;
  return (
    item.type === "WeightTraining" ||
    item.archetypeId === "KBOX_STRENGTH" ||
    /kbox|excentrique|flywheel|force/i.test(String(item.name ?? ""))
  );
}

function isThermalSession(item) {
  if (!item || typeof item !== "object") return false;
  return (
    item.archetypeId === "HEAT_ACCLIMATION_CORE" ||
    /thermique|chaleur|core\s*38|heat/i.test(
      `${item.name ?? ""} ${item.description ?? ""}`
    )
  );
}

function computeActivityWorkKj(act, ftpW) {
  const sec = Math.max(0, Number(act?.moving_time ?? act?.elapsed_time ?? 0));
  const physMaxKj =
    sec > 0 && !isStrengthOrKbox(act)
      ? Math.round((ftpW * 1.15 * sec) / 1000)
      : Infinity;

  const joules = Number(act?.icu_joules ?? act?.work ?? 0);
  if (Number.isFinite(joules) && joules > 1000) {
    // Certains exports Intervals.icu fournissent `work` déjà en kJ (< 20000) plutôt qu'en Joules
    const rawKj = joules > 20000 ? Math.round(joules / 1000) : Math.round(joules);
    return Math.min(rawKj, physMaxKj);
  }
  if (sec <= 0) return 0;
  if (isStrengthOrKbox(act)) {
    return Math.round((sec / 60) * 4.5);
  }
  const avgW = Number(act?.average_watts ?? act?.icu_weighted_avg_watts ?? 0);
  if (Number.isFinite(avgW) && avgW > 40) {
    return Math.min(Math.round((avgW * sec) / 1000), physMaxKj);
  }
  const tss = Number(act?.icu_training_load ?? 0);
  const rawIf =
    Number(act?.icu_intensity) > 2
      ? Number(act.icu_intensity) / 100
      : Number(act?.icu_intensity) > 0
        ? Number(act.icu_intensity)
        : tss > 0
          ? Math.sqrt((tss * 36) / sec)
          : 0.68;
  const CYCLING_VARIABILITY_INDEX = 1.08;
  return Math.min(
    Math.round(((ftpW * clamp(rawIf, 0.5, 1.15)) / CYCLING_VARIABILITY_INDEX * sec) / 1000),
    physMaxKj
  );
}

/**
 * Déduplique les activités d'une même journée (même id ou doublon multi-capteurs
 * Garmin/Zwift démarré à < 15 min d'écart avec durée similaire ±15 %).
 */
function deduplicateDayActivities(activities) {
  const seenIds = new Set();
  const kept = [];
  for (const act of activities) {
    if (!act || typeof act !== "object") continue;
    const id = act.id != null ? String(act.id).trim() : "";
    if (id && seenIds.has(id)) continue;

    const startMs = Date.parse(String(act.start_date_local ?? act.start_date ?? ""));
    const durSec = Math.max(0, Number(act.moving_time ?? act.elapsed_time ?? 0));
    const isDuplicateSlot = kept.some((prev) => {
      const prevStartMs = Date.parse(String(prev.start_date_local ?? prev.start_date ?? ""));
      const prevDurSec = Math.max(0, Number(prev.moving_time ?? prev.elapsed_time ?? 0));
      if (!Number.isFinite(startMs) || !Number.isFinite(prevStartMs)) return false;
      const closeStart = Math.abs(startMs - prevStartMs) <= 15 * 60 * 1000;
      const maxDur = Math.max(durSec, prevDurSec, 1);
      const similarDur = Math.abs(durSec - prevDurSec) / maxDur <= 0.15;
      return closeStart && similarDur;
    });
    if (isDuplicateSlot) continue;

    if (id) seenIds.add(id);
    kept.push(act);
  }
  return kept;
}

function computePlannedSessionWorkKj(session, ftpW) {
  if (!session || session.category === "NOTE" || session.skipped === true) {
    return 0;
  }
  const min = Math.max(0, Number(session.durationMin) || 0);
  if (min <= 0) return 0;
  if (isStrengthOrKbox(session)) {
    return Math.round(min * 4.5);
  }
  const sec = min * 60;
  const tss = Number(session.icu_training_load ?? 0);
  const rawIf =
    Number.isFinite(tss) && tss > 0
      ? Math.sqrt((tss * 36) / sec)
      : Number(session.estimatedIf) || 0.7;
  const estIf = clamp(rawIf, 0.5, 1.15);
  const CYCLING_VARIABILITY_INDEX = 1.08;
  return Math.round((((ftpW * estIf) / CYCLING_VARIABILITY_INDEX) * sec) / 1000);
}

function buildPescoVegMealTiming({
  tierId,
  durationMin,
  hasKbox,
  hasHeat,
  nextDayPreloadBonus,
  carbsG,
  proteinG,
  waterLiters,
  sodiumMg,
}) {
  const intraCarbsGPerH =
    durationMin >= 150 ? 85 : durationMin >= 90 ? 70 : durationMin >= 60 ? 45 : 0;

  const preWorkout =
    durationMin >= 90 || tierId === "HIGH_CARB_LOAD"
      ? "2h30 avant : flocons d'avoine (80–100 g) + skyr ou kéfir + banane mûre + 1 c.s. miel (zéro fibre lourde juste avant départ)."
      : durationMin >= 45
        ? "1h30–2h avant : pain au levain + œuf mollet ou fromage frais + compote sans sucres ajoutés."
        : "Journée calme / récup : œufs brouillés + avocat + pain intégral (faible charge glycémique matinale).";

  const intraWorkout =
    intraCarbsGPerH > 0
      ? `Bidon Malto:Fructose (ratio 1:0.8, zéro gélatine) à ${intraCarbsGPerH} g/h + ${hasHeat ? "900" : "550"} mg sodium/L${durationMin >= 180 ? " (pâte de dattes/banane en renfort)" : ""}.`
      : "Eau pure ou électrolytes sans sucres (< 60 min).";

  const postProteinTarget = hasKbox ? "35–40 g" : "25–30 g";
  const postWorkout60m = hasKbox
    ? `Fenêtre < 45 min : shake whey végétarienne/œuf ou kéfir enrichi (${postProteinTarget} protéines haute leucine) + riz basmati/patate douce (pas d'AINS ni bain froid <4h).`
    : durationMin >= 90
      ? `Fenêtre < 60 min : ${postProteinTarget} protéines (skyr + graines de chanvre ou tofu soyeux) + glucides rapides (riz basmati / sarrasin / fruits).`
      : "Repas normal riche en protéines laitières/végétales + légumes colorés.";

  const dailyPlatesPescoVeg = [
    `Assiette midi : quinoa ou riz basmati (${tierId === "HIGH_CARB_LOAD" ? "portion double" : "portion modérée"}) + tofu lactofermenté ou tempeh rôti + légumes vapeur + huile d'olive.`,
    `Assiette soir${nextDayPreloadBonus ? " (Pré-charge glycogénique J+1)" : ""} : filets de maquereau / sardines / saumon sauvage (oméga-3 EPA/DHA) ou 3 œufs bio + patate douce & sarrasin${nextDayPreloadBonus ? " + compote/riz au lait végétal" : " + brocolis/épinards"}.`,
    `Total cible 24h : ${carbsG} g glucides · ${proteinG} g protéines (pesco-végétarien) · ${waterLiters} L eau · ${sodiumMg} mg Na+.`,
  ];

  return {
    preWorkout,
    intraWorkout,
    postWorkout60m,
    dailyPlatesPescoVeg,
  };
}

/**
 * Calcule le plan nutritionnel 24h sur 7 jours selon « Fuel for the Work Required »,
 * en combinant le réel effectué (<= J0) et le planifié, avec anticipation J+1.
 * @param {object} [params={}]
 */
export function computeWeeklyNutritionPlan({
  weeklyDraft = null,
  completedActivities = [],
  athleteProfile = {},
  readinessResult = null,
  todayIso = new Date().toISOString().slice(0, 10),
} = {}) {
  const safeToday = ISO_DATE_RE.test(String(todayIso).slice(0, 10))
    ? String(todayIso).slice(0, 10)
    : new Date().toISOString().slice(0, 10);
  const weightKg = clamp(Number(athleteProfile?.weightKg) || 70, 40, 130);
  const ftpW = clamp(Number(athleteProfile?.ftpW) || 280, 100, 600);

  const sessions = Array.isArray(weeklyDraft?.sessions) ? weeklyDraft.sessions : [];
  const weekDates = resolveWeekDatesFromKeyOrToday(weeklyDraft?.weekKey, safeToday);
  const actList = (Array.isArray(completedActivities) ? completedActivities : []).filter(
    (a) => a && typeof a === "object" && Number(a.moving_time ?? a.elapsed_time ?? 0) > 0
  );
  const hasCompletedHistory = actList.length > 0;

  // Passe 1 : déterminer la charge mécanique réelle ou prévue par jour
  const rawDays = weekDates.map((dateIso) => {
    const plannedOnDay = sessions.filter(
      (s) =>
        String(s?.date ?? s?.start_date_local ?? "").slice(0, 10) === dateIso &&
        s?.category !== "NOTE"
    );
    const completedOnDay = deduplicateDayActivities(
      actList.filter(
        (a) => String(a?.start_date_local ?? a?.start_date ?? "").slice(0, 10) === dateIso
      )
    );

    let source = "planned";
    let durationMin = 0;
    let workKj = 0;
    let hasKbox = false;
    let hasHeat = false;
    let hasKeySession = false;

    if (dateIso <= safeToday && completedOnDay.length > 0) {
      source = "actual";
      for (const act of completedOnDay) {
        const mins = Math.round(
          (Number(act.moving_time ?? act.elapsed_time ?? 0) || 0) / 60
        );
        durationMin += mins;
        workKj += computeActivityWorkKj(act, ftpW);
        if (isStrengthOrKbox(act)) hasKbox = true;
        if (isThermalSession(act)) hasHeat = true;
        if (Number(act.icu_training_load) >= 90 || mins >= 150) {
          hasKeySession = true;
        }
      }
    } else if (dateIso < safeToday && hasCompletedHistory) {
      // Journée passée sans activité loguée dans l'historique synchronisé => séance manquée / repos réel
      source = "actual_missed";
    } else {
      const activePlanned = plannedOnDay.filter((s) => s.skipped !== true);
      if (plannedOnDay.some((s) => s.skipped === true)) {
        source = "actual_adjusted";
      }
      for (const s of activePlanned) {
        const mins = Math.max(0, Number(s.durationMin) || 0);
        durationMin += mins;
        workKj += computePlannedSessionWorkKj(s, ftpW);
        if (isStrengthOrKbox(s)) hasKbox = true;
        if (isThermalSession(s)) hasHeat = true;
        if ((Number(s.intensityTier) || 0) >= 2 || mins >= 150) {
          hasKeySession = true;
        }
      }
    }

    return {
      date: dateIso,
      source,
      durationMin: Math.round(durationMin),
      workKj: Math.round(workKj),
      hasKbox,
      hasHeat,
      hasKeySession,
    };
  });

  const residual36h = Number(readinessResult?.strain?.residual36h) || 0;

  // Passe 2 : typologie 24h + bonus veille J+1 + macros exactes
  const days = rawDays.map((day, idx) => {
    const nextDay = idx < rawDays.length - 1 ? rawDays[idx + 1] : null;
    const nextDayPreloadBonus = Boolean(
      nextDay && (nextDay.durationMin >= 180 || nextDay.hasKeySession)
    );

    let tier = NUTRITION_DAY_TIERS.RECOVERY_METABOLIC;
    if (
      day.workKj >= 2200 ||
      day.durationMin >= 210 ||
      (nextDayPreloadBonus && nextDay && nextDay.durationMin >= 240 && day.durationMin >= 60)
    ) {
      tier = NUTRITION_DAY_TIERS.HIGH_CARB_LOAD;
    } else if (
      day.workKj >= 1200 ||
      day.durationMin >= 110 ||
      (day.hasKeySession && day.durationMin >= 70) ||
      (nextDayPreloadBonus && nextDay && nextDay.durationMin >= 240)
    ) {
      tier = NUTRITION_DAY_TIERS.PERF_MODERATE_HIGH;
    } else if (day.durationMin >= 45 || nextDayPreloadBonus) {
      tier = NUTRITION_DAY_TIERS.AEROBIC_MODERATE;
    }

    let baseCarbsPerKg;
    if (tier.id === "HIGH_CARB_LOAD") {
      const span = clamp((day.workKj - 2200) / 2300, 0, 1);
      baseCarbsPerKg = 8.0 + span * 2.2;
    } else if (tier.id === "PERF_MODERATE_HIGH") {
      const span = clamp((day.workKj - 1000) / 1200, 0, 1);
      baseCarbsPerKg = 6.0 + span * 1.8;
    } else if (tier.id === "AEROBIC_MODERATE") {
      const span = clamp((day.durationMin - 45) / 75, 0, 1);
      baseCarbsPerKg = 4.5 + span * 1.2;
    } else {
      const span = clamp(day.durationMin / 45, 0, 1);
      baseCarbsPerKg = 3.5 + span * 0.8;
    }

    if (nextDayPreloadBonus) {
      const preloadBump = nextDay && nextDay.durationMin >= 240 ? 1.1 : 0.7;
      baseCarbsPerKg = clamp(
        baseCarbsPerKg + preloadBump,
        tier.minGPerKg,
        tier.maxGPerKg
      );
    }

    let carbsPerKg = round2(clamp(baseCarbsPerKg, tier.minGPerKg, tier.maxGPerKg));
    let carbsG = Math.round(weightKg * carbsPerKg);

    const proteinPerKg =
      day.hasKbox && (residual36h > 60 || day.hasKeySession)
        ? 2.2
        : day.hasKbox || (day.hasKeySession && day.durationMin >= 120)
          ? 2.1
          : 1.9;
    const proteinG = Math.round(weightKg * proteinPerKg);

    let fatPerKg =
      tier.id === "HIGH_CARB_LOAD"
        ? 1.0
        : tier.id === "PERF_MODERATE_HIGH"
          ? 1.1
          : tier.id === "AEROBIC_MODERATE"
            ? 1.2
            : 1.3;
    let fatG = Math.round(weightKg * fatPerKg);

    // BMR (Mifflin-St Jeor simplifié ou repli 24.3 kcal/kg) * facteur NEAT hors sport (1.35) proratisé hors temps d'effort + dépense exercice (1 kJ ≈ 1 kcal)
    const bmrKcal = weightKg * 24.3;
    const neatFactor = 1.35;
    const nonExerciseFactor = Math.max(0, 1 - Math.min(day.durationMin, 1440) / 1440);
    const exerciseKcal = Math.round(Math.max(0, day.workKj));
    const tdeeKcal = Math.round(bmrKcal * neatFactor * nonExerciseFactor + exerciseKcal);
    const minSafeIntakeKcal = Math.round(tdeeKcal - 1500);
    const rawIntakeKcal = Math.round(carbsG * 4 + proteinG * 4 + fatG * 9);
    if (tdeeKcal > 4800 && rawIntakeKcal < minSafeIntakeKcal) {
      const deficitKcal = minSafeIntakeKcal - rawIntakeKcal;
      const maxCarbsG = Math.round(weightKg * 12.0);
      const addCarbsG = Math.min(
        Math.max(0, maxCarbsG - carbsG),
        Math.round((deficitKcal * 0.7) / 4)
      );
      carbsG += addCarbsG;
      const remKcal = Math.max(0, deficitKcal - addCarbsG * 4);
      fatG += Math.round(remKcal / 9);
      carbsPerKg = round2(carbsG / weightKg);
      fatPerKg = round2(fatG / weightKg);
    }
    const targetIntakeKcal = Math.round(carbsG * 4 + proteinG * 4 + fatG * 9);

    const waterLiters = round2(
      weightKg * 0.035 + (day.durationMin / 60) * 0.65 + (day.hasHeat ? 0.8 : 0)
    );
    const sodiumMg = Math.round(
      1200 + (day.durationMin / 60) * 550 + (day.hasHeat ? 700 : 0)
    );

    const mealTiming = buildPescoVegMealTiming({
      tierId: tier.id,
      durationMin: day.durationMin,
      hasKbox: day.hasKbox,
      hasHeat: day.hasHeat,
      nextDayPreloadBonus,
      carbsG,
      proteinG,
      waterLiters,
      sodiumMg,
    });

    return {
      ...day,
      tierId: tier.id,
      tierLabel: tier.label,
      nextDayPreloadBonus,
      exerciseKcal,
      tdeeKcal,
      targetIntakeKcal,
      carbsPerKg,
      carbsG,
      proteinPerKg,
      proteinG,
      fatPerKg,
      fatG,
      waterLiters,
      sodiumMg,
      mealTiming,
    };
  });

  const weeklyTotalWorkKj = days.reduce((s, d) => s + d.workKj, 0);
  const weeklyAvgCarbsG = Math.round(
    days.reduce((s, d) => s + d.carbsG, 0) / Math.max(1, days.length)
  );
  const weeklyAvgKcal = Math.round(
    days.reduce((s, d) => s + d.targetIntakeKcal, 0) / Math.max(1, days.length)
  );

  return {
    weekKey: weeklyDraft?.weekKey ?? null,
    todayIso: safeToday,
    weightKg,
    dietProfile: "pesco_vegetarian",
    weeklyTotalWorkKj,
    weeklyAvgCarbsG,
    weeklyAvgKcal,
    days,
  };
}
