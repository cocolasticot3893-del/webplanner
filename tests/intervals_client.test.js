import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { createOutbox } from "../outbox.js";
import { DEFAULT_SISTER_APP_URLS } from "../plannerVault.js";
import { createPlannerStorage } from "../storage.js";
import {
  HYDROGEN_MODEL_ID,
  buildModelFallbackChain,
  generateCoachBriefingWithGemini,
  parseGoalsDeterministicFallback,
  parseGoalsFromNaturalLanguageWithGemini,
} from "../geminiCoach.js";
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
  syncIntervalsDatabase,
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

  it("syncIntervalsDatabase exécute le backfill 365j puis la sync incrémentale rapide", async () => {
    const storage = createPlannerStorage({
      fallbackStorageKey: "TEST_WP_SYNC_DB",
    });
    const calledUrls = [];

    const mockFetch = async (url) => {
      calledUrls.push(url);
      if (url.includes("/wellness")) {
        return new Response(
          JSON.stringify([
            { id: "2026-11-25", ctl: 70, atl: 65, hrv: 66, restingHR: 47 },
            { id: "2026-11-26", ctl: 71, atl: 66, hrv: 68, restingHR: 46 },
          ]),
          { status: 200 }
        );
      }
      if (url.includes("/activities")) {
        return new Response(
          JSON.stringify([
            {
              id: "a1",
              type: "Ride",
              name: "Sortie Base",
              start_date_local: "2026-11-21T09:00:00",
              moving_time: 10800,
              icu_training_load: 150,
            },
            {
              id: "a2",
              type: "Ride",
              name: "Sortie Seuil",
              start_date_local: "2026-11-25T17:00:00",
              moving_time: 5400,
              icu_training_load: 95,
            },
          ]),
          { status: 200 }
        );
      }
      if (url.includes("/events")) {
        return new Response(
          JSON.stringify([
            {
              id: "ev_1",
              category: "RACE_A",
              name: "Course Test",
              start_date_local: "2026-12-05T09:00:00",
            },
          ]),
          { status: 200 }
        );
      }
      return new Response(
        JSON.stringify({
          id: "i42",
          name: "Alex",
          icu_weight: 70,
          sportSettings: [{ types: ["Ride"], ftp: 300 }],
        }),
        { status: 200 }
      );
    };

    // 1. Premier appel -> backfill complet 365j / 180j
    const firstSync = await syncIntervalsDatabase({
      athleteId: "i42",
      apiKey: "key_sync",
      todayIso: "2026-11-26",
      storageApi: storage,
      fetchImpl: mockFetch,
    });

    assert.equal(firstSync.mode, "backfill");
    assert.equal(firstSync.totalActivities, 2);
    assert.equal(firstSync.totalWellnessDays, 2);
    assert.equal(firstSync.plannedEvents.length, 1);
    assert.equal(firstSync.snapshot.source, "intervals_db_local");
    assert.ok(
      calledUrls.some((u) => u.includes("/activities?oldest=2025-11-26&newest=2026-11-26"))
    );
    assert.ok(
      calledUrls.some((u) => u.includes("/wellness?oldest=2026-05-30&newest=2026-11-26"))
    );
    assert.ok(
      calledUrls.some((u) => u.includes("/events?oldest=2026-11-26&newest=2026-12-10"))
    );

    // 2. Second appel -> incrémental depuis max(2026-11-25 - 7j = 2026-11-18, 2026-11-26 - 14j = 2026-11-12) = 2026-11-18
    calledUrls.length = 0;
    const secondSync = await syncIntervalsDatabase({
      athleteId: "i42",
      apiKey: "key_sync",
      todayIso: "2026-11-26",
      storageApi: storage,
      fetchImpl: mockFetch,
    });

    assert.equal(secondSync.mode, "incremental");
    assert.ok(
      calledUrls.some((u) => u.includes("/activities?oldest=2026-11-18&newest=2026-11-26"))
    );
  });
});

