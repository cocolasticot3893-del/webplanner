/**
 * Couche de persistance locale asynchrone pour WebPlanner (`webplanner_db_v1`).
 * Utilise IndexedDB avec repli transparent vers `localStorage` puis `Map` mémoire
 * (compatible navigateur offline et `node --test`), avec défense stricte contre
 * la pollution de prototype sur toutes les entrées/sorties JSON.
 */

export const DB_NAME = "webplanner_db_v1";
export const DB_VERSION = 4;
export const FALLBACK_STORAGE_KEY = "WEBPLANNER_DB_FALLBACK_V1";
export const BACKUP_SCHEMA = "webplanner_backup_v1";
export const CLOUD_SYNC_SCHEMA = "webplanner_cloud_v1";
export const MAX_IMPORT_JSON_BYTES = 2 * 1024 * 1024;
export const MAX_CLOUD_BUNDLE_BYTES = 60 * 1024;

export const STORE_CONFIGS = Object.freeze({
  goals: { keyPath: "id" },
  mesocycles: { keyPath: "id" },
  availability_templates: { keyPath: "id" },
  weekly_drafts: { keyPath: "weekKey" },
  snapshots: { keyPath: "snapshotKey" },
  intervals_activities: { keyPath: "id" },
  intervals_wellness: { keyPath: "id" },
  intervals_sync_meta: { keyPath: "key" },
  training_blueprints: { keyPath: "id" },
  progression_levels: { keyPath: "systemKey" },
});

export const STORE_NAMES = Object.freeze(Object.keys(STORE_CONFIGS));

export const PROGRESSION_SYSTEM_KEYS = Object.freeze([
  "sv1_durability",
  "tempo_sst",
  "sv2_tte",
  "vo2max",
  "anaerobic_sprint",
]);

export const COGNITIVE_LOAD_SLOTS = new Set([
  "none",
  "morning_grind",
  "afternoon_grind",
  "evening_grind",
  "full_day_deep_work",
]);

export const GOAL_HORIZONS = new Set(["short", "medium", "long"]);
export const GOAL_CATEGORIES = new Set(["event", "physio", "volume", "health"]);
export const GOAL_PRIORITIES = new Set(["A", "B", "C"]);
export const GOAL_STATUSES = new Set(["active", "completed", "archived"]);
export const BLUEPRINT_STATUSES = new Set(["active", "superseded", "archived"]);

export const MESOCYCLE_MODELS = new Set([
  "polarized",
  "pyramidal",
  "threshold",
  "block",
  "hybrid",
]);
export const MESOCYCLE_STATUSES = new Set([
  "planned",
  "active",
  "completed",
  "archived",
]);

export const DRAFT_STATUSES = new Set(["draft", "synced", "modified"]);
export const DAY_KEYS = Object.freeze([
  "mon",
  "tue",
  "wed",
  "thu",
  "fri",
  "sat",
  "sun",
]);

const DAY_KEY_ALIASES = Object.freeze({
  mon: "mon",
  lun: "mon",
  lundi: "mon",
  tue: "tue",
  mar: "tue",
  mardi: "tue",
  wed: "wed",
  mer: "wed",
  mercredi: "wed",
  thu: "thu",
  jeu: "thu",
  jeudi: "thu",
  fri: "fri",
  ven: "fri",
  vendredi: "fri",
  sat: "sat",
  sam: "sat",
  samedi: "sat",
  sun: "sun",
  dim: "sun",
  dimanche: "sun",
});

const PRIORITY_RANK = Object.freeze({ A: 0, B: 1, C: 2 });
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const ISO_WEEK_RE = /^\d{4}-W(0[1-9]|[1-4]\d|5[0-3])$/;
const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MAX_SANITIZE_DEPTH = 64;

/**
 * Nettoie récursivement une valeur pour bloquer toute pollution de prototype.
 * @template T
 * @param {T} value
 * @param {number} [depth=0]
 * @returns {T}
 */
