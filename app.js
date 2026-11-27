/**
 * Contrôleur principal de WebPlanner (ES2024+ natif zéro-build, offline-first).
 * Manipulation DOM exclusivement sécurisée (`createElement`, `textContent`, `replaceChildren`).
 */

import {
  DEFAULT_SISTER_APP_URLS,
  SISTER_APP_KEYS,
  loadVault,
  resetVault,
  saveVault,
} from "./plannerVault.js";
import {
  activateTrainingBlueprintVersion,
  buildAvailabilityFromFootprint,
  computeAthleteWeeklyFootprint,
  deleteGoal,
  deleteMesocycle,
  deleteTrainingBlueprint,
  exportAllPlannerData,
  getActiveTrainingBlueprint,
  getAvailabilityTemplate,
  getIntervalsSyncMeta,
  getSnapshot,
  getWeeklyDraft,
  importAllPlannerData,
  listGoals,
  listIntervalsActivities,
  listIntervalsWellness,
  listMesocycles,
  listTrainingBlueprints,
  recordWeeklyDraftPush,
  saveAvailabilityTemplate,
  saveGoal,
  saveIntervalsSyncMeta,
  saveMesocycle,
  saveSnapshot,
  saveTrainingBlueprint,
  saveWeeklyDraft,
} from "./storage.js";
import { createOutbox } from "./outbox.js";
import { createDriveSync } from "./driveSync.js";
import {
  buildFallbackHorizonSnapshot90d,
  computeCalendarDiff,
  fetchActivitiesWindow,
  fetchWellnessWindow,
  pushWeeklyDraftToIntervals,
  syncIntervalsDatabase,
} from "./intervalsPlannerClient.js";
import {
  computeHorizonTrajectory,
  computeMultidimensionalReadiness,
  generateWeeklyDraft,
  recalibrateDraftForToday,
  resolveIsoWeekDates,
} from "./plannerEngine.js";
import {
  ARCHETYPES,
  ARCHETYPE_IDS,
  buildWorkoutFromArchetype,
} from "./workoutBuilder.js";
import {
  fetchAvailableGeminiModels,
  generateCoachBriefingWithGemini,
  generateDiagnosticFollowUpQuestionsWithGemini,
  refineBlueprintNarrativeWithGemini,
} from "./geminiCoach.js";
import {
  buildBlockReviewSummary,
  buildCoreDiagnosticQuestions,
  compileTrainingBlueprint,
  computeCapacityGapDiagnosis,
} from "./goalDiagnostic.js";

const DAY_KEYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];
const DAY_LABELS = Object.freeze({
  mon: "Lundi",
  tue: "Mardi",
  wed: "Mercredi",
  thu: "Jeudi",
  fri: "Vendredi",
  sat: "Samedi",
  sun: "Dimanche",
});

const SISTER_APP_META = Object.freeze({
  webstrength: { label: "WebStrength", desc: "Force excentrique kBox" },
  webbreath: { label: "WebBreath", desc: "Cohérence vagale & souffle" },
  webrecovery: { label: "WebRecovery", desc: "KAATSU, IHHT & Récup" },
  webmental: { label: "WebMental", desc: "JITAI, PETTLEP & NSDR" },
  "neuro-readiness": { label: "Neuro-Readiness", desc: "PVT & Stroop cortex" },
  "wblt-ankle-pwa": { label: "WBLT Cheville", desc: "Dorsiflexion & isométrie" },
  "reset-t6t7-pwa": { label: "Reset T6-T7", desc: "Décompression thoracique" },
  "tabatapro-pwa": { label: "TabataPro", desc: "Chrono HIIT / Tabata" },
  "handgrip-pwa": { label: "Handgrip", desc: "Force préhension SNC" },
});

const plannerOutbox = createOutbox({
  dbName: "webplanner_outbox_v1",
  fallbackStorageKey: "WEBPLANNER_OUTBOX_FALLBACK_V1",
});

const driveSync = createDriveSync({ app: "webplanner" });

const storageApiForSync = Object.freeze({
  getIntervalsSyncMeta,
  saveIntervalsSyncMeta,
  upsertIntervalsActivities: async (rows) => {
    const mod = await import("./storage.js");
    return mod.upsertIntervalsActivities(rows);
  },
  upsertIntervalsWellness: async (rows) => {
    const mod = await import("./storage.js");
    return mod.upsertIntervalsWellness(rows);
  },
  listIntervalsActivities,
  listIntervalsWellness,
  getSnapshot,
  saveSnapshot,
});

const state = {
  activeTab: "today",
  demoMode: false,
  isSyncing: false,
  lastSyncError: null,
  vault: loadVault(),
  weekIso: getIsoWeekKey(new Date()),
  todayIso: formatLocalYmd(new Date()),
  goals: [],
  mesocycles: [],
  availability: null,
  horizonSnapshot: null,
  readinessResult: null,
  trajectoryContext: null,
  weeklyDraft: null,
  remoteEvents: [],
  recentActivities48h: [],
  wellnessWindow: [],
  intervalsActivitiesCount: 0,
  intervalsWellnessCount: 0,
  intervalsSyncMeta: null,
  athleteFootprint: null,
  activeBlueprint: null,
  blueprintsHistory: [],
  capacityDiagnosis: null,
  coreQuestions: [],
  followUpQuestions: [],
  followUpMeta: null,
  coreAnswers: {},
  coreNotes: {},
  followUpAnswers: {},
  blockReview: null,
  weekModelOverridden: false,
  coachBriefing: null,
  deferredInstallPrompt: null,
};

// =========================================================================
// UTILITAIRES DOM & DATES SÉCURISÉS
// =========================================================================

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function formatLocalYmd(dateObj = new Date()) {
  const d = dateObj instanceof Date ? dateObj : new Date(dateObj);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function addDaysYmd(ymd, deltaDays) {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + deltaDays);
  return d.toISOString().slice(0, 10);
}