describe("geminiCoach.js — auto-switch gemini-4-hydrogen et traducteur d'objectifs", () => {
  it("place gemini-4-hydrogen en tête en mode auto et bascule sur gemini-3.5-flash en cas de 404", async () => {
    const chain = buildModelFallbackChain("auto");
    assert.equal(chain[0], HYDROGEN_MODEL_ID);
    assert.equal(chain[1], "gemini-3.5-flash");

    const triedEndpoints = [];
    const briefing = await generateCoachBriefingWithGemini({
      enabled: true,
      apiKey: "gem_test_key",
      model: "auto",
      autoFallback: true,
      weeklyDraft: {
        weekKey: "2026-W49",
        summary: { totalTss: 420 },
        sessions: [
          {
            date: "2026-12-01",
            category: "WORKOUT",
            type: "Ride",
            name: "Endurance SV1",
            durationMin: 90,
          },
        ],
      },
      fetchImpl: async (url) => {
        triedEndpoints.push(url);
        if (url.includes("gemini-4-hydrogen:generateContent")) {
          return new Response("Not Found", { status: 404 });
        }
        if (url.includes("?pageSize=100")) {
          return new Response(
            JSON.stringify({
              models: [
                {
                  name: "models/gemini-3.5-flash",
                  supportedGenerationMethods: ["generateContent"],
                },
              ],
            }),
            { status: 200 }
          );
        }
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        weekBriefing: "Semaine solide après bascule auto.",
                        nutritionReminder: "85 g/h Malto:Fructose 1:0.8.",
                        mentalCue: "Quiet Eye 2 min.",
                        dayNotes: [{ date: "2026-12-01", note: "Z1 nasal." }],
                      }),
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200 }
        );
      },
    });

    assert.equal(briefing.source, "GEMINI");
    assert.equal(briefing.model, "gemini-3.5-flash");
    assert.equal(briefing.switchedFrom, "gemini-4-hydrogen");
    assert.ok(triedEndpoints.some((u) => u.includes("gemini-4-hydrogen")));
    assert.ok(triedEndpoints.some((u) => u.includes("gemini-3.5-flash")));
  });

  it("parseGoalsFromNaturalLanguageWithGemini bascule sur modèle valide et parseGoalsDeterministicFallback fonctionne hors-ligne", async () => {
    const parsedGemini = await parseGoalsFromNaturalLanguageWithGemini({
      text: "Je veux préparer l'Étape du Tour le 18 juillet 2027 avec 20h/sem et monter mon SV2 à 370W",
      todayIso: "2026-11-27",
      apiKey: "gem_test_key",
      model: "auto",
      fetchImpl: async (url) => {
        if (url.includes("gemini-4-hydrogen:generateContent")) {
          return new Response("Unavailable", { status: 503 });
        }
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        summary: "Plan structuré vers l'Étape du Tour.",
                        goals: [
                          {
                            title: "Étape du Tour 2027",
                            horizon: "long",
                            category: "event",
                            priority: "A",
                            targetDate: "2027-07-18",
                            targetCtl: 95,
                          },
                          {
                            title: "Progression SV2 370 W",
                            horizon: "medium",
                            category: "physio",
                            priority: "B",
                            metricKey: "sv2W",
                            targetValue: 370,
                          },
                        ],
                        suggestedMesocycle: {
                          name: "Base Aérobie 20h",
                          durationWeeks: 6,
                          distributionModel: "polarized",
                          targetWeeklyHours: 20,
                          focusNote: "Volume Z1 + rappels SV2",
                        },
                      }),
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200 }
        );
      },
    });

    assert.equal(parsedGemini.source, "gemini");
    assert.equal(parsedGemini.modelUsed, "gemini-3.5-flash");
    assert.equal(parsedGemini.switchedFrom, "gemini-4-hydrogen");
    assert.equal(parsedGemini.goals.length, 2);
    assert.equal(parsedGemini.goals[0].targetDate, "2027-07-18");
    assert.equal(parsedGemini.goals[1].metrics.targetValue, 370);
    assert.equal(parsedGemini.suggestedMesocycle.durationWeeks, 6);

    const offlineParsed = parseGoalsDeterministicFallback(
      "Cyclosportive le 20 juin 2027, atteindre 4.8 W/kg, FTP 340W et tenir 18h/sem avec kBox",
      { todayIso: "2026-11-27" }
    );
    assert.equal(offlineParsed.source, "deterministic");
    assert.equal(offlineParsed.modelUsed, null);
    assert.ok(offlineParsed.goals.some((g) => g.targetDate === "2027-06-20"));
    assert.ok(offlineParsed.goals.some((g) => g.metrics?.targetValue === 4.8));
    assert.ok(offlineParsed.goals.some((g) => g.metrics?.targetValue === 340));
    assert.ok(offlineParsed.goals.some((g) => g.metrics?.targetWeeklyHours === 18));
    assert.equal(offlineParsed.suggestedMesocycle.targetWeeklyHours, 18);

    const noFalseWattParsed = parseGoalsDeterministicFallback(
      "Objectif 4.4 W/kg a SV2 et garder 25h/semaine",
      { todayIso: "2026-11-27" }
    );
    assert.ok(
      noFalseWattParsed.goals.some(
        (g) => g.metrics?.metric === "wPerKg" && g.metrics?.targetValue === 4.4
      )
    );
    assert.ok(
      noFalseWattParsed.goals.some((g) => g.metrics?.targetWeeklyHours === 25)
    );
    assert.equal(
      noFalseWattParsed.goals.some((g) => g.metrics?.metric === "sv2W"),
      false
    );
  });
});

