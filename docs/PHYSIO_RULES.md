# PHYSIO_RULES — Spécification Physiologique & Grammaire Workouts (`WebPlanner`)

Document de référence déterministe pour le moteur d'orchestration multi-activités `WebPlanner` (endurance, force excentrique `WebStrength`, mobilité `WBLT` / `Reset T6-T7`, respiration `WebBreath`, récupération `WebRecovery`, préparation mentale `WebMental`).

---

## 1. Modèle à 3 Pôles (Seiler) & Calibration Multi-Capteurs ($SV_1$ / $SV_2$)

### 1.1 Règle d'acquisition & Filtrage des Artefacts (Prérequis obligatoire)
Toute inférence de seuil ou de zone est **invalide** si la qualité du signal ECG est dégradée :
- **Source cardiaque exclusive** : fréquence cardiaque mesurée par **ECG ceinture TymeWear** (détection directe de l'onde R ventriculaire). **Interdiction formelle** d'utiliser un capteur PPG optique (photpléthysmographie au poignet, trop sensible aux artefacts de mouvement et à la vasoconstriction) pour la dérive $\text{DFA }\alpha_1$ (exposant de fluctuation détendancée mesurant la corrélation fractale des intervalles R-R).
- **Seuil de rejet des artefacts** : fenêtre exclue si `artifacts >= 5.0 %` ou puissance `watts <= 80 W` (phase de roue libre / non-stationnarité).
- **Ségrégation thermique (Capteur CORE)** :
  - **Normothermie** : $T_{\text{core}} < 37.8\,^\circ\text{C}$ (référence de calibration des zones).
  - **Hyperthermie** : $T_{\text{core}} > 38.1\,^\circ\text{C}$ (biais thermique attendu : chute de puissance à $\alpha_1$ iso-valeur ; appliquer une réduction cible de puissance équivalente au `thermal_bias_w` mesuré, ou piloter à la FC ECG / $V_E$).

### 1.2 Définition Opérationnelle des 3 Pôles (Cyclisme & Course)

| Pôle (Seiler) | Bornage Physiologique | % FTP (Vélo) | % $P_{SV1}$ / % $P_{SV2}$ | FC ECG (TymeWear) | $\text{DFA }\alpha_1$ (ECG) | Marqueurs Ventilatoires TymeWear ($V_E$, $R_f$, $R_f/V_T$) | Équivalent Course / Marche (`Run` / `Walk`) |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **Zone 1 (Z1 Seiler)**<br>*Endurance Basse / Aérobie* | $< SV_1$ | `< 75 %` FTP<br>*(cible 55–73 %)* | `< 100 %` $P_{SV1}$<br>*(cible 75–98 %)* | $\le FC_{SV1} - 3\text{ bpm}$ | $> 0.75$<br>*(bande $SV_1$ : $0.70\text{–}0.80$)* | $V_E$ linéaire vs Watts (`ve_per_100w` stable), $R_f < 28\text{–}32\text{ rpm}$, $V_T$ croissant puis plateau, ratio $R_f / V_T$ bas et stable. | `< 82 %` Allure Seuil ($TP$), `Walk` ou `Run` nasal pur, $\text{DFA }\alpha_1 > 0.75$. |
| **Zone 2 (Z2 Seiler)**<br>*Tempo / SweetSpot / Seuil* | $[SV_1,\, SV_2]$ | `75–102 %` FTP<br>*(Tempo 76–87 %, SST 88–94 %, Seuil 95–102 %)* | `100 %` $P_{SV1}$ à `100 %` $P_{SV2}$ | $]FC_{SV1},\, FC_{SV2}]$ | $0.50 \le \alpha_1 \le 0.75$<br>*(bande $SV_2$ : $0.45\text{–}0.55$)* | **1er point d'inflexion à $SV_1$** ($\alpha_1 \approx 0.75$) : hausse non-linéaire de $V_E/V_{O_2}$ ; entre $SV_1$ et $SV_2$, $R_f$ accélère modérément ($32\text{–}42\text{ rpm}$), $R_f/V_T$ monte linéairement. | `82–100 %` Allure Seuil ($TP$), découplage $Pa:Hr < 5\,\%$ sur blocs stables. |
| **Zone 3 (Z3 Seiler)**<br>*Supra-Seuil / $\text{VO}_2\text{max}$ / Sprint* | $> SV_2$ | `> 102 %` FTP<br>*(VO2 106–120 %, Ana/Sprint > 130 %)* | `> 100 %` $P_{SV2}$ | $> FC_{SV2}$ *(ou lag cardiaque sur sprints $< 30\text{s}$)* | $< 0.50$<br>*(perte d'organisation fractale)* | **2e point d'inflexion à $SV_2$** ($\alpha_1 \approx 0.50$) : cassure hyperventilatoire ($V_E/V_{CO_2}$), emballement tachypnéique ($R_f > 42\text{–}55\text{ rpm}$), plafonnement/baisse de $V_T$, explosion du ratio $R_f/V_T$. | `> 100 %` Allure Seuil ($TP$), intervalles courts pilotés par puissance/allure + récupération complète. |

### 1.3 Règles de Découplage & Calibration Dynamique
- **Dérive Cardiaque ($Pa:Hr$ — ratio Puissance ou Allure sur FC)** : sur un bloc continu Z1/Z2 $> 45\text{ min}$, un découplage $Pa:Hr > 5.0\,\%$ avec maintien de puissance signale une dérive thermique ($T_{\text{core}} > 38.1\,^\circ\text{C}$), un déficit hydrique ou une déplétion glycogénique (à croiser avec `FuelingRecov`).
- **Priorité des capteurs par durée d'intervalle** :
  - Effort $\ge 3\text{ min}$ : Puissance (W) primaire + garde-fou $\text{DFA }\alpha_1$ / $R_f/V_T$ (réduire la consigne de $5\text{–}10\text{ W}$ si $\alpha_1$ glisse prématurément sous la borne basse du pôle).
  - Effort $< 3\text{ min}$ ($\text{VO}_2\text{max}$ court, Tabata, Sprints) : Puissance (`% FTP`) et cadence (`rpm`) exclusivement (inertie temporelle trop grande de la FC et du calcul $\text{DFA }\alpha_1$ sur fenêtre glissante de 2 min).

---

## 2. Grammaire Officielle Intervals.icu (`workout_doc` / `description`)

### 2.1 Règles Syntaxiques Natives Intervals.icu
Le parseur natif Intervals.icu interprète ligne par ligne le texte de `workout_doc` (ou le champ `description` d'un événement `WORKOUT` dans l'API `POST /api/v1/athlete/{id}/events`) selon les règles strictes suivantes :

1. **En-têtes de section** : texte libre sans tiret ni durée en début de ligne : `Warmup`, `Main set`, `Cooldown`.
2. **Boucles / Répétitions** : ajouter `Nx` après le nom de section (ex. `Main set 4x` ou `4x`), suivi des étapes indentées ou préfixées par `- `. **Une ligne vide obligatoire** clôt le bloc de répétition.
3. **Syntaxe d'une étape (Step)** :
   `- [<Texte descriptif>] <Durée> [ramp] <Cible> [<Cadence>] [intensity=warmup|active|rest|cooldown]`
   - **Durée** : `30s`, `90s`, `15m`, `1h30m` (jamais d'espace entre le nombre et l'unité).
   - **Cible (`Ride` / `VirtualRide`)** : `%` de FTP (`65%`, `88-94%`), rampe (`ramp 50-72%`), zone (`Z1`, `Z2`, `Z4`), watts absolus (`240w`, `220-250w`), ou texte libre (`Free ride`, `Max effort`).
   - **Cible (`Run` / `Walk`)** : `% Pace` (`78-84% Pace`, `98-102% Pace`), ou `% HR` / `% LTHR` (`72-78% HR`, `80-85% LTHR`), ou `Z1`-`Z5 Pace` / `Z1`-`Z2 HR`.
   - **Cadence** : suffixe `90rpm`, `85-95rpm` (vélo) ou `175-185spm` (course, optionnel).
   - **Déclenchement manuel** : `press lap` en fin d'étape si l'échauffement ou la transition est ouverte.
   - **Priorité capteur dans l'API** : renseigner `workout_doc` avec `%` (puissance/allure) ; ajouter `HR` uniquement si aucun capteur de puissance/allure n'est actif.
4. **Activités hors ergomètre (`WeightTraining`, Mobilité, Respiration, Mental)** :
   - Utiliser `type: "WeightTraining"` (kBox / renforcement) ou `type: "Walk"` / `type: "Workout"` (mobilité / respiration / mental) avec une description structurée par sections (`Warmup`, `Main set Nx`, `Cooldown`) contenant durées explicites (`- 3m ...`, `- 45s ...`) afin qu'Intervals.icu calcule la durée planifiée (`moving_time`) et affiche le guide étape par étape.
   - Pour `WeightTraining` (`WebStrength`), prévoir la balise de télémétrie en fin de description post-séance : `[TELEMETRY_JSON] {"gate":..., "strain":..., "tut":..., "ex":[...]}`.

---

### 2.2 Catalogue des 10 Archétypes Paramétrables

Variables d'instanciation injectées par `WebPlanner` : `{sv1_low_pct}`, `{sv1_high_pct}`, `{sv2_low_pct}`, `{sv2_high_pct}`, `{vo2_pct}`, `{main_min}`, `{reps}`, `{work_dur}`, `{rest_dur}`, `{cadence_rpm}`, `{carbs_g_h}`, `{kbox_inertia}`, `{protocol_mode}`.

#### Archétype 1 — Endurance Fondamentale $SV_1$ (`Ride` / `VirtualRide` & variante `Run`)
- **Paramètres défaut** : `main_min = 60` (plage `45–120`), `sv1_low_pct = 62`, `sv1_high_pct = 72`, `cadence_rpm = 88-94`.
- **Cible physiologique** : Pôle Z1 Seiler ($\text{DFA }\alpha_1 > 0.75$, $R_f < 30\text{ rpm}$, nasal/aérobie pur).

```text
Warmup
- 10m ramp 50-65% 88rpm

Main set
- Endurance SV1 (DFA a1 > 0.75, nasal) {main_min}m {sv1_low_pct}-{sv1_high_pct}% {cadence_rpm}rpm

Cooldown
- 5m ramp 60-45% 85rpm
```
*Variante `Run` (`Walk` exclu si course active)* :
```text
Warmup
- 10m 65-72% Pace

Main set
- Endurance SV1 (ECG < FC_SV1) {main_min}m 74-81% Pace

Cooldown
- 5m 65% Pace
```

#### Archétype 2 — Tempo / SweetSpot Durabilité (`Ride` / `VirtualRide`)
- **Paramètres défaut** : `reps = 3`, `work_dur = 15m`, `rest_dur = 5m`, `sst_low = 84`, `sst_high = 92`.
- **Cible physiologique** : Pôle Z2 Seiler bas/médian ($0.55 < \text{DFA }\alpha_1 \le 0.75$, endurance musculaire sans taxe glycolytique excessive).

```text
Warmup
- 15m ramp 50-72% 90rpm

Main set {reps}x
- Tempo/SweetSpot durabilite {work_dur} 84-92% 88-92rpm
- Recup active Z1 {rest_dur} 55-62% 85rpm

Cooldown
- 10m ramp 62-45% 85rpm
```

#### Archétype 3 — Seuil $SV_2$ Croisé (`Ride` / `VirtualRide` ou `Run`)
- **Paramètres défaut** : `reps = 4`, `work_dur = 8m`, `rest_dur = 4m`, `sv2_low_pct = 96`, `sv2_high_pct = 102`, `cadence_rpm = 90`.
- **Cible physiologique** : Point de bascule $SV_2$ ($\text{DFA }\alpha_1 \approx 0.45\text{–}0.55$, surveillance inflexion $R_f / V_T$ TymeWear).

```text
Warmup
- 15m ramp 50-75% 90rpm
- Deblocage court 1m 105% 95rpm
- Recup 4m 55% 85rpm

Main set {reps}x
- Seuil SV2 (cible a1 ~0.50) {work_dur} {sv2_low_pct}-{sv2_high_pct}% {cadence_rpm}rpm
- Contre-effort Z1 {rest_dur} 52-58% 85rpm

Cooldown
- 10m ramp 60-45% 85rpm
```

#### Archétype 4 — $\text{VO}_2\text{max}$ / Tabata (`Ride` / `VirtualRide`)
- **Paramètres défaut** : Mode A (Intermittent long `4x 4m @ 108-115%` / `3m @ 50%`) ou Mode B (Billat `30s/15s` ou Tabata `8x 20s/10s`, `vo2_pct = 115-130`).
- **Cible physiologique** : Pôle Z3 Seiler ($\text{DFA }\alpha_1 < 0.50$, sollicitation maximale du débit cardiaque et de $V_E$).

```text
Warmup
- 15m ramp 50-75% 92rpm
- 2m 95% 95rpm
- 3m 52% 85rpm

Main set 3x
- Bloc 30/15 VO2max (8 reps)
- 30s 115-125% 98rpm
- 15s 50% 85rpm

Main set
- Recup inter-bloc 5m 50% 85rpm

Cooldown
- 10m ramp 58-45% 85rpm
```
*(Note : pour Tabata pur `tabatapro-pwa`, remplacer le bloc `30s/15s` par `Main set 8x` avec `- 20s 130-150% 105rpm` et `- 10s 40% 80rpm` sur 2 à 3 séries espacées de `5m 50%`).*

#### Archétype 5 — Sprint Neuromusculaire (`Ride`)
- **Paramètres défaut** : `reps = 6`, `work_dur = 12s`, `rest_dur = 4m`.
- **Cible physiologique** : Puissance maximale alactique & recrutement unités motrices rapides (Z3 anaérobie, récupération complète obligatoire entre répétitions).

```text
Warmup
- 15m ramp 50-70% 90rpm
- 3x
- Acceleration 10s 120% 105rpm
- Recup 1m50s 55% 85rpm

Main set {reps}x
- Sprint maximal assis/danseuse {work_dur} 160-220% 110rpm
- Recup complete Z1 {rest_dur} 50% 85rpm

Cooldown
- 10m ramp 58-45% 85rpm
```

#### Archétype 6 — Sortie Longue & Protocole Nutritionnel (`Ride` / `Run`)
- **Paramètres défaut** : `main_min = 150` (`120–240`), `carbs_g_h = 85` (plage `80–90 g/h`), ratio **Maltodextrine : Fructose `1 : 0.8`** (ou `2 : 1` si `80 g/h`), matrice **végétarienne / pesco-végétarienne** stricte (zéro gélatine animale/collagène bovin, protéines post-effort à haute biodisponibilité : whey/caséine lacto-végétarienne, œufs, soja fermenté/tempeh ou poisson).
- **Cible physiologique** : Durabilité métabolique Z1/Z2 + entraînement de la vidange gastrique et des transporteurs SGLT1/GLUT5.

```text
Warmup
- 15m ramp 50-65% 88rpm

Main set
- Endurance longue (85 g/h Malto:Fructose 1:0.8, 600 ml/h + 500 mg Na+/h) {main_min}m 64-74% 90rpm

Main set 3x
- Rappel cadence/couple Z2 bas (minute 45/90/135) 5m 78-84% 85rpm
- Retour Z1 metabolique 10m 62-68% 90rpm

Cooldown
- 10m ramp 60-45% 85rpm
```

#### Archétype 7 — Force Excentrique kBox `WebStrength` (`WeightTraining`)
- **Paramètres défaut** : `kbox_inertia = 0.050` kg·m², `reps = 3`, `rir = 2`, `k_ecc = 1.25`.
- **Cible physiologique** : Tension mécanique élevée et surcharge excentrique contrôlée (déclenche le compteur de dégradation des disques Z `EccentricStrainIndex` et `PpgEffectiveTut`).

```text
Warmup
- Mobilite hanches/chevilles + activation McGill Big 3 (CORE_MCGILL_BIG3) 10m

Main set {reps}x
- KBOX_SQUAT_HARNESS ({kbox_inertia} kg.m2, RIR {rir}, tempo excentrique controle) 45s
- Recup complete 3m

Main set 3x
- KBOX_RDL ou KBOX_SPLIT_SQUAT (unilateral/chaine posterieure) 40s
- Recup 2m30s

Main set 3x
- KBOX_CALF_ECC (soleaire/tendon Achille controle, supprimer si WBLT_STOP) 45s
- Recup 2m

Cooldown
- Retour au calme respiratoire nasal 5m
```

#### Archétype 8 — Mobilité Cheville `WBLT` / Thoracique `Reset T6-T7` (`Workout`)
- **Paramètres défaut** : `protocol_mode = FULL (20m)` ou `EXPRESS (7.5m)` pour `reset-t6t7-pwa` + bloc `wblt-ankle-pwa`.
- **Cible physiologique** : Restauration dorsiflexion talocrurale (`WBLTG`/`WBLTD`), décompression costo-vertébrale T6–T7 et couplage diaphragmatique ZOA 90/90.

```text
Warmup
- Test WBLT a froid + eval raideur T6-T7 3m

Main set
- WBLT Isometrie soleaire 90 degres / antalgique 120 degres (4x 30s) 5m
- Reset T6-T7 Etape 1 Liberation antero-laterale sterno-costale (4s IN / 6s EX) 4m
- Reset T6-T7 Etape 2 Decompression Peanut Ball T6-T7 (5s IN / 6s EX) 4m
- Reset T6-T7 Etape 3 Piston diaphragmatique ZOA 90/90 (4s IN / 3s HOLD / 8s EX) 5m
- Reset T6-T7 Etape 4 Ouverture Anse de Seau (2x 6 reps/cote) 4m

Cooldown
- Reset T6-T7 Etape 5 Integration autonome (4s IN / 8s EX nasal) 3m
```

#### Archétype 9 — Récupération Parasympathique `WebRecovery` / `WebBreath` (`Workout`)
- **Paramètres défaut** : Cohérence vagale `4s IN / 8s EX`, optionnellement `KAATSU Cycle 2.0` jambes (`<= 8 cycles` 30s ON / 5s OFF) ou `IHHT` (arrêt strict $\text{SpO}_2 \le 80\text{–}85\,\%$).
- **Garde-fou strict** : **Interdiction de bain froid / immersion froide dans les 4h suivant une séance `WebStrength` (kBox)** (atténuation de la signalisation anabolique mTOR/hypertrophie).

```text
Warmup
- Mesure baseline FC ECG & SpO2 (>= 96%) 2m

Main set
- WebBreath Vagal Mobility (nasal pur, 4s IN / 0s HOLD / 8s EX) 10m
- WebRecovery KAATSU Cycle 2.0 jambes (Base SKU + 6 cycles 30s ON / 5s OFF) ou NSDR 10m

Cooldown
- Controle remplissage capillaire (< 2s) & retour calme 3m
```

#### Archétype 10 — Préparation Mentale `WebMental` (`Workout`)
- **Paramètres défaut** : Contexte JITAI (`pre_comp` 3m PETTLEP, `focus_lock` 2m Quiet Eye, `cns_decomp` 10m NSDR, `post_fail` 4m débriefing MAC).
- **Cible physiologique** : Régulation de l'activation autonome (`arousalTarget`), réduction de la charge préfrontale (`CogLoadUA`, `FrustrationTilt`) et prévention de la perte d'EV décisionnelle.

```text
Warmup
- Scan somatique & ancrage postural (relachement trapezes) 1m

Main set
- WebMental JITAI (PETTLEP imagerie 1:1 / NSDR decompression CNS / MAC defusion) 10m
- Plans Si-Alors & mot-cle d'execution (4s IN / 5s EX) 2m

Cooldown
- Verrouillage attentionnel Quiet Eye 2m
```

---

## 3. Matrice Déterministe d'Interférence 48h & Substitution Blessure / Fatigue

### 3.1 Inventaire des Variables d'Entrée (Intervals.icu)

- **Champs Matin (`J`, Wellness)** :
  - SNA / Sommeil : `hrv` (ms rMSSD, Z-score 28j `hrv_z_28d`), `restingHR` (bpm, delta vs moy. 28j `rhr_delta`), `sleepSecs` (secondes, converti en heures `sleep_h = sleepSecs / 3600`).
  - Neuromusculaire / SNC : `HandgripGauche` (kg), `HandgripDroit` (kg) $\rightarrow$ `hg_mean`, `hg_z_28d`, `hg_asym_pct = |G - D| / max(G, D) * 100`.
  - Cognitif / Cortex : `PvtMedian` (ms, `pvt_z_28d`), `PvtLapses` (nb $> 500\text{ ms}$), `StroopIES` (ms, `stroop_z_28d`), `CognitiveZ` (score Z composite).
  - Mécanique Cheville : `WBLTG` (cm), `WBLTD` (cm), `WBLTAsym` (cm), `RaideurCheville` (min à froid) + dérivés 7j (`wblt_min = min(WBLTG, WBLTD)`, `wblt_drop_7d = wblt_min - mean_7d(wblt_min)`).
- **Champs Soir (`J-1`, Wellness)** :
  - `EveningSrpe` (`/10`), `MuscularStress` (`/6`), `PhysicalCap` (`/6`), `CogLoadUA` (`UA`, $0\text{–}160$), `FrustrationTilt` (`/10`), `OverallStress` (`/6`), `FuelingRecov` (`/3`), `SleepHygiene` (`bool`, `0` ou `1`).
- **Champs Activités 48h (`WeightTraining` / kBox)** :
  - `EccentricStrainIndex` (`AU`), `PpgEffectiveTut` (`s` de temps sous tension effectif).

> **Règle Null-Safe** : tout champ manquant (`null` / `None`) ne déclenche jamais une condition d'alerte à lui seul ; seules les règles dont les opérandes requis sont non-nuls sont évaluées.

---

### 3.2 Équations & Seuils d'Arbitrage Déterministes

#### (A) Verrou Anti-Interférence 36–48h Post-kBox Excentrique
Soit l'ensemble des séances `WeightTraining` des dernières 96h avec indice d'ancienneté $\Delta t_i$ (en heures) et constante de décroissance périphérique $\tau = 48.0\text{ h}$ :
$$\text{ResidualStrain} = \sum_{i} \text{EccentricStrainIndex}_i \cdot \exp\left(-\frac{\Delta t_i}{48.0}\right)$$

| État du Verrou (`sv2_vo2max_gate`) | Condition Déterministe Exacte | Action Planificateur `WebPlanner` |
| :--- | :--- | :--- |
| **`LOCKED_Z1_Z2_ONLY`** (Rouge) | `ResidualStrain > 120.0 AU` **OU** (`hours_since_latest < 36.0` **ET** `EccentricStrainIndex_latest > 150.0 AU`) **OU** (`hours_since_latest < 48.0` **ET** `PpgEffectiveTut >= 360 s` **ET** `MuscularStress_{J-1} >= 5` **ET** `PhysicalCap_{J-1} <= 1`) | **Blocage strict de tout travail $> SV_1$** ($SV_2$, $\text{VO}_2\text{max}$, Tabata, Sprints et Course à pied à impact). Seul **Archétype 1 (Z1 Seiler $\le 72\,\%$ FTP)** ou **Archétype 9 (`WebRecovery`)** autorisé. Interdire tout bain froid si $\Delta t_{\text{latest}} < 4.0\text{ h}$. |
| **`CAUTION_TEMPO_MAX`** (Orange) | `65.0 < ResidualStrain <= 120.0 AU` **OU** (`hours_since_latest < 36.0` **ET** `PpgEffectiveTut >= 240 s`) | Autoriser max **Archétype 2 (Tempo/SweetSpot $\le 92\,\%$ FTP)**. Interdire Sprints (Archétype 5), $\text{VO}_2\text{max}$ (Archétype 4) et pliométrie. |
| **`OPEN`** (Vert) | `ResidualStrain <= 65.0 AU` **ET** (`hours_since_latest >= 36.0` ou `EccentricStrainIndex_latest <= 150.0`) | Aucune restriction périphérique excentrique ; toutes zones $SV_2$ / $\text{VO}_2\text{max}$ ouvertes (sous réserve des règles B, C, D). |

---

#### (B) Substitution Course $\rightarrow$ Vélo + `wblt-ankle-pwa` (Mécanique Cheville)
La contrainte tendino-articulaire est **isolée de la charge cognitive** (elle n'annule pas `WebMental` ni le travail cognitif).

| Niveau | Condition Déterministe Exacte | Action Planificateur `WebPlanner` |
| :--- | :--- | :--- |
| **`ANKLE_WBLT_STOP`** (Critique) | `wblt_drop_7d < -1.0 cm` **OU** `RaideurCheville > 15 min` **OU** `wblt_min < 10.0 cm` *(ou flag douleur Achille actif)* | **Substitution obligatoire `Run` / pliométrie / `KBOX_CALF_ECC` $\rightarrow$ Vélo souple Z1 (`Ride`, cadence $\ge 90\text{ rpm}$, assis, faible couple)** + injection obligatoire **Archétype 8 (`wblt-ankle-pwa` : isométrie lourde soléaire genou $90^\circ$, 10–14j)**. |
| **`ANKLE_WBLT_WARNING`** (Vigilance) | `-1.0 <= wblt_drop_7d <= -0.6 cm` **OU** `WBLTAsym >= 0.5 cm` **OU** `5 <= RaideurCheville <= 15 min` **OU** `10.0 <= wblt_min < 11.0 cm` | Remplacer `Run` intensif / Pogo Hops / kBox dynamique par **Vélo fluide (88–95 rpm, éviter fort couple)** + **`wblt-ankle-pwa` (isométrie courte antalgique 4–5 × 6 s, genoux 120–130°)**. |
| **`ANKLE_CLEAR`** | Toutes valeurs hors seuils ci-dessus | `Run`, `Walk` et `KBOX_CALF_ECC` autorisés. |

---

#### (C) Ajout Soirée `WebBreath` / `WebRecovery` (SNA, Sommeil & Métabolique)
Évalué chaque matin (`J`) sur croisement `J` + `J-1` et réévalué en fin de journée :

| Déclencheur (`Code`) | Condition Déterministe Exacte | Action Planificateur `WebPlanner` |
| :--- | :--- | :--- |
| **`SNC_SNA_CRITICAL`** (Priorité 1) | `hrv_z_28d <= -1.5` **OU** `rhr_delta >= +5.0 bpm` **OU** `hg_z_28d <= -1.5` **OU** `hg_asym_pct >= 12.0 %` **OU** `sleepSecs < 21600` (`< 6.0 h`) **OU** (`MuscularStress_{J-1} >= 5` **ET** `PhysicalCap_{J-1} <= 1`) | **Annuler tout travail $> SV_1$** (forcer Archétype 1 court $\le 45\text{ min}$ ou repos). Planifier obligatoirement le soir **Archétype 9 (`WebBreath` Vagal 10m `4s IN / 8s EX` + `WebRecovery` NSDR / KAATSU Cycle léger)**. |
| **`AUTONOMIC_DRIFT_WARN`** (Priorité 2) | `(-1.5 < hrv_z_28d <= -0.5)` **OU** `(+2.0 < rhr_delta < +5.0 bpm)` **OU** `(21600 <= sleepSecs < 25200)` (`6.0–7.0 h`) **OU** (`SleepHygiene_{J-1} == 0` **ET** `hrv_z_28d < -0.5`) **OU** `OverallStress_{J-1} >= 4` | Conserver la séance si Z1/Z2, sinon plafonner à Tempo (Archétype 2). Ajouter en soirée **Archétype 9 (`WebBreath` cohérence vagale 10 min)** avant coucher. |
| **`GLYCOGEN_INTERNAL_COST`** (Métabolique) | (`FuelingRecov_{J-1} <= 1` **ET** `PhysicalCap_{J-1} <= 2`) **OU** (`EveningSrpe_{J-1} / max(TSS_{J-1}, 1) > 1.25 * mean_28d(sRPE/TSS)`) | **Interdire SV2 / $\text{VO}_2\text{max}$ à jeun**. Injecter consigne recharge glycogène (`8–10 g/kg/j`, matrice végétarienne/pesco-végétarienne) + **Archétype 6** si sortie $\ge 90\text{ min}$. |

---

#### (D) Insertion Créneau `WebMental` ou `Reset T6-T7`
1. **Déclenchement `WebMental` (Archétype 10 — Saturation Corticale / Pré-séance)** :
   - **`CORTICAL_SATURATION` (`cns_decomp` NSDR 10 min + `post_fail` MAC)** si **au moins 1 condition** est vraie :
     - `pvt_z_28d >= +1.2` **OU** `PvtLapses >= 2`
     - `stroop_z_28d >= +1.2` **OU** `CognitiveZ <= -1.0`
     - `CogLoadUA_{J-1} >= 30.0 UA` **OU** `FrustrationTilt_{J-1} >= 6`
     - (`SleepHygiene_{J-1} == 0` **ET** `hrv_z_28d < -0.5`)
     - *Action* : bloquer sessions cognitives complexes / Expresso à haute variance ; insérer créneau **Archétype 10 (`cns_decomp` 10m)**.
   - **Pré-séance clé (`pre_comp` PETTLEP 3m ou `focus_lock` Quiet Eye 2m)** : insérer automatiquement 15 min avant tout **Archétype 3 ($SV_2$)**, **Archétype 4 ($\text{VO}_2\text{max}$)**, **Archétype 5 (Sprint)** ou **Archétype 7 (`WebStrength`)** si `CORTICAL_SATURATION` est inactif.

2. **Déclenchement `Reset T6-T7` (Archétype 8 — Décompression Thoracique & Diaphragmatique)** :
   - **Mode `FULL` (20 min, 5 étapes)** : après toute sortie vélo `Ride` / `VirtualRide` $\ge 120\text{ min}$ **OU** si ratio ventilatoire TymeWear $R_f / V_T$ dérive $> +15\,\%$ en Z1/Z2 (respiration haute/thoracique compensatoire) **OU** `OverallStress_{J-1} >= 4`.
   - **Mode `EXPRESS` (7.5 min, 2 étapes `expressSide` + `express9090`)** : systématique en récupération immédiate post-`Ride` de $60\text{–}119\text{ min}$ (décompression flanc gauche & anneau costal après posture aéro/cintre).

---

### 3.3 Ordre de Priorité d'Arbitrage (Résolution de Conflits)
À chaque recalcul matinal (ou post-activité), `WebPlanner` applique la cascade stricte suivante (du plus contraignant au moins contraignant) :
1. **`SNC_SNA_CRITICAL`** (Règle C1) $\rightarrow$ Force Z1 court ou repos + `WebBreath` / `WebRecovery`.
2. **`ANKLE_WBLT_STOP`** (Règle B1) $\rightarrow$ Supprime `Run` / pliométrie / `KBOX_CALF_ECC` $\rightarrow$ Vélo souple + `wblt-ankle-pwa`.
3. **`LOCKED_Z1_Z2_ONLY`** (Règle A1) $\rightarrow$ Plafonne tout cardio à $SV_1$ (Z1 Seiler).
4. **`GLYCOGEN_INTERNAL_COST`** (Règle C3) $\rightarrow$ Bloque $SV_2$ / $\text{VO}_2\text{max}$ tant que recharge glucidique non validée.
5. **`CORTICAL_SATURATION`** (Règle D1) $\rightarrow$ Injecte `WebMental` (`cns_decomp`) + restreint charge cognitive.
6. **`CAUTION_TEMPO_MAX` / `ANKLE_WBLT_WARNING` / `AUTONOMIC_DRIFT_WARN`** $\rightarrow$ Plafonne à Tempo/SweetSpot + ajouts `wblt-ankle-pwa` / `WebBreath` / `Reset T6-T7`.
7. **`OPEN`** $\rightarrow$ Plan nominal autorisé avec amorçage `WebMental` (`pre_comp`) avant séances clés et `Reset T6-T7` post-vélo.
