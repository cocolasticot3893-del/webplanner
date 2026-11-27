/**
 * Moteur déterministe de pré-diagnostic Intervals.icu, questionnaire adaptatif
 * et compilation de cadre d'entraînement versionné (`TrainingBlueprint`).
 * Conforme au modèle hiérarchique Kingston & Hardy (Outcome -> Performance -> Process)
 * et au contrat `engineDirectives` partagé avec `plannerEngine.js` & `workoutBuilder.js`.
 */

import { computeAthleteWeeklyFootprint, sanitizePlainValue } from "./storage.js";

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function round1(val) {
  return Math.round(Number(val) * 10) / 10;
}

function round2(val) {
  return Math.round(Number(val) * 100) / 100;
}

function round3(val) {
  return Math.round(Number(val) * 1000) / 1000;
}

function clamp(val, min, max) {
  return Math.min(max, Math.max(min, val));
}

function addDaysIso(ymd, deltaDays) {
  const safe = ISO_DATE_RE.test(String(ymd).slice(0, 10))
    ? String(ymd).slice(0, 10)
    : new Date().toISOString().slice(0, 10);
  const d = new Date(`${safe}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + deltaDays);
  return d.toISOString().slice(0, 10);
}

function extractActivityDecouplingPct(act) {
  const candidates = [
    act?.decoupling,
    act?.aerobic_decoupling,
    act?.pa_hr_decoupling,
    act?.telemetryJson?.decouplingPct,
    act?.telemetryJson?.paHrDriftPct,
  ];
  for (const c of candidates) {
    const num = Number(c);
    if (Number.isFinite(num) && num >= -20 && num <= 40) {
      return num;
    }
  }
  return null;
}

function isKboxOrStrengthActivity(act) {
  if (!act || typeof act !== "object") return false;
  const type = String(act.type ?? "");
  const name = String(act.name ?? "");
  return (
    type === "WeightTraining" ||
    /kbox|excentrique|flywheel|ppg/i.test(name) ||
    Number(act.EccentricStrainIndex) > 0
  );
}

function extractSeedSignals(seedPrompt) {
  const text = String(seedPrompt ?? "").trim();
  const lower = text.toLowerCase();
  const hasPrompt = text.length > 0;
  const hasEventCue =
    /\b(cyclosportive|course|épreuve|epreuve|compétition|competition|marathon|triathlon|gran\s*fondo|marmotte|étape|etape|objectif\s*a|priorit[eé]\s*a|20\d{2}-\d{2}-\d{2})\b/i.test(
      text
    );
  const hasClimbingCue =
    /\b(montagne|col|cols|d\+|dénivelé|denivele|marmotte|étape|etape|grimp|ventoux|alpes|pyrénées|pyrenees)\b/i.test(
      lower
    );
  const hasSurgesCue =
    /\b(punch|relance|bosse|crit[eé]rium|crit|attaque|sprint|explosif|stochastique|interval|vo2|pma)\b/i.test(
      lower
    );
  const hasDurabilityCue =
    /\b(durabilit[eé]|fin\s*de\s*sortie|pr[eé]-?fatigu|kj|kilojoules?|ultra|longue\s*distance|4h|5h|6h)\b/i.test(
      lower
    );
  const hasSv2Cue = /\b(sv2|seuil|ftp|clm|contre-la-montre|tte|w\/kg)\b/i.test(lower);
  const hasSv1Cue = /\b(sv1|fatmax|vlamax|lipide|endurance\s*fondamentale|base\s*a[eé]robie)\b/i.test(
    lower
  );
  const hasKboxCue = /\b(kbox|force|excentrique|cheville|wblt|muscu|mobilit[eé])\b/i.test(
    lower
  );
  const hasMaintainCue = /\b(maintenir|garder|conserver|actuel|sans\s*augmenter)\b/i.test(lower);
  const hasBuildCue = /\b(augmenter|monter\s*le\s*volume|plus\s*d'heures|build)\b/i.test(lower);

  const hoursMatch = text.match(
    /(\d+(?:[.,]\d+)?)\s*(?:h|heures?)\s*(?:\/|\s*par\s*)?\s*sem/i
  );
  const explicitHours = hoursMatch ? Number(hoursMatch[1].replace(",", ".")) : null;

  const wkgMatch = text.match(/(\d+(?:[.,]\d+)?)\s*w\s*\/\s*kg/i);
  const explicitWkg = wkgMatch ? Number(wkgMatch[1].replace(",", ".")) : null;

  const sv2WattsMatch = text.match(
    /\bsv2\b[^.\n,;]{0,16}?(\d{2,4})\s*(?:watts?|w)(?!\s*\/\s*kg)\b/i
  );
  const explicitSv2W =
    sv2WattsMatch && Number(sv2WattsMatch[1]) >= 80
      ? Number(sv2WattsMatch[1])
      : null;

  const ftpWattsMatch = text.match(
    /\bftp\b[^.\n,;]{0,16}?(\d{2,4})\s*(?:watts?|w)(?!\s*\/\s*kg)\b/i
  );
  const explicitFtpW =
    ftpWattsMatch && Number(ftpWattsMatch[1]) >= 80
      ? Number(ftpWattsMatch[1])
      : null;

  const isoDateMatch = text.match(/\b(20\d{2}-\d{2}-\d{2})\b/);
  const explicitDate = isoDateMatch ? isoDateMatch[1] : null;

  return {
    hasPrompt,
    hasEventCue,
    hasClimbingCue,
    hasSurgesCue,
    hasDurabilityCue,
    hasSv2Cue,
    hasSv1Cue,
    hasKboxCue,
    hasMaintainCue,
    hasBuildCue,
    explicitHours,
    explicitWkg,
    explicitSv2W,
    explicitFtpW,
    explicitDate,
  };
}

/**
 * Produit un pré-diagnostic factuel des capacités et limites à partir des données Intervals.icu locales.
 * @param {object} [params={}]
 */
export function computeCapacityGapDiagnosis({
  activities = [],
  wellness = [],
  athleteFootprint = null,
  horizonSnapshot = null,
  athleteProfile = {},
  nowIso = new Date().toISOString().slice(0, 10),
} = {}) {
  const actList = Array.isArray(activities) ? activities : [];
  const wellList = Array.isArray(wellness) ? wellness : [];
  const fp =
    athleteFootprint && typeof athleteFootprint === "object"
      ? athleteFootprint
      : computeAthleteWeeklyFootprint(actList, { lookbackWeeks: 8, nowIso });

  const weeklyHoursAvg = round1(Number(fp.weeklyHoursAvg) || 0);
  const typicalLongSessionMin = Math.round(Number(fp.typicalLongSessionMin) || 0);
  const weeklySessionsAvg = round1(Number(fp.weeklySessionsAvg) || 0);
  const activeWeeksDivisor = Math.max(1, Number(fp.activeWeeksCount) || 1);

  const snapData = horizonSnapshot?.data ?? horizonSnapshot ?? {};
  const latestW = wellList.length > 0 ? wellList[wellList.length - 1] : null;
  const currentCtlRaw = latestW?.ctl ?? snapData?.currentLoad?.ctl ?? null;
  const currentCtl =
    currentCtlRaw !== null && Number.isFinite(Number(currentCtlRaw))
      ? round1(Number(currentCtlRaw))
      : null;

  const maxCtlRaw = snapData?.longTermLoadEnvelope?.maxSustainableCtl ?? null;
  const maxSustainableCtl =
    maxCtlRaw !== null && Number.isFinite(Number(maxCtlRaw))
      ? round1(Number(maxCtlRaw))
      : currentCtl !== null
        ? round1(Math.max(currentCtl + 8, weeklyHoursAvg * 5.2))
        : null;

  const ftpW =
    Number(athleteProfile?.ftpW) ||
    Number(snapData?.powerDurationCurve?.estimatedFtpW) ||
    Number(snapData?.profile?.ftpW) ||
    0;
  const sv1W = Number(athleteProfile?.sv1W) || 0;
  const sv2W = Number(athleteProfile?.sv2W) || 0;
  const sv1ToFtpRatio = ftpW > 0 && sv1W > 0 ? round3(sv1W / ftpW) : null;
  const sv2ToFtpRatio = ftpW > 0 && sv2W > 0 ? round3(sv2W / ftpW) : null;

  const cutoff8w = addDaysIso(nowIso, -56);
  const recentActs = actList.filter((a) => {
    const d = String(a?.start_date_local ?? a?.start_date ?? "").slice(0, 10);
    return !d || d >= cutoff8w;
  });

  const longDecouplings = [];
  let kboxCount = 0;
  for (const act of recentActs) {
    if (isKboxOrStrengthActivity(act)) {
      kboxCount += 1;
    }
    const movingSec = Number(act?.moving_time ?? act?.elapsed_time ?? 0);
    if (movingSec >= 10800) {
      const dec = extractActivityDecouplingPct(act);
      if (dec !== null) longDecouplings.push(dec);
    }
  }

  const avgDecouplingLongRidesPct =
    longDecouplings.length > 0
      ? round2(
          longDecouplings.reduce((sum, v) => sum + v, 0) / longDecouplings.length
        )
      : null;
  const kboxPerWeekObserved = round2(kboxCount / activeWeeksDivisor);

  const asymAlert = Number(athleteProfile?.wbltAsymAlertCm) || 0.5;
  const stiffAlert = Number(athleteProfile?.ankleStiffnessAlertScore) || 5;
  let ankleTracked = 0;
  let ankleAlerts = 0;
  const cogLoads = [];
  for (const w of wellList.slice(-30)) {
    if (!w || typeof w !== "object") continue;
    const hasWblt = w.WBLTAsym !== undefined && w.WBLTAsym !== null;
    const hasStiff =
      w.RaideurCheville !== undefined && w.RaideurCheville !== null;
    if (hasWblt || hasStiff) {
      ankleTracked += 1;
      if (
        (hasWblt && Number(w.WBLTAsym) >= asymAlert) ||
        (hasStiff && Number(w.RaideurCheville) >= stiffAlert)
      ) {
        ankleAlerts += 1;
      }
    }
    if (w.CogLoadUA !== undefined && w.CogLoadUA !== null && Number.isFinite(Number(w.CogLoadUA))) {
      cogLoads.push(Number(w.CogLoadUA));
    }
  }
  const ankleAlertRate = ankleTracked > 0 ? round2(ankleAlerts / ankleTracked) : 0;
  const avgCogLoadUA =
    cogLoads.length > 0
      ? round1(cogLoads.reduce((a, b) => a + b, 0) / cogLoads.length)
      : null;

  const strengths = [];
  if (weeklyHoursAvg >= 12) {
    strengths.push(`Socle horaire élevé (${weeklyHoursAvg} h/sem sur ${fp.lookbackWeeks ?? 8} sem.)`);
  } else if (weeklyHoursAvg >= 7) {
    strengths.push(`Volume hebdomadaire structuré (${weeklyHoursAvg} h/sem)`);
  }
  if (typicalLongSessionMin >= 180) {
    strengths.push(`Capacité de sorties longues établie (${typicalLongSessionMin} min typique)`);
  }
  if (weeklySessionsAvg >= 5) {
    strengths.push(`Bonne régularité aérobie (${weeklySessionsAvg} séances/sem)`);
  }
  if (avgDecouplingLongRidesPct !== null && avgDecouplingLongRidesPct <= 4.5) {
    strengths.push(`Bonne durabilité aérobie (dérive Pa:Hr moyenne ${avgDecouplingLongRidesPct} %)`);
  }
  if (sv1ToFtpRatio !== null && sv1ToFtpRatio >= 0.74) {
    strengths.push(`Base SV1 solide (${Math.round(sv1ToFtpRatio * 100)} % FTP)`);
  }
  if (kboxPerWeekObserved >= 1.0) {
    strengths.push(`Exposition force excentrique kBox régulière (${kboxPerWeekObserved}/sem)`);
  }
  if (strengths.length === 0) {
    strengths.push("Base prête pour structuration progressive (données historiques limitées)");
  }

  const observedLimiters = [];
  if (avgDecouplingLongRidesPct !== null && avgDecouplingLongRidesPct > 5.0) {
    observedLimiters.push({
      code: "HIGH_PA_HR_DECOUPLING",
      label: `Dérive cardiaque Pa:Hr élevée sur sorties longues (${avgDecouplingLongRidesPct} % > 5 %)`,
      severity: "high",
      suggestedLimiter: "durability_kj",
    });
  }
  if (sv1ToFtpRatio !== null && sv1ToFtpRatio < 0.71) {
    observedLimiters.push({
      code: "LOW_SV1_RATIO",
      label: `Seuil SV1 bas relatif à la FTP (${Math.round(sv1ToFtpRatio * 100)} % FTP)`,
      severity: "medium",
      suggestedLimiter: "sv1_fatmax",
    });
  }
  if (sv2ToFtpRatio !== null && sv2ToFtpRatio < 0.89) {
    observedLimiters.push({
      code: "SV2_GAP_TO_FTP",
      label: `Écart SV2 / FTP exploitable (${Math.round(sv2ToFtpRatio * 100)} % FTP)`,
      severity: "medium",
      suggestedLimiter: "sv2_tte",
    });
  }
  if (recentActs.length >= 6 && kboxPerWeekObserved < 0.75) {
    observedLimiters.push({
      code: "LOW_KBOX_EXPOSURE",
      label: `Sous-exposition force excentrique kBox (${kboxPerWeekObserved}/sem)`,
      severity: "medium",
      suggestedLimiter: "neuromuscular_joint",
    });
  }
  if (ankleAlertRate >= 0.15) {
    observedLimiters.push({
      code: "ANKLE_WBLT_ALERTS",
      label: `Vigilance cheville WBLT fréquente (${Math.round(ankleAlertRate * 100)} % des mesures)`,
      severity: "high",
      suggestedLimiter: "neuromuscular_joint",
    });
  }
  if (avgCogLoadUA !== null && avgCogLoadUA >= 28) {
    observedLimiters.push({
      code: "HIGH_COGNITIVE_LOAD",
      label: `Charge cognitive moyenne élevée (${avgCogLoadUA} UA) — absorption SNC à protéger`,
      severity: "medium",
      suggestedLimiter: "rhythm_2_1_high_recov",
    });
  }

  const primaryLimiterFromData =
    observedLimiters.find((l) => l.suggestedLimiter !== "rhythm_2_1_high_recov")
      ?.suggestedLimiter ??
    (weeklyHoursAvg >= 15 && typicalLongSessionMin >= 210
      ? "durability_kj"
      : "sv2_tte");

  const recommendedDefaults = {
    q_horizon: "open_consistency",
    q_signature:
      typicalLongSessionMin >= 210 || weeklyHoursAvg >= 16
        ? "ultra_durability"
        : "steady_tte",
    q_limiter: primaryLimiterFromData,
    q_stimulus_volume:
      weeklyHoursAvg >= 15
        ? primaryLimiterFromData === "durability_kj"
          ? "fatigued_maintain"
          : "mixed_maintain"
        : "fresh_build",
    q_rhythm_holistic:
      avgCogLoadUA !== null && avgCogLoadUA >= 28
        ? "rhythm_2_1_high_recov"
        : "rhythm_3_1_balanced",
  };

  return {
    metricsSummary: {
      weeklyHoursAvg,
      typicalLongSessionMin,
      currentCtl,
      maxSustainableCtl,
      sv1ToFtpRatio,
      sv2ToFtpRatio,
      avgDecouplingLongRidesPct,
      kboxPerWeekObserved,
      ankleAlertRate,
      avgCogLoadUA,
    },
    strengths,
    observedLimiters,
    recommendedDefaults,
  };
}

/**
 * Construit les 5 questions socles adaptatives (avec ou sans phrase de départ).
 * @param {object} [params={}]
 */
export function buildCoreDiagnosticQuestions({
  seedPrompt = "",
  capacityDiagnosis = null,
} = {}) {
  const signals = extractSeedSignals(seedPrompt);
  const rec = capacityDiagnosis?.recommendedDefaults ?? {};
  const m = capacityDiagnosis?.metricsSummary ?? {};

  const suggestedHorizon = signals.hasEventCue || signals.explicitDate
    ? "event_peak"
    : signals.explicitWkg || signals.explicitSv2W || signals.explicitFtpW
      ? "physio_breakthrough"
      : rec.q_horizon || "open_consistency";

  const suggestedSignature = signals.hasSurgesCue
    ? "stochastic_surges"
    : signals.hasDurabilityCue || signals.hasClimbingCue
      ? "ultra_durability"
      : rec.q_signature || "steady_tte";

  const suggestedLimiter = signals.hasDurabilityCue
    ? "durability_kj"
    : signals.hasSv2Cue || signals.explicitWkg || signals.explicitSv2W
      ? "sv2_tte"
      : signals.hasSv1Cue
        ? "sv1_fatmax"
        : signals.hasKboxCue
          ? "neuromuscular_joint"
          : rec.q_limiter || "durability_kj";

  const suggestedStimulusVolume = signals.hasDurabilityCue
    ? "fatigued_maintain"
    : signals.hasMaintainCue
      ? "mixed_maintain"
      : signals.hasBuildCue
        ? "fresh_build"
        : rec.q_stimulus_volume ||
          ((m.weeklyHoursAvg ?? 0) >= 15 ? "mixed_maintain" : "fresh_build");

  const suggestedRhythm =
    (m.avgCogLoadUA ?? 0) >= 28
      ? "rhythm_2_1_high_recov"
      : rec.q_rhythm_holistic || "rhythm_3_1_balanced";

  return [
    {
      id: "q_horizon",
      stepOrder: 1,
      dimensionLabel: "Direction & Cap Long Terme (6–18 mois)",
      question: "Quel horizon directeur doit piloter l'architecture des prochains mois ?",
      rationaleHint:
        "Définit les objectifs Outcome/Performance Kingston & Hardy et déclenche ou non un affûtage daté.",
      allowMulti: false,
      suggestedValue: suggestedHorizon,
      customNotePlaceholder: "Précision optionnelle (ex. date cible, épreuve, W/kg)…",
      options: [
        {
          value: "event_peak",
          label: "Événement / Course A daté (pic de forme & affûtage)",
          transferImpact: "Active la rétro-planification par phase et l'affûtage exponentiel J-14.",
        },
        {
          value: "physio_breakthrough",
          label: "Franchir un cap physiologique chiffré (W/kg, SV1/SV2, FTP)",
          transferImpact: "Ancre les jalons mesurables 4–12 sem sur les seuils SV1/SV2.",
        },
        {
          value: "open_consistency",
          label: "Cap ouvert : progression continue multi-saison sans blessure",
          transferImpact: "Priorise la stabilité hebdomadaire, l'ACWR maîtrisé et la durabilité.",
        },
        {
          value: "health_longevity",
          label: "Énergie, santé métabolique & équilibre nerveux",
          transferImpact: "Favorise la densité aérobie basse Z1/Z2 et la régulation autonome.",
        },
      ],
    },
    {
      id: "q_signature",
      stepOrder: 2,
      dimensionLabel: "Signature mécanique & énergétique cible",
      question: "À quelle signature d'effort réelle veux-tu adapter ton organisme ?",
      rationaleHint:
        "Pilote le profil des intervalles dans workoutBuilder.js (blocs soutenus, couple/montagne ou relances).",
      allowMulti: false,
      suggestedValue: suggestedSignature,
      customNotePlaceholder: "Précision terrain (ex. longs cols >40 min, bosses courtes)…",
      options: [
        {
          value: "steady_tte",
          label: "Continu au train / CLM / longs cols réguliers",
          transferImpact: "Blocs longs 10–30 min continus à SV1+ / Tempo / SV2.",
        },
        {
          value: "stochastic_surges",
          label: "Variations de rythme / punch / bosses / relances",
          transferImpact: "Efforts micro-intermittents, over-under SV2 et relances VO2.",
        },
        {
          value: "ultra_durability",
          label: "Longue distance > 4 h & résistance à la fatigue kJ",
          transferImpact: "Sorties longues structurées avec nutrition 80–90 g/h et couple.",
        },
        {
          value: "hybrid_multisport",
          label: "Polyvalence cardio + force excentrique + mobilité",
          transferImpact: "Équilibre hebdomadaire vélo/CAP/kBox et protection articulaire.",
        },
      ],
    },
    {
      id: "q_limiter",
      stepOrder: 3,
      dimensionLabel: "Facteur limitant prioritaire (4–12 sem)",
      question: "Quel verrou physiologique prioritaire veux-tu débloquer sur ce bloc ?",
      rationaleHint:
        m.avgDecouplingLongRidesPct != null
          ? `Observé Intervals : dérive Pa:Hr sorties longues ${m.avgDecouplingLongRidesPct} %, volume ${m.weeklyHoursAvg ?? "—"} h/sem.`
          : "Choisit l'archétype clé prioritaire des séances qualitatives.",
      allowMulti: false,
      suggestedValue: suggestedLimiter,
      customNotePlaceholder: "Ressenti personnel en fin de séance ou en côte…",
      options: [
        {
          value: "durability_kj",
          label: "Durabilité : tenir les watts après 2000–3000 kJ en fin de sortie",
          transferImpact: "Blocs Tempo/SV2 placés en fin de longue sortie pré-fatiguée.",
        },
        {
          value: "sv2_tte",
          label: "Seuil SV2 & temps de soutien (TTE)",
          transferImpact: "Progression SV2 croisé (2×15→3×20 min) et over-under.",
        },
        {
          value: "vo2_ceiling",
          label: "Plafond VO2max / PMA 3–6 min",
          transferImpact: "Rappels VO2max/Tabata ciblés dans le modèle polarisé.",
        },
        {
          value: "sv1_fatmax",
          label: "Base SV1 / économie lipidique / abaisser VLamax",
          transferImpact: "Densification Z1-SV1 haute durée + couple contrôlé.",
        },
        {
          value: "neuromuscular_joint",
          label: "Force excentrique kBox & intégrité articulaire (WBLT)",
          transferImpact: "Sanctuarise les séances kBox et la mobilité cheville/T6-T7.",
        },
      ],
    },
    {
      id: "q_stimulus_volume",
      stepOrder: 4,
      dimensionLabel: "Placement intra-séance & stratégie de volume",
      question: "Comment placer les intensités clés et gérer ton volume horaire actuel ?",
      rationaleHint:
        m.weeklyHoursAvg
          ? `Base observée : ${m.weeklyHoursAvg} h/sem (sortie longue typique ${m.typicalLongSessionMin || 0} min).`
          : "Évite la dérive sous-estimée ou le surentraînement de volume.",
      allowMulti: false,
      suggestedValue: suggestedStimulusVolume,
      customNotePlaceholder: "Ex. garder ~21h/sem mais intensité après 2000 kJ…",
      options: [
        {
          value: "fresh_build",
          label: "Intervalles à frais + hausse progressive du volume (+5 à +8 %)",
          transferImpact: "Place les intensités clés en début de semaine fraîche + build.",
        },
        {
          value: "fatigued_maintain",
          label: "Intervalles pré-fatigués en fin de sortie longue + maintien volume réel",
          transferImpact: "Conserve le volume réel observé et place les rappels après précharge kJ.",
        },
        {
          value: "mixed_maintain",
          label: "Mixte (1 séance fraîche + 1 durabilité kJ) sur volume réel maintenu",
          transferImpact: "Combine fraîcheur métabolique et résistance en fin de sortie.",
        },
        {
          value: "fresh_consolidate",
          label: "Densité qualitative à frais avec volume allégé (-10 %)",
          transferImpact: "Réduit la fatigue de fond pour assimiler une surcharge nerveuse.",
        },
      ],
    },
    {
      id: "q_rhythm_holistic",
      stepOrder: 5,
      dimensionLabel: "Rythme de périodisation & briques hors-cardio",
      question: "Quel rythme charge/décharge et quelles briques annexes intégrer ?",
      rationaleHint:
        "Synchronise cycles 3:1 / 2:1 / blocs Issurin et quotas kBox, mobilité, WebBreath & WebMental.",
      allowMulti: false,
      suggestedValue: suggestedRhythm,
      customNotePlaceholder: "Contraintes kBox, mobilité ou charge mentale hebdo…",
      options: [
        {
          value: "rhythm_3_1_balanced",
          label: "Cycle 3:1 + 1 kBox/sem + mobilité/souffle automatiques",
          transferImpact: "3 semaines de charge puis 1 semaine de décharge -30 %.",
        },
        {
          value: "rhythm_2_1_high_recov",
          label: "Cycle 2:1 haute absorption SNC + focus WebBreath/WebRecovery/WebMental",
          transferImpact: "Décharge fréquente toutes les 3 semaines + régulation vagale.",
        },
        {
          value: "block_issurin_perf",
          label: "Blocs concentrés Issurin + 2 kBox/sem + prépa mentale",
          transferImpact: "Enchaîne Accumulation -> Transmutation -> Réalisation.",
        },
        {
          value: "minimal_constraints",
          label: "Souplesse maximale / minimum de notes annexes",
          transferImpact: "Limite les protocoles annexes aux jours d'alerte WBLT/SNC.",
        },
      ],
    },
  ];
}

/**
 * Compile un `TrainingBlueprint` complet 100 % déterministe avec contrat `engineDirectives`.
 * @param {object} [params={}]
 */
export function compileTrainingBlueprint({
  seedPrompt = "",
  capacityDiagnosis = null,
  coreAnswers = {},
  followUpAnswers = [],
  athleteProfile = {},
  athleteFootprint = null,
  todayIso = new Date().toISOString().slice(0, 10),
} = {}) {
  const safeToday = ISO_DATE_RE.test(String(todayIso).slice(0, 10))
    ? String(todayIso).slice(0, 10)
    : new Date().toISOString().slice(0, 10);
  const cleanSeed = String(seedPrompt ?? "").trim();
  const signals = extractSeedSignals(cleanSeed);
  const diag =
    capacityDiagnosis ??
    computeCapacityGapDiagnosis({
      athleteFootprint,
      athleteProfile,
      nowIso: safeToday,
    });
  const m = diag.metricsSummary ?? {};
  const rec = diag.recommendedDefaults ?? {};

  const answers = {
    q_horizon: coreAnswers?.q_horizon || rec.q_horizon || "open_consistency",
    q_signature: coreAnswers?.q_signature || rec.q_signature || "steady_tte",
    q_limiter: coreAnswers?.q_limiter || rec.q_limiter || "durability_kj",
    q_stimulus_volume:
      coreAnswers?.q_stimulus_volume || rec.q_stimulus_volume || "mixed_maintain",
    q_rhythm_holistic:
      coreAnswers?.q_rhythm_holistic || rec.q_rhythm_holistic || "rhythm_3_1_balanced",
  };

  // 1. Stimulus placement & preload kJ
  const stimulusPlacement =
    answers.q_stimulus_volume === "fatigued_maintain"
      ? "fatigued_kj"
      : answers.q_stimulus_volume === "mixed_maintain"
        ? "mixed"
        : "fresh";

  const ftpW = Number(athleteProfile?.ftpW) || 280;
  const typicalLongHours = Math.max(
    2.5,
    (Number(m.typicalLongSessionMin) || Number(athleteFootprint?.typicalLongSessionMin) || 180) /
      60
  );
  const rawKj = Math.round((ftpW * 0.72 * (typicalLongHours * 0.68) * 3.6) / 50) * 50;
  const preloadKjTarget =
    stimulusPlacement === "fatigued_kj"
      ? clamp(rawKj, 1800, 2600)
      : stimulusPlacement === "mixed"
        ? clamp(Math.round((rawKj * 0.85) / 50) * 50, 1500, 2200)
        : 0;

  // 2. Effort signature & primary limiter
  const effortSignature =
    answers.q_signature === "stochastic_surges"
      ? "stochastic_surges"
      : answers.q_signature === "hybrid_multisport"
        ? "all_round"
        : answers.q_signature === "ultra_durability" && signals.hasClimbingCue
          ? "climbing_torque"
          : answers.q_signature === "ultra_durability"
            ? "climbing_torque"
            : "steady_tte";

  const primaryLimiter =
    answers.q_limiter === "neuromuscular_joint"
      ? "neuromuscular"
      : ["durability_kj", "sv2_tte", "vo2_ceiling", "sv1_fatmax"].includes(answers.q_limiter)
        ? answers.q_limiter
        : "durability_kj";

  // 3. Periodization rhythm & intensity model
  const periodizationRhythm =
    answers.q_rhythm_holistic === "rhythm_2_1_high_recov"
      ? "2:1"
      : answers.q_rhythm_holistic === "block_issurin_perf"
        ? "block_issurin"
        : "3:1";

  const intensityModel =
    primaryLimiter === "sv2_tte" && answers.q_signature === "steady_tte"
      ? "PYRAMIDAL"
      : primaryLimiter === "durability_kj" && stimulusPlacement === "fatigued_kj"
        ? "PYRAMIDAL"
        : "POLARIZED";

  // 4. Volume directive anchored on real footprint
  const observedHours =
    Number(m.weeklyHoursAvg) || Number(athleteFootprint?.weeklyHoursAvg) || 0;
  const baselineHours = round1(
    observedHours > 0
      ? observedHours
      : signals.explicitHours && signals.explicitHours > 0
        ? signals.explicitHours
        : 8.0
  );

  let volumeStrategy = "maintain";
  let targetWeeklyHours = baselineHours;
  let maxWeeklyRampPct = 3;
  if (answers.q_stimulus_volume === "fresh_build") {
    volumeStrategy = "build";
    targetWeeklyHours = round1(baselineHours * 1.06);
    maxWeeklyRampPct = 7;
  } else if (answers.q_stimulus_volume === "fresh_consolidate") {
    volumeStrategy = "consolidate";
    targetWeeklyHours = round1(Math.max(4, baselineHours * 0.9));
    maxWeeklyRampPct = 2;
  }

  // 5. Holistic quotas
  let holisticQuotas = {
    kboxPerWeek: 1,
    mobilityPerWeek: 3,
    breathRecoveryPerWeek: 3,
    mentalPerWeek: 2,
  };
  if (answers.q_rhythm_holistic === "rhythm_2_1_high_recov") {
    holisticQuotas = {
      kboxPerWeek: primaryLimiter === "neuromuscular" ? 2 : 1,
      mobilityPerWeek: 4,
      breathRecoveryPerWeek: 5,
      mentalPerWeek: 3,
    };
  } else if (answers.q_rhythm_holistic === "block_issurin_perf") {
    holisticQuotas = {
      kboxPerWeek: 2,
      mobilityPerWeek: 3,
      breathRecoveryPerWeek: 3,
      mentalPerWeek: 3,
    };
  } else if (answers.q_rhythm_holistic === "minimal_constraints") {
    holisticQuotas = {
      kboxPerWeek: primaryLimiter === "neuromuscular" ? 1 : 0,
      mobilityPerWeek: 1,
      breathRecoveryPerWeek: 1,
      mentalPerWeek: 0,
    };
  } else if (primaryLimiter === "neuromuscular") {
    holisticQuotas.kboxPerWeek = 2;
    holisticQuotas.mobilityPerWeek = 4;
  }

  const engineDirectives = {
    stimulusPlacement,
    preloadKjTarget,
    effortSignature,
    primaryLimiter,
    periodizationRhythm,
    intensityModel,
    volumeDirective: {
      strategy: volumeStrategy,
      baselineHours,
      targetWeeklyHours,
      maxWeeklyRampPct,
    },
    holisticQuotas,
  };

  // 6. Kingston & Hardy Hierarchy (Outcome -> Performance -> Process)
  const weightKg = Number(athleteProfile?.weightKg) || 70;
  const currentSv2 = Number(athleteProfile?.sv2W) || Math.round(ftpW * 0.92);
  const targetSv2 = signals.explicitSv2W
    ? signals.explicitSv2W
    : signals.explicitWkg
      ? Math.round(signals.explicitWkg * weightKg * 0.94)
      : Math.round(currentSv2 * 1.04);

  const hierarchy = {
    longTermOutcome: [
      {
        title:
          answers.q_horizon === "event_peak"
            ? cleanSeed || "Pic de forme sur épreuve cible A"
            : answers.q_horizon === "physio_breakthrough"
              ? `Cap physiologique ${signals.explicitWkg ? `${signals.explicitWkg} W/kg` : `SV2 ${targetSv2} W`}`
              : answers.q_horizon === "health_longevity"
                ? "Énergie durable, santé vagale et intégrité articulaire"
                : "Progression continue multi-saison sans rupture de charge",
        metricLabel:
          answers.q_horizon === "event_peak" && signals.explicitDate
            ? `Échéance ${signals.explicitDate}`
            : `Volume cible ${targetWeeklyHours} h/sem`,
        targetNote:
          stimulusPlacement === "fatigued_kj"
            ? `Maintien du rendement après ${preloadKjTarget} kJ`
            : "Consolidation durable des capacités aérobies et neuromusculaires",
      },
    ],
    mediumTermPerformance: [
      {
        title:
          primaryLimiter === "durability_kj"
            ? "Résistance à la dérive Pa:Hr en fin de sortie"
            : primaryLimiter === "sv2_tte"
              ? "Hausse du seuil SV2 & TTE continu"
              : primaryLimiter === "vo2_ceiling"
                ? "Extension du plafond PMA / VO2max"
                : primaryLimiter === "sv1_fatmax"
                  ? "Élévation du plafond SV1 / FatMax"
                  : "Puissance excentrique kBox & stabilité cheville WBLT",
        metricKey: primaryLimiter === "durability_kj" ? "paHrDecouplingPct" : "sv2W",
        currentVal:
          primaryLimiter === "durability_kj"
            ? m.avgDecouplingLongRidesPct ?? 5.5
            : currentSv2,
        targetVal:
          primaryLimiter === "durability_kj" ? 3.5 : targetSv2,
        timeframe: "8–12 semaines",
      },
      {
        title: "Stabilité volume & charge chronique",
        metricKey: "weeklyHours",
        currentVal: baselineHours,
        targetVal: targetWeeklyHours,
        timeframe: "4–8 semaines",
      },
    ],
    shortTermProcess: [
      {
        rule:
          stimulusPlacement === "fatigued_kj"
            ? `Exécuter les blocs Tempo/SV2 après ${preloadKjTarget} kJ (hydratation 80–90 g/h)`
            : stimulusPlacement === "mixed"
              ? `Alterner 1 séance clé à frais et 1 bloc en pré-fatigue >= ${preloadKjTarget} kJ`
              : "Placer les intensités clés sur jours à Readiness >= 70 sans fatigue résiduelle kBox",
        frequency: "2 séances clés / semaine",
        verificationMetric: "Decoupling <= 4 % & RPE contrôlé",
      },
      {
        rule: `Respecter le quota hors-cardio (${holisticQuotas.kboxPerWeek} kBox, ${holisticQuotas.mobilityPerWeek} mobilité, ${holisticQuotas.breathRecoveryPerWeek} souffle/récup)`,
        frequency: "Hebdomadaire",
        verificationMetric: "WBLT Asym < seuil & >= 4h avant bain froid post-kBox",
      },
    ],
  };

  // 7. Séquence de 3 mésocycles Issurin (Accumulation -> Transmutation -> Réalisation)
  const mesoDist =
    intensityModel === "PYRAMIDAL"
      ? "pyramidal"
      : intensityModel === "THRESHOLD"
        ? "threshold"
        : periodizationRhythm === "block_issurin"
          ? "block"
          : "polarized";
  const blockWeeks = periodizationRhythm === "2:1" ? 3 : 4;
  const startAcc = safeToday;
  const startTrans = addDaysIso(startAcc, blockWeeks * 7);
  const startReal = addDaysIso(startTrans, blockWeeks * 7);

  const mesocycleSequence = [
    {
      name: `Bloc 1 · Accumulation (${primaryLimiter})`,
      phase: "accumulation",
      startDate: startAcc,
      durationWeeks: blockWeeks,
      distributionModel: mesoDist,
      status: "active",
      focusNote: `Ancrage ${targetWeeklyHours} h/sem, base SV1 & kBox (${holisticQuotas.kboxPerWeek}/sem).`,
    },
    {
      name: `Bloc 2 · Transmutation (${effortSignature})`,
      phase: "transmutation",
      startDate: startTrans,
      durationWeeks: blockWeeks,
      distributionModel: mesoDist,
      status: "planned",
      focusNote:
        stimulusPlacement === "fresh"
          ? "Densification spécifique à frais & TTE."
          : `Transfert spécifique après ${preloadKjTarget} kJ.`,
    },
    {
      name: "Bloc 3 · Réalisation & Affûtage",
      phase: "realization",
      startDate: startReal,
      durationWeeks: 3,
      distributionModel: "polarized",
      status: "planned",
      focusNote: "Rappels neuromusculaires, affûtage et bilan fin de cycle.",
    },
  ];

  // 8. Objectifs synchronisables
  const generatedGoals = [
    {
      title: hierarchy.longTermOutcome[0].title,
      horizon: answers.q_horizon === "event_peak" ? "long" : "medium",
      category: answers.q_horizon === "event_peak" ? "event" : "volume",
      priority: "A",
      targetDate: signals.explicitDate || null,
      status: "active",
      metrics:
        answers.q_horizon === "event_peak"
          ? {
              targetCtl: Math.max(
                65,
                Math.round((Number(m.currentCtl) || baselineHours * 4.5) + 8)
              ),
            }
          : { targetWeeklyHours },
    },
    {
      title: `Cible Volume ${targetWeeklyHours} h/sem (${volumeStrategy})`,
      horizon: "short",
      category: "volume",
      priority: "B",
      targetDate: null,
      status: "active",
      metrics: { targetWeeklyHours },
    },
  ];

  if (signals.explicitWkg || primaryLimiter === "sv2_tte" || signals.explicitSv2W) {
    generatedGoals.push({
      title: signals.explicitWkg
        ? `Cible ${signals.explicitWkg} W/kg`
        : `Progression SV2 ${targetSv2} W`,
      horizon: "medium",
      category: "physio",
      priority: "B",
      targetDate: signals.explicitDate || null,
      status: "active",
      metrics: signals.explicitWkg
        ? { metric: "wPerKg", targetValue: signals.explicitWkg }
        : { metric: "sv2W", targetValue: targetSv2 },
    });
  }

  // 9. Transfer matrix (transparence mécanique des choix)
  const transferMatrix = [
    {
      choiceLabel: `Stimulus & Volume : ${answers.q_stimulus_volume}`,
      engineParameter: `stimulusPlacement="${stimulusPlacement}", preloadKjTarget=${preloadKjTarget}, targetWeeklyHours=${targetWeeklyHours}`,
      concreteWorkoutEffect:
        stimulusPlacement === "fatigued_kj"
          ? `Sorties longues incluant blocs intensité après ${preloadKjTarget} kJ, volume calé sur ${targetWeeklyHours} h/sem.`
          : stimulusPlacement === "mixed"
            ? `1 séance clé à frais + 1 séance durabilité pré-fatiguée (${preloadKjTarget} kJ) sur ${targetWeeklyHours} h/sem.`
            : `Séances clés placées à frais avec volume cible ${targetWeeklyHours} h/sem.`,
    },
    {
      choiceLabel: `Signature & Limiter : ${answers.q_signature} / ${answers.q_limiter}`,
      engineParameter: `effortSignature="${effortSignature}", primaryLimiter="${primaryLimiter}", intensityModel="${intensityModel}"`,
      concreteWorkoutEffect: `Oriente la structure des intervalles (${effortSignature}) et le modèle ${intensityModel}.`,
    },
    {
      choiceLabel: `Rythme & Holistique : ${answers.q_rhythm_holistic}`,
      engineParameter: `periodizationRhythm="${periodizationRhythm}", kBox=${holisticQuotas.kboxPerWeek}/sem, mobilité=${holisticQuotas.mobilityPerWeek}/sem`,
      concreteWorkoutEffect: `Cadence ${periodizationRhythm} avec quotas intégrés WebStrength/WBLT/WebBreath/WebMental.`,
    },
  ];

  const cleanFollowUps = Array.isArray(followUpAnswers)
    ? sanitizePlainValue(followUpAnswers)
    : [];

  return {
    title: cleanSeed
      ? `Cadre · ${cleanSeed.slice(0, 64)}`
      : `Cadre ${periodizationRhythm} · ${targetWeeklyHours}h/sem (${primaryLimiter})`,
    seedPrompt: cleanSeed,
    coreAnswers: answers,
    followUpAnswers: cleanFollowUps,
    capacitySummary: m,
    hierarchy,
    engineDirectives,
    mesocycleSequence,
    generatedGoals,
    transferMatrix,
    coachSynthesis: `Cadre ${periodizationRhythm} (${intensityModel}) ancré sur ${baselineHours} h/sem -> cible ${targetWeeklyHours} h/sem, stimulus ${stimulusPlacement}${preloadKjTarget > 0 ? ` (${preloadKjTarget} kJ)` : ""}, priorité ${primaryLimiter}.`,
  };
}

/**
 * Génère le bilan fin de bloc / mésocycle sur 28 jours face au blueprint actif.
 * @param {object} [params={}]
 */
export function buildBlockReviewSummary({
  activeBlueprint = null,
  activities = [],
  wellness = [],
  athleteFootprint = null,
  todayIso = new Date().toISOString().slice(0, 10),
} = {}) {
  const safeToday = ISO_DATE_RE.test(String(todayIso).slice(0, 10))
    ? String(todayIso).slice(0, 10)
    : new Date().toISOString().slice(0, 10);
  const cutoff28 = addDaysIso(safeToday, -27);
  const actList = Array.isArray(activities) ? activities : [];
  const wellList = Array.isArray(wellness) ? wellness : [];

  const recentActs = actList.filter((a) => {
    const d = String(a?.start_date_local ?? a?.start_date ?? "").slice(0, 10);
    return d >= cutoff28 && d <= safeToday && Number(a?.moving_time ?? 0) > 0;
  });

  const totalHours28 = recentActs.reduce(
    (sum, a) => sum + (Number(a.moving_time) || 0) / 3600,
    0
  );
  const realizedWeeklyHours = round1(
    recentActs.length > 0
      ? totalHours28 / 4
      : Number(athleteFootprint?.weeklyHoursAvg) || 0
  );

  const kboxSessions28d = recentActs.filter(isKboxOrStrengthActivity).length;
  const kboxPerWeekRealized = round2(kboxSessions28d / 4);
  const keySessions28d = recentActs.filter(
    (a) => Number(a.icu_training_load) >= 95 || Number(a.moving_time) >= 9000
  ).length;

  const longDecs = recentActs
    .filter((a) => Number(a.moving_time) >= 10800)
    .map(extractActivityDecouplingPct)
    .filter((v) => v !== null);
  const avgDecouplingLongRidesPct =
    longDecs.length > 0
      ? round2(longDecs.reduce((s, v) => s + v, 0) / longDecs.length)
      : null;

  const recentWell = wellList
    .filter((w) => {
      const id = String(w?.id ?? "");
      return id >= cutoff28 && id <= safeToday;
    })
    .sort((a, b) => String(a.id).localeCompare(String(b.id)));
  const hrvValues = recentWell
    .map((w) => Number(w?.hrv))
    .filter((v) => Number.isFinite(v) && v > 0);
  const avgHrv28d =
    hrvValues.length > 0
      ? round1(hrvValues.reduce((s, v) => s + v, 0) / hrvValues.length)
      : null;
  const latestHrv =
    hrvValues.length > 0 ? round1(hrvValues[hrvValues.length - 1]) : null;
  const hrvTrendPct =
    avgHrv28d && latestHrv
      ? round1(((latestHrv - avgHrv28d) / avgHrv28d) * 100)
      : null;

  const directives = activeBlueprint?.engineDirectives ?? {};
  const targetWeeklyHours = Number(directives?.volumeDirective?.targetWeeklyHours) || 0;
  const volumeAdherencePct =
    targetWeeklyHours > 0
      ? Math.round((realizedWeeklyHours / targetWeeklyHours) * 100)
      : null;

  const recommendations = [];
  let status = "ON_TRACK";

  if (hrvTrendPct !== null && hrvTrendPct <= -10) {
    status = "RECOVERY_NEEDED";
    recommendations.push(
      `HRV récente en retrait (${hrvTrendPct} % vs moyenne 28j) : insérer une semaine de décharge -30 % ou basculer sur rythme 2:1.`
    );
  }
  if (volumeAdherencePct !== null && volumeAdherencePct < 80) {
    if (status === "ON_TRACK") status = "ADJUST_VOLUME";
    recommendations.push(
      `Volume réalisé (${realizedWeeklyHours} h/sem) sous la cible (${targetWeeklyHours} h/sem, ${volumeAdherencePct} %) : recalibrer targetWeeklyHours pour v(N+1).`
    );
  }
  if (avgDecouplingLongRidesPct !== null && avgDecouplingLongRidesPct > 5.0) {
    recommendations.push(
      `Dérive Pa:Hr toujours > 5 % (${avgDecouplingLongRidesPct} %) : maintenir les blocs en pré-fatigue kJ et consolider la nutrition glucidique.`
    );
  }
  const targetKbox = Number(directives?.holisticQuotas?.kboxPerWeek) || 0;
  if (targetKbox > 0 && kboxPerWeekRealized < targetKbox * 0.7) {
    recommendations.push(
      `Quota kBox partiel (${kboxPerWeekRealized}/sem vs ${targetKbox}/sem) : sécuriser les créneaux WebStrength en début de semaine.`
    );
  }
  if (recommendations.length === 0) {
    recommendations.push(
      "Adhérence solide : prêt à passer à la phase suivante (Transmutation) ou +5 % de densité spécifique."
    );
  }

  return {
    windowDays: 28,
    todayIso: safeToday,
    realizedWeeklyHours,
    targetWeeklyHours,
    volumeAdherencePct,
    totalSessions28d: recentActs.length,
    keySessions28d,
    kboxSessions28d,
    kboxPerWeekRealized,
    avgDecouplingLongRidesPct,
    avgHrv28d,
    latestHrv,
    hrvTrendPct,
    status,
    summaryText: `Bilan 28j : ${realizedWeeklyHours} h/sem (${volumeAdherencePct ?? "—"} % cible), ${keySessions28d} séances clés, ${kboxSessions28d} kBox${avgDecouplingLongRidesPct !== null ? `, dérive Pa:Hr ${avgDecouplingLongRidesPct} %` : ""}.`,
    recommendations,
    nextVersionPatch: {
      targetWeeklyHours:
        status === "ADJUST_VOLUME" && realizedWeeklyHours > 0
          ? realizedWeeklyHours
          : targetWeeklyHours || realizedWeeklyHours,
      suggestedRhythm:
        status === "RECOVERY_NEEDED"
          ? "2:1"
          : directives?.periodizationRhythm ?? "3:1",
    },
  };
}