describe("Lot 1 durcissement — unicité bi-quotidien, outbox, idempotence partielle & XSS Markdown", () => {
  it("garantit l'unicité des external_id en bi-quotidien de même type sans slot", () => {
    const diff = computeCalendarDiff(
      [
        { date: "2026-11-30", type: "Ride", name: "Matin Z1", durationMin: 60 },
        { date: "2026-11-30", type: "Ride", name: "Soir Z1", durationMin: 45 },
      ],
      []
    );
    assert.equal(diff.toUpsert.length, 2);
    assert.notEqual(diff.toUpsert[0].external_id, diff.toUpsert[1].external_id);

    const dupSlotDiff = computeCalendarDiff(
      [
        { date: "2026-11-30", slot: "ride", type: "Ride", name: "Matin", durationMin: 60 },
        { date: "2026-11-30", slot: "ride", type: "Ride", name: "Soir", durationMin: 45 },
      ],
      []
    );
    assert.equal(dupSlotDiff.toUpsert.length, 2);
    assert.notEqual(dupSlotDiff.toUpsert[0].external_id, dupSlotDiff.toUpsert[1].external_id);
  });

  it("met à jour le payload, updatedAt et réinitialise attempts lors d'un ré-enfilage outbox", async () => {
    const outbox = createOutbox({
      dbName: "test_outbox_lot1",
      fallbackKey: "test_outbox_lot1_fb",
      indexedDBImpl: null,
    });
    await outbox.clearOutbox();

    const first = await outbox.enqueueOutbox({
      external_id: "webplanner:batch:2026-W49",
      toUpsert: [{ name: "v1" }],
      toDelete: [],
    });
    await outbox.flushOutbox(async () => {
      throw new Error("offline");
    });
    const afterFail = (await outbox.listOutbox())[0];
    assert.equal(afterFail.attempts, 1);
    assert.ok(afterFail.lastError);

    const updated = await outbox.enqueueOutbox({
      external_id: "webplanner:batch:2026-W49",
      toUpsert: [{ name: "v2" }],
      toDelete: [],
    });
    assert.equal(updated.payload.toUpsert[0].name, "v2");
    assert.equal(updated.attempts, 0);
    assert.equal(updated.lastError, null);
    assert.ok(typeof updated.updatedAt === "string" && updated.updatedAt.length > 0);
    assert.equal(updated.createdAt, first.createdAt);
    assert.equal(await outbox.countOutbox(), 1);
  });

  it("traite DELETE 404 comme succès et n'enfile que les opérations non confirmées sur échec partiel", async () => {
    const outbox = createOutbox({
      dbName: "test_outbox_partial_lot1",
      fallbackKey: "test_outbox_partial_lot1_fb",
      indexedDBImpl: null,
    });
    await outbox.clearOutbox();

    let postCalls = 0;
    const deleteCalls = [];
    const fetchMock = async (url, init = {}) => {
      const method = init.method || "GET";
      if (method === "POST" && String(url).includes("/events/bulk")) {
        postCalls += 1;
        return new Response(JSON.stringify([{ id: 901 }]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (method === "DELETE") {
        deleteCalls.push(String(url));
        if (String(url).endsWith("/101")) {
          return new Response("Not found", { status: 404 });
        }
        throw new Error("network down");
      }
      return new Response("[]", { status: 200 });
    };

    const res = await pushWeeklyDraftToIntervals({
      athleteId: "0",
      apiKey: "test_key",
      weekKey: "2026-W49",
      outbox,
      fetchImpl: fetchMock,
      maxRetries: 0,
      draftItems: [
        { date: "2026-12-01", slot: "am", type: "Ride", name: "Nouvelle", durationMin: 60 },
      ],
      existingRemoteEvents: [
        { id: 101, external_id: "webplanner:2026-12-02:old1" },
        { id: 102, external_id: "webplanner:2026-12-03:old2" },
      ],
    });

    assert.equal(postCalls, 1);
    assert.equal(deleteCalls.length, 2);
    assert.equal(res.ok, false);
    assert.equal(res.queuedOffline, true);
    assert.deepEqual(res.outboxEntry.payload.toUpsert, []);
    assert.deepEqual(res.outboxEntry.payload.toDelete, [
      { id: 102, external_id: "webplanner:2026-12-03:old2" },
    ]);
  });

  it("rejette les liens Markdown javascript:/data: et autorise uniquement http(s) dans gemini-help-widget.js", async () => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const vm = await import("node:vm");
    const src = fs.readFileSync(
      path.resolve(process.cwd(), "gemini-help-widget.js"),
      "utf8"
    );
    const startIdx = src.indexOf("function escapeHtml(");
    const endIdx = src.indexOf("function redactSecret(");
    assert.ok(startIdx > 0 && endIdx > startIdx);
    const snippet = `${src.slice(startIdx, endIdx)}\nthis.renderSafeMarkdown = renderSafeMarkdown;`;
    const ctx = {};
    vm.runInNewContext(snippet, ctx);

    const xssHtml = ctx.renderSafeMarkdown("[Cliquez](javascript:alert(1)) et [Data](data:text/html,hi)");
    assert.equal(xssHtml.includes("javascript:"), false);
    assert.equal(xssHtml.includes("data:text/html"), false);
    assert.equal(xssHtml.includes("<a "), false);
    assert.ok(xssHtml.includes("Cliquez"));

    const safeHtml = ctx.renderSafeMarkdown("[Intervals](https://intervals.icu)");
    assert.ok(safeHtml.includes('<a href="https://intervals.icu" target="_blank" rel="noopener noreferrer">Intervals</a>'));
  });
});

