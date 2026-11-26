import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { createOutbox } from "../outbox.js";
import { DEFAULT_SISTER_APP_URLS } from "../plannerVault.js";
import {
  CUSTOM_WELLNESS_FIELDS,
  buildBasicAuthHeader,
  buildFallbackHorizonSnapshot90d,
  computeCalendarDiff,
  fetchActivitiesWindow,
  fetchAthleteProfile,
  fetchJsonWithBackoff,
  fetchPlannedEventsWindow,
  fetchWellnessWindow,
  formatDraftItemToIntervalEvent,
  normalizeAthleteId,
  pushWeeklyDraftToIntervals,
} from "../intervalsPlannerClient.js";

describe("intervalsPlannerClient — auth, backoff 429/5xx, anti-injection & anti-pollution", () => {
  it("valide normalizeAthleteId et encode Basic API_KEY:<key>", () => {
    assert.equal(normalizeAthleteId("0"), "0");
    assert.equal(normalizeAthleteId("i12345"), "i12345");
    assert.throws(() => normalizeAthleteId("../admin"), /invalide/);
    assert.throws(() => normalizeAthleteId("user_abc"), /invalide/);

    const auth = buildBasicAuthHeader("my_secret_key");
    assert.equal(
      auth,
      `Basic ${Buffer.from("API_KEY:my_secret_key", "utf8").toString("base64")}`
    );
    assert.throws(() => buildBasicAuthHeader("  "), /manquante/);
  });

  it("retente sur HTTP 429 puis 503 et nettoie HTML/contrôles/__proto__", async () => {
    let calls = 0;
    const rawBody =
      '{"id":"i99","name":"<b>Alex</b><script>alert(1)</script>\\u0007","icu_weight":70,"__proto__":{"polluted":true},"sportSettings":[{"types":["Ride"],"ftp":285,"max_hr":189}]}';

    const profile = await fetchAthleteProfile({
      athleteId: "i99",
      apiKey: "secret_token_xyz",
      fetchImpl: async () => {
        calls += 1;
        if (calls === 1) {
          return new Response("rate limited", {
            status: 429,
            headers: { "Retry-After": "0" },
          });
        }
        if (calls === 2) {
          return new Response("gateway error", { status: 503 });
        }
        return new Response(rawBody, { status: 200 });
      },
    });

    assert.equal(calls, 3);
    assert.equal(profile.id, "i99");
    assert.equal(profile.name, "Alex alert(1)");
    assert.equal(profile.weightKg, 70);
    assert.equal(profile.ftpW, 285);
    assert.equal(profile.maxHR, 189);
    assert.equal(({}).polluted, undefined);
  });

  it("gère le timeout AbortController sans fuite de clé API", async () => {
    await assert.rejects(
      () =>
        fetchJsonWithBackoff(
          "https://intervals.icu/api/v1/athlete/0",
          {},
          {
            timeoutMs: 60,
            maxRetries: 0,
            fetchImpl: (_url, init) =>
              new Promise((_resolve, reject) => {
                init.signal.addEventListener("abort", () => {
                  const err = new Error("Aborted");
                  err.name = "AbortError";
                  reject(err);
                });
              }),
          }
        ),
      /Timeout Intervals\.icu dépassé/
    );
  });
});

