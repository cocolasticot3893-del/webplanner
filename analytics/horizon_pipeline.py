"""Pipeline analytique long terme (Python + DuckDB) pour WebPlanner.

Maintient une base locale DuckDB (`athlete_horizon.duckdb`) alimentée de façon
idempotente depuis :
  1. les sources locales (`--local-sources`) : Parquet & exports CSV NotebookLM ;
  2. l'API Intervals.icu (`--sync-api`, optionnel) via `httpx` + `tenacity`.

Calcule les baselines robustes 60j/180j (médiane, MAD, sigma_hat = 1.4826 * MAD),
l'enveloppe de charge EWMA long terme (CTL, ATL, TSB, maxSustainableCtl, p90 ramp),
la répartition 3 zones (<SV1, SV1-SV2, >SV2), la tendance Pa:Hr et la courbe
puissance-durée, puis exporte `data/horizon_snapshot.json` (< 150 Ko) validé par
Pydantic v2 et optionnellement synchronisé vers Google Drive (`--push-drive`).
"""

from __future__ import annotations

import argparse
import base64
from datetime import date, datetime, timedelta, timezone
import glob
import json
import math
import os
from pathlib import Path
import re
import sys
from typing import Any
from urllib.parse import urlsplit
import uuid

from dotenv import dotenv_values
import duckdb
import httpx
import numpy as np
import polars as pl
from tenacity import (
    retry,
    retry_if_exception_type,
    stop_after_attempt,
    wait_exponential_jitter,
)

try:
    from .models import (
        AthleteProfileSummary,
        BiomarkerBaselineStats,
        CurrentLoadSnapshot,
        DecouplingTrendSummary,
        DurabilityProfileSummary,
        HorizonSnapshot,
        LongTermLoadEnvelope,
        PowerDurationCurveSummary,
        RecentRecordsSummary,
        SportVolumeSummary,
        ThreeZoneDistribution,
        ThresholdTrendPoint,
        VentilatoryThresholdsSummary,
        WeeklyVolumeSummary,
    )
except ImportError:
    from models import (  # type: ignore[no-redef]
        AthleteProfileSummary,
        BiomarkerBaselineStats,
        CurrentLoadSnapshot,
        DecouplingTrendSummary,
        DurabilityProfileSummary,
        HorizonSnapshot,
        LongTermLoadEnvelope,
        PowerDurationCurveSummary,
        RecentRecordsSummary,
        SportVolumeSummary,
        ThreeZoneDistribution,
        ThresholdTrendPoint,
        VentilatoryThresholdsSummary,
        WeeklyVolumeSummary,
    )


_WORKSPACE_ROOT = Path(os.environ.get("WORKSPACE_ROOT") or Path(__file__).resolve().parents[3])
DEFAULT_DB_PATH = _WORKSPACE_ROOT / "90_DATA" / "sport" / "athlete_horizon.duckdb"
DEFAULT_PARQUET_PATH = _WORKSPACE_ROOT / "90_DATA" / "pedaling_cache" / "activities_meta.parquet"
DEFAULT_STREAMS_DIR = _WORKSPACE_ROOT / "90_DATA" / "pedaling_cache" / "streams"
DEFAULT_EXPORTS_DIR = _WORKSPACE_ROOT / "90_DATA" / "sport" / "exports_notebooklm"
DEFAULT_SNAPSHOT_PATH = Path(__file__).resolve().parents[1] / "data" / "horizon_snapshot.json"

INTERVALS_BASE_URL = "https://intervals.icu/api/v1"
MAX_SNAPSHOT_BYTES = 150 * 1024  # 153 600 octets strict
SIGMA_MAD_FACTOR = 1.4826
ACWR_MAX_SUSTAINABLE = 1.35
TSB_RATIO_MIN_SUSTAINABLE = -0.35
HRV_COLLAPSE_Z_THRESHOLD = -1.5

ATHLETE_ID_RE = re.compile(r"^(0|i?\d+)$")
DRIVE_WEBHOOK_URL_RE = re.compile(
    r"^https://script\.google\.com/macros/s/[A-Za-z0-9_-]{20,}/exec$"
)
ALLOWED_DRIVE_REDIRECT_HOSTS = frozenset(
    {"script.google.com", "script.googleusercontent.com"}
)
DRIVE_MACRO_SECRET_RE = re.compile(
    r"(https://script\.google\.com/macros/s/)[^/\s\"']+(/exec)?"
)
BASIC_AUTH_RE = re.compile(r"(Basic\s+)[A-Za-z0-9+/=]+", re.IGNORECASE)
HTML_TAG_RE = re.compile(r"<[^>]*>")
CONTROL_CHARS_RE = re.compile(r"[\x00-\x1f\x7f]")
TELEMETRY_JSON_RE = re.compile(r"\[TELEMETRY_JSON\]\s*(\{.*?\})\s*(?:\[/TELEMETRY_JSON\]|$)", re.DOTALL)

CUSTOM_WELLNESS_FIELDS: tuple[str, ...] = (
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
)

CORE_BIOMARKER_KEYS: tuple[str, ...] = (
    "hrv",
    "restingHR",
    "sleepHours",
    "CognitiveZ",
    "PvtMedian",
    "PvtLapses",
    "StroopIES",
    "HandgripGauche",
    "HandgripDroit",
    "CogLoadUA",
    "OverallStress",
    "MuscularStress",
    "PhysicalCap",
    "WBLTAsym",
    "RaideurCheville",
    "EccentricStrainIndex",
    "WBLTG",
    "WBLTD",
    "EveningSrpe",
    "CogHours",
    "MentalDemand",
    "FrustrationTilt",
    "EmotionalBalance",
    "FuelingRecov",
    "SleepHygiene",
)

PDC_DURATIONS: tuple[tuple[int, str], ...] = (
    (5, "5s"),
    (60, "1m"),
    (300, "5m"),
    (1200, "20m"),
    (3600, "60m"),
)


class _RetryableHttpError(RuntimeError):
    """Erreur HTTP transitoire éligible au backoff exponentiel."""


def sanitize_text(value: Any, max_len: int = 160) -> str:
    """Nettoie un texte externe contre l'injection de balises ou caractères de contrôle."""
    if value is None:
        return ""
    cleaned = HTML_TAG_RE.sub(" ", str(value))
    cleaned = CONTROL_CHARS_RE.sub(" ", cleaned)
    cleaned = " ".join(cleaned.split()).strip()
    if max_len > 0 and len(cleaned) > max_len:
        return cleaned[:max_len].rstrip()
    return cleaned


def redact_sensitive_text(value: str) -> str:
    """Masque les identifiants secrets de webhook Apps Script et jetons Basic."""
    masked = DRIVE_MACRO_SECRET_RE.sub(r"\1[REDACTED]\2", value)
    masked = BASIC_AUTH_RE.sub(r"\1[REDACTED]", masked)
    return masked


def validate_drive_webhook_url(url: str) -> str:
    """Valide strictement une URL de déploiement Google Apps Script HTTPS."""
    clean = str(url or "").strip()
    if not clean:
        raise ValueError("URL webhook Drive manquante (`DRIVE_WEBHOOK_URL`).")

    parts = urlsplit(clean)
    if parts.scheme != "https":
        raise ValueError("URL webhook Drive invalide : le schéma HTTPS est obligatoire.")
    if parts.username is not None or parts.password is not None:
        raise ValueError("URL webhook Drive invalide : identifiants intégrés interdits.")
    if parts.query or parts.fragment:
        raise ValueError("URL webhook Drive invalide : paramètres query ou fragment interdits.")
    if not DRIVE_WEBHOOK_URL_RE.fullmatch(clean):
        raise ValueError(
            "URL webhook Drive invalide : format attendu "
            "`https://script.google.com/macros/s/<ID>/exec`."
        )
    return clean


def to_finite_float(value: Any) -> float | None:
    """Convertit une valeur en flottant fini ou None."""
    if value is None or isinstance(value, bool):
        return None
    try:
        num = float(value)
    except (TypeError, ValueError):
        return None
    return num if math.isfinite(num) else None


def to_positive_float(value: Any) -> float | None:
    """Convertit une valeur en flottant strictement positif ou None."""
    num = to_finite_float(value)
    return num if num is not None and num > 0 else None


def parse_iso_date(value: Any) -> date | None:
    """Extrait une date YYYY-MM-DD depuis une date, datetime ou chaîne ISO."""
    if value is None:
        return None
    if isinstance(value, datetime):
        return value.date()
    if isinstance(value, date):
        return value
    raw = str(value).strip()[:10]
    if len(raw) != 10:
        return None
    try:
        return date.fromisoformat(raw)
    except ValueError:
        return None


def normalize_timestamp_iso(value: Any) -> str | None:
    """Normalise un horodatage vers YYYY-MM-DDTHH:MM:SS."""
    if value is None:
        return None
    if isinstance(value, datetime):
        return value.strftime("%Y-%m-%dT%H:%M:%S")
    if isinstance(value, date):
        return f"{value.isoformat()}T00:00:00"
    raw = str(value).strip().replace(" ", "T")
    if len(raw) >= 19:
        return raw[:19]
    if len(raw) == 10:
        return f"{raw}T00:00:00"
    return raw or None


def compute_robust_stats(values: list[float], precision: int = 2) -> BiomarkerBaselineStats:
    """Calcule n, médiane, MAD, sigma_hat = 1.4826*MAD, min, max et latest."""
    clean = [v for v in values if v is not None and math.isfinite(v)]
    if not clean:
        return BiomarkerBaselineStats(
            count=0,
            median=None,
            mad=None,
            sigmaHat=None,
            min=None,
            max=None,
            latest=None,
        )
    arr = np.asarray(clean, dtype=np.float64)
    med = float(np.median(arr))
    mad = float(np.median(np.abs(arr - med)))
    sigma_hat = SIGMA_MAD_FACTOR * mad
    return BiomarkerBaselineStats(
        count=int(arr.size),
        median=round(med, precision),
        mad=round(mad, precision),
        sigmaHat=round(sigma_hat, precision),
        min=round(float(np.min(arr)), precision),
        max=round(float(np.max(arr)), precision),
        latest=round(float(arr[-1]), precision),
    )


