# Guide d'utilisation — WebPlanner

**WebPlanner** est le cockpit physiologique multi-horizons *offline-first* de votre écosystème endurance. Il croise télémétrie biométrique (Z-Score 28–60j, SV1/SV2, dérive Pa:Hr, kBox, WBLT), solveur hebdomadaire glouton, nutrition pesco-végétarienne 24h (*Fuel for the Work Required*), diagnostic de capacité, publication 1-clic vers **Intervals.icu** et pipeline analytique long terme Python/DuckDB (`analytics/horizon_pipeline.py`).

---

## 1. Démarrage rapide

1. **Configurer le coffre-fort et le profil (onglet `Coffre`)** :
   - Renseignez `Intervals Athlete ID` et `Intervals API Key`, puis votre `Gemini API Key` (avec choix du modèle ou auto-switch *Hydrogen d'abord* et bouton **Tester / Détecter les modèles Gemini**).
   - Ajustez votre profil physiologique (`Poids`, `FTP`, `SV1/SV2` en W et FC, `FC Repos/Max`, seuils d'alerte `WBLTAsym` et `RaideurCheville`).
   - Cliquez sur **Enregistrer Coffre & Profil**.
2. **Synchroniser ou prévisualiser (onglet `Aujourd'hui`)** :
   - Cliquez sur **Sync** (en haut) ou **Synchroniser Intervals.icu** pour calculer le **Readiness J0 (/100)** et charger la base locale.
   - Sans clé API, cliquez sur **Prévisualiser données test UI** pour explorer l'interface avec un jeu réaliste `25 h/sem` en mémoire sans écriture DB.
3. **Planifier et publier la semaine (onglet `Atelier Semaine`)** :
   - Cliquez sur **Calibrer dispos depuis historique Intervals**, puis **Générer Brouillon Déterministe** (ou appliquez votre Cadre depuis `Cap & Objectifs`).
   - Vérifiez la **Grille Interactive 7 Jours**, recalibrez J0 si besoin, puis cliquez sur **Aperçu & Publication 1-Clic** pour pousser vers Intervals.icu.

---

## 2. Les 4 onglets de l'application

### 📊 Aujourd'hui
- **Readiness J0 & Jauges Z-Score Bipolaires** : score global `/100`, décision (`GO`, `ADAPT`, `VETO`, etc.), couverture capteurs et 4 sous-scores pondérés (**Autonome 30 %**, **SNC / Cortex 25 %**, **Musc / WBLT 25 %**, **Métabo / TSB 20 %**) avec badges veto.
- **Empreinte réelle (8 sem.) vs Plan semaine** & **Simulation Biométrique J0 (Hors-Ligne)** : permet de tester `R_t` et les vetos localement (`HRV rMSSD`, `FC Repos`, `Sommeil`, `Asymétrie WBLT`, `Raideur Cheville`, `CogLoad J-1`, `Strain kBox` et heures depuis kBox).
- **Programme & Protocoles du Jour** + **Nutrition 24h** : cibles dynamiques pesco-végétariennes (glucides, protéines/lipides, kcal, eau/Na+) ajustées selon le travail réel/prévu et la veille J+1.
- **Passerelles PWA Terrain** : accès direct vers les 9 applications biométriques sœurs (dont `WebMental`, `WebRecovery`, `neuro-readiness`, etc.).

### 🗓️ Atelier Semaine
- **Solveur Glouton & Paramètres** : choix de la semaine ISO (`YYYY-Www`), modèle de distribution (**Polarisé 80/5/15**, **Pyramidal 75/17/8**, **Seuil 72/20/8**, **Hybride 78/12/10**, **Santé 85/10/5**) et mode zones (**TIZ** ou **Seiler Session-Goal**), avec espacement 48h clés et 36h kBox/SV2+.
- **Progression Levels (1.0–10.0) & Boucle Fermée Hebdomadaire** : calibre la difficulté depuis l'historique 6 semaines, compare le Prévu vs Réalisé et ré-optimise la fin de semaine (`J..Dim`) sans rattrapage punitif.
- **Gabarit Lun–Dim & Grille Interactive 7 Jours** : édition de chaque créneau via modale (`11 archétypes` dont `HEAT_ACCLIMATION_CORE`, sport `Ride`/`VirtualRide`/`Run`/`WeightTraining`/`Workout`, durée, TSS, forçage `WORKOUT` ou `NOTE [PROTOCOLE]`, verrouillage).
- **Ondulation Nutritionnelle 24h (Lun–Dim)** : tableau dynamique travail (kJ), glucides, prot/lip, kcal et hydratation.
- **Aperçu & Publication 1-Clic** : affiche le diff complet avant envoi vers Intervals.icu (et mise en file `Outbox` hors-ligne si besoin).

### 🎯 Cap & Objectifs
- **1. Pré-Diagnostic Actif de Capacité (8 sem.)** : constats objectifs sur le volume réel, sorties longues, dérive `Pa:Hr`, kBox, charge cognitive et durabilité ventilatoire.
- **2. Amorçage Libre & Questionnaire Hybride en 2 Temps** : saisie optionnelle de votre cap + 5 questions socles pré-remplies + 2–3 questions sur-mesure, puis compilation d'un **Cadre d'Entraînement versionné**.
- **3. Directives de Transfert Moteur & Bilan Fin de Bloc (28j)** : placement du stimulus (`À frais`, `Pré-fatigué kJ`, `Mixte`), précharge cible (kJ), signature d'effort, rythme (`3:1`, `2:1`, `Blocs Issurin`), fréquences hebdomadaires (`kBox`, `Mobilité`, `Souffle & Récup`, `Mental JITAI`) et bouton **Générer ma Semaine avec ce Cadre →**.
- **4. Gestion fine des Jalons & Mésocycles + Trajectoire EWMA** : CRUD des objectifs A/B/C et mésocycles 3–8 sem., inversion fermée `CTL / ATL / rampRate / ACWR`, et gestion du snapshot long terme (`Pull Snapshot Drive`, `Push État Drive`, `Repli 90j Mode Van`, import JSON).

### 🔐 Coffre
- **Clés API, IA Gemini & Drive** : partage unifié `GLOBAL_ATHLETE_VAULT_V1` et webhook Google Apps Script (`DRIVE_WEBHOOK_URL` + `DRIVE_WEBHOOK_SECRET`).
- **Base Locale & Sync Multi-Appareils** : bouton **Forcer ré-import complet 365j**, **Pousser État Multi-Appareils [Intervals + Drive]**, **Récupérer État Multi-Appareils**, configuration des URLs des 9 PWA sœurs et export/import de sauvegarde complète `.json`.

---

## 3. Pipeline analytique long terme (`analytics/horizon_pipeline.py`)

Pour alimenter WebPlanner avec vos données historiques complètes sur plusieurs mois/années (sans dépendre uniquement de la fenêtre navigateur), le module Python `analytics/horizon_pipeline.py` maintient une base DuckDB locale :

- **Sources lues** :
  - Base DuckDB cible : `C:\Workspace\90_DATA\sport\athlete_horizon.duckdb`
  - Sources locales (`--local-sources`) : cache Parquet (`C:\Workspace\90_DATA\pedaling_cache\activities_meta.parquet` + `streams/`) et exports CSV NotebookLM (`C:\Workspace\90_DATA\sport\exports_notebooklm/`).
  - API Intervals.icu (`--sync-api`, optionnel) avec retries `tenacity`.
- **Calculs & Sortie** :
  - Baselines robustes 60j/180j (médiane, MAD et `sigma_hat = 1.4826 * MAD`), enveloppe EWMA long terme (CTL, ATL, TSB, `maxSustainableCtl`, `p90 ramp`), répartition 3 zones (`<SV1`, `SV1-SV2`, `>SV2`), tendance `Pa:Hr` et courbe puissance-durée.
  - Exporte `data/horizon_snapshot.json` (< 150 Ko, validé par Pydantic v2) et peut le pousser sur Google Drive (`--push-drive`).
  - Le Service Worker (`sw.js`) sert `data/horizon_snapshot.json` en **Network-First** (données fraîches en ligne + repli instantané hors-ligne en Mode Van).
- **Exécution rapide & Planification Windows** :
  - Lancer immédiatement : `analytics\Sync-HorizonNow.bat` (exécute `C:\Users\alexi\.antigravity-venv\Scripts\python.exe analytics\horizon_pipeline.py --local-sources --auto-env --days 730`).
  - Planifier chaque dimanche à 21h30 : `analytics\Register-WeeklyHorizonTask.ps1` (mode `-DryRun` par défaut ; ajouter `-Apply` pour enregistrer la tâche `WebPlanner-Horizon-WeeklySync`).

---

## 4. Astuces & Assistant intégré (`? Aide` / `✨ Gemini`)

- **`? Aide`** : ouvre ce manuel et répond aux questions sur les onglets, les seuils Z-Score, les directives de transfert ou le pipeline DuckDB.
- **`✨ Gemini`** : ouvre le chat contextuel connecté à votre état visible (onglet actif, Readiness J0, 4 sous-scores, semaine ISO, modèle de distribution et version du cadre) sans exposer vos clés du coffre-fort.
