import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";

import {
  DRIVE_APP_VERSION,
  createDriveSync,
  pullJsonSnapshotFromDrive,
  pushJsonSnapshotToDrive,
  pushCustomExercisesToDrive,
} from "../driveSync.js";
import {
  DEFAULT_SISTER_APP_URLS,
  PLANNER_VAULT_DEFAULTS,
  SISTER_APP_KEYS,
  SISTER_APP_URLS,
  createPlannerVault,
} from "../plannerVault.js";
import {
  BACKUP_SCHEMA,
  DB_NAME,
  DB_VERSION,
  STORE_NAMES,
  buildAvailabilityFromFootprint,
  computeAthleteWeeklyFootprint,
  createPlannerStorage,
} from "../storage.js";

const VALID_WEBHOOK =
  "https://script.google.com/macros/s/AKfycbx1234567890abcdefghij/exec";

function createMockLocalStorage() {
  const map = new Map();
  return {
    getItem(key) {
      return map.has(key) ? map.get(key) : null;
    },
    setItem(key, val) {
      map.set(String(key), String(val));
    },
    removeItem(key) {
      map.delete(String(key));
    },
    clear() {
      map.clear();
    },
  };
}

describe("driveSync.js — snapshots JSON et rétrocompatibilité", () => {
  it("pullJsonSnapshotFromDrive envoie un POST CORS simple et nettoie la pollution de prototype", async () => {
    /** @type {Array<{ url: string, init: RequestInit }>} */
    const calls = [];
    const maliciousJson =
      '{"ok":true,"found":true,"updatedAt":"2026-11-26T10:00:00Z","fileName":"horizon_snapshot.json","data":{"ctl":68,"__proto__":{"polluted":true},"nested":{"constructor":{"x":1},"atl":54}}}';

    const result = await pullJsonSnapshotFromDrive({
      webhookUrl: VALID_WEBHOOK,
      secret: " sec_123 ",
      snapshotKey: "horizon_snapshot",
      app: "webplanner",
      fetchImpl: async (url, init) => {
        calls.push({ url, init });
        return new Response(maliciousJson, { status: 200 });
      },
    });

    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, VALID_WEBHOOK);
    assert.equal(calls[0].init.method, "POST");
    assert.deepEqual(calls[0].init.headers, {
      "Content-Type": "text/plain;charset=utf-8",
    });

    const sentBody = JSON.parse(String(calls[0].init.body));
    assert.deepEqual(sentBody, {
      action: "pull_snapshot",
      secret: "sec_123",
      snapshot_key: "horizon_snapshot",
      app: "webplanner",
    });

    assert.equal(result.ok, true);
    assert.equal(result.found, true);
    assert.equal(result.updatedAt, "2026-11-26T10:00:00Z");
    assert.equal(result.fileName, "horizon_snapshot.json");
    assert.equal(result.data?.ctl, 68);
    assert.equal(result.data?.nested?.atl, 54);
    assert.equal(Object.hasOwn(result.data, "__proto__"), false);
    assert.equal(Object.hasOwn(result.data.nested, "constructor"), false);
    assert.equal(({}).polluted, undefined);
  });

  it("pullJsonSnapshotFromDrive gère found=false et rejette les réponses malformées", async () => {
    const notFound = await pullJsonSnapshotFromDrive({
      webhookUrl: VALID_WEBHOOK,
      snapshotKey: "planner_state",
      fetchImpl: async () =>
        new Response(
          JSON.stringify({ ok: true, found: false, data: null, updatedAt: null }),
          { status: 200 }
        ),
    });

    assert.deepEqual(notFound, {
      ok: true,
      found: false,
      data: null,
      updatedAt: null,
    });

    await assert.rejects(
      () =>
        pullJsonSnapshotFromDrive({
          webhookUrl: "https://evil.example.com/hook",
          fetchImpl: async () => {
            throw new Error("Ne doit pas appeler fetch");
          },
        }),
      /script\.google\.com/
    );

    await assert.rejects(
      () =>
        pullJsonSnapshotFromDrive({
          webhookUrl: VALID_WEBHOOK,
          fetchImpl: async () =>
            new Response(
              JSON.stringify({ ok: true, found: "yes", data: {} }),
              { status: 200 }
            ),
        }),
      /found/
    );

    await assert.rejects(
      () =>
        pullJsonSnapshotFromDrive({
          webhookUrl: VALID_WEBHOOK,
          fetchImpl: async () =>
            new Response(
              JSON.stringify({ ok: true, found: false, data: { x: 1 } }),
              { status: 200 }
            ),
        }),
      /incohérente/
    );
  });

  it("pushJsonSnapshotToDrive pousse un objet arbitraire et createDriveSync expose les 3 méthodes", async () => {
    const fixedDate = new Date("2026-11-26T12:30:00.000Z");
    let capturedBody = null;

    const client = createDriveSync({ app: "webplanner", timeoutMs: 2500 });
    assert.equal(client.DRIVE_APP_VERSION, DRIVE_APP_VERSION);

    const payloadWithProto = JSON.parse(
      '{"week":"2026-W48","__proto__":{"hack":1},"sessions":[{"id":"s1"}]}'
    );

    const pushed = await client.pushJsonSnapshotToDrive({
      webhookUrl: VALID_WEBHOOK,
      secret: "s3cr3t",
      snapshotKey: "planner_state",
      payload: payloadWithProto,
      now: fixedDate,
      fetchImpl: async (_url, init) => {
        capturedBody = JSON.parse(String(init.body));
        return new Response(
          JSON.stringify({
            ok: true,
            fileId: "file_42",
            fileName: "planner_state.json",
            folderName: "SportBio",
          }),
          { status: 200 }
        );
      },
    });

    assert.equal(capturedBody.action, "push_snapshot");
    assert.equal(capturedBody.snapshot_key, "planner_state");
    assert.equal(capturedBody.filename, "planner_state.json");
    assert.equal(capturedBody.app, "webplanner");
    assert.equal(Object.hasOwn(capturedBody.payload, "__proto__"), false);

    assert.deepEqual(pushed, {
      ok: true,
      fileId: "file_42",
      fileName: "planner_state.json",
      folderName: "SportBio",
      snapshotKey: "planner_state",
      updatedAt: "2026-11-26T12:30:00.000Z",
    });

    // Rétrocompatibilité pushCustomExercisesToDrive
    const legacy = await pushCustomExercisesToDrive({
      webhookUrl: VALID_WEBHOOK,
      exercisesJson: [{ id: "ex_1" }],
      app: "webplanner",
      now: fixedDate,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            ok: true,
            fileId: "ex_file",
            folderName: "SportBio",
            count: 1,
          }),
          { status: 200 }
        ),
    });
    assert.equal(legacy.ok, true);
    assert.equal(legacy.count, 1);
  });
});