def ensure_schema(con: duckdb.DuckDBPyConnection) -> None:
    """Initialise de façon idempotente les 4 tables analytiques DuckDB."""
    con.execute(
        """
        CREATE TABLE IF NOT EXISTS activities_history (
            id VARCHAR PRIMARY KEY,
            start_date_local VARCHAR NOT NULL,
            activity_date DATE NOT NULL,
            name VARCHAR,
            type VARCHAR,
            trainer BOOLEAN,
            moving_time DOUBLE,
            elapsed_time DOUBLE,
            distance DOUBLE,
            total_elevation_gain DOUBLE,
            icu_training_load DOUBLE,
            icu_average_watts DOUBLE,
            icu_normalized_watts DOUBLE,
            icu_weighted_avg_watts DOUBLE,
            icu_ftp DOUBLE,
            icu_eftp DOUBLE,
            icu_pm_ftp DOUBLE,
            icu_pm_cp DOUBLE,
            icu_pm_w_prime DOUBLE,
            average_heartrate DOUBLE,
            max_heartrate DOUBLE,
            average_cadence DOUBLE,
            avg_lr_balance DOUBLE,
            decoupling DOUBLE,
            icu_rpe DOUBLE,
            icu_fitness DOUBLE,
            icu_fatigue DOUBLE,
            tsb_form DOUBLE,
            z1_secs DOUBLE,
            z2_secs DOUBLE,
            z3_secs DOUBLE,
            z4_secs DOUBLE,
            z5_secs DOUBLE,
            z6_secs DOUBLE,
            z7_secs DOUBLE,
            hr_z1_secs DOUBLE,
            hr_z2_secs DOUBLE,
            hr_z3_secs DOUBLE,
            hr_z4_secs DOUBLE,
            hr_z5_secs DOUBLE,
            hr_z6_secs DOUBLE,
            hr_z7_secs DOUBLE,
            eccentric_strain_index DOUBLE,
            source VARCHAR,
            ingested_at TIMESTAMP
        )
        """
    )

    custom_cols_sql = ",\n            ".join(f'"{col}" DOUBLE' for col in CUSTOM_WELLNESS_FIELDS)
    con.execute(  # security: ignore-line
        f"""
        CREATE TABLE IF NOT EXISTS wellness_history (
            date DATE PRIMARY KEY,
            restingHR DOUBLE,
            hrv DOUBLE,
            hrvSDNN DOUBLE,
            sleepSecs DOUBLE,
            sleepScore DOUBLE,
            sleepQuality DOUBLE,
            readiness DOUBLE,
            soreness DOUBLE,
            fatigue DOUBLE,
            motivation DOUBLE,
            weight DOUBLE,
            ctl DOUBLE,
            atl DOUBLE,
            tsb DOUBLE,
            rampRate DOUBLE,
            ctlLoad DOUBLE,
            atlLoad DOUBLE,
            Ride_eftp DOUBLE,
            EccentricStrainIndex DOUBLE,
            {custom_cols_sql},
            source VARCHAR,
            ingested_at TIMESTAMP
        )
        """
    )

    con.execute(
        """
        CREATE TABLE IF NOT EXISTS power_curves_history (
            window_label VARCHAR NOT NULL,
            sport VARCHAR NOT NULL,
            secs INTEGER NOT NULL,
            watts DOUBLE,
            watts_kg DOUBLE,
            as_of_date DATE NOT NULL,
            source VARCHAR,
            ingested_at TIMESTAMP,
            PRIMARY KEY (window_label, sport, secs, as_of_date)
        )
        """
    )

    con.execute(
        """
        CREATE TABLE IF NOT EXISTS sync_runs (
            run_id VARCHAR PRIMARY KEY,
            started_at TIMESTAMP NOT NULL,
            finished_at TIMESTAMP,
            mode VARCHAR NOT NULL,
            activities_upserted INTEGER DEFAULT 0,
            wellness_upserted INTEGER DEFAULT 0,
            power_curves_upserted INTEGER DEFAULT 0,
            snapshot_bytes INTEGER DEFAULT 0,
            pushed_drive BOOLEAN DEFAULT FALSE,
            status VARCHAR NOT NULL,
            notes VARCHAR
        )
        """
    )


ACTIVITY_COLUMNS: tuple[str, ...] = (
    "id",
    "start_date_local",
    "activity_date",
    "name",
    "type",
    "trainer",
    "moving_time",
    "elapsed_time",
    "distance",
    "total_elevation_gain",
    "icu_training_load",
    "icu_average_watts",
    "icu_normalized_watts",
    "icu_weighted_avg_watts",
    "icu_ftp",
    "icu_eftp",
    "icu_pm_ftp",
    "icu_pm_cp",
    "icu_pm_w_prime",
    "average_heartrate",
    "max_heartrate",
    "average_cadence",
    "avg_lr_balance",
    "decoupling",
    "icu_rpe",
    "icu_fitness",
    "icu_fatigue",
    "tsb_form",
    "z1_secs",
    "z2_secs",
    "z3_secs",
    "z4_secs",
    "z5_secs",
    "z6_secs",
    "z7_secs",
    "hr_z1_secs",
    "hr_z2_secs",
    "hr_z3_secs",
    "hr_z4_secs",
    "hr_z5_secs",
    "hr_z6_secs",
    "hr_z7_secs",
    "eccentric_strain_index",
    "source",
    "ingested_at",
)


def _interval_overlap_ratio(
    ts_a: str, dur_a: float | None, ts_b: str, dur_b: float | None
) -> float:
    """Calcule le ratio de chevauchement temporel entre deux séances [0, 1]."""
    if not dur_a or not dur_b or dur_a <= 0 or dur_b <= 0:
        return 0.0
    try:
        start_a = datetime.fromisoformat(ts_a[:19]).timestamp()
        start_b = datetime.fromisoformat(ts_b[:19]).timestamp()
    except ValueError:
        return 0.0
    end_a = start_a + dur_a
    end_b = start_b + dur_b
    overlap = min(end_a, end_b) - max(start_a, start_b)
    if overlap <= 0:
        return 0.0
    return overlap / min(dur_a, dur_b)


def _batch_upsert_sql(
    con: duckdb.DuckDBPyConnection,
    insert_prefix: str,
    conflict_suffix: str,
    rows: list[tuple[Any, ...]],
    ncols: int,
    chunk_size: int = 100,
) -> None:
    """Exécute un upsert multi-lignes par paquets SQL paramétrés (300x plus rapide)."""
    if not rows:
        return
    row_ph = f"({', '.join(['?'] * ncols)})"
    for idx in range(0, len(rows), chunk_size):
        chunk = rows[idx : idx + chunk_size]
        values_sql = ", ".join([row_ph] * len(chunk))
        flat_params = [val for row in chunk for val in row]
        sql = f"{insert_prefix} VALUES {values_sql} {conflict_suffix}".strip()
        con.execute(sql, flat_params)


def _merge_tuple_rows(
    existing_row: tuple[Any, ...], new_row: tuple[Any, ...], overwrite_indices: set[int]
) -> tuple[Any, ...]:
    """Fusionne deux tuples d'upsert intra-batch sans écraser les valeurs non-nulles."""
    return tuple(
        new_val if (i in overwrite_indices or new_val is not None) else old_val
        for i, (old_val, new_val) in enumerate(zip(existing_row, new_row))
    )


def upsert_activities(con: duckdb.DuckDBPyConnection, records: list[dict[str, Any]]) -> int:
    """Insère ou fusionne de manière idempotente des activités dans `activities_history`."""
    if not records:
        return 0

    existing_key_rows = con.execute(
        """
        SELECT substr(start_date_local, 1, 19), activity_date, COALESCE(type, ''), moving_time, id
        FROM activities_history
        """
    ).fetchall()
    existing_by_ts_type: dict[tuple[str, str], str] = {}
    existing_by_date_type: dict[tuple[date, str], list[tuple[str, float | None, str]]] = {}
    for ts, act_d, tp, m_time, aid in existing_key_rows:
        ts_s, tp_s, aid_s = str(ts), str(tp), str(aid)
        existing_by_ts_type[(ts_s, tp_s)] = aid_s
        existing_by_date_type.setdefault((act_d, tp_s), []).append(
            (ts_s, to_finite_float(m_time), aid_s)
        )

    now_ts = datetime.now(timezone.utc).replace(tzinfo=None)
    cols_sql = ", ".join(ACTIVITY_COLUMNS)
    update_assignments = ", ".join(
        f"{col} = excluded.{col}"
        if col in ("start_date_local", "activity_date", "source", "ingested_at")
        else f"{col} = COALESCE(excluded.{col}, activities_history.{col})"
        for col in ACTIVITY_COLUMNS
        if col != "id"
    )
    insert_prefix = f"INSERT INTO activities_history ({cols_sql})"
    conflict_suffix = f"ON CONFLICT (id) DO UPDATE SET {update_assignments}"
    overwrite_act_idx = {
        ACTIVITY_COLUMNS.index(c)
        for c in ("start_date_local", "activity_date", "source", "ingested_at")
    }
    dedup_rows: dict[str, tuple[Any, ...]] = {}
    for rec in records:
        ts_iso = normalize_timestamp_iso(rec.get("start_date_local"))
        act_date = parse_iso_date(ts_iso) or parse_iso_date(rec.get("activity_date"))
        if not ts_iso or act_date is None:
            continue

        act_type = sanitize_text(rec.get("type") or "Workout", 40) or "Workout"
        moving_t = to_finite_float(rec.get("moving_time"))
        raw_id = sanitize_text(rec.get("id"), 80)
        if not raw_id:
            matched_id = existing_by_ts_type.get((ts_iso[:19], act_type))
            if not matched_id:
                for ex_ts, ex_dur, ex_id in existing_by_date_type.get((act_date, act_type), []):
                    if _interval_overlap_ratio(ts_iso, moving_t, ex_ts, ex_dur) > 0.50:
                        matched_id = ex_id
                        break
            raw_id = matched_id or f"csv:{ts_iso[:19]}:{act_type}"
        existing_by_ts_type[(ts_iso[:19], act_type)] = raw_id
        existing_by_date_type.setdefault((act_date, act_type), []).append(
            (ts_iso[:19], moving_t, raw_id)
        )

        row_map: dict[str, Any] = {
            "id": raw_id,
            "start_date_local": ts_iso,
            "activity_date": act_date,
            "name": sanitize_text(rec.get("name"), 160) or None,
            "type": act_type,
            "trainer": bool(rec["trainer"]) if rec.get("trainer") is not None else None,
            "moving_time": to_finite_float(rec.get("moving_time")),
            "elapsed_time": to_finite_float(rec.get("elapsed_time")),
            "distance": to_finite_float(rec.get("distance")),
            "total_elevation_gain": to_finite_float(rec.get("total_elevation_gain")),
            "icu_training_load": to_finite_float(rec.get("icu_training_load")),
            "icu_average_watts": to_finite_float(rec.get("icu_average_watts")),
            "icu_normalized_watts": to_finite_float(rec.get("icu_normalized_watts")),
            "icu_weighted_avg_watts": to_finite_float(rec.get("icu_weighted_avg_watts")),
            "icu_ftp": to_finite_float(rec.get("icu_ftp")),
            "icu_eftp": to_finite_float(rec.get("icu_eftp")),
            "icu_pm_ftp": to_finite_float(rec.get("icu_pm_ftp")),
            "icu_pm_cp": to_finite_float(rec.get("icu_pm_cp")),
            "icu_pm_w_prime": to_finite_float(rec.get("icu_pm_w_prime")),
            "average_heartrate": to_finite_float(rec.get("average_heartrate")),
            "max_heartrate": to_finite_float(rec.get("max_heartrate")),
            "average_cadence": to_finite_float(rec.get("average_cadence")),
            "avg_lr_balance": to_finite_float(rec.get("avg_lr_balance")),
            "decoupling": to_finite_float(rec.get("decoupling")),
            "icu_rpe": to_finite_float(rec.get("icu_rpe")),
            "icu_fitness": to_finite_float(rec.get("icu_fitness")),
            "icu_fatigue": to_finite_float(rec.get("icu_fatigue")),
            "tsb_form": to_finite_float(rec.get("tsb_form")),
            "z1_secs": to_finite_float(rec.get("z1_secs")),
            "z2_secs": to_finite_float(rec.get("z2_secs")),
            "z3_secs": to_finite_float(rec.get("z3_secs")),
            "z4_secs": to_finite_float(rec.get("z4_secs")),
            "z5_secs": to_finite_float(rec.get("z5_secs")),
            "z6_secs": to_finite_float(rec.get("z6_secs")),
            "z7_secs": to_finite_float(rec.get("z7_secs")),
            "hr_z1_secs": to_finite_float(rec.get("hr_z1_secs")),
            "hr_z2_secs": to_finite_float(rec.get("hr_z2_secs")),
            "hr_z3_secs": to_finite_float(rec.get("hr_z3_secs")),
            "hr_z4_secs": to_finite_float(rec.get("hr_z4_secs")),
            "hr_z5_secs": to_finite_float(rec.get("hr_z5_secs")),
            "hr_z6_secs": to_finite_float(rec.get("hr_z6_secs")),
            "hr_z7_secs": to_finite_float(rec.get("hr_z7_secs")),
            "eccentric_strain_index": to_finite_float(rec.get("eccentric_strain_index")),
            "source": sanitize_text(rec.get("source") or "unknown", 40),
            "ingested_at": now_ts,
        }
        row_tuple = tuple(row_map[col] for col in ACTIVITY_COLUMNS)
        if raw_id in dedup_rows:
            dedup_rows[raw_id] = _merge_tuple_rows(
                dedup_rows[raw_id], row_tuple, overwrite_act_idx
            )
        else:
            dedup_rows[raw_id] = row_tuple

    rows_to_write = list(dedup_rows.values())
    if rows_to_write:
        _batch_upsert_sql(
            con, insert_prefix, conflict_suffix, rows_to_write, len(ACTIVITY_COLUMNS)
        )
    return len(rows_to_write)


