"""Suite de tests unitaires (base DuckDB temporaire + mocks httpx) pour `horizon_pipeline`."""

from __future__ import annotations

from datetime import date, timedelta
import json
from pathlib import Path
import sys
import tempfile
import unittest

import duckdb
import httpx
import numpy as np
import polars as pl

ANALYTICS_DIR = Path(__file__).resolve().parents[1]
if str(ANALYTICS_DIR) not in sys.path:
    sys.path.insert(0, str(ANALYTICS_DIR))

from horizon_pipeline import (  # noqa: E402
    MAX_SNAPSHOT_BYTES,
    SIGMA_MAD_FACTOR,
    IntervalsApiClient,
    compute_horizon_snapshot,
    compute_robust_stats,
    ensure_schema,
    export_snapshot_json,
    ingest_local_sources,
    load_auto_env,
    push_snapshot_to_drive,
    redact_sensitive_text,
    run_pipeline,
    sanitize_text,
    upsert_activities,
    upsert_power_curves,
    upsert_wellness,
    validate_drive_webhook_url,
)
from models import HorizonSnapshot  # noqa: E402


class TestHorizonPipeline(unittest.TestCase):
    """Vérifie l'idempotence DuckDB, les calculs MAD/EWMA, Pydantic et les mocks API/Drive."""

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp_dir = Path(self._tmp.name)
        self.db_path = self.tmp_dir / "test_horizon.duckdb"
        self.snapshot_path = self.tmp_dir / "horizon_snapshot.json"
        self.exports_dir = self.tmp_dir / "exports"
        self.exports_dir.mkdir(parents=True, exist_ok=True)
        self.streams_dir = self.tmp_dir / "streams"
        self.streams_dir.mkdir(parents=True, exist_ok=True)
        self.parquet_path = self.tmp_dir / "missing.parquet"

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_compute_robust_stats_exact_mad_and_sigma_hat(self) -> None:
        values = [50.0, 52.0, 54.0, 56.0, 120.0]  # median=54, |x-med|=[4,2,0,2,66] -> MAD=2
        stats = compute_robust_stats(values)
        self.assertEqual(stats.count, 5)
        self.assertEqual(stats.median, 54.0)
        self.assertEqual(stats.mad, 2.0)
        self.assertEqual(stats.sigmaHat, round(SIGMA_MAD_FACTOR * 2.0, 2))
        self.assertEqual(stats.min, 50.0)
        self.assertEqual(stats.max, 120.0)
        self.assertEqual(stats.latest, 120.0)

        empty = compute_robust_stats([])
        self.assertEqual(empty.count, 0)
        self.assertIsNone(empty.median)
        self.assertIsNone(empty.sigmaHat)

    def test_idempotent_ingestion_local_csv_and_merge(self) -> None:
        # Création d'un CSV activités + biométrie + courbe de puissance dans tmp_dir
        act_csv = self.exports_dir / "1_Activites_1an.csv"
        act_csv.write_text(
            "start_date_local,name,type,moving_time,icu_training_load,z1_secs,z2_secs,z3_secs,z4_secs,z5_secs,icu_eftp\n"
            "2026-10-01 10:00:00,Sortie Endurance,Ride,3600,60,1800,1200,400,200,0,340\n"
            "2026-10-03 10:00:00,Seuil,Ride,3600,95,900,900,900,600,300,345\n",
            encoding="utf-8",
        )
        well_csv = self.exports_dir / "2_Biometrie_2semaines.csv"
        well_csv.write_text(
            "date,restingHR,hrv,ctl,atl,rampRate,HandgripGauche,HandgripDroit,CognitiveZ,PvtMedian\n"
            "2026-10-01,46,68,60,55,2.1,48.5,49.5,0.2,232\n"
            "2026-10-03,45,70,61,58,2.4,49.0,50.0,0.4,228\n",
            encoding="utf-8",
        )
        pdc_csv = self.exports_dir / "3_Courbes_Puissance.csv"
        pdc_csv.write_text(
            'sport,secs,duree_lisible,"42 days","90 days","1 year"\n'
            "Ride,5,5s,950,1100,1200\n"
            "Ride,60,1m,500,620,650\n"
            "Ride,300,5m,410,430,450\n"
            "Ride,1200,20m,340,360,400\n"
            "Ride,3600,1h,300,310,350\n",
            encoding="utf-8",
        )

        con = duckdb.connect(str(self.db_path))
        try:
            ensure_schema(con)
            # Enrichissement préalable d'une activité avec ID réel et decoupling + 1 doublon décalé de 20 min
            upsert_activities(
                con,
                [
                    {
                        "id": "i999",
                        "start_date_local": "2026-10-01T10:00:00",
                        "type": "Ride",
                        "moving_time": 3600,
                        "icu_training_load": 60,
                        "decoupling": 3.4,
                        "source": "local_parquet",
                    },
                    {
                        "id": "i1000",
                        "start_date_local": "2026-10-03T10:20:00",
                        "type": "Ride",
                        "moving_time": 3500,
                        "icu_training_load": 90,
                        "decoupling": 1.8,
                        "source": "local_parquet",
                    },
                ],
            )
            ingest_local_sources(con, parquet_path=self.parquet_path, exports_dir=self.exports_dir)
            ingest_local_sources(con, parquet_path=self.parquet_path, exports_dir=self.exports_dir)

            act_cnt = con.execute("SELECT COUNT(*) FROM activities_history").fetchone()[0]
            well_cnt = con.execute("SELECT COUNT(*) FROM wellness_history").fetchone()[0]
            pdc_cnt = con.execute("SELECT COUNT(*) FROM power_curves_history").fetchone()[0]

            # Les 2 activités CSV ont fusionné dans i999 (exact) et i1000 (chevauchement > 50 %)
            self.assertEqual(act_cnt, 2)
            self.assertEqual(well_cnt, 2)
            self.assertEqual(pdc_cnt, 15)  # 5 durées x 3 fenêtres

            merged = con.execute(
                "SELECT id, decoupling, z1_secs FROM activities_history WHERE id = 'i999'"
            ).fetchone()
            self.assertEqual(merged, ("i999", 3.4, 1800.0))
            merged_overlap = con.execute(
                "SELECT id, decoupling, z1_secs FROM activities_history WHERE id = 'i1000'"
            ).fetchone()
            self.assertEqual(merged_overlap, ("i1000", 1.8, 900.0))
        finally:
            con.close()

    def test_sustainable_ctl_excludes_overload_and_hrv_collapse(self) -> None:
        con = duckdb.connect(str(self.db_path))
        try:
            ensure_schema(con)
            start = date(2026, 1, 1)
            acts = []
            wells = []
            for i in range(90):
                d = start + timedelta(days=i)
                # Charge stable ~70 TSS/j pendant 75j, puis surcharge brutale + chute HRV sur 15j
                if i < 75:
                    tss = 70.0
                    hrv = 70.0 + (i % 3)  # 70, 71, 72 -> MAD=1, sigma_hat=1.4826
                else:
                    tss = 260.0  # Fait exploser ATL > 1.35 * CTL
                    hrv = 45.0   # Effondrement HRV (z < -1.5)
                acts.append(
                    {
                        "id": f"act_{i}",
                        "start_date_local": f"{d.isoformat()}T10:00:00",
                        "type": "Ride",
                        "moving_time": 3600.0,
                        "icu_training_load": tss,
                        "z1_secs": 2400.0,
                        "z3_secs": 900.0,
                        "z5_secs": 300.0,
                        "decoupling": 2.0 + 0.02 * i if i % 5 == 0 else None,
                        "source": "test",
                    }
                )
                wells.append(
                    {
                        "date": d.isoformat(),
                        "hrv": hrv,
                        "restingHR": 46.0,
                        "sleepSecs": 27000.0,
                        "CognitiveZ": 0.15,
                        "PvtMedian": 230.0,
                        "HandgripGauche": 48.0,
                        "HandgripDroit": 49.0,
                        "CogLoadUA": 22.0,
                        "OverallStress": 2.0,
                        "MuscularStress": 2.0,
                        "PhysicalCap": 4.0,
                        "WBLTAsym": 0.5,
                        "RaideurCheville": 8.0,
                        "source": "test",
                    }
                )
            upsert_activities(con, acts)
            upsert_wellness(con, wells)
            upsert_power_curves(
                con,
                [
                    {
                        "window_label": "90d",
                        "sport": "Ride",
                        "secs": sec,
                        "watts": w,
                        "as_of_date": start + timedelta(days=89),
                        "source": "test",
                    }
                    for sec, w in ((5, 1100), (60, 600), (300, 420), (1200, 350), (3600, 310))
                ],
            )

            snap = compute_horizon_snapshot(con, streams_dir=self.streams_dir)
            self.assertEqual(snap.source, "duckdb_long_term")
            self.assertEqual(snap.activitiesCount, 90)
            self.assertEqual(snap.wellnessDaysCount, 90)
            # Le CTL courant (après surcharge à 260 TSS/j) dépasse le CTL soutenable hors surcharge
            self.assertIsNotNone(snap.currentLoad.ctl)
            self.assertIsNotNone(snap.longTermLoadEnvelope.maxSustainableCtl)
            self.assertLess(
                snap.longTermLoadEnvelope.maxSustainableCtl,
                snap.currentLoad.ctl,
            )
            self.assertEqual(snap.longTermLoadEnvelope.threeZoneDistribution.ltSv1Pct, 66.67)
            self.assertEqual(snap.longTermLoadEnvelope.threeZoneDistribution.sv1ToSv2Pct, 25.0)
            self.assertEqual(snap.longTermLoadEnvelope.threeZoneDistribution.gtSv2Pct, 8.33)
            self.assertEqual(snap.biomarkers60d["sleepHours"].median, 7.5)
            self.assertEqual(snap.powerDurationCurve.estimatedFtpW, round(0.95 * 350, 1))

            # Validation Pydantic et taille < 150 Ko
            size_bytes = export_snapshot_json(snap, output_path=self.snapshot_path)
            self.assertLess(size_bytes, MAX_SNAPSHOT_BYTES)
            loaded = HorizonSnapshot.model_validate_json(self.snapshot_path.read_text(encoding="utf-8"))
            self.assertEqual(loaded.activitiesCount, 90)

            with self.assertRaises(ValueError):
                export_snapshot_json(snap, output_path=self.snapshot_path, max_bytes=200)
        finally:
            con.close()

    def test_mocked_sync_api_and_push_drive_with_retry_and_sanitization(self) -> None:
        api_attempts = {"wellness": 0}
        captured_drive_payload: dict[str, object] = {}

        def api_handler(request: httpx.Request) -> httpx.Response:
            path = request.url.path
            if path.endswith("/athlete/i12345"):
                return httpx.Response(200, json={"id": "i12345", "weight": 72.5, "ftp": 355})
            if path.endswith("/wellness"):
                api_attempts["wellness"] += 1
                if api_attempts["wellness"] == 1:
                    return httpx.Response(429, json={"error": "rate limit"})
                return httpx.Response(
                    200,
                    json=[
                        {
                            "id": "2026-11-20",
                            "hrv": 66.0,
                            "restingHR": 45.0,
                            "sleepSecs": 28800,
                            "HandgripGauche": 49.2,
                            "CognitiveZ": 0.35,
                            "ctl": 82.0,
                            "atl": 78.0,
                            "rampRate": 3.1,
                        }
                    ],
                )
            if path.endswith("/activities"):
                return httpx.Response(
                    200,
                    json=[
                        {
                            "id": "i9001",
                            "start_date_local": "2026-11-20T09:00:00",
                            "name": "<script>alert(1)</script>Sortie\x00Test",
                            "type": "Ride",
                            "moving_time": 5400,
                            "icu_training_load": 110,
                            "icu_eftp": 360,
                            "decoupling": 2.4,
                            "description": 'Notes [TELEMETRY_JSON]{"EccentricStrainIndex": 42.5}[/TELEMETRY_JSON]',
                        }
                    ],
                )
            if path.endswith("/power-curves"):
                return httpx.Response(
                    200,
                    json={
                        "list": [
                            {
                                "id": "90d",
                                "secs": [5, 60, 300, 1200, 3600],
                                "values": [1150, 640, 440, 370, 330],
                            }
                        ]
                    },
                )
            return httpx.Response(404)

        def drive_handler(request: httpx.Request) -> httpx.Response:
            if request.method == "POST":
                self.assertEqual(
                    request.headers.get("content-type"), "text/plain;charset=utf-8"
                )
                body = json.loads(request.content.decode("utf-8"))
                captured_drive_payload.update(body)
                return httpx.Response(
                    302,
                    headers={
                        "Location": "https://script.googleusercontent.com/macros/echo?user_content_key=ok"
                    },
                )
            # Redirection Apps Script : GET sans corps secret vers hôte Google vérifié
            self.assertEqual(request.method, "GET")
            self.assertEqual(request.url.host, "script.googleusercontent.com")
            self.assertEqual(request.content, b"")
            return httpx.Response(
                200,
                json={"ok": True, "snapshotKey": "horizon_snapshot", "fileId": "file_123"},
            )

        snap, size_bytes = run_pipeline(
            db_path=self.db_path,
            snapshot_path=self.snapshot_path,
            streams_dir=self.streams_dir,
            use_local_sources=False,
            use_sync_api=True,
            push_drive=True,
            days=30,
            athlete_id="i12345",
            api_key="dummy-key-never-real",
            drive_webhook_url="https://script.google.com/macros/s/AKfycbDummyDeploymentId123456/exec",
            drive_webhook_secret="dummy-secret",
            api_transport=httpx.MockTransport(api_handler),
            drive_transport=httpx.MockTransport(drive_handler),
        )

        self.assertEqual(api_attempts["wellness"], 2)
        self.assertLess(size_bytes, MAX_SNAPSHOT_BYTES)
        self.assertEqual(snap.profile.weightKg, 72.5)
        self.assertEqual(snap.profile.ftpW, 355.0)
        self.assertEqual(snap.biomarkers60d["EccentricStrainIndex"].latest, 42.5)
        self.assertEqual(captured_drive_payload.get("action"), "push_snapshot")
        self.assertEqual(captured_drive_payload.get("snapshot_key"), "horizon_snapshot")

        # Vérification anti-prompt injection sur le nom nettoyé en base DuckDB
        con = duckdb.connect(str(self.db_path), read_only=True)
        try:
            name = con.execute("SELECT name FROM activities_history WHERE id = 'i9001'").fetchone()[0]
            self.assertNotIn("<script>", name)
            self.assertNotIn("\x00", name)
            self.assertEqual(sanitize_text("<img src=x>Hello\nWorld"), "Hello World")
            runs = con.execute("SELECT status, pushed_drive FROM sync_runs").fetchall()
            self.assertEqual(runs, [("ok", True)])
        finally:
            con.close()

    def test_security_drive_webhook_validation_and_redirect_blocking(self) -> None:
        valid_url = "https://script.google.com/macros/s/AKfycbDummyDeploymentId123456/exec"
        self.assertEqual(validate_drive_webhook_url(f"  {valid_url}  "), valid_url)

        invalid_urls = [
            "",
            "http://script.google.com/macros/s/AKfycbDummyDeploymentId123456/exec",
            "https://user:pass@script.google.com/macros/s/AKfycbDummyDeploymentId123456/exec",
            "https://script.google.com/macros/s/AKfycbDummyDeploymentId123456/exec?foo=bar",
            "https://script.google.com/macros/s/AKfycbDummyDeploymentId123456/exec#frag",
            "https://evil.example.com/macros/s/AKfycbDummyDeploymentId123456/exec",
            "https://script.google.com/macros/s/short/exec",
        ]
        for bad_url in invalid_urls:
            with self.subTest(bad_url=bad_url):
                with self.assertRaises(ValueError):
                    validate_drive_webhook_url(bad_url)

        # Validation HTTPS stricte pour IntervalsApiClient
        with self.assertRaises(ValueError):
            IntervalsApiClient(
                athlete_id="i12345",
                api_key="dummy-key",
                base_url="http://intervals.icu/api/v1",
            )

        # Blocage d'une redirection 302 vers un hôte tiers (fuite SSRF/secret)
        con = duckdb.connect(str(self.db_path))
        try:
            ensure_schema(con)
            snap = compute_horizon_snapshot(con, streams_dir=self.streams_dir)
        finally:
            con.close()

        def evil_redirect_handler(_: httpx.Request) -> httpx.Response:
            return httpx.Response(
                302, headers={"Location": "https://evil.example.com/steal"}
            )

        with self.assertRaises(ValueError):
            push_snapshot_to_drive(
                snap,
                webhook_url=valid_url,
                secret="secret-xyz",
                transport=httpx.MockTransport(evil_redirect_handler),
            )

        # Vérification du masquage des secrets dans sync_runs.notes sur erreur HTTP
        def failing_drive_handler(_: httpx.Request) -> httpx.Response:
            return httpx.Response(403, json={"error": "forbidden"})

        with self.assertRaises(httpx.HTTPStatusError):
            run_pipeline(
                db_path=self.db_path,
                snapshot_path=self.snapshot_path,
                streams_dir=self.streams_dir,
                use_local_sources=False,
                use_sync_api=False,
                push_drive=True,
                drive_webhook_url=valid_url,
                drive_webhook_secret="secret-xyz",
                drive_transport=httpx.MockTransport(failing_drive_handler),
            )

        con_ro = duckdb.connect(str(self.db_path), read_only=True)
        try:
            notes = con_ro.execute(
                "SELECT notes FROM sync_runs WHERE status = 'error' ORDER BY started_at DESC LIMIT 1"
            ).fetchone()[0]
            self.assertNotIn("AKfycbDummyDeploymentId123456", notes)
            self.assertIn("[REDACTED]", notes)
            self.assertEqual(
                redact_sensitive_text(f"Error calling {valid_url} Basic YWJjZA=="),
                "Error calling https://script.google.com/macros/s/[REDACTED]/exec Basic [REDACTED]",
            )
        finally:
            con_ro.close()

    def test_load_auto_env_preserves_special_chars_in_temp_dotenv(self) -> None:
        tmp_env = self.tmp_dir / ".env"
        tmp_env.write_text(
            'INTERVALS_API_KEY="abc!def\\"ghi"\n'
            "INTERVALS_ATHLETE_ID=i98765\n"
            "UNRELATED_KEY=should_not_load\n",
            encoding="utf-8",
        )
        loaded = load_auto_env((tmp_env,))
        self.assertEqual(loaded["INTERVALS_API_KEY"], 'abc!def"ghi')
        self.assertEqual(loaded["INTERVALS_ATHLETE_ID"], "i98765")
        self.assertNotIn("UNRELATED_KEY", loaded)

    def test_streams_durability_kj_kg_and_tymewear_thresholds(self) -> None:
        # Poids athlète 70 kg :
        #   - Tranche "0" (< 10 kJ/kg = < 700 kJ) : 1200s à 400 W = 480 kJ (6.86 kJ/kg)
        #   - Phase de charge intermédiaire vers 1820 kJ (26.0 kJ/kg) : 5360s à 250 W = 1340 kJ
        #   - Tranche "30" (25-40 kJ/kg) : 1200s à 376 W (94 % de 400 W -> facteur 0.94)
        #   - Tranche "45" (>= 40 kJ/kg) : remplissage jusqu'à > 40 kJ/kg puis 300s à 350 W
        w_fresh = np.full(1200, 400.0)
        w_mid = np.full(5360, 250.0)
        w_30 = np.full(1200, 376.0)  # +451.2 kJ -> milieu à ~29.2 kJ/kg
        w_bridge = np.full(2600, 250.0)  # +650 kJ -> total ~2921 kJ = 41.7 kJ/kg
        w_45 = np.full(300, 350.0)
        watts = np.concatenate([w_fresh, w_mid, w_30, w_bridge, w_45])
        n = watts.size
        time_arr = np.arange(n, dtype=np.int64)

        # Injection de bandes TymeWear SV1 (dfa_a1 in [0.72, 0.78]) et SV2 ([0.47, 0.53])
        # + quelques points bruités (artifacts=12.0) qui doivent être ignorés
        dfa = np.full(n, 1.05, dtype=np.float64)
        hr = np.full(n, 120.0, dtype=np.float64)
        ve = np.full(n, 55.0, dtype=np.float64)
        rf = np.full(n, 28.0, dtype=np.float64)
        art = np.zeros(n, dtype=np.float64)

        # 50 points valides SV1 (watts=250.0 depuis w_mid)
        dfa[2000:2050] = 0.75
        hr[2000:2050] = 132.0
        ve[2000:2050] = 78.0
        rf[2000:2050] = 39.0
        # 20 points bruités dans SV1 (artifacts >= 5) à exclure
        dfa[2100:2120] = 0.75
        hr[2100:2120] = 199.0
        ve[2100:2120] = 150.0
        art[2100:2120] = 12.0

        # 50 points valides SV2 (watts=376.0 depuis w_30)
        dfa[6600:6650] = 0.50
        hr[6600:6650] = 162.0
        ve[6600:6650] = 112.0
        rf[6600:6650] = 48.0

        stream_file = self.streams_dir / "i_synth_01.parquet"
        pl.DataFrame(
            {
                "activity_id": ["i_synth_01"] * n,
                "time": time_arr,
                "watts": watts,
                "heartrate": hr,
                "dfa_a1": dfa,
                "respiration": rf,
                "tidal_volume_min": ve,
                "artifacts": art,
            }
        ).write_parquet(stream_file)

        con = duckdb.connect(str(self.db_path))
        try:
            ensure_schema(con)
            upsert_wellness(
                con, [{"date": "2026-11-20", "weight": 70.0, "hrv": 70.0, "source": "test"}]
            )
            upsert_activities(
                con,
                [
                    {
                        "id": "i_synth_01",
                        "start_date_local": "2026-11-20T09:00:00",
                        "type": "Ride",
                        "moving_time": float(n),
                        "icu_training_load": 180.0,
                        "source": "test",
                    }
                ],
            )
            snap = compute_horizon_snapshot(con, streams_dir=self.streams_dir)
            self.assertIsNotNone(snap.durabilityProfile)
            assert snap.durabilityProfile is not None
            self.assertEqual(snap.durabilityProfile.streamsAnalyzedCount, 1)
            self.assertEqual(snap.durabilityProfile.mmp20mByBucket["0"], 400.0)
            self.assertEqual(snap.durabilityProfile.mmp20mByBucket["30"], 376.0)
            self.assertEqual(snap.durabilityProfile.mmp5mByBucket["45"], 350.0)
            self.assertEqual(snap.durabilityProfile.retention20mAt30KjKgPct, 94.0)
            self.assertEqual(snap.durabilityProfile.recommendedLateRideFactor, 0.94)

            self.assertIsNotNone(snap.ventilatoryThresholds)
            assert snap.ventilatoryThresholds is not None
            self.assertEqual(snap.ventilatoryThresholds.streamsWithTymewearCount, 1)
            self.assertEqual(snap.ventilatoryThresholds.sv1WattsObserved, 250.0)
            self.assertEqual(snap.ventilatoryThresholds.sv1HrObserved, 132.0)
            self.assertEqual(snap.ventilatoryThresholds.sv1VeLMin, 78.0)
            self.assertEqual(snap.ventilatoryThresholds.sv1RfRpm, 39.0)
            self.assertEqual(snap.ventilatoryThresholds.sv2WattsObserved, 376.0)
            self.assertEqual(snap.ventilatoryThresholds.sv2HrObserved, 162.0)
            self.assertEqual(snap.ventilatoryThresholds.sv2VeLMin, 112.0)
            self.assertEqual(snap.ventilatoryThresholds.sv2RfRpm, 48.0)
        finally:
            con.close()

    def test_build_daily_ewma_series_ignores_nan_activity_fitness_fatigue(self) -> None:
        from horizon_pipeline import _build_daily_ewma_series

        con = duckdb.connect(":memory:")
        try:
            ensure_schema(con)
            ref_date = date(2026, 11, 28)
            con.execute(
                """
                INSERT INTO activities_history (
                    id, activity_date, start_date_local, type,
                    icu_training_load, icu_fitness, icu_fatigue
                ) VALUES
                    ('a1', ?, '2026-11-27T08:00:00', 'Ride', 80.0, CAST('NaN' AS DOUBLE), CAST('NaN' AS DOUBLE)),
                    ('a2', ?, '2026-11-28T08:00:00', 'Ride', 60.0, 50.0, 45.0)
                """,
                [date(2026, 11, 27), ref_date],
            )
            series, _ = _build_daily_ewma_series(con, ref_date)
            self.assertEqual(len(series), 2)
            for point in series:
                self.assertTrue(np.isfinite(point["ctl"]), f"CTL non fini: {point}")
                self.assertTrue(np.isfinite(point["atl"]), f"ATL non fini: {point}")
            self.assertEqual(series[-1]["ctl"], 50.0)
            self.assertEqual(series[-1]["atl"], 45.0)
        finally:
            con.close()

    def test_decoupled_acwr_and_foster_monotony_strain(self) -> None:
        from horizon_pipeline import _compute_decoupled_acwr_and_foster

        series = [{"tss": 50.0} for _ in range(21)] + [{"tss": 75.0} for _ in range(7)]
        acwr, mon, strain, alert = _compute_decoupled_acwr_and_foster(series)
        self.assertEqual(acwr, 1.5)
        self.assertEqual(mon, 10.0)
        self.assertEqual(strain, 5250.0)
        self.assertTrue(alert)

        zero_series = [{"tss": 0.0} for _ in range(7)]
        acwr0, mon0, strain0, alert0 = _compute_decoupled_acwr_and_foster(zero_series)
        self.assertEqual(acwr0, 0.0)
        self.assertEqual(mon0, 0.0)
        self.assertEqual(strain0, 0.0)
        self.assertFalse(alert0)


if __name__ == "__main__":
    unittest.main()
