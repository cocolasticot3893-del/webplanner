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
  exportAllPlannerData,
  getAvailabilityTemplate,
  getSnapshot,
  getWeeklyDraft,
  importAllPlannerData,
  listGoals,
  listMesocycles,
  deleteGoal,
  deleteMesocycle,
  recordWeeklyDraftPush,
  saveAvailabilityTemplate,
  saveGoal,
  saveMesocycle,
  saveSnapshot,
  saveWeeklyDraft,
} from "./storage.js";
import { createOutbox } from "./outbox.js";
import { createDriveSync } from "./driveSync.js";
import {
  buildFallbackHorizonSnapshot90d,
  computeCalendarDiff,
  fetchActivitiesWindow,
  fetchAthleteProfile,
  fetchPlannedEventsWindow,
  fetchWellnessWindow,
  pushWeeklyDraftToIntervals,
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
  buildDeterministicCoachBriefing,
  generateCoachBriefingWithGemini,
} from "./geminiCoach.js";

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

const state = {
  activeTab: "today",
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

function buildDefaultAvailability() {
  return {
    id: "default",
    name: "Gabarit Hebdomadaire Standard",
    isDefault: true,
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
// CALCULS & RENDU DES 4 ONGLETS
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
    goals: state.goals,
    mesocycles: state.mesocycles,
    athleteProfile: state.vault,
    horizonSnapshot: snapData,
    nowIso: state.todayIso,
  });
}