WELLNESS_COLUMNS: tuple[str, ...] = (
    "date",
    "restingHR",
    "hrv",
    "hrvSDNN",
    "sleepSecs",
    "sleepScore",
    "sleepQuality",
    "readiness",
    "soreness",
    "fatigue",
    "motivation",
    "weight",
    "ctl",
    "atl",
    "tsb",
    "rampRate",
    "ctlLoad",
    "atlLoad",
    "Ride_eftp",
    "EccentricStrainIndex",
    *CUSTOM_WELLNESS_FIELDS,
    "source",
    "ingested_at",
)


def upsert_wellness(con: duckdb.DuckDBPyConnection, records: list[dict[str, Any]]) -> int:
    """Insère ou fusionne de manière idempotente des lignes dans `wellness_history`."""
    if not records:
        return 0

    now_ts = datetime.now(timezone.utc).replace(tzinfo=None)
    cols_sql = ", ".join(f'"{c}"' for c in WELLNESS_COLUMNS)
    update_assignments = ", ".join(
        f'"{col}" = excluded."{col}"'
        if col in ("source", "ingested_at")
        else f'"{col}" = COALESCE(excluded."{col}", wellness_history."{col}")'
        for col in WELLNESS_COLUMNS
        if col != "date"
    )
    insert_prefix = f"INSERT INTO wellness_history ({cols_sql})"
    conflict_suffix = f"ON CONFLICT (date) DO UPDATE SET {update_assignments}"
    overwrite_well_idx = {
        WELLNESS_COLUMNS.index(c) for c in ("source", "ingested_at")
    }
    dedup_rows: dict[date, tuple[Any, ...]] = {}
    for rec in records:
        w_date = parse_iso_date(rec.get("date") or rec.get("id"))
        if w_date is None:
            continue

        ctl = to_finite_float(rec.get("ctl"))
        atl = to_finite_float(rec.get("atl"))
        tsb = to_finite_float(rec.get("tsb"))
        if tsb is None and ctl is not None and atl is not None:
            tsb = ctl - atl

        row_map: dict[str, Any] = {
            "date": w_date,
            "restingHR": to_finite_float(rec.get("restingHR")),
            "hrv": to_finite_float(rec.get("hrv")),
            "hrvSDNN": to_finite_float(rec.get("hrvSDNN")),
            "sleepSecs": to_finite_float(rec.get("sleepSecs")),
            "sleepScore": to_finite_float(rec.get("sleepScore")),
            "sleepQuality": to_finite_float(rec.get("sleepQuality")),
            "readiness": to_finite_float(rec.get("readiness")),
            "soreness": to_finite_float(rec.get("soreness")),
            "fatigue": to_finite_float(rec.get("fatigue")),
            "motivation": to_finite_float(rec.get("motivation")),
            "weight": to_finite_float(rec.get("weight")),
            "ctl": ctl,
            "atl": atl,
            "tsb": tsb,
            "rampRate": to_finite_float(rec.get("rampRate")),
            "ctlLoad": to_finite_float(rec.get("ctlLoad")),
            "atlLoad": to_finite_float(rec.get("atlLoad")),
            "Ride_eftp": to_finite_float(rec.get("Ride_eftp")),
            "EccentricStrainIndex": to_finite_float(rec.get("EccentricStrainIndex")),
            "source": sanitize_text(rec.get("source") or "unknown", 40),
            "ingested_at": now_ts,
        }
        for custom in CUSTOM_WELLNESS_FIELDS:
            row_map[custom] = to_finite_float(rec.get(custom))
        row_tuple = tuple(row_map[col] for col in WELLNESS_COLUMNS)
        if w_date in dedup_rows:
            dedup_rows[w_date] = _merge_tuple_rows(
                dedup_rows[w_date], row_tuple, overwrite_well_idx
            )
        else:
            dedup_rows[w_date] = row_tuple

    rows_to_write = list(dedup_rows.values())
    if rows_to_write:
        _batch_upsert_sql(
            con, insert_prefix, conflict_suffix, rows_to_write, len(WELLNESS_COLUMNS)
        )
    return len(rows_to_write)


def upsert_power_curves(con: duckdb.DuckDBPyConnection, records: list[dict[str, Any]]) -> int:
    """Insère ou remplace de manière idempotente des points de courbe de puissance."""
    if not records:
        return 0

    now_ts = datetime.now(timezone.utc).replace(tzinfo=None)
    insert_prefix = (
        "INSERT OR REPLACE INTO power_curves_history "
        "(window_label, sport, secs, watts, watts_kg, as_of_date, source, ingested_at)"
    )
    dedup_rows: dict[tuple[str, str, int, date], tuple[Any, ...]] = {}
    for rec in records:
        as_of = parse_iso_date(rec.get("as_of_date"))
        watts = to_finite_float(rec.get("watts"))
        secs = rec.get("secs")
        if as_of is None or watts is None or secs is None:
            continue
        w_lbl = sanitize_text(rec.get("window_label"), 24)
        sp = sanitize_text(rec.get("sport") or "Ride", 40) or "Ride"
        sec_i = int(secs)
        dedup_rows[(w_lbl, sp, sec_i, as_of)] = (
            w_lbl,
            sp,
            sec_i,
            watts,
            to_finite_float(rec.get("watts_kg")),
            as_of,
            sanitize_text(rec.get("source") or "unknown", 40),
            now_ts,
        )
    rows = list(dedup_rows.values())
    if rows:
        _batch_upsert_sql(con, insert_prefix, "", rows, 8)
    return len(rows)


def _fetch_relation_dicts(
    con: duckdb.DuckDBPyConnection,
    query: str,
    params: list[Any] | None = None,
) -> list[dict[str, Any]]:
    """Exécute une requête DuckDB paramétrée et retourne une liste de dictionnaires."""
    cur = con.execute(query, params or [])
    cols = [desc[0] for desc in cur.description]
    return [dict(zip(cols, row)) for row in cur.fetchall()]


def _extract_activity_zones_from_api(act: dict[str, Any]) -> dict[str, float | None]:
    """Extrait les secondes Z1-Z7 puissance et FC depuis la réponse JSON Intervals.icu."""
    out: dict[str, float | None] = {}
    power_zones = act.get("icu_zone_times") or act.get("power_zone_times")
    if isinstance(power_zones, list):
        for idx in range(min(7, len(power_zones))):
            entry = power_zones[idx]
            secs = entry.get("secs") if isinstance(entry, dict) else entry
            out[f"z{idx + 1}_secs"] = to_finite_float(secs)
    for idx in range(1, 8):
        key = f"z{idx}_secs"
        if key not in out and key in act:
            out[key] = to_finite_float(act.get(key))

    hr_zones = act.get("icu_hr_zone_times") or act.get("hr_zone_times")
    if isinstance(hr_zones, list):
        for idx in range(min(7, len(hr_zones))):
            entry = hr_zones[idx]
            secs = entry.get("secs") if isinstance(entry, dict) else entry
            out[f"hr_z{idx + 1}_secs"] = to_finite_float(secs)
    for idx in range(1, 8):
        key = f"hr_z{idx}_secs"
        if key not in out and key in act:
            out[key] = to_finite_float(act.get(key))
    return out


def _extract_eccentric_strain(act: dict[str, Any]) -> float | None:
    """Extrait `EccentricStrainIndex` depuis le champ direct ou `[TELEMETRY_JSON]`."""
    direct = to_finite_float(
        act.get("EccentricStrainIndex") or act.get("eccentric_strain_index")
    )
    if direct is not None:
        return direct
    desc = act.get("description")
    if isinstance(desc, str) and "TELEMETRY_JSON" in desc:
        match = TELEMETRY_JSON_RE.search(desc)
        if match:
            try:
                parsed = json.loads(match.group(1))
                if isinstance(parsed, dict):
                    return to_finite_float(
                        parsed.get("EccentricStrainIndex")
                        or parsed.get("eccentric_strain_index")
                    )
            except json.JSONDecodeError:
                return None
    return None


def ingest_local_sources(
    con: duckdb.DuckDBPyConnection,
    parquet_path: Path = DEFAULT_PARQUET_PATH,
    exports_dir: Path = DEFAULT_EXPORTS_DIR,
) -> tuple[int, int, int]:
    """Charge les historiques locaux Parquet + CSV NotebookLM de manière idempotente."""
    act_count = 0
    well_count = 0
    pdc_count = 0

    tmp_con = duckdb.connect(database=":memory:")
    try:
        # 1. Parquet local (activities_meta.parquet)
        if parquet_path.exists():
            rows = _fetch_relation_dicts(
                tmp_con,
                "SELECT * FROM read_parquet(?)",
                [parquet_path.as_posix()],
            )
            for r in rows:
                r["source"] = "local_parquet"
            act_count += upsert_activities(con, rows)

        # 2. CSVs dans exports_notebooklm
        if exports_dir.exists():
            csv_files = sorted(glob.glob(str(exports_dir / "*.csv")))
            for csv_file in csv_files:
                csv_posix = Path(csv_file).as_posix()
                cols_info = tmp_con.execute(
                    "DESCRIBE SELECT * FROM read_csv_auto(?)",
                    [csv_posix],
                ).fetchall()
                col_names = {c[0] for c in cols_info}

                # Identification du type de CSV par colonnes présentes
                if "start_date_local" in col_names and "icu_training_load" in col_names:
                    rows = _fetch_relation_dicts(
                        tmp_con,
                        "SELECT * FROM read_csv_auto(?)",
                        [csv_posix],
                    )
                    for r in rows:
                        r["source"] = f"local_csv:{Path(csv_file).name}"
                    act_count += upsert_activities(con, rows)
                elif "date" in col_names and ("hrv" in col_names or "restingHR" in col_names):
                    rows = _fetch_relation_dicts(
                        tmp_con,
                        "SELECT * FROM read_csv_auto(?)",
                        [csv_posix],
                    )
                    for r in rows:
                        r["source"] = f"local_csv:{Path(csv_file).name}"
                    well_count += upsert_wellness(con, rows)
                elif {"sport", "secs"}.issubset(col_names):
                    rows = _fetch_relation_dicts(
                        tmp_con,
                        "SELECT * FROM read_csv_auto(?)",
                        [csv_posix],
                    )
                    # Date déterministe basée sur les données déjà ingérées ou mtime fichier
                    max_act_date = con.execute(
                        "SELECT MAX(activity_date) FROM activities_history"
                    ).fetchone()[0]
                    max_well_date = con.execute(
                        "SELECT MAX(date) FROM wellness_history"
                    ).fetchone()[0]
                    candidates = [d for d in (max_act_date, max_well_date) if d is not None]
                    as_of = (
                        max(candidates)
                        if candidates
                        else datetime.fromtimestamp(
                            Path(csv_file).stat().st_mtime, tz=timezone.utc
                        ).date()
                    )
                    window_col_map = {
                        "42 days": "42d",
                        "90 days": "90d",
                        "1 year": "365d",
                        "all": "all_time",
                        "all_time": "all_time",
                    }
                    pdc_rows: list[dict[str, Any]] = []
                    for r in rows:
                        sport = sanitize_text(r.get("sport") or "Ride", 40) or "Ride"
                        secs = r.get("secs")
                        for raw_col, w_label in window_col_map.items():
                            if raw_col in r and r[raw_col] is not None:
                                pdc_rows.append(
                                    {
                                        "window_label": w_label,
                                        "sport": sport,
                                        "secs": secs,
                                        "watts": r[raw_col],
                                        "as_of_date": as_of,
                                        "source": f"local_csv:{Path(csv_file).name}",
                                    }
                                )
                    pdc_count += upsert_power_curves(con, pdc_rows)
    finally:
        tmp_con.close()

    return act_count, well_count, pdc_count


