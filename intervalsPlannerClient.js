/**
 * Client HTTP bidirectionnel Intervals.icu pour WebPlanner (ES2024+ natif zéro-build).
 * Gère l'authentification Basic, le backoff exponentiel + jitter (429 / 5xx),
 * la lecture des fenêtres athlète/wellness/activités/événements, la génération du
 * snapshot autonome 90j (Mode Van), le diff sécurisé (`external_id: "webplanner:..."`)
 * et la synchronisation `events/bulk?upsert=true` avec repli `outbox`.
 */

import { DEFAULT_SISTER_APP_URLS } from "./plannerVault.js";
import { CLOUD_SYNC_SCHEMA, computeAthleteWeeklyFootprint } from "./storage.js";
import {
  pullJsonSnapshotFromDrive,
  pushJsonSnapshotToDrive,
} from "./driveSync.js";

export const INTERVALS_BASE_URL = "https://intervals.icu/api/v1";
export const WEBPLANNER_EXTERNAL_PREFIX = "webplanner:";
export const CLOUD_STATE_EXTERNAL_ID = "webplanner:cloud_state:v1";
export const CLOUD_STATE_SENTINEL_DATE = "2099-12-31T00:00:00";
const CLOUD_JSON_START = "[WEBPLANNER_CLOUD_JSON_START]";
const CLOUD_JSON_END = "[WEBPLANNER_CLOUD_JSON_END]";
const MAX_CLOUD_NOTE_BYTES = 60 * 1024;

export const CUSTOM_WELLNESS_FIELDS = Object.freeze([
  "HandgripGauche",
  "HandgripDroit",
  "PvtMedian",
  "PvtLapses",
  "StroopIES",
  "CognitiveZ",
  "WBLTG",
  "WBLTD",
  "WBLTAsym",
  "RaideurCheville",
  "EveningSrpe",
  "MuscularStress",
  "PhysicalCap",
  "CogHours",
  "MentalDemand",
  "CogLoadUA",
  "FrustrationTilt",
  "OverallStress",
  "EmotionalBalance",
  "FuelingRecov",
  "SleepHygiene",
]);

const PROTOCOL_KINDS = new Set([
  "breath",
  "webbreath",
  "breathing",
  "respiration",
  "recovery",
  "webrecovery",
  "mental",
  "webmental",
  "mobility",
  "mobilite",
  "wblt",
  "wblt-ankle-pwa",
  "reset-t6t7",
  "reset-t6t7-pwa",
  "protocol",
  "note",
]);

const PROTOCOL_APP_MAP = Object.freeze({
  breath: "webbreath",
  webbreath: "webbreath",
  breathing: "webbreath",
  respiration: "webbreath",
  recovery: "webrecovery",
  webrecovery: "webrecovery",
  mental: "webmental",
  webmental: "webmental",
  wblt: "wblt-ankle-pwa",
  "wblt-ankle-pwa": "wblt-ankle-pwa",
  "reset-t6t7": "reset-t6t7-pwa",
  "reset-t6t7-pwa": "reset-t6t7-pwa",
  mobility: "wblt-ankle-pwa",
  mobilite: "wblt-ankle-pwa",
});

const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_JSON_DEPTH = 64;

/**
 * Nettoie récursivement un JSON externe pour bloquer toute pollution de prototype.
 * @template T
 * @param {T} value
 * @param {number} [depth=0]
 * @returns {T}
 */
