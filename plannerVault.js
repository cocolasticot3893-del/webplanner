/**
 * Configuration du coffre-fort local pour WebPlanner.
 * Réutilise la fabrique partagée `createVault` (`./vault.js`) tout en conservant
 * 100 % des clés partagées `GLOBAL_ATHLETE_VAULT_V1` et `FLAT_KEYS`.
 */

import {
  VAULT_KEY,
  FLAT_KEYS,
  DEFAULT_VAULT,
  DEFAULT_SECRET_KEYS,
  copySafeProperties,
  normalizePositiveNumber,
  createVault,
} from "./vault.js";

const GITHUB_PAGES_ORIGIN = "https://cocolasticot3893-del.github.io";

export const SISTER_APP_KEYS = Object.freeze([
  "webstrength",
  "webbreath",
  "webrecovery",
  "webmental",
  "neuro-readiness",
  "wblt-ankle-pwa",
  "reset-t6t7-pwa",
  "tabatapro-pwa",
  "handgrip-pwa",
]);

/**
 * Carte par défaut des URLs des applications sœurs de l'écosystème 01_SPORT_BIO.
 * @type {Readonly<Record<string, string>>}
 */
export const DEFAULT_SISTER_APP_URLS = Object.freeze(
  Object.fromEntries(
    SISTER_APP_KEYS.map((app) => [app, `${GITHUB_PAGES_ORIGIN}/${app}/`])
  )
);

/** Alias pratique pour l'accès direct aux URLs par défaut. */
export const SISTER_APP_URLS = DEFAULT_SISTER_APP_URLS;

/**
 * Réglages physiologiques, biomécaniques et liens inter-apps propres à WebPlanner.
 */
export const PLANNER_VAULT_DEFAULTS = Object.freeze({
  LLM_MODEL: "auto",
  LLM_AUTO_FALLBACK: true,
  weightKg: 70,
  ftpW: 250,
  sv1W: 185,
  sv2W: 235,
  hrRestBpm: 48,
  hrMaxBpm: 188,
  hrSv1Bpm: 142,
  hrSv2Bpm: 168,
  wbltAsymAlertCm: 1.5,
  ankleStiffnessAlertScore: 4,
  SISTER_APP_URLS: DEFAULT_SISTER_APP_URLS,
});

/**
 * Valide et normalise une URL HTTPS d'application sœur (sans identifiants intégrés).
 * @param {unknown} rawUrl
 * @param {string} fallbackUrl
 * @returns {string}
 */
function normalizeSisterAppUrl(rawUrl, fallbackUrl) {
  if (typeof rawUrl !== "string" || rawUrl.trim().length === 0) {
    return fallbackUrl;
  }
  const trimmed = rawUrl.trim();
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return fallbackUrl;
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password) {
    return fallbackUrl;
  }
  return parsed.toString();
}

/**
 * Normalise la carte `SISTER_APP_URLS` en garantissant les 9 clés sœurs et des URLs HTTPS sûres.
 * @param {unknown} rawMap
 * @returns {Record<string, string>}
 */
export function normalizeSisterAppUrls(rawMap) {
  const safeInput = copySafeProperties(rawMap);
  /** @type {Record<string, string>} */
  const normalized = {};

  for (const appKey of SISTER_APP_KEYS) {
    normalized[appKey] = normalizeSisterAppUrl(
      safeInput[appKey],
      DEFAULT_SISTER_APP_URLS[appKey]
    );
  }

  return normalized;
}

/**
 * Normalise un entier positif borné.
 * @param {unknown} value
 * @param {number} fallback
 * @param {number} min
 * @param {number} max
 * @returns {number}
 */
function normalizeBoundedInt(value, fallback, min, max) {
  return Math.round(normalizePositiveNumber(value, fallback, min, max));
}

const GEMINI_MODEL_VALUE_RE = /^(auto|gemini-[a-zA-Z0-9._-]+)$/;