class IntervalsApiClient:
    """Client HTTP Intervals.icu avec backoff exponentiel + jitter (`tenacity`)."""

    def __init__(
        self,
        athlete_id: str,
        api_key: str,
        base_url: str = INTERVALS_BASE_URL,
        transport: httpx.BaseTransport | None = None,
        timeout_sec: float = 20.0,
    ) -> None:
        clean_id = str(athlete_id or "0").strip()
        if not ATHLETE_ID_RE.match(clean_id):
            raise ValueError(f"Identifiant athlète Intervals.icu invalide : {clean_id!r}")
        clean_key = str(api_key or "").strip()
        if not clean_key:
            raise ValueError("Clé API Intervals.icu manquante.")

        clean_base = str(base_url or "").strip().rstrip("/")
        base_parts = urlsplit(clean_base)
        if (
            not clean_base.startswith("https://")
            or base_parts.scheme != "https"
            or base_parts.username is not None
            or base_parts.password is not None
            or not base_parts.hostname
        ):
            raise ValueError("URL de base Intervals.icu invalide : HTTPS strict requis.")

        self.athlete_id = clean_id
        self.base_url = clean_base
        token = base64.b64encode(f"API_KEY:{clean_key}".encode("utf-8")).decode("ascii")
        self._client = httpx.Client(
            timeout=timeout_sec,
            headers={
                "Authorization": f"Basic {token}",
                "Accept": "application/json",
            },
            transport=transport,
        )

    def close(self) -> None:
        self._client.close()

    def __enter__(self) -> "IntervalsApiClient":
        return self

    def __exit__(self, *_: Any) -> None:
        self.close()

    @retry(
        retry=retry_if_exception_type((_RetryableHttpError, httpx.RequestError)),
        wait=wait_exponential_jitter(initial=1.0, max=16.0),
        stop=stop_after_attempt(4),
        reraise=True,
    )
    def get_json(self, path: str, params: dict[str, Any] | None = None) -> Any:
        """Exécute un GET JSON avec réessai automatique sur 429, 5xx et erreurs réseau."""
        url = f"{self.base_url}{path}"
        resp = self._client.get(url, params=params)
        if resp.status_code == 429 or resp.status_code >= 500:
            raise _RetryableHttpError(f"HTTP {resp.status_code} sur {path}")
        resp.raise_for_status()
        return resp.json()

    def fetch_profile(self) -> dict[str, float | None]:
        raw = self.get_json(f"/athlete/{self.athlete_id}")
        if not isinstance(raw, dict):
            return {"weightKg": None, "ftpW": None}
        weight = to_positive_float(raw.get("icu_weight") or raw.get("weight"))
        ftp = to_positive_float(raw.get("icu_ftp") or raw.get("ftp"))
        if ftp is None and isinstance(raw.get("sportSettings"), list):
            for setting in raw["sportSettings"]:
                if isinstance(setting, dict) and "Ride" in (setting.get("types") or []):
                    ftp = to_positive_float(setting.get("ftp"))
                    if ftp is not None:
                        break
        return {"weightKg": weight, "ftpW": ftp}

    def fetch_wellness(self, oldest: str, newest: str) -> list[dict[str, Any]]:
        raw = self.get_json(
            f"/athlete/{self.athlete_id}/wellness",
            params={"oldest": oldest, "newest": newest},
        )
        if not isinstance(raw, list):
            return []
        out: list[dict[str, Any]] = []
        for item in raw:
            if not isinstance(item, dict):
                continue
            row = dict(item)
            row["date"] = row.get("id") or row.get("date")
            row["source"] = "intervals_api"
            out.append(row)
        return out

    def fetch_activities(self, oldest: str, newest: str) -> list[dict[str, Any]]:
        raw = self.get_json(
            f"/athlete/{self.athlete_id}/activities",
            params={"oldest": oldest, "newest": newest},
        )
        if not isinstance(raw, list):
            return []
        out: list[dict[str, Any]] = []
        for item in raw:
            if not isinstance(item, dict):
                continue
            row = dict(item)
            row.update(_extract_activity_zones_from_api(item))
            row["eccentric_strain_index"] = _extract_eccentric_strain(item)
            row["source"] = "intervals_api"
            out.append(row)
        return out

    def fetch_power_curves(
        self, as_of: date, sport: str = "Ride"
    ) -> list[dict[str, Any]]:
        raw = self.get_json(
            f"/athlete/{self.athlete_id}/power-curves",
            params={"type": sport, "curves": "42d,90d,1y,all"},
        )
        curves = raw.get("list") if isinstance(raw, dict) else raw
        if not isinstance(curves, list):
            return []

        window_map = {"42d": "42d", "90d": "90d", "1y": "365d", "all": "all_time"}
        target_secs = {sec for sec, _ in PDC_DURATIONS}
        rows: list[dict[str, Any]] = []

        for curve in curves:
            if not isinstance(curve, dict):
                continue
            raw_id = str(curve.get("id") or curve.get("curve") or "").strip()
            w_label = window_map.get(raw_id, raw_id or "90d")
            secs_arr = curve.get("secs") or []
            vals_arr = curve.get("values") or curve.get("watts") or []
            watts_kg_arr = curve.get("watts_kg") or curve.get("wattsPerKg") or []
            for idx, sec in enumerate(secs_arr):
                if idx >= len(vals_arr):
                    break
                sec_int = int(sec)
                if sec_int not in target_secs:
                    continue
                watts = to_finite_float(vals_arr[idx])
                if watts is None:
                    continue
                w_kg = to_finite_float(watts_kg_arr[idx]) if idx < len(watts_kg_arr) else None
                rows.append(
                    {
                        "window_label": w_label,
                        "sport": sport,
                        "secs": sec_int,
                        "watts": watts,
                        "watts_kg": w_kg,
                        "as_of_date": as_of,
                        "source": "intervals_api",
                    }
                )
        return rows


def sync_intervals_api(
    con: duckdb.DuckDBPyConnection,
    athlete_id: str,
    api_key: str,
    days: int = 730,
    as_of: date | None = None,
    transport: httpx.BaseTransport | None = None,
) -> tuple[int, int, int, dict[str, float | None]]:
    """Synchronise `days` jours d'activités, wellness et courbes de puissance."""
    end_date = as_of or datetime.now(timezone.utc).date()
    start_date = end_date - timedelta(days=max(1, days))
    oldest = start_date.isoformat()
    newest = end_date.isoformat()

    with IntervalsApiClient(
        athlete_id=athlete_id, api_key=api_key, transport=transport
    ) as client:
        profile = client.fetch_profile()
        wellness_rows = client.fetch_wellness(oldest, newest)
        activity_rows = client.fetch_activities(oldest, newest)
        pdc_rows = client.fetch_power_curves(as_of=end_date, sport="Ride")

    w_cnt = upsert_wellness(con, wellness_rows)
    a_cnt = upsert_activities(con, activity_rows)
    p_cnt = upsert_power_curves(con, pdc_rows)
    return a_cnt, w_cnt, p_cnt, profile


def _build_daily_ewma_series(
    con: duckdb.DuckDBPyConnection,
    ref_date: date,
) -> tuple[list[dict[str, Any]], dict[date, dict[str, float | None]]]:
    """Reconstruit la série quotidienne exacte EWMA (CTL 42j, ATL 7j, TSB, rampRate)."""
    daily_tss_rows = con.execute(
        """
        SELECT activity_date, SUM(COALESCE(icu_training_load, 0.0)) AS tss
        FROM activities_history
        WHERE activity_date <= ?
        GROUP BY activity_date
        ORDER BY activity_date
        """,
        [ref_date],
    ).fetchall()
    tss_by_date: dict[date, float] = {d: float(t or 0.0) for d, t in daily_tss_rows}

    # Récupération des points d'ancrage fitness/fatigue si disponibles dans activités/wellness
    act_ewma_rows = con.execute(
        """
        SELECT activity_date, icu_fitness, icu_fatigue
        FROM activities_history
        WHERE activity_date <= ?
          AND icu_fitness IS NOT NULL
          AND icu_fatigue IS NOT NULL
        ORDER BY start_date_local ASC
        """,
        [ref_date],
    ).fetchall()
    act_ewma_by_date: dict[date, tuple[float, float]] = {}
    seed_row: tuple[date, float, float] | None = None
    for d, fit, fat in act_ewma_rows:
        fit_f = to_finite_float(fit)
        fat_f = to_finite_float(fat)
        if fit_f is not None and fat_f is not None:
            act_ewma_by_date[d] = (fit_f, fat_f)
            if seed_row is None:
                seed_row = (d, fit_f, fat_f)

    well_rows = con.execute(
        """
        SELECT date, ctl, atl, tsb, rampRate, ctlLoad, hrv, weight, Ride_eftp
        FROM wellness_history
        WHERE date <= ?
        ORDER BY date
        """,
        [ref_date],
    ).fetchall()
    well_by_date: dict[date, dict[str, float | None]] = {}
    for d, ctl, atl, tsb, ramp, ctl_load, hrv, weight, r_eftp in well_rows:
        well_by_date[d] = {
            "ctl": to_finite_float(ctl),
            "atl": to_finite_float(atl),
            "tsb": to_finite_float(tsb),
            "rampRate": to_finite_float(ramp),
            "ctlLoad": to_finite_float(ctl_load),
            "hrv": to_finite_float(hrv),
            "weight": to_finite_float(weight),
            "Ride_eftp": to_finite_float(r_eftp),
        }

    all_dates = list(tss_by_date.keys()) + list(well_by_date.keys())
    if not all_dates:
        return [], well_by_date

    min_date = min(all_dates)
    total_days = (ref_date - min_date).days + 1
    series: list[dict[str, Any]] = []

    ctl_prev = float(seed_row[1]) if seed_row and seed_row[0] == min_date else 0.0
    atl_prev = float(seed_row[2]) if seed_row and seed_row[0] == min_date else 0.0

    # Si wellness fournit un checkpoint le jour initial
    w0 = well_by_date.get(min_date)
    if w0 and w0["ctl"] is not None and w0["atl"] is not None:
        ctl_prev = float(w0["ctl"])
        atl_prev = float(w0["atl"])

    for offset in range(total_days):
        cur_date = min_date + timedelta(days=offset)
        w = well_by_date.get(cur_date)
        day_tss = tss_by_date.get(cur_date)
        if day_tss is None:
            day_tss = float(w["ctlLoad"]) if w and w["ctlLoad"] is not None else 0.0

        if offset == 0 and (
            (seed_row and seed_row[0] == min_date)
            or (w and w["ctl"] is not None and w["atl"] is not None)
        ):
            ctl_cur = ctl_prev
            atl_cur = atl_prev
        else:
            ctl_cur = (41.0 / 42.0) * ctl_prev + (1.0 / 42.0) * day_tss
            atl_cur = (6.0 / 7.0) * atl_prev + (1.0 / 7.0) * day_tss

        # Ancrage officiel si wellness ou export activités fournit CTL/ATL du jour
        if w and w["ctl"] is not None and w["atl"] is not None:
            ctl_cur = float(w["ctl"])
            atl_cur = float(w["atl"])
        elif cur_date in act_ewma_by_date:
            ctl_cur, atl_cur = act_ewma_by_date[cur_date]

        tsb_cur = ctl_cur - atl_cur
        ramp_cur = (
            float(w["rampRate"])
            if w and w["rampRate"] is not None
            else (ctl_cur - series[offset - 7]["ctl"] if offset >= 7 else None)
        )
        series.append(
            {
                "date": cur_date,
                "tss": day_tss,
                "ctl": ctl_cur,
                "atl": atl_cur,
                "tsb": tsb_cur,
                "rampRate": ramp_cur,
                "hrv": w["hrv"] if w else None,
            }
        )
        ctl_prev = ctl_cur
        atl_prev = atl_cur

    return series, well_by_date