describe("plannerVault.js — coffre-fort partagé et réglages WebPlanner", () => {
  let originalDescriptor;

  beforeEach(() => {
    originalDescriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    const mockLs = createMockLocalStorage();
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      writable: true,
      value: mockLs,
    });
  });

  afterEach(() => {
    if (originalDescriptor) {
      Object.defineProperty(globalThis, "localStorage", originalDescriptor);
    } else {
      delete globalThis.localStorage;
    }
  });

  it("expose les 9 applications sœurs sur GitHub Pages et préserve les clés tierces", () => {
    assert.equal(SISTER_APP_KEYS.length, 9);
    for (const appKey of SISTER_APP_KEYS) {
      assert.equal(
        SISTER_APP_URLS[appKey],
        `https://cocolasticot3893-del.github.io/${appKey}/`
      );
      assert.equal(DEFAULT_SISTER_APP_URLS[appKey], SISTER_APP_URLS[appKey]);
    }

    globalThis.localStorage.setItem(
      "GLOBAL_ATHLETE_VAULT_V1",
      JSON.stringify({
        INTERVALS_ATHLETE_ID: "i999",
        INTERVALS_API_KEY: "api_secret_xyz",
        webrecoveryThirdPartyFlag: "keep_me",
      })
    );

    const vault = createPlannerVault();
    const loaded = vault.loadVault();
    assert.equal(loaded.INTERVALS_ATHLETE_ID, "i999");
    assert.equal(loaded.INTERVALS_API_KEY, "api_secret_xyz");
    assert.equal(loaded.webrecoveryThirdPartyFlag, "keep_me");
    assert.equal(loaded.weightKg, PLANNER_VAULT_DEFAULTS.weightKg);
    assert.equal(loaded.ftpW, PLANNER_VAULT_DEFAULTS.ftpW);
    assert.equal(loaded.sv1W, PLANNER_VAULT_DEFAULTS.sv1W);
    assert.equal(loaded.sv2W, PLANNER_VAULT_DEFAULTS.sv2W);
    assert.equal(loaded.wbltAsymAlertCm, PLANNER_VAULT_DEFAULTS.wbltAsymAlertCm);
    assert.equal(
      loaded.ankleStiffnessAlertScore,
      PLANNER_VAULT_DEFAULTS.ankleStiffnessAlertScore
    );
    assert.deepEqual(loaded.SISTER_APP_URLS, DEFAULT_SISTER_APP_URLS);
  });

  it("normalise les seuils physiologiques, rejette les URLs non-HTTPS et masque les secrets à l'export", () => {
    const vault = createPlannerVault();
    const saved = vault.saveVault({
      GEMINI_API_KEY: "gem_secret",
      DRIVE_WEBHOOK_SECRET: "drv_secret",
      weightKg: 68.4,
      ftpW: 295,
      sv1W: 220,
      sv2W: 190, // inférieur à sv1W -> doit être remonté à sv1W
      hrRestBpm: 45,
      hrMaxBpm: 192,
      hrSv1Bpm: 148,
      hrSv2Bpm: 140, // inférieur à hrSv1Bpm -> doit être remonté à hrSv1Bpm
      wbltAsymAlertCm: 1.8,
      ankleStiffnessAlertScore: 6,
      SISTER_APP_URLS: {
        webstrength: "http://insecure.example.com/",
        webmental: "https://custom.example.org/webmental/",
      },
    });

    assert.equal(saved.sv1W, 220);
    assert.equal(saved.sv2W, 220);
    assert.equal(saved.hrSv1Bpm, 148);
    assert.equal(saved.hrSv2Bpm, 148);
    assert.equal(saved.SISTER_APP_URLS.webstrength, DEFAULT_SISTER_APP_URLS.webstrength);
    assert.equal(saved.SISTER_APP_URLS.webmental, "https://custom.example.org/webmental/");
    assert.equal(globalThis.localStorage.getItem("GEMINI_API_KEY"), "gem_secret");

    const exportedMasked = JSON.parse(vault.exportVaultJson());
    assert.equal(exportedMasked.GEMINI_API_KEY, "");
    assert.equal(exportedMasked.DRIVE_WEBHOOK_SECRET, "");
    assert.equal(exportedMasked.ftpW, 295);

    const afterReset = vault.resetVault();
    assert.equal(afterReset.ftpW, PLANNER_VAULT_DEFAULTS.ftpW);
    assert.equal(afterReset.GEMINI_API_KEY, "gem_secret");
    assert.equal(afterReset.LLM_MODEL, "auto");
    assert.equal(afterReset.LLM_AUTO_FALLBACK, true);

    const hydrogenVault = vault.saveVault({
      LLM_MODEL: "gemini-4-hydrogen",
      LLM_AUTO_FALLBACK: false,
    });
    assert.equal(hydrogenVault.LLM_MODEL, "gemini-4-hydrogen");
    assert.equal(hydrogenVault.LLM_AUTO_FALLBACK, false);
  });
});