export function sanitizePlainValue(value, depth = 0) {
  if (depth > MAX_SANITIZE_DEPTH) {
    throw new Error("Profondeur JSON excessive dans les données WebPlanner.");
  }
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (value instanceof Date) {
    return /** @type {T} */ (
      Number.isNaN(value.getTime()) ? null : value.toISOString()
    );
  }
  if (Array.isArray(value)) {
    return /** @type {T} */ (
      value.map((item) => sanitizePlainValue(item, depth + 1))
    );
  }
  const clean = {};
  for (const key of Object.keys(value)) {
    if (DANGEROUS_KEYS.has(key)) continue;
    Object.defineProperty(clean, key, {
      value: sanitizePlainValue(
        /** @type {Record<string, unknown>} */ (value)[key],
        depth + 1
      ),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return /** @type {T} */ (clean);
}

/**
 * Vérifie si `globalThis.indexedDB` est utilisable.
 * @returns {IDBFactory | null}
 */
function getIndexedDb() {
  try {
    const idb = globalThis?.indexedDB;
    if (idb && typeof idb.open === "function") {
      return idb;
    }
  } catch {
    // Contexte restreint
  }
  return null;
}

/**
 * Retourne `globalThis.localStorage` s'il est disponible sans exception, sinon `null`.
 * @returns {Storage | null}
 */
function getSafeLocalStorage() {
  try {
    if (
      typeof window === "undefined" &&
      typeof process !== "undefined" &&
      Boolean(process.versions?.node)
    ) {
      const desc = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
      const hasStorageFileFlag =
        Array.isArray(process.execArgv) &&
        process.execArgv.some((arg) => arg.startsWith("--localstorage-file"));
      if (desc && typeof desc.get === "function" && !hasStorageFileFlag) {
        return null;
      }
    }
    const ls = globalThis?.localStorage;
    if (
      ls &&
      typeof ls.getItem === "function" &&
      typeof ls.setItem === "function"
    ) {
      return ls;
    }
  } catch {
    // Contexte restreint
  }
  return null;
}

/**
 * Génère un identifiant unique sûr.
 * @returns {string}
 */
function defaultIdGenerator() {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return globalThis.crypto.randomUUID();
  }
  return `wp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Valide un identifiant non vide et sans clé dangereuse.
 * @param {unknown} rawId
 * @param {string} label
 * @returns {string}
 */
function assertSafeKey(rawId, label) {
  if (typeof rawId !== "string" || rawId.trim().length === 0) {
    throw new Error(`${label} doit être une chaîne non vide.`);
  }
  const trimmed = rawId.trim();
  if (DANGEROUS_KEYS.has(trimmed)) {
    throw new Error(`${label} invalide.`);
  }
  return trimmed;
}

/**
 * Valide une date ISO `YYYY-MM-DD` optionnelle.
 * @param {unknown} value
 * @returns {string | null}
 */
function normalizeOptionalIsoDate(value) {
  if (value === null || value === undefined || value === "") {
    return null;
  }
  if (typeof value !== "string") {
    throw new Error("La date cible doit être au format ISO YYYY-MM-DD.");
  }
  const trimmed = value.trim();
  if (!ISO_DATE_RE.test(trimmed) || Number.isNaN(Date.parse(`${trimmed}T00:00:00Z`))) {
    throw new Error(`Date ISO invalide : "${trimmed}" (attendu YYYY-MM-DD).`);
  }
  return trimmed;
}

/**
 * Valide une clé de semaine ISO `YYYY-Www`.
 * @param {unknown} weekKey
 * @returns {string}
 */
export function assertIsoWeekKey(weekKey) {
  const key = assertSafeKey(weekKey, "La clé semaine ISO");
  if (!ISO_WEEK_RE.test(key)) {
    throw new Error(
      `Clé de semaine ISO invalide : "${key}" (attendu YYYY-Www, ex. 2026-W48).`
    );
  }
  return key;
}

/**
 * Normalise un tableau de chaînes uniques nettoyées.
 * @param {unknown} value
 * @returns {string[]}
 */
function normalizeStringArray(value) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  const out = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

/**
 * Normalise un objet objectif (`goals`).
 * @param {Record<string, unknown>} rawGoal
 * @param {string} nowIso
 * @param {() => string} idGenerator
 * @param {Record<string, unknown> | null} [existing=null]
 */
function normalizeGoalRecord(rawGoal, nowIso, idGenerator, existing = null) {
  const clean = sanitizePlainValue(rawGoal);
  if (!clean || typeof clean !== "object" || Array.isArray(clean)) {
    throw new Error("L'objectif doit être un objet.");
  }

  const title =
    typeof clean.title === "string" ? clean.title.trim() : "";
  if (!title) {
    throw new Error("L'objectif doit contenir un titre (`title`) non vide.");
  }

  const horizon =
    clean.horizon === undefined
      ? existing?.horizon ?? "medium"
      : String(clean.horizon).trim();
  if (!GOAL_HORIZONS.has(horizon)) {
    throw new Error(`Horizon d'objectif invalide : "${horizon}".`);
  }

  const category =
    clean.category === undefined
      ? existing?.category ?? "event"
      : String(clean.category).trim();
  if (!GOAL_CATEGORIES.has(category)) {
    throw new Error(`Catégorie d'objectif invalide : "${category}".`);
  }

  const priority =
    clean.priority === undefined
      ? existing?.priority ?? "B"
      : String(clean.priority).trim().toUpperCase();
  if (!GOAL_PRIORITIES.has(priority)) {
    throw new Error(`Priorité d'objectif invalide : "${priority}" (A, B ou C).`);
  }

  const status =
    clean.status === undefined
      ? existing?.status ?? "active"
      : String(clean.status).trim();
  if (!GOAL_STATUSES.has(status)) {
    throw new Error(`Statut d'objectif invalide : "${status}".`);
  }

  const id =
    clean.id !== undefined && clean.id !== ""
      ? assertSafeKey(clean.id, "L'identifiant d'objectif")
      : existing?.id ?? idGenerator();

  const targetDate =
    clean.targetDate === undefined
      ? existing?.targetDate ?? null
      : normalizeOptionalIsoDate(clean.targetDate);

  const metrics =
    clean.metrics && typeof clean.metrics === "object" && !Array.isArray(clean.metrics)
      ? clean.metrics
      : existing?.metrics ?? {};

  return {
    id,
    title,
    horizon,
    category,
    priority,
    status,
    targetDate,
    sport: typeof clean.sport === "string" ? clean.sport.trim() : existing?.sport ?? "",
    notes: typeof clean.notes === "string" ? clean.notes.trim() : existing?.notes ?? "",
    metrics,
    createdAt:
      typeof existing?.createdAt === "string"
        ? existing.createdAt
        : typeof clean.createdAt === "string" && clean.createdAt.trim()
          ? clean.createdAt.trim()
          : nowIso,
    updatedAt: nowIso,
  };
}

/**
 * Normalise un bloc mésocycle (`mesocycles`, 3 à 8 semaines).
 * @param {Record<string, unknown>} rawMeso
 * @param {string} nowIso
 * @param {() => string} idGenerator
 * @param {Record<string, unknown> | null} [existing=null]
 */
function normalizeMesocycleRecord(rawMeso, nowIso, idGenerator, existing = null) {
  const clean = sanitizePlainValue(rawMeso);
  if (!clean || typeof clean !== "object" || Array.isArray(clean)) {
    throw new Error("Le mésocycle doit être un objet.");
  }

  const name = typeof clean.name === "string" ? clean.name.trim() : "";
  if (!name) {
    throw new Error("Le mésocycle doit contenir un nom (`name`) non vide.");
  }

  const rawWeeks =
    clean.durationWeeks === undefined
      ? existing?.durationWeeks ?? 4
      : Number(clean.durationWeeks);
  if (!Number.isInteger(rawWeeks) || rawWeeks < 3 || rawWeeks > 8) {
    throw new Error(
      "La durée d'un mésocycle (`durationWeeks`) doit être un entier entre 3 et 8 semaines."
    );
  }

  const distributionModel =
    clean.distributionModel === undefined
      ? existing?.distributionModel ?? "polarized"
      : String(clean.distributionModel).trim();
  if (!MESOCYCLE_MODELS.has(distributionModel)) {
    throw new Error(
      `Modèle de distribution invalide : "${distributionModel}".`
    );
  }

  const status =
    clean.status === undefined
      ? existing?.status ?? "planned"
      : String(clean.status).trim();
  if (!MESOCYCLE_STATUSES.has(status)) {
    throw new Error(`Statut de mésocycle invalide : "${status}".`);
  }

  const id =
    clean.id !== undefined && clean.id !== ""
      ? assertSafeKey(clean.id, "L'identifiant de mésocycle")
      : existing?.id ?? idGenerator();

  const startDate =
    clean.startDate === undefined
      ? existing?.startDate ?? null
      : normalizeOptionalIsoDate(clean.startDate);

  const quotas =
    clean.quotas && typeof clean.quotas === "object" && !Array.isArray(clean.quotas)
      ? clean.quotas
      : existing?.quotas ?? {};

  const goalIds =
    clean.goalIds !== undefined
      ? normalizeStringArray(clean.goalIds)
      : existing?.goalIds ?? [];

  return {
    id,
    name,
    startDate,
    durationWeeks: rawWeeks,
    distributionModel,
    quotas,
    goalIds,
    status,
    notes: typeof clean.notes === "string" ? clean.notes.trim() : existing?.notes ?? "",
    createdAt:
      typeof existing?.createdAt === "string"
        ? existing.createdAt
        : typeof clean.createdAt === "string" && clean.createdAt.trim()
          ? clean.createdAt.trim()
          : nowIso,
    updatedAt: nowIso,
  };
}

/**
 * Normalise une journée de disponibilité.
 * @param {unknown} rawDay
 */
function normalizeAvailabilityDay(rawDay) {
  const day =
    rawDay && typeof rawDay === "object" && !Array.isArray(rawDay)
      ? /** @type {Record<string, unknown>} */ (rawDay)
      : {};
  const minutesNum = Number(day.availableMinutes ?? 0);
  const availableMinutes =
    Number.isFinite(minutesNum) && minutesNum >= 0
      ? Math.min(720, Math.round(minutesNum))
      : 0;
  const allowedSports = normalizeStringArray(day.allowedSports);
  const eqRaw =
    day.equipment && typeof day.equipment === "object" && !Array.isArray(day.equipment)
      ? /** @type {Record<string, unknown>} */ (day.equipment)
      : {};

  const rawCogSlot =
    typeof day.cognitiveLoadSlot === "string"
      ? day.cognitiveLoadSlot.trim()
      : "none";
  const cognitiveLoadSlot = COGNITIVE_LOAD_SLOTS.has(rawCogSlot)
    ? rawCogSlot
    : "none";

  const cogHoursNum = Number(day.cognitiveHours ?? 0);
  const cognitiveHours =
    Number.isFinite(cogHoursNum) && cogHoursNum >= 0
      ? Math.round(Math.min(14, cogHoursNum) * 10) / 10
      : 0;

  return {
    availableMinutes,
    allowedSports,
    equipment: {
      ht: Boolean(eqRaw.ht),
      kbox: Boolean(eqRaw.kbox),
      outdoor: eqRaw.outdoor === undefined ? true : Boolean(eqRaw.outdoor),
    },
    cognitiveLoadSlot,
    cognitiveHours,
  };
}

/**
 * Normalise un gabarit hebdomadaire de disponibilité (`availability_templates`).
 * @param {Record<string, unknown>} rawTemplate
 * @param {string} nowIso
 * @param {() => string} idGenerator
 * @param {Record<string, unknown> | null} [existing=null]
 */
function normalizeAvailabilityTemplateRecord(
  rawTemplate,
  nowIso,
  idGenerator,
  existing = null
) {
  const clean = sanitizePlainValue(rawTemplate);
  if (!clean || typeof clean !== "object" || Array.isArray(clean)) {
    throw new Error("Le gabarit de disponibilité doit être un objet.");
  }

  const id =
    clean.id !== undefined && clean.id !== ""
      ? assertSafeKey(clean.id, "L'identifiant du gabarit")
      : existing?.id ?? idGenerator();

  const name =
    typeof clean.name === "string" && clean.name.trim().length > 0
      ? clean.name.trim()
      : existing?.name ?? "Gabarit hebdomadaire";

  const rawDays =
    clean.days && typeof clean.days === "object" && !Array.isArray(clean.days)
      ? /** @type {Record<string, unknown>} */ (clean.days)
      : {};

  /** @type {Record<string, unknown>} */
  const normalizedInputDays = {};
  for (const [k, v] of Object.entries(rawDays)) {
    const mapped = DAY_KEY_ALIASES[k.trim().toLowerCase()];
    if (mapped) {
      normalizedInputDays[mapped] = v;
    }
  }

  /** @type {Record<string, ReturnType<typeof normalizeAvailabilityDay>>} */
  const days = {};
  for (const dayKey of DAY_KEYS) {
    const source =
      normalizedInputDays[dayKey] ?? existing?.days?.[dayKey] ?? undefined;
    days[dayKey] = normalizeAvailabilityDay(source);
  }

  return {
    id,
    name,
    isDefault:
      clean.isDefault !== undefined
        ? Boolean(clean.isDefault)
        : Boolean(existing?.isDefault),
    isUserCustomized:
      clean.isUserCustomized !== undefined
        ? Boolean(clean.isUserCustomized)
        : Boolean(existing?.isUserCustomized),
    days,
    createdAt:
      typeof existing?.createdAt === "string"
        ? existing.createdAt
        : typeof clean.createdAt === "string" && clean.createdAt.trim()
          ? clean.createdAt.trim()
          : nowIso,
    updatedAt: nowIso,
  };
}

/**
 * Normalise un brouillon hebdomadaire (`weekly_drafts`).
 * @param {Record<string, unknown>} rawDraft
 * @param {string} nowIso
 * @param {Record<string, unknown> | null} [existing=null]
 */
function normalizeWeeklyDraftRecord(rawDraft, nowIso, existing = null) {
  const clean = sanitizePlainValue(rawDraft);
  if (!clean || typeof clean !== "object" || Array.isArray(clean)) {
    throw new Error("Le brouillon hebdomadaire doit être un objet.");
  }

  const weekKey = assertIsoWeekKey(clean.weekKey ?? existing?.weekKey);

  const status =
    clean.status === undefined
      ? existing?.status ?? "draft"
      : String(clean.status).trim();
  if (!DRAFT_STATUSES.has(status)) {
    throw new Error(
      `Statut de brouillon invalide : "${status}" (draft, synced ou modified).`
    );
  }

  const sessions = Array.isArray(clean.sessions)
    ? clean.sessions
    : Array.isArray(existing?.sessions)
      ? existing.sessions
      : [];

  const pushHistory = Array.isArray(clean.pushHistory)
    ? clean.pushHistory
    : Array.isArray(existing?.pushHistory)
      ? existing.pushHistory
      : [];

  return {
    weekKey,
    status,
    mesocycleId:
      typeof clean.mesocycleId === "string"
        ? clean.mesocycleId.trim()
        : existing?.mesocycleId ?? "",
    modelType:
      typeof clean.modelType === "string" && clean.modelType.trim()
        ? clean.modelType.trim()
        : existing?.modelType ?? "POLARIZED",
    distributionMode:
      typeof clean.distributionMode === "string" && clean.distributionMode.trim()
        ? clean.distributionMode.trim()
        : existing?.distributionMode ?? "TIZ",
    sessions,
    summary:
      clean.summary && typeof clean.summary === "object" && !Array.isArray(clean.summary)
        ? clean.summary
        : existing?.summary ?? {},
    constraintAudit:
      clean.constraintAudit &&
      typeof clean.constraintAudit === "object" &&
      !Array.isArray(clean.constraintAudit)
        ? clean.constraintAudit
        : existing?.constraintAudit ?? null,
    decisionLog: Array.isArray(clean.decisionLog)
      ? clean.decisionLog
      : Array.isArray(existing?.decisionLog)
        ? existing.decisionLog
        : [],
    pushHistory,
    createdAt:
      typeof existing?.createdAt === "string"
        ? existing.createdAt
        : typeof clean.createdAt === "string" && clean.createdAt.trim()
          ? clean.createdAt.trim()
          : nowIso,
    updatedAt: nowIso,
  };
}

/**
 * Normalise un snapshot (`snapshots`).
 * @param {Record<string, unknown>} rawSnapshot
 * @param {string} nowIso
 */
function normalizeSnapshotRecord(rawSnapshot, nowIso) {
  const clean = sanitizePlainValue(rawSnapshot);
  if (!clean || typeof clean !== "object" || Array.isArray(clean)) {
    throw new Error("Le snapshot doit être un objet.");
  }

  const snapshotKey = assertSafeKey(
    clean.snapshotKey,
    "La clé de snapshot (`snapshotKey`)"
  );

  if (!clean.data || typeof clean.data !== "object" || Array.isArray(clean.data)) {
    throw new Error("Le champ `data` du snapshot doit être un objet JSON non nul.");
  }

  const source =
    typeof clean.source === "string" && clean.source.trim()
      ? clean.source.trim()
      : "manual";

  const updatedAt =
    typeof clean.updatedAt === "string" && clean.updatedAt.trim()
      ? clean.updatedAt.trim()
      : nowIso;

  return {
    snapshotKey,
    source,
    updatedAt,
    data: clean.data,
  };
}

/**
 * Normalise un cadre d'entraînement versionné (`training_blueprints`).
 * @param {Record<string, unknown>} rawBlueprint
 * @param {string} nowIso
 * @param {() => string} idGenerator
 * @param {Record<string, unknown> | null} [existing=null]
 * @param {{ createNewVersion?: boolean, nextVersionNumber?: number }} [options={}]
 */
function normalizeTrainingBlueprintRecord(
  rawBlueprint,
  nowIso,
  idGenerator,
  existing = null,
  { createNewVersion = true, nextVersionNumber = 1 } = {}
) {
  const clean = sanitizePlainValue(rawBlueprint);
  if (!clean || typeof clean !== "object" || Array.isArray(clean)) {
    throw new Error("Le cadre d'entraînement (blueprint) doit être un objet.");
  }

  let id;
  if (createNewVersion) {
    const requestedId =
      typeof clean.id === "string" && clean.id.trim() ? clean.id.trim() : "";
    id =
      requestedId && !existing
        ? assertSafeKey(requestedId, "L'identifiant de blueprint (`id`)")
        : assertSafeKey(
            `bp_${idGenerator()}`,
            "L'identifiant de blueprint (`id`)"
          );
  } else {
    id =
      clean.id !== undefined && clean.id !== ""
        ? assertSafeKey(clean.id, "L'identifiant de blueprint (`id`)")
        : existing?.id ?? `bp_${idGenerator()}`;
  }

  const versionNumber = createNewVersion
    ? Math.max(1, Math.round(Number(nextVersionNumber) || 1))
    : Math.max(
        1,
        Math.round(Number(clean.versionNumber ?? existing?.versionNumber ?? 1) || 1)
      );

  const requestedStatus = createNewVersion
    ? "active"
    : clean.status !== undefined
      ? String(clean.status).trim()
      : existing?.status ?? "active";
  if (!BLUEPRINT_STATUSES.has(requestedStatus)) {
    throw new Error(`Statut de blueprint invalide : "${requestedStatus}".`);
  }

  const createdAt = createNewVersion
    ? nowIso
    : typeof existing?.createdAt === "string"
      ? existing.createdAt
      : typeof clean.createdAt === "string" && clean.createdAt.trim()
        ? clean.createdAt.trim()
        : nowIso;

  return {
    ...existing,
    ...clean,
    id,
    versionNumber,
    status: requestedStatus,
    previousVersionId: createNewVersion
      ? existing?.id ??
        (typeof clean.previousVersionId === "string" && clean.previousVersionId.trim()
          ? clean.previousVersionId.trim()
          : null)
      : clean.previousVersionId ?? existing?.previousVersionId ?? null,
    createdAt,
    updatedAt: nowIso,
  };
}

/**
 * Trie les objectifs par échéance croissante (sans date en fin), puis priorité A/B/C.
 * @param {Array<Record<string, any>>} goals
 */
function sortGoals(goals) {
  return [...goals].sort((a, b) => {
    const da = a.targetDate ? Date.parse(`${a.targetDate}T00:00:00Z`) : Infinity;
    const db = b.targetDate ? Date.parse(`${b.targetDate}T00:00:00Z`) : Infinity;
    if (da !== db) return da - db;
    const pa = PRIORITY_RANK[a.priority] ?? 99;
    const pb = PRIORITY_RANK[b.priority] ?? 99;
    if (pa !== pb) return pa - pb;
    const ca = Date.parse(a.createdAt ?? "") || 0;
    const cb = Date.parse(b.createdAt ?? "") || 0;
    if (ca !== cb) return ca - cb;
    return String(a.id ?? "").localeCompare(String(b.id ?? ""));
  });
}

function computeQuantile(sortedValues, q) {
  if (!sortedValues.length) return 0;
  if (sortedValues.length === 1) return sortedValues[0];
  const pos = (sortedValues.length - 1) * q;
  const base = Math.floor(pos);
  const rest = pos - base;
  const next = sortedValues[base + 1] ?? sortedValues[base];
  return sortedValues[base] + rest * (next - sortedValues[base]);
}

function getIsoWeekKeyFromYmd(ymd) {
  const d = new Date(`${ymd}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return ymd;
  const dayNum = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((d - yearStart) / 86400000 + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(weekNo).padStart(2, "0")}`;
}

/**
 * Calcule l'empreinte hebdomadaire réelle d'un athlète à partir de ses activités
 * Intervals.icu sur les `lookbackWeeks` dernières semaines.
 * @param {Array<Record<string, any>>} activities
 * @param {object} [options]
 * @param {number} [options.lookbackWeeks=8]
 * @param {string} [options.nowIso]
 */
export function computeAthleteWeeklyFootprint(
  activities,
  { lookbackWeeks = 8, nowIso = new Date().toISOString().slice(0, 10) } = {}
) {
  const effectiveLookback = Math.max(1, Math.round(Number(lookbackWeeks) || 8));
  const endYmd = ISO_DATE_RE.test(String(nowIso).slice(0, 10))
    ? String(nowIso).slice(0, 10)
    : new Date().toISOString().slice(0, 10);
  const endMs = Date.parse(`${endYmd}T23:59:59Z`);
  const startDate = new Date(`${endYmd}T00:00:00Z`);
  startDate.setUTCDate(startDate.getUTCDate() - effectiveLookback * 7 + 1);
  const startYmd = startDate.toISOString().slice(0, 10);

  /** @type {Array<{ date: string, dayKey: string, weekKey: string, type: string, minutes: number, tss: number }>} */
  const validSessions = [];
  for (const act of Array.isArray(activities) ? activities : []) {
    if (!act || typeof act !== "object") continue;
    const movingSec = Number(act.moving_time ?? act.elapsed_time ?? 0);
    if (!Number.isFinite(movingSec) || movingSec <= 0) continue;
    const datePart = String(act.start_date_local ?? act.start_date ?? "").slice(0, 10);
    if (!ISO_DATE_RE.test(datePart)) continue;
    const dMs = Date.parse(`${datePart}T12:00:00Z`);
    if (!Number.isFinite(dMs) || dMs > endMs || datePart < startYmd) continue;

    const utcDay = new Date(`${datePart}T00:00:00Z`).getUTCDay();
    const dayIdx = utcDay === 0 ? 6 : utcDay - 1;
    const sport =
      typeof act.type === "string" && act.type.trim() ? act.type.trim() : "Workout";
    const tss = Math.max(0, Number(act.icu_training_load) || 0);
    validSessions.push({
      date: datePart,
      dayKey: DAY_KEYS[dayIdx],
      weekKey: getIsoWeekKeyFromYmd(datePart),
      type: sport,
      minutes: movingSec / 60,
      tss,
    });
  }

  const activeWeeks = new Set(validSessions.map((s) => s.weekKey));
  const activeWeeksCount = activeWeeks.size;
  const divisorWeeks = activeWeeksCount > 0 ? activeWeeksCount : effectiveLookback;

  let totalMinutes = 0;
  let totalTss = 0;
  /** @type {Record<string, number>} */
  const sportMinutes = {};
  /** @type {Record<string, Array<{ date: string, type: string, minutes: number, tss: number }>>} */
  const sessionsByDayKey = Object.fromEntries(DAY_KEYS.map((k) => [k, []]));
  /** @type {Record<string, number[]>} */
  const weeklyLongest = new Map();
  const midweekMinutes = [];

  for (const s of validSessions) {
    totalMinutes += s.minutes;
    totalTss += s.tss;
    sportMinutes[s.type] = (sportMinutes[s.type] ?? 0) + s.minutes;
    sessionsByDayKey[s.dayKey].push(s);

    const prevMax = weeklyLongest.get(s.weekKey) ?? 0;
    if (s.minutes > prevMax) weeklyLongest.set(s.weekKey, s.minutes);
    if (s.dayKey !== "sat" && s.dayKey !== "sun") {
      midweekMinutes.push(s.minutes);
    }
  }

  /** @type {Record<string, number>} */
  const sportsShare = {};
  if (totalMinutes > 0) {
    for (const [sport, mins] of Object.entries(sportMinutes).sort(
      (a, b) => b[1] - a[1]
    )) {
      sportsShare[sport] = Math.round((mins / totalMinutes) * 1000) / 1000;
    }
  }

  /** @type {Record<string, any>} */
  const byDayOfWeek = {};
  for (const dayKey of DAY_KEYS) {
    const daySessions = sessionsByDayKey[dayKey];
    /** @type {Map<string, { minutes: number, tss: number }>} */
    const perDateTotals = new Map();
    /** @type {Record<string, number>} */
    const daySportMins = {};

    for (const s of daySessions) {
      const prev = perDateTotals.get(s.date) ?? { minutes: 0, tss: 0 };
      perDateTotals.set(s.date, {
        minutes: prev.minutes + s.minutes,
        tss: prev.tss + s.tss,
      });
      daySportMins[s.type] = (daySportMins[s.type] ?? 0) + s.minutes;
    }

    const dayTotalsMin = Array.from(perDateTotals.values())
      .map((v) => v.minutes)
      .sort((a, b) => a - b);
    const dayTotalsTss = Array.from(perDateTotals.values())
      .map((v) => v.tss)
      .sort((a, b) => a - b);

    const allowedSports = Object.entries(daySportMins)
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([sp]) => sp);

    byDayOfWeek[dayKey] = {
      typicalMinutes: Math.round(computeQuantile(dayTotalsMin, 0.5)),
      p80Minutes: Math.round(computeQuantile(dayTotalsMin, 0.8)),
      typicalTss: Math.round(computeQuantile(dayTotalsTss, 0.5)),
      dominantSport: allowedSports[0] ?? null,
      allowedSports,
      sessionsPerWeek:
        Math.round((daySessions.length / divisorWeeks) * 100) / 100,
    };
  }

  const sortedLongest = Array.from(weeklyLongest.values()).sort((a, b) => a - b);
  const sortedMidweek = [...midweekMinutes].sort((a, b) => a - b);

  return {
    lookbackWeeks: effectiveLookback,
    activeWeeksCount,
    totalActivitiesAnalyzed: validSessions.length,
    weeklyHoursAvg: Math.round((totalMinutes / 60 / divisorWeeks) * 100) / 100,
    weeklyMinutesAvg: Math.round(totalMinutes / divisorWeeks),
    weeklyTssAvg: Math.round((totalTss / divisorWeeks) * 10) / 10,
    weeklySessionsAvg:
      Math.round((validSessions.length / divisorWeeks) * 100) / 100,
    typicalLongSessionMin: Math.round(computeQuantile(sortedLongest, 0.5)),
    typicalMidweekSessionMin: Math.round(computeQuantile(sortedMidweek, 0.5)),
    sportsShare,
    byDayOfWeek,
  };
}

/**
 * Construit un gabarit de disponibilités Lun–Dim calé sur l'empreinte réelle de l'athlète.
 * @param {ReturnType<typeof computeAthleteWeeklyFootprint>} footprint
 * @param {Record<string, any> | null} [currentTemplate=null]
 */
export function buildAvailabilityFromFootprint(
  footprint,
  currentTemplateOrOpts = null
) {
  const currentTemplate =
    currentTemplateOrOpts &&
    typeof currentTemplateOrOpts === "object" &&
    "baseAvailability" in currentTemplateOrOpts
      ? currentTemplateOrOpts.baseAvailability
      : currentTemplateOrOpts;
  /** @type {Record<string, any>} */
  const days = {};
  const byDay = footprint?.byDayOfWeek ?? {};

  for (const dayKey of DAY_KEYS) {
    const stats = byDay[dayKey] ?? {};
    const existingDay = currentTemplate?.days?.[dayKey] ?? {};
    const rawTarget = Math.max(
      Number(stats.typicalMinutes) || 0,
      Number(stats.p80Minutes) || 0
    );
    const availableMinutes =
      rawTarget > 0
        ? Math.min(600, Math.max(30, Math.round(rawTarget / 5) * 5))
        : Number(existingDay.availableMinutes) || 0;

    const allowedSports =
      Array.isArray(stats.allowedSports) && stats.allowedSports.length > 0
        ? [...stats.allowedSports]
        : Array.isArray(existingDay.allowedSports) &&
            existingDay.allowedSports.length > 0
          ? [...existingDay.allowedSports]
          : ["Ride"];

    const existingEq = existingDay.equipment ?? {};
    days[dayKey] = {
      availableMinutes,
      allowedSports,
      equipment: {
        ht: existingEq.ht === undefined ? true : Boolean(existingEq.ht),
        kbox:
          existingEq.kbox !== undefined
            ? Boolean(existingEq.kbox)
            : allowedSports.includes("WeightTraining"),
        outdoor:
          existingEq.outdoor === undefined ? true : Boolean(existingEq.outdoor),
      },
      cognitiveLoadSlot:
        typeof existingDay.cognitiveLoadSlot === "string" &&
        COGNITIVE_LOAD_SLOTS.has(existingDay.cognitiveLoadSlot)
          ? existingDay.cognitiveLoadSlot
          : "none",
      cognitiveHours: Number.isFinite(Number(existingDay.cognitiveHours))
        ? Math.max(0, Math.min(14, Number(existingDay.cognitiveHours)))
        : 0,
    };
  }

  return {
    id: currentTemplate?.id ?? "default",
    name:
      currentTemplate?.name ??
      "Gabarit calibré sur historique Intervals.icu",
    isDefault: true,
    days,
  };
}

/**
 * Estime les niveaux initiaux de progression [3.0..8.5] pour les 5 filières
 * d'après les 6 dernières semaines d'activités réelles Intervals.icu.
 * @param {Array<Record<string, any>>} activities
 * @param {Record<string, any>} [athleteProfile={}]
 * @param {{ nowIso?: string }} [options={}]
 * @returns {Record<"sv1_durability" | "tempo_sst" | "sv2_tte" | "vo2max" | "anaerobic_sprint", number>}
 */
export function inferInitialProgressionLevelsFromActivities(
  activities = [],
  athleteProfile = {},
  { nowIso = new Date().toISOString().slice(0, 10) } = {}
) {
  const clampLvl = (val) => Math.round(Math.min(8.5, Math.max(3.0, val)) * 10) / 10;
  const endYmd = ISO_DATE_RE.test(String(nowIso).slice(0, 10))
    ? String(nowIso).slice(0, 10)
    : new Date().toISOString().slice(0, 10);
  const startDate = new Date(`${endYmd}T00:00:00Z`);
  startDate.setUTCDate(startDate.getUTCDate() - 41);
  const startYmd = startDate.toISOString().slice(0, 10);

  const ftpW = Math.max(120, Number(athleteProfile?.ftpW) || 280);
  const recent = (Array.isArray(activities) ? activities : []).filter((act) => {
    if (!act || typeof act !== "object") return false;
    const moving = Number(act.moving_time ?? act.elapsed_time ?? 0);
    if (!Number.isFinite(moving) || moving <= 0) return false;
    const d = String(act.start_date_local ?? act.start_date ?? "").slice(0, 10);
    return !d || (d >= startYmd && d <= endYmd);
  });

  if (recent.length === 0) {
    return {
      sv1_durability: 4.5,
      tempo_sst: 4.5,
      sv2_tte: 4.5,
      vo2max: 4.0,
      anaerobic_sprint: 4.0,
    };
  }

  let totalHours = 0;
  let maxRideMin = 0;
  let tempoScore = 0;
  let sv2Score = 0;
  let vo2Score = 0;
  let sprintKboxScore = 0;

  for (const act of recent) {
    const mins = (Number(act.moving_time ?? act.elapsed_time ?? 0) || 0) / 60;
    const tss = Math.max(0, Number(act.icu_training_load) || 0);
    const name = String(act.name ?? "").toLowerCase();
    const type = String(act.type ?? "");
    totalHours += mins / 60;
    if (mins > maxRideMin && type !== "WeightTraining") maxRideMin = mins;

    const rawIf =
      Number(act.icu_intensity) > 2
        ? Number(act.icu_intensity) / 100
        : Number(act.icu_intensity) > 0
          ? Number(act.icu_intensity)
          : Number(act.average_watts) > 0
            ? Number(act.average_watts) / ftpW
            : mins > 0 && tss > 0
              ? Math.sqrt(tss / ((mins / 60) * 100))
              : 0.65;

    if ((rawIf >= 0.76 && rawIf < 0.89) || /tempo|sweet\s*spot|sst/.test(name)) {
      tempoScore += Math.min(2.0, mins / 60);
    }
    if ((rawIf >= 0.89 && rawIf <= 1.02) || /sv2|seuil|threshold|ftp|clm/.test(name)) {
      sv2Score += Math.min(2.2, mins / 45);
    }
    if (rawIf > 1.02 || /vo2|pma|tabata|30\/15|30-15/.test(name)) {
      vo2Score += 1.0;
    }
    if (
      type === "WeightTraining" ||
      Number(act.EccentricStrainIndex) > 0 ||
      /sprint|neuro|kbox|anaero|pic/.test(name)
    ) {
      sprintKboxScore += 1.0;
    }
  }

  const weeklyHours = totalHours / 6;
  const sv1Level = clampLvl(
    3.2 + Math.min(3.5, weeklyHours * 0.16) + (maxRideMin >= 240 ? 1.4 : maxRideMin >= 150 ? 0.8 : 0.2)
  );
  const tempoLevel = clampLvl(3.4 + Math.min(4.2, tempoScore * 0.45 + weeklyHours * 0.06));
  const sv2Level = clampLvl(3.3 + Math.min(4.4, sv2Score * 0.55 + weeklyHours * 0.04));
  const vo2Level = clampLvl(3.2 + Math.min(4.5, vo2Score * 0.75));
  const sprintLevel = clampLvl(3.2 + Math.min(4.5, sprintKboxScore * 0.7));

  return {
    sv1_durability: sv1Level,
    tempo_sst: tempoLevel,
    sv2_tte: sv2Level,
    vo2max: vo2Level,
    anaerobic_sprint: sprintLevel,
  };
}

/**
 * Crée une instance de stockage WebPlanner (IndexedDB + repli `localStorage` + repli `Map`).
 * @param {object} [config]
 * @param {string} [config.dbName="webplanner_db_v1"]
 * @param {number} [config.dbVersion=2]
 * @param {string} [config.fallbackStorageKey="WEBPLANNER_DB_FALLBACK_V1"]
 * @param {() => Date} [config.now]
 * @param {() => string} [config.idGenerator]
 */
export function createPlannerStorage({
  dbName = DB_NAME,
  dbVersion = DB_VERSION,
  fallbackStorageKey = FALLBACK_STORAGE_KEY,
  now = () => new Date(),
  idGenerator = defaultIdGenerator,
} = {}) {
  const effectiveDbName =
    typeof dbName === "string" && dbName.trim() ? dbName.trim() : DB_NAME;
  const effectiveDbVersion =
    Number.isInteger(dbVersion) && dbVersion > 0 ? dbVersion : DB_VERSION;
  const effectiveFallbackKey =
    typeof fallbackStorageKey === "string" && fallbackStorageKey.trim()
      ? fallbackStorageKey.trim()
      : FALLBACK_STORAGE_KEY;

  /** @type {Record<string, Map<string, Record<string, unknown>>>} */
  const memoryStores = Object.fromEntries(
    STORE_NAMES.map((name) => [name, new Map()])
  );

  function nowIso() {
    const d = now();
    return d instanceof Date && !Number.isNaN(d.getTime())
      ? d.toISOString()
      : new Date().toISOString();
  }

  /**
   * Ouvre la base IndexedDB et crée les 5 ObjectStores si absents.
   * @returns {Promise<IDBDatabase>}
   */
  function openDb() {
    return new Promise((resolve, reject) => {
      const idb = getIndexedDb();
      if (!idb) {
        reject(new Error("IndexedDB indisponible"));
        return;
      }

      let request;
      try {
        request = idb.open(effectiveDbName, effectiveDbVersion);
      } catch (err) {
        reject(err);
        return;
      }

      request.onupgradeneeded = (event) => {
        const db = event.target.result;
        for (const [storeName, cfg] of Object.entries(STORE_CONFIGS)) {
          if (!db.objectStoreNames.contains(storeName)) {
            db.createObjectStore(storeName, { keyPath: cfg.keyPath });
          }
        }
      };

      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => db.close();
        resolve(db);
      };

      request.onerror = () =>
        reject(request.error || new Error("Échec d'ouverture IndexedDB"));
      request.onblocked = () =>
        reject(new Error("Ouverture IndexedDB bloquée"));
    });
  }

  /**
   * Lit l'instantané JSON du repli `localStorage` ou `Map` mémoire.
   * @returns {Record<string, Array<Record<string, unknown>>>}
   */
  function readFallbackDb() {
    const ls = getSafeLocalStorage();
    if (ls) {
      try {
        const raw = ls.getItem(effectiveFallbackKey);
        if (raw) {
          const parsed = sanitizePlainValue(JSON.parse(raw));
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            /** @type {Record<string, Array<Record<string, unknown>>>} */
            const out = {};
            for (const storeName of STORE_NAMES) {
              out[storeName] = Array.isArray(parsed[storeName])
                ? parsed[storeName]
                : [];
            }
            return out;
          }
        }
      } catch {
        // Repli mémoire si localStorage corrompu
      }
    }

    /** @type {Record<string, Array<Record<string, unknown>>>} */
    const memOut = {};
    for (const storeName of STORE_NAMES) {
      memOut[storeName] = Array.from(memoryStores[storeName].values());
    }
    return memOut;
  }

  /**
   * Persiste l'instantané JSON du repli `localStorage` ou `Map` mémoire.
   * @param {Record<string, Array<Record<string, unknown>>>} snapshot
   */
  function writeFallbackDb(snapshot) {
    const ls = getSafeLocalStorage();
    if (ls) {
      try {
        ls.setItem(effectiveFallbackKey, JSON.stringify(snapshot));
        return;
      } catch {
        // Quota dépassé : bascule sur Map mémoire
      }
    }
    for (const storeName of STORE_NAMES) {
      const keyPath = STORE_CONFIGS[storeName].keyPath;
      const map = memoryStores[storeName];
      map.clear();
      for (const item of snapshot[storeName] ?? []) {
        if (item && typeof item[keyPath] === "string") {
          map.set(item[keyPath], item);
        }
      }
    }
  }

  /**
   * Exécute une opération sur IndexedDB avec repli automatique localStorage/Map.
   * @template T
   * @param {(db: IDBDatabase) => Promise<T>} idbOp
   * @param {() => T} fallbackOp
   * @returns {Promise<T>}
   */
  async function withDb(idbOp, fallbackOp) {
    if (!getIndexedDb()) {
      return fallbackOp();
    }
    let db;
    try {
      db = await openDb();
      return await idbOp(db);
    } catch {
      return fallbackOp();
    } finally {
      if (db) {
        try {
          db.close();
        } catch {
          // Ignoré
        }
      }
    }
  }

  /**
   * Opérations génériques factorisées par store.
   * @param {keyof typeof STORE_CONFIGS} storeName
   */
  function storeOps(storeName) {
    const keyPath = STORE_CONFIGS[storeName].keyPath;

    async function put(record) {
      const cleanRecord = sanitizePlainValue(record);
      return withDb(
        (db) =>
          new Promise((resolve, reject) => {
            const tx = db.transaction(storeName, "readwrite");
            tx.objectStore(storeName).put(cleanRecord);
            tx.oncomplete = () => resolve(sanitizePlainValue(cleanRecord));
            tx.onerror = () =>
              reject(tx.error || new Error(`Erreur écriture ${storeName}`));
          }),
        () => {
          const dbData = readFallbackDb();
          const keyVal = cleanRecord[keyPath];
          const filtered = dbData[storeName].filter(
            (item) => item[keyPath] !== keyVal
          );
          filtered.push(cleanRecord);
          dbData[storeName] = filtered;
          writeFallbackDb(dbData);
          return sanitizePlainValue(cleanRecord);
        }
      );
    }

    async function get(key) {
      const safeKey = assertSafeKey(key, `La clé de ${storeName}`);
      return withDb(
        (db) =>
          new Promise((resolve, reject) => {
            const tx = db.transaction(storeName, "readonly");
            const req = tx.objectStore(storeName).get(safeKey);
            req.onsuccess = () =>
              resolve(req.result ? sanitizePlainValue(req.result) : null);
            req.onerror = () =>
              reject(req.error || new Error(`Erreur lecture ${storeName}`));
          }),
        () => {
          const found = readFallbackDb()[storeName].find(
            (item) => item[keyPath] === safeKey
          );
          return found ? sanitizePlainValue(found) : null;
        }
      );
    }

    async function getAll() {
      return withDb(
        (db) =>
          new Promise((resolve, reject) => {
            const tx = db.transaction(storeName, "readonly");
            const req = tx.objectStore(storeName).getAll();
            req.onsuccess = () =>
              resolve(
                Array.isArray(req.result)
                  ? req.result.map((item) => sanitizePlainValue(item))
                  : []
              );
            req.onerror = () =>
              reject(req.error || new Error(`Erreur listage ${storeName}`));
          }),
        () => readFallbackDb()[storeName].map((item) => sanitizePlainValue(item))
      );
    }

    async function remove(key) {
      if (typeof key !== "string" || key.trim().length === 0) {
        return false;
      }
      const safeKey = key.trim();
      if (DANGEROUS_KEYS.has(safeKey)) return false;

      return withDb(
        (db) =>
          new Promise((resolve, reject) => {
            const tx = db.transaction(storeName, "readwrite");
            const store = tx.objectStore(storeName);
            const getReq = store.get(safeKey);
            let existed = false;
            getReq.onsuccess = () => {
              existed = Boolean(getReq.result);
              store.delete(safeKey);
            };
            tx.oncomplete = () => resolve(existed);
            tx.onerror = () =>
              reject(tx.error || new Error(`Erreur suppression ${storeName}`));
          }),
        () => {
          const dbData = readFallbackDb();
          const before = dbData[storeName].length;
          dbData[storeName] = dbData[storeName].filter(
            (item) => item[keyPath] !== safeKey
          );
          writeFallbackDb(dbData);
          return dbData[storeName].length !== before;
        }
      );
    }

    async function clear() {
      await withDb(
        (db) =>
          new Promise((resolve, reject) => {
            const tx = db.transaction(storeName, "readwrite");
            tx.objectStore(storeName).clear();
            tx.oncomplete = () => resolve();
            tx.onerror = () =>
              reject(tx.error || new Error(`Erreur vidage ${storeName}`));
          }),
        () => {
          const dbData = readFallbackDb();
          dbData[storeName] = [];
          writeFallbackDb(dbData);
        }
      );
    }

    async function putMany(records) {
      const list = (Array.isArray(records) ? records : []).map((r) =>
        sanitizePlainValue(r)
      );
      if (list.length === 0) return { upsertedCount: 0 };

      return withDb(
        (db) =>
          new Promise((resolve, reject) => {
            const tx = db.transaction(storeName, "readwrite");
            const store = tx.objectStore(storeName);
            for (const rec of list) {
              store.put(rec);
            }
            tx.oncomplete = () => resolve({ upsertedCount: list.length });
            tx.onerror = () =>
              reject(tx.error || new Error(`Erreur écriture lot ${storeName}`));
          }),
        () => {
          const dbData = readFallbackDb();
          const byKey = new Map();
          for (const existing of dbData[storeName]) {
            if (existing && typeof existing[keyPath] === "string") {
              byKey.set(existing[keyPath], existing);
            }
          }
          for (const rec of list) {
            if (rec && typeof rec[keyPath] === "string") {
              byKey.set(rec[keyPath], rec);
            }
          }
          dbData[storeName] = Array.from(byKey.values());
          writeFallbackDb(dbData);
          return { upsertedCount: list.length };
        }
      );
    }

    return { put, putMany, get, getAll, remove, clear };
  }

  const goalsStore = storeOps("goals");
  const mesocyclesStore = storeOps("mesocycles");
  const availabilityStore = storeOps("availability_templates");
  const draftsStore = storeOps("weekly_drafts");
  const snapshotsStore = storeOps("snapshots");
  const activitiesStore = storeOps("intervals_activities");
  const wellnessStore = storeOps("intervals_wellness");
  const syncMetaStore = storeOps("intervals_sync_meta");
  const blueprintsStore = storeOps("training_blueprints");
  const progressionStore = storeOps("progression_levels");

  // --- GOALS ---
  async function saveGoal(goalInput) {
    const existing =
      goalInput && typeof goalInput.id === "string" && goalInput.id.trim()
        ? await goalsStore.get(goalInput.id.trim())
        : null;
    const record = normalizeGoalRecord(goalInput, nowIso(), idGenerator, existing);
    return goalsStore.put(record);
  }

  async function getGoal(id) {
    return goalsStore.get(id);
  }

  async function listGoals({ horizon, category, status } = {}) {
    const all = await goalsStore.getAll();
    const filtered = all.filter((g) => {
      if (horizon && g.horizon !== horizon) return false;
      if (category && g.category !== category) return false;
      if (status && g.status !== status) return false;
      return true;
    });
    return sortGoals(filtered);
  }

  async function deleteGoal(id) {
    return goalsStore.remove(id);
  }

  // --- MESOCYCLES ---
  async function saveMesocycle(mesocycleInput) {
    const existing =
      mesocycleInput &&
      typeof mesocycleInput.id === "string" &&
      mesocycleInput.id.trim()
        ? await mesocyclesStore.get(mesocycleInput.id.trim())
        : null;
    const record = normalizeMesocycleRecord(
      mesocycleInput,
      nowIso(),
      idGenerator,
      existing
    );
    return mesocyclesStore.put(record);
  }

  async function getMesocycle(id) {
    return mesocyclesStore.get(id);
  }

  async function listMesocycles({ status } = {}) {
    const all = await mesocyclesStore.getAll();
    const filtered = status ? all.filter((m) => m.status === status) : all;
    return [...filtered].sort((a, b) => {
      const da = a.startDate ? Date.parse(`${a.startDate}T00:00:00Z`) : Infinity;
      const db = b.startDate ? Date.parse(`${b.startDate}T00:00:00Z`) : Infinity;
      if (da !== db) return da - db;
      return String(a.id ?? "").localeCompare(String(b.id ?? ""));
    });
  }

  async function deleteMesocycle(id) {
    return mesocyclesStore.remove(id);
  }

  // --- AVAILABILITY TEMPLATES ---
  async function saveAvailabilityTemplate(templateInput) {
    const existing =
      templateInput &&
      typeof templateInput.id === "string" &&
      templateInput.id.trim()
        ? await availabilityStore.get(templateInput.id.trim())
        : null;
    const record = normalizeAvailabilityTemplateRecord(
      templateInput,
      nowIso(),
      idGenerator,
      existing
    );
    return availabilityStore.put(record);
  }

  async function getAvailabilityTemplate(id) {
    return availabilityStore.get(id);
  }

  async function listAvailabilityTemplates() {
    const all = await availabilityStore.getAll();
    return [...all].sort((a, b) => {
      if (Boolean(a.isDefault) !== Boolean(b.isDefault)) {
        return a.isDefault ? -1 : 1;
      }
      return String(a.name ?? "").localeCompare(String(b.name ?? ""));
    });
  }

  async function deleteAvailabilityTemplate(id) {
    return availabilityStore.remove(id);
  }

  // --- WEEKLY DRAFTS ---
  async function saveWeeklyDraft(draftInput) {
    const rawKey = draftInput?.weekKey;
    const weekKey = assertIsoWeekKey(rawKey);
    const existing = await draftsStore.get(weekKey);
    const record = normalizeWeeklyDraftRecord(
      { ...draftInput, weekKey },
      nowIso(),
      existing
    );
    return draftsStore.put(record);
  }

  async function getWeeklyDraft(weekKey) {
    return draftsStore.get(assertIsoWeekKey(weekKey));
  }

  async function listWeeklyDrafts({ status } = {}) {
    const all = await draftsStore.getAll();
    const filtered = status ? all.filter((d) => d.status === status) : all;
    return [...filtered].sort((a, b) =>
      String(a.weekKey ?? "").localeCompare(String(b.weekKey ?? ""))
    );
  }

  async function deleteWeeklyDraft(weekKey) {
    return draftsStore.remove(assertIsoWeekKey(weekKey));
  }

  /**
   * Enregistre un événement de push (Intervals.icu ou Drive) dans l'historique d'un brouillon.
   * @param {string} weekKey
   * @param {{ target?: string, ok?: boolean, note?: string, externalIds?: string[] }} pushEvent
   */
  async function recordWeeklyDraftPush(weekKey, pushEvent = {}) {
    const validWeekKey = assertIsoWeekKey(weekKey);
    const existing = await draftsStore.get(validWeekKey);
    if (!existing) {
      throw new Error(`Brouillon hebdomadaire introuvable : "${validWeekKey}".`);
    }

    const cleanEvent = sanitizePlainValue(pushEvent);
    const ok = cleanEvent.ok !== false;
    const entry = {
      pushedAt: nowIso(),
      target:
        typeof cleanEvent.target === "string" && cleanEvent.target.trim()
          ? cleanEvent.target.trim()
          : "intervals",
      status: ok ? "ok" : "error",
      externalIds: normalizeStringArray(cleanEvent.externalIds),
      note: typeof cleanEvent.note === "string" ? cleanEvent.note.trim() : "",
    };

    const nextHistory = [...(existing.pushHistory ?? []), entry];
    return saveWeeklyDraft({
      ...existing,
      status: ok ? "synced" : existing.status,
      pushHistory: nextHistory,
    });
  }

  // --- SNAPSHOTS ---
  async function saveSnapshot(snapshotInput) {
    const record = normalizeSnapshotRecord(snapshotInput, nowIso());
    return snapshotsStore.put(record);
  }

  async function getSnapshot(snapshotKey) {
    return snapshotsStore.get(snapshotKey);
  }

  async function listSnapshots() {
    const all = await snapshotsStore.getAll();
    return [...all].sort((a, b) =>
      String(a.snapshotKey ?? "").localeCompare(String(b.snapshotKey ?? ""))
    );
  }

  async function deleteSnapshot(snapshotKey) {
    return snapshotsStore.remove(snapshotKey);
  }

  // --- INTERVALS LOCAL CACHE (DB v2) ---
  async function upsertIntervalsActivities(activities) {
    const normalized = [];
    for (const raw of Array.isArray(activities) ? activities : []) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      const clean = sanitizePlainValue(raw);
      const id =
        clean.id !== undefined && clean.id !== null
          ? String(clean.id).trim()
          : "";
      if (!id || DANGEROUS_KEYS.has(id)) continue;
      normalized.push({ ...clean, id });
    }
    return activitiesStore.putMany(normalized);
  }

  async function listIntervalsActivities({ oldest, newest } = {}) {
    const all = await activitiesStore.getAll();
    const filtered = all.filter((act) => {
      const d = String(act.start_date_local ?? act.start_date ?? "").slice(0, 10);
      if (oldest && d && d < oldest) return false;
      if (newest && d && d > newest) return false;
      return true;
    });
    return [...filtered].sort((a, b) => {
      const da = String(a.start_date_local ?? a.start_date ?? "");
      const db = String(b.start_date_local ?? b.start_date ?? "");
      if (da !== db) return da.localeCompare(db);
      return String(a.id ?? "").localeCompare(String(b.id ?? ""));
    });
  }

  async function upsertIntervalsWellness(wellnessRows) {
    const normalized = [];
    for (const raw of Array.isArray(wellnessRows) ? wellnessRows : []) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      const clean = sanitizePlainValue(raw);
      const id =
        typeof clean.id === "string" && clean.id.trim()
          ? clean.id.trim()
          : typeof clean.date === "string" && clean.date.trim()
            ? clean.date.trim()
            : "";
      if (!id || DANGEROUS_KEYS.has(id)) continue;
      normalized.push({ ...clean, id });
    }
    return wellnessStore.putMany(normalized);
  }

  async function listIntervalsWellness({ oldest, newest } = {}) {
    const all = await wellnessStore.getAll();
    const filtered = all.filter((row) => {
      const id = String(row.id ?? "");
      if (oldest && id < oldest) return false;
      if (newest && id > newest) return false;
      return true;
    });
    return [...filtered].sort((a, b) =>
      String(a.id ?? "").localeCompare(String(b.id ?? ""))
    );
  }

  async function getIntervalsSyncMeta() {
    return syncMetaStore.get("default");
  }

  async function saveIntervalsSyncMeta(meta = {}) {
    const existing = (await syncMetaStore.get("default")) ?? {};
    const clean = sanitizePlainValue(meta);
    return syncMetaStore.put({
      ...existing,
      ...clean,
      key: "default",
      updatedAt: nowIso(),
    });
  }

  // --- TRAINING BLUEPRINTS (CADRES VERSIONNÉS) ---
  async function listTrainingBlueprints() {
    const all = await blueprintsStore.getAll();
    return [...all].sort((a, b) => {
      const va = Number(a?.versionNumber) || 0;
      const vb = Number(b?.versionNumber) || 0;
      if (vb !== va) return vb - va;
      const ua = Date.parse(a?.updatedAt ?? "") || 0;
      const ub = Date.parse(b?.updatedAt ?? "") || 0;
      if (ub !== ua) return ub - ua;
      return String(b?.id ?? "").localeCompare(String(a?.id ?? ""));
    });
  }

  async function getActiveTrainingBlueprint() {
    const all = await listTrainingBlueprints();
    return all.find((bp) => bp.status === "active") ?? null;
  }

  async function saveTrainingBlueprint(
    blueprintInput,
    { createNewVersion = true } = {}
  ) {
    const clean = sanitizePlainValue(blueprintInput);
    if (!clean || typeof clean !== "object" || Array.isArray(clean)) {
      throw new Error("Le cadre d'entraînement (blueprint) doit être un objet.");
    }

    const allExisting = await listTrainingBlueprints();
    const existingById =
      typeof clean.id === "string" && clean.id.trim()
        ? allExisting.find((bp) => bp.id === clean.id.trim()) ?? null
        : null;

    if (createNewVersion) {
      const maxVersion = allExisting.reduce(
        (maxV, bp) => Math.max(maxV, Number(bp?.versionNumber) || 0),
        0
      );
      const ts = nowIso();
      for (const bp of allExisting) {
        if (bp.status === "active") {
          await blueprintsStore.put({
            ...bp,
            status: "superseded",
            updatedAt: ts,
          });
        }
      }
      const record = normalizeTrainingBlueprintRecord(
        clean,
        ts,
        idGenerator,
        existingById,
        {
          createNewVersion: true,
          nextVersionNumber: maxVersion + 1,
        }
      );
      return blueprintsStore.put(record);
    }

    const record = normalizeTrainingBlueprintRecord(
      clean,
      nowIso(),
      idGenerator,
      existingById,
      { createNewVersion: false }
    );
    if (record.status === "active") {
      const ts = nowIso();
      for (const bp of allExisting) {
        if (bp.id !== record.id && bp.status === "active") {
          await blueprintsStore.put({
            ...bp,
            status: "superseded",
            updatedAt: ts,
          });
        }
      }
    }
    return blueprintsStore.put(record);
  }

  async function activateTrainingBlueprintVersion(id) {
    const safeId = assertSafeKey(id, "L'identifiant de blueprint (`id`)");
    const target = await blueprintsStore.get(safeId);
    if (!target) {
      throw new Error(`Blueprint introuvable : "${safeId}".`);
    }
    const ts = nowIso();
    const all = await listTrainingBlueprints();
    for (const bp of all) {
      if (bp.id !== safeId && bp.status === "active") {
        await blueprintsStore.put({
          ...bp,
          status: "superseded",
          updatedAt: ts,
        });
      }
    }
    return blueprintsStore.put({
      ...target,
      status: "active",
      updatedAt: ts,
    });
  }

  async function deleteTrainingBlueprint(id) {
    return blueprintsStore.remove(id);
  }

  // --- PROGRESSION LEVELS (5 FILIÈRES) ---
  function normalizeProgressionEntry(systemKey, rawEntry, ts) {
    const obj =
      rawEntry && typeof rawEntry === "object" && !Array.isArray(rawEntry)
        ? sanitizePlainValue(rawEntry)
        : {};
    const numVal =
      typeof rawEntry === "number"
        ? rawEntry
        : Number(obj.level ?? 5.0);
    const level =
      Number.isFinite(numVal)
        ? Math.round(Math.min(10.0, Math.max(1.0, numVal)) * 100) / 100
        : 5.0;
    const history = Array.isArray(obj.history)
      ? obj.history
          .filter((h) => h && typeof h === "object")
          .slice(-30)
          .map((h) => ({
            date: String(h.date ?? ts),
            delta: Math.round((Number(h.delta) || 0) * 100) / 100,
            reason: String(h.reason ?? "update").slice(0, 120),
          }))
      : [];
    return {
      systemKey,
      level,
      updatedAt:
        typeof obj.updatedAt === "string" && obj.updatedAt.trim()
          ? obj.updatedAt.trim()
          : ts,
      history,
    };
  }

  async function getProgressionLevelsMap() {
    const all = await progressionStore.getAll();
    const byKey = new Map(all.map((r) => [r.systemKey, r]));
    const out = {};
    for (const sysKey of PROGRESSION_SYSTEM_KEYS) {
      const existing = byKey.get(sysKey);
      out[sysKey] = existing
        ? normalizeProgressionEntry(sysKey, existing, existing.updatedAt ?? nowIso())
        : {
            systemKey: sysKey,
            level: 5.0,
            updatedAt: null,
            history: [],
          };
    }
    return out;
  }

  async function saveProgressionLevelsMap(mapInput = {}, reason = "manual") {
    const clean = sanitizePlainValue(mapInput);
    if (!clean || typeof clean !== "object" || Array.isArray(clean)) {
      throw new Error("`progressionLevels` doit être un objet.");
    }
    const existingMap = await getProgressionLevelsMap();
    const ts = nowIso();
    const out = {};

    for (const sysKey of PROGRESSION_SYSTEM_KEYS) {
      const prev = existingMap[sysKey];
      const rawVal = clean[sysKey];
      if (rawVal === undefined) {
        out[sysKey] = prev;
        continue;
      }
      const nextEntry = normalizeProgressionEntry(sysKey, rawVal, ts);
      const delta = Math.round((nextEntry.level - prev.level) * 100) / 100;
      const nextHistory = [...(prev.history ?? [])];
      if (delta !== 0 || nextHistory.length === 0) {
        nextHistory.push({
          date: ts,
          delta,
          reason: String(reason || "manual").slice(0, 120),
        });
      }
      const saved = await progressionStore.put({
        systemKey: sysKey,
        level: nextEntry.level,
        updatedAt:
          typeof rawVal === "object" && rawVal !== null && typeof rawVal.updatedAt === "string"
            ? rawVal.updatedAt
            : ts,
        history: nextHistory.slice(-30),
      });
      out[sysKey] = saved;
    }
    return out;
  }

  async function applyProgressionLevelDeltas(deltasMap = {}, reason = "auto_update") {
    const clean = sanitizePlainValue(deltasMap);
    const existingMap = await getProgressionLevelsMap();
    const ts = nowIso();
    const nextInput = {};

    for (const sysKey of PROGRESSION_SYSTEM_KEYS) {
      const delta = Number(clean?.[sysKey]);
      if (!Number.isFinite(delta) || delta === 0) continue;
      const prev = existingMap[sysKey];
      const nextLevel =
        Math.round(Math.min(10.0, Math.max(1.0, prev.level + delta)) * 100) / 100;
      nextInput[sysKey] = {
        level: nextLevel,
        updatedAt: ts,
        history: [
          ...(prev.history ?? []),
          {
            date: ts,
            delta: Math.round((nextLevel - prev.level) * 100) / 100,
            reason: String(reason || "auto_update").slice(0, 120),
          },
        ].slice(-30),
      };
    }

    return saveProgressionLevelsMap(nextInput, reason);
  }

  // --- CLOUD SYNC BUNDLE (LWW ZERO-SERVEUR, SANS SECRETS) ---
  function maxUpdatedAtIso(candidates) {
    let bestMs = 0;
    let bestIso = null;
    for (const raw of candidates) {
      if (typeof raw !== "string" || !raw.trim()) continue;
      const ms = Date.parse(raw);
      if (Number.isFinite(ms) && ms > bestMs) {
        bestMs = ms;
        bestIso = raw;
      }
    }
    return bestIso ?? nowIso();
  }

  async function exportCloudSyncBundle() {
    const [
      activeBlueprint,
      goals,
      mesocycles,
      availabilityTemplate,
      progressionLevels,
      allDrafts,
    ] = await Promise.all([
      getActiveTrainingBlueprint(),
      listGoals(),
      listMesocycles(),
      getAvailabilityTemplate("default"),
      getProgressionLevelsMap(),
      listWeeklyDrafts(),
    ]);

    const sortedDrafts = [...allDrafts]
      .sort((a, b) => String(b.weekKey ?? "").localeCompare(String(a.weekKey ?? "")))
      .slice(0, 4)
      .map((d) => ({
        weekKey: d.weekKey,
        status: d.status,
        modelType: d.modelType,
        distributionMode: d.distributionMode,
        updatedAt: d.updatedAt,
        sessions: Array.isArray(d.sessions)
          ? d.sessions.map((s) => ({
              date: s.date,
              slot: s.slot,
              archetypeId: s.archetypeId,
              category: s.category,
              type: s.type,
              name: s.name,
              durationMin: s.durationMin,
              icu_training_load: s.icu_training_load,
              locked: Boolean(s.locked),
              lockedManual: Boolean(s.lockedManual),
              external_id: s.external_id,
              transferApplied: s.transferApplied ?? null,
            }))
          : [],
      }));

    const timestamps = [
      activeBlueprint?.updatedAt,
      availabilityTemplate?.updatedAt,
      ...goals.map((g) => g.updatedAt),
      ...mesocycles.map((m) => m.updatedAt),
      ...Object.values(progressionLevels).map((p) => p?.updatedAt),
      ...sortedDrafts.map((d) => d.updatedAt),
    ];

    const bundle = {
      schema: CLOUD_SYNC_SCHEMA,
      updatedAt: maxUpdatedAtIso(timestamps),
      activeBlueprint: activeBlueprint ?? null,
      goals,
      mesocycles,
      availabilityTemplate: availabilityTemplate ?? null,
      progressionLevels,
      recentDrafts: sortedDrafts,
    };

    // Garde de taille stricte < 60 Ko pour stockage note Intervals.icu
    const encoder = new TextEncoder();
    if (encoder.encode(JSON.stringify(bundle)).byteLength > MAX_CLOUD_BUNDLE_BYTES) {
      bundle.recentDrafts = bundle.recentDrafts.slice(0, 2);
      for (const p of Object.values(bundle.progressionLevels)) {
        if (p && Array.isArray(p.history)) p.history = p.history.slice(-5);
      }
    }
    return sanitizePlainValue(bundle);
  }

  async function mergeCloudSyncBundle(remoteBundle) {
    const clean = sanitizePlainValue(remoteBundle);
    if (!clean || typeof clean !== "object" || Array.isArray(clean)) {
      throw new Error("`remoteBundle` cloud invalide.");
    }
    if (clean.schema !== CLOUD_SYNC_SCHEMA) {
      throw new Error(`Schéma cloud non reconnu : "${clean.schema}".`);
    }

    const counts = {
      goals: 0,
      mesocycles: 0,
      blueprints: 0,
      availability: 0,
      progressionLevels: 0,
      drafts: 0,
    };

    const isNewer = (remoteUpdatedAt, localUpdatedAt) => {
      const rMs = Date.parse(String(remoteUpdatedAt ?? ""));
      const lMs = Date.parse(String(localUpdatedAt ?? ""));
      if (!Number.isFinite(rMs)) return !Number.isFinite(lMs);
      if (!Number.isFinite(lMs)) return true;
      return rMs > lMs;
    };

    // 1. Active blueprint (LWW)
    if (clean.activeBlueprint && typeof clean.activeBlueprint === "object") {
      const localBp = await getActiveTrainingBlueprint();
      if (!localBp || isNewer(clean.activeBlueprint.updatedAt, localBp.updatedAt)) {
        await saveTrainingBlueprint(clean.activeBlueprint, { createNewVersion: false });
        counts.blueprints += 1;
      }
    }

    // 2. Goals (LWW par id)
    if (Array.isArray(clean.goals)) {
      const localGoals = new Map((await listGoals()).map((g) => [g.id, g]));
      for (const rg of clean.goals) {
        if (!rg || typeof rg !== "object" || !rg.id) continue;
        const lg = localGoals.get(rg.id);
        if (!lg || isNewer(rg.updatedAt, lg.updatedAt)) {
          await goalsStore.put(
            normalizeGoalRecord(rg, rg.updatedAt || nowIso(), idGenerator, lg ?? null)
          );
          counts.goals += 1;
        }
      }
    }

    // 3. Mesocycles (LWW par id)
    if (Array.isArray(clean.mesocycles)) {
      const localMesos = new Map((await listMesocycles()).map((m) => [m.id, m]));
      for (const rm of clean.mesocycles) {
        if (!rm || typeof rm !== "object" || !rm.id) continue;
        const lm = localMesos.get(rm.id);
        if (!lm || isNewer(rm.updatedAt, lm.updatedAt)) {
          await mesocyclesStore.put(
            normalizeMesocycleRecord(rm, rm.updatedAt || nowIso(), idGenerator, lm ?? null)
          );
          counts.mesocycles += 1;
        }
      }
    }

    // 4. Availability template (LWW sur "default")
    if (clean.availabilityTemplate && typeof clean.availabilityTemplate === "object") {
      const localAvail = await getAvailabilityTemplate("default");
      if (!localAvail || isNewer(clean.availabilityTemplate.updatedAt, localAvail.updatedAt)) {
        const normAvail = normalizeAvailabilityTemplateRecord(
          { ...clean.availabilityTemplate, id: "default" },
          clean.availabilityTemplate.updatedAt || nowIso(),
          idGenerator,
          localAvail ?? null
        );
        if (clean.availabilityTemplate.isUserCustomized !== undefined) {
          normAvail.isUserCustomized = Boolean(clean.availabilityTemplate.isUserCustomized);
        }
        await availabilityStore.put(normAvail);
        counts.availability += 1;
      }
    }

    // 5. Progression levels (LWW par filière)
    if (clean.progressionLevels && typeof clean.progressionLevels === "object") {
      const localProg = await getProgressionLevelsMap();
      for (const sysKey of PROGRESSION_SYSTEM_KEYS) {
        const rp = clean.progressionLevels[sysKey];
        if (!rp || typeof rp !== "object") continue;
        const lp = localProg[sysKey];
        if (!lp?.updatedAt || isNewer(rp.updatedAt, lp.updatedAt)) {
          await progressionStore.put(
            normalizeProgressionEntry(sysKey, rp, rp.updatedAt || nowIso())
          );
          counts.progressionLevels += 1;
        }
      }
    }

    // 6. Recent drafts (LWW par weekKey)
    if (Array.isArray(clean.recentDrafts)) {
      for (const rd of clean.recentDrafts) {
        if (!rd || typeof rd !== "object" || !rd.weekKey) continue;
        const ld = await getWeeklyDraft(rd.weekKey);
        if (!ld || isNewer(rd.updatedAt, ld.updatedAt)) {
          await draftsStore.put(
            normalizeWeeklyDraftRecord(rd, rd.updatedAt || nowIso(), ld ?? null)
          );
          counts.drafts += 1;
        }
      }
    }

    return {
      merged: true,
      updatedAt: clean.updatedAt ?? nowIso(),
      counts,
    };
  }

  // --- FULL BACKUP EXPORT / IMPORT ---
  async function clearAllPlannerData() {
    await goalsStore.clear();
    await mesocyclesStore.clear();
    await availabilityStore.clear();
    await draftsStore.clear();
    await snapshotsStore.clear();
    await activitiesStore.clear();
    await wellnessStore.clear();
    await syncMetaStore.clear();
    await blueprintsStore.clear();
    await progressionStore.clear();
  }

  async function exportAllPlannerData({ pretty = true } = {}) {
    const [
      goals,
      mesocycles,
      availability_templates,
      weekly_drafts,
      snapshots,
      intervals_activities,
      intervals_wellness,
      intervals_sync_meta,
      training_blueprints,
      progression_levels,
    ] = await Promise.all([
      listGoals(),
      listMesocycles(),
      listAvailabilityTemplates(),
      listWeeklyDrafts(),
      listSnapshots(),
      listIntervalsActivities(),
      listIntervalsWellness(),
      syncMetaStore.getAll(),
      listTrainingBlueprints(),
      progressionStore.getAll(),
    ]);

    const payload = {
      schema: BACKUP_SCHEMA,
      version: DB_VERSION,
      exportedAt: nowIso(),
      stores: {
        goals,
        mesocycles,
        availability_templates,
        weekly_drafts,
        snapshots,
        intervals_activities,
        intervals_wellness,
        intervals_sync_meta,
        training_blueprints,
        progression_levels,
      },
    };

    return JSON.stringify(payload, null, pretty ? 2 : 0);
  }

  async function importAllPlannerData(input, { mode = "merge" } = {}) {
    if (mode !== "merge" && mode !== "replace") {
      throw new Error(`Mode d'import invalide : "${mode}" (attendu merge ou replace).`);
    }

    let rawObj = input;
    if (typeof input === "string") {
      if (input.trim().length === 0) {
        throw new Error("Le JSON de sauvegarde WebPlanner est vide.");
      }
      if (new TextEncoder().encode(input).byteLength > MAX_IMPORT_JSON_BYTES) {
        throw new Error(
          `Le JSON de sauvegarde dépasse la limite autorisée (${MAX_IMPORT_JSON_BYTES} octets).`
        );
      }
      try {
        rawObj = JSON.parse(input);
      } catch (err) {
        throw new Error(`JSON de sauvegarde invalide : ${err.message}`);
      }
    }

    const clean = sanitizePlainValue(rawObj);
    if (!clean || typeof clean !== "object" || Array.isArray(clean)) {
      throw new Error("La sauvegarde WebPlanner doit être un objet JSON.");
    }
    if (clean.schema !== undefined && clean.schema !== BACKUP_SCHEMA) {
      throw new Error(`Schéma de sauvegarde non reconnu : "${clean.schema}".`);
    }

    const stores =
      clean.stores && typeof clean.stores === "object" && !Array.isArray(clean.stores)
        ? clean.stores
        : clean;

    if (mode === "replace") {
      await clearAllPlannerData();
    }

    const counts = {
      goals: 0,
      mesocycles: 0,
      availability_templates: 0,
      weekly_drafts: 0,
      snapshots: 0,
      intervals_activities: 0,
      intervals_wellness: 0,
      intervals_sync_meta: 0,
      training_blueprints: 0,
      progression_levels: 0,
    };

    if (Array.isArray(stores.goals)) {
      for (const item of stores.goals) {
        await saveGoal(item);
        counts.goals += 1;
      }
    }
    if (Array.isArray(stores.mesocycles)) {
      for (const item of stores.mesocycles) {
        await saveMesocycle(item);
        counts.mesocycles += 1;
      }
    }
    if (Array.isArray(stores.availability_templates)) {
      for (const item of stores.availability_templates) {
        await saveAvailabilityTemplate(item);
        counts.availability_templates += 1;
      }
    }
    if (Array.isArray(stores.weekly_drafts)) {
      for (const item of stores.weekly_drafts) {
        await saveWeeklyDraft(item);
        counts.weekly_drafts += 1;
      }
    }
    if (Array.isArray(stores.snapshots)) {
      for (const item of stores.snapshots) {
        await saveSnapshot(item);
        counts.snapshots += 1;
      }
    }
    if (Array.isArray(stores.intervals_activities)) {
      const res = await upsertIntervalsActivities(stores.intervals_activities);
      counts.intervals_activities = res.upsertedCount;
    }
    if (Array.isArray(stores.intervals_wellness)) {
      const res = await upsertIntervalsWellness(stores.intervals_wellness);
      counts.intervals_wellness = res.upsertedCount;
    }
    if (Array.isArray(stores.intervals_sync_meta)) {
      for (const item of stores.intervals_sync_meta) {
        if (item && typeof item === "object") {
          await syncMetaStore.put({ key: "default", ...item });
          counts.intervals_sync_meta += 1;
        }
      }
    }
    if (Array.isArray(stores.training_blueprints)) {
      for (const item of stores.training_blueprints) {
        if (item && typeof item === "object") {
          await saveTrainingBlueprint(item, { createNewVersion: false });
          counts.training_blueprints += 1;
        }
      }
    }
    if (Array.isArray(stores.progression_levels)) {
      for (const item of stores.progression_levels) {
        if (item && typeof item === "object" && PROGRESSION_SYSTEM_KEYS.includes(item.systemKey)) {
          await progressionStore.put(
            normalizeProgressionEntry(item.systemKey, item, item.updatedAt || nowIso())
          );
          counts.progression_levels += 1;
        }
      }
    }

    return counts;
  }

  return {
    DB_NAME: effectiveDbName,
    DB_VERSION: effectiveDbVersion,
    FALLBACK_STORAGE_KEY: effectiveFallbackKey,
    STORE_NAMES,
    saveGoal,
    getGoal,
    listGoals,
    deleteGoal,
    saveMesocycle,
    getMesocycle,
    listMesocycles,
    deleteMesocycle,
    saveAvailabilityTemplate,
    getAvailabilityTemplate,
    listAvailabilityTemplates,
    deleteAvailabilityTemplate,
    saveWeeklyDraft,
    getWeeklyDraft,
    listWeeklyDrafts,
    deleteWeeklyDraft,
    recordWeeklyDraftPush,
    saveSnapshot,
    getSnapshot,
    listSnapshots,
    deleteSnapshot,
    upsertIntervalsActivities,
    listIntervalsActivities,
    upsertIntervalsWellness,
    listIntervalsWellness,
    getIntervalsSyncMeta,
    saveIntervalsSyncMeta,
    saveTrainingBlueprint,
    getActiveTrainingBlueprint,
    listTrainingBlueprints,
    activateTrainingBlueprintVersion,
    deleteTrainingBlueprint,
    getProgressionLevelsMap,
    saveProgressionLevelsMap,
    applyProgressionLevelDeltas,
    exportCloudSyncBundle,
    mergeCloudSyncBundle,
    exportAllPlannerData,
    importAllPlannerData,
    clearAllPlannerData,
  };
}