describe("intervalsPlannerClient — lecture wellness (21 champs), activités, events et snapshot 90j", () => {
  it("normalise les champs standards + les 21 champs custom dans fetchWellnessWindow", async () => {
    assert.equal(CUSTOM_WELLNESS_FIELDS.length, 21);

    const row = {
      id: "2026-11-26",
      ctl: 64.2,
      atl: 59.0,
      rampRate: 2.1,
      hrv: 68.5,
      restingHR: 47,
      sleepSecs: 27000,
      sleepScore: 86,
      readiness: 82,
      weight: 69.8,
      HandgripGauche: 57.5,
      HandgripDroit: 60.0,
      PvtMedian: 242,
      PvtLapses: 0,
      StroopIES: 410,
      CognitiveZ: 0.45,
      WBLTG: 11.4,
      WBLTD: 11.0,
      WBLTAsym: 0.4,
      RaideurCheville: 3,
      EveningSrpe: 5,
      MuscularStress: 3,
      PhysicalCap: 4,
      CogHours: 4.5,
      MentalDemand: 3,
      CogLoadUA: 18.2,
      FrustrationTilt: 2,
      OverallStress: 2,
      EmotionalBalance: 4,
      FuelingRecov: 3,
      SleepHygiene: true,
    };

    const res = await fetchWellnessWindow({
      athleteId: "0",
      apiKey: "demo_key",
      oldest: "2026-11-20",
      newest: "2026-11-26",
      fetchImpl: async (url) => {
        assert.match(url, /\/athlete\/0\/wellness\?oldest=2026-11-20&newest=2026-11-26$/);
        return new Response(JSON.stringify([row]), { status: 200 });
      },
    });

    assert.equal(res.length, 1);
    assert.equal(res[0].tsb, 5.2);
    assert.equal(res[0].SleepHygiene, 1);
    for (const field of CUSTOM_WELLNESS_FIELDS) {
      assert.notEqual(res[0][field], undefined, `Champ custom absent : ${field}`);
    }
  });

  it("extrait activités + [TELEMETRY_JSON] et sépare événements webplanner vs manuels", async () => {
    const acts = await fetchActivitiesWindow({
      athleteId: "0",
      apiKey: "demo_key",
      oldest: "2026-11-20",
      newest: "2026-11-26",
      fetchImpl: async () =>
        new Response(
          JSON.stringify([
            {
              id: "act_1",
              type: "WeightTraining",
              name: "kBox Excentrique",
              start_date_local: "2026-11-25T17:00:00",
              moving_time: 2100,
              icu_training_load: 33,
              decoupling: 1.2,
              icu_zone_times: [{ id: "Z1", secs: 1200 }],
              description:
                'Bloc force\n[TELEMETRY_JSON] {"strain":148.5,"tut":320,"__proto__":{"bad":1}}',
            },
          ]),
          { status: 200 }
        ),
    });

    assert.equal(acts.length, 1);
    assert.equal(acts[0].EccentricStrainIndex, 148.5);
    assert.equal(acts[0].PpgEffectiveTut, 320);
    assert.equal(acts[0].zone_times[0].secs, 1200);
    assert.equal(Object.hasOwn(acts[0].telemetryJson, "__proto__"), false);

    const events = await fetchPlannedEventsWindow({
      athleteId: "0",
      apiKey: "demo_key",
      oldest: "2026-11-26",
      newest: "2026-12-02",
      fetchImpl: async () =>
        new Response(
          JSON.stringify([
            {
              id: 101,
              category: "WORKOUT",
              name: "Endurance SV1",
              start_date_local: "2026-11-27T08:00:00",
              external_id: "webplanner:2026-11-27:am",
            },
            {
              id: 102,
              category: "RACE_A",
              name: "Course Club Manuelle",
              start_date_local: "2026-11-29T09:00:00",
              external_id: null,
            },
          ]),
          { status: 200 }
        ),
    });

    assert.equal(events[0].isManagedByWebPlanner, true);
    assert.equal(events[0].lockedManual, false);
    assert.equal(events[1].isManagedByWebPlanner, false);
    assert.equal(events[1].lockedManual, true);
  });

  it("génère un horizon_snapshot 90j Mode Van (médiane/MAD 60j, volume hebdo, records)", () => {
    const wellness = [
      { id: "2026-10-15", ctl: 55, atl: 50, hrv: 60, restingHR: 50, sleepSecs: 25200, HandgripDroit: 58, WBLTG: 11.2, WBLTD: 11.0, WBLTAsym: 0.2 },
      { id: "2026-11-05", ctl: 60, atl: 55, hrv: 64, restingHR: 48, sleepSecs: 27000, HandgripDroit: 60, WBLTG: 11.4, WBLTD: 11.1, WBLTAsym: 0.3 },
      { id: "2026-11-25", ctl: 63, atl: 58, hrv: 72, restingHR: 46, sleepSecs: 28800, HandgripDroit: 62, WBLTG: 11.5, WBLTD: 11.2, WBLTAsym: 0.3 },
    ];
    const activities = [
      { type: "Ride", start_date_local: "2026-11-10T09:00:00", moving_time: 7200, icu_training_load: 110 },
      { type: "WeightTraining", start_date_local: "2026-11-24T17:00:00", moving_time: 2100, icu_training_load: 35, EccentricStrainIndex: 155 },
    ];

    const snap = buildFallbackHorizonSnapshot90d({
      activities,
      wellness,
      profile: { weightKg: 70, ftpW: 280 },
      now: new Date("2026-11-26T12:00:00Z"),
    });

    assert.equal(snap.source, "intervals_api_90d");
    assert.equal(snap.currentLoad.ctl, 63);
    assert.equal(snap.biomarkers60d.hrv.median, 64);
    assert.equal(snap.biomarkers60d.hrv.mad, 4);
    assert.equal(snap.weeklyVolume.totalActivities90d, 2);
    assert.equal(snap.recentRecords.maxSessionLoad, 110);
    assert.equal(snap.recentRecords.maxEccentricStrain, 155);
    assert.equal(snap.recentRecords.maxHandgripKg, 62);
  });
});