def _compute_max_sustainable_ctl(series: list[dict[str, Any]]) -> tuple[float | None, float | None]:
    """Calcule p95 CTL hors surcharge/effondrement HRV et p90 rampRate hebdomadaire."""
    if not series:
        return None, None

    hrv_history: list[float] = []
    sustainable_ctls: list[float] = []
    all_positive_ctls: list[float] = []
    ramp_rates: list[float] = []

    for idx, pt in enumerate(series):
        ctl = float(pt["ctl"])
        atl = float(pt["atl"])
        tsb = float(pt["tsb"])
        hrv = pt.get("hrv")

        if ctl > 0:
            all_positive_ctls.append(ctl)
        if pt.get("rampRate") is not None and idx >= 7:
            ramp_rates.append(float(pt["rampRate"]))

        # Fenêtre causale HRV [t-60, t-1]
        is_hrv_collapse = False
        if hrv is not None and math.isfinite(hrv):
            recent_hrv = [
                float(series[j]["hrv"])
                for j in range(max(0, idx - 60), idx)
                if series[j].get("hrv") is not None
            ]
            if len(recent_hrv) >= 7:
                arr = np.asarray(recent_hrv, dtype=np.float64)
                med = float(np.median(arr))
                mad = float(np.median(np.abs(arr - med)))
                sigma_eff = max(SIGMA_MAD_FACTOR * mad, 3.0)
                z_hrv = (float(hrv) - med) / sigma_eff
                if z_hrv < HRV_COLLAPSE_Z_THRESHOLD:
                    is_hrv_collapse = True
            hrv_history.append(float(hrv))

        acwr = atl / max(ctl, 20.0)
        tsb_ratio = tsb / max(ctl, 20.0)
        is_overload = acwr > ACWR_MAX_SUSTAINABLE or tsb_ratio < TSB_RATIO_MIN_SUSTAINABLE

        if ctl > 0 and not is_overload and not is_hrv_collapse:
            sustainable_ctls.append(ctl)

    target_ctls = sustainable_ctls if sustainable_ctls else all_positive_ctls
    max_sust = round(float(np.percentile(target_ctls, 95)), 2) if target_ctls else None
    p90_ramp = round(float(np.percentile(ramp_rates, 90)), 2) if ramp_rates else None
    return max_sust, p90_ramp


def _compute_decoupled_acwr_and_foster(
    series: list[dict[str, Any]],
) -> tuple[float | None, float | None, float | None, bool]:
    """Calcule l'ACWR découplé (J-6..J0 / J-27..J-7) et la Monotonie/Strain de Foster (7j)."""
    if not series:
        return None, None, None, False
    loads = [
        max(0.0, float(to_finite_float(pt.get("tss")) or 0.0))
        for pt in series[-28:]
    ]
    acute = loads[-7:]
    chronic = loads[:-7] if len(loads) > 7 else []
    acute_avg = sum(acute) / max(1, len(acute))
    chronic_avg = (sum(chronic) / len(chronic)) if chronic else 0.0
    acwr_decoupled = round(acute_avg / max(chronic_avg, 20.0), 3)

    arr7 = ([0.0] * max(0, 7 - len(acute))) + acute
    weekly_load = sum(arr7)
    if weekly_load <= 0.0:
        return acwr_decoupled, 0.0, 0.0, False
    mean7 = weekly_load / 7.0
    var7 = sum((x - mean7) ** 2 for x in arr7) / 7.0
    std7 = math.sqrt(max(0.0, var7))
    monotony = 10.0 if std7 < 1e-6 else min(10.0, max(0.0, mean7 / std7))
    monotony_r = round(monotony, 2)
    strain_r = round(weekly_load * monotony_r, 1)
    return acwr_decoupled, monotony_r, strain_r, monotony_r > 2.0


def _compute_biomarker_window(
    con: duckdb.DuckDBPyConnection,
    ref_date: date,
    window_days: int,
) -> dict[str, BiomarkerBaselineStats]:
    """Calcule les statistiques médiane/MAD sur `window_days` jours pour tous les biomarqueurs."""
    cutoff = ref_date - timedelta(days=window_days)
    cols_select = ", ".join(
        ['"date"', '"restingHR"', '"hrv"', '"sleepSecs"', '"EccentricStrainIndex"']
        + [f'"{c}"' for c in CUSTOM_WELLNESS_FIELDS]
    )
    rows = _fetch_relation_dicts(
        con,
        f"SELECT {cols_select} FROM wellness_history "
        "WHERE date >= ? AND date <= ? "
        "ORDER BY date ASC",
        [cutoff, ref_date],
    )

    ecc_act_rows = con.execute(
        """
        SELECT activity_date, SUM(eccentric_strain_index) AS ecc_sum
        FROM activities_history
        WHERE activity_date >= ? AND activity_date <= ? AND eccentric_strain_index IS NOT NULL
        GROUP BY activity_date
        ORDER BY activity_date ASC
        """,
        [cutoff, ref_date],
    ).fetchall()
    ecc_by_date = {d: float(val) for d, val in ecc_act_rows if val is not None}

    series_map: dict[str, list[float]] = {k: [] for k in CORE_BIOMARKER_KEYS}
    for row in rows:
        for key in CORE_BIOMARKER_KEYS:
            if key == "sleepHours":
                s_secs = to_finite_float(row.get("sleepSecs"))
                if s_secs is not None and s_secs > 0:
                    series_map[key].append(s_secs / 3600.0)
            elif key == "EccentricStrainIndex":
                val = to_finite_float(row.get("EccentricStrainIndex"))
                if val is None:
                    val = ecc_by_date.get(row["date"])
                if val is not None:
                    series_map[key].append(val)
            else:
                val = to_finite_float(row.get(key))
                if val is not None:
                    series_map[key].append(val)

    # Si EccentricStrainIndex n'est présent que dans activities_history
    if not series_map["EccentricStrainIndex"] and ecc_by_date:
        series_map["EccentricStrainIndex"] = [
            ecc_by_date[d] for d in sorted(ecc_by_date.keys())
        ]

    out: dict[str, BiomarkerBaselineStats] = {}
    for key in CORE_BIOMARKER_KEYS:
        prec = 3 if key == "CognitiveZ" else 2
        out[key] = compute_robust_stats(series_map[key], precision=prec)
    return out


def _compute_three_zone_distribution(
    con: duckdb.DuckDBPyConnection,
    ref_date: date,
    window_days: int = 365,
) -> ThreeZoneDistribution:
    """Calcule la répartition 3 zones (<SV1 = Z1+Z2, SV1-SV2 = Z3+Z4, >SV2 = Z5+Z6+Z7)."""
    cutoff = ref_date - timedelta(days=window_days)
    rows = con.execute(
        """
        SELECT
            z1_secs, z2_secs, z3_secs, z4_secs, z5_secs, z6_secs, z7_secs,
            hr_z1_secs, hr_z2_secs, hr_z3_secs, hr_z4_secs, hr_z5_secs, hr_z6_secs, hr_z7_secs
        FROM activities_history
        WHERE activity_date >= ? AND activity_date <= ?
        """,
        [cutoff, ref_date],
    ).fetchall()

    lt_sv1 = 0.0
    sv1_sv2 = 0.0
    gt_sv2 = 0.0
    used_power = False
    used_hr = False

    for r in rows:
        pz = [float(x or 0.0) for x in r[:7]]
        hz = [float(x or 0.0) for x in r[7:14]]
        if sum(pz) > 0:
            used_power = True
            lt_sv1 += pz[0] + pz[1]
            sv1_sv2 += pz[2] + pz[3]
            gt_sv2 += pz[4] + pz[5] + pz[6]
        elif sum(hz) > 0:
            used_hr = True
            lt_sv1 += hz[0] + hz[1]
            sv1_sv2 += hz[2] + hz[3]
            gt_sv2 += hz[4] + hz[5] + hz[6]

    total = lt_sv1 + sv1_sv2 + gt_sv2
    if total <= 0:
        return ThreeZoneDistribution(
            ltSv1Pct=0.0,
            sv1ToSv2Pct=0.0,
            gtSv2Pct=0.0,
            ltSv1Hours=0.0,
            sv1ToSv2Hours=0.0,
            gtSv2Hours=0.0,
            totalClassifiedHours=0.0,
            method="none",
        )

    method = "mixed" if (used_power and used_hr) else ("power_zones" if used_power else "hr_zones")
    return ThreeZoneDistribution(
        ltSv1Pct=round(100.0 * lt_sv1 / total, 2),
        sv1ToSv2Pct=round(100.0 * sv1_sv2 / total, 2),
        gtSv2Pct=round(100.0 * gt_sv2 / total, 2),
        ltSv1Hours=round(lt_sv1 / 3600.0, 2),
        sv1ToSv2Hours=round(sv1_sv2 / 3600.0, 2),
        gtSv2Hours=round(gt_sv2 / 3600.0, 2),
        totalClassifiedHours=round(total / 3600.0, 2),
        method=method,
    )


def _compute_decoupling_trend(
    con: duckdb.DuckDBPyConnection,
    ref_date: date,
) -> DecouplingTrendSummary:
    """Calcule la tendance du découplage aérobie Pa:Hr sur 30j vs 180j."""
    cutoff_180 = ref_date - timedelta(days=180)
    cutoff_30 = ref_date - timedelta(days=30)
    rows = con.execute(
        """
        SELECT activity_date, decoupling
        FROM activities_history
        WHERE activity_date >= ? AND activity_date <= ?
          AND decoupling IS NOT NULL
          AND ABS(decoupling) <= 50.0
        ORDER BY activity_date ASC
        """,
        [cutoff_180, ref_date],
    ).fetchall()

    if not rows:
        return DecouplingTrendSummary(sampleCount=0)

    vals_180 = [float(v) for _, v in rows]
    vals_30 = [float(v) for d, v in rows if d >= cutoff_30]
    avg_180 = float(np.mean(vals_180))
    avg_30 = float(np.mean(vals_30)) if vals_30 else None
    delta = (avg_30 - avg_180) if avg_30 is not None else None

    slope_30d: float | None = None
    if len(rows) >= 3:
        first_d = rows[0][0]
        x = np.asarray([(d - first_d).days for d, _ in rows], dtype=np.float64)
        if np.ptp(x) > 0:
            y = np.asarray(vals_180, dtype=np.float64)
            slope_per_day = float(np.polyfit(x, y, 1)[0])
            slope_30d = round(slope_per_day * 30.0, 3)

    return DecouplingTrendSummary(
        sampleCount=len(rows),
        recentAvg30d=round(avg_30, 2) if avg_30 is not None else None,
        baselineAvg180d=round(avg_180, 2),
        deltaPct=round(delta, 2) if delta is not None else None,
        slopePer30d=slope_30d,
    )


