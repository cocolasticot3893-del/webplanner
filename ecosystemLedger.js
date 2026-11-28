/**
 * Registre partagé inter-PWA (`ECOSYSTEM_ACTIVITY_LEDGER_V1`, < 4 Ko)
 * Zéro dépendance externe — importable directement par toutes les PWA 01_SPORT_BIO
 * partageant la même origine (GitHub Pages / local).
 */

export const ECOSYSTEM_LEDGER_KEY = "ECOSYSTEM_ACTIVITY_LEDGER_V1";
export const ECOSYSTEM_LEDGER_SCHEMA_VERSION = 1;

const VALID_FLAGS = new Set(["GREEN", "AMBER", "RED"]);

const INTERFERENCE_WINDOWS_H = Object.freeze({
  KBOX_TO_CWI: 6,
  KBOX_TO_KEY_OR_RUN: 30,
  ENV_TO_CWI: 4,
  CWI_TO_KBOX_OR_SPRINT: 1.5,
  RMT_TO_KEY: 2,
});

function getSafeStorage(storageImpl) {
  if (storageImpl && typeof storageImpl.getItem === "function") {
    return storageImpl;
  }
  try {
    if (typeof globalThis !== "undefined" && globalThis.localStorage) {
      return globalThis.localStorage;
    }
  } catch {
    // localStorage indisponible (navigation privée / Node sans flag)
  }
  return null;
}

function toFiniteOrNull(val) {
  const n = typeof val === "number" ? val : Number(val);
  return Number.isFinite(n) ? n : null;
}

function normalizeFlag(val) {
  if (typeof val !== "string") return null;
  const up = val.trim().toUpperCase();
  return VALID_FLAGS.has(up) ? up : null;
}

function createEmptyLedger() {
  return {
    schemaVersion: ECOSYSTEM_LEDGER_SCHEMA_VERSION,
    readinessFlags: {
      sna: null,
      snc: null,
      tendon: null,
      updatedAt: null,
    },
    interferenceTimestamps: {
      lastKbox: null,
      lastKeyRide: null,
      lastCwi: null,
      lastRmt: null,
      lastEnv: null,
    },
    quinzaineState: null,
  };
}

function normalizeLedger(raw) {
  const base = createEmptyLedger();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return base;
  }
  const rf = raw.readinessFlags;
  if (rf && typeof rf === "object") {
    base.readinessFlags = {
      sna: normalizeFlag(rf.sna),
      snc: normalizeFlag(rf.snc),
      tendon: normalizeFlag(rf.tendon),
      updatedAt: typeof rf.updatedAt === "string" ? rf.updatedAt : null,
    };
  }
  const ts = raw.interferenceTimestamps;
  if (ts && typeof ts === "object") {
    for (const k of ["lastKbox", "lastKeyRide", "lastCwi", "lastRmt", "lastEnv"]) {
      const entry = ts[k];
      if (entry && typeof entry === "object" && typeof entry.at === "string") {
        base.interferenceTimestamps[k] = { ...entry };
      }
    }
  }
  if (raw.quinzaineState && typeof raw.quinzaineState === "object") {
    base.quinzaineState = { ...raw.quinzaineState };
  }
  return base;
}

function writeLedger(ledger, storageImpl) {
  const ls = getSafeStorage(storageImpl);
  if (!ls) return ledger;
  try {
    ls.setItem(ECOSYSTEM_LEDGER_KEY, JSON.stringify(ledger));
  } catch {
    // Quota dépassé ou lecture seule : ignorer proprement
  }
  return ledger;
}

/**
 * Lit le registre partagé en toute sécurité (jamais d'exception sur JSON corrompu).
 */
export function readEcosystemLedger(storageImpl = null) {
  const ls = getSafeStorage(storageImpl);
  if (!ls) return createEmptyLedger();
  try {
    const rawStr = ls.getItem(ECOSYSTEM_LEDGER_KEY);
    if (!rawStr) return createEmptyLedger();
    const parsed = JSON.parse(rawStr);
    return normalizeLedger(parsed);
  } catch {
    return createEmptyLedger();
  }
}

/**
 * Fusionne partiellement les feux `sna`, `snc`, `tendon` sans écraser les autres clés.
 */
export function updateReadinessFlags(partial = {}, storageImpl = null) {
  const ledger = readEcosystemLedger(storageImpl);
  const nextFlags = { ...ledger.readinessFlags };
  if (partial && typeof partial === "object") {
    if ("sna" in partial) nextFlags.sna = normalizeFlag(partial.sna);
    if ("snc" in partial) nextFlags.snc = normalizeFlag(partial.snc);
    if ("tendon" in partial) nextFlags.tendon = normalizeFlag(partial.tendon);
  }
  nextFlags.updatedAt = new Date().toISOString();
  ledger.readinessFlags = nextFlags;
  return writeLedger(ledger, storageImpl);
}

/**
 * Enregistre un horodatage d'événement d'interférence (`kbox`, `keyRide`, `cwi`, `rmt`, `env`).
 */