describe("intervalsPlannerClient — diff sécurisé, WORKOUT vs NOTE & repli outbox", () => {
  it("formate Endurance/WebStrength en WORKOUT et protocoles en NOTE [PROTOCOLE] (sauf forceWorkoutCategory)", () => {
    const rideEv = formatDraftItemToIntervalEvent({
      date: "2026-11-30",
      slot: "am",
      type: "Ride",
      name: "Endurance SV1",
      description: "Main set\n- 60m 65-72%",
      durationMin: 75,
      estimatedLoad: 58,
    });
    assert.equal(rideEv.category, "WORKOUT");
    assert.equal(rideEv.external_id, "webplanner:2026-11-30:am");
    assert.equal(rideEv.moving_time, 4500);
    assert.equal(rideEv.icu_training_load, 58);

    const strengthEv = formatDraftItemToIntervalEvent({
      date: "2026-12-01",
      slot: "strength",
      type: "WeightTraining",
      name: "kBox Force",
      description: "Main set 3x\n- KBOX_SQUAT_HARNESS 45s",
      durationMin: 35,
      estimatedLoad: 33,
    });
    assert.equal(strengthEv.category, "WORKOUT");
    assert.equal(strengthEv.type, "WeightTraining");

    const breathNote = formatDraftItemToIntervalEvent({
      date: "2026-12-01",
      slot: "pm-breath",
      kind: "webbreath",
      name: "Cohérence vagale 4s/8s",
      description: "Respiration nasale 10 min.",
    });
    assert.equal(breathNote.category, "NOTE");
    assert.equal(breathNote.name, "[PROTOCOLE] Cohérence vagale 4s/8s");
    assert.ok(breathNote.description.includes(DEFAULT_SISTER_APP_URLS.webbreath));

    const forcedWorkout = formatDraftItemToIntervalEvent({
      date: "2026-12-01",
      slot: "mob",
      kind: "wblt-ankle-pwa",
      name: "Isométrie Soléaire",
      durationMin: 15,
      forceWorkoutCategory: true,
    });
    assert.equal(forcedWorkout.category, "WORKOUT");
  });

  it("computeCalendarDiff protège absolument les événements manuels tiers", () => {
    const draft = [
      {
        date: "2026-11-30",
        slot: "am",
        type: "Ride",
        name: "Endurance SV1 MAJ",
        description: "60m Z1",
        durationMin: 60,
        estimatedLoad: 48,
      },
    ];
    const remote = [
      {
        id: 1,
        category: "WORKOUT",
        type: "Ride",
        start_date_local: "2026-11-30T08:00:00",
        name: "Ancien SV1",
        description: "45m Z1",
        moving_time: 2700,
        external_id: "webplanner:2026-11-30:am",
      },
      {
        id: 2,
        category: "WORKOUT",
        type: "Run",
        start_date_local: "2026-12-02T08:00:00",
        name: "Séance WebPlanner supprimée",
        external_id: "webplanner:2026-12-02:run",
      },
      {
        id: 3,
        category: "WORKOUT",
        type: "Ride",
        start_date_local: "2026-12-03T09:00:00",
        name: "Sortie Club Manuelle",
        external_id: null,
      },
      {
        id: 4,
        category: "RACE_A",
        name: "Course Externe",
        start_date_local: "2026-12-06T09:00:00",
        external_id: "other-app:race-4",
      },
    ];

    const diff = computeCalendarDiff(draft, remote);
    assert.equal(diff.toUpsert.length, 1);
    assert.equal(diff.toUpsert[0].external_id, "webplanner:2026-11-30:am");
    assert.deepEqual(
      diff.toDelete.map((e) => e.id),
      [2]
    );
    assert.deepEqual(
      diff.untouchedManual.map((e) => e.id),
      [3, 4]
    );
  });

  it("pushWeeklyDraftToIntervals appelle bulk?upsert=true, DELETE ciblé et bascule sur outbox hors-ligne", async () => {
    /** @type {Array<{ url: string, method: string, body: any }>} */
    const requests = [];
    const draft = [
      {
        date: "2026-11-30",
        slot: "am",
        type: "Ride",
        name: "SV1",
        durationMin: 60,
        estimatedLoad: 50,
      },
      {
        date: "2026-11-30",
        slot: "pm",
        kind: "webmental",
        name: "NSDR Decomp",
        description: "10 min",
      },
    ];
    const remote = [
      { id: 77, external_id: "webplanner:2026-12-01:old" },
      { id: 88, external_id: "manual-user-event" },
    ];

    const okRes = await pushWeeklyDraftToIntervals({
      athleteId: "0",
      apiKey: "key_123",
      draftItems: draft,
      existingRemoteEvents: remote,
      fetchImpl: async (url, init) => {
        requests.push({
          url,
          method: init.method,
          body: init.body ? JSON.parse(String(init.body)) : null,
        });
        if (init.method === "POST") {
          return new Response(JSON.stringify([{ id: 501 }, { id: 502 }]), {
            status: 200,
          });
        }
        return new Response(null, { status: 204 });
      },
    });

    assert.equal(okRes.ok, true);
    assert.equal(okRes.upsertedCount, 2);
    assert.deepEqual(okRes.deletedIds, ["77"]);
    assert.equal(okRes.untouchedManualCount, 1);
    assert.equal(requests.length, 2);
    assert.match(requests[0].url, /\/athlete\/0\/events\/bulk\?upsert=true$/);
    assert.equal(requests[0].method, "POST");
    assert.equal(requests[0].body[0].category, "WORKOUT");
    assert.equal(requests[0].body[1].category, "NOTE");
    assert.match(requests[1].url, /\/athlete\/0\/events\/77$/);
    assert.equal(requests[1].method, "DELETE");

    // Repli outbox si réseau indisponible
    const outbox = createOutbox({ fallbackStorageKey: "TEST_WP_OUTBOX" });
    const offlineRes = await pushWeeklyDraftToIntervals({
      athleteId: "0",
      apiKey: "key_123",
      draftItems: draft,
      existingRemoteEvents: remote,
      weekKey: "2026-W49",
      outbox,
      maxRetries: 0,
      fetchImpl: async () => {
        throw new TypeError("Failed to fetch");
      },
    });

    assert.equal(offlineRes.ok, false);
    assert.equal(offlineRes.queuedOffline, true);
    assert.equal(offlineRes.outboxEntry.external_id, "webplanner:batch:2026-W49");
    assert.equal(await outbox.countOutbox(), 1);
  });
});
