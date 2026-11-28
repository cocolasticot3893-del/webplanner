(function () {
  "use strict";

  function textOf(selector) {
    var el = document.querySelector(selector);
    return el ? String(el.textContent || "").trim() : "";
  }

  function valueOf(selector) {
    var el = document.querySelector(selector);
    return el && el.value != null ? String(el.value).trim() : "";
  }

  function initWebPlannerHelp() {
    if (!window.GeminiHelpWidget) return;

    window.GeminiHelpWidget.init({
      appName: "WebPlanner",
      appSubtitle: "Cockpit physiologique multi-horizons & Solveur Hebdomadaire",
      mode: "client",
      manual: {
        summary:
          "WebPlanner est le cockpit physiologique multi-horizons offline-first : Readiness J0 par Z-Score (28–60j), solveur hebdomadaire glouton, Boucle Fermée, nutrition 24h pesco-végétarienne, diagnostic & Cadre d'Entraînement versionné, publication Intervals.icu et snapshot Python/DuckDB (horizon_pipeline.py).",
        sections: [
          {
            icon: "📊",
            title: "Aujourd'hui (Readiness J0 & Nutrition)",
            items: [
              "Jauges Z-Score bipolaires (-2σ à +2σ) et 4 sous-scores (Autonome 30%, SNC 25%, Musc/WBLT 25%, Métabo/TSB 20%).",
              "Simulation biométrique J0 hors-ligne et mode prévisualisation UI (25 h/sem sans écriture DB).",
              "Nutrition 24h (Fuel for the Work Required) + passerelles vers les 9 PWA sœurs."
            ]
          },
          {
            icon: "🗓️",
            title: "Atelier Semaine & Boucle Fermée",
            items: [
              "Solveur glouton (Polarisé, Pyramidal, Seuil, Hybride, Santé) en mode TIZ ou Seiler Session-Goal.",
              "Progression Levels (1.0–10.0), Boucle Fermée Prévu vs Réalisé et ré-optimisation J..Dim sans rattrapage punitif.",
              "Grille 7 jours (11 archétypes, verrouillage) et Aperçu & Publication 1-Clic vers Intervals.icu."
            ]
          },
          {
            icon: "🎯",
            title: "Cap & Objectifs (Cadre & Trajectoire)",
            items: [
              "Pré-diagnostic actif 8 sem. (volume, Pa:Hr, kBox, charge cognitive, durabilité ventilatoire).",
              "Questionnaire hybride en 2 temps et Cadre d'Entraînement versionné (directives de transfert, bilan 28j).",
              "Trajectoire EWMA (CTL/ATL/rampRate/ACWR) + Pull/Push Snapshot Drive ou Repli 90j Mode Van."
            ]
          },
          {
            icon: "⚙️",
            title: "Coffre & Pipeline DuckDB (horizon_pipeline.py)",
            items: [
              "Coffre GLOBAL_ATHLETE_VAULT_V1, profil physio (FTP, SV1/SV2, FC, WBLT) et sync multi-appareils.",
              "Pipeline Python DuckDB (analytics/horizon_pipeline.py) générant data/horizon_snapshot.json (<150 Ko).",
              "Exécution directe via Sync-HorizonNow.bat ou planification hebdo via Register-WeeklyHorizonTask.ps1."
            ]
          }
        ],
        quickQuestions: [
          "Comment sont calculés le Readiness J0 et les 4 sous-scores ?",
          "Comment fonctionne la Boucle Fermée hebdomadaire ?",
          "Comment compiler et appliquer un Cadre d'Entraînement ?",
          "À quoi sert analytics/horizon_pipeline.py et comment le lancer ?"
        ]
      },
      quickActions: [
        "Interpréter mon Readiness J0 et mes Z-Scores",
        "Analyser l'équilibre de ma semaine en cours",
        "Proposer des directives de transfert (kJ / stimulus)",
        "Expliquer ma trajectoire CTL / ATL / ACWR"
      ],
      systemPrompt:
        "Tu es l'architecte physiologiste et coach expert de WebPlanner (modélisation EWMA, Z-Scores 28-60j, seuils ventilatoires SV1/SV2, durabilité kJ, entraînement polarisé/pyramidal, kBox, WBLT et nutrition Fuel for the Work Required). Appuie-toi sur le manuel et le contexte affiché pour répondre avec précision et concision en français.",
      getContext: function () {
        var activeTab = textOf('.nav-tab[aria-selected="true"]');
        var lines = [
          "Onglet actif: " + (activeTab || "Aujourd'hui"),
          "Readiness J0: " + (textOf("#readiness-score-value") || "—") + "/100 (" + (textOf("#readiness-decision-badge") || "—") + ") | " + (textOf("#readiness-confidence-text") || ""),
          "Sous-scores: Autonome=" + (textOf("#sub-auto") || "—") + ", SNC=" + (textOf("#sub-snc") || "—") + ", Musc=" + (textOf("#sub-musc") || "—") + ", Métabo=" + (textOf("#sub-meta") || "—"),
          "Empreinte 8 sem vs Plan: " + (textOf("#today-footprint-metrics") || "—"),
          "Nutrition J0 tier: " + (textOf("#today-nutrition-tier-badge") || "—"),
          "Atelier Semaine: ISO=" + (valueOf("#week-iso-input") || "—") + ", Modèle=" + (valueOf("#model-type-select") || "—") + ", Zones=" + (valueOf("#distribution-mode-select") || "—"),
          "Cadre actif: " + (textOf("#active-blueprint-version-badge") || "Aucun cadre"),
          "DB / Sync: " + (textOf("#intervals-status-pill") || "—") + " | " + (textOf("#sync-timestamp-pill") || "—")
        ];
        return lines.join("\n");
      }
    });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initWebPlannerHelp, { once: true });
  } else {
    initWebPlannerHelp();
  }
})();