def _compute_power_duration_and_thresholds(
    con: duckdb.DuckDBPyConnection,
    weight_kg: float | None,
    profile_ftp: float | None,
) -> tuple[PowerDurationCurveSummary, list[ThresholdTrendPoint]]:
    """Extrait la courbe puissance-durée (90d/365d/All-Time) et l'historique mensuel FTP."""
    rows = con.execute(
        """
        SELECT window_label, secs, MAX(watts) AS max_watts
        FROM power_curves_history
        WHERE sport = 'Ride'
        GROUP BY window_label, secs
        """
    ).fetchall()

    by_window: dict[str, dict[int, float]] = {}
    all_time_by_sec: dict[int, float] = {}
    for w_label, sec, max_w in rows:
        sec_i = int(sec)
        w_f = round(float(max_w), 1)
        by_window.setdefault(str(w_label), {})[sec_i] = w_f
        prev = all_time_by_sec.get(sec_i)
        if prev is None or w_f > prev:
            all_time_by_sec[sec_i] = w_f

    curve_90d = {lbl: by_window.get("90d", {}).get(sec) for sec, lbl in PDC_DURATIONS}
    curve_365d = {lbl: by_window.get("365d", {}).get(sec) for sec, lbl in PDC_DURATIONS}
    explicit_all = by_window.get("all_time", {})
    curve_all = {
        lbl: explicit_all.get(sec, all_time_by_sec.get(sec))
        for sec, lbl in PDC_DURATIONS
    }

    # Historique mensuel des seuils (eFTP / FTP / CP / W')
    monthly_rows = con.execute(
        """
        SELECT
            strftime(activity_date, '%Y-%m') AS ym,
            MAX(icu_ftp) AS ftp_w,
            MAX(icu_eftp) AS eftp_w,
            MAX(icu_pm_ftp) AS pm_ftp_w,
            MAX(icu_pm_cp) AS cp_w,
            MAX(icu_pm_w_prime) AS w_prime_j
        FROM activities_history
        WHERE icu_ftp IS NOT NULL
           OR icu_eftp IS NOT NULL
           OR icu_pm_ftp IS NOT NULL
           OR icu_pm_cp IS NOT NULL
        GROUP BY ym
        ORDER BY ym ASC
        """
    ).fetchall()

    well_eftp_rows = con.execute(
        """
        SELECT strftime(date, '%Y-%m') AS ym, MAX(Ride_eftp) AS ride_eftp
        FROM wellness_history
        WHERE Ride_eftp IS NOT NULL
        GROUP BY ym
        """
    ).fetchall()
    well_eftp_by_ym = {ym: to_positive_float(val) for ym, val in well_eftp_rows}

    threshold_history: list[ThresholdTrendPoint] = []
    seen_ym: set[str] = set()
    for ym, ftp_w, eftp_w, pm_ftp_w, cp_w, w_prime_j in monthly_rows:
        seen_ym.add(str(ym))
        ftp_val = to_positive_float(ftp_w) or to_positive_float(pm_ftp_w)
        eftp_val = to_positive_float(eftp_w) or well_eftp_by_ym.get(str(ym))
        cp_val = to_positive_float(cp_w)
        wp_val = to_positive_float(w_prime_j)
        ref_ftp = eftp_val or ftp_val or cp_val
        wkg = round(ref_ftp / weight_kg, 2) if (ref_ftp and weight_kg) else None
        threshold_history.append(
            ThresholdTrendPoint(
                date=str(ym),
                ftpW=round(ftp_val, 1) if ftp_val else None,
                eftpW=round(eftp_val, 1) if eftp_val else None,
                cpW=round(cp_val, 1) if cp_val else None,
                wPrimeJ=round(wp_val, 0) if wp_val else None,
                wKg=wkg,
            )
        )

    for ym, r_eftp in sorted(well_eftp_by_ym.items()):
        if ym not in seen_ym and r_eftp:
            wkg = round(r_eftp / weight_kg, 2) if weight_kg else None
            threshold_history.append(
                ThresholdTrendPoint(
                    date=ym,
                    eftpW=round(r_eftp, 1),
                    wKg=wkg,
                )
            )
    threshold_history.sort(key=lambda pt: pt.date)

    # FTP estimée courante
    est_ftp = profile_ftp
    if est_ftp is None and threshold_history:
        latest_pt = threshold_history[-1]
        est_ftp = latest_pt.eftpW or latest_pt.ftpW or latest_pt.cpW
    if est_ftp is None and curve_90d.get("20m"):
        est_ftp = round(0.95 * float(curve_90d["20m"]), 1)
    est_wkg = round(est_ftp / weight_kg, 2) if (est_ftp and weight_kg) else None

    pdc_summary = PowerDurationCurveSummary(
        sport="Ride",
        durationsSec=[sec for sec, _ in PDC_DURATIONS],
        curve90d=curve_90d,
        curve365d=curve_365d,
        curveAllTime=curve_all,
        estimatedFtpW=round(est_ftp, 1) if est_ftp else None,
        estimatedWkg=est_wkg,
    )
    return pdc_summary, threshold_history


def _compute_streams_durability_and_tymewear(
    con: duckdb.DuckDBPyConnection,
    ref_date: date,
    weight_kg: float | None,
    streams_dir: Path = DEFAULT_STREAMS_DIR,
) -> tuple[DurabilityProfileSummary | None, VentilatoryThresholdsSummary | None]:
    """Analyse les streams Parquet 1Hz pour la durabilité (kJ/kg) et seuils TymeWear/DFA."""
    if not streams_dir.exists() or not streams_dir.is_dir():
        return None, None

    stream_files = sorted(streams_dir.glob("*.parquet"))
    if not stream_files:
        return None, None

    act_meta_rows = con.execute(
        "SELECT id, activity_date, COALESCE(type, 'Ride') FROM activities_history"
    ).fetchall()
    act_meta = {str(aid): (adate, str(atype)) for aid, adate, atype in act_meta_rows}
    cutoff_365 = ref_date - timedelta(days=365)

    eff_weight_kg = weight_kg if (weight_kg is not None and weight_kg > 0) else 70.0
    duration_specs: tuple[tuple[int, str, float], ...] = (
        (5, "5s", 1800.0),
        (60, "1m", 1000.0),
        (300, "5m", 700.0),
        (1200, "20m", 600.0),
    )
    bucket_ranges: tuple[tuple[str, float, float], ...] = (
        ("0", -1.0, 10.0),
        ("15", 10.0, 25.0),
        ("30", 25.0, 40.0),
        ("45", 40.0, 1e9),
    )

    per_ride_bests: dict[str, dict[str, list[float]]] = {
        label: {b_name: [] for b_name, _, _ in bucket_ranges}
        for _, label, _ in duration_specs
    }
    streams_analyzed = 0
    streams_tymewear = 0

    sv1_samples: dict[str, list[np.ndarray]] = {
        "watts": [],
        "heartrate": [],
        "tidal_volume_min": [],
        "respiration": [],
    }
    sv2_samples: dict[str, list[np.ndarray]] = {
        "watts": [],
        "heartrate": [],
        "tidal_volume_min": [],
        "respiration": [],
    }

    needed_cols = [
        "activity_id",
        "time",
        "watts",
        "heartrate",
        "dfa_a1",
        "respiration",
        "tidal_volume_min",
        "artifacts",
    ]

    for stream_path in stream_files:
        schema_cols = set(pl.read_parquet_schema(stream_path).keys())
        if "time" not in schema_cols or "watts" not in schema_cols:
            continue

        read_cols = [c for c in needed_cols if c in schema_cols]
        df = pl.read_parquet(stream_path, columns=read_cols)
        if df.height < 5:
            continue

        act_id = stream_path.stem
        if "activity_id" in read_cols:
            first_aid = df["activity_id"].drop_nulls().head(1).to_list()
            if first_aid:
                act_id = str(first_aid[0])

        meta = act_meta.get(act_id)
        if meta is not None:
            act_date, act_type = meta
            if act_date is not None and (act_date < cutoff_365 or act_date > ref_date):
                continue
            if act_type not in ("Ride", "VirtualRide", "GravelRide", "MountainBikeRide", "Workout"):
                continue

        df_time = df.filter(pl.col("time").is_not_null())
        if df_time.height < 5:
            continue

        t = df_time["time"].to_numpy().astype(np.float64)
        raw_w = df_time["watts"].fill_null(0.0).to_numpy().astype(np.float64)
        valid_w = np.where((raw_w >= 0.0) & (raw_w <= 2500.0) & np.isfinite(raw_w), raw_w, 0.0)
        if not np.any(valid_w > 0.0):
            continue

        streams_analyzed += 1
        dt = np.empty_like(t)
        dt[0] = 1.0
        if t.size > 1:
            dt[1:] = np.clip(np.diff(t), 1.0, 5.0)
        cum_kj_kg = np.cumsum(valid_w * dt) / 1000.0 / eff_weight_kg
        cs = np.concatenate(([0.0], np.cumsum(valid_w)))
        n_pts = valid_w.size

        for win, label, cap in duration_specs:
            if n_pts < win:
                continue
            rm = (cs[win:] - cs[:-win]) / float(win)
            span = t[win - 1 :] - t[: n_pts - win + 1]
            valid_mask = (rm <= cap) & (span <= float(win) * 1.25 + 10.0)
            if not np.any(valid_mask):
                continue
            mid_offset = win // 2
            mid_kj = cum_kj_kg[mid_offset : mid_offset + rm.size]
            for b_name, lo, hi in bucket_ranges:
                mask = valid_mask & (mid_kj >= lo) & (mid_kj < hi)
                if np.any(mask):
                    per_ride_bests[label][b_name].append(float(np.max(rm[mask])))

        # Calibration TymeWear / DFA a1
        if "dfa_a1" in read_cols and "tidal_volume_min" in read_cols:
            has_dfa = df_time["dfa_a1"].drop_nulls().len() >= 30
            has_ve = df_time["tidal_volume_min"].drop_nulls().len() >= 30
            if has_dfa and has_ve:
                streams_tymewear += 1
                art_cond = (
                    (pl.col("artifacts").is_null() | (pl.col("artifacts") < 5.0))
                    if "artifacts" in read_cols
                    else pl.lit(True)
                )
                clean_df = df_time.filter(
                    art_cond
                    & (pl.col("watts") >= 80.0)
                    & (pl.col("tidal_volume_min") > 15.0)
                    & pl.col("dfa_a1").is_not_null()
                )
                if clean_df.height > 0:
                    sv1_df = clean_df.filter(pl.col("dfa_a1").is_between(0.72, 0.78))
                    sv2_df = clean_df.filter(pl.col("dfa_a1").is_between(0.47, 0.53))
                    for col_name in ("watts", "heartrate", "tidal_volume_min", "respiration"):
                        if col_name in clean_df.columns:
                            if sv1_df.height > 0:
                                arr1 = sv1_df[col_name].drop_nulls().to_numpy().astype(np.float64)
                                arr1 = arr1[np.isfinite(arr1) & (arr1 > 0.0)]
                                if arr1.size > 0:
                                    sv1_samples[col_name].append(arr1)
                            if sv2_df.height > 0:
                                arr2 = sv2_df[col_name].drop_nulls().to_numpy().astype(np.float64)
                                arr2 = arr2[np.isfinite(arr2) & (arr2 > 0.0)]
                                if arr2.size > 0:
                                    sv2_samples[col_name].append(arr2)

    if streams_analyzed == 0 and streams_tymewear == 0:
        return None, None

    def _agg_bucket_map(label: str) -> dict[str, float | None]:
        out_map: dict[str, float | None] = {}
        for b_name, _, _ in bucket_ranges:
            vals = per_ride_bests[label][b_name]
            if not vals:
                out_map[b_name] = None
            elif len(vals) >= 10:
                out_map[b_name] = round(float(np.percentile(vals, 95)), 1)
            else:
                out_map[b_name] = round(float(np.max(vals)), 1)
        return out_map

    mmp_5s = _agg_bucket_map("5s")
    mmp_1m = _agg_bucket_map("1m")
    mmp_5m = _agg_bucket_map("5m")
    mmp_20m = _agg_bucket_map("20m")

    def _retention_pct(bucket_map: dict[str, float | None]) -> float | None:
        val_30 = bucket_map.get("30")
        fresh_candidates = [
            v for k in ("0", "15") if (v := bucket_map.get(k)) is not None and v > 0
        ]
        if val_30 is None or not fresh_candidates:
            return None
        fresh_peak = max(fresh_candidates)
        return round(min(150.0, 100.0 * val_30 / fresh_peak), 1)

    ret_5m = _retention_pct(mmp_5m)
    ret_20m = _retention_pct(mmp_20m)
    ref_ret = ret_20m if ret_20m is not None else ret_5m
    late_factor = (
        max(0.88, min(1.0, round(ref_ret / 100.0, 3)))
        if ref_ret is not None
        else None
    )

    durability = (
        DurabilityProfileSummary(
            streamsAnalyzedCount=streams_analyzed,
            bucketsKjKg=[0, 15, 30, 45],
            mmp5sByBucket=mmp_5s,
            mmp1mByBucket=mmp_1m,
            mmp5mByBucket=mmp_5m,
            mmp20mByBucket=mmp_20m,
            retention5mAt30KjKgPct=ret_5m,
            retention20mAt30KjKgPct=ret_20m,
            recommendedLateRideFactor=late_factor,
        )
        if streams_analyzed > 0
        else None
    )

    def _sample_median(chunks: list[np.ndarray]) -> float | None:
        if not chunks:
            return None
        merged = np.concatenate(chunks)
        return round(float(np.median(merged)), 1) if merged.size > 0 else None

    ventilatory = (
        VentilatoryThresholdsSummary(
            streamsWithTymewearCount=streams_tymewear,
            sv1WattsObserved=_sample_median(sv1_samples["watts"]),
            sv1HrObserved=_sample_median(sv1_samples["heartrate"]),
            sv1VeLMin=_sample_median(sv1_samples["tidal_volume_min"]),
            sv1RfRpm=_sample_median(sv1_samples["respiration"]),
            sv2WattsObserved=_sample_median(sv2_samples["watts"]),
            sv2HrObserved=_sample_median(sv2_samples["heartrate"]),
            sv2VeLMin=_sample_median(sv2_samples["tidal_volume_min"]),
            sv2RfRpm=_sample_median(sv2_samples["respiration"]),
        )
        if streams_tymewear > 0
        else None
    )

    return durability, ventilatory


