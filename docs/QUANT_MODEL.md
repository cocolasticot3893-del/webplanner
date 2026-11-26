# Modèle Mathématique Multi-Horizons & Solveur d'Allocation (`webplanner`)

Spécification mathématique déterministe complète, sans dépendance externe côté JavaScript (ES6+ / `Math`) et directement vectorisable côté Python (`NumPy` / `DuckDB` SQL). Compatible avec les schémas Intervals.icu et les briques de l'écosystème local (`bilan-soir`, `neuro-readiness`, `webstrength`, `webrecovery`, `webbreath`, `wblt-ankle-pwa`).

---

## Conventions Globales & Compatibilité d'Exécution

- **Opérateur de bornage** : $\operatorname{clip}(x, a, b) = \min(\max(x, a), b)$.
- **Absence de valeur** : toute entrée `null`, `undefined` ou `NaN` est traitée comme manquante ($m_i = 0$). Aucune valeur manquante n'est imputée par `0` (ce qui biaiserait HRV, PVT ou sommeil).
- **Horloge & causalité** : à l'instant d'évaluation matinal du jour $t$ ($J_0$), les métriques matinales datent de $t$, les métriques vespérales (`SleepHygiene`, `CogLoadUA`, `OverallStress`, `MuscularStress`, `PhysicalCap`, `FuelingRecov`) datent de la veille $t - 1$, et la fenêtre de référence historique $W_t$ s'étend exclusivement sur $[t - L, t - 1]$ (strictement causale, sans fuite du jour $t$).
- **Zéro aléa** : aucun tirage pseudo-aléatoire (`Math.random()`) ; tous les bris d'égalité (*tie-breakers*) sont strictement déterministes.

---

## 1. Z-Scores Robustes & Score de Readiness Multidimensionnel $R_t \in [0, 100]$

### 1.1. Normalisation Robuste par Médiane et MAD

Soit $x$ une série temporelle journalière et $L \in [28, 60]$ la profondeur de la fenêtre glissante causale (défaut : $L = 42$ jours, aligné sur $\tau_{\text{CTL}}$).

1. **Extraction causale** :
   $$W_t(x) = \left\{ x_{t-k} \;\middle|\; k \in \{1, \dots, L\},\; x_{t-k} \notin \{\text{null}, \text{NaN}\} \right\}, \qquad n = |W_t(x)|$$

