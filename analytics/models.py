"""Schémas Pydantic v2 stricts pour le snapshot analytique long terme WebPlanner.

Assure la compatibilité directe avec `storage.js` (IndexedDB `snapshots`) et
`intervalsPlannerClient.js` (`buildFallbackHorizonSnapshot90d`), tout en
exposant les métriques multi-années DuckDB (enveloppe de charge, baselines
60j/180j MAD, distribution 3 zones, découplage Pa:Hr, courbe de puissance).
"""

from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, ConfigDict, Field


class StrictModel(BaseModel):
    """Modèle de base strict interdisant les champs inconnus."""

    model_config = ConfigDict(extra="forbid", populate_by_name=True)


class AthleteProfileSummary(StrictModel):
    """Profil minimal de l'athlète aligné sur `intervalsPlannerClient.js`."""

    weightKg: float | None = Field(default=None, gt=0, description="Masse corporelle (kg)")
    ftpW: float | None = Field(default=None, gt=0, description="FTP de référence (W)")


class CurrentLoadSnapshot(StrictModel):
    """État de charge instantané (EWMA CTL/ATL/TSB et rampRate)."""

    date: str | None = Field(default=None, description="Date ISO YYYY-MM-DD")
    ctl: float | None = Field(default=None, description="Chronic Training Load (42j)")
    atl: float | None = Field(default=None, description="Acute Training Load (7j)")
    tsb: float | None = Field(default=None, description="Training Stress Balance (CTL - ATL)")
    rampRate: float | None = Field(default=None, description="Variation CTL sur 7 jours")
    acwrDecoupled: float | None = Field(
        default=None, description="ACWR découplé (moyenne J-6..J0 / moyenne J-27..J-7)"
    )
    fosterMonotony: float | None = Field(
        default=None, ge=0, description="Monotonie de Foster sur 7 jours (mu / sigma)"
    )
    fosterStrain: float | None = Field(
        default=None, ge=0, description="Strain de Foster sur 7 jours (charge_7j * monotonie)"
    )
    monotonyAlert: bool = Field(
        default=False, description="Alerte monotonie élevée (> 2.0)"
    )


class BiomarkerBaselineStats(StrictModel):
    """Statistiques robustes (médiane, MAD et écart-type asymptotique 1.4826*MAD)."""

    count: int = Field(ge=0, description="Nombre d'observations valides")
    median: float | None = Field(default=None, description="Médiane empirique")
    mad: float | None = Field(default=None, ge=0, description="Écart absolu médian (MAD)")
    sigmaHat: float | None = Field(
        default=None,
        ge=0,
        description="Écart-type robuste asymptotique (1.4826 * MAD)",
    )
    min: float | None = Field(default=None, description="Minimum sur la fenêtre")
    max: float | None = Field(default=None, description="Maximum sur la fenêtre")
    latest: float | None = Field(default=None, description="Dernière observation valide")


class ThreeZoneDistribution(StrictModel):
    """Répartition du volume d'entraînement en 3 zones physiologiques (<SV1, SV1-SV2, >SV2)."""

    ltSv1Pct: float = Field(ge=0, le=100, description="Pourcentage du temps sous SV1 (Z1+Z2)")
    sv1ToSv2Pct: float = Field(ge=0, le=100, description="Pourcentage entre SV1 et SV2 (Z3+Z4)")
    gtSv2Pct: float = Field(ge=0, le=100, description="Pourcentage au-dessus de SV2 (Z5+Z6+Z7)")
    ltSv1Hours: float = Field(ge=0, description="Heures cumulées < SV1")
    sv1ToSv2Hours: float = Field(ge=0, description="Heures cumulées SV1-SV2")
    gtSv2Hours: float = Field(ge=0, description="Heures cumulées > SV2")
    totalClassifiedHours: float = Field(ge=0, description="Heures totales classifiées par zones")
    method: str = Field(description="Source de classification (power_zones, hr_zones, mixed, none)")


class DecouplingTrendSummary(StrictModel):
    """Tendance du découplage aérobie Pa:Hr (%) sur les séances d'endurance."""

    sampleCount: int = Field(ge=0, description="Nombre de séances avec découplage valide")
    recentAvg30d: float | None = Field(default=None, description="Moyenne sur 30 jours (%)")
    baselineAvg180d: float | None = Field(default=None, description="Moyenne sur 180 jours (%)")
    deltaPct: float | None = Field(
        default=None,
        description="Écart récent 30j - baseline 180j (points de %)",
    )
    slopePer30d: float | None = Field(
        default=None,
        description="Pente linéaire du découplage sur 180j (points / 30j)",
    )


class LongTermLoadEnvelope(StrictModel):
    """Enveloppe de charge historique et capacité d'absorption long terme."""

    currentCtl: float | None = Field(default=None)
    currentAtl: float | None = Field(default=None)
    currentTsb: float | None = Field(default=None)
    maxSustainableCtl: float | None = Field(
        default=None,
        ge=0,
        description="95e centile du CTL historique hors épisodes de surcharge ou effondrement HRV",
    )
    p90WeeklyRampRate: float | None = Field(
        default=None,
        description="90e centile du taux de progression hebdomadaire (CTL/sem)",
    )
    weeklyHoursAvg90d: float = Field(ge=0, description="Heures hebdomadaires moyennes sur 90j")
    weeklyTssAvg90d: float = Field(ge=0, description="TSS hebdomadaire moyen sur 90j")
    threeZoneDistribution: ThreeZoneDistribution
    decouplingTrend: DecouplingTrendSummary