def compute_horizon_snapshot(
    con: duckdb.DuckDBPyConnection,
    profile_override: dict[str, float | None] | None = None,
    now: datetime | None = None,
    streams_dir: Path = DEFAULT_STREAMS_DIR,
) -> HorizonSnapshot:
    """Agrège la base DuckDB en un `HorizonSnapshot` complet validé par Pydantic."""
    now_utc = (now or datetime.now(timezone.utc)).astimezone(timezone.utc)

    act_stats = con.execute(
        "SELECT COUNT(*), MIN(activity_date), MAX(activity_date) FROM activities_history"
    ).fetchone()
    well_stats = con.execute(
        "SELECT COUNT(*), MIN(date), MAX(date) FROM wellness_history"
    ).fetchone()

    activities_count = int(act_stats[0] or 0)
    wellness_count = int(well_stats[0] or 0)
    max_candidates = [d for d in (act_stats[2], well_stats[2]) if d is not None]
    min_candidates = [d for d in (act_stats[1], well_stats[1]) if d is not None]
    ref_date = max(max_candidates) if max_candidates else now_utc.date()
    min_date = min(min_candidates) if min_candidates else ref_date
    window_days = max(90, (ref_date - min_date).days + 1)

    # Profil athlète (poids + FTP)
    latest_weight_row = con.execute(
        "SELECT weight FROM wellness_history WHERE weight IS NOT NULL ORDER BY date DESC LIMIT 1"
    ).fetchone()
    latest_well_ftp_row = con.execute(
        "SELECT Ride_eftp FROM wellness_history WHERE Ride_eftp IS NOT NULL ORDER BY date DESC LIMIT 1"
    ).fetchone()
    latest_ftp_row = con.execute(
        """
        SELECT COALESCE(icu_eftp, icu_ftp)
        FROM activities_history
        WHERE COALESCE(icu_eftp, icu_ftp) IS NOT NULL
        ORDER BY activity_date DESC
        LIMIT 1
        """
    ).fetchone()

    weight_kg = (
        to_positive_float((profile_override or {}).get("weightKg"))
        or (to_positive_float(latest_weight_row[0]) if latest_weight_row else None)
    )
    ftp_w = (
        to_positive_float((profile_override or {}).get("ftpW"))
        or (to_positive_float(latest_well_ftp_row[0]) if latest_well_ftp_row else None)
        or (to_positive_float(latest_ftp_row[0]) if latest_ftp_row else None)
    )

    # Série EWMA & enveloppe de charge
    daily_series, _ = _build_daily_ewma_series(con, ref_date)
    latest_pt = daily_series[-1] if daily_series else None
    max_sust_ctl, p90_ramp = _compute_max_sustainable_ctl(daily_series)
    acwr_decoupled, foster_monotony, foster_strain, monotony_alert = (
        _compute_decoupled_acwr_and_foster(daily_series)
    )

    # Volume 90j et par sport
    cutoff_90 = ref_date - timedelta(days=90)
    acts_90_rows = con.execute(
        """
        SELECT
            COALESCE(type, 'Workout') AS sport,
            COUNT(*) AS cnt,
            SUM(COALESCE(moving_time, 0.0)) AS total_sec,
            SUM(COALESCE(icu_training_load, 0.0)) AS total_tss,
            MAX(COALESCE(icu_training_load, 0.0)) AS max_tss,
            MAX(COALESCE(moving_time, 0.0)) AS max_sec,
            MAX(COALESCE(eccentric_strain_index, 0.0)) AS max_ecc,
            MAX(activity_date) AS latest_d
        FROM activities_history
        WHERE activity_date >= ? AND activity_date <= ?
        GROUP BY sport
        ORDER BY total_sec DESC
        """,
        [cutoff_90, ref_date],
    ).fetchall()

    weeks_denom = 90.0 / 7.0
    total_acts_90 = sum(int(r[1]) for r in acts_90_rows)
    total_sec_90 = sum(float(r[2] or 0.0) for r in acts_90_rows)
    total_tss_90 = sum(float(r[3] or 0.0) for r in acts_90_rows)
    max_load_90 = max((float(r[4] or 0.0) for r in acts_90_rows), default=0.0)
    max_sec_90 = max((float(r[5] or 0.0) for r in acts_90_rows), default=0.0)
    max_ecc_90 = max((float(r[6] or 0.0) for r in acts_90_rows), default=0.0)
    latest_act_date = max((r[7] for r in acts_90_rows if r[7] is not None), default=None)

    sessions_by_type: dict[str, int] = {}
    by_sport: list[SportVolumeSummary] = []
    for sport, cnt, sec_sum, tss_sum, *_ in acts_90_rows:
        sp = sanitize_text(sport, 40) or "Workout"
        sessions_by_type[sp] = int(cnt)
        hours = float(sec_sum or 0.0) / 3600.0
        tss = float(tss_sum or 0.0)
        pct_time = (100.0 * float(sec_sum or 0.0) / total_sec_90) if total_sec_90 > 0 else 0.0
        by_sport.append(
            SportVolumeSummary(
                sport=sp,
                sessionsCount=int(cnt),
                totalHours=round(hours, 2),
                totalTss=round(tss, 1),
                avgWeeklyHours=round(hours / weeks_denom, 2),
                avgWeeklyTss=round(tss / weeks_denom, 1),
                pctTotalTime=round(pct_time, 1),
            )
        )

    weekly_hours_90 = round((total_sec_90 / 3600.0) / weeks_denom, 2)
    weekly_tss_90 = round(total_tss_90 / weeks_denom, 1)

    biomarkers_60 = _compute_biomarker_window(con, ref_date, 60)
    biomarkers_180 = _compute_biomarker_window(con, ref_date, 180)
    three_zone = _compute_three_zone_distribution(con, ref_date, window_days=365)
    decoupling_trend = _compute_decoupling_trend(con, ref_date)
    pdc_summary, threshold_history = _compute_power_duration_and_thresholds(
        con, weight_kg=weight_kg, profile_ftp=ftp_w
    )
    durability_profile, ventilatory_thresholds = _compute_streams_durability_and_tymewear(
        con, ref_date=ref_date, weight_kg=weight_kg, streams_dir=streams_dir
    )

    if ftp_w is None and pdc_summary.estimatedFtpW is not None:
        ftp_w = pdc_summary.estimatedFtpW

    cutoff_60 = ref_date - timedelta(days=60)
    hg_row = con.execute(
        """
        SELECT MAX(GREATEST(COALESCE(HandgripGauche, 0.0), COALESCE(HandgripDroit, 0.0)))
        FROM wellness_history
        WHERE date >= ? AND date <= ?
          AND (HandgripGauche IS NOT NULL OR HandgripDroit IS NOT NULL)
        """,
        [cutoff_60, ref_date],
    ).fetchone()
    max_hg = to_positive_float(hg_row[0]) if hg_row else None

    cur_ctl = round(float(latest_pt["ctl"]), 2) if latest_pt else None
    cur_atl = round(float(latest_pt["atl"]), 2) if latest_pt else None
    cur_tsb = round(float(latest_pt["tsb"]), 2) if latest_pt else None
    cur_ramp = (
        round(float(latest_pt["rampRate"]), 2)
        if latest_pt and latest_pt.get("rampRate") is not None
        else None
    )

    return HorizonSnapshot(
        source="duckdb_long_term",
        generatedAt=now_utc.isoformat().replace("+00:00", "Z"),
        windowDays=window_days,
        baselineDays=60,
        activitiesCount=activities_count,
        wellnessDaysCount=wellness_count,
        profile=(
            AthleteProfileSummary(weightKg=weight_kg, ftpW=ftp_w)
            if (weight_kg is not None or ftp_w is not None)
            else None
        ),
        currentLoad=CurrentLoadSnapshot(
            date=latest_pt["date"].isoformat() if latest_pt else None,
            ctl=cur_ctl,
            atl=cur_atl,
            tsb=cur_tsb,
            rampRate=cur_ramp,
            acwrDecoupled=acwr_decoupled,
            fosterMonotony=foster_monotony,
            fosterStrain=foster_strain,
            monotonyAlert=monotony_alert,
        ),
        biomarkers60d=biomarkers_60,
        biomarkers180d=biomarkers_180,
        longTermLoadEnvelope=LongTermLoadEnvelope(
            currentCtl=cur_ctl,
            currentAtl=cur_atl,
            currentTsb=cur_tsb,
            maxSustainableCtl=max_sust_ctl,
            p90WeeklyRampRate=p90_ramp,
            weeklyHoursAvg90d=weekly_hours_90,
            weeklyTssAvg90d=weekly_tss_90,
            threeZoneDistribution=three_zone,
            decouplingTrend=decoupling_trend,
        ),
        weeklyVolume=WeeklyVolumeSummary(
            totalActivities90d=total_acts_90,
            avgWeeklyHours=weekly_hours_90,
            avgWeeklyLoad=weekly_tss_90,
            sessionsByType=sessions_by_type,
            bySport=by_sport,
        ),
        powerDurationCurve=pdc_summary,
        thresholdHistory=threshold_history,
        recentRecords=RecentRecordsSummary(
            maxSessionLoad=round(max_load_90, 1),
            longestSessionMin=round(max_sec_90 / 60.0),
            maxEccentricStrain=round(max_ecc_90, 1),
            maxHandgripKg=round(max_hg, 2) if max_hg is not None else None,
            latestActivityDate=latest_act_date.isoformat() if latest_act_date else None,
        ),
        durabilityProfile=durability_profile,
        ventilatoryThresholds=ventilatory_thresholds,
    )


def export_snapshot_json(
    snapshot: HorizonSnapshot,
    output_path: Path = DEFAULT_SNAPSHOT_PATH,
    max_bytes: int = MAX_SNAPSHOT_BYTES,
) -> int:
    """Valide, sérialise de façon compacte (< 150 Ko) et écrit `horizon_snapshot.json`."""
    validated = HorizonSnapshot.model_validate(snapshot.model_dump(mode="python"))
    payload_dict = validated.model_dump(mode="json")

    pretty = json.dumps(payload_dict, ensure_ascii=False, indent=2) + "\n"
    encoded = pretty.encode("utf-8")
    if len(encoded) > max_bytes:
        compact = json.dumps(payload_dict, ensure_ascii=False, separators=(",", ":"))
        encoded = compact.encode("utf-8")

    if len(encoded) > max_bytes:
        raise ValueError(
            f"Le snapshot JSON ({len(encoded)} octets) dépasse la limite de {max_bytes} octets."
        )

    output_path.parent.mkdir(parents=True, exist_ok=True)
    output_path.write_bytes(encoded)
    return len(encoded)


def _validate_drive_redirect_location(location: str) -> str:
    """Valide l'URL cible d'une redirection 302/303 Google Apps Script."""
    clean_loc = str(location or "").strip()
    parts = urlsplit(clean_loc)
    host = (parts.hostname or "").lower()
    if (
        not clean_loc
        or parts.scheme != "https"
        or parts.username is not None
        or parts.password is not None
        or host not in ALLOWED_DRIVE_REDIRECT_HOSTS
    ):
        raise ValueError(
            "Redirection webhook Drive refusée (schéma HTTPS ou hôte Google Apps Script requis)."
        )
    return clean_loc