describe("storage.js — base locale WebPlanner (DB v4 : 10 stores + empreinte 25h + blueprints + progression + anti-pollution)", () => {
  it("expose webplanner_db_v1 (v4) et les 10 stores attendus", () => {
    assert.equal(DB_NAME, "webplanner_db_v1");
    assert.equal(DB_VERSION, 4);
    assert.deepEqual(STORE_NAMES, [
      "goals",
      "mesocycles",
      "availability_templates",
      "weekly_drafts",
      "snapshots",
      "intervals_activities",
      "intervals_wellness",
      "intervals_sync_meta",
      "training_blueprints",
      "progression_levels",
    ]);
  });

  it("gère CRUD et tri des objectifs (goals)", async () => {
    const storage = createPlannerStorage({
      fallbackStorageKey: "TEST_WP_GOALS",
    });

    const g1 = await storage.saveGoal({
      id: "g_late",
      title: "Objectif B Octobre",
      horizon: "long",
      category: "event",
      priority: "B",
      targetDate: "2026-10-18",
    });
    const g2 = await storage.saveGoal({
      id: "g_soon_b",
      title: "Test SV2",
      horizon: "short",
      category: "physio",
      priority: "B",
      targetDate: "2026-06-15",
    });
    const g3 = await storage.saveGoal({
      id: "g_soon_a",
      title: "Cyclosportive A",
      horizon: "medium",
      category: "event",
      priority: "A",
      targetDate: "2026-06-15",
    });
    await storage.saveGoal({
      id: "g_nodate",
      title: "Régularité cheville",
      horizon: "short",
      category: "health",
      priority: "A",
    });

    assert.equal(g1.id, "g_late");
    const ordered = await storage.listGoals();
    assert.deepEqual(
      ordered.map((g) => g.id),
      ["g_soon_a", "g_soon_b", "g_late", "g_nodate"]
    );

    const physioOnly = await storage.listGoals({ category: "physio" });
    assert.equal(physioOnly.length, 1);
    assert.equal(physioOnly[0].id, g2.id);

    await storage.saveGoal({ id: g3.id, title: "Cyclosportive A (MAJ)", status: "completed" });
    const updated = await storage.getGoal(g3.id);
    assert.equal(updated.title, "Cyclosportive A (MAJ)");
    assert.equal(updated.status, "completed");

    assert.equal(await storage.deleteGoal("g_late"), true);
    assert.equal(await storage.getGoal("g_late"), null);
  });

  it("valide les mésocycles (3-8 semaines), disponibilités Lun-Dim, brouillons ISO et snapshots", async () => {
    const storage = createPlannerStorage({
      fallbackStorageKey: "TEST_WP_STORES",
    });

    await assert.rejects(
      () =>
        storage.saveMesocycle({
          name: "Trop court",
          durationWeeks: 2,
        }),
      /3 et 8 semaines/
    );

    const meso = await storage.saveMesocycle({
      id: "meso_1",
      name: "Bloc Polarisé Base",
      startDate: "2026-11-30",
      durationWeeks: 4,
      distributionModel: "polarized",
      quotas: { z1_z2_pct: 80, z4_z5_pct: 20, kboxSessions: 2 },
      goalIds: ["g_soon_a"],
    });
    assert.equal(meso.durationWeeks, 4);
    assert.equal((await storage.listMesocycles()).length, 1);

    const tpl = await storage.saveAvailabilityTemplate({
      id: "tpl_winter",
      name: "Semaine Hiver",
      isDefault: true,
      days: {
        lundi: {
          availableMinutes: 45,
          allowedSports: ["strength", "mobility"],
          equipment: { ht: false, kbox: true, outdoor: false },
        },
        samedi: {
          availableMinutes: 180,
          allowedSports: ["Ride"],
          equipment: { ht: true, kbox: false, outdoor: true },
        },
      },
    });
    assert.equal(tpl.days.mon.availableMinutes, 45);
    assert.equal(tpl.days.mon.equipment.kbox, true);
    assert.equal(tpl.days.sat.availableMinutes, 180);
    assert.equal(tpl.days.sun.availableMinutes, 0);

    await assert.rejects(
      () => storage.saveWeeklyDraft({ weekKey: "2026-99", sessions: [] }),
      /YYYY-Www/
    );

    const draft = await storage.saveWeeklyDraft({
      weekKey: "2026-W48",
      status: "draft",
      mesocycleId: "meso_1",
      sessions: [{ day: "tue", sport: "Ride", durationMin: 60 }],
    });
    assert.equal(draft.status, "draft");

    const syncedDraft = await storage.recordWeeklyDraftPush("2026-W48", {
      target: "intervals",
      ok: true,
      externalIds: ["wp_2026W48_tue_1"],
      note: "Push initial",
    });
    assert.equal(syncedDraft.status, "synced");
    assert.equal(syncedDraft.pushHistory.length, 1);

    const modifiedDraft = await storage.saveWeeklyDraft({
      weekKey: "2026-W48",
      status: "modified",
    });
    assert.equal(modifiedDraft.pushHistory.length, 1);

    const snap = await storage.saveSnapshot({
      snapshotKey: "horizon_snapshot",
      source: "duckdb",
      data: { ctl: 62.5, atl: 58.1, tsb: 4.4 },
    });
    assert.equal(snap.source, "duckdb");
    assert.equal((await storage.getSnapshot("horizon_snapshot")).data.ctl, 62.5);
  });

  it("exporte et réimporte la sauvegarde JSON complète en bloquant toute pollution de prototype", async () => {
    const storageA = createPlannerStorage({ fallbackStorageKey: "TEST_WP_EXP_A" });
    await storageA.saveGoal({
      id: "g1",
      title: "objectif test",
      horizon: "short",
      category: "physio",
      priority: "A",
      targetDate: "2026-12-10",
    });
    await storageA.saveSnapshot({
      snapshotKey: "horizon_snapshot",
      source: "intervals_api_90d",
      data: { wellnessCount: 90 },
    });

    const jsonBackup = await storageA.exportAllPlannerData();
    const parsed = JSON.parse(jsonBackup);
    assert.equal(parsed.schema, BACKUP_SCHEMA);
    assert.equal(parsed.stores.goals.length, 1);

    // Injection d'un payload piégé __proto__ dans la sauvegarde
    const poisonedJson = JSON.stringify({
      schema: BACKUP_SCHEMA,
      stores: {
        goals: [
          JSON.parse(
            '{"id":"g_poison","title":"Test Sec","horizon":"short","category":"health","priority":"A","__proto__":{"polluted":true}}'
          ),
        ],
        snapshots: [
          JSON.parse(
            '{"snapshotKey":"horizon_snapshot","source":"duckdb","data":{"ctl":70,"constructor":{"prototype":{"evil":1}}}}'
          ),
        ],
      },
    });

    const storageB = createPlannerStorage({ fallbackStorageKey: "TEST_WP_EXP_B" });
    await storageB.saveGoal({
      id: "old_goal",
      title: "Ancien",
      horizon: "long",
      category: "volume",
      priority: "C",
    });

    const counts = await storageB.importAllPlannerData(poisonedJson, {
      mode: "replace",
    });
    assert.equal(counts.goals, 1);
    assert.equal(counts.snapshots, 1);
    assert.equal(await storageB.getGoal("old_goal"), null);

    const restoredGoal = await storageB.getGoal("g_poison");
    assert.equal(Object.hasOwn(restoredGoal, "__proto__"), false);
    assert.equal(({}).polluted, undefined);
    assert.equal(({}).evil, undefined);
  });

  it("gère intervals_activities, intervals_wellness, intervals_sync_meta et computeAthleteWeeklyFootprint (cas 25h/semaine)", async () => {
    const storage = createPlannerStorage({
      fallbackStorageKey: "TEST_WP_DB_V2",
    });

    // Génère 4 semaines complètes à 25h/semaine :
    // Lun 2h (120m), Mar 3h (180m), Mer 3h (180m), Jeu 3h (180m), Ven 2h (120m), Sam 4h30 (270m) + Dim 7h30 (450m? Non: Sam 270m, Dim 270m, Jeu 180m, Mer 180m, Mar 180m, Lun 120m, Ven 300m -> total = 1500 min = 25h)
    // Ou plus naturel : Lun 120m, Mar 180m, Mer 150m, Jeu 180m, Ven 120m, Sam 270m, Dim 480m? Non:
    // Lun 120m (Ride+kBox), Mar 180m (Ride), Mer 180m (Ride), Jeu 180m (Ride), Ven 120m (Ride), Sam 270m (4h30 Ride), Dim 450m?
    // Mettons : Lun 180m, Mar 180m, Mer 180m, Jeu 180m, Ven 120m, Sam 270m, Dim 390m -> somme = 1500 min = 25.00 h/sem !
    const weekDayPattern = [
      { offset: 0, type: "Ride", min: 120, tss: 85 },
      { offset: 0, type: "WeightTraining", min: 60, tss: 40 },
      { offset: 1, type: "Ride", min: 180, tss: 145 },
      { offset: 2, type: "Ride", min: 180, tss: 130 },
      { offset: 3, type: "Ride", min: 180, tss: 140 },
      { offset: 4, type: "Ride", min: 120, tss: 80 },
      { offset: 5, type: "Ride", min: 270, tss: 210 },
      { offset: 6, type: "Ride", min: 390, tss: 290 },
    ];

    const activities = [];
    const baseMonday = new Date("2026-11-02T00:00:00Z"); // Lundi
    for (let w = 0; w < 4; w++) {
      for (let i = 0; i < weekDayPattern.length; i++) {
        const p = weekDayPattern[i];
        const d = new Date(baseMonday.getTime() + (w * 7 + p.offset) * 86400000);
        const ymd = d.toISOString().slice(0, 10);
        activities.push({
          id: `act_w${w}_${i}`,
          type: p.type,
          start_date_local: `${ymd}T08:00:00`,
          moving_time: p.min * 60,
          icu_training_load: p.tss,
        });
      }
    }
    // Activité à moving_time=0 ignorée
    activities.push({
      id: "act_zero",
      type: "Ride",
      start_date_local: "2026-11-26T08:00:00",
      moving_time: 0,
    });

    await storage.upsertIntervalsActivities(activities);
    await storage.upsertIntervalsWellness([
      { id: "2026-11-25", ctl: 92, atl: 98, hrv: 68 },
      { id: "2026-11-26", ctl: 93, atl: 96, hrv: 70 },
    ]);
    await storage.saveIntervalsSyncMeta({
      backfillCompleted: true,
      lastActivityDate: "2026-11-29",
      totalActivities: 32,
    });

    const listedActs = await storage.listIntervalsActivities({
      oldest: "2026-11-09",
      newest: "2026-11-22",
    });
    assert.equal(listedActs.length, 16);
    assert.equal((await storage.listIntervalsWellness()).length, 2);
    assert.equal((await storage.getIntervalsSyncMeta()).backfillCompleted, true);

    const footprint = computeAthleteWeeklyFootprint(
      await storage.listIntervalsActivities(),
      { lookbackWeeks: 8, nowIso: "2026-11-29" }
    );

    assert.equal(footprint.activeWeeksCount, 4);
    assert.equal(footprint.totalActivitiesAnalyzed, 32);
    assert.equal(footprint.weeklyHoursAvg, 25);
    assert.equal(footprint.weeklyMinutesAvg, 1500);
    assert.equal(footprint.weeklyTssAvg, 1120);
    assert.equal(footprint.byDayOfWeek.sat.typicalMinutes, 270);
    assert.equal(footprint.byDayOfWeek.tue.typicalMinutes, 180);
    assert.deepEqual(footprint.byDayOfWeek.mon.allowedSports, [
      "Ride",
      "WeightTraining",
    ]);

    const calibratedTemplate = buildAvailabilityFromFootprint(footprint);
    assert.equal(calibratedTemplate.days.sat.availableMinutes, 270);
    assert.equal(calibratedTemplate.days.tue.availableMinutes, 180);
    assert.equal(calibratedTemplate.days.mon.equipment.kbox, true);
  });
});