const PLANNER_NORMALIZERS = {
  LLM_MODEL: (value) => {
    if (typeof value !== "string") return PLANNER_VAULT_DEFAULTS.LLM_MODEL;
    const trimmed = value.replace(/^models\//, "").trim();
    if (!trimmed || !GEMINI_MODEL_VALUE_RE.test(trimmed) || trimmed.includes("..")) {
      return PLANNER_VAULT_DEFAULTS.LLM_MODEL;
    }
    return trimmed;
  },
  LLM_AUTO_FALLBACK: (value) => {
    if (value === false || value === "false" || value === 0 || value === "0") {
      return false;
    }
    return true;
  },
  DRIVE_WEBHOOK_URL: (value) => {
    if (typeof value !== "string" || value.trim().length === 0) return "";
    const trimmed = value.trim();
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== "https:" || parsed.username || parsed.password) {
        return "";
      }
      return trimmed;
    } catch {
      return "";
    }
  },
  weightKg: (value) =>
    normalizePositiveNumber(value, PLANNER_VAULT_DEFAULTS.weightKg, 30, 200),
  ftpW: (value) =>
    normalizeBoundedInt(value, PLANNER_VAULT_DEFAULTS.ftpW, 50, 700),
  sv1W: (value) =>
    normalizeBoundedInt(value, PLANNER_VAULT_DEFAULTS.sv1W, 40, 650),
  sv2W: (value, merged) => {
    const baseSv2 = normalizeBoundedInt(
      value,
      PLANNER_VAULT_DEFAULTS.sv2W,
      40,
      680
    );
    const sv1 = Number(merged.sv1W) || PLANNER_VAULT_DEFAULTS.sv1W;
    return Math.max(sv1, baseSv2);
  },
  hrRestBpm: (value) =>
    normalizeBoundedInt(value, PLANNER_VAULT_DEFAULTS.hrRestBpm, 30, 110),
  hrMaxBpm: (value, merged) => {
    const rest = Number(merged.hrRestBpm) || PLANNER_VAULT_DEFAULTS.hrRestBpm;
    const baseMax = normalizeBoundedInt(
      value,
      PLANNER_VAULT_DEFAULTS.hrMaxBpm,
      120,
      230
    );
    return Math.max(rest + 20, baseMax);
  },
  hrSv1Bpm: (value, merged) => {
    const rest = Number(merged.hrRestBpm) || PLANNER_VAULT_DEFAULTS.hrRestBpm;
    const max = Number(merged.hrMaxBpm) || PLANNER_VAULT_DEFAULTS.hrMaxBpm;
    const base = normalizeBoundedInt(
      value,
      PLANNER_VAULT_DEFAULTS.hrSv1Bpm,
      60,
      220
    );
    return Math.min(max, Math.max(rest + 1, base));
  },
  hrSv2Bpm: (value, merged) => {
    const sv1 = Number(merged.hrSv1Bpm) || PLANNER_VAULT_DEFAULTS.hrSv1Bpm;
    const max = Number(merged.hrMaxBpm) || PLANNER_VAULT_DEFAULTS.hrMaxBpm;
    const base = normalizeBoundedInt(
      value,
      PLANNER_VAULT_DEFAULTS.hrSv2Bpm,
      70,
      225
    );
    return Math.min(max, Math.max(sv1, base));
  },
  wbltAsymAlertCm: (value) =>
    normalizePositiveNumber(
      value,
      PLANNER_VAULT_DEFAULTS.wbltAsymAlertCm,
      0.2,
      10
    ),
  ankleStiffnessAlertScore: (value) =>
    normalizePositiveNumber(
      value,
      PLANNER_VAULT_DEFAULTS.ankleStiffnessAlertScore,
      1,
      10
    ),
  SISTER_APP_URLS: (value) => normalizeSisterAppUrls(value),
};

/**
 * Crée une instance de coffre-fort WebPlanner (paramétrable pour les tests).
 * @param {object} [overrides]
 */
export function createPlannerVault(overrides = {}) {
  return createVault({
    vaultKey: VAULT_KEY,
    flatKeys: FLAT_KEYS,
    defaults: PLANNER_VAULT_DEFAULTS,
    normalizers: PLANNER_NORMALIZERS,
    resetDefaults: PLANNER_VAULT_DEFAULTS,
    defaultIncludeSecrets: false,
    secretKeys: DEFAULT_SECRET_KEYS,
    ...overrides,
  });
}

export const plannerVault = createPlannerVault();

export const loadVault = plannerVault.loadVault;
export const saveVault = plannerVault.saveVault;
export const resetVault = plannerVault.resetVault;
export const exportVaultJson = plannerVault.exportVaultJson;
export const importVaultJson = plannerVault.importVaultJson;

export { VAULT_KEY, FLAT_KEYS, DEFAULT_VAULT };