2. **Estimateurs empiriques robustes** (si $n \ge 1$) :
   $$\tilde{\mu}_t = \operatorname{median}(W_t(x)), \qquad \text{MAD}_t = \operatorname{median}\!\left(\left\{ |v - \tilde{\mu}_t| : v \in W_t(x) \right\}\right)$$
   $$\hat{\sigma}_t = 1.4826 \cdot \text{MAD}_t$$
   *(Le facteur $1.4826 = 1/\Phi^{-1}(0.75)$ assure la consistance asymptotique avec l'écart-type gaussien).*

3. **Repli continu sur priors physiologiques (historique court ou capteur figé)** :
   Pour éviter l'instabilité sur historique court ($n < n_{\min}$, avec $n_{\min} = 7$) et la division par zéro quand $\text{MAD}_t = 0$ (fréquent sur variables discrètes ou capteurs constants sur $>50\%$ de la fenêtre), on applique un mélange linéaire déterministe avec les priors $(\mu_0, \sigma_0)$ et un plancher d'échelle $\sigma_{\text{floor}} > 0$ :
   $$\alpha_n = \operatorname{clip}\!\left(\frac{n}{n_{\min}},\; 0,\; 1\right)$$
   $$\mu_{\text{eff}, t} = \begin{cases} \mu_0 & \text{si } n = 0 \\ \alpha_n \tilde{\mu}_t + (1 - \alpha_n)\mu_0 & \text{si } n \ge 1 \end{cases}$$
   $$\sigma_{\text{eff}, t} = \begin{cases} \sigma_0 & \text{si } n = 0 \\ \max\!\left(\alpha_n \hat{\sigma}_t + (1 - \alpha_n)\sigma_0,\; \sigma_{\text{floor}}\right) & \text{si } n \ge 1 \end{cases}$$

4. **Z-score orienté et borné $[-3, +3]$** :
   $$z_t(x) = \operatorname{clip}\!\left(s_x \cdot \frac{x_t - \mu_{\text{eff}, t}}{\sigma_{\text{eff}, t}},\; -3.0,\; +3.0\right)$$
   où $s_x = +1$ si une augmentation est physiologiquement favorable, et $s_x = -1$ si une augmentation traduit une contrainte ou une fatigue.

---

### 1.2. Fonction de Transfert Calibrée $\phi : [-3, +3] \to [0, 100]$

**Justification mathématique critique** : une projection linéaire naïve $\psi(z) = 50 + \frac{50}{3}z$ associerait à un athlète parfaitement à sa médiane basale ($z = 0$) un score de $50/100$, soit exactement la frontière inférieure d'alerte ($50 \le R_t < 70$), rendant le régime nominal ($R_t \ge 70$) inaccessible sans sur-performance biologique permanente.

On calibre donc une fonction affine par morceaux continue, strictement croissante et bijective sur $[-3, +3] \to [0, 100]$, ancrée exactement sur les seuils de décision J0 :
- $z = 0.00$ (médiane historique) $\mapsto 75.0$ (régime Nominal $\ge 70$)
- $z = -0.30$ (fluctuation basale courante) $\mapsto 70.0$ (seuil bas du Nominal)
- $z = -1.50$ (dégradation marquée) $\mapsto 50.0$ (frontière Bascule Z1/$SV_1$)
- $z = -1.95$ ($\approx -2\sigma$, alerte clinique) $\mapsto 35.0$ (frontière Off cardio)
- $z = -3.00 \mapsto 0.0$ et $z = +3.00 \mapsto 100.0$.

$$\phi(z) = \operatorname{clip}\!\left(\begin{cases}
75 + \dfrac{25}{3}\, z & \text{si } z \ge 0 \\[6pt]
75 + \dfrac{25}{1.5}\, z & \text{si } -1.5 \le z < 0 \\[6pt]
50 + \dfrac{50}{1.5}\, (z + 1.5) & \text{si } z < -1.5
\end{cases},\; 0,\; 100\right)$$

---

### 1.3. Opérateur d'Agrégation & Renormalisation Dynamique des Poids

Pour un domaine $d$ composé de métriques $i \in I_d$ de poids nominaux $w_i > 0$ ($\sum_{i \in I_d} w_i = 1$), de scores élémentaires $u_i \in [0, 100] \cup \{\text{null}\}$ et d'indicateurs de disponibilité $m_i = \mathbb{I}(u_i \notin \{\text{null}, \text{NaN}\})$ :

$$W_{\text{avail}, d} = \sum_{i \in I_d} m_i w_i, \qquad S_d = \begin{cases}
\dfrac{\sum_{i \in I_d} m_i w_i u_i}{W_{\text{avail}, d}} & \text{si } W_{\text{avail}, d} > 0 \\[8pt]
\text{null} & \text{si } W_{\text{avail}, d} = 0
\end{cases}$$

**Couverture globale et agrégation des 4 domaines** ($\Omega_{\text{auto}} = 0.30$, $\Omega_{\text{snc}} = 0.25$, $\Omega_{\text{musc}} = 0.25$, $\Omega_{\text{meta}} = 0.20$) :

$$\text{conf}_t = \sum_{d \in \{\text{auto, snc, musc, meta}\}} \mathbb{I}(S_d \neq \text{null}) \cdot \Omega_d \in [0, 1]$$

$$R_t = \begin{cases}
\text{null} \quad (\text{mode } \texttt{INSUFFICIENT\_DATA}) & \text{si } \text{conf}_t = 0 \\[6pt]
\operatorname{clip}\!\left(\dfrac{\sum_{d} \mathbb{I}(S_d \neq \text{null}) \cdot \Omega_d \cdot S_d}{\text{conf}_t},\; 0,\; 100\right) & \text{si } \text{conf}_t > 0
\end{cases}$$

**Garde-fou de faible couverture** : si $0 < \text{conf}_t < 0.40$, le score $R_t$ reste calculé mais la décision J0 est plafonnée au palier `AMBER_ADJUST` (interdiction de surclassement à l'aveugle).

---

### 1.4. Spécification Exacte des 4 Sous-Scores $[0, 100]$

#### Table des Priors Physiologiques & Paramètres par Capteur

| Domaine | Champ Intervals.icu | Sens $s_x$ | Prior $\mu_0$ | Prior $\sigma_0$ | Plancher $\sigma_{\text{floor}}$ | Poids intra-domaine | Règle spécifique / Garde-fou |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :--- |
| $S_{\text{auto}}$ | `hrv` (RMSSD, ms) | $+1$ | $65.0$ | $12.0$ | $3.0$ | $0.40$ | $u_{\text{hrv}} = \phi(z_t(\text{hrv}))$ |
| $S_{\text{auto}}$ | `restingHR` (bpm) | $-1$ | $50.0$ | $3.0$ | $1.0$ | $0.25$ | $u_{\text{rhr}} = \phi(z_t(\text{restingHR}))$ |
| $S_{\text{auto}}$ | `sleepSecs` (s) | $+1$ | $27000$ ($7.5\text{h}$) | $2700$ ($45\text{m}$) | $900$ | $0.25$ | Si $< 18000\text{s}$ ($5\text{h}$) $\implies u_{\text{sleep}} \le 30$ |
| $S_{\text{auto}}$ | `SleepHygiene` (veille, bool) | $+1$ | — | — | — | $0.10$ | Direct : $1 \mapsto 85$, $0 \mapsto 35$ |
| $S_{\text{snc}}$ | `CognitiveZ` ($z$) | $+1$ | $0.0$ | $1.0$ | $1.0$ | $0.20$ | Déjà centré : $\phi(\operatorname{clip}(\text{CognitiveZ}_t, -3, 3))$ |
| $S_{\text{snc}}$ | `PvtMedian` (ms) | $-1$ | $235.0$ | $18.0$ | $5.0$ | $0.15$ | $u_{\text{pvt}} = \phi(z_t(\text{PvtMedian}))$ |
| $S_{\text{snc}}$ | `PvtLapses` (nb) | $-1$ | $1.0$ | $1.5$ | $0.5$ | $0.10$ | Si $\ge 5$ lapses $\implies u_{\text{lapses}} \le 25$ |
| $S_{\text{snc}}$ | `StroopIES` (ms) | $-1$ | $750.0$ | $60.0$ | $15.0$ | $0.15$ | $u_{\text{stroop}} = \phi(z_t(\text{StroopIES}))$ |
| $S_{\text{snc}}$ | `HandgripGauche/Droit` (kg) | $+1$ | $48.0$ | $3.0$ | $1.0$ | $0.15$ | Moyenne bilatérale ou repli unilatéral |
| $S_{\text{snc}}$ | `CogLoadUA` (veille, UA) | $-1$ | $25.0$ | $12.0$ | $4.0$ | $0.125$ | $u_{\text{cogload}} = \phi(z_t(\text{CogLoadUA}_{t-1}))$ |
| $S_{\text{snc}}$ | `OverallStress` (veille, $/6$) | $-1$ | $2.0$ | $1.2$ | $0.5$ | $0.125$ | Hybride $0.5 u_{\text{abs}} + 0.5 \phi(z)$ (anti-dérive) |
| $S_{\text{musc}}$ | `EccentricStrainIndex` (AU) | $-1$ | — | — | — | $0.40$ | Décroissance $\tau = 36\text{ h}$, $u_{\text{ecc}} \in [0, 80]$ |
| $S_{\text{musc}}$ | `MuscularStress` (veille, $/6$) | $-1$ | $2.0$ | $1.2$ | $0.5$ | $0.30$ | Hybride $0.5 u_{\text{abs}} + 0.5 \phi(z)$ |
| $S_{\text{musc}}$ | `PhysicalCap` (veille, $/6$) | $+1$ | $4.0$ | $1.2$ | $0.5$ | $0.30$ | Hybride $0.5 u_{\text{abs}} + 0.5 \phi(z)$ |
| $S_{\text{musc}}$ | `WBLTAsym` (cm) & `RaideurCheville` (min) | $-1$ | — | — | — | Pénalité $\Pi_{\text{art}}$ | Soustractive $[0, 30]$ pts si seuils dépassés |
| $S_{\text{meta}}$ | `FuelingRecov` (veille, $/3$) | $+1$ | — | — | — | $0.50$ | Direct : $\operatorname{clip}(25 \cdot x + 25, 0, 100)$ |
| $S_{\text{meta}}$ | Ratio $\text{TSB}_t / \max(\text{CTL}_t, 20)$ | $+1$ | — | — | — | $0.50$ | Direct : $\operatorname{clip}(77.5 + 75.0 \cdot r_{\text{TSB}}, 0, 100)$ |

#### Détail des Formules par Sous-Score

1. **$S_{\text{auto}}$ (Système Autonome & Sommeil, $\Omega_{\text{auto}} = 0.30$)** :
   - $u_{\text{hrv}} = \phi(z_t(\text{hrv}))$, $u_{\text{rhr}} = \phi(z_t(\text{restingHR}))$.
   - $u_{\text{sleep}} = \min\!\left(\phi(z_t(\text{sleepSecs})),\; \text{sleepSecs}_t < 18000 \text{ ? } 30 : 100\right)$.
   - $u_{\text{hyg}} = 85$ si $\text{SleepHygiene}_{t-1} = 1$, $35$ si $0$, `null` si absent.
   - $S_{\text{auto}} = \operatorname{renorm}\big((u_{\text{hrv}}, 0.40), (u_{\text{rhr}}, 0.25), (u_{\text{sleep}}, 0.25), (u_{\text{hyg}}, 0.10)\big)$.

2. **$S_{\text{snc}}$ (Système Nerveux Central & Charge Cognitive, $\Omega_{\text{snc}} = 0.25$)** :
   - Moyenne de préhension (gestion unilatérale si un capteur manque) :
     $$\text{hg}_t = \begin{cases}
     \frac{1}{2}(\text{HandgripGauche}_t + \text{HandgripDroit}_t) & \text{si les deux valides} \\
     \text{HandgripGauche}_t \text{ ou } \text{HandgripDroit}_t & \text{si un seul valide} \\
     \text{null} & \text{sinon}
     \end{cases}$$
   - `OverallStress` veille (formule hybride empêchant qu'un stress chronique à $5/6$ paraisse "normal" via MAD) :
     $$u_{\text{stress, abs}} = \operatorname{clip}\!\left(100 - 14 \cdot \text{OverallStress}_{t-1},\; 0,\; 100\right)$$
     $$u_{\text{stress}} = \begin{cases}
     0.5\, u_{\text{stress, abs}} + 0.5\, \phi(z_t(\text{OverallStress}_{t-1})) & \text{si } n(\text{OverallStress}) \ge 7 \\
     u_{\text{stress, abs}} & \text{sinon}
     \end{cases}$$
   - `CognitiveZ` : $u_{\text{cogZ}} = \phi(\operatorname{clip}(\text{CognitiveZ}_t, -3, +3))$ (note : comme `CognitiveZ` agrège déjà vitesse PVT et Stroop IES dans `neuro-readiness`, le maintien de poids $0.20$ pour `CognitiveZ` et $0.40$ au total pour `PvtMedian`/`PvtLapses`/`StroopIES` évite de sur-pondérer le test neuro-cognitif vis-à-vis du `Handgrip` [$0.15$] et de la charge/stress veille [$0.25$]).
   - $S_{\text{snc}} = \operatorname{renorm}\big((u_{\text{cogZ}}, 0.20), (u_{\text{pvt}}, 0.15), (u_{\text{lapses}}, 0.10), (u_{\text{stroop}}, 0.15), (u_{\text{hg}}, 0.15), (u_{\text{cogload}}, 0.125), (u_{\text{stress}}, 0.125)\big)$.

3. **$S_{\text{musc}}$ (Musculaire Périphérique & Articulaire, $\Omega_{\text{musc}} = 0.25$)** :
   - **Strain excentrique résiduel ($\tau_{\text{ecc}} = 36\text{ h}$)** sur les activités `WeightTraining` / kBox $\mathcal{K}_t$ des $7$ derniers jours ($\Delta h_k = (t_{\text{eval}} - t_k) / 3600 \ge 0$) :
     $$E_{\text{res}}(t) = \sum_{k \in \mathcal{K}_t} \text{EccentricStrainIndex}_k \cdot \exp\!\left(-\frac{\Delta h_k}{36.0}\right)$$
     $$u_{\text{ecc}} = \operatorname{clip}\!\left(80.0 - \frac{E_{\text{res}}(t)}{120.0} \cdot 55.0,\; 0,\; 80.0\right)$$
     *(Ancre à $80.0$ au repos $E_{\text{res}} = 0$ afin d'éviter toute sur-évaluation artificielle de $R_t$ lorsque les scores subjectifs vespéraux sont manquants ; atteint $25.0$ au seuil critique $E_{\text{res}} = 120\text{ AU}$).*
   - **`MuscularStress` veille** ($/6$, hybride anti-dérive) :
     $$u_{\text{musc, abs}} = \operatorname{clip}\!\left(100 - 15 \cdot \text{MuscularStress}_{t-1},\; 0,\; 100\right), \quad u_{\text{musc}} = 0.5\,u_{\text{musc, abs}} + 0.5\,\phi(z_t(\text{MuscularStress}_{t-1}))\text{ (si } n \ge 7\text{)}$$
   - **`PhysicalCap` veille** ($/6$, hybride anti-dérive) :
     $$u_{\text{pcap, abs}} = \operatorname{clip}\!\left(15 \cdot \text{PhysicalCap}_{t-1} + 10,\; 0,\; 100\right), \quad u_{\text{pcap}} = 0.5\,u_{\text{pcap, abs}} + 0.5\,\phi(z_t(\text{PhysicalCap}_{t-1}))\text{ (si } n \ge 7\text{)}$$
   - **Pénalité articulaire bornée $\Pi_{\text{art}, t} \in [0, 30]$** (nulle si les capteurs sont absents ou dans la norme clinique) :
     $$p_{\text{asym}} = \begin{cases} 0 & \text{si } \text{WBLTAsym}_t \text{ null ou } \le 1.0\text{ cm} \\ 12.0 \cdot \operatorname{clip}\!\left(\dfrac{\text{WBLTAsym}_t - 1.0}{2.0},\; 0,\; 1.5\right) & \text{sinon (max } 18.0\text{)} \end{cases}$$
     $$p_{\text{stiff}} = \begin{cases} 0 & \text{si } \text{RaideurCheville}_t \text{ null ou } \le 10.0\text{ min} \\ 15.0 \cdot \operatorname{clip}\!\left(\dfrac{\text{RaideurCheville}_t - 10.0}{25.0},\; 0,\; 1.5\right) & \text{sinon (max } 22.5\text{)} \end{cases}$$
     $$\Pi_{\text{art}, t} = \min\!\left(30.0,\; p_{\text{asym}} + p_{\text{stiff}}\right)$$
     $$S_{\text{musc}} = \operatorname{clip}\!\left(\operatorname{renorm}\big((u_{\text{ecc}}, 0.40), (u_{\text{musc}}, 0.30), (u_{\text{pcap}}, 0.30)\big) - \Pi_{\text{art}, t},\; 0,\; 100\right)$$

4. **$S_{\text{meta}}$ (Métabolique & Balance de Charge, $\Omega_{\text{meta}} = 0.20$)** :
   - $u_{\text{fuel}} = \operatorname{clip}(25 \cdot \text{FuelingRecov}_{t-1} + 25,\; 0,\; 100)$ ($0 \mapsto 25$, $1 \mapsto 50$, $2 \mapsto 75$, $3 \mapsto 100$).
   - Ratio TSB normalisé (invariant d'échelle au-dessus du plancher $\text{CTL} = 20$) avec $\text{TSB}_{\text{matin}, t} = \text{CTL}_{t-1} - \text{ATL}_{t-1}$ :
     $$r_{\text{TSB}, t} = \frac{\text{TSB}_{\text{matin}, t}}{\max(\text{CTL}_{t-1},\; 20.0)}, \qquad u_{\text{tsb}} = \operatorname{clip}\!\left(77.5 + 75.0 \cdot r_{\text{TSB}, t},\; 0,\; 100\right)$$
   - $S_{\text{meta}} = \operatorname{renorm}\big((u_{\text{fuel}}, 0.50), (u_{\text{tsb}}, 0.50)\big)$.

---

### 1.5. Décision d'Autorégulation J0 à Seuils Déterministes

| Palier | Condition principale $R_t$ | Décision & Ajustement Séance J0 | Modificateur Volume / Intensité |
| :--- | :--- | :--- | :--- |
| **`GREEN_NOMINAL`** | $R_t \ge 70$ (et $\text{conf}_t \ge 0.40$, aucun $S_d < 45$) | **Nominal / Surclassement prudent** (ex. $+1$ répétition ou $+5\%$ durée $Z_2$ uniquement si $\min_d S_d \ge 60$) | Volume $\times [1.00, 1.05]$, Intensité $100\%$ |
| **`AMBER_ADJUST`** | $50 \le R_t < 70$ (ou $R_t \ge 70$ avec $\text{conf}_t < 0.40$ ou $S_d < 45$) | **Maintien / Ajustement volume $-15\%$** ; suppression du surclassement ; plafond $SV_2$ si $S_{\text{snc}} < 50$ | Volume $\times 0.85$, Intensité $\le SV_2$ si alerte SNC |
| **`ORANGE_Z1_SV1`** | $35 \le R_t < 50$ (ou veto local $S_{\text{auto}} < 35$ ou $S_{\text{snc}} < 35$) | **Bascule stricte Z1 / $\le SV_1$** : aucune intensité $> SV_1$, suppression kBox excentrique lourde | Volume $\times 0.65$, Intensité $\le SV_1$ |
| **`RED_OFF_RECOVERY`** | $R_t < 35$ | **Off cardio** ($\text{TSS}_{\text{cible}} = 0$) + brique `NOTE` obligatoire `webrecovery` / `webbreath` | Volume cardio $= 0$, Récupération active/vagal |

**Verrous de sécurité locaux (prioritaires sur $R_t$ global)** :
1. **Verrou kBox / Z-disk** : si $E_{\text{res}}(t) > 120\text{ AU}$ ou séance `WeightTraining` $< 36\text{ h}$ avec `EccentricStrainIndex > 150`, activer `GATE_MECH_NO_HIIT` $\implies$ toute séance cardiorespiratoire bas du corps est capée à $I \le SV_1$ (quel que soit $R_t$).
2. **Verrou articulaire cheville** : si $\text{WBLTAsym}_t \ge 2.5\text{ cm}$ ou $\text{RaideurCheville}_t \ge 30\text{ min}$, bloquer `Run` / pliométrie $\implies$ transfert sur `Ride` / `Swim` $\le SV_1$ + greffe `webrecovery:cheville`.
3. **Protocole `RED_OFF_RECOVERY`** : si $z_t(\text{hrv}) < -2.0$, prescrire `webrecovery:hrv_basse` **sans IHHT** (respiration + bolster + pressothérapie) et `webbreath:vagal_resonance_01hz` ; sinon `webrecovery:repos_actif` + `webbreath:diaphragm_360_croc_release`.
4. **Articulation avec `PHYSIO_RULES.md`** : les verrous de substitution déterministes (`LOCKED_Z1_Z2_ONLY`, `ANKLE_WBLT_STOP` à `RaideurCheville > 15 min` / `wblt_drop_7d < -1.0 cm`, `CORTICAL_SATURATION`, `GLYCOGEN_INTERNAL_COST`) ainsi que les briques complémentaires `reset-t6t7-pwa` (`FULL` / `EXPRESS`) et `WebMental` (`cns_decomp` / `pre_comp`) définies dans `docs/PHYSIO_RULES.md` s'appliquent en surcouche orthogonale sur la séance instanciée (avec note d'alignement : $S_{\text{musc}}$ utilise $\tau_{\text{ecc}} = 36\text{ h}$ pour le sous-score continu, tandis que le gate périphérique historique `strength_telemetry.py` / `PHYSIO_RULES.md` conserve $\tau = 48\text{ h}$ pour le compteur `ResidualStrain`).

#### Compatibilité DuckDB SQL (Calcul Vectorisé MAD + Z-Score sur 42j)

```sql
WITH base AS (
  SELECT
    date,
    hrv,
    MEDIAN(hrv) OVER w42 AS med_hrv,
    COUNT(hrv)  OVER w42 AS n_hrv
  FROM wellness_daily
  WINDOW w42 AS (ORDER BY date ROWS BETWEEN 42 PRECEDING AND 1 PRECEDING)
),
mad_calc AS (
  SELECT
    b.date,
    b.hrv,
    b.med_hrv,
    b.n_hrv,
    1.4826 * (
      SELECT MEDIAN(ABS(w.hrv - b.med_hrv))
      FROM wellness_daily w
      WHERE w.date BETWEEN b.date - INTERVAL '42 days' AND b.date - INTERVAL '1 day'
        AND w.hrv IS NOT NULL
    ) AS sigma_mad_hrv
  FROM base b
)
SELECT
  date,
  LEAST(3.0, GREATEST(-3.0,
    (hrv - (LEAST(1.0, n_hrv / 7.0) * COALESCE(med_hrv, 65.0) + (1.0 - LEAST(1.0, n_hrv / 7.0)) * 65.0))
    / GREATEST(3.0, LEAST(1.0, n_hrv / 7.0) * COALESCE(sigma_mad_hrv, 12.0) + (1.0 - LEAST(1.0, n_hrv / 7.0)) * 12.0)
  )) AS z_hrv
FROM mad_calc;
```

---

## 2. Modèle de Charge Multi-Horizons (Macro $\to$ Méso $\to$ Micro)

### 2.1. Équations Discrètes Exactes EWMA (`CTL`, `ATL`, `TSB`, `rampRate`)

Soit $L_t = \sum_{a \in \text{Acts}(t)} \text{TSS}_a$ la charge quotidienne totale ($L_t = 0$ si repos). Conformément à la convention exacte d'Intervals.icu ($\alpha_{\text{CTL}} = 1/\tau_{\text{CTL}}$, $\alpha_{\text{ATL}} = 1/\tau_{\text{ATL}}$ avec $\tau_{\text{CTL}} = 42\text{ j}$, $\tau_{\text{ATL}} = 7\text{ j}$) :

$$\text{CTL}_t = \frac{41}{42}\,\text{CTL}_{t-1} + \frac{1}{42}\,L_t, \qquad \text{ATL}_t = \frac{6}{7}\,\text{ATL}_{t-1} + \frac{1}{7}\,L_t$$

$$\text{TSB}_{\text{matin}, t} = \text{CTL}_{t-1} - \text{ATL}_{t-1}, \qquad \text{TSB}_{\text{soir}, t} = \text{CTL}_t - \text{ATL}_t$$

$$\text{rampRate}_t = \text{CTL}_t - \text{CTL}_{t-7}$$

#### Formule Fermée Exacte du Budget TSS Hebdomadaire pour un `rampRate` Cible

Sur 7 jours à charge moyenne $\bar{L}_w = \frac{1}{7}\text{TSS}_{\text{sem}, w}$, en posant $\gamma = 41/42$ :
$$\text{CTL}_{t_0+7} = \gamma^7 \text{CTL}_{t_0} + (1 - \gamma^7)\,\bar{L}_w \implies r_w = \text{CTL}_{t_0+7} - \text{CTL}_{t_0} = (1 - \gamma^7)\left(\bar{L}_w - \text{CTL}_{t_0}\right)$$

Avec $1 - (41/42)^7 \approx 0.15524614$, l'inversion exacte donne le budget hebdomadaire requis :
$$\text{TSS}_{\text{sem}, w}(r_w) = 7 \cdot \left(\text{CTL}_{t_0} + \frac{r_w}{1 - (41/42)^7}\right) \approx 7 \cdot \text{CTL}_{t_0} + 45.08969 \cdot r_w$$

*(Note : en variante continue $1 - e^{-1/\tau}$, $\gamma = e^{-1/42}$ donne $1 - \gamma^7 = 1 - e^{-1/6} \approx 0.153518$, soit un facteur $45.597$; le moteur utilise la constante discrète `41/42` pour coller à l'unité près aux valeurs affichées par Intervals.icu).*

---

### 2.2. Garde-Fous de Progression, Périodisation 3:1 / 2:1 & Décharge

1. **Plafond de sécurité du `rampRate` ($r_{\max}$) et ratio aigu/chronique** :
   $$r_{\max}(\text{CTL}_{t_0}) = \begin{cases}
   +7.0\text{ CTL/sem} & \text{si } \text{CTL}_{t_0} < 50 \\
   +6.0\text{ CTL/sem} & \text{si } 50 \le \text{CTL}_{t_0} < 80 \\
   +5.0\text{ CTL/sem} & \text{si } \text{CTL}_{t_0} \ge 80
   \end{cases}$$
   Contrainte dynamique complémentaire (ACWR EWMA) : toute semaine planifiée doit vérifier en projection journalière :
   $$\max_{d \in \{1..7\}} \frac{\text{ATL}_d}{\max(\text{CTL}_d, 20)} \le 1.35 \quad \text{et} \quad \min_{d \in \{1..7\}} \frac{\text{TSB}_d}{\max(\text{CTL}_d, 20)} \ge -0.35$$
   En cas de dépassement prévisionnel, le solveur réduit $r_w$ par pas de $-0.5\text{ CTL/sem}$ jusqu'à satisfaction.

2. **Périodisation en mésocycles 3:1 ou 2:1 et semaine de régénération** :
   - Soit $N_{\text{cycle}} \in \{4\text{ (schéma 3:1)},\; 3\text{ (schéma 2:1)}\}$ :
     - Sélection `2:1` automatique si âge $\ge 45\text{ ans}$, $\text{CTL} \ge 85$, ou moyenne glissante 14j de `CogLoadUA` $> 50\text{ UA}$.
   - Pour les semaines de charge ($k \not\equiv 0 \pmod{N_{\text{cycle}}}$) :
     $$r_w = \min\!\left(r_{\text{plan}},\; r_{\max}(\text{CTL}_{t_0})\right)$$
   - Pour la semaine de régénération ($k \equiv 0 \pmod{N_{\text{cycle}}}$) :
     $$\text{TSS}_{\text{deload}} = (1 - \delta_{\text{deload}}) \cdot \text{TSS}_{\text{peak\_bloc}}, \qquad \delta_{\text{deload}} \in [0.30,\; 0.40]\; (\text{défaut } 0.35)$$
     avec maintien d'un seul rappel bref d'intensité spécifique à volume réduit de $50\%$ et $\ge 2$ jours de charge minimale ou repos afin de restaurer $\text{TSB} \ge 0$ à l'issue de la semaine de décharge.

---

### 2.3. Affûtage Exponentiel Pré-Objectif A / B

- **Objectif A** : durée $D_{\text{taper}} \in [10, 14]\text{ j}$ (défaut $14\text{ j}$).
- **Objectif B** : mini-affûtage $D_{\text{taper}} \in [5, 7]\text{ j}$ (défaut $6\text{ j}$).
- **Objectif C** : $D_{\text{taper}} = 0\text{ j}$ (intégré comme séance clé de la semaine).

Soit $u \in \{0, 1, \dots, D_{\text{taper}} - 1\}$ le rang du jour dans l'affûtage ($u = 0$ au début de l'affûtage, $u = D_{\text{taper}} - 1$ à $J_{-1}$) et $L_{\text{base}} = \text{TSS}_{\text{peak\_bloc}} / 7$ la charge journalière moyenne de référence. Le facteur multiplicatif de **volume** suit une décroissance exponentielle bornée :

$$f_{\text{vol}}(u) = f_{\min} + (1 - f_{\min}) \cdot \exp\!\left(-\frac{u}{\tau_{\text{taper}}}\right)$$

Paramétrage calibré pour obtenir exactement $-40\%$ à $-55\%$ de réduction cumulée de volume sur $10\text{–}14\text{ j}$ :
- **Standard ($-42\%$ à $-45\%$, défaut)** : $f_{\min} = 0.35$, $\tau_{\text{taper}} = 0.32 \cdot D_{\text{taper}}$ (donne $-41.85\%$ sur $10\text{ j}$ et $-42.81\%$ sur $14\text{ j}$).
- **Agressif / Épreuve ultra ou récup lente ($-50\%$ à $-55\%$)** : $f_{\min} = 0.25$, $\tau_{\text{taper}} = 0.24 \cdot D_{\text{taper}}$ (donne $-53.6\%$ sur $14\text{ j}$).

**Loi de maintien d'intensité spécifique (Mujika & Padilla, 2003)** :
- Le volume total $D_u$ suit $f_{\text{vol}}(u)$, mais l'intensité cible des fractions clés reste à **100 %** de l'allure ou puissance spécifique (ex. $3\text{–}4 \times 2\text{'}$ à $100\%\text{ }SV_2\text{–}Z_3$ au lieu de $6 \times 4\text{'}$).
- Critère d'arrivée à $J_0$ (jour de course) : $\text{TSB}_{\text{matin}, J_0} \in [+10, +25]$ (ou ratio $r_{\text{TSB}} \in [+0.15, +0.35]$).

---

### 2.4. Traduction des 3 Types d'Objectifs en Trajectoire Hebdomadaire ($\text{TSS}_w$, $H_w$)

Conversion exacte entre $\text{TSS}_w$ et volume horaire $H_w$ via l'Facteur d'Intensité moyen hebdomadaire $\overline{\text{IF}}_w$ de la phase :

$$H_w = \frac{\text{TSS}_w}{100 \cdot \overline{\text{IF}}_w^2}, \qquad \overline{\text{IF}}_w \in \begin{cases}
[0.66, 0.70] & \text{Phase Base aérobie } (\approx 44\text{–}49\text{ TSS/h}) \\
[0.72, 0.76] & \text{Phase Build / Spécifique } (\approx 52\text{–}58\text{ TSS/h}) \\
[0.75, 0.80] & \text{Phase Taper } (\text{séances courtes + rappels}) \\
[0.62, 0.66] & \text{Régénération / Santé } (\approx 38\text{–}44\text{ TSS/h})
\end{cases}$$

Sous contrainte stricte de capacité disponible : $\text{TSS}_w \le 100 \cdot \overline{\text{IF}}_w^2 \cdot \left(\sum_{j=1}^7 \frac{D_j.\text{maxMinutes}}{60}\right)$.

| Type d'Objectif | Paramètres d'entrée | Construction de la Trajectoire Macro $\to$ Méso | Distribution 3 zones par défaut |
| :--- | :--- | :--- | :--- |
| **1. Événement daté (A / B / C)** | Date cible $T_A$, durée/exigence épreuve ($\text{TSS}_{\text{race}}$), $\text{CTL}_0$ | **Rétro-planification depuis $T_A$** : (1) Taper $10\text{–}14\text{ j}$ ; (2) Spécifique $2\text{–}4\text{ sem}$ ; (3) Build $4\text{–}8\text{ sem}$ ; (4) Base pour le reste. $\text{CTL}_{\text{peak}} = \min(\text{CTL}_{\text{cible}}, \text{CTL}_0 + \sum r_{\max, w} - \text{deloads})$. Conversion de chaque $\Delta \text{CTL}_w$ en $\text{TSS}_w$ via l'équation fermée du §2.1. | Base : Polarisé `80/5/15` ; Spécifique : Pyramidal `75/17/8` (ou spécifique épreuve) |
| **2. Cible physiologique ($SV_1 / SV_2 / \text{FTP} / \text{W/kg}$)** | Valeur actuelle, cible, horizon $N_{\text{sem}}$ | **Gap $SV_1$** : croissance volume $Z_1$ ($+5\text{–}8\%$/sem sur sortie longue), $r_w \in [+3.0, +5.0]$.<br>**Gap $SV_2$ / $\text{FTP}$** : cycles 3:1 / 2:1 avec progression temps cumulé $Z_2\text{–}Z_3$ ($30\text{'} \to 50\text{'} / \text{séance}$), $r_w \in [+4.0, +6.0]$.<br>**Gap $\text{W/kg}$** : si déficit pondéral actif ($\Delta m < 0$), plafond $r_w \le +4.0\text{ CTL/sem}$, suppression des blocs double-HIIT et priorité $S_{\text{meta}}$ (`FuelingRecov` $\ge 2$). | Gap $SV_1$ : Polarisé `80/5/15` (ou `85/5/10`) ; Gap $SV_2/\text{FTP}$ : Pyramidal `75/17/8` |
| **3. Volume / Santé** | Heures cibles $H^*$ (ou $\text{CTL}_{\text{maintien}}$) | Trajectoire asymptotique douce : $\text{TSS}_w = \min\!\left(100 \cdot \overline{\text{IF}}^2 \cdot H^*,\; \text{TSS}_{\text{sem}}(+2.5)\right)$. Écart-type journalier plafonné (max $35\%$ du volume sur une seule journée) et $1\text{–}2$ kBox préventives. | `85/10/5` ou `85/15/0` (Z1 dominant + touche neuromusculaire) |

---

## 3. Solveur Déterministe Glouton sous Contraintes (`allocateWeeklyPlan`)

### 3.1. Formalisation des Entrées & Gestion des Modes Zone (TIZ vs Session-Goal)

**Modèle 3 zones (Seiler)** : $Z_1 \le SV_1$, $Z_2 \in (SV_1, SV_2]$, $Z_3 > SV_2$.

- **Conversion analytique TIZ vs Seiler Session-Goal (SG)** :
  Chaque archétype de séance cardio $s$ possède un profil intrinsèque de temps réel passé dans chaque zone $\mathbf{q}_s = (q_{s,1}, q_{s,2}, q_{s,3})$ ($\sum_z q_{s,z} = 1$). Exemple : une séance `KEY_Z3` ($60\text{'}$ avec $4 \times 4\text{'}$ à $105\%\text{ PMA}$) génère $\mathbf{q}_{\text{Z3}} = (0.67, 0.06, 0.27)$ (40' échauffement/récup en $Z_1$, 4' transition $Z_2$, 16' effectives $Z_3$).
  - En mode **`TIZ`** (temps effectif dans les zones) : la cible en minutes par zone est $M_z^{\text{target}} = p_z \cdot D_{\text{cardio, target}}$, et chaque séance placée décrémente $M_z^{\text{rem}}$ de $q_{s,z} \cdot d_s$.
  - En mode **`SESSION_GOAL`** (Seiler) : sur $N_{\text{cardio}}$ séances estimées, le nombre de séances clés haute intensité est $K_{\text{high}} = \operatorname{round}((p_2 + p_3) \cdot N_{\text{cardio}})$, réparti entre $K_{Z_3}$ et $K_{Z_2}$ proportionnellement à $p_3 / (p_2 + p_3)$ et $p_2 / (p_2 + p_3)$ (typiquement $2$ clés/sem sur $5\text{–}7$ séances, ou $1\text{–}2$ clés en Polarisé `80/5/15` $\approx 80\%$ séances $Z_1$ et $20\%$ séances clés $Z_2/Z_3$).

**Entrées exactes de `allocateWeeklyPlan(input)`** :
1. `targets` : `{ tssTarget, durationMinTarget, zoneMode: "TIZ" | "SESSION_GOAL", zoneRatio: [p1, p2, p3], kboxCount: 0|1|2, minRestDays: 1 }`.
2. `days` : tableau ordonné $D_0 \dots D_6$ (Lundi..Dimanche), chacun avec `{ dayIndex, dateISO, maxMinutes, allowedSports, availableEquipment, cognitiveLoadExpected: 0..100, startHourDefault }`.
3. `lockedEvents` : événements déjà fixés dans Intervals.icu (`{ id, dayIndex, startHour, durationMin, tss, sport, intensityTier: 0|1|2|3, isEccentricKbox, eccentricStrainEst, locked: true }`).
4. `priorContext` : dernières séances de $D_{-3} \dots D_{-1}$ (pour préserver les espacements Dimanche $\to$ Lundi) + `residualEccentricStrain0`, `ctl0`, `readiness0`.

---

### 3.2. Contraintes Dures (Hard Constraints)

Un placement $(s, j, h_{\text{start}})$ est admissible si et seulement si toutes les conditions suivantes sont vérifiées :

1. **Capacité temporelle** : $\text{usedMinutes}_j + d_s \le D_j.\text{maxMinutes}$.
2. **Sport & Matériel** : $s.\text{sport} \in D_j.\text{allowedSports}$ et $s.\text{requiredEquipment} \subseteq D_j.\text{availableEquipment}$.
3. **Espacement Haute Intensité ($I > SV_1$, tiers $2$ et $3$)** :
   $$\forall e \in \mathcal{E}_{\text{keys}} \cup \mathcal{E}_{\text{prior\_keys}} : \quad |t(s) - t(e)| \ge 48\text{ h}$$
   *(où $t(e) = 24 \cdot e.\text{dayIndex} + e.\text{startHour}$ en heures continues depuis Lundi 00h00).*
4. **Espacement Renforcement Excentrique kBox $\leftrightarrow$ Séance Clé $> SV_2$ (tier $3$)** :
   $$\forall s_{\text{kBox}} \in \mathcal{E}_{\text{kBox}},\; \forall s_{>SV_2} \in \mathcal{E}_{\text{tier3}} : \quad |t(s_{\text{kBox}}) - t(s_{>SV_2})| \ge 36\text{ h}$$
   *(Renforcement additionnel : si `eccentricStrainEst > 150`, espacement $\ge 48\text{ h}$ en amont d'une séance $> SV_2$, aligné sur `strength_telemetry.py` ; entre deux kBox, espacement $\ge 48\text{ h}$).*
5. **Plafond de charge journalière** :
   $$L_j + \text{TSS}_s \le \max\!\left(1.8 \cdot \text{CTL}_0 + 40,\; 0.42 \cdot \text{TSS}_{\text{target}}\right)$$
6. **Jours de repos minimum** : au moins `minRestDays` (défaut $1$) journées conservent zéro charge cardio intense (soit `OFF` total, soit uniquement `NOTE` récupération).

---

### 3.3. Algorithme Glouton Déterministe en 6 Étapes

- **Étape 0 — Initialisation & Verrous (`lockedEvents` + $D_{-3} \dots D_{-1}$)** :
  Déduire `durationMin` et `tss` de tous les `lockedEvents` des budgets restants (`tssRem`, `durRem`, `zoneMinRem` / `keyCountsRem`). Enregistrer les timestamps des séances clés verrouillées et des kBox verrouillées (y compris sur la fin de semaine précédente $D_{-3} \dots D_{-1}$).
- **Étape 1 — Placement de la Sortie Longue ($Z_1 \le SV_1$)** :
  Si aucune sortie longue n'est déjà verrouillée, choisir le jour $j$ maximisant :
  $$\text{score}_{\text{long}}(j) = \text{remMin}_j + 45 \cdot \mathbb{I}(j \in \{5, 6\}) + 5 \cdot \mathbb{I}(j = 6) - 0.5 \cdot \text{cogLoad}_j$$
  sous contrainte $\text{remMin}_j \ge 75\text{ min}$ et sport endurance disponible. Allouer $d_{\text{long}} = \operatorname{clip}(0.32 \cdot D_{\text{target}},\ 75,\ \text{remMin}_j)$.
- **Étape 2 — Placement des Séances Clés ($Z_3$ prioritaire puis $Z_2$)** :
  Tant que le budget de clés ($Z_3$ puis $Z_2$, diminué des clés déjà présentes dans `lockedEvents`) n'est pas saturé, évaluer chaque jour admissible $j$ respectant $|t_j - t_k| \ge 48\text{ h}$ (et $\ge 36\text{ h}$ des kBox verrouillées si tier $3$) selon :
  $$\text{score}_{\text{key}}(j) = 2.0 \cdot \min\!\left(72,\; \min_{k \in \text{Keys}} |t_j - t_k|\right) - 45 \cdot \mathbb{I}(j = j_{\text{long}}) - 45 \cdot \mathbb{I}(j = j_{\text{long}} - 1) - 0.4 \cdot \text{cogLoad}_j + 20 \cdot \frac{\text{remMin}_j}{D_j.\text{maxMinutes}} - 120 \cdot \mathbb{I}(\text{slots}_{\text{kBox, après}} < k_{\text{kBox, requis}})$$
  *(Le terme de lookahead à $-120$ empêche une séance $> SV_2$ d'asphyxier les créneaux kBox encore nécessaires).* En cas d'égalité stricte, choisir le plus petit `dayIndex` disponible. Si aucun jour ne satisfait $\ge 48\text{ h}$, réduire d'une unité le nombre de clés et transférer son budget TSS vers $Z_1$ (jamais de violation des $48\text{ h}$).
- **Étape 3 — Placement du Renforcement Excentrique kBox (`WeightTraining`)** :
  Pour chaque kBox demandée (jusqu'à `kboxCount` moins kBox déjà verrouillées), filtrer les jours avec `WeightTraining` $\in D_j.\text{allowedSports}$, `kbox` $\in D_j.\text{availableEquipment}$, $\text{remMin}_j \ge 40$, et $|t_j - t_b| \ge 36\text{ h}$ pour toute séance tier $3$ ($> SV_2$), plus $\ge 48\text{ h}$ de toute autre kBox. Maximiser :
  $$\text{score}_{\text{kBox}}(j) = 1.5 \cdot \min_{b \in \text{Tier3}} |t_j - t_b| + 15 \cdot \mathbb{I}(j \text{ post-clé}) - 20 \cdot \mathbb{I}(j = j_{\text{long}} - 1) - 0.2 \cdot \text{cogLoad}_j$$
  *(Favorise l'architecture polarisée Hard-Easy : kBox à $+36\text{–}48\text{ h}$ d'une clé ou consolidée à distance égale des deux clés, jamais la veille de la sortie longue).*
- **Étape 4 — Remplissage Endurance Fondamentale ($Z_1 \le SV_1$) & Calibration TSS** :
  Réserver d'abord `minRestDays` jours (prioritairement ceux à plus petit `maxMinutes` ou plus fort `cogLoad`, sans séance déjà placée). Tant que $\text{tssRem} > 15$ et qu'un jour non réservé dispose de $\text{remMin}_j \ge 30$, allouer une séance `EASY_Z1` de durée bornée dans $[30, \min(90, \text{remMin}_j)]$ en priorisant les jours sans cardio. Si $\text{tssRem}$ reste non nul après placement, ajuster proportionnellement les durées des séances $Z_1$ placées (dans $[0.85, 1.15]$ de leur durée nominale et $\le D_j.\text{maxMinutes}$).
- **Étape 5 — Greffe des Briques `NOTE` Hors-Charge (`webrecovery` / `webbreath` / `wblt`)** :
  Injection déterministe d'événements `category: "NOTE"`, `tss: 0`, `countsAgainstTimeBudget: false` :
  1. **Post-séance Clé HIIT $Z_3$** : `webrecovery:post_hiit_velo` (si `Ride` ; omettre bain froid si kBox $< 4\text{ h}$).
  2. **Post-kBox (`WeightTraining`)** : `webrecovery:post_muscu_sans_froid` (stricte fenêtre $4\text{ h}$ sans froid pour préserver `mTORC1`).
  3. **Jour à fort stress cognitif (`cognitiveLoadExpected >= 65`)** : `webbreath:vagal_resonance_01hz` (10 min) + `webrecovery:decompression_dorsale` / `webrecovery:soir_sommeil`.
  4. **Lendemain sortie longue ou si `Run` prévu post-kBox** : `webrecovery:cheville` + rappel contrôle `wblt-ankle-pwa`.
  5. **Jour `OFF` / Récupération** : `webrecovery:repos_actif` (ou `webrecovery:hrv_basse` si alerte préalable) + `webbreath:diaphragm_360_croc_release`.

---

### 3.4. Implémentation de Référence JavaScript ES6 Pure (Zéro Dépendance)

```javascript
/**
 * Solveur déterministe glouton sous contraintes pour la semaine brouillon.
 * Zéro dépendance externe, aucun aléa, respect strict des espacements 48h / 36h.
 */
export function allocateWeeklyPlan(input) {
  const { targets, days, lockedEvents = [], priorContext = {} } = input;
  const minRestDays = targets.minRestDays ?? 1;
  const zoneMode = targets.zoneMode ?? "SESSION_GOAL";
  const [p1, p2, p3] = targets.zoneRatio ?? [0.80, 0.05, 0.15];

  const dayState = days.map((d, idx) => ({
    dayIndex: d.dayIndex ?? idx,
    dateISO: d.dateISO,
    maxMinutes: Math.max(0, d.maxMinutes ?? 0),
    remMinutes: Math.max(0, d.maxMinutes ?? 0),
    allowedSports: new Set(d.allowedSports ?? ["Ride"]),
    availableEquipment: new Set(d.availableEquipment ?? []),
    cogLoad: d.cognitiveLoadExpected ?? 30,
    startHour: d.startHourDefault ?? 18,
    events: [],
    notes: [],
    tssUsed: 0,
  }));

  const absHour = (dayIdx, hour = 18) => dayIdx * 24 + hour;
  const keyHours = [];
  const tier3Hours = [];
  const kboxHours = [];

  for (const prev of priorContext.recentEvents ?? []) {
    const h = absHour(prev.dayIndex, prev.startHour ?? 18); // dayIndex in {-3, -2, -1}
    if (prev.intensityTier >= 2) keyHours.push(h);
    if (prev.intensityTier === 3) tier3Hours.push(h);
    if (prev.isEccentricKbox) kboxHours.push(h);
  }

  let tssRem = targets.tssTarget;
  let durRem = targets.durationMinTarget;
  let hasLongRide = false;
  let longDayIdx = -1;
  let placedKbox = 0;

  for (const ev of lockedEvents) {
    const ds = dayState[ev.dayIndex];
    if (!ds) continue;
    ds.events.push({ ...ev, locked: true });
    ds.remMinutes = Math.max(0, ds.remMinutes - (ev.durationMin ?? 0));
    ds.tssUsed += ev.tss ?? 0;
    tssRem -= ev.tss ?? 0;
    durRem -= ev.durationMin ?? 0;
    const h = absHour(ev.dayIndex, ev.startHour ?? ds.startHour);
    if (ev.intensityTier >= 2) keyHours.push(h);
    if (ev.intensityTier === 3) tier3Hours.push(h);
    if (ev.isEccentricKbox) {
      kboxHours.push(h);
      placedKbox += 1;
    }
    if (ev.intensityTier === 1 && (ev.durationMin ?? 0) >= 90) {
      hasLongRide = true;
      longDayIdx = ev.dayIndex;
    }
  }

  const ctl0 = priorContext.ctl0 ?? 50;
  const dailyTssCap = Math.max(1.8 * ctl0 + 40, 0.42 * targets.tssTarget);
  const pickEnduranceSport = (ds) =>
    ["Ride", "Run", "Swim"].find((sp) => ds.allowedSports.has(sp)) ?? null;

  // Étape 1 : Sortie Longue Z1
  if (!hasLongRide && durRem >= 75) {
    let bestDay = null;
    let bestScore = -Infinity;
    for (const ds of dayState) {
      const sp = pickEnduranceSport(ds);
      if (!sp || ds.remMinutes < 75) continue;
      const isWeekend = ds.dayIndex === 5 || ds.dayIndex === 6 ? 1 : 0;
      const score = ds.remMinutes + 45 * isWeekend + 5 * (ds.dayIndex === 6 ? 1 : 0) - 0.5 * ds.cogLoad;
      if (score > bestScore) {
        bestScore = score;
        bestDay = { ds, sp };
      }
    }
    if (bestDay) {
      const { ds, sp } = bestDay;
      const dur = Math.round(Math.min(ds.remMinutes, Math.max(75, Math.min(210, 0.32 * targets.durationMinTarget))));
      const tss = Math.round((dur / 60) * 100 * 0.66 * 0.66);
      ds.events.push({
        type: "LONG_Z1", sport: sp, intensityTier: 1, durationMin: dur, tss,
        startHour: ds.startHour, locked: false,
      });
      ds.remMinutes -= dur;
      ds.tssUsed += tss;
      tssRem -= tss;
      durRem -= dur;
      longDayIdx = ds.dayIndex;
    }
  }

  // Étape 2 : Séances Clés (Z3 prioritaire puis Z2), espacement >= 48h
  const availCardioDays = dayState.filter((ds) => pickEnduranceSport(ds) && ds.maxMinutes >= 30).length;
  const approxSessions = Math.max(3, availCardioDays - minRestDays);
  const totalKeysTarget = zoneMode === "TIZ"
    ? Math.min(3, Math.max(1, Math.round(((p2 + p3) * targets.durationMinTarget) / 22)))
    : Math.min(3, Math.max(1, Math.round((p2 + p3) * approxSessions)));
  const shareZ3 = p2 + p3 > 0 ? p3 / (p2 + p3) : 0.5;
  const targetZ3 = Math.round(totalKeysTarget * shareZ3);
  const targetZ2 = Math.max(0, totalKeysTarget - targetZ3);
  const lockedZ3 = lockedEvents.filter((e) => e.intensityTier === 3).length;
  const lockedZ2 = lockedEvents.filter((e) => e.intensityTier === 2).length;
  const nZ3 = Math.max(0, targetZ3 - lockedZ3);
  const nZ2 = Math.max(0, targetZ2 - lockedZ2);
  const keyQueue = [
    ...Array(nZ3).fill({ tier: 3, ifVal: 0.86, durNom: 60, type: "KEY_Z3" }),
    ...Array(nZ2).fill({ tier: 2, ifVal: 0.80, durNom: 65, type: "KEY_Z2" }),
  ];

  const kboxWanted = Math.max(0, (targets.kboxCount ?? 0) - placedKbox);
  const countFeasibleKboxSlots = (candidateTier3Hours, usedDay, usedDur) => {
    const validHours = [];
    for (const o of dayState) {
      if (!o.allowedSports.has("WeightTraining") || !o.availableEquipment.has("kbox")) continue;
      const remAfter = o === usedDay ? o.remMinutes - usedDur : o.remMinutes;
      if (remAfter < 40) continue;
      const oh = absHour(o.dayIndex, o.startHour);
      if (candidateTier3Hours.some((t3) => Math.abs(oh - t3) < 36)) continue;
      if (kboxHours.some((kb) => Math.abs(oh - kb) < 48)) continue;
      if (validHours.every((vh) => Math.abs(oh - vh) >= 48)) validHours.push(oh);
    }
    return validHours.length;
  };

  for (const tpl of keyQueue) {
    if (tssRem < 35) break;
    let bestDay = null;
    let bestScore = -Infinity;
    for (const ds of dayState) {
      const sp = pickEnduranceSport(ds);
      if (!sp || ds.remMinutes < 45) continue;
      const h = absHour(ds.dayIndex, ds.startHour);
      const durEst = Math.min(tpl.durNom, ds.remMinutes);
      const tssEst = Math.round((durEst / 60) * 100 * tpl.ifVal * tpl.ifVal);
      if (ds.tssUsed + tssEst > dailyTssCap) continue;
      if (keyHours.some((kh) => Math.abs(h - kh) < 48)) continue;
      if (tpl.tier === 3 && kboxHours.some((kb) => Math.abs(h - kb) < 36)) continue;

      const minKeyGap = keyHours.length ? Math.min(72, ...keyHours.map((kh) => Math.abs(h - kh))) : 72;
      const kboxShortagePenalty =
        kboxWanted > 0 && tpl.tier === 3 && countFeasibleKboxSlots([...tier3Hours, h], ds, durEst) < kboxWanted
          ? 120
          : 0;
      const score =
        2.0 * minKeyGap
        - (ds.dayIndex === longDayIdx ? 45 : 0)
        - (ds.dayIndex === longDayIdx - 1 ? 45 : 0)
        - 0.4 * ds.cogLoad
        + 20 * (ds.remMinutes / Math.max(1, ds.maxMinutes))
        - kboxShortagePenalty;
      if (score > bestScore) {
        bestScore = score;
        bestDay = { ds, sp, h };
      }
    }
    if (bestDay) {
      const { ds, sp, h } = bestDay;
      const dur = Math.min(tpl.durNom, ds.remMinutes);
      const tss = Math.round((dur / 60) * 100 * tpl.ifVal * tpl.ifVal);
      ds.events.push({
        type: tpl.type, sport: sp, intensityTier: tpl.tier, durationMin: dur, tss,
        startHour: ds.startHour, locked: false,
      });
      ds.remMinutes -= dur;
      ds.tssUsed += tss;
      tssRem -= tss;
      durRem -= dur;
      keyHours.push(h);
      if (tpl.tier === 3) tier3Hours.push(h);
    }
  }

  // Étape 3 : Renforcement Excentrique kBox (>= 36h de toute clé > SV2, >= 48h entre kBox)
  for (let k = 0; k < kboxWanted; k++) {
    let bestDay = null;
    let bestScore = -Infinity;
    for (const ds of dayState) {
      if (!ds.allowedSports.has("WeightTraining") || !ds.availableEquipment.has("kbox")) continue;
      if (ds.remMinutes < 40) continue;
      const h = absHour(ds.dayIndex, ds.startHour);
      if (tier3Hours.some((t3) => Math.abs(h - t3) < 36)) continue;
      if (kboxHours.some((kb) => Math.abs(h - kb) < 48)) continue;
      const minT3Gap = tier3Hours.length ? Math.min(...tier3Hours.map((t3) => Math.abs(h - t3))) : 72;
      const isPostKeyDay = keyHours.some((kh) => h - kh >= 18 && h - kh <= 30) ? 1 : 0;
      const score = 1.5 * minT3Gap + 15 * isPostKeyDay - (ds.dayIndex === longDayIdx - 1 ? 20 : 0) - 0.2 * ds.cogLoad;
      if (score > bestScore) {
        bestScore = score;
        bestDay = { ds, h };
      }
    }
    if (bestDay) {
      const { ds, h } = bestDay;
      const dur = Math.min(45, ds.remMinutes);
      const tss = 33;
      ds.events.push({
        type: "KBOX_STRENGTH", sport: "WeightTraining", intensityTier: 0,
        isEccentricKbox: true, eccentricStrainEst: 140, durationMin: dur, tss,
        startHour: ds.startHour, locked: false,
      });
      ds.remMinutes -= dur;
      ds.tssUsed += tss;
      tssRem -= tss;
      durRem -= dur;
      kboxHours.push(h);
    }
  }

  // Étape 4 : Remplissage Z1 & Calibration TSS (en préservant minRestDays)
  const restCandidates = [...dayState]
    .filter((ds) => ds.events.length === 0)
    .sort((a, b) => (a.maxMinutes - b.maxMinutes) || (b.cogLoad - a.cogLoad) || (a.dayIndex - b.dayIndex));
  const restDaysSet = new Set(restCandidates.slice(0, minRestDays).map((ds) => ds.dayIndex));

  while (tssRem > 15) {
    let bestDay = null;
    let bestScore = -Infinity;
    for (const ds of dayState) {
      if (restDaysSet.has(ds.dayIndex)) continue;
      const sp = pickEnduranceSport(ds);
      if (!sp || ds.remMinutes < 30 || ds.events.some((e) => e.intensityTier >= 1)) continue;
      if (ds.tssUsed + 22 > dailyTssCap) continue;
      const score = ds.remMinutes - 0.3 * ds.cogLoad;
      if (score > bestScore) {
        bestScore = score;
        bestDay = { ds, sp };
      }
    }
    if (!bestDay) break;
    const { ds, sp } = bestDay;
    const maxAllowedTss = Math.max(0, dailyTssCap - ds.tssUsed);
    const neededMin = Math.round((Math.min(tssRem, maxAllowedTss) / (100 * 0.65 * 0.65)) * 60);
    const dur = Math.max(30, Math.min(90, ds.remMinutes, neededMin));
    const tss = Math.round((dur / 60) * 100 * 0.65 * 0.65);
    ds.events.push({
      type: "EASY_Z1", sport: sp, intensityTier: 1, durationMin: dur, tss,
      startHour: ds.startHour, locked: false,
    });
    ds.remMinutes -= dur;
    ds.tssUsed += tss;
    tssRem -= tss;
    durRem -= dur;
  }

  // Calibration fine des durées Z1 non verrouillées si |tssRem| > 10
  if (Math.abs(tssRem) > 10) {
    const z1RatePerMin = (100 * 0.65 * 0.65) / 60;
    for (const ds of dayState) {
      if (Math.abs(tssRem) <= 5) break;
      const ev = ds.events.find((e) => !e.locked && e.intensityTier === 1);
      if (!ev) continue;
      const maxAddMin = Math.min(ds.remMinutes, Math.floor((dailyTssCap - ds.tssUsed) / z1RatePerMin));
      const minSubMin = Math.max(0, ev.durationMin - 30);
      const desiredDeltaMin = Math.round(tssRem / z1RatePerMin);
      const deltaMin = desiredDeltaMin > 0
        ? Math.min(maxAddMin, Math.round(ev.durationMin * 0.25), desiredDeltaMin)
        : -Math.min(minSubMin, Math.round(ev.durationMin * 0.20), -desiredDeltaMin);
      if (deltaMin !== 0) {
        const deltaTss = Math.round(deltaMin * z1RatePerMin);
        ev.durationMin += deltaMin;
        ev.tss += deltaTss;
        ds.remMinutes -= deltaMin;
        ds.tssUsed += deltaTss;
        tssRem -= deltaTss;
        durRem -= deltaMin;
      }
    }
  }

  // Étape 5 : Greffe des Briques NOTE Hors-Charge (webrecovery / webbreath / wblt)
  for (const ds of dayState) {
    const hasHiit = ds.events.some((e) => e.intensityTier === 3);
    const hasKbox = ds.events.some((e) => e.isEccentricKbox);
    const hasRun = ds.events.some((e) => e.sport === "Run");
    const isOff = ds.events.length === 0;

    if (hasHiit) {
      ds.notes.push({
        category: "NOTE", tss: 0, app: "webrecovery",
        protocolId: hasKbox ? "post_muscu_sans_froid" : "post_hiit_velo",
        reason: hasKbox ? "Post-HIIT sans froid (<4h kBox)" : "Clairance vagale post-HIIT",
      });
    }
    if (hasKbox && !hasHiit) {
      ds.notes.push({
        category: "NOTE", tss: 0, app: "webrecovery",
        protocolId: "post_muscu_sans_froid",
        reason: "Préservation mTORC1 (zéro froid <4h)",
      });
    }
    if (ds.cogLoad >= 65) {
      ds.notes.push({
        category: "NOTE", tss: 0, app: "webbreath",
        protocolId: "vagal_resonance_01hz",
        reason: "Tampon stress cognitif élevé (0.1 Hz)",
      });
      ds.notes.push({
        category: "NOTE", tss: 0, app: "webrecovery",
        protocolId: "decompression_dorsale",
        reason: "Décompression T6-T7 post-charge bureau",
      });
    }
    if (hasRun || ds.dayIndex === longDayIdx + 1) {
      ds.notes.push({
        category: "NOTE", tss: 0, app: "webrecovery",
        protocolId: "cheville",
        reason: "Drainage & dorsiflexion WBLT (wblt-ankle-pwa)",
      });
    }
    if (isOff) {
      ds.notes.push({
        category: "NOTE", tss: 0, app: "webrecovery",
        protocolId: "repos_actif",
        reason: "Perfusion microvasculaire jour OFF",
      });
    }
  }

  const totalTss = dayState.reduce((acc, d) => acc + d.tssUsed, 0);
  const totalMinutes = dayState.reduce((acc, d) => acc + d.events.reduce((s, e) => s + e.durationMin, 0), 0);
  const warnings = [];
  if (kboxHours.length < (targets.kboxCount ?? 0)) {
    warnings.push(`KBOX_PARTIAL:${kboxHours.length}/${targets.kboxCount}`);
  }
  if (Math.abs(totalTss - targets.tssTarget) > Math.max(25, 0.12 * targets.tssTarget)) {
    warnings.push(`TSS_DEVIATION:${totalTss - targets.tssTarget}`);
  }
  return {
    days: dayState,
    summary: {
      totalTss,
      tssDelta: totalTss - targets.tssTarget,
      totalMinutes,
      durationDelta: totalMinutes - targets.durationMinTarget,
      kboxPlaced: kboxHours.length,
      keysPlaced: keyHours.length,
      warnings,
    },
  };
}
```

---

## 4. Invariants & Cas d'Acceptation à Tester (QA)

1. **Bornage strict** : $\forall x \in \mathbb{R} \cup \{\text{null}, \text{NaN}\}$, $z_t \in [-3, +3] \cup \{\text{null}\}$, $S_d \in [0, 100] \cup \{\text{null}\}$, $R_t \in [0, 100] \cup \{\text{null}\}$.
2. **Robustesse aux valeurs nulles et $\text{MAD} = 0$** : aucune exception `ZeroDivisionError` / `NaN` même sur série constante à $100\%$ ou avec $75\%$ de capteurs `null`.
3. **Neutralité des données manquantes** : passer de $100\%$ des capteurs à $50\%$ sur un état nominal doit conserver $R_t \in [72, 79]$ (zéro inflation vers $100$).
4. **Exactitude EWMA** : la simulation 7 jours à $\bar{L}_w = \text{TSS}_{\text{sem}}(r_w) / 7$ doit restituer exactement $\text{CTL}_{t_0 + 7} - \text{CTL}_{t_0} = r_w$ à $10^{-6}$ près.
5. **Contraintes Solveur** : pour toute sortie de `allocateWeeklyPlan`, vérifier $|t_a - t_b| \ge 48\text{ h}$ sur tous les couples clés ($I > SV_1$), $|t_{\text{kBox}} - t_{\text{tier3}}| \ge 36\text{ h}$ (y compris face aux `lockedEvents` et `priorContext`), $\sum \text{dur} \le \text{maxMinutes}$ sur chaque jour, et $\text{tss} = 0$ pour toutes les briques `NOTE`.