function getIsoWeekKey(dateInput = new Date()) {
  const d = new Date(
    Date.UTC(dateInput.getFullYear(), dateInput.getMonth(), dateInput.getDate())
  );
  const dayNum = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((d - yearStart) / 86400000 + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(weekNo).padStart(2, "0")}`;
}

function isSafeHttpsUrl(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return false;
  try {
    const parsed = new URL(rawUrl.trim());
    return (
      parsed.protocol === "https:" && !parsed.username && !parsed.password
    );
  } catch {
    return false;
  }
}

let toastTimer = null;
function showToast(message, isError = false) {
  const banner = document.getElementById("toast-status");
  if (!banner) return;
  banner.textContent = String(message);
  banner.className = isError ? "error-banner" : "toast-banner";
  banner.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    banner.hidden = true;
  }, 5000);
}

function setLoadingSkeleton(visible) {
  const sk = document.getElementById("loading-skeleton");
  if (sk) sk.hidden = !visible;
}

function setSyncErrorBanner(errorMsg) {
  state.lastSyncError = errorMsg || null;
  const bar = document.getElementById("sync-error-bar");
  const text = document.getElementById("sync-error-text");
  if (!bar || !text) return;
  if (!errorMsg) {
    bar.hidden = true;
    text.textContent = "";
  } else {
    text.textContent = String(errorMsg);
    bar.hidden = false;
  }
}

function buildDefaultAvailability() {
  return {
    id: "default",
    name: "Gabarit Hebdomadaire Standard",
    isDefault: true,
    isUserCustomized: false,
    days: {
      mon: { availableMinutes: 50, allowedSports: ["WeightTraining", "Ride"], equipment: { ht: true, kbox: true, outdoor: false } },
      tue: { availableMinutes: 75, allowedSports: ["Ride", "Run"], equipment: { ht: true, kbox: false, outdoor: true } },
      wed: { availableMinutes: 60, allowedSports: ["Ride", "WeightTraining"], equipment: { ht: true, kbox: true, outdoor: true } },
      thu: { availableMinutes: 75, allowedSports: ["Ride", "Run"], equipment: { ht: true, kbox: false, outdoor: true } },
      fri: { availableMinutes: 45, allowedSports: ["Ride"], equipment: { ht: true, kbox: false, outdoor: true } },
      sat: { availableMinutes: 180, allowedSports: ["Ride", "Run"], equipment: { ht: true, kbox: false, outdoor: true } },
      sun: { availableMinutes: 150, allowedSports: ["Ride", "Run"], equipment: { ht: true, kbox: false, outdoor: true } },
    },
  };
}

// =========================================================================
// NAVIGATION ONGLETS & MODALES NATIVE <dialog>
// =========================================================================

function switchTab(tabId) {
  const validTabs = ["today", "week", "goals", "settings"];
  if (!validTabs.includes(tabId)) return;
  state.activeTab = tabId;

  const tabs = Array.from(document.querySelectorAll('[role="tab"]'));
  for (const tab of tabs) {
    const selected = tab.dataset.tab === tabId;
    tab.setAttribute("aria-selected", selected ? "true" : "false");
    tab.tabIndex = selected ? 0 : -1;
    tab.toggleAttribute("focusgroupstart", selected);
    if (selected) {
      tab.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  }

  for (const id of validTabs) {
    const panel = document.getElementById(`panel-${id}`);
    if (panel) panel.hidden = id !== tabId;
  }
}

function setupTabsNavigation() {
  const tablist = document.getElementById("main-tablist");
  if (!tablist) return;
  const tabs = Array.from(tablist.querySelectorAll('[role="tab"]'));

  tablist.addEventListener("click", (e) => {
    const btn = e.target.closest('[role="tab"]');
    if (btn?.dataset?.tab) {
      switchTab(btn.dataset.tab);
    }
  });

  // Fallback clavier si focusgroup natif absent (Firefox / Safari)
  tablist.addEventListener("keydown", (e) => {
    const currentIdx = tabs.indexOf(document.activeElement);
    if (currentIdx === -1) return;
    let nextIdx = currentIdx;
    if (e.key === "ArrowRight") nextIdx = (currentIdx + 1) % tabs.length;
    else if (e.key === "ArrowLeft") nextIdx = (currentIdx - 1 + tabs.length) % tabs.length;
    else if (e.key === "Home") nextIdx = 0;
    else if (e.key === "End") nextIdx = tabs.length - 1;
    else return;

    e.preventDefault();
    tabs[nextIdx].focus();
    if (tabs[nextIdx].dataset.tab) {
      switchTab(tabs[nextIdx].dataset.tab);
    }
  });
}

function setupDialogs() {
  const dialogs = Array.from(document.querySelectorAll("dialog"));
  for (const dialog of dialogs) {
    dialog.addEventListener("close", () => {
      dialog.returnValue = "";
    });
  }

  // Repli light-dismiss pour Safari si closedby="any" non supporté
  if (!("closedBy" in HTMLDialogElement.prototype)) {
    const outside = (e, dialog) => {
      const r = dialog.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    for (const dialog of document.querySelectorAll('dialog[closedby="any"]')) {
      let pressedOutside = false;
      dialog.addEventListener("pointerdown", (e) => {
        pressedOutside = outside(e, dialog);
      });
      dialog.addEventListener("pointerup", (e) => {
        if (pressedOutside && outside(e, dialog)) dialog.close();
      });
    }
  }
}

// =========================================================================
// CALCULS TRAJECTOIRE & MODE PRÉVISUALISATION DÉMO (ZÉRO ÉCRITURE DB)
// =========================================================================

function recomputeTrajectory() {
  const snapData = state.horizonSnapshot?.data ?? null;
  const latestWellness =
    state.wellnessWindow.length > 0
      ? state.wellnessWindow[state.wellnessWindow.length - 1]
      : null;

  const currentCtl =
    latestWellness?.ctl ?? snapData?.currentLoad?.ctl ?? 50;
  const currentAtl =
    latestWellness?.atl ?? snapData?.currentLoad?.atl ?? currentCtl;

  state.trajectoryContext = computeHorizonTrajectory({
    currentCtl,
    currentAtl,
    goals: state.goals.filter((g) => g.status !== "archived"),
    mesocycles: state.mesocycles,
    athleteProfile: state.vault,
    horizonSnapshot: snapData,
    athleteFootprint: state.athleteFootprint,
    trainingBlueprint: state.activeBlueprint,
    nowIso: state.todayIso,
  });
}

function enterDemoPreviewMode() {
  state.demoMode = true;
  setSyncErrorBanner(null);

  const demoActivities = [];
  for (let w = 0; w < 8; w += 1) {
    const weekStartOffset = -(w * 7 + 6);
    const pattern = [
      { dayOffset: 0, type: "WeightTraining", min: 60, tss: 55, strain: 95 },
      { dayOffset: 1, type: "Ride", min: 150, tss: 155 },
      { dayOffset: 2, type: "Ride", min: 210, tss: 170 },
      { dayOffset: 3, type: "Ride", min: 150, tss: 160 },
      { dayOffset: 4, type: "WeightTraining", min: 60, tss: 50, strain: 85 },
      { dayOffset: 4, type: "Ride", min: 90, tss: 65 },
      { dayOffset: 5, type: "Ride", min: 390, tss: 295 },
      { dayOffset: 6, type: "Ride", min: 360, tss: 265 },
    ];
    for (let i = 0; i < pattern.length; i += 1) {
      const p = pattern[i];
      const d = addDaysYmd(state.todayIso, weekStartOffset + p.dayOffset);
      demoActivities.push({
        id: `demo_${w}_${i}`,
        type: p.type,
        start_date_local: `${d}T08:30:00`,
        moving_time: p.min * 60,
        icu_training_load: p.tss,
        EccentricStrainIndex: p.strain ?? null,
      });
    }
  }

  state.athleteFootprint = computeAthleteWeeklyFootprint(demoActivities, {
    lookbackWeeks: 8,
    nowIso: state.todayIso,
  });
  state.intervalsActivitiesCount = demoActivities.length;
  state.intervalsWellnessCount = 60;
  state.demoActivities = demoActivities;
  state.recentActivities48h = demoActivities.slice(-4);
  state.wellnessWindow = [
    { id: addDaysYmd(state.todayIso, -1), hrv: 72, restingHR: 45, ctl: 106, atl: 112, CogLoadUA: 18 },
    { id: state.todayIso, hrv: 76, restingHR: 44, sleepSecs: 7.75 * 3600, ctl: 108, atl: 110, WBLTAsym: 0.25, RaideurCheville: 2 },
  ];

  const demoBaseline = {
    hrv: { median: 70, mad: 5.5, count: 60 },
    restingHR: { median: 46, mad: 2.0, count: 60 },
    sleepSecs: { median: 7.5 * 3600, mad: 1800, count: 60 },
    HandgripMean: { median: 48, mad: 2.2, count: 45 },
    PVTMedianMs: { median: 238, mad: 12, count: 45 },
  };

  state.horizonSnapshot = {
    snapshotKey: "horizon_snapshot",
    source: "demo_preview_25h",
    updatedAt: new Date().toISOString(),
    data: {
      currentLoad: { ctl: 108, atl: 110, tsb: -2, date: state.todayIso },
      weeklyVolume: { avgWeeklyHours: state.athleteFootprint.weeklyHoursAvg },
      biomarkers60d: demoBaseline,
      athleteFootprint: state.athleteFootprint,
    },
  };

  state.readinessResult = computeMultidimensionalReadiness({
    todayWellness: {
      ...state.wellnessWindow[1],
      HandgripMean: 49.2,
      PVTMedianMs: 232,
    },
    prevEveningWellness: state.wellnessWindow[0],
    recentActivities48h: [],
    baselineStats60d: demoBaseline,
    athleteProfile: state.vault,
    nowIso: new Date().toISOString(),
  });

  state.goals = [
    {
      id: "demo_goal_a",
      title: "Cyclosportive Haute-Montagne (Priorité A)",
      horizon: "long",
      category: "event",
      priority: "A",
      targetDate: addDaysYmd(state.todayIso, 112),
      status: "active",
      metrics: { targetCtl: 120 },
    },
    {
      id: "demo_goal_b",
      title: "SV2 365 W & Durabilité 25h/sem",
      horizon: "medium",
      category: "physio",
      priority: "B",
      targetDate: addDaysYmd(state.todayIso, 65),
      status: "active",
      metrics: { metric: "sv2W", targetValue: 365 },
    },
  ];
  state.mesocycles = [
    {
      id: "demo_meso_1",
      name: "Bloc Volume Polarisé 25h/sem",
      startDate: state.todayIso,
      durationWeeks: 4,
      distributionModel: "polarized",
    },
  ];

  state.availability = buildAvailabilityFromFootprint(state.athleteFootprint, {
    baseAvailability: buildDefaultAvailability(),
  });
  state.capacityDiagnosis = computeCapacityGapDiagnosis({
    activities: demoActivities,
    wellness: state.wellnessWindow,
    athleteFootprint: state.athleteFootprint,
    horizonSnapshot: state.horizonSnapshot,
    athleteProfile: state.vault,
    nowIso: state.todayIso,
  });
  const demoBp = compileTrainingBlueprint({
    seedPrompt: "Durabilité montagne 25h/semaine & résistance post-2000 kJ",
    capacityDiagnosis: state.capacityDiagnosis,
    coreAnswers: {
      q_horizon: "event_peak",
      q_signature: "ultra_durability",
      q_limiter: "durability_kj",
      q_stimulus_volume: "fatigued_maintain",
      q_rhythm_holistic: "block_issurin_perf",
    },
    athleteProfile: state.vault,
    athleteFootprint: state.athleteFootprint,
    todayIso: state.todayIso,
  });
  state.activeBlueprint = {
    ...demoBp,
    id: "demo_bp_v1",
    versionNumber: 1,
    status: "active",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  state.blueprintsHistory = [state.activeBlueprint];
  state.blockReview = null;
  state.weekModelOverridden = false;
  recomputeTrajectory();
  state.weeklyDraft = generateWeeklyDraft({
    weekIso: state.weekIso,
    trajectoryContext: state.trajectoryContext,
    availabilityTemplate: state.availability,
    readinessResult: state.readinessResult,
    existingRemoteEvents: [],
    athleteProfile: state.vault,
    sisterAppUrls: state.vault.SISTER_APP_URLS,
    athleteFootprint: state.athleteFootprint,
    trainingBlueprint: state.activeBlueprint,
    distributionMode: "TIZ",
    modelType: "POLARIZED",
  });

  renderAll();
  showToast("Prévisualisation test UI active (25h/sem + Cadre v1) — aucune écriture locale.");
}

async function exitDemoPreviewMode() {
  state.demoMode = false;
  state.coachBriefing = null;
  state.blockReview = null;
  state.coreQuestions = [];
  state.followUpQuestions = [];
  await reloadPlannerData();
  showToast("Mode prévisualisation fermé.");
}

// =========================================================================
// RENDU DES 4 ONGLETS & DES 5 ÉTATS UI (DESIGN.md)
// =========================================================================

function renderTopbarStatus() {
  const netBadge = document.getElementById("network-badge");
  const isOnline = navigator.onLine !== false;
  if (netBadge) {
    netBadge.textContent = isOnline ? "En ligne" : "Hors-ligne";
    netBadge.className = `status-pill ${isOnline ? "is-online" : "is-offline"}`;
  }

  const icuPill = document.getElementById("intervals-status-pill");
  if (icuPill) {
    const hasKey = Boolean(state.vault?.INTERVALS_API_KEY);
    icuPill.textContent = state.demoMode
      ? "Intervals : Démo UI"
      : hasKey
        ? "Intervals : OK"
        : "Intervals : Clé requise";
    icuPill.className = `status-pill ${
      state.demoMode ? "is-warn" : hasKey ? "is-online" : "is-offline"
    }`;
  }

  const tsPill = document.getElementById("sync-timestamp-pill");
  if (tsPill) {
    if (state.isSyncing) {
      tsPill.textContent = "Sync : en cours…";
      tsPill.className = "status-pill is-warn tabular-num";
    } else if (state.intervalsSyncMeta?.lastSyncAt) {
      const syncMs = Date.parse(state.intervalsSyncMeta.lastSyncAt);
      const ageHours = Number.isFinite(syncMs)
        ? Math.max(0, (Date.now() - syncMs) / 3600000)
        : 0;
      const hm = state.intervalsSyncMeta.lastSyncAt.slice(11, 16);
      tsPill.textContent =
        ageHours >= 24
          ? `Sync : ${Math.floor(ageHours / 24)}j (périmé)`
          : `Sync : ${hm}`;
      tsPill.className = `status-pill tabular-num ${
        ageHours >= 24 ? "is-warn" : "is-online"
      }`;
    } else {
      tsPill.textContent = "Sync : —";
      tsPill.className = "status-pill tabular-num";
    }
  }

  const demoBar = document.getElementById("demo-preview-bar");
  if (demoBar) {
    demoBar.hidden = !state.demoMode;
  }
}

async function refreshOutboxCount() {
  const countEl = document.getElementById("outbox-count");
  if (!countEl) return;
  try {
    const n = await plannerOutbox.countOutbox();
    countEl.textContent = String(n);
  } catch {
    countEl.textContent = "0";
  }
}

function renderZScoreGauges(r) {
  const panel = document.getElementById("zscore-gauges-panel");
  if (!panel) return;

  const z = r?.zScores ?? {};
  const gauges = [
    {
      label: "SNA · HRV rMSSD",
      val: typeof z.hrv === "number" ? z.hrv : null,
      higherIsBetter: true,
    },
    {
      label: "FC Repos (faveur)",
      val: typeof z.restingHR === "number" ? -z.restingHR : null,
      higherIsBetter: true,
    },
    {
      label: "SNC · Handgrip / PVT",
      val:
        typeof z.handgrip === "number"
          ? z.handgrip
          : typeof z.pvt === "number"
            ? z.pvt
            : typeof z.stroop === "number"
              ? z.stroop
              : null,
      higherIsBetter: true,
    },
    {
      label: "Sommeil (28j)",
      val: typeof z.sleep === "number" ? z.sleep : null,
      higherIsBetter: true,
    },
  ];

  const items = gauges.map((g) => {
    const wrap = el("div", "zscore-item");
    const head = el("div", "zscore-head");
    const nameEl = el("span", "zscore-name", g.label);
    const valStr =
      g.val !== null && Number.isFinite(g.val)
        ? `${g.val >= 0 ? "+" : ""}${g.val.toFixed(2)}σ`
        : "—";
    const valEl = el("span", "zscore-val tabular-num", valStr);
    head.append(nameEl, valEl);

    const track = el("div", "zscore-track");
    const zero = el("span", "zscore-zero");
    const fill = el("span", "zscore-fill");

    if (g.val !== null && Number.isFinite(g.val)) {
      const clamped = Math.max(-2, Math.min(2, g.val));
      const pctFromCenter = (Math.abs(clamped) / 2) * 50;
      const leftPct = clamped >= 0 ? 50 : 50 - pctFromCenter;
      fill.style.left = `${leftPct}%`;
      fill.style.width = `${Math.max(2, pctFromCenter)}%`;
      fill.style.backgroundColor =
        clamped <= -1.5
          ? "var(--z5)"
          : clamped < -0.5
            ? "var(--z4)"
            : clamped >= 0.3
              ? "var(--z3)"
              : "var(--z2)";
    } else {
      fill.style.left = "49%";
      fill.style.width = "2%";
      fill.style.backgroundColor = "var(--z1)";
    }

    track.append(zero, fill);
    const scale = el("div", "zscore-scale");
    scale.append(el("span", "", "-2σ"), el("span", "", "0"), el("span", "", "+2σ"));

    wrap.append(head, track, scale);
    return wrap;
  });

  panel.replaceChildren(...items);
}

function createSessionCard(session, { editable = false, index = -1 } = {}) {
  const isNote = session.category === "NOTE";
  const isManual = Boolean(session.lockedManual);
  const card = el(
    "article",
    `session-card ${isManual ? "is-locked-manual" : isNote ? "is-note" : "is-workout"}`
  );

  const head = el("div", "meta-row");
  const title = el("strong", "", session.name || "Séance");
  const badge = el(
    "span",
    `pill-badge ${isManual ? "is-locked" : isNote ? "is-green" : "is-amber"}`,
    isManual ? "MANUEL VERROUILLÉ" : `${session.category} · ${session.type || "Note"}`
  );
  head.append(title, badge);
  card.append(head);

  const meta = el(
    "div",
    "muted-text tabular-num",
    `${session.date || ""} · ${session.durationMin ?? 0} min · ${session.icu_training_load ?? 0} TSS${session.locked ? " · Verrouillé" : ""}`
  );
  card.append(meta);

  if (session.transferApplied && !isNote && !isManual) {
    const tBadges = el("div", "badges-wrap");
    const ta = session.transferApplied;
    if (ta.placementMode === "fatigued_kj") {
      tBadges.append(
        el(
          "span",
          "pill-badge is-amber tabular-num",
          `Post-${ta.preloadKjEstimated || 1800} kJ`
        )
      );
    } else {
      tBadges.append(el("span", "pill-badge is-info", "À frais"));
    }
    const sigMap = {
      climbing_torque: "Couple 65rpm",
      stochastic_surges: "Relances",
      steady_tte: "Seuil TTE",
    };
    if (ta.effortSignature && sigMap[ta.effortSignature]) {
      tBadges.append(el("span", "pill-badge", sigMap[ta.effortSignature]));
    }
    card.append(tBadges);
  }

  if (session.evolutionNote) {
    card.append(el("div", "evolution-note", session.evolutionNote));
  }

  if (session.description) {
    const pre = el("pre", "workout-doc-preview", session.description);
    card.append(pre);
  }

  const actions = el("div", "actions-row");
  if (session.sisterAppUrl && isSafeHttpsUrl(session.sisterAppUrl)) {
    const appLabel = SISTER_APP_META[session.sisterApp]?.label ?? session.sisterApp;
    const link = el("a", "btn btn-accent btn-sm", `Ouvrir ${appLabel} ↗`);
    link.href = session.sisterAppUrl;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    actions.append(link);
  }

  if (editable && !isManual && index >= 0) {
    const editBtn = el("button", "btn btn-secondary btn-sm", "Éditer créneau");
    editBtn.type = "button";
    editBtn.addEventListener("click", () => openSlotEditDialog(index));
    actions.append(editBtn);
  }

  if (actions.childNodes.length > 0) {
    card.append(actions);
  }

  return card;
}

function renderTodayTab() {
  const emptyPanel = document.getElementById("empty-state-panel");
  const hasRealData =
    state.demoMode ||
    Boolean(state.vault?.INTERVALS_API_KEY) ||
    state.intervalsActivitiesCount > 0 ||
    state.horizonSnapshot !== null ||
    state.readinessResult !== null;
  if (emptyPanel) {
    emptyPanel.hidden = hasRealData;
  }

  const r = state.readinessResult;
  const scoreEl = document.getElementById("readiness-score-value");
  if (scoreEl) scoreEl.textContent = r?.score != null ? String(r.score) : "—";

  const subMap = {
    "sub-auto": r?.subScores?.auto,
    "sub-snc": r?.subScores?.snc,
    "sub-musc": r?.subScores?.musc,
    "sub-meta": r?.subScores?.meta,
  };
  for (const [id, val] of Object.entries(subMap)) {
    const node = document.getElementById(id);
    if (node) node.textContent = val != null ? `${val}` : "—";
  }

  const confEl = document.getElementById("readiness-confidence-text");
  if (confEl) {
    confEl.textContent = r
      ? `Couverture capteurs : ${Math.round((r.confidence ?? 0) * 100)} %`
      : "Couverture capteurs : —";
  }

  const decEl = document.getElementById("readiness-decision-badge");
  if (decEl) {
    const tier = r?.effectiveDecision ?? "INSUFFICIENT_DATA";
    decEl.textContent = tier;
    decEl.className = `pill-badge ${
      tier === "GREEN_NOMINAL"
        ? "is-green"
        : tier === "RED_OFF_RECOVERY"
          ? "is-red"
          : tier === "AMBER_ADJUST" || tier === "ORANGE_Z1_SV1"
            ? "is-amber"
            : ""
    }`;
  }

  const fpEl = document.getElementById("today-footprint-metrics");
  if (fpEl) {
    const fp = state.athleteFootprint;
    const latestW =
      state.wellnessWindow.length > 0
        ? state.wellnessWindow[state.wellnessWindow.length - 1]
        : null;
    const ctlVal =
      latestW?.ctl ?? state.horizonSnapshot?.data?.currentLoad?.ctl ?? null;
    const atlVal =
      latestW?.atl ?? state.horizonSnapshot?.data?.currentLoad?.atl ?? null;

    if (!fp || fp.totalActivitiesAnalyzed === 0) {
      fpEl.replaceChildren(
        el("span", "muted-text", "Aucune empreinte historique chargée (en attente de sync).")
      );
    } else {
      fpEl.replaceChildren(
        el("span", "", `${fp.weeklyHoursAvg} h/sem`),
        el("span", "", `${fp.weeklyTssAvg} TSS/sem`),
        el("span", "", `${fp.weeklySessionsAvg} séances/sem`),
        el(
          "span",
          "muted-text",
          ctlVal != null
            ? `CTL ${Math.round(ctlVal)} · ATL ${Math.round(atlVal ?? ctlVal)}`
            : `${fp.totalActivitiesAnalyzed} séances (${fp.lookbackWeeks} sem.)`
        )
      );
    }
  }

  renderZScoreGauges(r);

  const vetoRow = document.getElementById("veto-badges-row");
  if (vetoRow) {
    const pills = [];
    if (r?.gates?.eccentric && r.gates.eccentric !== "OPEN") {
      pills.push(el("span", "pill-badge is-red", `kBox 48h : ${r.gates.eccentric}`));
    }
    if (r?.gates?.ankle && r.gates.ankle !== "ANKLE_CLEAR") {
      pills.push(el("span", "pill-badge is-amber", `Cheville WBLT : ${r.gates.ankle}`));
    }
    if (r?.gates?.sncSnaCritical) {
      pills.push(el("span", "pill-badge is-red", "SNC / SNA Critique"));
    }
    if (r?.gates?.corticalSaturation) {
      pills.push(el("span", "pill-badge is-amber", "Saturation Corticale"));
    }
    if (r?.gates?.coldBathBlocked) {
      pills.push(el("span", "pill-badge is-red", "Bain froid interdit (<4h kBox)"));
    }
    if (pills.length === 0) {
      pills.push(el("span", "pill-badge is-green", "Aucun veto physiologique actif"));
    }
    vetoRow.replaceChildren(...pills);
  }

  const todayLabel = document.getElementById("today-date-label");
  if (todayLabel) {
    todayLabel.textContent = `Date J0 : ${state.todayIso} (Semaine ${state.weekIso})`;
  }

  const todayList = document.getElementById("today-sessions-list");
  if (todayList) {
    const todaySessions = (state.weeklyDraft?.sessions ?? []).filter(
      (s) => String(s.date ?? s.start_date_local ?? "").slice(0, 10) === state.todayIso
    );
    if (todaySessions.length === 0) {
      todayList.replaceChildren(
        el(
          "p",
          "muted-text",
          "Aucune séance planifiée pour aujourd'hui dans le brouillon courant. Ouvrez « Atelier Semaine » pour générer le plan."
        )
      );
    } else {
      todayList.replaceChildren(
        ...todaySessions.map((s) => createSessionCard(s))
      );
    }
  }

  const sisterGrid = document.getElementById("sister-apps-grid");
  if (sisterGrid) {
    const urlMap = state.vault?.SISTER_APP_URLS ?? DEFAULT_SISTER_APP_URLS;
    const links = SISTER_APP_KEYS.map((key) => {
      const url = urlMap[key] ?? DEFAULT_SISTER_APP_URLS[key];
      const meta = SISTER_APP_META[key] ?? { label: key, desc: "" };
      const a = el("a", "sister-link");
      if (isSafeHttpsUrl(url)) a.href = url;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      a.append(el("strong", "", `${meta.label} ↗`), el("small", "", meta.desc));
      return a;
    });
    sisterGrid.replaceChildren(...links);
  }
}

function renderAvailabilityTable() {
  const tbody = document.getElementById("availability-table-body");
  if (!tbody || !state.availability) return;

  const rows = DAY_KEYS.map((dayKey) => {
    const d = state.availability.days[dayKey] ?? {
      availableMinutes: 60,
      allowedSports: ["Ride"],
      equipment: { ht: true, kbox: false, outdoor: true },
    };
    const tr = document.createElement("tr");
    tr.dataset.dayKey = dayKey;

    const tdDay = el("td", "", DAY_LABELS[dayKey]);
    tdDay.dataset.label = "Jour";

    const tdMin = el("td");
    tdMin.dataset.label = "Minutes max";
    const minInput = document.createElement("input");
    minInput.type = "number";
    minInput.min = "0";
    minInput.max = "480";
    minInput.step = "5";
    minInput.value = String(d.availableMinutes ?? 0);
    minInput.dataset.field = "availableMinutes";
    tdMin.append(minInput);

    const tdSports = el("td");
    tdSports.dataset.label = "Sports permis";
    const sportsInput = document.createElement("input");
    sportsInput.type = "text";
    sportsInput.value = (d.allowedSports ?? []).join(", ");
    sportsInput.dataset.field = "allowedSports";
    tdSports.append(sportsInput);

    const makeEquipCell = (eqKey, label) => {
      const td = el("td");
      td.dataset.label = label;
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.checked = Boolean(d.equipment?.[eqKey]);
      cb.dataset.field = `eq_${eqKey}`;
      cb.setAttribute("aria-label", `${DAY_LABELS[dayKey]} ${label}`);
      td.append(cb);
      return td;
    };

    tr.append(
      tdDay,
      tdMin,
      tdSports,
      makeEquipCell("ht", "HT"),
      makeEquipCell("kbox", "kBox"),
      makeEquipCell("outdoor", "Extérieur")
    );
    return tr;
  });

  tbody.replaceChildren(...rows);
}

function renderWeekTab() {
  const weekInput = document.getElementById("week-iso-input");
  if (weekInput && weekInput.value !== state.weekIso) {
    weekInput.value = state.weekIso;
  }

  renderAvailabilityTable();

  const bpBanner = document.getElementById("week-blueprint-banner");
  if (bpBanner) {
    const bp = state.activeBlueprint;
    const tr = state.weeklyDraft?.summary?.blueprintTransfer ?? null;
    if (bp || tr) {
      bpBanner.hidden = false;
      const d = bp?.engineDirectives ?? {};
      const placement = tr?.stimulusPlacement ?? d.stimulusPlacement ?? "fresh";
      const kj = tr?.preloadKjTarget ?? d.preloadKjTarget ?? 0;
      const sig = tr?.effortSignature ?? d.effortSignature ?? "all_round";
      const rhythm = tr?.periodizationRhythm ?? d.periodizationRhythm ?? "3:1";
      const placeLabel =
        placement === "fatigued_kj"
          ? `Pré-fatigue (post-${kj} kJ)`
          : placement === "mixed"
            ? `Mixte (post-${kj} kJ)`
            : "À frais";
      const sigLabelMap = {
        steady_tte: "Seuil TTE",
        climbing_torque: "Couple / Montagne",
        stochastic_surges: "Relances / Punch",
        all_round: "Polyvalent",
      };
      const row = el("div", "meta-row tabular-num");
      row.append(
        el(
          "strong",
          "",
          `Cadre ${bp ? `v${bp.versionNumber}` : "actif"} · Placement : ${placeLabel} · Signature : ${sigLabelMap[sig] || sig} · Cycle ${rhythm}`
        ),
        el(
          "span",
          "pill-badge is-green",
          tr?.intensityModel ?? d.intensityModel ?? "POLARIZED"
        )
      );
      const nodes = [row];
      if (tr?.holisticQuotasPlaced && tr?.holisticQuotasTarget) {
        const qp = tr.holisticQuotasPlaced;
        const qt = tr.holisticQuotasTarget;
        nodes.push(
          el(
            "span",
            "muted-text tabular-num",
            `Quotas placés : kBox ${qp.kboxPerWeek}/${qt.kboxPerWeek} · Mobilité ${qp.mobilityPerWeek}/${qt.mobilityPerWeek} · Souffle/Récup ${qp.breathRecoveryPerWeek}/${qt.breathRecoveryPerWeek} · Mental ${qp.mentalPerWeek}/${qt.mentalPerWeek}`
          )
        );
      }
      bpBanner.replaceChildren(...nodes);
    } else {
      bpBanner.hidden = true;
    }
  }

  const baselineBox = document.getElementById("week-baseline-comparison");
  if (baselineBox) {
    const bc = state.weeklyDraft?.summary?.baselineComparison;
    const fp = state.athleteFootprint;
    if (bc) {
      baselineBox.hidden = false;
      const dH = bc.deltaHours >= 0 ? `+${bc.deltaHours}` : `${bc.deltaHours}`;
      const dTss = bc.deltaTss >= 0 ? `+${bc.deltaTss}` : `${bc.deltaTss}`;
      const row = el("div", "meta-row tabular-num");
      row.append(
        el(
          "strong",
          "",
          `Base réelle (8 sem.) : ${bc.baselineHours} h/sem (${bc.baselineTss} TSS) → Plan semaine : ${bc.plannedHours} h (${bc.plannedTss} TSS)`
        ),
        el(
          "span",
          `pill-badge ${Math.abs(bc.deltaHours) <= 2.5 ? "is-green" : "is-amber"}`,
          `${dH} h · ${dTss} TSS`
        )
      );
      const children = [row];
      if (bc.objectiveSummary) {
        children.push(el("span", "muted-text", bc.objectiveSummary));
      }
      baselineBox.replaceChildren(...children);
    } else if (fp && fp.totalActivitiesAnalyzed > 0) {
      baselineBox.hidden = false;
      baselineBox.replaceChildren(
        el(
          "strong",
          "tabular-num",
          `Base réelle (8 sem.) : ${fp.weeklyHoursAvg} h/sem · ${fp.weeklyTssAvg} TSS/sem (${fp.weeklySessionsAvg} séances/sem)`
        ),
        el(
          "span",
          "muted-text",
          "Générez le brouillon pour comparer l'évolution semaine vs empreinte réelle."
        )
      );
    } else {
      baselineBox.hidden = true;
    }
  }

  const summaryEl = document.getElementById("week-summary-strip");
  if (summaryEl) {
    const draft = state.weeklyDraft;
    if (!draft) {
      summaryEl.replaceChildren(
        el("span", "muted-text", "Aucun brouillon enregistré pour cette semaine.")
      );
    } else {
      const totalTss = draft.sessions.reduce(
        (acc, s) => acc + (Number(s.icu_training_load) || 0),
        0
      );
      const totalMin = draft.sessions
        .filter((s) => s.category !== "NOTE")
        .reduce((acc, s) => acc + (Number(s.durationMin) || 0), 0);
      summaryEl.replaceChildren(
        el("span", "pill-badge is-green", `Statut : ${draft.status}`),
        el("span", "pill-badge", `TSS total : ${Math.round(totalTss)}`),
        el("span", "pill-badge", `Volume cardio/force : ${Math.round(totalMin)} min (${(totalMin / 60).toFixed(1)} h)`),
        el("span", "pill-badge", `Séances/Notes : ${draft.sessions.length}`)
      );
    }
  }

  const coachBox = document.getElementById("coach-briefing-card");
  if (coachBox) {
    if (!state.coachBriefing) {
      coachBox.hidden = true;
    } else {
      coachBox.hidden = false;
      const b = state.coachBriefing;
      coachBox.replaceChildren(
        el("strong", "", `Briefing (${b.source}${b.model ? ` · ${b.model}` : ""})`),
        el("p", "", b.weekBriefing),
        el("p", "muted-text", `Nutrition : ${b.nutritionReminder}`),
        el("p", "muted-text", `Mental : ${b.mentalCue}`)
      );
    }
  }

  const grid = document.getElementById("weekly-grid");
  if (!grid) return;

  let weekDates = [];
  try {
    weekDates = resolveIsoWeekDates(state.weekIso);
  } catch {
    weekDates = [];
  }

  const sessions = state.weeklyDraft?.sessions ?? [];
  const cols = weekDates.map((dateIso, idx) => {
    const col = el(
      "div",
      `day-column ${dateIso === state.todayIso ? "is-today" : ""}`
    );
    const daySessions = sessions
      .map((s, sIdx) => ({ s, sIdx }))
      .filter(({ s }) => String(s.date ?? s.start_date_local ?? "").slice(0, 10) === dateIso);
    const dayTss = daySessions.reduce(
      (acc, { s }) => acc + (Number(s.icu_training_load) || 0),
      0
    );

    const head = el("div", "day-col-head");
    head.append(
      el("span", "day-col-title", `${DAY_LABELS[DAY_KEYS[idx]]} ${dateIso.slice(5)}`),
      el("span", "day-col-meta", `${Math.round(dayTss)} TSS`)
    );
    col.append(head);

    if (daySessions.length === 0) {
      col.append(el("p", "muted-text", "Repos / OFF"));
    } else {
      for (const { s, sIdx } of daySessions) {
        col.append(createSessionCard(s, { editable: true, index: sIdx }));
      }
    }
    return col;
  });

  grid.replaceChildren(...cols);
}

function updateGoalFormCategoryUi() {
  const cat = document.getElementById("goal-category-select")?.value ?? "event";
  const targetField = document.getElementById("goal-target-value-field");
  const targetLabel = document.getElementById("goal-target-value-label");
  const targetInput = document.getElementById("goal-target-value-input");
  const metricField = document.getElementById("goal-metric-field");
  if (!targetField || !targetLabel || !targetInput || !metricField) return;

  if (cat === "event") {
    targetField.hidden = false;
    metricField.hidden = true;
    targetLabel.textContent = "CTL cible";
    targetInput.placeholder = "85";
  } else if (cat === "physio") {
    targetField.hidden = false;
    metricField.hidden = false;
    targetLabel.textContent = "Valeur cible (W / W/kg / kg)";
    targetInput.placeholder = "350";
  } else if (cat === "volume") {
    targetField.hidden = false;
    metricField.hidden = true;
    targetLabel.textContent = "Volume cible (h/sem)";
    targetInput.placeholder = "20";
  } else {
    targetField.hidden = true;
    metricField.hidden = true;
  }
}

function computeGoalProgressPct(goal) {
  const m = goal?.metrics ?? {};
  const gaps = state.trajectoryContext?.goalGaps ?? [];
  const matchedGap = gaps.find((gp) => gp.id === goal.id || gp.title === goal.title);
  if (matchedGap && Number(matchedGap.targetValue) > 0) {
    return Math.max(
      0,
      Math.min(100, Math.round((Number(matchedGap.currentValue) / Number(matchedGap.targetValue)) * 100))
    );
  }
  if (Number(m.targetWeeklyHours) > 0 && state.athleteFootprint?.weeklyHoursAvg > 0) {
    return Math.max(
      0,
      Math.min(100, Math.round((state.athleteFootprint.weeklyHoursAvg / Number(m.targetWeeklyHours)) * 100))
    );
  }
  if (Number(m.targetCtl) > 0 && state.trajectoryContext?.currentCtl > 0) {
    return Math.max(
      0,
      Math.min(100, Math.round((state.trajectoryContext.currentCtl / Number(m.targetCtl)) * 100))
    );
  }
  return null;
}

function populateGoalFormForEdit(goal) {
  const form = document.getElementById("goal-form");
  if (!form || !goal) return;
  form.elements.namedItem("editingGoalId").value = goal.id;
  form.elements.namedItem("title").value = goal.title ?? "";
  form.elements.namedItem("horizon").value = goal.horizon ?? "medium";
  form.elements.namedItem("category").value = goal.category ?? "event";
  form.elements.namedItem("priority").value = goal.priority ?? "B";
  form.elements.namedItem("targetDate").value = goal.targetDate ?? "";
  updateGoalFormCategoryUi();

  const m = goal.metrics ?? {};
  if (goal.category === "event") {
    form.elements.namedItem("targetValue").value = m.targetCtl ?? "";
  } else if (goal.category === "physio") {
    if (m.metric) form.elements.namedItem("metricKey").value = m.metric;
    form.elements.namedItem("targetValue").value = m.targetValue ?? "";
  } else if (goal.category === "volume") {
    form.elements.namedItem("targetValue").value = m.targetWeeklyHours ?? "";
  } else {
    form.elements.namedItem("targetValue").value = "";
  }

  const submitBtn = document.getElementById("goal-submit-btn");
  const cancelBtn = document.getElementById("goal-cancel-edit-btn");
  if (submitBtn) submitBtn.textContent = "Mettre à jour l'objectif";
  if (cancelBtn) cancelBtn.hidden = false;
  form.scrollIntoView({ behavior: "smooth", block: "nearest" });
}

function resetGoalFormEditState() {
  const form = document.getElementById("goal-form");
  if (!form) return;
  form.reset();
  form.elements.namedItem("editingGoalId").value = "";
  updateGoalFormCategoryUi();
  const submitBtn = document.getElementById("goal-submit-btn");
  const cancelBtn = document.getElementById("goal-cancel-edit-btn");
  if (submitBtn) submitBtn.textContent = "Ajouter l'objectif";
  if (cancelBtn) cancelBtn.hidden = true;
}

function populateMesocycleFormForEdit(meso) {
  const form = document.getElementById("mesocycle-form");
  if (!form || !meso) return;
  form.elements.namedItem("editingMesoId").value = meso.id;
  form.elements.namedItem("name").value = meso.name ?? "";
  form.elements.namedItem("startDate").value = meso.startDate ?? "";
  form.elements.namedItem("durationWeeks").value = String(meso.durationWeeks ?? 4);
  form.elements.namedItem("distributionModel").value = meso.distributionModel ?? "polarized";

  const submitBtn = document.getElementById("meso-submit-btn");
  const cancelBtn = document.getElementById("meso-cancel-edit-btn");
  if (submitBtn) submitBtn.textContent = "Mettre à jour Mésocycle";
  if (cancelBtn) cancelBtn.hidden = false;
}

function resetMesocycleFormEditState() {
  const form = document.getElementById("mesocycle-form");
  if (!form) return;
  form.reset();
  form.elements.namedItem("editingMesoId").value = "";
  const submitBtn = document.getElementById("meso-submit-btn");
  const cancelBtn = document.getElementById("meso-cancel-edit-btn");
  if (submitBtn) submitBtn.textContent = "Créer Mésocycle";
  if (cancelBtn) cancelBtn.hidden = true;
}

function renderCapacityDiagnosis() {
  const metricsGrid = document.getElementById("diagnosis-metrics-grid");
  const strengthsRow = document.getElementById("diagnosis-strengths-row");
  const limitersRow = document.getElementById("diagnosis-limiters-row");
  if (!metricsGrid || !strengthsRow || !limitersRow) return;

  const diag = state.capacityDiagnosis;
  if (!diag) {
    metricsGrid.replaceChildren(
      el("span", "muted-text", "Aucune donnée Intervals locale pour établir le pré-diagnostic.")
    );
    strengthsRow.replaceChildren();
    limitersRow.replaceChildren();
    return;
  }

  const m = diag.metricsSummary ?? {};
  const cells = [
    ["Volume 8 sem.", m.weeklyHoursAvg ? `${m.weeklyHoursAvg} h/sem` : "—"],
    ["Sortie longue", m.typicalLongSessionMin ? `${m.typicalLongSessionMin} min` : "—"],
    [
      "CTL / Max sout.",
      m.currentCtl != null
        ? `${m.currentCtl} / ${m.maxSustainableCtl ?? "—"}`
        : "—",
    ],
    [
      "Dérive Pa:Hr >3h",
      m.avgDecouplingLongRidesPct != null ? `${m.avgDecouplingLongRidesPct} %` : "—",
    ],
    ["kBox / sem", `${m.kboxPerWeekObserved ?? 0}`],
    ["CogLoad moy.", m.avgCogLoadUA != null ? `${m.avgCogLoadUA} UA` : "—"],
  ];

  metricsGrid.replaceChildren(
    ...cells.map(([label, val]) => {
      const cell = el("div", "subscore-cell");
      cell.append(el("span", "metric-label", label), el("strong", "kpi-val", val));
      return cell;
    })
  );

  const strengths = (diag.strengths ?? []).map((txt) =>
    el("span", "pill-badge is-green", `Force : ${txt}`)
  );
  strengthsRow.replaceChildren(...strengths);

  const limiters = (diag.observedLimiters ?? []).map((lim) =>
    el(
      "span",
      `pill-badge ${lim.severity === "high" ? "is-red" : "is-amber"}`,
      `Limiter : ${lim.label}`
    )
  );
  if (limiters.length === 0) {
    limiters.push(el("span", "pill-badge is-info", "Aucun facteur limitant critique détecté"));
  }
  limitersRow.replaceChildren(...limiters);
}

function renderQuestionCards(container, questions, selectedMap, notesMap, onSelect) {
  if (!container) return;
  const cards = questions.map((q) => {
    const card = el("div", "diag-question-card");
    const head = el("div", "meta-row");
    head.append(
      el("strong", "", `${q.stepOrder ? `${q.stepOrder}. ` : ""}${q.question}`),
      el("span", "pill-badge", q.dimensionLabel || "Cadrage")
    );
    card.append(head);

    if (q.rationaleHint) {
      card.append(el("span", "muted-text", q.rationaleHint));
    }

    const activeVal = selectedMap[q.id] ?? q.suggestedValue ?? q.options?.[0]?.value;
    selectedMap[q.id] = activeVal;

    const grid = el("div", "diag-options-grid");
    for (const opt of q.options ?? []) {
      const isSelected = activeVal === opt.value;
      const isSuggested = q.suggestedValue === opt.value;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "diag-option-btn";
      btn.setAttribute("aria-pressed", isSelected ? "true" : "false");

      const oHead = el("div", "diag-option-head");
      oHead.append(el("span", "", `${isSelected ? "✓ " : ""}${opt.label}`));
      if (isSuggested) {
        oHead.append(el("span", "pill-badge is-info", "Suggéré (Datas)"));
      }
      btn.append(oHead);
      if (opt.transferImpact) {
        btn.append(el("span", "diag-option-impact", opt.transferImpact));
      }
      btn.addEventListener("click", () => {
        onSelect(q.id, opt.value);
      });
      grid.append(btn);
    }
    card.append(grid);

    if (notesMap && q.customNotePlaceholder !== undefined) {
      const noteWrap = el("label", "field");
      const noteInput = document.createElement("input");
      noteInput.type = "text";
      noteInput.value = notesMap[q.id] ?? "";
      noteInput.placeholder = q.customNotePlaceholder || "Nuance libre optionnelle…";
      noteInput.addEventListener("input", () => {
        notesMap[q.id] = noteInput.value;
      });
      noteWrap.append(noteInput);
      card.append(noteWrap);
    }

    return card;
  });
  container.replaceChildren(...cards);
}

function renderDiagnosticWizard() {
  const container = document.getElementById("diagnostic-questions-container");
  const coreList = document.getElementById("core-questions-list");
  const fuList = document.getElementById("followup-questions-list");
  const fuBadge = document.getElementById("followup-source-badge");
  if (!container || !coreList || !fuList) return;

  if (state.coreQuestions.length === 0) {
    container.hidden = true;
    return;
  }

  container.hidden = false;
  renderQuestionCards(
    coreList,
    state.coreQuestions,
    state.coreAnswers,
    state.coreNotes,
    (qId, val) => {
      state.coreAnswers[qId] = val;
      renderDiagnosticWizard();
    }
  );

  if (fuBadge) {
    const meta = state.followUpMeta;
    const isGemini = meta?.source === "gemini";
    fuBadge.className = `pill-badge ${isGemini ? "is-green" : "is-info"}`;
    fuBadge.textContent = isGemini
      ? `Gemini · ${meta.modelUsed || "auto"}`
      : "Analyse locale";
  }

  renderQuestionCards(
    fuList,
    state.followUpQuestions,
    state.followUpAnswers,
    null,
    (qId, val) => {
      state.followUpAnswers[qId] = val;
      renderDiagnosticWizard();
    }
  );
}

function renderBlockReviewBox() {
  const box = document.getElementById("block-review-box");
  if (!box) return;
  const rev = state.blockReview;
  if (!rev) {
    box.hidden = true;
    box.replaceChildren();
    return;
  }
  box.hidden = false;
  const head = el("div", "meta-row");
  head.append(
    el("strong", "", rev.summaryText),
    el(
      "span",
      `pill-badge ${rev.status === "ON_TRACK" ? "is-green" : rev.status === "RECOVERY_NEEDED" ? "is-red" : "is-amber"}`,
      rev.status
    )
  );
  const recs = (rev.recommendations ?? []).map((r) => el("div", "muted-text", `• ${r}`));

  const actions = el("div", "actions-row");
  const nextBtn = el(
    "button",
    "btn btn-primary btn-sm",
    `Créer v${(state.activeBlueprint?.versionNumber || 1) + 1} avec ces ajustements`
  );
  nextBtn.type = "button";
  nextBtn.id = "create-next-version-from-review-btn";
  nextBtn.addEventListener("click", async () => {
    const bp = state.activeBlueprint;
    if (!bp) return;
    const nextPatch = rev.nextVersionPatch ?? {};
    const nextDirectives = structuredClone(bp.engineDirectives);
    if (nextPatch.targetWeeklyHours > 0) {
      nextDirectives.volumeDirective.targetWeeklyHours = nextPatch.targetWeeklyHours;
    }
    if (nextPatch.suggestedRhythm) {
      nextDirectives.periodizationRhythm = nextPatch.suggestedRhythm;
    }
    const nextBpPayload = {
      ...bp,
      engineDirectives: nextDirectives,
      coachSynthesis: `${bp.coachSynthesis} [Ajusté bilan 28j : ${nextDirectives.volumeDirective.targetWeeklyHours}h/sem, cycle ${nextDirectives.periodizationRhythm}]`,
    };
    if (state.demoMode) {
      const vNum = (bp.versionNumber || 1) + 1;
      const demoNext = { ...nextBpPayload, id: `demo_bp_v${vNum}`, versionNumber: vNum, status: "active" };
      state.blueprintsHistory = [demoNext, ...state.blueprintsHistory.map((b) => ({ ...b, status: "superseded" }))];
      state.activeBlueprint = demoNext;
    } else {
      await saveTrainingBlueprint(nextBpPayload, { createNewVersion: true });
      await reloadPlannerData();
    }
    state.blockReview = null;
    renderAll();
    showToast(`Nouveau cadre v${state.activeBlueprint?.versionNumber} activé.`);
  });

  const closeBtn = el("button", "btn btn-ghost btn-sm", "Fermer");
  closeBtn.type = "button";
  closeBtn.addEventListener("click", () => {
    state.blockReview = null;
    renderBlockReviewBox();
  });

  actions.append(nextBtn, closeBtn);
  box.replaceChildren(head, ...recs, actions);
}

function renderActiveBlueprint() {
  const versionBadge = document.getElementById("active-blueprint-version-badge");
  const dateEl = document.getElementById("active-blueprint-date");
  const versionSelect = document.getElementById("blueprint-version-select");
  const synthEl = document.getElementById("active-blueprint-synthesis");
  const hierarchyGrid = document.getElementById("blueprint-hierarchy-grid");
  const dirWrapper = document.getElementById("blueprint-directives-wrapper");
  const dirForm = document.getElementById("blueprint-directives-form");
  const matrixBox = document.getElementById("blueprint-transfer-matrix");
  const applyBtn = document.getElementById("apply-blueprint-to-week-btn");
  const reviewBtn = document.getElementById("open-block-review-btn");
  const deleteBtn = document.getElementById("delete-blueprint-btn");

  renderBlockReviewBox();

  if (versionSelect) {
    const list = state.blueprintsHistory ?? [];
    if (list.length === 0) {
      const opt = document.createElement("option");
      opt.value = "";
      opt.textContent = "Aucune version";
      versionSelect.replaceChildren(opt);
      versionSelect.disabled = true;
    } else {
      versionSelect.disabled = false;
      versionSelect.replaceChildren(
        ...list.map((b) => {
          const opt = document.createElement("option");
          opt.value = b.id;
          opt.textContent = `v${b.versionNumber} · ${b.status === "active" ? "Actif" : "Historique"} · ${String(b.title || "").slice(0, 28)}`;
          return opt;
        })
      );
      if (state.activeBlueprint?.id) {
        versionSelect.value = state.activeBlueprint.id;
      }
    }
  }

  const bp = state.activeBlueprint;
  if (!bp) {
    if (versionBadge) {
      versionBadge.className = "pill-badge";
      versionBadge.textContent = "Aucun cadre actif";
    }
    if (dateEl) {
      dateEl.textContent = "Complétez le questionnaire ci-dessus pour compiler votre premier cadre v1.";
    }
    if (synthEl) synthEl.hidden = true;
    if (hierarchyGrid) hierarchyGrid.replaceChildren();
    if (dirWrapper) dirWrapper.hidden = true;
    if (applyBtn) applyBtn.disabled = true;
    if (reviewBtn) reviewBtn.disabled = true;
    if (deleteBtn) deleteBtn.disabled = true;
    return;
  }

  if (versionBadge) {
    versionBadge.className = "pill-badge is-green";
    versionBadge.textContent = `Cadre actif v${bp.versionNumber}`;
  }
  if (dateEl) {
    dateEl.textContent = `${bp.title || "Cadre WebPlanner"} · Mis à jour : ${String(bp.updatedAt || "").slice(0, 10)}`;
  }
  if (synthEl) {
    synthEl.hidden = false;
    synthEl.textContent = bp.coachSynthesis || "";
  }
  if (applyBtn) applyBtn.disabled = false;
  if (reviewBtn) reviewBtn.disabled = false;
  if (deleteBtn) deleteBtn.disabled = false;

  if (hierarchyGrid) {
    const h = bp.hierarchy ?? {};
    const colSpecs = [
      {
        title: "Long Terme (6–18 m · Outcome)",
        items: (h.longTermOutcome ?? []).map((x) => [x.title, `${x.metricLabel || ""} ${x.targetNote ? `· ${x.targetNote}` : ""}`]),
      },
      {
        title: "Moyen Terme (4–12 sem · Standards)",
        items: (h.mediumTermPerformance ?? []).map((x) => [x.title, `${x.currentVal ?? "—"} → ${x.targetVal ?? "—"} (${x.timeframe || ""})`]),
      },
      {
        title: "Court Terme (Hebdo · Règles Process)",
        items: (h.shortTermProcess ?? []).map((x) => [x.rule, `${x.frequency || ""} · ${x.verificationMetric || ""}`]),
      },
    ];
    hierarchyGrid.replaceChildren(
      ...colSpecs.map((col) => {
        const box = el("div", "hierarchy-col");
        box.append(el("span", "metric-label", col.title));
        for (const [mainTxt, subTxt] of col.items) {
          const item = el("div", "hierarchy-item");
          item.append(el("strong", "", mainTxt), el("span", "muted-text tabular-num", subTxt));
          box.append(item);
        }
        return box;
      })
    );
  }

  if (dirWrapper && dirForm) {
    dirWrapper.hidden = false;
    const d = bp.engineDirectives ?? {};
    const setVal = (name, val) => {
      const f = dirForm.elements.namedItem(name);
      if (f && val !== undefined && val !== null) f.value = String(val);
    };
    setVal("stimulusPlacement", d.stimulusPlacement ?? "fresh");
    setVal("preloadKjTarget", d.preloadKjTarget ?? 0);
    setVal("effortSignature", d.effortSignature ?? "steady_tte");
    setVal("periodizationRhythm", d.periodizationRhythm ?? "3:1");
    setVal("intensityModel", d.intensityModel ?? "POLARIZED");
    setVal("targetWeeklyHours", d.volumeDirective?.targetWeeklyHours ?? 8);
    setVal("kboxPerWeek", d.holisticQuotas?.kboxPerWeek ?? 1);
    setVal("mobilityPerWeek", d.holisticQuotas?.mobilityPerWeek ?? 3);
    setVal("breathRecoveryPerWeek", d.holisticQuotas?.breathRecoveryPerWeek ?? 3);
    setVal("mentalPerWeek", d.holisticQuotas?.mentalPerWeek ?? 2);
  }

  if (matrixBox) {
    const rows = (bp.transferMatrix ?? []).map((row) => {
      const card = el("div", "transfer-row");
      card.append(
        el("strong", "", row.choiceLabel),
        el("span", "diag-option-impact", row.engineParameter),
        el("span", "muted-text", row.concreteWorkoutEffect)
      );
      return card;
    });
    matrixBox.replaceChildren(...rows);
  }
}

function renderGoalsTab() {
  renderCapacityDiagnosis();
  renderDiagnosticWizard();
  renderActiveBlueprint();

  const goalsList = document.getElementById("goals-list");
  if (goalsList) {
    if (state.goals.length === 0) {
      goalsList.replaceChildren(el("p", "muted-text", "Aucun objectif enregistré."));
    } else {
      const cards = state.goals.map((g) => {
        const isArchived = g.status === "archived";
        const card = el("div", "session-card");
        const row = el("div", "meta-row");
        row.append(
          el("strong", "", g.title),
          el(
            "span",
            `pill-badge ${isArchived ? "is-locked" : g.priority === "A" ? "is-red" : "is-info"}`,
            `${g.priority} · ${g.category} · ${g.horizon}${isArchived ? " · Archivé" : ""}`
          )
        );
        const daysLeft = g.targetDate
          ? Math.round(
              (Date.parse(`${g.targetDate}T00:00:00Z`) -
                Date.parse(`${state.todayIso}T00:00:00Z`)) /
                86400000
            )
          : null;
        const info = el(
          "div",
          "muted-text tabular-num",
          daysLeft !== null
            ? `Échéance : ${g.targetDate} (J-${daysLeft}${g.priority === "A" ? ", affûtage 14j" : g.priority === "B" ? ", affûtage 6j" : ""})`
            : "Sans échéance fixe"
        );
        card.append(row, info);

        const pct = computeGoalProgressPct(g);
        if (pct !== null) {
          const track = el("div", "progress-track");
          const fill = el("div", "progress-fill");
          fill.style.width = `${pct}%`;
          track.append(fill);
          card.append(track, el("span", "muted-text tabular-num", `Progression estimée : ${pct} %`));
        }

        const actions = el("div", "actions-row");
        const editBtn = el("button", "btn btn-secondary btn-sm", "Éditer");
        editBtn.type = "button";
        editBtn.addEventListener("click", () => populateGoalFormForEdit(g));

        const archBtn = el(
          "button",
          "btn btn-ghost btn-sm",
          isArchived ? "Réactiver" : "Archiver"
        );
        archBtn.type = "button";
        archBtn.addEventListener("click", async () => {
          if (state.demoMode) {
            g.status = isArchived ? "active" : "archived";
            recomputeTrajectory();
            renderGoalsTab();
            return;
          }
          await saveGoal({ ...g, status: isArchived ? "active" : "archived" });
          await reloadPlannerData();
        });

        const delBtn = el("button", "btn btn-danger btn-sm", "Supprimer");
        delBtn.type = "button";
        delBtn.addEventListener("click", async () => {
          if (state.demoMode) {
            state.goals = state.goals.filter((item) => item.id !== g.id);
            recomputeTrajectory();
            renderGoalsTab();
            return;
          }
          await deleteGoal(g.id);
          await reloadPlannerData();
        });

        actions.append(editBtn, archBtn, delBtn);
        card.append(actions);
        return card;
      });
      goalsList.replaceChildren(...cards);
    }
  }

  const mesoList = document.getElementById("mesocycles-list");
  if (mesoList) {
    if (state.mesocycles.length === 0) {
      mesoList.replaceChildren(el("p", "muted-text", "Aucun mésocycle défini."));
    } else {
      const cards = state.mesocycles.map((m) => {
        const card = el("div", "session-card");
        const row = el("div", "meta-row");
        row.append(
          el("strong", "", m.name),
          el("span", "pill-badge is-info", `${m.durationWeeks} sem · ${m.distributionModel}`)
        );
        card.append(row);

        if (m.startDate) {
          const totalDays = Math.max(7, (Number(m.durationWeeks) || 4) * 7);
          const elapsedDays = Math.round(
            (Date.parse(`${state.todayIso}T00:00:00Z`) -
              Date.parse(`${m.startDate}T00:00:00Z`)) /
              86400000
          );
          const pct = Math.max(0, Math.min(100, Math.round((elapsedDays / totalDays) * 100)));
          const track = el("div", "progress-track");
          const fill = el("div", "progress-fill");
          fill.style.width = `${pct}%`;
          track.append(fill);
          card.append(
            el("span", "muted-text tabular-num", `Début : ${m.startDate} · Avancement : ${pct} %`),
            track
          );
        }

        const actions = el("div", "actions-row");
        const editBtn = el("button", "btn btn-secondary btn-sm", "Éditer");
        editBtn.type = "button";
        editBtn.addEventListener("click", () => populateMesocycleFormForEdit(m));

        const delBtn = el("button", "btn btn-danger btn-sm", "Supprimer");
        delBtn.type = "button";
        delBtn.addEventListener("click", async () => {
          if (state.demoMode) {
            state.mesocycles = state.mesocycles.filter((item) => item.id !== m.id);
            recomputeTrajectory();
            renderGoalsTab();
            return;
          }
          await deleteMesocycle(m.id);
          await reloadPlannerData();
        });
        actions.append(editBtn, delBtn);
        card.append(actions);
        return card;
      });
      mesoList.replaceChildren(...cards);
    }
  }

  const snapBox = document.getElementById("snapshot-summary");
  if (snapBox) {
    const s = state.horizonSnapshot;
    if (!s) {
      snapBox.replaceChildren(
        el("strong", "", "Aucun snapshot long terme chargé"),
        el("span", "muted-text", "Placez ./data/horizon_snapshot.json, tirez depuis Drive ou générez le repli autonome 90j.")
      );
    } else {
      const ctl = s.data?.currentLoad?.ctl ?? "—";
      const atl = s.data?.currentLoad?.atl ?? "—";
      const volH = s.data?.weeklyVolume?.avgWeeklyHours ?? "—";
      const maxCtl = s.data?.longTermLoadEnvelope?.maxSustainableCtl;
      const estFtp =
        s.data?.powerDurationCurve?.estimatedFtpW ?? s.data?.profile?.ftpW;
      const extraParts = [
        maxCtl != null ? `CTL soutenable max ${maxCtl}` : null,
        estFtp != null ? `eFTP ${Math.round(estFtp)} W` : null,
      ].filter(Boolean);
      snapBox.replaceChildren(
        el("strong", "", `Snapshot actif : ${s.source}`),
        el("span", "muted-text", `Mis à jour : ${s.updatedAt}`),
        el(
          "span",
          "muted-text tabular-num",
          `CTL ${ctl} · ATL ${atl} · Moy. hebdo ${volH} h${extraParts.length ? ` · ${extraParts.join(" · ")}` : ""}`
        )
      );
    }
  }

  const traj = state.trajectoryContext;
  const gapsEl = document.getElementById("goal-gaps-list");
  if (gapsEl && traj) {
    const gapBadges = traj.goalGaps.map((gap) =>
      el(
        "span",
        `pill-badge ${gap.gap <= 0 ? "is-green" : "is-amber"}`,
        `${gap.title} : ${gap.currentValue}/${gap.targetValue} ${gap.unit} (écart ${gap.gap >= 0 ? `+${gap.gap}` : gap.gap})`
      )
    );
    gapsEl.replaceChildren(...gapBadges);
  }

  const trajMeta = document.getElementById("trajectory-meta");
  if (trajMeta && traj) {
    const baseTxt =
      traj.baselineWeeklyHours != null
        ? ` · Base 8 sem : ${traj.baselineWeeklyHours} h (${traj.baselineWeeklyTss ?? "—"} TSS)`
        : "";
    trajMeta.textContent = `Schéma ${traj.cyclePattern} · CTL courant ${traj.currentCtl} · ATL courant ${traj.currentAtl}${baseTxt}`;
  }

  const trajBody = document.getElementById("trajectory-table-body");
  if (trajBody && traj) {
    const rows = traj.weeks.map((w) => {
      const tr = document.createElement("tr");
      const cells = [
        [`S+${w.weekIndex + 1} (${w.startDate})`, "Semaine", false],
        [`${w.phase}${w.isDeload ? " (Décharge)" : ""}${w.inTaper ? " (Affûtage)" : ""}`, "Phase", false],
        [w.modelType, "Modèle", false],
        [`${w.tssTarget} TSS`, "TSS Cible", true],
        [`${w.durationMinTarget} min`, "Durée", true],
        [`${w.targetRampRate >= 0 ? "+" : ""}${w.targetRampRate}`, "RampRate", true],
        [`${w.projectedCtlEnd}`, "CTL Fin", true],
        [`${w.projectedAcwr}`, "ACWR", true],
      ];
      for (const [text, label, isNum] of cells) {
        const td = el("td", isNum ? "num-col" : "", text);
        td.dataset.label = label;
        tr.append(td);
      }
      return tr;
    });
    trajBody.replaceChildren(...rows);
  }
}

function renderSettingsTab() {
  const form = document.getElementById("vault-form");
  if (!form) return;
  const v = state.vault;

  for (const fieldName of [
    "INTERVALS_ATHLETE_ID",
    "INTERVALS_API_KEY",
    "GEMINI_API_KEY",
    "LLM_MODEL",
    "DRIVE_WEBHOOK_URL",
    "DRIVE_WEBHOOK_SECRET",
    "weightKg",
    "ftpW",
    "sv1W",
    "sv2W",
    "hrRestBpm",
    "hrMaxBpm",
    "hrSv1Bpm",
    "hrSv2Bpm",
    "wbltAsymAlertCm",
    "ankleStiffnessAlertScore",
  ]) {
    const input = form.elements.namedItem(fieldName);
    if (input) input.value = v[fieldName] ?? "";
  }

  const autoCb = document.getElementById("vault-llm-autofallback");
  if (autoCb) {
    autoCb.checked = v.LLM_AUTO_FALLBACK !== false;
  }

  const dbStats = document.getElementById("intervals-db-stats");
  if (dbStats) {
    const meta = state.intervalsSyncMeta;
    const fp = state.athleteFootprint;
    dbStats.replaceChildren(
      el(
        "strong",
        "",
        `Base Locale IndexedDB v2 : ${state.intervalsActivitiesCount} activités · ${state.intervalsWellnessCount} jours wellness`
      ),
      el(
        "span",
        "muted-text",
        meta?.lastSyncAt
          ? `Dernier sync : ${meta.lastSyncAt} (${meta.lastMode || "incremental"}) · Backfill 365j : ${meta.backfillCompleted ? "OK" : "En attente"}`
          : "Aucune synchronisation locale effectuée."
      ),
      el(
        "span",
        "muted-text",
        fp && fp.totalActivitiesAnalyzed > 0
          ? `Empreinte 8 sem. : ${fp.weeklyHoursAvg} h/sem · ${fp.weeklyTssAvg} TSS/sem · Sortie longue typique ${fp.typicalLongSessionMin} min`
          : "Empreinte 8 sem. : en attente de données."
      )
    );
  }

  const sisterContainer = document.getElementById("sister-urls-inputs");
  if (sisterContainer) {
    const urls = v.SISTER_APP_URLS ?? DEFAULT_SISTER_APP_URLS;
    const fields = SISTER_APP_KEYS.map((appKey) => {
      const label = el("label", "field");
      label.append(el("span", "", `URL ${SISTER_APP_META[appKey]?.label ?? appKey}`));
      const input = document.createElement("input");
      input.type = "url";
      input.name = `sister_${appKey}`;
      input.value = urls[appKey] ?? DEFAULT_SISTER_APP_URLS[appKey];
      label.append(input);
      return label;
    });
    sisterContainer.replaceChildren(...fields);
  }
}

function renderAll() {
  renderTopbarStatus();
  renderTodayTab();
  renderWeekTab();
  renderGoalsTab();
  renderSettingsTab();
}

// =========================================================================
// HYDRATATION LOCALE INDEXEDDB V2 & SYNCHRONISATION INTERVALS.ICU
// =========================================================================

function computeLocalReadinessFromWindow(allWellness, allActivities) {
  if (!Array.isArray(allWellness) || allWellness.length === 0) {
    return null;
  }
  const todayW =
    allWellness.find((w) => w.id === state.todayIso) ??
    allWellness[allWellness.length - 1] ??
    {};
  const prevYmd = addDaysYmd(state.todayIso, -1);
  const prevW = allWellness.find((w) => w.id === prevYmd) ?? {};
  const recent48Cutoff = addDaysYmd(state.todayIso, -7);
  const recentActs = (Array.isArray(allActivities) ? allActivities : []).filter(
    (a) => String(a?.start_date_local ?? "").slice(0, 10) >= recent48Cutoff
  );
  state.recentActivities48h = recentActs;

  const baseline =
    state.horizonSnapshot?.data?.biomarkers60d ??
    allWellness.filter((w) => String(w.id ?? "") < state.todayIso);

  return computeMultidimensionalReadiness({
    todayWellness: todayW,
    prevEveningWellness: prevW,
    recentActivities48h: recentActs,
    baselineStats60d: baseline,
    athleteProfile: state.vault,
    nowIso: new Date().toISOString(),
  });
}

async function reloadPlannerData() {
  const [
    goals,
    mesocycles,
    avail,
    draft,
    snap,
    allActivities,
    allWellness,
    syncMeta,
    activeBlueprint,
    blueprintsHistory,
  ] = await Promise.all([
    listGoals(),
    listMesocycles(),
    getAvailabilityTemplate("default"),
    getWeeklyDraft(state.weekIso),
    getSnapshot("horizon_snapshot"),
    listIntervalsActivities(),
    listIntervalsWellness(),
    getIntervalsSyncMeta(),
    getActiveTrainingBlueprint(),
    listTrainingBlueprints(),
  ]);

  state.goals = goals;
  state.mesocycles = mesocycles;
  state.availability =
    avail ?? (await saveAvailabilityTemplate(buildDefaultAvailability()));
  state.weeklyDraft = draft;
  state.horizonSnapshot = snap;
  state.intervalsActivitiesCount = allActivities.length;
  state.intervalsWellnessCount = allWellness.length;
  state.intervalsSyncMeta = syncMeta;
  state.activeBlueprint = activeBlueprint;
  state.blueprintsHistory = blueprintsHistory;
  state.wellnessWindow = allWellness.slice(-90);
  state.athleteFootprint =
    allActivities.length > 0
      ? computeAthleteWeeklyFootprint(allActivities, {
          lookbackWeeks: 8,
          nowIso: state.todayIso,
        })
      : snap?.data?.athleteFootprint ?? null;

  state.capacityDiagnosis = computeCapacityGapDiagnosis({
    activities: allActivities,
    wellness: allWellness,
    athleteFootprint: state.athleteFootprint,
    horizonSnapshot: snap,
    athleteProfile: state.vault,
    nowIso: state.todayIso,
  });

  if (
    !state.availability?.isUserCustomized &&
    state.athleteFootprint &&
    state.athleteFootprint.totalActivitiesAnalyzed > 0
  ) {
    const calibrated = buildAvailabilityFromFootprint(state.athleteFootprint, {
      baseAvailability: state.availability,
    });
    calibrated.isUserCustomized = false;
    state.availability = await saveAvailabilityTemplate(calibrated);
  }

  if (allWellness.length > 0) {
    state.readinessResult = computeLocalReadinessFromWindow(allWellness, allActivities);
  }

  recomputeTrajectory();
  renderAll();
}

async function tryAutoLoadStaticSnapshot() {
  try {
    const res = await fetch("./data/horizon_snapshot.json", { cache: "no-cache" });
    if (!res.ok) return;
    const data = await res.json();
    if (data && typeof data === "object" && !Array.isArray(data)) {
      await saveSnapshot({
        snapshotKey: "horizon_snapshot",
        source:
          typeof data.source === "string" && data.source.trim()
            ? data.source.trim()
            : "duckdb",
        ...(typeof data.generatedAt === "string" && data.generatedAt.trim()
          ? { updatedAt: data.generatedAt.trim() }
          : {}),
        data,
      });
    }
  } catch {
    // Fichier statique optionnel absent en Mode Van
  }
}

async function runIntervalsSync({ forceBackfill = false, silentNoKey = false } = {}) {
  const athleteId = state.vault.INTERVALS_ATHLETE_ID || "0";
  const apiKey = state.vault.INTERVALS_API_KEY;
  if (!apiKey) {
    if (!silentNoKey) {
      showToast("Renseignez votre Intervals API Key dans Coffre & Réglages.", true);
      switchTab("settings");
    }
    return;
  }
  if (navigator.onLine === false) {
    setSyncErrorBanner("Hors-ligne : synchronisation Intervals.icu impossible (données locales conservées).");
    renderTopbarStatus();
    return;
  }

  state.demoMode = false;
  state.isSyncing = true;
  setSyncErrorBanner(null);
  setLoadingSkeleton(true);
  renderTopbarStatus();

  try {
    if (forceBackfill) {
      const existingMeta = await getIntervalsSyncMeta();
      await saveIntervalsSyncMeta({
        ...(existingMeta ?? {}),
        backfillCompleted: false,
        totalActivities: 0,
      });
    }

    const syncRes = await syncIntervalsDatabase({
      athleteId,
      apiKey,
      todayIso: state.todayIso,
      storageApi: storageApiForSync,
      fullBackfillDays: 365,
      wellnessDays: 180,
    });

    if (syncRes.profile?.ftpW || syncRes.profile?.weightKg) {
      state.vault = saveVault({
        ...(syncRes.profile.ftpW ? { ftpW: syncRes.profile.ftpW } : {}),
        ...(syncRes.profile.weightKg ? { weightKg: syncRes.profile.weightKg } : {}),
      });
    }

    state.remoteEvents = syncRes.plannedEvents ?? [];
    await reloadPlannerData();
    showToast(
      `Sync Intervals.icu (${syncRes.mode}) : ${syncRes.totalActivities} activités, Readiness ${state.readinessResult?.score ?? "—"}/100.`
    );
  } catch (err) {
    const msg = `Erreur synchronisation Intervals.icu : ${err.message}`;
    setSyncErrorBanner(msg);
    showToast(msg, true);
  } finally {
    state.isSyncing = false;
    setLoadingSkeleton(false);
    renderTopbarStatus();
  }
}

// =========================================================================
// MODALES NATIVE <dialog> : ÉDITION CRÉNEAU & PUBLICATION 1-CLIC
// =========================================================================

function openSlotEditDialog(sessionIndex) {
  const dialog = document.getElementById("slot-edit-dialog");
  const form = document.getElementById("slot-edit-form");
  const session = state.weeklyDraft?.sessions?.[sessionIndex];
  if (!dialog || !form || !session) return;

  const archSelect = document.getElementById("slot-archetype-select");
  if (archSelect) {
    archSelect.replaceChildren(
      ...ARCHETYPE_IDS.map((id) => {
        const opt = document.createElement("option");
        opt.value = id;
        opt.textContent = ARCHETYPES[id].label;
        return opt;
      })
    );
  }

  const dateSelect = document.getElementById("slot-date-select");
  if (dateSelect) {
    const dates = resolveIsoWeekDates(state.weekIso);
    dateSelect.replaceChildren(
      ...dates.map((d, idx) => {
        const opt = document.createElement("option");
        opt.value = d;
        opt.textContent = `${DAY_LABELS[DAY_KEYS[idx]]} ${d}`;
        return opt;
      })
    );
  }

  form.elements.namedItem("sessionIndex").value = String(sessionIndex);
  form.elements.namedItem("archetypeId").value = session.archetypeId ?? "ENDURANCE_SV1";
  form.elements.namedItem("date").value = session.date ?? resolveIsoWeekDates(state.weekIso)[0];
  form.elements.namedItem("type").value = session.type ?? "Ride";
  form.elements.namedItem("durationMin").value = String(session.durationMin ?? 45);
  form.elements.namedItem("icu_training_load").value = String(session.icu_training_load ?? 0);
  form.elements.namedItem("forceWorkoutCategory").checked = session.category === "WORKOUT";
  form.elements.namedItem("locked").checked = Boolean(session.locked);

  dialog.showModal();
}

function openPublishPreviewDialog() {
  if (!state.weeklyDraft) {
    showToast("Générez d'abord un brouillon hebdomadaire.", true);
    return;
  }
  if (state.demoMode) {
    showToast("Publication bloquée en mode prévisualisation UI.", true);
    return;
  }

  const diff = computeCalendarDiff(
    state.weeklyDraft.sessions.filter((s) => !s.lockedManual),
    state.remoteEvents
  );

  const content = document.getElementById("publish-diff-content");
  if (content) {
    content.replaceChildren(
      el("div", "pill-badge is-green", `Créations / Mises à jour (webplanner:) : ${diff.toUpsert.length}`),
      el("div", "pill-badge is-red", `Suppressions ciblées (webplanner: obsolètes) : ${diff.toDelete.length}`),
      el("div", "pill-badge is-locked", `Événements manuels tiers préservés : ${diff.untouchedManual.length}`),
      el(
        "p",
        "muted-text",
        "Garantie : seuls les événements portant le préfixe external_id 'webplanner:' peuvent être créés, modifiés ou supprimés."
      )
    );
  }

  document.getElementById("publish-dialog")?.showModal();
}

// =========================================================================
// ÉVÉNEMENTS UI & FORMULAIRES
// =========================================================================

function bindEvents() {
  window.addEventListener("online", renderTopbarStatus);
  window.addEventListener("offline", renderTopbarStatus);

  window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault();
    state.deferredInstallPrompt = e;
    const btn = document.getElementById("pwa-install-btn");
    if (btn) btn.hidden = false;
  });

  document.getElementById("pwa-install-btn")?.addEventListener("click", async () => {
    if (!state.deferredInstallPrompt) return;
    state.deferredInstallPrompt.prompt();
    await state.deferredInstallPrompt.userChoice;
    state.deferredInstallPrompt = null;
    document.getElementById("pwa-install-btn").hidden = true;
  });

  document.getElementById("outbox-flush-btn")?.addEventListener("click", async () => {
    const apiKey = state.vault.INTERVALS_API_KEY;
    if (!apiKey) {
      showToast("Clé API Intervals requise pour vider l'outbox.", true);
      return;
    }
    const res = await plannerOutbox.flushOutbox(async (payload) => {
      await pushWeeklyDraftToIntervals({
        athleteId: state.vault.INTERVALS_ATHLETE_ID || "0",
        apiKey,
        draftItems: payload.toUpsert ?? [],
        existingRemoteEvents: payload.toDelete ?? [],
      });
    });
    await refreshOutboxCount();
    showToast(`Outbox vidée : ${res.sentCount} envoyé(s), ${res.remainingCount} restant(s).`);
  });

  document.getElementById("preview-demo-btn")?.addEventListener("click", enterDemoPreviewMode);
  document.getElementById("exit-demo-btn")?.addEventListener("click", exitDemoPreviewMode);
  document.getElementById("goto-settings-btn")?.addEventListener("click", () => switchTab("settings"));

  document.getElementById("topbar-sync-btn")?.addEventListener("click", () => runIntervalsSync());
  document.getElementById("sync-intervals-btn")?.addEventListener("click", () => runIntervalsSync());
  document.getElementById("retry-sync-btn")?.addEventListener("click", () => runIntervalsSync());
  document.getElementById("force-backfill-btn")?.addEventListener("click", () =>
    runIntervalsSync({ forceBackfill: true })
  );

  document.getElementById("toggle-manual-sim-btn")?.addEventListener("click", (e) => {
    const card = document.getElementById("manual-sim-card");
    if (!card) return;
    card.hidden = !card.hidden;
    e.currentTarget.setAttribute("aria-expanded", String(!card.hidden));
  });

  document.getElementById("manual-readiness-form")?.addEventListener("submit", (e) => {
    e.preventDefault();
    const fd = new FormData(e.currentTarget);
    const numOrUndef = (k) => {
      const raw = String(fd.get(k) ?? "").trim();
      return raw === "" ? null : Number(raw);
    };
    const strain = numOrUndef("kboxStrain");
    const hoursAgo = numOrUndef("kboxHoursAgo") ?? 24;
    const recentActs =
      strain && strain > 0
        ? [
            {
              type: "WeightTraining",
              start_date_local: new Date(Date.now() - hoursAgo * 3600000).toISOString(),
              EccentricStrainIndex: strain,
              PpgEffectiveTut: 300,
            },
          ]
        : [];

    state.readinessResult = computeMultidimensionalReadiness({
      todayWellness: {
        hrv: numOrUndef("hrv"),
        restingHR: numOrUndef("restingHR"),
        sleepSecs: numOrUndef("sleepHours") !== null ? numOrUndef("sleepHours") * 3600 : null,
        WBLTAsym: numOrUndef("WBLTAsym"),
        RaideurCheville: numOrUndef("RaideurCheville"),
        ctl: state.trajectoryContext?.currentCtl ?? 55,
        atl: state.trajectoryContext?.currentAtl ?? 55,
      },
      prevEveningWellness: {
        CogLoadUA: numOrUndef("CogLoadUA"),
      },
      recentActivities48h: recentActs,
      baselineStats60d: state.horizonSnapshot?.data?.biomarkers60d ?? {},
      athleteProfile: state.vault,
      nowIso: new Date().toISOString(),
    });
    renderAll();
    showToast(`Simulation Readiness : ${state.readinessResult.score ?? "—"}/100`);
  });

  document.getElementById("week-iso-input")?.addEventListener("change", async (e) => {
    const val = e.currentTarget.value.trim();
    if (/^\d{4}-W(0[1-9]|[1-4]\d|5[0-3])$/.test(val)) {
      state.weekIso = val;
      if (!state.demoMode) {
        state.weeklyDraft = await getWeeklyDraft(val);
      }
      renderWeekTab();
    }
  });

  document.getElementById("save-availability-btn")?.addEventListener("click", async () => {
    const rows = document.querySelectorAll("#availability-table-body tr");
    const nextDays = {};
    for (const tr of rows) {
      const key = tr.dataset.dayKey;
      const minEl = tr.querySelector('[data-field="availableMinutes"]');
      const spEl = tr.querySelector('[data-field="allowedSports"]');
      nextDays[key] = {
        availableMinutes: Number(minEl?.value) || 0,
        allowedSports: String(spEl?.value ?? "Ride")
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
        equipment: {
          ht: Boolean(tr.querySelector('[data-field="eq_ht"]')?.checked),
          kbox: Boolean(tr.querySelector('[data-field="eq_kbox"]')?.checked),
          outdoor: Boolean(tr.querySelector('[data-field="eq_outdoor"]')?.checked),
        },
      };
    }
    const nextTemplate = {
      ...state.availability,
      id: "default",
      isUserCustomized: true,
      days: nextDays,
    };
    state.availability = state.demoMode
      ? nextTemplate
      : await saveAvailabilityTemplate(nextTemplate);
    showToast("Gabarit hebdomadaire enregistré.");
  });

  document.getElementById("calibrate-avail-btn")?.addEventListener("click", async () => {
    if (!state.athleteFootprint || state.athleteFootprint.totalActivitiesAnalyzed === 0) {
      showToast("Historique Intervals insuffisant pour calibrer les disponibilités.", true);
      return;
    }
    const calibrated = buildAvailabilityFromFootprint(state.athleteFootprint, {
      baseAvailability: state.availability,
    });
    calibrated.isUserCustomized = false;
    state.availability = state.demoMode
      ? calibrated
      : await saveAvailabilityTemplate(calibrated);
    renderWeekTab();
    showToast(
      `Disponibilités calibrées sur ${state.athleteFootprint.weeklyHoursAvg} h/sem.`
    );
  });

  document.getElementById("model-type-select")?.addEventListener("change", () => {
    state.weekModelOverridden = true;
  });

  document.getElementById("generate-draft-btn")?.addEventListener("click", async () => {
    const modelType = document.getElementById("model-type-select")?.value ?? "POLARIZED";
    const distributionMode = document.getElementById("distribution-mode-select")?.value ?? "TIZ";
    const draft = generateWeeklyDraft({
      weekIso: state.weekIso,
      trajectoryContext: state.trajectoryContext,
      availabilityTemplate: state.availability,
      readinessResult: state.readinessResult,
      existingRemoteEvents: state.remoteEvents,
      athleteProfile: state.vault,
      sisterAppUrls: state.vault.SISTER_APP_URLS,
      athleteFootprint: state.athleteFootprint,
      trainingBlueprint: state.activeBlueprint,
      overrideModelType: state.weekModelOverridden,
      distributionMode,
      modelType,
    });
    state.weeklyDraft = state.demoMode ? draft : await saveWeeklyDraft(draft);
    const diffBox = document.getElementById("recalibrate-diff-box");
    if (diffBox) diffBox.hidden = true;
    renderAll();
    showToast(`Brouillon ${state.weekIso} généré (${draft.sessions.length} éléments).`);
  });

  document.getElementById("recalibrate-today-btn")?.addEventListener("click", async () => {
    if (!state.weeklyDraft) {
      showToast("Générez d'abord un brouillon hebdomadaire.", true);
      return;
    }
    const { updatedDraft, diffSummary } = recalibrateDraftForToday({
      weeklyDraft: state.weeklyDraft,
      todayIso: state.todayIso,
      readinessResult: state.readinessResult,
      athleteProfile: state.vault,
      sisterAppUrls: state.vault.SISTER_APP_URLS,
    });
    state.weeklyDraft = state.demoMode
      ? updatedDraft
      : await saveWeeklyDraft(updatedDraft);
    const diffBox = document.getElementById("recalibrate-diff-box");
    if (diffBox) {
      diffBox.hidden = false;
      if (diffSummary.changedCount === 0) {
        diffBox.textContent = "Recalibration J0 : aucune modification nécessaire.";
      } else {
        diffBox.replaceChildren(
          el("strong", "", `Recalibration J0 (${diffSummary.changedCount} ajustement(s)) :`),
          ...diffSummary.changes.map((c) =>
            el("div", "", `${c.date} : ${c.beforeName} -> ${c.afterName} (${c.reason})`)
          )
        );
      }
    }
    renderAll();
  });

  document.getElementById("enrich-gemini-btn")?.addEventListener("click", async () => {
    if (!state.weeklyDraft) {
      showToast("Générez d'abord un brouillon hebdomadaire.", true);
      return;
    }
    state.coachBriefing = await generateCoachBriefingWithGemini({
      enabled: Boolean(state.vault.GEMINI_API_KEY),
      apiKey: state.vault.GEMINI_API_KEY,
      model: state.vault.LLM_MODEL,
      autoFallback: state.vault.LLM_AUTO_FALLBACK !== false,
      weeklyDraft: state.weeklyDraft,
      readinessResult: state.readinessResult,
      trajectoryContext: state.trajectoryContext,
    });
    renderWeekTab();
    showToast(
      `Briefing généré (${state.coachBriefing.source}${state.coachBriefing.model ? ` · ${state.coachBriefing.model}` : ""}).`
    );
  });

  document.getElementById("add-slot-btn")?.addEventListener("click", async () => {
    const dates = resolveIsoWeekDates(state.weekIso);
    const compiled = buildWorkoutFromArchetype("ENDURANCE_SV1", {
      durationMin: 45,
      athleteProfile: state.vault,
      sisterAppUrls: state.vault.SISTER_APP_URLS,
    });
    const newSession = {
      ...compiled,
      date: dates[0],
      slot: `custom-${Date.now().toString(36)}`,
      start_date_local: `${dates[0]}T18:00:00`,
      external_id: `webplanner:${dates[0]}:custom-${Date.now().toString(36)}`,
      intensityTier: 1,
      lockedManual: false,
    };
    const baseDraft = state.weeklyDraft ?? {
      weekKey: state.weekIso,
      status: "draft",
      sessions: [],
    };
    const nextDraft = {
      ...baseDraft,
      status: "modified",
      sessions: [...baseDraft.sessions, newSession],
    };
    state.weeklyDraft = state.demoMode
      ? nextDraft
      : await saveWeeklyDraft(nextDraft);
    renderAll();
    openSlotEditDialog(state.weeklyDraft.sessions.length - 1);
  });

  document.getElementById("slot-edit-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const fd = new FormData(e.currentTarget);
    const idx = Number(fd.get("sessionIndex"));
    const session = state.weeklyDraft?.sessions?.[idx];
    if (!session) return;

    const archetypeId = String(fd.get("archetypeId"));
    const date = String(fd.get("date"));
    const sport = String(fd.get("type"));
    const durationMin = Number(fd.get("durationMin")) || 45;
    const forceWorkoutCategory = fd.get("forceWorkoutCategory") === "on";
    const locked = fd.get("locked") === "on";
    const customTss = Number(fd.get("icu_training_load"));

    const compiled = buildWorkoutFromArchetype(archetypeId, {
      sport,
      durationMin,
      forceWorkoutCategory,
      athleteProfile: state.vault,
      sisterAppUrls: state.vault.SISTER_APP_URLS,
    });
    const slotSlug = session.slot ?? `slot-${idx}`;
    const updatedSession = {
      ...compiled,
      date,
      slot: slotSlug,
      start_date_local: `${date}T18:00:00`,
      external_id: `webplanner:${date}:${slotSlug}`,
      icu_training_load:
        compiled.category === "NOTE"
          ? 0
          : Number.isFinite(customTss)
            ? customTss
            : compiled.icu_training_load,
      locked,
      lockedManual: false,
    };

    const nextSessions = [...state.weeklyDraft.sessions];
    nextSessions[idx] = updatedSession;
    const nextDraft = {
      ...state.weeklyDraft,
      status: "modified",
      sessions: nextSessions,
    };
    state.weeklyDraft = state.demoMode
      ? nextDraft
      : await saveWeeklyDraft(nextDraft);
    document.getElementById("slot-edit-dialog")?.close();
    renderAll();
  });

  document.getElementById("delete-slot-btn")?.addEventListener("click", async () => {
    const form = document.getElementById("slot-edit-form");
    const idx = Number(form?.elements.namedItem("sessionIndex")?.value);
    if (!state.weeklyDraft || !Number.isInteger(idx)) return;
    const nextSessions = state.weeklyDraft.sessions.filter((_, i) => i !== idx);
    const nextDraft = {
      ...state.weeklyDraft,
      status: "modified",
      sessions: nextSessions,
    };
    state.weeklyDraft = state.demoMode
      ? nextDraft
      : await saveWeeklyDraft(nextDraft);
    document.getElementById("slot-edit-dialog")?.close();
    renderAll();
  });

  document.getElementById("open-publish-dialog-btn")?.addEventListener("click", openPublishPreviewDialog);

  document.getElementById("confirm-publish-btn")?.addEventListener("click", async () => {
    const apiKey = state.vault.INTERVALS_API_KEY;
    if (!apiKey) {
      showToast("Clé API Intervals requise dans Coffre & Réglages.", true);
      return;
    }
    try {
      const res = await pushWeeklyDraftToIntervals({
        athleteId: state.vault.INTERVALS_ATHLETE_ID || "0",
        apiKey,
        draftItems: state.weeklyDraft.sessions.filter((s) => !s.lockedManual),
        existingRemoteEvents: state.remoteEvents,
        outbox: plannerOutbox,
        weekKey: state.weekIso,
      });

      document.getElementById("publish-dialog")?.close();
      if (res.queuedOffline) {
        await refreshOutboxCount();
        showToast("Hors-ligne : brouillon placé dans l'outbox locale.", true);
      } else {
        state.weeklyDraft = await recordWeeklyDraftPush(state.weekIso, {
          target: "intervals",
          ok: true,
          note: `${res.upsertedCount} upserts, ${res.deletedCount} suppressions`,
        });
        renderAll();
        showToast(
          `Publié sur Intervals.icu (${res.upsertedCount} maj, ${res.deletedCount} suppr., ${res.untouchedManualCount} manuels préservés).`
        );
      }
    } catch (err) {
      showToast(`Échec publication : ${err.message}`, true);
    }
  });

  // Questionnaire Hybride 2 Temps & Compilation Cadre Versionné (Lot 3)
  document.getElementById("start-questionnaire-btn")?.addEventListener("click", async () => {
    const seedPrompt = document.getElementById("blueprint-seed-input")?.value ?? "";
    const core = buildCoreDiagnosticQuestions({
      seedPrompt,
      capacityDiagnosis: state.capacityDiagnosis,
    });
    state.coreQuestions = core;
    state.coreAnswers = Object.fromEntries(
      core.map((q) => [q.id, q.suggestedValue])
    );
    state.coreNotes = {};

    const btn = document.getElementById("start-questionnaire-btn");
    if (btn) btn.disabled = true;
    try {
      const fuRes = await generateDiagnosticFollowUpQuestionsWithGemini({
        seedPrompt,
        capacityDiagnosis: state.capacityDiagnosis,
        coreQuestions: core,
        apiKey: state.vault.GEMINI_API_KEY,
        model: state.vault.LLM_MODEL,
        autoFallback: state.vault.LLM_AUTO_FALLBACK !== false,
      });
      state.followUpMeta = fuRes;
      state.followUpQuestions = fuRes.questions ?? [];
      state.followUpAnswers = Object.fromEntries(
        state.followUpQuestions.map((q) => [q.id, q.suggestedValue])
      );
      renderDiagnosticWizard();
      showToast(
        `Questionnaire prêt (${core.length} socles + ${state.followUpQuestions.length} sur-mesure).`
      );
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  document.getElementById("compile-blueprint-btn")?.addEventListener("click", async () => {
    const seedPrompt = document.getElementById("blueprint-seed-input")?.value ?? "";
    const followUpList = state.followUpQuestions.map((q) => ({
      id: q.id,
      question: q.question,
      value: state.followUpAnswers[q.id] ?? q.suggestedValue,
    }));
    const notesSummary = Object.entries(state.coreNotes)
      .filter(([, v]) => String(v || "").trim().length > 0)
      .map(([k, v]) => `${k}: ${v}`)
      .join(" | ");

    let compiled = compileTrainingBlueprint({
      seedPrompt,
      capacityDiagnosis: state.capacityDiagnosis,
      coreAnswers: state.coreAnswers,
      followUpAnswers: followUpList,
      athleteProfile: state.vault,
      athleteFootprint: state.athleteFootprint,
      todayIso: state.todayIso,
    });

    if (state.vault.GEMINI_API_KEY && navigator.onLine !== false) {
      compiled = await refineBlueprintNarrativeWithGemini({
        blueprint: compiled,
        seedPrompt,
        answersSummary: notesSummary,
        capacityDiagnosis: state.capacityDiagnosis,
        apiKey: state.vault.GEMINI_API_KEY,
        model: state.vault.LLM_MODEL,
        autoFallback: state.vault.LLM_AUTO_FALLBACK !== false,
      });
    }

    const syncChecked = Boolean(
      document.getElementById("sync-blueprint-goals-mesos-cb")?.checked
    );
    state.weekModelOverridden = false;

    if (state.demoMode) {
      const nextV = (state.activeBlueprint?.versionNumber || 0) + 1;
      const demoBp = {
        ...compiled,
        id: `demo_bp_v${nextV}`,
        versionNumber: nextV,
        status: "active",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      state.blueprintsHistory = [
        demoBp,
        ...state.blueprintsHistory.map((b) => ({ ...b, status: "superseded" })),
      ];
      state.activeBlueprint = demoBp;
      if (syncChecked) {
        for (const g of compiled.generatedGoals ?? []) {
          state.goals.push({ ...g, id: `demo_bg_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}` });
        }
        for (const m of compiled.mesocycleSequence ?? []) {
          state.mesocycles.push({ ...m, id: `demo_bm_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}` });
        }
      }
      recomputeTrajectory();
      renderAll();
      showToast(`Cadre v${nextV} compilé (mode prévisualisation).`);
      return;
    }

    const savedBp = await saveTrainingBlueprint(compiled, { createNewVersion: true });
    if (syncChecked) {
      for (const g of compiled.generatedGoals ?? []) {
        await saveGoal(g);
      }
      for (const m of compiled.mesocycleSequence ?? []) {
        await saveMesocycle(m);
      }
    }
    state.coreQuestions = [];
    state.followUpQuestions = [];
    await reloadPlannerData();
    showToast(`Cadre d'entraînement v${savedBp.versionNumber} activé et enregistré.`);
  });

  document.getElementById("blueprint-version-select")?.addEventListener("change", async (e) => {
    const selectedId = e.currentTarget.value;
    if (!selectedId) return;
    state.weekModelOverridden = false;
    state.blockReview = null;
    if (state.demoMode) {
      state.blueprintsHistory = state.blueprintsHistory.map((b) => ({
        ...b,
        status: b.id === selectedId ? "active" : "superseded",
      }));
      state.activeBlueprint =
        state.blueprintsHistory.find((b) => b.id === selectedId) ?? null;
      recomputeTrajectory();
      renderAll();
      return;
    }
    await activateTrainingBlueprintVersion(selectedId);
    await reloadPlannerData();
    showToast(`Version v${state.activeBlueprint?.versionNumber ?? "?"} restaurée.`);
  });

  document.getElementById("open-block-review-btn")?.addEventListener("click", async () => {
    if (!state.activeBlueprint) return;
    const acts = state.demoMode
      ? state.demoActivities ?? state.recentActivities48h
      : await listIntervalsActivities();
    const wells = state.demoMode
      ? state.wellnessWindow
      : await listIntervalsWellness();
    state.blockReview = buildBlockReviewSummary({
      activeBlueprint: state.activeBlueprint,
      activities: acts,
      wellness: wells,
      athleteFootprint: state.athleteFootprint,
      todayIso: state.todayIso,
    });
    renderBlockReviewBox();
  });

  document.getElementById("delete-blueprint-btn")?.addEventListener("click", async () => {
    const bp = state.activeBlueprint;
    if (!bp) return;
    const deletedVersion = bp.versionNumber;
    state.weekModelOverridden = false;
    state.blockReview = null;

    if (state.demoMode) {
      state.blueprintsHistory = state.blueprintsHistory.filter((b) => b.id !== bp.id);
      if (state.blueprintsHistory.length > 0) {
        state.blueprintsHistory[0] = { ...state.blueprintsHistory[0], status: "active" };
        state.activeBlueprint = state.blueprintsHistory[0];
      } else {
        state.activeBlueprint = null;
      }
      recomputeTrajectory();
      renderAll();
      showToast(`Version v${deletedVersion} supprimée (démo).`);
      return;
    }

    await deleteTrainingBlueprint(bp.id);
    const remaining = await listTrainingBlueprints();
    if (remaining.length > 0 && !remaining.some((b) => b.status === "active")) {
      await activateTrainingBlueprintVersion(remaining[0].id);
    }
    await reloadPlannerData();
    showToast(
      state.activeBlueprint
        ? `Version v${deletedVersion} supprimée · retour sur v${state.activeBlueprint.versionNumber}.`
        : `Version v${deletedVersion} supprimée.`
    );
  });

  document.getElementById("blueprint-directives-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!state.activeBlueprint) return;
    const fd = new FormData(e.currentTarget);
    const prevDir = state.activeBlueprint.engineDirectives ?? {};
    const nextDirectives = {
      ...prevDir,
      stimulusPlacement: String(fd.get("stimulusPlacement") ?? prevDir.stimulusPlacement ?? "fresh"),
      preloadKjTarget: Math.max(0, Math.min(3000, Number(fd.get("preloadKjTarget")) || 0)),
      effortSignature: String(fd.get("effortSignature") ?? prevDir.effortSignature ?? "all_round"),
      periodizationRhythm: String(fd.get("periodizationRhythm") ?? prevDir.periodizationRhythm ?? "3:1"),
      intensityModel: String(fd.get("intensityModel") ?? prevDir.intensityModel ?? "POLARIZED"),
      volumeDirective: {
        ...(prevDir.volumeDirective ?? {}),
        targetWeeklyHours: Math.max(2, Math.min(40, Number(fd.get("targetWeeklyHours")) || 8)),
      },
      holisticQuotas: {
        kboxPerWeek: Math.max(0, Math.min(2, Number(fd.get("kboxPerWeek")) || 0)),
        mobilityPerWeek: Math.max(0, Math.min(5, Number(fd.get("mobilityPerWeek")) || 0)),
        breathRecoveryPerWeek: Math.max(0, Math.min(5, Number(fd.get("breathRecoveryPerWeek")) || 0)),
        mentalPerWeek: Math.max(0, Math.min(4, Number(fd.get("mentalPerWeek")) || 0)),
      },
    };
    state.weekModelOverridden = false;

    if (state.demoMode) {
      state.activeBlueprint = { ...state.activeBlueprint, engineDirectives: nextDirectives };
      recomputeTrajectory();
      renderAll();
      showToast("Réglages de transfert mis à jour (démo).");
      return;
    }

    await saveTrainingBlueprint(
      { ...state.activeBlueprint, engineDirectives: nextDirectives },
      { createNewVersion: false }
    );
    await reloadPlannerData();
    showToast(`Directives v${state.activeBlueprint?.versionNumber} enregistrées sur place.`);
  });

  document.getElementById("apply-blueprint-to-week-btn")?.addEventListener("click", async () => {
    if (!state.activeBlueprint) {
      showToast("Compilez d'abord un cadre d'entraînement actif.", true);
      return;
    }
    state.weekModelOverridden = false;
    const distributionMode = document.getElementById("distribution-mode-select")?.value ?? "TIZ";
    const draft = generateWeeklyDraft({
      weekIso: state.weekIso,
      trajectoryContext: state.trajectoryContext,
      availabilityTemplate: state.availability,
      readinessResult: state.readinessResult,
      existingRemoteEvents: state.remoteEvents,
      athleteProfile: state.vault,
      sisterAppUrls: state.vault.SISTER_APP_URLS,
      athleteFootprint: state.athleteFootprint,
      trainingBlueprint: state.activeBlueprint,
      overrideModelType: false,
      distributionMode,
      modelType: state.activeBlueprint.engineDirectives?.intensityModel ?? "POLARIZED",
    });
    state.weeklyDraft = state.demoMode ? draft : await saveWeeklyDraft(draft);
    const diffBox = document.getElementById("recalibrate-diff-box");
    if (diffBox) diffBox.hidden = true;
    renderAll();
    switchTab("week");
    showToast(
      `Semaine ${state.weekIso} générée avec le Cadre v${state.activeBlueprint.versionNumber}.`
    );
  });

  document.getElementById("goal-category-select")?.addEventListener("change", updateGoalFormCategoryUi);
  document.getElementById("goal-cancel-edit-btn")?.addEventListener("click", resetGoalFormEditState);
  document.getElementById("meso-cancel-edit-btn")?.addEventListener("click", resetMesocycleFormEditState);

  document.getElementById("goal-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const fd = new FormData(e.currentTarget);
    const editingId = String(fd.get("editingGoalId") ?? "").trim();
    const category = String(fd.get("category"));
    const targetValue = Number(fd.get("targetValue"));
    const metricKey = String(fd.get("metricKey"));

    const metrics =
      category === "event"
        ? { targetCtl: Number.isFinite(targetValue) && targetValue > 0 ? targetValue : 70 }
        : category === "physio"
          ? { metric: metricKey, targetValue: Number.isFinite(targetValue) ? targetValue : 260 }
          : category === "volume"
            ? { targetWeeklyHours: Number.isFinite(targetValue) && targetValue > 0 ? targetValue : 8 }
            : {};

    const payload = {
      ...(editingId ? { id: editingId } : {}),
      title: String(fd.get("title")),
      horizon: String(fd.get("horizon")),
      category,
      priority: String(fd.get("priority")),
      targetDate: String(fd.get("targetDate") || "") || null,
      status: "active",
      metrics,
    };

    if (state.demoMode) {
      if (editingId) {
        state.goals = state.goals.map((g) => (g.id === editingId ? { ...g, ...payload } : g));
      } else {
        state.goals.push({ ...payload, id: `demo_g_${Date.now().toString(36)}` });
      }
      resetGoalFormEditState();
      recomputeTrajectory();
      renderGoalsTab();
      showToast(editingId ? "Objectif mis à jour (démo)." : "Objectif ajouté (démo).");
      return;
    }

    await saveGoal(payload);
    resetGoalFormEditState();
    await reloadPlannerData();
    showToast(editingId ? "Objectif mis à jour." : "Objectif ajouté.");
  });

  document.getElementById("mesocycle-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const fd = new FormData(e.currentTarget);
    const editingId = String(fd.get("editingMesoId") ?? "").trim();
    const payload = {
      ...(editingId ? { id: editingId } : {}),
      name: String(fd.get("name")),
      startDate: String(fd.get("startDate") || "") || null,
      durationWeeks: Number(fd.get("durationWeeks")) || 4,
      distributionModel: String(fd.get("distributionModel")),
    };

    if (state.demoMode) {
      if (editingId) {
        state.mesocycles = state.mesocycles.map((m) =>
          m.id === editingId ? { ...m, ...payload } : m
        );
      } else {
        state.mesocycles.push({ ...payload, id: `demo_m_${Date.now().toString(36)}` });
      }
      resetMesocycleFormEditState();
      recomputeTrajectory();
      renderGoalsTab();
      showToast(editingId ? "Mésocycle mis à jour (démo)." : "Mésocycle créé (démo).");
      return;
    }

    await saveMesocycle(payload);
    resetMesocycleFormEditState();
    await reloadPlannerData();
    showToast(editingId ? "Mésocycle mis à jour." : "Mésocycle créé.");
  });

  document.getElementById("pull-drive-snapshot-btn")?.addEventListener("click", async () => {
    if (!state.vault.DRIVE_WEBHOOK_URL) {
      showToast("Configurez DRIVE_WEBHOOK_URL dans Coffre & Réglages.", true);
      return;
    }
    try {
      const res = await driveSync.pullJsonSnapshotFromDrive({
        webhookUrl: state.vault.DRIVE_WEBHOOK_URL,
        secret: state.vault.DRIVE_WEBHOOK_SECRET,
        snapshotKey: "horizon_snapshot",
      });
      if (!res.found || !res.data) {
        showToast("Aucun horizon_snapshot trouvé sur Google Drive.", true);
        return;
      }
      await saveSnapshot({
        snapshotKey: "horizon_snapshot",
        source: "drive",
        updatedAt: res.updatedAt ?? new Date().toISOString(),
        data: res.data,
      });
      await reloadPlannerData();
      showToast("Snapshot récupéré depuis Google Drive.");
    } catch (err) {
      showToast(`Erreur Drive : ${err.message}`, true);
    }
  });

  document.getElementById("push-drive-snapshot-btn")?.addEventListener("click", async () => {
    if (!state.vault.DRIVE_WEBHOOK_URL) {
      showToast("Configurez DRIVE_WEBHOOK_URL dans Coffre & Réglages.", true);
      return;
    }
    try {
      const backupJson = await exportAllPlannerData();
      const res = await driveSync.pushJsonSnapshotToDrive({
        webhookUrl: state.vault.DRIVE_WEBHOOK_URL,
        secret: state.vault.DRIVE_WEBHOOK_SECRET,
        snapshotKey: "planner_state",
        payload: backupJson,
      });
      showToast(`État sauvegardé sur Drive (${res.fileName}).`);
    } catch (err) {
      showToast(`Erreur Push Drive : ${err.message}`, true);
    }
  });

  document.getElementById("build-fallback-90d-btn")?.addEventListener("click", async () => {
    const athleteId = state.vault.INTERVALS_ATHLETE_ID || "0";
    const apiKey = state.vault.INTERVALS_API_KEY;
    let acts = state.recentActivities48h;
    let wells = state.wellnessWindow;

    if (apiKey && navigator.onLine !== false) {
      try {
        const oldest90 = addDaysYmd(state.todayIso, -90);
        [wells, acts] = await Promise.all([
          fetchWellnessWindow({ athleteId, apiKey, oldest: oldest90, newest: state.todayIso }),
          fetchActivitiesWindow({ athleteId, apiKey, oldest: oldest90, newest: state.todayIso }),
        ]);
      } catch {
        // Repli sur données déjà en mémoire
      }
    }

    const fallbackSnap = buildFallbackHorizonSnapshot90d({
      activities: acts,
      wellness: wells,
      profile: state.vault,
      now: new Date(),
    });
    await saveSnapshot({
      snapshotKey: "horizon_snapshot",
      source: "intervals_api_90d",
      data: fallbackSnap,
    });
    await reloadPlannerData();
    showToast("Snapshot autonome 90j (Mode Van) généré.");
  });

  document.getElementById("import-snapshot-file")?.addEventListener("change", async (e) => {
    const file = e.currentTarget.files?.[0];
    if (!file) return;
    if (file.size > 2 * 1024 * 1024) {
      showToast("Fichier snapshot trop volumineux (max 2 Mo).", true);
      e.currentTarget.value = "";
      return;
    }
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      await saveSnapshot({
        snapshotKey: "horizon_snapshot",
        source: "manual",
        ...(typeof parsed?.generatedAt === "string" && parsed.generatedAt.trim()
          ? { updatedAt: parsed.generatedAt.trim() }
          : {}),
        data: parsed,
      });
      await reloadPlannerData();
      showToast("Snapshot JSON importé.");
    } catch (err) {
      showToast(`Fichier snapshot invalide : ${err.message}`, true);
    }
    e.currentTarget.value = "";
  });

  document.getElementById("detect-gemini-models-btn")?.addEventListener("click", async () => {
    const form = document.getElementById("vault-form");
    const rawKey =
      form?.elements.namedItem("GEMINI_API_KEY")?.value?.trim() ||
      state.vault.GEMINI_API_KEY;
    const outEl = document.getElementById("detected-models-text");
    if (!rawKey) {
      if (outEl) outEl.textContent = "Saisissez d'abord une clé Gemini API.";
      showToast("Clé Gemini requise pour tester les modèles.", true);
      return;
    }
    try {
      if (outEl) outEl.textContent = "Interrogation API Gemini…";
      const models = await fetchAvailableGeminiModels({ apiKey: rawKey });
      const sel = document.getElementById("vault-llm-model-select");
      if (sel) {
        const existing = new Set(Array.from(sel.options).map((o) => o.value));
        for (const m of models) {
          if (!existing.has(m.id)) {
            const opt = document.createElement("option");
            opt.value = m.id;
            opt.textContent = `${m.displayName || m.id} (Détecté)`;
            sel.append(opt);
          }
        }
      }
      if (outEl) {
        outEl.textContent =
          models.length > 0
            ? `Modèles détectés (${models.length}) : ${models.slice(0, 4).map((m) => m.id).join(", ")}`
            : "Aucun modèle compatible generateContent détecté.";
      }
    } catch (err) {
      if (outEl) outEl.textContent = `Échec détection : ${err.message}`;
      showToast(`Erreur Gemini : ${err.message}`, true);
    }
  });

  document.getElementById("vault-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const prevKey = state.vault.INTERVALS_API_KEY;
    const fd = new FormData(e.currentTarget);
    const sisterMap = {};
    for (const appKey of SISTER_APP_KEYS) {
      sisterMap[appKey] = String(fd.get(`sister_${appKey}`) ?? "").trim();
    }

    state.vault = saveVault({
      INTERVALS_ATHLETE_ID: String(fd.get("INTERVALS_ATHLETE_ID") ?? "0"),
      INTERVALS_API_KEY: String(fd.get("INTERVALS_API_KEY") ?? ""),
      GEMINI_API_KEY: String(fd.get("GEMINI_API_KEY") ?? ""),
      LLM_MODEL: String(fd.get("LLM_MODEL") ?? "auto"),
      LLM_AUTO_FALLBACK: Boolean(
        document.getElementById("vault-llm-autofallback")?.checked
      ),
      DRIVE_WEBHOOK_URL: String(fd.get("DRIVE_WEBHOOK_URL") ?? ""),
      DRIVE_WEBHOOK_SECRET: String(fd.get("DRIVE_WEBHOOK_SECRET") ?? ""),
      weightKg: Number(fd.get("weightKg")),
      ftpW: Number(fd.get("ftpW")),
      sv1W: Number(fd.get("sv1W")),
      sv2W: Number(fd.get("sv2W")),
      hrRestBpm: Number(fd.get("hrRestBpm")),
      hrMaxBpm: Number(fd.get("hrMaxBpm")),
      hrSv1Bpm: Number(fd.get("hrSv1Bpm")),
      hrSv2Bpm: Number(fd.get("hrSv2Bpm")),
      wbltAsymAlertCm: Number(fd.get("wbltAsymAlertCm")),
      ankleStiffnessAlertScore: Number(fd.get("ankleStiffnessAlertScore")),
      SISTER_APP_URLS: sisterMap,
    });

    recomputeTrajectory();
    renderAll();
    showToast("Coffre-fort et profil enregistrés.");

    const newKey = state.vault.INTERVALS_API_KEY;
    if (newKey && newKey !== prevKey && navigator.onLine !== false) {
      await runIntervalsSync({ forceBackfill: state.intervalsActivitiesCount === 0 });
    }
  });

  document.getElementById("reset-vault-btn")?.addEventListener("click", () => {
    state.vault = resetVault();
    renderAll();
    showToast("Seuils WebPlanner réinitialisés (clés API conservées).");
  });

  document.getElementById("export-backup-btn")?.addEventListener("click", async () => {
    const json = await exportAllPlannerData();
    const blob = new Blob([json], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `webplanner-backup-${state.todayIso}.json`;
    a.click();
    URL.revokeObjectURL(url);
  });

  document.getElementById("import-backup-file")?.addEventListener("change", async (e) => {
    const file = e.currentTarget.files?.[0];
    if (!file) return;
    if (file.size > 2 * 1024 * 1024) {
      showToast("Fichier de sauvegarde trop volumineux (max 2 Mo).", true);
      e.currentTarget.value = "";
      return;
    }
    try {
      const text = await file.text();
      await importAllPlannerData(text, { mode: "merge" });
      await reloadPlannerData();
      showToast("Sauvegarde complète importée.");
    } catch (err) {
      showToast(`Import invalide : ${err.message}`, true);
    }
    e.currentTarget.value = "";
  });
}

async function registerServiceWorker() {
  const swText = document.getElementById("sw-status-text");
  if (!("serviceWorker" in navigator)) {
    if (swText) swText.textContent = "Service Worker : non supporté par ce navigateur.";
    return;
  }
  try {
    const reg = await navigator.serviceWorker.register("./sw.js");
    if (swText) {
      swText.textContent = `Service Worker actif (scope : ${reg.scope})`;
    }
  } catch (err) {
    if (swText) {
      swText.textContent = `Service Worker inactif : ${err.message}`;
    }
  }
}

async function init() {
  setupTabsNavigation();
  setupDialogs();
  updateGoalFormCategoryUi();
  bindEvents();
  await tryAutoLoadStaticSnapshot();
  await reloadPlannerData();
  await refreshOutboxCount();
  await registerServiceWorker();

  if (state.vault.INTERVALS_API_KEY && navigator.onLine !== false) {
    await runIntervalsSync({ forceBackfill: false, silentNoKey: true });
  }
}

if (typeof document !== "undefined") {
  document.addEventListener("DOMContentLoaded", () => {
    init().catch((err) => {
      showToast(`Erreur initialisation : ${err.message}`, true);
    });
  });
}