export function recordInterferenceEvent(type, meta = {}, storageImpl = null) {
  const keyMap = {
    kbox: "lastKbox",
    KBOX_HEAVY: "lastKbox",
    keyRide: "lastKeyRide",
    KEY_RIDE: "lastKeyRide",
    cwi: "lastCwi",
    CWI_COLD: "lastCwi",
    rmt: "lastRmt",
    RMT_K5_MAX: "lastRmt",
    RMT_ISOCAPNIC: "lastRmt",
    env: "lastEnv",
    HEAT_OR_HYPOXIA: "lastEnv",
  };
  const targetKey = keyMap[String(type ?? "")];
  const ledger = readEcosystemLedger(storageImpl);
  if (!targetKey) return ledger;

  const atIso =
    typeof meta?.at === "string" && Number.isFinite(Date.parse(meta.at))
      ? meta.at
      : new Date().toISOString();

  const cleanMeta = { at: atIso };
  if (meta && typeof meta === "object") {
    for (const [k, v] of Object.entries(meta)) {
      if (k === "at") continue;
      if (typeof v === "string") cleanMeta[k] = v;
      else if (typeof v === "number") {
        const fin = toFiniteOrNull(v);
        if (fin !== null) cleanMeta[k] = fin;
      }
    }
  }
  ledger.interferenceTimestamps[targetKey] = cleanMeta;
  return writeLedger(ledger, storageImpl);
}

/**
 * Met à jour l'état de quinzaine (`architecture`, `priorities`, `basket`).
 */
export function updateQuinzaineState(quinzaineState = {}, storageImpl = null) {
  const ledger = readEcosystemLedger(storageImpl);
  ledger.quinzaineState = {
    ...(ledger.quinzaineState ?? {}),
    ...(quinzaineState && typeof quinzaineState === "object" ? quinzaineState : {}),
    updatedAt: new Date().toISOString(),
  };
  return writeLedger(ledger, storageImpl);
}

/**
 * Calcule les verrous d'interférence actuellement actifs à l'instant `nowMs`.
 */
export function getActiveInterferenceLocks(nowMs = Date.now(), storageImpl = null) {
  const safeNow = toFiniteOrNull(nowMs) ?? Date.now();
  const ledger = readEcosystemLedger(storageImpl);
  const ts = ledger.interferenceTimestamps;
  const locks = [];

  const hoursSince = (entry) => {
    if (!entry || typeof entry.at !== "string") return null;
    const ms = Date.parse(entry.at);
    if (!Number.isFinite(ms)) return null;
    const diffH = (safeNow - ms) / 3600000;
    return diffH >= 0 ? diffH : null;
  };

  const hKbox = hoursSince(ts.lastKbox);
  if (hKbox !== null) {
    if (hKbox < INTERFERENCE_WINDOWS_H.KBOX_TO_CWI) {
      locks.push({
        rule: "KBOX_HEAVY_TO_CWI_COLD",
        blockedTarget: "CWI_COLD",
        remainingHours: Math.round((INTERFERENCE_WINDOWS_H.KBOX_TO_CWI - hKbox) * 100) / 100,
        fallbackMode: "Dive Reflex / KAATSU",
      });
    }
    if (hKbox < INTERFERENCE_WINDOWS_H.KBOX_TO_KEY_OR_RUN) {
      locks.push({
        rule: "KBOX_HEAVY_TO_KEY_OR_RUN",
        blockedTarget: "KEY_RIDE_OR_RUN",
        remainingHours: Math.round((INTERFERENCE_WINDOWS_H.KBOX_TO_KEY_OR_RUN - hKbox) * 100) / 100,
        fallbackMode: null,
      });
    }
  }

  const hEnv = hoursSince(ts.lastEnv);
  if (hEnv !== null && hEnv < INTERFERENCE_WINDOWS_H.ENV_TO_CWI) {
    locks.push({
      rule: "HEAT_OR_HYPOXIA_TO_CWI_COLD",
      blockedTarget: "CWI_COLD",
      remainingHours: Math.round((INTERFERENCE_WINDOWS_H.ENV_TO_CWI - hEnv) * 100) / 100,
      fallbackMode: null,
    });
  }

  const hCwi = hoursSince(ts.lastCwi);
  if (hCwi !== null && hCwi < INTERFERENCE_WINDOWS_H.CWI_TO_KBOX_OR_SPRINT) {
    locks.push({
      rule: "CWI_COLD_TO_KBOX_OR_SPRINT",
      blockedTarget: "KBOX_HEAVY_OR_SPRINT",
      remainingHours: Math.round((INTERFERENCE_WINDOWS_H.CWI_TO_KBOX_OR_SPRINT - hCwi) * 100) / 100,
      fallbackMode: null,
    });
  }

  const hRmt = hoursSince(ts.lastRmt);
  if (hRmt !== null && hRmt < INTERFERENCE_WINDOWS_H.RMT_TO_KEY) {
    locks.push({
      rule: "RMT_K5_MAX_TO_KEY_RIDE",
      blockedTarget: "KEY_RIDE",
      remainingHours: Math.round((INTERFERENCE_WINDOWS_H.RMT_TO_KEY - hRmt) * 100) / 100,
      fallbackMode: "PAP 10 min",
    });
  }

  return locks;
}