class SportVolumeSummary(StrictModel):
    """Agrégat volumétrique par discipline sportive."""

    sport: str = Field(min_length=1, max_length=64)
    sessionsCount: int = Field(ge=0)
    totalHours: float = Field(ge=0)
    totalTss: float = Field(ge=0)
    avgWeeklyHours: float = Field(ge=0)
    avgWeeklyTss: float = Field(ge=0)
    pctTotalTime: float = Field(ge=0, le=100)


class WeeklyVolumeSummary(StrictModel):
    """Résumé du volume 90j compatible avec `intervalsPlannerClient.js` + détail par sport."""

    totalActivities90d: int = Field(ge=0)
    avgWeeklyHours: float = Field(ge=0)
    avgWeeklyLoad: float = Field(ge=0)
    sessionsByType: dict[str, int] = Field(default_factory=dict)
    bySport: list[SportVolumeSummary] = Field(default_factory=list)


class PowerDurationCurveSummary(StrictModel):
    """Profil Puissance-Durée (5s, 1m, 5m, 20m, 60m) sur 90j, 365j et All-Time."""

    sport: str = Field(default="Ride")
    durationsSec: list[int] = Field(default_factory=lambda: [5, 60, 300, 1200, 3600])
    curve90d: dict[str, float | None] = Field(default_factory=dict)
    curve365d: dict[str, float | None] = Field(default_factory=dict)
    curveAllTime: dict[str, float | None] = Field(default_factory=dict)
    estimatedFtpW: float | None = Field(default=None, gt=0)
    estimatedWkg: float | None = Field(default=None, gt=0)


class ThresholdTrendPoint(StrictModel):
    """Point d'évolution mensuel des seuils de puissance (FTP, eFTP, CP, W')."""

    date: str = Field(description="Mois YYYY-MM ou date ISO YYYY-MM-DD")
    ftpW: float | None = Field(default=None, gt=0)
    eftpW: float | None = Field(default=None, gt=0)
    cpW: float | None = Field(default=None, gt=0)
    wPrimeJ: float | None = Field(default=None, gt=0)
    wKg: float | None = Field(default=None, gt=0)


class RecentRecordsSummary(StrictModel):
    """Records récents 90j alignés sur `intervalsPlannerClient.js`."""

    maxSessionLoad: float = Field(ge=0)
    longestSessionMin: int = Field(ge=0)
    maxEccentricStrain: float = Field(ge=0)
    maxHandgripKg: float | None = Field(default=None, ge=0)
    latestActivityDate: str | None = Field(default=None)


class DurabilityProfileSummary(StrictModel):
    """Courbes de durabilité stratifiées (0/15/30/45 kJ/kg) issues des streams."""

    streamsAnalyzedCount: int = Field(ge=0)
    bucketsKjKg: list[int] = Field(default_factory=lambda: [0, 15, 30, 45])
    mmp5sByBucket: dict[str, float | None] = Field(default_factory=dict)
    mmp1mByBucket: dict[str, float | None] = Field(default_factory=dict)
    mmp5mByBucket: dict[str, float | None] = Field(default_factory=dict)
    mmp20mByBucket: dict[str, float | None] = Field(default_factory=dict)
    retention5mAt30KjKgPct: float | None = Field(default=None, ge=0, le=150)
    retention20mAt30KjKgPct: float | None = Field(default=None, ge=0, le=150)
    recommendedLateRideFactor: float | None = Field(default=None, ge=0.88, le=1.0)


class VentilatoryThresholdsSummary(StrictModel):
    """Calibration empirique SV1/SV2 via DFA a1 + TymeWear (VE, Rf) sur streams."""

    streamsWithTymewearCount: int = Field(ge=0)
    sv1WattsObserved: float | None = Field(default=None, gt=0)
    sv1HrObserved: float | None = Field(default=None, gt=0)
    sv1VeLMin: float | None = Field(default=None, gt=0)
    sv1RfRpm: float | None = Field(default=None, gt=0)
    sv2WattsObserved: float | None = Field(default=None, gt=0)
    sv2HrObserved: float | None = Field(default=None, gt=0)
    sv2VeLMin: float | None = Field(default=None, gt=0)
    sv2RfRpm: float | None = Field(default=None, gt=0)


class HorizonSnapshot(StrictModel):
    """Snapshot JSON compact exporté vers `data/horizon_snapshot.json` et Google Drive."""

    source: Literal["duckdb_long_term"] = "duckdb_long_term"
    generatedAt: str = Field(description="Horodatage ISO-8601 UTC de génération")
    windowDays: int = Field(ge=1, description="Profondeur analytique maximale (jours)")
    baselineDays: int = Field(default=60, ge=1)
    activitiesCount: int = Field(ge=0, description="Nombre total d'activités en base DuckDB")
    wellnessDaysCount: int = Field(ge=0, description="Nombre total de jours wellness en base DuckDB")
    profile: AthleteProfileSummary | None = Field(default=None)
    currentLoad: CurrentLoadSnapshot
    biomarkers60d: dict[str, BiomarkerBaselineStats]
    biomarkers180d: dict[str, BiomarkerBaselineStats]
    longTermLoadEnvelope: LongTermLoadEnvelope
    weeklyVolume: WeeklyVolumeSummary
    powerDurationCurve: PowerDurationCurveSummary
    thresholdHistory: list[ThresholdTrendPoint] = Field(default_factory=list)
    recentRecords: RecentRecordsSummary
    durabilityProfile: DurabilityProfileSummary | None = Field(default=None)
    ventilatoryThresholds: VentilatoryThresholdsSummary | None = Field(default=None)