@retry(
    retry=retry_if_exception_type((_RetryableHttpError, httpx.RequestError)),
    wait=wait_exponential_jitter(initial=1.0, max=16.0),
    stop=stop_after_attempt(3),
    reraise=True,
)
def push_snapshot_to_drive(
    snapshot: HorizonSnapshot,
    webhook_url: str,
    secret: str = "",
    transport: httpx.BaseTransport | None = None,
) -> dict[str, Any]:
    """Envoie le snapshot validé vers Google Drive Apps Script en `text/plain`."""
    clean_url = validate_drive_webhook_url(webhook_url)

    body = {
        "action": "push_snapshot",
        "secret": str(secret or "").strip(),
        "snapshot_key": "horizon_snapshot",
        "filename": "horizon_snapshot.json",
        "exported_at": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
        "app_version": "1.0.0",
        "app": "webplanner",
        "payload": snapshot.model_dump(mode="json"),
    }
    raw_json = json.dumps(body, ensure_ascii=False, separators=(",", ":"))

    with httpx.Client(timeout=20.0, transport=transport, follow_redirects=False) as client:
        resp = client.post(
            clean_url,
            content=raw_json.encode("utf-8"),
            headers={"Content-Type": "text/plain;charset=utf-8"},
        )
        if resp.status_code in (302, 303):
            redirect_url = _validate_drive_redirect_location(
                resp.headers.get("location", "")
            )
            # Redirection Apps Script : GET sans corps secret vers hôte Google vérifié
            resp = client.get(redirect_url)
        elif resp.is_redirect:
            raise ValueError(
                f"Redirection HTTP {resp.status_code} non autorisée pour le webhook Drive."
            )
        if resp.status_code == 429 or resp.status_code >= 500:
            raise _RetryableHttpError(f"Erreur transitoire Drive HTTP {resp.status_code}")
        resp.raise_for_status()
        try:
            return resp.json()
        except ValueError:
            return {"ok": True, "raw": sanitize_text(resp.text, 200)}


def run_pipeline(
    db_path: Path = DEFAULT_DB_PATH,
    snapshot_path: Path = DEFAULT_SNAPSHOT_PATH,
    parquet_path: Path = DEFAULT_PARQUET_PATH,
    exports_dir: Path = DEFAULT_EXPORTS_DIR,
    streams_dir: Path = DEFAULT_STREAMS_DIR,
    use_local_sources: bool = False,
    use_sync_api: bool = False,
    push_drive: bool = False,
    days: int = 730,
    athlete_id: str | None = None,
    api_key: str | None = None,
    drive_webhook_url: str | None = None,
    drive_webhook_secret: str | None = None,
    api_transport: httpx.BaseTransport | None = None,
    drive_transport: httpx.BaseTransport | None = None,
) -> tuple[HorizonSnapshot, int]:
    """Orchestre le pipeline DuckDB -> Analytics -> Export JSON -> Push Drive."""
    db_path.parent.mkdir(parents=True, exist_ok=True)
    run_id = str(uuid.uuid4())
    started_at = datetime.now(timezone.utc).replace(tzinfo=None)
    modes = [
        m
        for m, active in (
            ("local", use_local_sources),
            ("api", use_sync_api),
            ("drive", push_drive),
        )
        if active
    ]
    mode_str = "+".join(modes) or "compute_only"

    con = duckdb.connect(str(db_path))
    act_upserted = 0
    well_upserted = 0
    pdc_upserted = 0
    profile_override: dict[str, float | None] | None = None
    snapshot_bytes = 0
    pushed = False

    try:
        ensure_schema(con)

        if use_local_sources:
            a, w, p = ingest_local_sources(
                con, parquet_path=parquet_path, exports_dir=exports_dir
            )
            act_upserted += a
            well_upserted += w
            pdc_upserted += p

        if use_sync_api:
            eff_key = (api_key or os.environ.get("INTERVALS_API_KEY", "")).strip()
            eff_aid = (athlete_id or os.environ.get("INTERVALS_ATHLETE_ID", "0")).strip() or "0"
            if not eff_key:
                raise RuntimeError(
                    "INTERVALS_API_KEY absent : impossible d'exécuter --sync-api."
                )
            a, w, p, profile_override = sync_intervals_api(
                con,
                athlete_id=eff_aid,
                api_key=eff_key,
                days=days,
                transport=api_transport,
            )
            act_upserted += a
            well_upserted += w
            pdc_upserted += p

        snapshot = compute_horizon_snapshot(
            con, profile_override=profile_override, streams_dir=streams_dir
        )
        snapshot_bytes = export_snapshot_json(snapshot, output_path=snapshot_path)

        if push_drive:
            eff_url = (drive_webhook_url or os.environ.get("DRIVE_WEBHOOK_URL", "")).strip()
            eff_sec = (
                drive_webhook_secret
                if drive_webhook_secret is not None
                else os.environ.get("DRIVE_WEBHOOK_SECRET", "")
            )
            if not eff_url:
                raise RuntimeError(
                    "DRIVE_WEBHOOK_URL absent : impossible d'exécuter --push-drive."
                )
            push_snapshot_to_drive(
                snapshot, webhook_url=eff_url, secret=eff_sec, transport=drive_transport
            )
            pushed = True

        finished_at = datetime.now(timezone.utc).replace(tzinfo=None)
        con.execute(
            """
            INSERT INTO sync_runs
            (run_id, started_at, finished_at, mode, activities_upserted, wellness_upserted,
             power_curves_upserted, snapshot_bytes, pushed_drive, status, notes)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            [
                run_id,
                started_at,
                finished_at,
                mode_str,
                act_upserted,
                well_upserted,
                pdc_upserted,
                snapshot_bytes,
                pushed,
                "ok",
                None,
            ],
        )
        return snapshot, snapshot_bytes
    except Exception as exc:
        finished_at = datetime.now(timezone.utc).replace(tzinfo=None)
        try:
            con.execute(
                """
                INSERT INTO sync_runs
                (run_id, started_at, finished_at, mode, activities_upserted, wellness_upserted,
                 power_curves_upserted, snapshot_bytes, pushed_drive, status, notes)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                [
                    run_id,
                    started_at,
                    finished_at,
                    mode_str,
                    act_upserted,
                    well_upserted,
                    pdc_upserted,
                    snapshot_bytes,
                    pushed,
                    "error",
                    redact_sensitive_text(sanitize_text(str(exc), 300)),
                ],
            )
        except Exception:
            pass
        raise
    finally:
        con.close()


DEFAULT_AUTO_ENV_PATHS: tuple[Path, ...] = (
    Path(__file__).resolve().parents[1] / ".env",
    Path(__file__).resolve().parents[2] / "bilan-soir" / ".env",
)
ALLOWED_ENV_KEYS: tuple[str, ...] = (
    "INTERVALS_API_KEY",
    "INTERVALS_ATHLETE_ID",
    "DRIVE_WEBHOOK_URL",
    "DRIVE_WEBHOOK_SECRET",
)


def load_auto_env(env_paths: tuple[Path, ...] | None = None) -> dict[str, str]:
    """Charge de façon sûre les clés autorisées via `dotenv_values` (sans shell)."""
    resolved: dict[str, str] = {}
    for candidate in env_paths if env_paths is not None else DEFAULT_AUTO_ENV_PATHS:
        if not candidate.is_file():
            continue
        parsed = dotenv_values(candidate)
        for key in ALLOWED_ENV_KEYS:
            val = parsed.get(key)
            if isinstance(val, str) and val.strip() and key not in resolved:
                resolved[key] = val.strip()
    return resolved


def _build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Pipeline analytique long terme WebPlanner (DuckDB + Intervals.icu)."
    )
    parser.add_argument(
        "--local-sources",
        action="store_true",
        help="Ingère les fichiers locaux Parquet et CSV NotebookLM.",
    )
    parser.add_argument(
        "--sync-api",
        action="store_true",
        help="Synchronise l'historique via l'API Intervals.icu (nécessite INTERVALS_API_KEY).",
    )
    parser.add_argument(
        "--offline-local",
        action="store_true",
        help="Force l'exécution 100%% hors-ligne (désactive --sync-api et --push-drive).",
    )
    parser.add_argument(
        "--push-drive",
        action="store_true",
        help="Envoie le snapshot généré vers DRIVE_WEBHOOK_URL (action push_snapshot).",
    )
    parser.add_argument(
        "--auto-env",
        action="store_true",
        help="Charge webplanner/.env ou bilan-soir/.env via dotenv_values et active sync/push si configurés.",
    )
    parser.add_argument(
        "--days",
        type=int,
        default=730,
        help="Profondeur en jours pour --sync-api (défaut: 730).",
    )
    parser.add_argument(
        "--db-path",
        type=Path,
        default=DEFAULT_DB_PATH,
        help="Chemin de la base DuckDB.",
    )
    parser.add_argument(
        "--output",
        type=Path,
        default=DEFAULT_SNAPSHOT_PATH,
        help="Chemin du fichier horizon_snapshot.json.",
    )
    parser.add_argument(
        "--parquet-path",
        type=Path,
        default=DEFAULT_PARQUET_PATH,
        help="Chemin du cache Parquet d'activités.",
    )
    parser.add_argument(
        "--exports-dir",
        type=Path,
        default=DEFAULT_EXPORTS_DIR,
        help="Dossier des exports CSV NotebookLM.",
    )
    parser.add_argument(
        "--streams-dir",
        type=Path,
        default=DEFAULT_STREAMS_DIR,
        help="Dossier des streams Parquet seconde par seconde.",
    )
    return parser


def main(argv: list[str] | None = None) -> int:
    args = _build_arg_parser().parse_args(argv)
    auto_env = load_auto_env() if (args.auto_env and not args.offline_local) else {}

    eff_api_key = os.environ.get("INTERVALS_API_KEY", "").strip() or auto_env.get(
        "INTERVALS_API_KEY", ""
    )
    eff_athlete_id = (
        os.environ.get("INTERVALS_ATHLETE_ID", "").strip()
        or auto_env.get("INTERVALS_ATHLETE_ID", "")
        or "0"
    )
    eff_drive_url = os.environ.get("DRIVE_WEBHOOK_URL", "").strip() or auto_env.get(
        "DRIVE_WEBHOOK_URL", ""
    )
    eff_drive_secret = (
        os.environ["DRIVE_WEBHOOK_SECRET"]
        if "DRIVE_WEBHOOK_SECRET" in os.environ
        else auto_env.get("DRIVE_WEBHOOK_SECRET", "")
    )

    use_local = bool(args.local_sources or args.offline_local)
    use_api = bool(
        (args.sync_api or (args.auto_env and bool(eff_api_key)))
        and not args.offline_local
    )
    use_drive = bool(
        (args.push_drive or (args.auto_env and bool(eff_drive_url)))
        and not args.offline_local
    )

    snapshot, size_bytes = run_pipeline(
        db_path=args.db_path,
        snapshot_path=args.output,
        parquet_path=args.parquet_path,
        exports_dir=args.exports_dir,
        streams_dir=args.streams_dir,
        use_local_sources=use_local,
        use_sync_api=use_api,
        push_drive=use_drive,
        days=args.days,
        athlete_id=eff_athlete_id or None,
        api_key=eff_api_key or None,
        drive_webhook_url=eff_drive_url or None,
        drive_webhook_secret=eff_drive_secret,
    )
    print(
        f"[OK] horizon_snapshot généré ({size_bytes} octets) -> {args.output} | "
        f"activités={snapshot.activitiesCount}, wellness={snapshot.wellnessDaysCount}, "
        f"CTL={snapshot.currentLoad.ctl}, maxSustCTL={snapshot.longTermLoadEnvelope.maxSustainableCtl}"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