function renderTopbarStatus() {
  const netBadge = document.getElementById("network-badge");
  const isOnline = navigator.onLine !== false;
  if (netBadge) {
    netBadge.textContent = isOnline ? "En ligne" : "Hors-ligne";
    netBadge.className = `status-pill ${isOnline ? "is-online" : "is-offline"}`;
  }

  const readyPill = document.getElementById("readiness-status-pill");
  if (readyPill) {
    const score = state.readinessResult?.score;
    const tier = state.readinessResult?.effectiveDecision ?? "—";
    readyPill.textContent =
      score !== null && score !== undefined
        ? `Readiness : ${score}/100`
        : "Readiness : —";
    readyPill.className =
      tier === "GREEN_NOMINAL"
        ? "status-pill is-online"
        : tier === "RED_OFF_RECOVERY"
          ? "status-pill is-offline"
          : tier === "AMBER_ADJUST" || tier === "ORANGE_Z1_SV1"
            ? "status-pill is-warn"
            : "status-pill";
  }

  const icuPill = document.getElementById("intervals-status-pill");
  if (icuPill) {
    const hasKey = Boolean(state.vault?.INTERVALS_API_KEY);
    icuPill.textContent = hasKey ? "Intervals : Configuré" : "Intervals : Clé requise";
    icuPill.className = `status-pill ${hasKey ? "is-online" : "is-warn"}`;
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
    "muted-text",
    `${session.date || ""} · ${session.durationMin ?? 0} min · ${session.icu_training_load ?? 0} TSS${session.locked ? " · 🔒 Verrouillé" : ""}`
  );
  card.append(meta);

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
        el("span", "pill-badge", `Volume cardio/force : ${Math.round(totalMin)} min`),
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

function renderGoalsTab() {
  const goalsList = document.getElementById("goals-list");
  if (goalsList) {
    if (state.goals.length === 0) {
      goalsList.replaceChildren(el("p", "muted-text", "Aucun objectif enregistré."));
    } else {
      const cards = state.goals.map((g) => {
        const card = el("div", "session-card");
        const row = el("div", "meta-row");
        row.append(
          el("strong", "", g.title),
          el("span", "pill-badge", `${g.priority} · ${g.category} · ${g.horizon}`)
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
          "muted-text",
          daysLeft !== null
            ? `Échéance : ${g.targetDate} (J-${daysLeft}${g.priority === "A" ? ", affûtage 14j" : g.priority === "B" ? ", affûtage 6j" : ""})`
            : "Sans échéance fixe"
        );
        const delBtn = el("button", "btn btn-danger btn-sm", "Supprimer");
        delBtn.type = "button";
        delBtn.addEventListener("click", async () => {
          await deleteGoal(g.id);
          await reloadPlannerData();
        });
        card.append(row, info, delBtn);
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
          el("span", "pill-badge", `${m.durationWeeks} sem · ${m.distributionModel}`)
        );
        const delBtn = el("button", "btn btn-danger btn-sm", "Supprimer");
        delBtn.type = "button";
        delBtn.addEventListener("click", async () => {
          await deleteMesocycle(m.id);
          await reloadPlannerData();
        });
        card.append(row, delBtn);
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
          "muted-text",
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
    trajMeta.textContent = `Schéma ${traj.cyclePattern} · CTL courant ${traj.currentCtl} · ATL courant ${traj.currentAtl}`;
  }

  const trajBody = document.getElementById("trajectory-table-body");
  if (trajBody && traj) {
    const rows = traj.weeks.map((w) => {
      const tr = document.createElement("tr");
      const cells = [
        [`S+${w.weekIndex + 1} (${w.startDate})`, "Semaine"],
        [`${w.phase}${w.isDeload ? " (Décharge)" : ""}${w.inTaper ? " (Affûtage)" : ""}`, "Phase"],
        [w.modelType, "Modèle"],
        [`${w.tssTarget} TSS`, "TSS Cible"],
        [`${w.durationMinTarget} min`, "Durée"],
        [`${w.targetRampRate >= 0 ? "+" : ""}${w.targetRampRate}`, "RampRate"],
        [`${w.projectedCtlEnd}`, "CTL Fin"],
        [`${w.projectedAcwr}`, "ACWR"],
      ];
      for (const [text, label] of cells) {
        const td = el("td", "", text);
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
// ACTIONS MÉTIER & ÉVÉNEMENTS UI
// =========================================================================

async function reloadPlannerData() {
  const [goals, mesocycles, avail, draft, snap] = await Promise.all([
    listGoals(),
    listMesocycles(),
    getAvailabilityTemplate("default"),
    getWeeklyDraft(state.weekIso),
    getSnapshot("horizon_snapshot"),
  ]);

  state.goals = goals;
  state.mesocycles = mesocycles;
  state.availability = avail ?? (await saveAvailabilityTemplate(buildDefaultAvailability()));
  state.weeklyDraft = draft;
  state.horizonSnapshot = snap;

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
        source: typeof data.source === "string" && data.source.trim() ? data.source.trim() : "duckdb",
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

async function syncWithIntervals14d() {
  const athleteId = state.vault.INTERVALS_ATHLETE_ID || "0";
  const apiKey = state.vault.INTERVALS_API_KEY;
  if (!apiKey) {
    showToast("Renseignez votre Intervals API Key dans Coffre & Réglages.", true);
    switchTab("settings");
    return;
  }

  const oldest14 = addDaysYmd(state.todayIso, -14);
  const weekDates = resolveIsoWeekDates(state.weekIso);
  const newestEvents = weekDates[6] > state.todayIso ? weekDates[6] : addDaysYmd(state.todayIso, 7);

  try {
    showToast("Synchronisation Intervals.icu (14j) en cours...");
    const [profile, wellness, activities, events] = await Promise.all([
      fetchAthleteProfile({ athleteId, apiKey }),
      fetchWellnessWindow({ athleteId, apiKey, oldest: oldest14, newest: state.todayIso }),
      fetchActivitiesWindow({ athleteId, apiKey, oldest: oldest14, newest: state.todayIso }),
      fetchPlannedEventsWindow({ athleteId, apiKey, oldest: weekDates[0], newest: newestEvents }),
    ]);

    state.wellnessWindow = wellness;
    state.recentActivities48h = activities;
    state.remoteEvents = events;

    if (profile.ftpW || profile.weightKg) {
      state.vault = saveVault({
        ...(profile.ftpW ? { ftpW: profile.ftpW } : {}),
        ...(profile.weightKg ? { weightKg: profile.weightKg } : {}),
      });
    }

    const todayW = wellness.find((w) => w.id === state.todayIso) ?? wellness[wellness.length - 1] ?? {};
    const prevYmd = addDaysYmd(state.todayIso, -1);
    const prevW = wellness.find((w) => w.id === prevYmd) ?? {};
    const baseline =
      state.horizonSnapshot?.data?.biomarkers60d ?? wellness.filter((w) => w.id < state.todayIso);

    state.readinessResult = computeMultidimensionalReadiness({
      todayWellness: todayW,
      prevEveningWellness: prevW,
      recentActivities48h: activities,
      baselineStats60d: baseline,
      athleteProfile: state.vault,
      nowIso: new Date().toISOString(),
    });

    recomputeTrajectory();
    renderAll();
    showToast(`Synchronisation réussie : Readiness ${state.readinessResult.score ?? "—"}/100.`);
  } catch (err) {
    showToast(`Erreur Intervals.icu : ${err.message}`, true);
  }
}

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

  document.getElementById("sync-intervals-btn")?.addEventListener("click", syncWithIntervals14d);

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
      state.weeklyDraft = await getWeeklyDraft(val);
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
    state.availability = await saveAvailabilityTemplate({
      ...state.availability,
      id: "default",
      days: nextDays,
    });
    showToast("Gabarit hebdomadaire enregistré.");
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
      distributionMode,
      modelType,
    });
    state.weeklyDraft = await saveWeeklyDraft(draft);
    document.getElementById("recalibrate-diff-box").hidden = true;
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
    state.weeklyDraft = await saveWeeklyDraft(updatedDraft);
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
      weeklyDraft: state.weeklyDraft,
      readinessResult: state.readinessResult,
      trajectoryContext: state.trajectoryContext,
    });
    renderWeekTab();
    showToast(`Briefing généré (${state.coachBriefing.source}).`);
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
    state.weeklyDraft = await saveWeeklyDraft({
      ...baseDraft,
      status: "modified",
      sessions: [...baseDraft.sessions, newSession],
    });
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
    state.weeklyDraft = await saveWeeklyDraft({
      ...state.weeklyDraft,
      status: "modified",
      sessions: nextSessions,
    });
    document.getElementById("slot-edit-dialog")?.close();
    renderAll();
  });

  document.getElementById("delete-slot-btn")?.addEventListener("click", async () => {
    const form = document.getElementById("slot-edit-form");
    const idx = Number(form?.elements.namedItem("sessionIndex")?.value);
    if (!state.weeklyDraft || !Number.isInteger(idx)) return;
    const nextSessions = state.weeklyDraft.sessions.filter((_, i) => i !== idx);
    state.weeklyDraft = await saveWeeklyDraft({
      ...state.weeklyDraft,
      status: "modified",
      sessions: nextSessions,
    });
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

  document.getElementById("goal-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const fd = new FormData(e.currentTarget);
    const category = String(fd.get("category"));
    const targetValue = Number(fd.get("targetValue"));
    const metricKey = String(fd.get("metricKey"));

    const metrics =
      category === "event"
        ? { targetCtl: Number.isFinite(targetValue) && targetValue > 0 ? targetValue : 70 }
        : category === "physio"
          ? { metric: metricKey, targetValue: Number.isFinite(targetValue) ? targetValue : 260 }
          : { targetWeeklyHours: Number.isFinite(targetValue) && targetValue > 0 ? targetValue : 8 };

    await saveGoal({
      title: String(fd.get("title")),
      horizon: String(fd.get("horizon")),
      category,
      priority: String(fd.get("priority")),
      targetDate: String(fd.get("targetDate") || "") || null,
      metrics,
    });
    e.currentTarget.reset();
    await reloadPlannerData();
    showToast("Objectif ajouté.");
  });

  document.getElementById("mesocycle-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const fd = new FormData(e.currentTarget);
    await saveMesocycle({
      name: String(fd.get("name")),
      startDate: String(fd.get("startDate") || "") || null,
      durationWeeks: Number(fd.get("durationWeeks")) || 4,
      distributionModel: String(fd.get("distributionModel")),
    });
    e.currentTarget.reset();
    await reloadPlannerData();
    showToast("Mésocycle créé.");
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

  document.getElementById("vault-form")?.addEventListener("submit", (e) => {
    e.preventDefault();
    const fd = new FormData(e.currentTarget);
    const sisterMap = {};
    for (const appKey of SISTER_APP_KEYS) {
      sisterMap[appKey] = String(fd.get(`sister_${appKey}`) ?? "").trim();
    }

    state.vault = saveVault({
      INTERVALS_ATHLETE_ID: String(fd.get("INTERVALS_ATHLETE_ID") ?? "0"),
      INTERVALS_API_KEY: String(fd.get("INTERVALS_API_KEY") ?? ""),
      GEMINI_API_KEY: String(fd.get("GEMINI_API_KEY") ?? ""),
      LLM_MODEL: String(fd.get("LLM_MODEL") ?? "gemini-3.5-flash"),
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
  bindEvents();
  await tryAutoLoadStaticSnapshot();
  await reloadPlannerData();
  await refreshOutboxCount();
  await registerServiceWorker();
}

if (typeof document !== "undefined") {
  document.addEventListener("DOMContentLoaded", () => {
    init().catch((err) => {
      showToast(`Erreur initialisation : ${err.message}`, true);
    });
  });
}