const defaultStorage = createPlannerStorage();

export const saveGoal = defaultStorage.saveGoal;
export const getGoal = defaultStorage.getGoal;
export const listGoals = defaultStorage.listGoals;
export const deleteGoal = defaultStorage.deleteGoal;
export const saveMesocycle = defaultStorage.saveMesocycle;
export const getMesocycle = defaultStorage.getMesocycle;
export const listMesocycles = defaultStorage.listMesocycles;
export const deleteMesocycle = defaultStorage.deleteMesocycle;
export const saveAvailabilityTemplate = defaultStorage.saveAvailabilityTemplate;
export const getAvailabilityTemplate = defaultStorage.getAvailabilityTemplate;
export const listAvailabilityTemplates = defaultStorage.listAvailabilityTemplates;
export const deleteAvailabilityTemplate = defaultStorage.deleteAvailabilityTemplate;
export const saveWeeklyDraft = defaultStorage.saveWeeklyDraft;
export const getWeeklyDraft = defaultStorage.getWeeklyDraft;
export const listWeeklyDrafts = defaultStorage.listWeeklyDrafts;
export const deleteWeeklyDraft = defaultStorage.deleteWeeklyDraft;
export const recordWeeklyDraftPush = defaultStorage.recordWeeklyDraftPush;
export const saveSnapshot = defaultStorage.saveSnapshot;
export const getSnapshot = defaultStorage.getSnapshot;
export const listSnapshots = defaultStorage.listSnapshots;
export const deleteSnapshot = defaultStorage.deleteSnapshot;
export const upsertIntervalsActivities = defaultStorage.upsertIntervalsActivities;
export const listIntervalsActivities = defaultStorage.listIntervalsActivities;
export const upsertIntervalsWellness = defaultStorage.upsertIntervalsWellness;
export const listIntervalsWellness = defaultStorage.listIntervalsWellness;
export const getIntervalsSyncMeta = defaultStorage.getIntervalsSyncMeta;
export const saveIntervalsSyncMeta = defaultStorage.saveIntervalsSyncMeta;
export const saveTrainingBlueprint = defaultStorage.saveTrainingBlueprint;
export const getActiveTrainingBlueprint = defaultStorage.getActiveTrainingBlueprint;
export const listTrainingBlueprints = defaultStorage.listTrainingBlueprints;
export const activateTrainingBlueprintVersion = defaultStorage.activateTrainingBlueprintVersion;
export const deleteTrainingBlueprint = defaultStorage.deleteTrainingBlueprint;
export const getProgressionLevelsMap = defaultStorage.getProgressionLevelsMap;
export const saveProgressionLevelsMap = defaultStorage.saveProgressionLevelsMap;
export const applyProgressionLevelDeltas = defaultStorage.applyProgressionLevelDeltas;
export const exportCloudSyncBundle = defaultStorage.exportCloudSyncBundle;
export const mergeCloudSyncBundle = defaultStorage.mergeCloudSyncBundle;
export const exportAllPlannerData = defaultStorage.exportAllPlannerData;
export const importAllPlannerData = defaultStorage.importAllPlannerData;
export const clearAllPlannerData = defaultStorage.clearAllPlannerData;
