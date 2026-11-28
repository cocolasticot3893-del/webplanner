import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  ECOSYSTEM_LEDGER_KEY,
  ECOSYSTEM_LEDGER_SCHEMA_VERSION,
  getActiveInterferenceLocks,
  readEcosystemLedger,
  recordInterferenceEvent,
  updateQuinzaineState,
  updateReadinessFlags,
} from "../ecosystemLedger.js";

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  };
}

describe("ecosystemLedger.js — registre inter-PWA ECOSYSTEM_ACTIVITY_LEDGER_V1", () => {
  it("lit/écrit et fusionne partiellement sans écraser les autres clés", () => {
    const ls = createMemoryStorage();
    const init = readEcosystemLedger(ls);
    assert.equal(init.schemaVersion, ECOSYSTEM_LEDGER_SCHEMA_VERSION);
    assert.equal(init.readinessFlags.sna, null);

    updateReadinessFlags({ sna: "RED", snc: "GREEN" }, ls);
    updateReadinessFlags({ tendon: "AMBER" }, ls);
    updateQuinzaineState({ architecture: "WAVE_3D" }, ls);

    const ledger = readEcosystemLedger(ls);
    assert.equal(ledger.readinessFlags.sna, "RED");
    assert.equal(ledger.readinessFlags.snc, "GREEN");
    assert.equal(ledger.readinessFlags.tendon, "AMBER");
    assert.equal(ledger.quinzaineState.architecture, "WAVE_3D");
    assert.ok(ls.getItem(ECOSYSTEM_LEDGER_KEY).length < 4096);
  });

  it("résiste au JSON corrompu, localStorage indisponible et valeurs NaN", () => {
    const ls = createMemoryStorage();
    ls.setItem(ECOSYSTEM_LEDGER_KEY, "{corrupted-json");
    const recovered = readEcosystemLedger(ls);
    assert.equal(recovered.schemaVersion, ECOSYSTEM_LEDGER_SCHEMA_VERSION);

    assert.doesNotThrow(() => {
      recordInterferenceEvent("keyRide", { kj: Number.NaN, tss: 90 }, ls);
      readEcosystemLedger(null);
      getActiveInterferenceLocks(Number.NaN, null);
    });
    const after = readEcosystemLedger(ls);
    assert.equal(after.interferenceTimestamps.lastKeyRide.kj, undefined);
    assert.equal(after.interferenceTimestamps.lastKeyRide.tss, 90);
  });

  it("calcule exactement les verrous actifs (kBox < 6h bloque CWI, Heat < 4h bloque CWI, kBox > 6h libère CWI)", () => {
    const ls = createMemoryStorage();
    const t0 = Date.parse("2026-11-28T10:00:00Z");

    recordInterferenceEvent("kbox", { at: "2026-11-28T10:00:00Z", mode: "heavy" }, ls);
    const locksAt2h = getActiveInterferenceLocks(t0 + 2 * 3600000, ls);
    assert.ok(locksAt2h.some((l) => l.blockedTarget === "CWI_COLD" && l.rule === "KBOX_HEAVY_TO_CWI_COLD"));
    assert.ok(locksAt2h.some((l) => l.blockedTarget === "KEY_RIDE_OR_RUN"));

    // À +7h : CWI libéré, KEY_RIDE_OR_RUN toujours bloqué (< 30h)
    const locksAt7h = getActiveInterferenceLocks(t0 + 7 * 3600000, ls);
    assert.equal(locksAt7h.some((l) => l.blockedTarget === "CWI_COLD"), false);
    assert.ok(locksAt7h.some((l) => l.blockedTarget === "KEY_RIDE_OR_RUN"));

    // Heat < 4h bloque CWI
    recordInterferenceEvent("env", { at: "2026-11-28T16:00:00Z", mode: "heat" }, ls);
    const locksHeat = getActiveInterferenceLocks(Date.parse("2026-11-28T18:00:00Z"), ls);
    assert.ok(locksHeat.some((l) => l.rule === "HEAT_OR_HYPOXIA_TO_CWI_COLD" && l.blockedTarget === "CWI_COLD"));
  });
});