export function sanitizeJsonValue(value, depth = 0) {
  if (depth > MAX_JSON_DEPTH) {
    throw new Error("Profondeur JSON excessive dans la réponse Intervals.icu.");
  }
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return /** @type {T} */ (
      value.map((item) => sanitizeJsonValue(item, depth + 1))
    );
  }
  const clean = {};
  for (const key of Object.keys(value)) {
    if (DANGEROUS_KEYS.has(key)) continue;
    Object.defineProperty(clean, key, {
      value: sanitizeJsonValue(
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
 * Défense anti-prompt injection sur texte court (noms, commentaires, erreurs).
 * Supprime balises HTML, caractères de contrôle et tronque à `maxLen`.
 * @param {unknown} value
 * @param {number} [maxLen=200]
 * @returns {string}
 */
export function sanitizeText(value, maxLen = 200) {
  if (value === null || value === undefined) return "";
  const cleaned = String(value)
    .replace(/<[^>]*>/g, " ")
    .replace(/[\u0000-\u001F\u007F]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (maxLen > 0 && cleaned.length > maxLen) {
    return cleaned.slice(0, maxLen).trimEnd();
  }
  return cleaned;
}

/**
 * Nettoie un texte multi-lignes (descriptions d'activités/workouts) tout en conservant
 * les sauts de ligne nécessaires au parseur `[TELEMETRY_JSON]` et `workout_doc`.
 * @param {unknown} value
 * @param {number} [maxLen=4000]
 * @returns {string}
 */
export function sanitizeMultilineText(value, maxLen = 4000) {
  if (typeof value !== "string") return "";
  const cleaned = value
    .replace(/<[^>]*>/g, " ")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
    .trim();
  if (maxLen > 0 && cleaned.length > maxLen) {
    return cleaned.slice(0, maxLen).trimEnd();
  }
  return cleaned;
}

/**
 * Encode une chaîne UTF-8 en Base64 (compatible Node.js et navigateur).
 * @param {string} str
 * @returns {string}
 */
function encodeBase64(str) {
  if (typeof Buffer !== "undefined") {
    return Buffer.from(str, "utf8").toString("base64");
  }
  const bytes = new TextEncoder().encode(str);
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}

/**
 * Construit l'en-tête `Authorization: Basic ...` pour `API_KEY:<key>`.
 * @param {string} apiKey
 * @returns {string}
 */
export function buildBasicAuthHeader(apiKey) {
  const cleanKey = typeof apiKey === "string" ? apiKey.trim() : "";
  if (!cleanKey) {
    throw new Error("Clé API Intervals.icu manquante.");
  }
  return `Basic ${encodeBase64(`API_KEY:${cleanKey}`)}`;
}

/**
 * Normalise et valide strictement l'identifiant athlète (`0` ou `i?\d+`).
 * @param {string | number} [athleteId="0"]
 * @returns {string}
 */
export function normalizeAthleteId(athleteId = "0") {
  const raw =
    athleteId === undefined || athleteId === null
      ? "0"
      : String(athleteId).trim();
  const clean = raw === "" ? "0" : raw;
  if (!/^(0|i?\d+)$/.test(clean)) {
    throw new Error(
      `Identifiant athlète Intervals.icu invalide (attendu "0" ou "i?<chiffres>") : "${clean}"`
    );
  }
  return encodeURIComponent(clean);
}

/**
 * Extrait un nombre fini ou `null`.
 * @param {unknown} value
 * @returns {number | null}
 */
function toFiniteOrNull(value) {
  if (value === null || value === undefined || value === "" || typeof value === "boolean") {
    return null;
  }
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/**
 * Formate une date en `YYYY-MM-DD` UTC/locale sûre.
 * @param {Date | string} dateInput
 * @returns {string}
 */
function toIsoDate(dateInput) {
  if (typeof dateInput === "string" && ISO_DATE_RE.test(dateInput.trim())) {
    return dateInput.trim();
  }
  const d = dateInput instanceof Date ? dateInput : new Date(dateInput);
  if (Number.isNaN(d.getTime())) {
    throw new Error("Date invalide pour la fenêtre Intervals.icu.");
  }
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/**
 * Retourne la plage `oldest` / `newest` validée (90 jours par défaut).
 * @param {string | undefined} oldest
 * @param {string | undefined} newest
 * @param {Date} [now=new Date()]
 * @param {number} [defaultDays=90]
 */
function resolveDateWindow(oldest, newest, now = new Date(), defaultDays = 90) {
  const endStr = newest ? toIsoDate(newest) : toIsoDate(now);
  if (oldest) {
    return { oldest: toIsoDate(oldest), newest: endStr };
  }
  const start = new Date(`${endStr}T00:00:00Z`);
  start.setUTCDate(start.getUTCDate() - defaultDays);
  return { oldest: start.toISOString().slice(0, 10), newest: endStr };
}

/**
 * Calcule le délai d'attente (ms) depuis `Retry-After` (plafonné à 30 s).
 * @param {string | null} headerVal
 * @returns {number | null}
 */
function parseRetryAfterMs(headerVal) {
  if (!headerVal) return null;
  const trimmed = headerVal.trim();
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(seconds * 1000, 30000);
  }
  const targetMs = Date.parse(trimmed);
  if (Number.isFinite(targetMs)) {
    return Math.max(0, Math.min(targetMs - Date.now(), 30000));
  }
  return null;
}

/**
 * Pause asynchrone compatible annulation `AbortSignal`.
 * @param {number} ms
 * @param {AbortSignal} [signal]
 */
function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason || new Error("Requête annulée"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      reject(signal.reason || new Error("Requête annulée"));
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Exécute un appel `fetch` JSON avec timeout `AbortController` et backoff exponentiel + jitter
 * sur HTTP 429 / 5xx et erreurs réseau transitoires.
 * @param {string} url
 * @param {RequestInit} [options={}]
 * @param {object} [retryCfg]
 * @param {typeof globalThis.fetch} [retryCfg.fetchImpl=globalThis.fetch]
 * @param {number} [retryCfg.maxRetries=3]
 * @param {number} [retryCfg.timeoutMs=15000]
 * @param {number} [retryCfg.baseDelayMs=300]
 * @returns {Promise<any>}
 */
export async function fetchJsonWithBackoff(
  url,
  options = {},
  {
    fetchImpl = globalThis.fetch,
    maxRetries = 3,
    timeoutMs = 15000,
    baseDelayMs = 300,
  } = {}
) {
  if (typeof fetchImpl !== "function") {
    throw new Error("Client fetch indisponible pour Intervals.icu.");
  }

  const effectiveTimeoutMs = Math.max(50, Number(timeoutMs) || 15000);
  let attempt = 0;

  while (true) {
    const controller = new AbortController();
    let timedOut = false;
    const externalSignal = options.signal;

    const onExternalAbort = () => controller.abort(externalSignal?.reason);
    if (externalSignal) {
      if (externalSignal.aborted) {
        throw externalSignal.reason || new Error("Requête Intervals.icu annulée.");
      }
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }

    const timerId = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, effectiveTimeoutMs);

    try {
      const response = await fetchImpl(url, {
        ...options,
        signal: controller.signal,
      });

      if (response.ok) {
        if (response.status === 204) return null;
        const text = await response.text();
        if (!text || text.trim().length === 0) return null;
        try {
          return sanitizeJsonValue(JSON.parse(text));
        } catch (err) {
          throw new Error(
            `Réponse JSON invalide depuis Intervals.icu : ${err.message}`
          );
        }
      }

      const isRateLimit = response.status === 429;
      const isServerErr = response.status >= 500 && response.status < 600;

      if ((isRateLimit || isServerErr) && attempt < maxRetries) {
        const retryAfter = isRateLimit
          ? parseRetryAfterMs(response.headers?.get?.("Retry-After") ?? null)
          : null;
        const delayBase = Math.max(10, baseDelayMs) * Math.pow(2, attempt);
        const jitter = Math.floor(Math.random() * Math.min(200, delayBase));
        const delayMs =
          retryAfter !== null ? retryAfter + jitter : delayBase + jitter;
        attempt += 1;
        await sleep(delayMs, externalSignal);
        continue;
      }

      let errorSnippet = "";
      try {
        errorSnippet = sanitizeText(await response.text(), 160);
      } catch {
        errorSnippet = "";
      }
      const httpErr = new Error(
        `Erreur HTTP ${response.status} Intervals.icu${errorSnippet ? ` : ${errorSnippet}` : ""}`
      );
      httpErr.status = response.status;
      throw httpErr;
    } catch (err) {
      const isUserAbort = Boolean(externalSignal?.aborted);
      const isTimeoutAbort = timedOut || (!isUserAbort && err?.name === "AbortError");
      const isHttpErr =
        err instanceof Error && err.message.startsWith("Erreur HTTP ");
      const isJsonErr =
        err instanceof Error &&
        err.message.startsWith("Réponse JSON invalide");

      if (isUserAbort || isHttpErr || isJsonErr || attempt >= maxRetries) {
        if (isTimeoutAbort) {
          throw new Error(
            `Timeout Intervals.icu dépassé (${effectiveTimeoutMs} ms).`
          );
        }
        throw err;
      }

      const delayBase = Math.max(10, baseDelayMs) * Math.pow(2, attempt);
      const jitter = Math.floor(Math.random() * Math.min(200, delayBase));
      attempt += 1;
      await sleep(delayBase + jitter, externalSignal);
    } finally {
      clearTimeout(timerId);
      externalSignal?.removeEventListener("abort", onExternalAbort);
    }
  }
}

/**
 * Extrait et valide un bloc `[TELEMETRY_JSON] {...}` depuis une description d'activité.
 * @param {unknown} description
 * @returns {Record<string, unknown> | null}
 */
export function parseTelemetryJsonFromDescription(description) {
  if (typeof description !== "string" || !description.includes("[TELEMETRY_JSON]")) {
    return null;
  }
  const idx = description.indexOf("[TELEMETRY_JSON]");
  const after = description.slice(idx + "[TELEMETRY_JSON]".length).trim();
  const start = after.indexOf("{");
  const end = after.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  try {
    const parsed = JSON.parse(after.slice(start, end + 1));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return sanitizeJsonValue(parsed);
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Récupère le profil athlète (`GET /api/v1/athlete/{id}`).
 * @param {object} params
 * @param {string | number} [params.athleteId="0"]
 * @param {string} params.apiKey
 * @param {typeof globalThis.fetch} [params.fetchImpl=globalThis.fetch]
 * @param {number} [params.timeoutMs=15000]
 * @param {number} [params.maxRetries=3]
 */
export async function fetchAthleteProfile({
  athleteId = "0",
  apiKey,
  fetchImpl = globalThis.fetch,
  timeoutMs = 15000,
  maxRetries = 3,
} = {}) {
  const aid = normalizeAthleteId(athleteId);
  const authHeader = buildBasicAuthHeader(apiKey);
  const raw = await fetchJsonWithBackoff(
    `${INTERVALS_BASE_URL}/athlete/${aid}`,
    {
      method: "GET",
      headers: { Authorization: authHeader, Accept: "application/json" },
    },
    { fetchImpl, timeoutMs, maxRetries }
  );

  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Profil athlète Intervals.icu vide ou invalide.");
  }

  const sportSettings = Array.isArray(raw.sportSettings)
    ? raw.sportSettings
    : [];
  const rideSettings = sportSettings.find(
    (s) => Array.isArray(s?.types) && s.types.includes("Ride")
  );

  return {
    id: sanitizeText(raw.id ?? aid, 40),
    name: sanitizeText(raw.name ?? raw.firstname ?? "", 100),
    weightKg: toFiniteOrNull(raw.icu_weight ?? raw.weight),
    restingHR: toFiniteOrNull(raw.icu_resting_hr ?? raw.resting_hr),
    ftpW: toFiniteOrNull(rideSettings?.ftp ?? raw.ftp),
    maxHR: toFiniteOrNull(rideSettings?.max_hr ?? raw.max_hr),
    lthr: toFiniteOrNull(rideSettings?.lthr ?? raw.lthr),
    timezone: sanitizeText(raw.timezone ?? "", 64),
  };
}

/**
 * Normalise un enregistrement wellness journalier (champs standards + 21 champs custom).
 * @param {Record<string, any>} raw
 */
function normalizeWellnessEntry(raw) {
  const ctl = toFiniteOrNull(raw.ctl);
  const atl = toFiniteOrNull(raw.atl);
  const tsb =
    toFiniteOrNull(raw.tsb) ??
    (ctl !== null && atl !== null ? Math.round((ctl - atl) * 10) / 10 : null);

  /** @type {Record<string, any>} */
  const normalized = {
    id: sanitizeText(raw.id ?? raw.date ?? "", 20),
    ctl,
    atl,
    tsb,
    rampRate: toFiniteOrNull(raw.rampRate ?? raw.ramp_rate),
    hrv: toFiniteOrNull(raw.hrv),
    restingHR: toFiniteOrNull(raw.restingHR ?? raw.resting_hr),
    sleepSecs: toFiniteOrNull(raw.sleepSecs ?? raw.sleep_secs),
    sleepScore: toFiniteOrNull(raw.sleepScore ?? raw.sleep_score),
    readiness: toFiniteOrNull(raw.readiness ?? raw.readinessScore),
    weight: toFiniteOrNull(raw.weight),
    comments: sanitizeText(raw.comments ?? "", 300),
  };

  for (const field of CUSTOM_WELLNESS_FIELDS) {
    if (field === "SleepHygiene") {
      const val = raw[field];
      normalized[field] =
        typeof val === "boolean"
          ? val ? 1 : 0
          : toFiniteOrNull(val);
    } else {
      normalized[field] = toFiniteOrNull(raw[field]);
    }
  }

  if (
    normalized.WBLTAsym === null &&
    normalized.WBLTG !== null &&
    normalized.WBLTD !== null
  ) {
    normalized.WBLTAsym =
      Math.round(Math.abs(normalized.WBLTG - normalized.WBLTD) * 100) / 100;
  }

  return normalized;
}

/**
 * Récupère la fenêtre wellness (`GET /api/v1/athlete/{id}/wellness`).
 */
export async function fetchWellnessWindow({
  athleteId = "0",
  apiKey,
  oldest,
  newest,
  fetchImpl = globalThis.fetch,
  timeoutMs = 15000,
  maxRetries = 3,
} = {}) {
  const aid = normalizeAthleteId(athleteId);
  const authHeader = buildBasicAuthHeader(apiKey);
  const win = resolveDateWindow(oldest, newest);

  const raw = await fetchJsonWithBackoff(
    `${INTERVALS_BASE_URL}/athlete/${aid}/wellness?oldest=${win.oldest}&newest=${win.newest}`,
    {
      method: "GET",
      headers: { Authorization: authHeader, Accept: "application/json" },
    },
    { fetchImpl, timeoutMs, maxRetries }
  );

  const list = Array.isArray(raw) ? raw : [];
  return list
    .filter((item) => item && typeof item === "object" && !Array.isArray(item))
    .map(normalizeWellnessEntry)
    .sort((a, b) => String(a.id).localeCompare(String(b.id)));
}

/**
 * Récupère les activités réalisées (`GET /api/v1/athlete/{id}/activities`).
 */
export async function fetchActivitiesWindow({
  athleteId = "0",
  apiKey,
  oldest,
  newest,
  fetchImpl = globalThis.fetch,
  timeoutMs = 15000,
  maxRetries = 3,
} = {}) {
  const aid = normalizeAthleteId(athleteId);
  const authHeader = buildBasicAuthHeader(apiKey);
  const win = resolveDateWindow(oldest, newest);

  const raw = await fetchJsonWithBackoff(
    `${INTERVALS_BASE_URL}/athlete/${aid}/activities?oldest=${win.oldest}&newest=${win.newest}`,
    {
      method: "GET",
      headers: { Authorization: authHeader, Accept: "application/json" },
    },
    { fetchImpl, timeoutMs, maxRetries }
  );

  const list = Array.isArray(raw) ? raw : [];
  return list
    .filter((act) => act && typeof act === "object" && !Array.isArray(act))
    .map((act) => {
      const description = sanitizeMultilineText(act.description, 4000);
      const telemetryJson = parseTelemetryJsonFromDescription(description);
      const rawZoneTimes = Array.isArray(act.icu_zone_times)
        ? act.icu_zone_times
        : Array.isArray(act.zone_times)
          ? act.zone_times
          : [];
      const zoneTimes = rawZoneTimes.map((z) => {
        if (z && typeof z === "object") {
          return {
            id: sanitizeText(z.id ?? "", 16),
            secs: toFiniteOrNull(z.secs ?? z.time) ?? 0,
          };
        }
        return { id: "", secs: toFiniteOrNull(z) ?? 0 };
      });

      const eccentricStrainIndex =
        toFiniteOrNull(act.EccentricStrainIndex) ??
        toFiniteOrNull(telemetryJson?.strain);
      const ppgEffectiveTut =
        toFiniteOrNull(act.PpgEffectiveTut) ??
        toFiniteOrNull(telemetryJson?.tut);

      return {
        id: sanitizeText(act.id ?? "", 64),
        type: sanitizeText(act.type ?? "Workout", 40),
        name: sanitizeText(act.name ?? "", 140),
        start_date_local: sanitizeText(
          act.start_date_local ?? act.start_date ?? "",
          32
        ),
        moving_time: toFiniteOrNull(act.moving_time) ?? 0,
        elapsed_time: toFiniteOrNull(act.elapsed_time),
        distance: toFiniteOrNull(act.distance),
        icu_training_load: toFiniteOrNull(act.icu_training_load),
        icu_joules: toFiniteOrNull(act.icu_joules),
        work: toFiniteOrNull(act.work),
        average_watts: toFiniteOrNull(act.average_watts ?? act.icu_average_watts),
        icu_weighted_avg_watts: toFiniteOrNull(
          act.icu_weighted_avg_watts ?? act.icu_normalized_watts
        ),
        icu_intensity: toFiniteOrNull(act.icu_intensity),
        decoupling: toFiniteOrNull(act.decoupling),
        zone_times: zoneTimes,
        hr_zone_times: Array.isArray(act.icu_hr_zone_times)
          ? act.icu_hr_zone_times.map((v) => toFiniteOrNull(v) ?? 0)
          : [],
        EccentricStrainIndex: eccentricStrainIndex,
        PpgEffectiveTut: ppgEffectiveTut,
        StrengthCompliancePct: toFiniteOrNull(act.StrengthCompliancePct),
        telemetryJson,
      };
    })
    .sort((a, b) =>
      String(a.start_date_local).localeCompare(String(b.start_date_local))
    );
}

/**
 * Récupère les événements planifiés (`GET /api/v1/athlete/{id}/events`) et
 * sépare les événements gérés par WebPlanner (`webplanner:*`) des manuels tiers verrouillés.
 */
export async function fetchPlannedEventsWindow({
  athleteId = "0",
  apiKey,
  oldest,
  newest,
  fetchImpl = globalThis.fetch,
  timeoutMs = 15000,
  maxRetries = 3,
} = {}) {
  const aid = normalizeAthleteId(athleteId);
  const authHeader = buildBasicAuthHeader(apiKey);
  const win = resolveDateWindow(oldest, newest, new Date(), 28);

  const raw = await fetchJsonWithBackoff(
    `${INTERVALS_BASE_URL}/athlete/${aid}/events?oldest=${win.oldest}&newest=${win.newest}`,
    {
      method: "GET",
      headers: { Authorization: authHeader, Accept: "application/json" },
    },
    { fetchImpl, timeoutMs, maxRetries }
  );

  const list = Array.isArray(raw) ? raw : [];
  return list
    .filter((ev) => ev && typeof ev === "object" && !Array.isArray(ev))
    .map((ev) => {
      const externalId =
        typeof ev.external_id === "string" ? ev.external_id.trim() : "";
      const isManagedByWebPlanner = externalId.startsWith(
        WEBPLANNER_EXTERNAL_PREFIX
      );

      return {
        id: ev.id !== undefined && ev.id !== null ? String(ev.id) : "",
        uid: sanitizeText(ev.uid ?? "", 64),
        category: sanitizeText(ev.category ?? "WORKOUT", 32),
        type: sanitizeText(ev.type ?? "", 40),
        name: sanitizeText(ev.name ?? "", 160),
        description: sanitizeMultilineText(ev.description, 4000),
        start_date_local: sanitizeText(ev.start_date_local ?? "", 32),
        moving_time: toFiniteOrNull(ev.moving_time),
        icu_training_load: toFiniteOrNull(ev.icu_training_load),
        external_id: externalId,
        isManagedByWebPlanner,
        lockedManual: !isManagedByWebPlanner,
      };
    })
    .sort((a, b) =>
      String(a.start_date_local).localeCompare(String(b.start_date_local))
    );
}

/**
 * Calcule la médiane d'un tableau numérique non vide.
 * @param {number[]} values
 * @returns {number | null}
 */
function computeMedian(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Calcule médiane et MAD (`median(|x_i - median|)`) arrondies au centième.
 * @param {number[]} values
 */
function computeMedianAndMad(values) {
  const valid = values.filter((v) => typeof v === "number" && Number.isFinite(v));
  if (!valid.length) {
    return { count: 0, median: null, mad: null, latest: null };
  }
  const med = computeMedian(valid);
  const deviations = valid.map((v) => Math.abs(v - /** @type {number} */ (med)));
  const mad = computeMedian(deviations);
  return {
    count: valid.length,
    median: Math.round(/** @type {number} */ (med) * 100) / 100,
    mad: Math.round(/** @type {number} */ (mad) * 100) / 100,
    latest: Math.round(valid[valid.length - 1] * 100) / 100,
  };
}

/**
 * Construit un `horizon_snapshot` de repli autonome sur 90 jours (Mode Van sans PC).
 * @param {object} [params]
 * @param {Array<Record<string, any>>} [params.activities=[]]
 * @param {Array<Record<string, any>>} [params.wellness=[]]
 * @param {Record<string, any> | null} [params.profile=null]
 * @param {Date | string} [params.now=new Date()]
 */
export function buildFallbackHorizonSnapshot90d({
  activities = [],
  wellness = [],
  profile = null,
  now = new Date(),
} = {}) {
  const nowDate = now instanceof Date ? now : new Date(now);
  const safeNow = Number.isNaN(nowDate.getTime()) ? new Date() : nowDate;
  const endYmd = toIsoDate(safeNow);

  const cutoff60 = new Date(`${endYmd}T00:00:00Z`);
  cutoff60.setUTCDate(cutoff60.getUTCDate() - 60);
  const cutoff60Ymd = cutoff60.toISOString().slice(0, 10);

  const cutoff90 = new Date(`${endYmd}T00:00:00Z`);
  cutoff90.setUTCDate(cutoff90.getUTCDate() - 90);
  const cutoff90Ymd = cutoff90.toISOString().slice(0, 10);

  const sortedWellness = (Array.isArray(wellness) ? wellness : [])
    .filter((w) => w && typeof w.id === "string" && w.id >= cutoff90Ymd)
    .sort((a, b) => a.id.localeCompare(b.id));

  const wellness60 = sortedWellness.filter((w) => w.id >= cutoff60Ymd);
  const latestWellness =
    sortedWellness.length > 0 ? sortedWellness[sortedWellness.length - 1] : null;

  const biomarkerSpecs = [
    ["hrv", (w) => toFiniteOrNull(w.hrv)],
    ["restingHR", (w) => toFiniteOrNull(w.restingHR)],
    [
      "sleepHours",
      (w) => {
        const s = toFiniteOrNull(w.sleepSecs);
        return s !== null && s > 0 ? s / 3600 : null;
      },
    ],
    ...CUSTOM_WELLNESS_FIELDS.map((field) => [
      field,
      (w) => toFiniteOrNull(w[field]),
    ]),
  ];

  /** @type {Record<string, { count: number, median: number | null, mad: number | null, latest: number | null }>} */
  const biomarkers60d = {};
  for (const [key, extractor] of biomarkerSpecs) {
    const series = wellness60
      .map(extractor)
      .filter((v) => v !== null);
    biomarkers60d[key] = computeMedianAndMad(
      /** @type {number[]} */ (series)
    );
  }

  const acts90 = (Array.isArray(activities) ? activities : []).filter((a) => {
    const d = String(a?.start_date_local ?? "").slice(0, 10);
    return d >= cutoff90Ymd && d <= endYmd;
  });

  let totalMovingSec = 0;
  let totalTss = 0;
  let maxSessionLoad = 0;
  let maxDurationMin = 0;
  let maxEccentricStrain = 0;
  /** @type {Record<string, number>} */
  const sessionsByType = {};

  for (const act of acts90) {
    const moving = toFiniteOrNull(act.moving_time) ?? 0;
    const tss = toFiniteOrNull(act.icu_training_load) ?? 0;
    const strain = toFiniteOrNull(act.EccentricStrainIndex) ?? 0;
    const sport = sanitizeText(act.type ?? "Workout", 40) || "Workout";

    totalMovingSec += moving;
    totalTss += tss;
    if (tss > maxSessionLoad) maxSessionLoad = tss;
    if (moving / 60 > maxDurationMin) maxDurationMin = moving / 60;
    if (strain > maxEccentricStrain) maxEccentricStrain = strain;
    sessionsByType[sport] = (sessionsByType[sport] ?? 0) + 1;
  }

  const weeksDenominator = 90 / 7;
  const hgValues = wellness60
    .flatMap((w) => [
      toFiniteOrNull(w.HandgripGauche),
      toFiniteOrNull(w.HandgripDroit),
    ])
    .filter((v) => v !== null);

  return {
    source: "intervals_api_90d",
    generatedAt: safeNow.toISOString(),
    windowDays: 90,
    baselineDays: 60,
    profile: profile
      ? {
          weightKg: toFiniteOrNull(profile.weightKg),
          ftpW: toFiniteOrNull(profile.ftpW),
        }
      : null,
    currentLoad: {
      date: latestWellness?.id ?? null,
      ctl: toFiniteOrNull(latestWellness?.ctl),
      atl: toFiniteOrNull(latestWellness?.atl),
      tsb: toFiniteOrNull(latestWellness?.tsb),
      rampRate: toFiniteOrNull(latestWellness?.rampRate),
    },
    biomarkers60d,
    weeklyVolume: {
      totalActivities90d: acts90.length,
      avgWeeklyHours:
        Math.round((totalMovingSec / 3600 / weeksDenominator) * 100) / 100,
      avgWeeklyLoad: Math.round((totalTss / weeksDenominator) * 10) / 10,
      sessionsByType,
    },
    recentRecords: {
      maxSessionLoad: Math.round(maxSessionLoad * 10) / 10,
      longestSessionMin: Math.round(maxDurationMin),
      maxEccentricStrain: Math.round(maxEccentricStrain * 10) / 10,
      maxHandgripKg: hgValues.length
        ? Math.max(.../** @type {number[]} */ (hgValues))
        : null,
      latestActivityDate:
        acts90.length > 0
          ? String(acts90[acts90.length - 1].start_date_local ?? "").slice(0, 10)
          : null,
    },
  };
}

/**
 * Construit un `external_id` déterministe `webplanner:<YYYY-MM-DD>:<slot>`.
 * @param {Record<string, any>} item
 * @param {number} [index=0]
 * @returns {string}
 */
function resolveWebPlannerExternalId(item, index = 0) {
  const existingExt =
    typeof item.external_id === "string" ? item.external_id.trim() : "";
  if (/^webplanner:\d{4}-\d{2}-\d{2}:[A-Za-z0-9_-]+$/.test(existingExt)) {
    return existingExt;
  }

  const rawDate = String(item.start_date_local ?? item.date ?? "").slice(0, 10);
  const datePart = ISO_DATE_RE.test(rawDate)
    ? rawDate
    : toIsoDate(new Date());

  const hasExplicitSlot =
    (typeof item.slot === "string" && item.slot.trim().length > 0) ||
    (typeof item.id === "string" && item.id.trim().length > 0);
  const rawSlot = String(
    item.slot ?? item.id ?? item.kind ?? item.type ?? `s${index + 1}`
  )
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const baseSlot = rawSlot || `s${index + 1}`;
  const slotPart =
    !hasExplicitSlot && index > 0 && !baseSlot.endsWith(`-s${index + 1}`)
      ? `${baseSlot}-s${index + 1}`
      : baseSlot;

  return `${WEBPLANNER_EXTERNAL_PREFIX}${datePart}:${slotPart}`;
}

/**
 * Détermine si un item brouillon est un protocole non-ergomètre (`NOTE` par défaut).
 * @param {Record<string, any>} item
 * @returns {boolean}
 */
function isProtocolItem(item) {
  if (item.forceWorkoutCategory === true) return false;
  if (String(item.category ?? "").toUpperCase() === "NOTE") return true;
  if (String(item.category ?? "").toUpperCase() === "WORKOUT") return false;

  const kind = String(item.kind ?? item.domain ?? item.app ?? "")
    .trim()
    .toLowerCase();
  const type = String(item.type ?? "").trim().toLowerCase();
  return PROTOCOL_KINDS.has(kind) || PROTOCOL_KINDS.has(type);
}

/**
 * Formate un item brouillon WebPlanner en événement compatible Intervals.icu `bulk?upsert=true`.
 * @param {Record<string, any>} item
 * @param {number} [index=0]
 */
export function formatDraftItemToIntervalEvent(item, index = 0) {
  if (!item || typeof item !== "object") {
    throw new Error("Item de brouillon hebdomadaire invalide.");
  }

  const clean = sanitizeJsonValue(item);
  const external_id = resolveWebPlannerExternalId(clean, index);
  const datePart = external_id.slice(WEBPLANNER_EXTERNAL_PREFIX.length, WEBPLANNER_EXTERNAL_PREFIX.length + 10);
  const rawStart = String(clean.start_date_local ?? "").trim();
  const start_date_local = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?/.test(rawStart)
    ? rawStart.length === 16
      ? `${rawStart}:00`
      : rawStart.slice(0, 19)
    : `${datePart}T${String(clean.time ?? "08:00:00").slice(0, 8)}`;

  const protocol = isProtocolItem(clean);
  const baseName = sanitizeText(clean.name ?? clean.title ?? "Séance WebPlanner", 140);
  const baseDesc = sanitizeMultilineText(clean.description ?? clean.workout_doc ?? "", 3800);

  if (protocol) {
    const key = String(clean.app ?? clean.kind ?? clean.type ?? "")
      .trim()
      .toLowerCase();
    const sisterApp = PROTOCOL_APP_MAP[key] ?? null;
    const rawSisterUrl =
      clean.sisterUrl ?? (sisterApp ? DEFAULT_SISTER_APP_URLS[sisterApp] : "");
    let sisterUrl = "";
    if (typeof rawSisterUrl === "string" && rawSisterUrl.trim().length > 0) {
      try {
        const parsedUrl = new URL(rawSisterUrl.trim());
        if (
          parsedUrl.protocol === "https:" &&
          !parsedUrl.username &&
          !parsedUrl.password
        ) {
          sisterUrl = parsedUrl.toString();
        }
      } catch {
        sisterUrl = "";
      }
    }
    const name = baseName.startsWith("[PROTOCOLE]")
      ? baseName
      : `[PROTOCOLE] ${baseName}`;
    const linkLine =
      sisterUrl && !baseDesc.includes(sisterUrl)
        ? `\n\nPWA associée : ${sisterUrl}`
        : "";

    return {
      category: "NOTE",
      start_date_local,
      name,
      description: `${baseDesc}${linkLine}`.trim(),
      external_id,
    };
  }

  const movingTime = Math.max(
    60,
    Math.round(
      toFiniteOrNull(clean.moving_time) ??
        (toFiniteOrNull(clean.durationMin) ?? 45) * 60
    )
  );
  const load = toFiniteOrNull(clean.icu_training_load ?? clean.estimatedLoad);

  return {
    category: "WORKOUT",
    type: sanitizeText(clean.type ?? "Ride", 40) || "Ride",
    start_date_local,
    name: baseName,
    description: baseDesc,
    moving_time: movingTime,
    ...(load !== null ? { icu_training_load: Math.round(load) } : {}),
    external_id,
  };
}

/**
 * Calcule le différentiel calendrier entre brouillon local et événements distants.
 * Garde-fou absolu : seuls les événements avec `external_id` commençant par `"webplanner:"`
 * peuvent figurer dans `toDelete` ou être remplacés ; les événements manuels tiers restent intouchés.
 * @param {Array<Record<string, any>>} draftItems
 * @param {Array<Record<string, any>>} [existingRemoteEvents=[]]
 */
export function computeCalendarDiff(draftItems = [], existingRemoteEvents = []) {
  const extIdCounts = new Map();
  const formattedDrafts = (Array.isArray(draftItems) ? draftItems : [])
    .filter((item) => item && item.lockedManual !== true)
    .map((item, idx) => {
      const ev = formatDraftItemToIntervalEvent(item, idx);
      const count = (extIdCounts.get(ev.external_id) ?? 0) + 1;
      extIdCounts.set(ev.external_id, count);
      if (count > 1) {
        ev.external_id = `${ev.external_id}-${count}`;
      }
      return ev;
    });

  /** @type {Map<string, Record<string, any>>} */
  const managedRemoteByExtId = new Map();
  /** @type {Array<Record<string, any>>} */
  const untouchedManual = [];

  for (const ev of Array.isArray(existingRemoteEvents) ? existingRemoteEvents : []) {
    if (!ev || typeof ev !== "object") continue;
    const extId =
      typeof ev.external_id === "string" ? ev.external_id.trim() : "";
    if (extId.startsWith(WEBPLANNER_EXTERNAL_PREFIX)) {
      managedRemoteByExtId.set(extId, ev);
    } else {
      untouchedManual.push(ev);
    }
  }

  const draftExtIds = new Set();
  /** @type {Array<Record<string, any>>} */
  const toUpsert = [];

  for (const draftEv of formattedDrafts) {
    draftExtIds.add(draftEv.external_id);
    const remote = managedRemoteByExtId.get(draftEv.external_id);
    if (!remote) {
      toUpsert.push(draftEv);
      continue;
    }

    const same =
      remote.category === draftEv.category &&
      (remote.type ?? "") === (draftEv.type ?? "") &&
      String(remote.start_date_local ?? "").slice(0, 19) ===
        draftEv.start_date_local &&
      (remote.name ?? "") === draftEv.name &&
      (remote.description ?? "") === draftEv.description &&
      (toFiniteOrNull(remote.moving_time) ?? null) ===
        (toFiniteOrNull(draftEv.moving_time) ?? null) &&
      (toFiniteOrNull(remote.icu_training_load) ?? null) ===
        (toFiniteOrNull(draftEv.icu_training_load) ?? null);

    if (!same) {
      toUpsert.push(draftEv);
    }
  }

  /** @type {Array<Record<string, any>>} */
  const toDelete = [];
  for (const [extId, remote] of managedRemoteByExtId.entries()) {
    if (!extId.startsWith(WEBPLANNER_EXTERNAL_PREFIX)) continue;
    if (!draftExtIds.has(extId)) {
      toDelete.push(remote);
    }
  }

  return {
    toUpsert,
    toDelete,
    untouchedManual,
  };
}

/**
 * Synchronise le brouillon hebdomadaire vers Intervals.icu (`events/bulk?upsert=true` +
 * suppression exclusive des `webplanner:*` obsolètes) avec repli `outbox` hors-ligne.
 */
export async function pushWeeklyDraftToIntervals({
  athleteId = "0",
  apiKey,
  draftItems = [],
  existingRemoteEvents = [],
  outbox = null,
  weekKey = "",
  fetchImpl = globalThis.fetch,
  timeoutMs = 15000,
  maxRetries = 3,
} = {}) {
  const aid = normalizeAthleteId(athleteId);
  const authHeader = buildBasicAuthHeader(apiKey);
  const diff = computeCalendarDiff(draftItems, existingRemoteEvents);

  let upsertSucceeded = diff.toUpsert.length === 0;
  const deletedIds = [];
  const deletedExtIds = new Set();

  try {
    let upserted = [];
    if (diff.toUpsert.length > 0) {
      const res = await fetchJsonWithBackoff(
        `${INTERVALS_BASE_URL}/athlete/${aid}/events/bulk?upsert=true`,
        {
          method: "POST",
          headers: {
            Authorization: authHeader,
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          body: JSON.stringify(diff.toUpsert),
        },
        { fetchImpl, timeoutMs, maxRetries }
      );
      upserted = Array.isArray(res) ? res : [];
      upsertSucceeded = true;
    }

    for (const remoteEv of diff.toDelete) {
      const extId =
        typeof remoteEv?.external_id === "string"
          ? remoteEv.external_id.trim()
          : "";
      if (!extId.startsWith(WEBPLANNER_EXTERNAL_PREFIX)) {
        continue;
      }
      if (remoteEv.id === undefined || remoteEv.id === null || remoteEv.id === "") {
        continue;
      }
      try {
        await fetchJsonWithBackoff(
          `${INTERVALS_BASE_URL}/athlete/${aid}/events/${encodeURIComponent(String(remoteEv.id))}`,
          {
            method: "DELETE",
            headers: { Authorization: authHeader, Accept: "application/json" },
          },
          { fetchImpl, timeoutMs, maxRetries }
        );
      } catch (delErr) {
        const isNotFound =
          delErr?.status === 404 ||
          /\bErreur HTTP 404\b/.test(String(delErr?.message ?? ""));
        if (!isNotFound) {
          throw delErr;
        }
      }
      deletedIds.push(String(remoteEv.id));
      deletedExtIds.add(extId);
    }

    return {
      ok: true,
      queuedOffline: false,
      upsertedCount: diff.toUpsert.length,
      deletedCount: deletedIds.length,
      untouchedManualCount: diff.untouchedManual.length,
      upserted,
      deletedIds,
      diff,
    };
  } catch (err) {
    if (outbox && typeof outbox.enqueueOutbox === "function") {
      const remainingToUpsert = upsertSucceeded ? [] : diff.toUpsert;
      const remainingToDelete = diff.toDelete
        .filter((ev) => {
          const extId = String(ev?.external_id ?? "").trim();
          return (
            extId.startsWith(WEBPLANNER_EXTERNAL_PREFIX) &&
            !deletedExtIds.has(extId)
          );
        })
        .map((ev) => ({ id: ev.id, external_id: ev.external_id }));

      const firstDate =
        remainingToUpsert[0]?.start_date_local?.slice(0, 10) ??
        diff.toUpsert[0]?.start_date_local?.slice(0, 10) ??
        toIsoDate(new Date());
      const batchId = weekKey
        ? `${WEBPLANNER_EXTERNAL_PREFIX}batch:${weekKey}`
        : `${WEBPLANNER_EXTERNAL_PREFIX}batch:${firstDate}:${remainingToUpsert.length}`;

      const outboxEntry = await outbox.enqueueOutbox({
        external_id: batchId,
        kind: "weekly_draft_sync",
        athleteId: decodeURIComponent(aid),
        weekKey: weekKey || null,
        toUpsert: remainingToUpsert,
        toDelete: remainingToDelete,
      });

      return {
        ok: false,
        queuedOffline: true,
        outboxEntry,
        diff,
        error: err instanceof Error ? err.message : String(err),
      };
    }

    throw err;
  }
}

/**
 * Décale une date ISO `YYYY-MM-DD` de `deltaDays` jours.
 * @param {string} ymd
 * @param {number} deltaDays
 * @returns {string}
 */
function addDaysIso(ymd, deltaDays) {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + deltaDays);
  return d.toISOString().slice(0, 10);
}

/**
 * Synchronise la base locale IndexedDB avec Intervals.icu :
 * - Backfill initial complet (`fullBackfillDays = 365j` activités, `wellnessDays = 180j` wellness)
 * - Puis synchronisation incrémentale rapide depuis `max(lastActivityDate - 7j, today - 14j)`
 * - Recalcule l'empreinte hebdomadaire réelle (`computeAthleteWeeklyFootprint`) et met à jour `horizon_snapshot`.
 *
 * @param {object} params
 * @param {string | number} [params.athleteId="0"]
 * @param {string} params.apiKey
 * @param {string} [params.todayIso]
 * @param {object} params.storageApi Instance issue de `createPlannerStorage` (ou export par défaut).
 * @param {number} [params.fullBackfillDays=365]
 * @param {number} [params.wellnessDays=180]
 * @param {typeof globalThis.fetch} [params.fetchImpl=globalThis.fetch]
 * @param {(progress: Record<string, unknown>) => void} [params.onProgress=null]
 * @param {number} [params.timeoutMs=20000]
 * @param {number} [params.maxRetries=3]
 */
export async function syncIntervalsDatabase({
  athleteId = "0",
  apiKey,
  todayIso,
  storageApi,
  fullBackfillDays = 365,
  wellnessDays = 180,
  syncCloudState = true,
  driveSyncInstance = null,
  driveWebhookUrl = "",
  driveSecret = "",
  fetchImpl = globalThis.fetch,
  onProgress = null,
  timeoutMs = 20000,
  maxRetries = 3,
} = {}) {
  if (
    !storageApi ||
    typeof storageApi.getIntervalsSyncMeta !== "function" ||
    typeof storageApi.upsertIntervalsActivities !== "function" ||
    typeof storageApi.upsertIntervalsWellness !== "function"
  ) {
    throw new Error("`storageApi` complet requis pour syncIntervalsDatabase.");
  }

  const today = todayIso ? toIsoDate(todayIso) : toIsoDate(new Date());
  const meta = await storageApi.getIntervalsSyncMeta();
  const needsBackfill =
    !meta ||
    !meta.backfillCompleted ||
    (Number(meta.totalActivities) || 0) <= 0;

  let mode = "backfill";
  let oldestActivities;
  let oldestWellness;

  if (needsBackfill) {
    oldestActivities = addDaysIso(
      today,
      -Math.max(14, Math.round(Number(fullBackfillDays) || 365))
    );
    oldestWellness = addDaysIso(
      today,
      -Math.max(14, Math.round(Number(wellnessDays) || 180))
    );
  } else {
    mode = "incremental";
    const minWindow = addDaysIso(today, -14);
    const actFloor = meta.lastActivityDate
      ? addDaysIso(String(meta.lastActivityDate).slice(0, 10), -7)
      : minWindow;
    const wellFloor = meta.lastWellnessDate
      ? addDaysIso(String(meta.lastWellnessDate).slice(0, 10), -7)
      : minWindow;
    oldestActivities = actFloor > minWindow ? actFloor : minWindow;
    oldestWellness = wellFloor > minWindow ? wellFloor : minWindow;
  }

  const futureEventsNewest = addDaysIso(today, 14);
  if (typeof onProgress === "function") {
    onProgress({
      stage: "fetching",
      mode,
      oldestActivities,
      oldestWellness,
      newest: today,
    });
  }

  const [profile, wellness, activities, plannedEvents] = await Promise.all([
    fetchAthleteProfile({ athleteId, apiKey, fetchImpl, timeoutMs, maxRetries }),
    fetchWellnessWindow({
      athleteId,
      apiKey,
      oldest: oldestWellness,
      newest: today,
      fetchImpl,
      timeoutMs,
      maxRetries,
    }),
    fetchActivitiesWindow({
      athleteId,
      apiKey,
      oldest: oldestActivities,
      newest: today,
      fetchImpl,
      timeoutMs,
      maxRetries,
    }),
    fetchPlannedEventsWindow({
      athleteId,
      apiKey,
      oldest: today,
      newest: futureEventsNewest,
      fetchImpl,
      timeoutMs,
      maxRetries,
    }),
  ]);

  if (typeof onProgress === "function") {
    onProgress({
      stage: "persisting",
      mode,
      activitiesFetched: activities.length,
      wellnessFetched: wellness.length,
    });
  }

  await storageApi.upsertIntervalsActivities(activities);
  await storageApi.upsertIntervalsWellness(wellness);

  const [allActivities, allWellness, existingSnap] = await Promise.all([
    storageApi.listIntervalsActivities(),
    storageApi.listIntervalsWellness(),
    typeof storageApi.getSnapshot === "function"
      ? storageApi.getSnapshot("horizon_snapshot")
      : Promise.resolve(null),
  ]);

  const athleteFootprint = computeAthleteWeeklyFootprint(allActivities, {
    lookbackWeeks: 8,
    nowIso: today,
  });

  const localSnapData = buildFallbackHorizonSnapshot90d({
    activities: allActivities,
    wellness: allWellness,
    profile,
    now: `${today}T12:00:00Z`,
  });
  localSnapData.athleteFootprint = athleteFootprint;

  let savedSnapshot = existingSnap;
  if (typeof storageApi.saveSnapshot === "function") {
    const hasRecentDuckDb =
      existingSnap &&
      (existingSnap.source === "duckdb_long_term" ||
        existingSnap.source === "duckdb") &&
      existingSnap.data &&
      typeof existingSnap.data === "object";

    if (!hasRecentDuckDb) {
      savedSnapshot = await storageApi.saveSnapshot({
        snapshotKey: "horizon_snapshot",
        source: "intervals_db_local",
        updatedAt: localSnapData.generatedAt,
        data: localSnapData,
      });
    } else {
      const mergedBiomarkers = { ...(existingSnap.data.biomarkers60d ?? {}) };
      for (const [k, v] of Object.entries(localSnapData.biomarkers60d ?? {})) {
        if (v && v.count > 0 && (!mergedBiomarkers[k] || v.count >= mergedBiomarkers[k].count)) {
          mergedBiomarkers[k] = v;
        }
      }
      savedSnapshot = await storageApi.saveSnapshot({
        snapshotKey: "horizon_snapshot",
        source: existingSnap.source,
        updatedAt: localSnapData.generatedAt,
        data: {
          ...existingSnap.data,
          currentLoad:
            localSnapData.currentLoad?.date
              ? localSnapData.currentLoad
              : existingSnap.data.currentLoad,
          biomarkers60d: mergedBiomarkers,
          athleteFootprint,
        },
      });
    }
  }

  const latestActivityDate =
    allActivities.length > 0
      ? String(
          allActivities[allActivities.length - 1].start_date_local ?? ""
        ).slice(0, 10)
      : meta?.lastActivityDate ?? null;
  const latestWellnessDate =
    allWellness.length > 0
      ? String(allWellness[allWellness.length - 1].id ?? "")
      : meta?.lastWellnessDate ?? null;

  const syncMeta = await storageApi.saveIntervalsSyncMeta({
    backfillCompleted: true,
    lastMode: mode,
    lastSyncAt: new Date().toISOString(),
    lastActivityDate: latestActivityDate || null,
    lastWellnessDate: latestWellnessDate || null,
    totalActivities: allActivities.length,
    totalWellnessDays: allWellness.length,
  });

  let cloudSync = null;
  if (syncCloudState && typeof storageApi.mergeCloudSyncBundle === "function") {
    try {
      const pulled = await pullCloudStateFromIntervals({
        athleteId,
        apiKey,
        driveSyncInstance,
        driveWebhookUrl,
        driveSecret,
        fetchImpl,
        timeoutMs: Math.min(timeoutMs, 15000),
        maxRetries,
      });
      if (pulled.found && pulled.bundle) {
        const mergeRes = await storageApi.mergeCloudSyncBundle(pulled.bundle);
        cloudSync = {
          ok: true,
          found: true,
          source: pulled.source,
          updatedAt: pulled.updatedAt,
          mergeRes,
        };
      } else {
        cloudSync = { ok: true, found: false, source: "none" };
      }
    } catch (err) {
      cloudSync = {
        ok: false,
        found: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  return {
    mode,
    profile,
    activitiesFetched: activities.length,
    wellnessFetched: wellness.length,
    totalActivities: allActivities.length,
    totalWellnessDays: allWellness.length,
    plannedEvents,
    athleteFootprint,
    snapshot: savedSnapshot,
    syncMeta,
    cloudSync,
  };
}

const FORBIDDEN_CLOUD_FIELDS = new Set([
  "INTERVALS_API_KEY",
  "GEMINI_API_KEY",
  "DRIVE_WEBHOOK_SECRET",
  "apiKey",
  "secret",
  "password",
]);

function scrubCloudSecrets(value, depth = 0) {
  if (depth > 40 || value === null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => scrubCloudSecrets(item, depth + 1));
  }
  const out = {};
  for (const key of Object.keys(value)) {
    if (DANGEROUS_KEYS.has(key) || FORBIDDEN_CLOUD_FIELDS.has(key)) continue;
    out[key] = scrubCloudSecrets(value[key], depth + 1);
  }
  return out;
}

function extractCloudBundleFromNoteDescription(description) {
  if (typeof description !== "string" || !description) return null;
  const startIdx = description.indexOf(CLOUD_JSON_START);
  const endIdx = description.indexOf(CLOUD_JSON_END);
  if (startIdx === -1 || endIdx === -1 || endIdx <= startIdx) return null;
  const jsonText = description
    .slice(startIdx + CLOUD_JSON_START.length, endIdx)
    .trim();
  if (!jsonText) return null;
  try {
    const parsed = sanitizeJsonValue(JSON.parse(jsonText));
    if (
      parsed &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      parsed.schema === CLOUD_SYNC_SCHEMA
    ) {
      return scrubCloudSecrets(parsed);
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Pousse le bundle de synchronisation WebPlanner (`webplanner_cloud_v1`) vers la note
 * sentinelle Intervals.icu `2099-12-31` (`webplanner:cloud_state:v1`) et en backup Drive optionnel.
 */
export async function pushCloudStateToIntervals({
  athleteId = "0",
  apiKey,
  cloudBundle,
  driveSyncInstance = null,
  driveWebhookUrl = "",
  driveSecret = "",
  fetchImpl = globalThis.fetch,
  timeoutMs = 15000,
  maxRetries = 3,
} = {}) {
  const aid = normalizeAthleteId(athleteId);
  const authHeader = buildBasicAuthHeader(apiKey);
  const cleanBundle = scrubCloudSecrets(sanitizeJsonValue(cloudBundle));
  if (
    !cleanBundle ||
    typeof cleanBundle !== "object" ||
    cleanBundle.schema !== CLOUD_SYNC_SCHEMA
  ) {
    throw new Error("`cloudBundle` valide (schema webplanner_cloud_v1) requis.");
  }

  const encoder = new TextEncoder();
  let serialized = JSON.stringify(cleanBundle);
  if (encoder.encode(serialized).byteLength > MAX_CLOUD_NOTE_BYTES) {
    const trimmed = {
      ...cleanBundle,
      recentDrafts: Array.isArray(cleanBundle.recentDrafts)
        ? cleanBundle.recentDrafts.slice(0, 1)
        : [],
    };
    serialized = JSON.stringify(trimmed);
  }
  const description = `${CLOUD_JSON_START}\n${serialized}\n${CLOUD_JSON_END}`;
  const byteLength = encoder.encode(description).byteLength;
  if (byteLength > MAX_CLOUD_NOTE_BYTES) {
    throw new Error(
      `Bundle cloud trop volumineux (${byteLength} octets > ${MAX_CLOUD_NOTE_BYTES}).`
    );
  }

  const sentinelEvent = {
    category: "NOTE",
    type: "Note",
    start_date_local: CLOUD_STATE_SENTINEL_DATE,
    name: "[WEBPLANNER_SYNC_STATE]",
    external_id: CLOUD_STATE_EXTERNAL_ID,
    description,
  };

  await fetchJsonWithBackoff(
    `${INTERVALS_BASE_URL}/athlete/${aid}/events/bulk?upsert=true`,
    {
      method: "POST",
      headers: {
        Authorization: authHeader,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify([sentinelEvent]),
    },
    { fetchImpl, timeoutMs, maxRetries }
  );

  let driveBackedUp = false;
  let driveError = null;
  if (typeof driveWebhookUrl === "string" && driveWebhookUrl.trim()) {
    try {
      const pushFn =
        driveSyncInstance &&
        typeof driveSyncInstance.pushJsonSnapshotToDrive === "function"
          ? driveSyncInstance.pushJsonSnapshotToDrive
          : pushJsonSnapshotToDrive;
      await pushFn({
        webhookUrl: driveWebhookUrl.trim(),
        secret: driveSecret,
        snapshotKey: "webplanner_cloud_state",
        payload: cleanBundle,
        fetchImpl,
      });
      driveBackedUp = true;
    } catch (err) {
      driveError = err instanceof Error ? err.message : String(err);
    }
  }

  return {
    ok: true,
    updatedAt: cleanBundle.updatedAt ?? new Date().toISOString(),
    byteLength,
    intervalsSynced: true,
    driveBackedUp,
    driveError,
  };
}

/**
 * Récupère le bundle de synchronisation WebPlanner (`webplanner_cloud_v1`) depuis
 * la note sentinelle Intervals.icu (`2099-12-31`) et Google Drive (si configuré),
 * en retenant la version au `updatedAt` le plus récent.
 */
export async function pullCloudStateFromIntervals({
  athleteId = "0",
  apiKey,
  driveSyncInstance = null,
  driveWebhookUrl = "",
  driveSecret = "",
  fetchImpl = globalThis.fetch,
  timeoutMs = 15000,
  maxRetries = 3,
} = {}) {
  const aid = normalizeAthleteId(athleteId);
  const authHeader = buildBasicAuthHeader(apiKey);

  let intervalsBundle = null;
  try {
    const rawEvents = await fetchJsonWithBackoff(
      `${INTERVALS_BASE_URL}/athlete/${aid}/events?oldest=2099-12-30&newest=2099-12-31`,
      {
        method: "GET",
        headers: { Authorization: authHeader, Accept: "application/json" },
      },
      { fetchImpl, timeoutMs, maxRetries }
    );
    const list = Array.isArray(rawEvents) ? rawEvents : [];
    const sentinel = list.find(
      (ev) =>
        ev &&
        (ev.external_id === CLOUD_STATE_EXTERNAL_ID ||
          ev.name === "[WEBPLANNER_SYNC_STATE]")
    );
    if (sentinel?.description) {
      intervalsBundle = extractCloudBundleFromNoteDescription(
        String(sentinel.description)
      );
    }
  } catch (err) {
    if (!(typeof driveWebhookUrl === "string" && driveWebhookUrl.trim())) {
      throw err;
    }
  }

  let driveBundle = null;
  if (typeof driveWebhookUrl === "string" && driveWebhookUrl.trim()) {
    try {
      const pullFn =
        driveSyncInstance &&
        typeof driveSyncInstance.pullJsonSnapshotFromDrive === "function"
          ? driveSyncInstance.pullJsonSnapshotFromDrive
          : pullJsonSnapshotFromDrive;
      const dRes = await pullFn({
        webhookUrl: driveWebhookUrl.trim(),
        secret: driveSecret,
        snapshotKey: "webplanner_cloud_state",
        fetchImpl,
      });
      const candidate = sanitizeJsonValue(dRes?.data);
      if (
        dRes?.found &&
        candidate &&
        typeof candidate === "object" &&
        candidate.schema === CLOUD_SYNC_SCHEMA
      ) {
        driveBundle = scrubCloudSecrets(candidate);
      }
    } catch {
      // Fallback silencieux si Drive indisponible
    }
  }

  if (!intervalsBundle && !driveBundle) {
    return { found: false, source: "none", bundle: null, updatedAt: null };
  }

  const iMs = Date.parse(String(intervalsBundle?.updatedAt ?? "")) || 0;
  const dMs = Date.parse(String(driveBundle?.updatedAt ?? "")) || 0;
  const useDrive = Boolean(driveBundle && (!intervalsBundle || dMs > iMs));
  const chosen = useDrive ? driveBundle : intervalsBundle;

  return {
    found: true,
    source: useDrive ? "drive" : "intervals",
    bundle: chosen,
    updatedAt: chosen?.updatedAt ?? null,
  };
}
