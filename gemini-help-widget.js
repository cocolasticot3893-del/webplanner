/**
 * GeminiHelpWidget - Widget autonome (IIFE, 0 dépendance, Shadow DOM isolé)
 * Apporte un manuel d'utilisation interactif (? Aide) et un panneau chat Gemini (✨ Gemini)
 * à toute application web statique ou back-end.
 */
(function (global) {
  "use strict";

  var HOST_ID = "gemini-help-widget-host";
  var DEFAULT_STORAGE_KEYS = ["GEMINI_API_KEY", "dc_gemini_api_key", "gemini_api_key"];
  var VAULT_STORAGE_KEY = "GLOBAL_ATHLETE_VAULT_V1";
  var MODEL_FALLBACK_CHAIN = [
    "gemini-4-hydrogen",
    "gemini-4-argon",
    "gemini-4-neon",
    "gemini-3.8-flash",
    "gemini-3-flash",
    "gemini-3-pro",
    "gemini-2.5-flash"
  ];
  var QUICK_ACTIONS_RE = /<quick_actions>\s*([\s\S]*?)\s*<\/quick_actions>/i;

  var STYLES = [
    ":host { all: initial; display: block; width: 100%; flex: 0 0 auto; align-self: flex-start; position: sticky; top: 0; left: 0; right: 0; z-index: 9990; box-sizing: border-box; line-height: normal; font-size: 16px; height: auto; min-height: 0; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Inter, sans-serif; color: #e2e8f0; }",
    "*, *::before, *::after { box-sizing: border-box; }",
    ".ghw-root { position: relative; width: 100%; font-size: 14px; line-height: 1.5; color: #e2e8f0; }",
    /* Barre supérieure compacte */
    ".ghw-dock { position: relative; width: 100%; box-sizing: border-box; display: flex; justify-content: flex-end; align-items: center; gap: 8px; padding: calc(env(safe-area-inset-top, 0px) + 6px) 12px 6px; background: rgba(11, 15, 23, 0.92); backdrop-filter: blur(8px); border-bottom: 1px solid rgba(255, 255, 255, 0.08); }",
    ".ghw-dock.is-hidden { display: none !important; }",
    ".ghw-fab { display: inline-flex; align-items: center; gap: 6px; padding: 5px 10px; line-height: 1.1; border-radius: 999px; border: 1px solid #334155; background: rgba(17, 26, 44, 0.94); color: #e2e8f0; font-size: 12px; font-weight: 600; cursor: pointer; box-shadow: 0 4px 12px rgba(2, 6, 23, 0.45); transition: transform 0.16s ease, border-color 0.16s ease, background 0.16s ease; }",
    ".ghw-fab:hover { transform: translateY(-1px); border-color: #38bdf8; background: #1e293b; }",
    ".ghw-fab--gemini { background: linear-gradient(135deg, rgba(56, 189, 248, 0.2), rgba(99, 102, 241, 0.25)), #111a2c; border-color: rgba(56, 189, 248, 0.5); }",
    ".ghw-fab--gemini:hover { border-color: #38bdf8; box-shadow: 0 4px 14px rgba(56, 189, 248, 0.25); }",
    /* Boutons génériques */
    ".ghw-btn { display: inline-flex; align-items: center; justify-content: center; gap: 6px; padding: 7px 12px; border-radius: 8px; border: 1px solid #334155; background: #1e293b; color: #e2e8f0; font-size: 12px; font-weight: 600; cursor: pointer; transition: background 0.15s ease, border-color 0.15s ease, opacity 0.15s ease; }",
    ".ghw-btn:hover:not(:disabled) { background: #293548; border-color: #38bdf8; }",
    ".ghw-btn:disabled { opacity: 0.48; cursor: not-allowed; }",
    ".ghw-btn--primary { background: linear-gradient(135deg, #0284c7, #6366f1); border-color: transparent; color: #ffffff; }",
    ".ghw-btn--primary:hover:not(:disabled) { filter: brightness(1.1); border-color: transparent; }",
    ".ghw-btn--danger { background: rgba(239, 68, 68, 0.15); border-color: rgba(239, 68, 68, 0.45); color: #fca5a5; }",
    ".ghw-btn--danger:hover:not(:disabled) { background: rgba(239, 68, 68, 0.25); border-color: #f87171; }",
    ".ghw-btn--icon { padding: 6px 9px; min-width: 32px; }",
    ".ghw-btn--recording { border-color: #ef4444; background: rgba(239, 68, 68, 0.22); color: #fecaca; animation: ghw-pulse 1.2s infinite; }",
    "@keyframes ghw-pulse { 0%, 100% { box-shadow: 0 0 0 0 rgba(239, 68, 68, 0.45); } 50% { box-shadow: 0 0 0 6px rgba(239, 68, 68, 0); } }",
    /* Overlay commun */
    ".ghw-backdrop { position: fixed; inset: 0; background: rgba(2, 6, 23, 0.72); backdrop-filter: blur(4px); pointer-events: auto; display: none; z-index: 10000; }",
    ".ghw-backdrop.is-open { display: block; }",
    /* Modale Aide */
    ".ghw-modal { position: fixed; top: 50%; left: 50%; transform: translate(-50%, -50%); width: min(880px, calc(100vw - 24px)); max-height: calc(100dvh - 32px); display: none; flex-direction: column; background: #0b1220; border: 1px solid #1e293b; border-radius: 16px; box-shadow: 0 24px 60px rgba(0, 0, 0, 0.7); pointer-events: auto; z-index: 10001; overflow: hidden; }",
    ".ghw-modal.is-open { display: flex; }",
    ".ghw-header { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 14px 18px; background: #111a2c; border-bottom: 1px solid #1e293b; }",
    ".ghw-title-wrap { min-width: 0; }",
    ".ghw-title { margin: 0; font-size: 16px; font-weight: 700; color: #f8fafc; display: flex; align-items: center; gap: 8px; }",
    ".ghw-subtitle { margin: 2px 0 0; font-size: 12px; color: #94a3b8; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }",
    ".ghw-header-actions { display: flex; align-items: center; gap: 6px; flex-shrink: 0; }",
    ".ghw-modal-body { padding: 18px; overflow-y: auto; display: flex; flex-direction: column; gap: 16px; }",
    ".ghw-summary { padding: 12px 14px; border-radius: 10px; background: rgba(56, 189, 248, 0.08); border: 1px solid rgba(56, 189, 248, 0.25); color: #cbd5e1; font-size: 13px; }",
    ".ghw-cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 12px; }",
    ".ghw-card { background: #111a2c; border: 1px solid #1e293b; border-radius: 12px; padding: 14px; display: flex; flex-direction: column; gap: 8px; }",
    ".ghw-card-title { margin: 0; font-size: 14px; font-weight: 700; color: #38bdf8; display: flex; align-items: center; gap: 7px; }",
    ".ghw-card-list { margin: 0; padding-left: 18px; color: #cbd5e1; font-size: 13px; display: flex; flex-direction: column; gap: 5px; }",
    /* Mini-assistant Aide */
    ".ghw-help-ask { background: #111a2c; border: 1px solid #1e293b; border-radius: 12px; padding: 14px; display: flex; flex-direction: column; gap: 10px; }",
    ".ghw-help-ask-title { margin: 0; font-size: 13px; font-weight: 700; color: #a5b4fc; display: flex; align-items: center; justify-content: space-between; }",
    ".ghw-chips { display: flex; flex-wrap: wrap; gap: 6px; }",
    ".ghw-chip { padding: 5px 10px; border-radius: 999px; border: 1px solid #334155; background: #1e293b; color: #cbd5e1; font-size: 12px; cursor: pointer; transition: border-color 0.15s ease, color 0.15s ease; text-align: left; }",
    ".ghw-chip:hover { border-color: #38bdf8; color: #ffffff; }",
    ".ghw-input-row { display: flex; gap: 8px; align-items: center; }",
    ".ghw-input { flex: 1; min-width: 0; padding: 9px 12px; border-radius: 8px; border: 1px solid #334155; background: #0b1220; color: #f8fafc; font-size: 13px; font-family: inherit; outline: none; }",
    ".ghw-input:focus { border-color: #38bdf8; }",
    ".ghw-help-answer { padding: 12px; border-radius: 10px; background: #0b1220; border: 1px solid #1e293b; font-size: 13px; display: none; flex-direction: column; gap: 6px; }",
    ".ghw-help-answer.is-visible { display: flex; }",
    /* Panneau latéral Chat Gemini */
    ".ghw-drawer { position: fixed; top: 0; right: 0; width: 420px; max-width: 100vw; height: 100dvh; display: flex; flex-direction: column; background: #0b1220; border-left: 1px solid #1e293b; box-shadow: -16px 0 44px rgba(0, 0, 0, 0.65); pointer-events: auto; z-index: 10002; transform: translateX(100%); transition: transform 0.22s cubic-bezier(0.22, 1, 0.36, 1); }",
    ".ghw-drawer.is-open { transform: translateX(0); }",
    ".ghw-model-bar { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 8px 14px; background: #0f172a; border-bottom: 1px solid #1e293b; font-size: 11px; color: #94a3b8; }",
    ".ghw-select { padding: 4px 8px; border-radius: 6px; border: 1px solid #334155; background: #1e293b; color: #e2e8f0; font-size: 11px; outline: none; max-width: 190px; }",
    ".ghw-badge { display: inline-flex; align-items: center; gap: 4px; padding: 2px 8px; border-radius: 999px; background: rgba(99, 102, 241, 0.18); border: 1px solid rgba(99, 102, 241, 0.4); color: #c7d2fe; font-size: 11px; font-weight: 600; }",
    ".ghw-badge--ok { background: rgba(16, 185, 129, 0.15); border-color: rgba(16, 185, 129, 0.4); color: #6ee7b7; }",
    ".ghw-badge--warn { background: rgba(245, 158, 11, 0.15); border-color: rgba(245, 158, 11, 0.4); color: #fcd34d; }",
    /* Tiroir Clé API */
    ".ghw-key-drawer { display: none; flex-direction: column; gap: 8px; padding: 12px 14px; background: #111a2c; border-bottom: 1px solid #1e293b; }",
    ".ghw-key-drawer.is-open { display: flex; }",
    ".ghw-key-note { font-size: 11px; color: #94a3b8; margin: 0; }",
    /* Fil de messages */
    ".ghw-messages { flex: 1; overflow-y: auto; padding: 14px; display: flex; flex-direction: column; gap: 12px; }",
    ".ghw-msg { display: flex; flex-direction: column; gap: 4px; max-width: 92%; }",
    ".ghw-msg--user { align-self: flex-end; }",
    ".ghw-msg--model { align-self: flex-start; }",
    ".ghw-bubble { padding: 10px 13px; border-radius: 12px; font-size: 13px; word-break: break-word; }",
    ".ghw-msg--user .ghw-bubble { background: linear-gradient(135deg, #0284c7, #4f46e5); color: #ffffff; border-bottom-right-radius: 4px; white-space: pre-wrap; }",
    ".ghw-msg--model .ghw-bubble { background: #111a2c; border: 1px solid #1e293b; color: #e2e8f0; border-bottom-left-radius: 4px; }",
    ".ghw-msg--error .ghw-bubble { background: rgba(239, 68, 68, 0.14); border-color: rgba(239, 68, 68, 0.45); color: #fecaca; }",
    ".ghw-msg-meta { font-size: 10px; color: #64748b; padding: 0 4px; }",
    ".ghw-msg--user .ghw-msg-meta { text-align: right; }",
    /* Quick actions + Composer */
    ".ghw-quick-wrap { padding: 8px 14px 4px; border-top: 1px solid #1e293b; background: #0d1526; display: flex; flex-wrap: wrap; gap: 6px; }",
    ".ghw-quick-wrap:empty { display: none; }",
    ".ghw-composer { padding: 10px 14px 14px; background: #111a2c; border-top: 1px solid #1e293b; display: flex; gap: 8px; align-items: flex-end; }",
    ".ghw-textarea { flex: 1; min-width: 0; min-height: 38px; max-height: 120px; resize: none; padding: 9px 11px; border-radius: 10px; border: 1px solid #334155; background: #0b1220; color: #f8fafc; font-family: inherit; font-size: 13px; line-height: 1.4; outline: none; }",
    ".ghw-textarea:focus { border-color: #38bdf8; }",
    /* Markdown sécurisé */
    ".ghw-md h2, .ghw-md h3, .ghw-md h4 { margin: 8px 0 4px; color: #38bdf8; font-weight: 700; line-height: 1.3; }",
    ".ghw-md h2 { font-size: 15px; } .ghw-md h3 { font-size: 14px; } .ghw-md h4 { font-size: 13px; }",
    ".ghw-md h2:first-child, .ghw-md h3:first-child, .ghw-md h4:first-child { margin-top: 0; }",
    ".ghw-md ul { margin: 6px 0; padding-left: 18px; }",
    ".ghw-md li { margin: 2px 0; }",
    ".ghw-md pre { margin: 8px 0; padding: 10px; border-radius: 8px; background: #020617; border: 1px solid #1e293b; overflow-x: auto; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px; color: #bae6fd; }",
    ".ghw-md code.ghw-inline-code { padding: 1px 5px; border-radius: 4px; background: #1e293b; color: #7dd3fc; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px; }",
    ".ghw-md strong { color: #f8fafc; font-weight: 700; }",
    ".ghw-md em { color: #cbd5e1; font-style: italic; }",
    "@media (max-width: 640px) { .ghw-drawer { width: 100vw; border-left: none; } .ghw-dock { right: 12px; bottom: 12px; } .ghw-fab { padding: 9px 13px; font-size: 12px; } }"
  ].join("\n");

  /* ------------------------------------------------------------------ */
  /* Sécurité : Échappement HTML, Markdown anti-XSS & Masquage secrets   */
  /* ------------------------------------------------------------------ */

  function escapeHtml(str) {
    return String(str == null ? "" : str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  /**
   * Convertit un sous-ensemble Markdown en HTML strictement sûr.
   * Échappe d'abord tout caractère HTML avant toute transformation.
   */
  function renderSafeMarkdown(text) {
    var escaped = escapeHtml(text).replace(/\r\n?/g, "\n");
    var codeBlocks = [];
    var inlineCodes = [];

    // 1. Extraire les blocs de code ```...```
    escaped = escaped.replace(/```([a-zA-Z0-9_-]*)\n?([\s\S]*?)```/g, function (_, _lang, code) {
      var idx = codeBlocks.length;
      codeBlocks.push("<pre><code>" + code.replace(/^\n+|\n+$/g, "") + "</code></pre>");
      return "\u0000BLOCK" + idx + "\u0000";
    });

    // 2. Extraire le code inline `...`
    escaped = escaped.replace(/`([^`\n]+)`/g, function (_, code) {
      var idx = inlineCodes.length;
      inlineCodes.push('<code class="ghw-inline-code">' + code + "</code>");
      return "\u0000INLINE" + idx + "\u0000";
    });

    // 3. Traiter ligne par ligne (titres et listes)
    var lines = escaped.split("\n");
    var out = [];
    var inList = false;

    for (var i = 0; i < lines.length; i++) {
      var line = lines[i];
      var h3 = /^###\s+(.+)$/.exec(line);
      var h2 = /^##\s+(.+)$/.exec(line);
      var h1 = /^#\s+(.+)$/.exec(line);
      var li = /^[-*]\s+(.+)$/.exec(line);

      if (li) {
        if (!inList) {
          out.push("<ul>");
          inList = true;
        }
        out.push("<li>" + formatInline(li[1]) + "</li>");
        continue;
      }

      if (inList) {
        out.push("</ul>");
        inList = false;
      }

      if (h3) {
        out.push("<h4>" + formatInline(h3[1]) + "</h4>");
      } else if (h2) {
        out.push("<h3>" + formatInline(h2[1]) + "</h3>");
      } else if (h1) {
        out.push("<h2>" + formatInline(h1[1]) + "</h2>");
      } else {
        out.push(formatInline(line));
      }
    }

    if (inList) {
      out.push("</ul>");
    }

    var html = out.join("\n");
    // Convertir les retours à la ligne hors balises blocs
    html = html
      .replace(/(<\/h[234]>|<\/ul>|<\/pre>)\n/g, "$1")
      .replace(/\n(<ul>|<h[234]>|<pre>)/g, "$1")
      .replace(/\n/g, "<br>");

    // 4. Réinjecter le code inline et les blocs de code
    html = html.replace(/\u0000INLINE(\d+)\u0000/g, function (_, idx) {
      return inlineCodes[Number(idx)] || "";
    });
    html = html.replace(/\u0000BLOCK(\d+)\u0000/g, function (_, idx) {
      return codeBlocks[Number(idx)] || "";
    });

    return '<div class="ghw-md">' + html + "</div>";
  }

  function formatInline(str) {
    return str
      .replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>")
      .replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, "$1<em>$2</em>");
  }

  function redactSecret(message, secret) {
    var safe = String(message == null ? "" : message);
    if (secret && typeof secret === "string" && secret.length >= 6) {
      safe = safe.split(secret).join("[REDACTED]");
    }
    return safe.replace(/AIza[0-9A-Za-z_-]{10,}/g, "[REDACTED]");
  }

  /* ------------------------------------------------------------------ */
  /* État interne du widget (Singleton protégé contre double init)      */
  /* ------------------------------------------------------------------ */

  var state = {
    mounted: false,
    keydownBound: false,
    host: null,
    shadow: null,
    els: {},
    activePanel: null, // "help" | "chat" | null
    keyDrawerOpen: false,
    isSendingChat: false,
    isSendingHelp: false,
    recognition: null,
    isRecording: false,
    history: [],
    currentQuickActions: [],
    selectedModel: "auto",
    lastUsedModel: null,
    config: normalizeConfig({})
  };

  function normalizeConfig(raw) {
    var cfg = raw && typeof raw === "object" ? raw : {};
    var manual = cfg.manual && typeof cfg.manual === "object" ? cfg.manual : {};
    return {
      appName: typeof cfg.appName === "string" && cfg.appName.trim() ? cfg.appName.trim() : "Application",
      appSubtitle: typeof cfg.appSubtitle === "string" ? cfg.appSubtitle.trim() : "Assistant & Manuel interactif",
      mode: cfg.mode === "backend" ? "backend" : "client",
      chatEndpoint: typeof cfg.chatEndpoint === "string" && cfg.chatEndpoint.trim() ? cfg.chatEndpoint.trim() : "/api/help/chat",
      helpEndpoint: typeof cfg.helpEndpoint === "string" && cfg.helpEndpoint.trim() ? cfg.helpEndpoint.trim() : "/api/help/ask",
      apiKeyStorageKeys:
        Array.isArray(cfg.apiKeyStorageKeys) && cfg.apiKeyStorageKeys.length
          ? cfg.apiKeyStorageKeys.slice()
          : DEFAULT_STORAGE_KEYS.slice(),
      manual: {
        summary: typeof manual.summary === "string" ? manual.summary : "",
        sections: Array.isArray(manual.sections) ? manual.sections : [],
        quickQuestions: Array.isArray(manual.quickQuestions) ? manual.quickQuestions : []
      },
      quickActions: Array.isArray(cfg.quickActions) ? cfg.quickActions.slice() : [],
      systemPrompt: typeof cfg.systemPrompt === "string" ? cfg.systemPrompt : "",
      getContext: typeof cfg.getContext === "function" ? cfg.getContext : null
    };
  }

  /* ------------------------------------------------------------------ */
  /* Stockage clé API & Contexte applicatif                             */
  /* ------------------------------------------------------------------ */

  function getStoredApiKey() {
    var keys = state.config.apiKeyStorageKeys || DEFAULT_STORAGE_KEYS;
    try {
      for (var i = 0; i < keys.length; i++) {
        var val = global.localStorage.getItem(keys[i]);
        if (val && typeof val === "string" && val.trim()) {
          return val.trim();
        }
      }
      var vaultRaw = global.localStorage.getItem(VAULT_STORAGE_KEY);
      if (vaultRaw) {
        var vault = JSON.parse(vaultRaw);
        if (vault && typeof vault.GEMINI_API_KEY === "string" && vault.GEMINI_API_KEY.trim()) {
          return vault.GEMINI_API_KEY.trim();
        }
      }
    } catch (_err) {
      // localStorage indisponible ou JSON invalide
    }
    return "";
  }

  function saveApiKey(value) {
    var trimmed = String(value || "").trim();
    if (!trimmed) return false;
    try {
      global.localStorage.setItem("GEMINI_API_KEY", trimmed);
      return true;
    } catch (_err) {
      return false;
    }
  }

  function clearApiKey() {
    var keys = state.config.apiKeyStorageKeys || DEFAULT_STORAGE_KEYS;
    try {
      global.localStorage.removeItem("GEMINI_API_KEY");
      for (var i = 0; i < keys.length; i++) {
        global.localStorage.removeItem(keys[i]);
      }
    } catch (_err) {
      // Ignorer
    }
  }

  function readLiveContext() {
    if (typeof state.config.getContext !== "function") return "";
    try {
      var ctx = state.config.getContext();
      return ctx == null ? "" : String(ctx).trim();
    } catch (_err) {
      return "";
    }
  }

  function serializeManualText() {
    var m = state.config.manual;
    var parts = [];
    if (m.summary) parts.push("Résumé: " + m.summary);
    for (var i = 0; i < m.sections.length; i++) {
      var sec = m.sections[i] || {};
      parts.push("\n[" + (sec.title || "Section") + "]");
      if (Array.isArray(sec.items)) {
        for (var j = 0; j < sec.items.length; j++) {
          parts.push("- " + String(sec.items[j]));
        }
      }
    }
    return parts.join("\n").trim();
  }

  function extractQuickActions(rawText, fallbackActions) {
    var fallback = Array.isArray(fallbackActions) ? fallbackActions.slice(0, 4) : [];
    if (!rawText) return { text: "", actions: fallback };
    var match = QUICK_ACTIONS_RE.exec(rawText);
    if (!match) return { text: rawText.trim(), actions: fallback };
    var cleanText = rawText.replace(QUICK_ACTIONS_RE, "").trim();
    try {
      var parsed = JSON.parse(match[1]);
      if (Array.isArray(parsed)) {
        var valid = parsed
          .map(function (item) {
            return typeof item === "string" ? item.trim() : "";
          })
          .filter(Boolean)
          .slice(0, 4);
        if (valid.length) return { text: cleanText, actions: valid };
      }
    } catch (_err) {
      // JSON invalide dans <quick_actions>
    }
    return { text: cleanText, actions: fallback };
  }

  /* ------------------------------------------------------------------ */
  /* Appels IA : Mode Client (Gemini REST + Fallback) & Mode Backend    */
  /* ------------------------------------------------------------------ */

  function delay(ms) {
    return new Promise(function (resolve) {
      setTimeout(resolve, ms);
    });
  }

  function buildSystemInstruction(includeQuickActions) {
    var blocks = [];
    blocks.push(
      "Tu es l'assistant intégré de l'application « " +
        state.config.appName +
        " » (" +
        state.config.appSubtitle +
        "). Réponds toujours en français, de manière claire, précise et concise."
    );
    if (state.config.systemPrompt) {
      blocks.push(state.config.systemPrompt);
    }
    var manualTxt = serializeManualText();
    if (manualTxt) {
      blocks.push("<app_manual>\n" + manualTxt + "\n</app_manual>");
    }
    var liveCtx = readLiveContext();
    if (liveCtx) {
      blocks.push("<live_context>\n" + liveCtx + "\n</live_context>");
    }
    if (includeQuickActions) {
      blocks.push(
        "À la toute fin de ta réponse, ajoute exactement une balise JSON de 2 à 4 suggestions courtes de suivi au format : " +
          '<quick_actions>["Action courte 1", "Action courte 2", "Action courte 3"]</quick_actions>'
      );
    }
    return blocks.join("\n\n");
  }

  function getOrderedModels() {
    if (state.selectedModel && state.selectedModel !== "auto") {
      var rest = MODEL_FALLBACK_CHAIN.filter(function (m) {
        return m !== state.selectedModel;
      });
      return [state.selectedModel].concat(rest);
    }
    return MODEL_FALLBACK_CHAIN.slice();
  }

  async function callGeminiClient(contents, includeQuickActions) {
    var apiKey = getStoredApiKey();
    if (!apiKey) {
      throw new Error(
        "Clé API Gemini manquante. Clique sur « Clé API » dans l'en-tête pour la configurer."
      );
    }

    var models = getOrderedModels();
    var sysInstruction = buildSystemInstruction(includeQuickActions);
    var lastError = "Aucun modèle Gemini disponible n'a répondu.";

    for (var i = 0; i < models.length; i++) {
      var model = models[i];
      var maxAttempts = 2; // 1 essai + 1 backoff court sur 429/503

      for (var attempt = 0; attempt < maxAttempts; attempt++) {
        var url =
          "https://generativelanguage.googleapis.com/v1beta/models/" +
          encodeURIComponent(model) +
          ":generateContent";

        var payload = {
          systemInstruction: {
            parts: [{ text: sysInstruction }]
          },
          contents: contents,
          generationConfig: {
            temperature: 0.4,
            maxOutputTokens: 1200
          }
        };

        var res;
        try {
          res = await fetch(url, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "x-goog-api-key": apiKey
            },
            body: JSON.stringify(payload)
          });
        } catch (netErr) {
          lastError = redactSecret("Erreur réseau : " + (netErr && netErr.message ? netErr.message : netErr), apiKey);
          break;
        }

        if (res.ok) {
          var json = await res.json();
          var text = "";
          var candidates = json && json.candidates;
          if (Array.isArray(candidates) && candidates[0] && candidates[0].content && Array.isArray(candidates[0].content.parts)) {
            text = candidates[0].content.parts
              .map(function (p) {
                return p && typeof p.text === "string" ? p.text : "";
              })
              .join("");
          }
          if (!text.trim()) {
            lastError = "Réponse vide renvoyée par " + model + ".";
            break;
          }
          return { text: text, model: model };
        }

        var errDetail = "";
        try {
          var errJson = await res.json();
          errDetail = (errJson && errJson.error && errJson.error.message) || res.statusText || "";
        } catch (_e) {
          errDetail = res.statusText || "";
        }
        errDetail = redactSecret(errDetail, apiKey);

        if (res.status === 401 || res.status === 403) {
          throw new Error("Clé API Gemini refusée (" + res.status + ") : " + errDetail);
        }

        if (res.status === 429 || res.status === 503) {
          lastError = model + " indisponible (" + res.status + ") : " + errDetail;
          if (attempt === 0) {
            await delay(550 + Math.floor(Math.random() * 350));
            continue;
          }
          break; // Modèle suivant
        }

        if (res.status === 404 || res.status === 400) {
          lastError = model + " (" + res.status + ") : " + errDetail;
          break; // Modèle suivant
        }

        throw new Error("Erreur API Gemini (" + res.status + ") : " + errDetail);
      }
    }

    throw new Error(redactSecret(lastError, apiKey));
  }

  async function callBackendChat(message, historySnapshot) {
    var res = await fetch(state.config.chatEndpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        message: message,
        history: historySnapshot,
        context: readLiveContext()
      })
    });
    if (!res.ok) {
      throw new Error("Erreur serveur chat (" + res.status + ")");
    }
    var data = await res.json();
    var rawReply = data.reply || data.answer || data.text || "";
    return {
      text: String(rawReply),
      model: data.model || "backend",
      quickActions: Array.isArray(data.quick_actions) ? data.quick_actions : null
    };
  }

  async function callBackendHelp(question) {
    var res = await fetch(state.config.helpEndpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        question: question,
        context: readLiveContext()
      })
    });
    if (!res.ok) {
      throw new Error("Erreur serveur aide (" + res.status + ")");
    }
    var data = await res.json();
    return {
      text: String(data.answer || data.reply || data.text || ""),
      model: data.model || "backend"
    };
  }

  /* ------------------------------------------------------------------ */
  /* Construction & Mise à jour du Shadow DOM                           */
  /* ------------------------------------------------------------------ */

  function mountWidget() {
    if (state.mounted) return;
    var existingHost = document.getElementById(HOST_ID);
    if (existingHost) {
      state.host = existingHost;
      state.shadow = existingHost.shadowRoot || existingHost.attachShadow({ mode: "open" });
      state.shadow.innerHTML = "";
    } else {
      state.host = document.createElement("div");
      state.host.id = HOST_ID;
      var bodyCS = global.getComputedStyle ? global.getComputedStyle(document.body) : null;
      var padTop = bodyCS ? (parseFloat(bodyCS.paddingTop) || 0) : 0;
      var padLeft = bodyCS ? (parseFloat(bodyCS.paddingLeft) || 0) : 0;
      var padRight = bodyCS ? (parseFloat(bodyCS.paddingRight) || 0) : 0;
      var extraStyle = "";
      if (padTop > 0) extraStyle += " margin-top: -" + padTop + "px; margin-bottom: " + padTop + "px;";
      if (padLeft > 0 || padRight > 0) extraStyle += " margin-left: -" + padLeft + "px; width: calc(100% + " + (padLeft + padRight) + "px);";
      state.host.style.cssText = "display: block; width: 100%; flex: 0 0 auto; align-self: flex-start; position: sticky; top: 0; left: 0; right: 0; z-index: 9990; box-sizing: border-box; line-height: normal; font-size: 16px; height: auto; min-height: 0;" + extraStyle;
      state.shadow = state.host.attachShadow({ mode: "open" });
      document.body.prepend(state.host);
    }

    var styleEl = document.createElement("style");
    styleEl.textContent = STYLES;
    state.shadow.appendChild(styleEl);

    var root = document.createElement("div");
    root.className = "ghw-root";
    root.innerHTML =
      '<div class="ghw-dock">' +
      '  <button type="button" class="ghw-fab" data-action="open-help" title="Manuel d\'utilisation">❓ Aide</button>' +
      '  <button type="button" class="ghw-fab ghw-fab--gemini" data-action="open-chat" title="Assistant Gemini">✨ Gemini</button>' +
      "</div>" +
      '<div class="ghw-backdrop" data-action="close-all"></div>' +
      /* Modale Aide */
      '<section class="ghw-modal" role="dialog" aria-modal="true" aria-label="Manuel d\'utilisation">' +
      '  <header class="ghw-header">' +
      '    <div class="ghw-title-wrap">' +
      '      <h2 class="ghw-title" data-ref="helpTitle"></h2>' +
      '      <p class="ghw-subtitle" data-ref="helpSubtitle"></p>' +
      "    </div>" +
      '    <div class="ghw-header-actions">' +
      '      <button type="button" class="ghw-btn" data-action="open-chat">✨ Ouvrir Gemini</button>' +
      '      <button type="button" class="ghw-btn ghw-btn--icon" data-action="close-all" aria-label="Fermer">✕</button>' +
      "    </div>" +
      "  </header>" +
      '  <div class="ghw-modal-body">' +
      '    <div class="ghw-summary" data-ref="helpSummary"></div>' +
      '    <div class="ghw-cards" data-ref="helpCards"></div>' +
      '    <div class="ghw-help-ask">' +
      '      <div class="ghw-help-ask-title">' +
      "        <span>🤖 Mini-assistant sur le manuel</span>" +
      '        <span class="ghw-badge" data-ref="helpModelBadge" style="display:none;"></span>' +
      "      </div>" +
      '      <div class="ghw-chips" data-ref="helpQuickQuestions"></div>' +
      '      <div class="ghw-input-row">' +
      '        <input type="text" class="ghw-input" data-ref="helpInput" placeholder="Posez une question sur le fonctionnement..." />' +
      '        <button type="button" class="ghw-btn ghw-btn--primary" data-action="send-help">Demander</button>' +
      "      </div>" +
      '      <div class="ghw-help-answer" data-ref="helpAnswer"></div>' +
      "    </div>" +
      "  </div>" +
      "</section>" +
      /* Panneau Chat Gemini */
      '<aside class="ghw-drawer" role="dialog" aria-modal="true" aria-label="Chat Gemini">' +
      '  <header class="ghw-header">' +
      '    <div class="ghw-title-wrap">' +
      '      <h2 class="ghw-title" data-ref="chatTitle">✨ Gemini</h2>' +
      '      <p class="ghw-subtitle" data-ref="chatSubtitle"></p>' +
      "    </div>" +
      '    <div class="ghw-header-actions">' +
      '      <button type="button" class="ghw-btn" data-ref="keyToggleBtn" data-action="toggle-key" title="Configurer la clé API Gemini">🔑 Clé API</button>' +
      '      <button type="button" class="ghw-btn ghw-btn--icon" data-action="reset-chat" title="Réinitialiser la conversation">↻</button>' +
      '      <button type="button" class="ghw-btn ghw-btn--icon" data-action="close-all" aria-label="Fermer">✕</button>' +
      "    </div>" +
      "  </header>" +
      '  <div class="ghw-model-bar">' +
      '    <span class="ghw-badge" data-ref="chatModelBadge">Modèle : auto</span>' +
      '    <select class="ghw-select" data-ref="modelSelect" title="Sélectionner le modèle prioritaire"></select>' +
      "  </div>" +
      '  <div class="ghw-key-drawer" data-ref="keyDrawer">' +
      '    <p class="ghw-key-note">Clé stockée localement (localStorage) et transmise via en-tête <code>x-goog-api-key</code>.</p>' +
      '    <div class="ghw-input-row">' +
      '      <input type="password" class="ghw-input" data-ref="keyInput" autocomplete="off" placeholder="AIza..." />' +
      '      <button type="button" class="ghw-btn ghw-btn--primary" data-action="save-key">Enregistrer</button>' +
      '      <button type="button" class="ghw-btn ghw-btn--danger" data-action="delete-key">Suppr.</button>' +
      "    </div>" +
      "  </div>" +
      '  <div class="ghw-messages" data-ref="chatMessages"></div>' +
      '  <div class="ghw-quick-wrap" data-ref="chatQuickActions"></div>' +
      '  <footer class="ghw-composer">' +
      '    <button type="button" class="ghw-btn ghw-btn--icon" data-ref="micBtn" data-action="toggle-mic" title="Dictée vocale (fr-FR)">🎤</button>' +
      '    <textarea class="ghw-textarea" rows="1" data-ref="chatInput" placeholder="Écrivez votre message... (Entrée pour envoyer)"></textarea>' +
      '    <button type="button" class="ghw-btn ghw-btn--primary" data-ref="chatSendBtn" data-action="send-chat">Envoyer</button>' +
      "  </footer>" +
      "</aside>";

    state.shadow.appendChild(root);
    cacheRefs(root);
    bindEvents(root);
    populateModelSelect();
    state.mounted = true;
    setVisible(state.dockVisible !== false);
  }

  function cacheRefs(root) {
    var refs = root.querySelectorAll("[data-ref]");
    state.els = {
      dock: root.querySelector(".ghw-dock"),
      backdrop: root.querySelector(".ghw-backdrop"),
      modal: root.querySelector(".ghw-modal"),
      drawer: root.querySelector(".ghw-drawer")
    };
    for (var i = 0; i < refs.length; i++) {
      state.els[refs[i].getAttribute("data-ref")] = refs[i];
    }
  }

  function populateModelSelect() {
    var sel = state.els.modelSelect;
    if (!sel) return;
    sel.innerHTML = "";
    var autoOpt = document.createElement("option");
    autoOpt.value = "auto";
    autoOpt.textContent = "Auto (chaîne fallback)";
    sel.appendChild(autoOpt);

    for (var i = 0; i < MODEL_FALLBACK_CHAIN.length; i++) {
      var opt = document.createElement("option");
      opt.value = MODEL_FALLBACK_CHAIN[i];
      opt.textContent = MODEL_FALLBACK_CHAIN[i];
      sel.appendChild(opt);
    }
    sel.value = state.selectedModel;
  }

  function bindEvents(root) {
    root.addEventListener("click", function (ev) {
      var target = ev.target.closest("[data-action]");
      if (!target) return;
      var action = target.getAttribute("data-action");
      if (action === "open-help") {
        openHelp();
      } else if (action === "open-chat") {
        openChat();
      } else if (action === "close-all") {
        close();
      } else if (action === "toggle-key") {
        toggleKeyDrawer();
      } else if (action === "save-key") {
        handleSaveKey();
      } else if (action === "delete-key") {
        handleDeleteKey();
      } else if (action === "reset-chat") {
        resetChat();
      } else if (action === "send-chat") {
        submitChat(state.els.chatInput.value);
      } else if (action === "send-help") {
        submitHelpQuestion(state.els.helpInput.value);
      } else if (action === "toggle-mic") {
        toggleVoiceDictation();
      }
    });

    state.els.modelSelect.addEventListener("change", function () {
      state.selectedModel = state.els.modelSelect.value || "auto";
      updateModelBadge();
    });

    state.els.chatInput.addEventListener("keydown", function (ev) {
      if (ev.key === "Enter" && !ev.shiftKey && !ev.isComposing) {
        ev.preventDefault();
        submitChat(state.els.chatInput.value);
      }
    });

    state.els.chatInput.addEventListener("input", function () {
      autoResizeTextarea(state.els.chatInput);
    });

    state.els.helpInput.addEventListener("keydown", function (ev) {
      if (ev.key === "Enter" && !ev.shiftKey && !ev.isComposing) {
        ev.preventDefault();
        submitHelpQuestion(state.els.helpInput.value);
      }
    });

    if (!state.keydownBound) {
      state.keydownBound = true;
      document.addEventListener("keydown", function (ev) {
        if (ev.key === "Escape" && state.activePanel) {
          if (state.keyDrawerOpen) {
            state.keyDrawerOpen = false;
            state.els.keyDrawer.classList.remove("is-open");
            return;
          }
          close();
        }
      });
    }

    // Vérifier support Web Speech API
    var SpeechRec = global.SpeechRecognition || global.webkitSpeechRecognition;
    if (!SpeechRec && state.els.micBtn) {
      state.els.micBtn.disabled = true;
      state.els.micBtn.title = "Dictée vocale non supportée par ce navigateur";
    }
  }

  function autoResizeTextarea(el) {
    el.style.height = "auto";
    el.style.height = Math.min(el.scrollHeight, 120) + "px";
  }

  /* ------------------------------------------------------------------ */
  /* Rendu dynamique selon la config                                    */
  /* ------------------------------------------------------------------ */

  function renderConfigIntoUI() {
    if (!state.mounted) return;
    var cfg = state.config;
    var isClient = cfg.mode === "client";

    // En-têtes
    state.els.helpTitle.textContent = "📘 Manuel — " + cfg.appName;
    state.els.helpSubtitle.textContent = cfg.appSubtitle;
    state.els.chatTitle.textContent = "✨ Gemini — " + cfg.appName;
    state.els.chatSubtitle.textContent = cfg.appSubtitle;

    // Résumé et cartes du manuel
    if (cfg.manual.summary) {
      state.els.helpSummary.textContent = cfg.manual.summary;
      state.els.helpSummary.style.display = "block";
    } else {
      state.els.helpSummary.style.display = "none";
    }

    state.els.helpCards.innerHTML = "";
    for (var i = 0; i < cfg.manual.sections.length; i++) {
      var sec = cfg.manual.sections[i] || {};
      var card = document.createElement("article");
      card.className = "ghw-card";

      var h3 = document.createElement("h3");
      h3.className = "ghw-card-title";
      h3.textContent = (sec.icon ? sec.icon + " " : "") + (sec.title || "Section");
      card.appendChild(h3);

      var ul = document.createElement("ul");
      ul.className = "ghw-card-list";
      var items = Array.isArray(sec.items) ? sec.items : [];
      for (var j = 0; j < items.length; j++) {
        var li = document.createElement("li");
        li.textContent = String(items[j]);
        ul.appendChild(li);
      }
      card.appendChild(ul);
      state.els.helpCards.appendChild(card);
    }

    // Questions rapides du manuel
    state.els.helpQuickQuestions.innerHTML = "";
    var qList = cfg.manual.quickQuestions || [];
    for (var k = 0; k < qList.length; k++) {
      (function (qText) {
        var chip = document.createElement("button");
        chip.type = "button";
        chip.className = "ghw-chip";
        chip.textContent = qText;
        chip.addEventListener("click", function () {
          state.els.helpInput.value = qText;
          submitHelpQuestion(qText);
        });
        state.els.helpQuickQuestions.appendChild(chip);
      })(String(qList[k]));
    }

    // Visibilité configuration Clé API et sélecteur de modèle
    state.els.keyToggleBtn.style.display = isClient ? "inline-flex" : "none";
    state.els.modelSelect.style.display = isClient ? "inline-block" : "none";
    if (!isClient) {
      state.keyDrawerOpen = false;
      state.els.keyDrawer.classList.remove("is-open");
    }

    updateKeyButtonStatus();
    updateModelBadge();

    if (state.history.length === 0) {
      state.currentQuickActions = cfg.quickActions.slice();
      renderChatMessages();
      renderQuickActions();
    }
  }

  function updateKeyButtonStatus() {
    if (!state.els.keyToggleBtn || state.config.mode !== "client") return;
    var hasKey = Boolean(getStoredApiKey());
    state.els.keyToggleBtn.textContent = hasKey ? "🔑 Clé OK" : "🔑 Clé API";
    state.els.keyToggleBtn.classList.toggle("ghw-badge--ok", hasKey);
    state.els.keyToggleBtn.classList.toggle("ghw-badge--warn", !hasKey);
  }

  function updateModelBadge() {
    var badge = state.els.chatModelBadge;
    if (!badge) return;
    if (state.lastUsedModel) {
      badge.textContent = "Modèle : " + state.lastUsedModel;
    } else if (state.config.mode === "backend") {
      badge.textContent = "Modèle : serveur";
    } else {
      badge.textContent = "Modèle : " + state.selectedModel;
    }
  }

  function toggleKeyDrawer() {
    if (state.config.mode !== "client") return;
    state.keyDrawerOpen = !state.keyDrawerOpen;
    state.els.keyDrawer.classList.toggle("is-open", state.keyDrawerOpen);
    if (state.keyDrawerOpen) {
      state.els.keyInput.value = "";
      state.els.keyInput.placeholder = getStoredApiKey() ? "Clé enregistrée (saisir pour remplacer)" : "AIza...";
      state.els.keyInput.focus();
    }
  }

  function handleSaveKey() {
    var val = state.els.keyInput.value;
    if (!val || !val.trim()) return;
    saveApiKey(val);
    state.els.keyInput.value = "";
    state.keyDrawerOpen = false;
    state.els.keyDrawer.classList.remove("is-open");
    updateKeyButtonStatus();
  }

  function handleDeleteKey() {
    clearApiKey();
    state.els.keyInput.value = "";
    updateKeyButtonStatus();
  }

  /* ------------------------------------------------------------------ */
  /* Chat Multi-tours & Mini-assistant Manuel                           */
  /* ------------------------------------------------------------------ */

  function renderChatMessages() {
    var box = state.els.chatMessages;
    box.innerHTML = "";

    if (state.history.length === 0) {
      var welcome = document.createElement("div");
      welcome.className = "ghw-msg ghw-msg--model";
      var wb = document.createElement("div");
      wb.className = "ghw-bubble";
      wb.innerHTML = renderSafeMarkdown(
        "Bonjour ! Je suis l'assistant **Gemini** de **" +
          state.config.appName +
          "**. Posez une question ou utilisez une suggestion ci-dessous."
      );
      welcome.appendChild(wb);
      box.appendChild(welcome);
      return;
    }

    for (var i = 0; i < state.history.length; i++) {
      var msg = state.history[i];
      var item = document.createElement("div");
      item.className = "ghw-msg ghw-msg--" + (msg.role === "user" ? "user" : "model");
      if (msg.isError) item.className += " ghw-msg--error";

      var bubble = document.createElement("div");
      bubble.className = "ghw-bubble";
      if (msg.role === "user") {
        bubble.textContent = msg.text;
      } else {
        bubble.innerHTML = renderSafeMarkdown(msg.text);
      }
      item.appendChild(bubble);

      if (msg.model) {
        var meta = document.createElement("div");
        meta.className = "ghw-msg-meta";
        meta.textContent = msg.model;
        item.appendChild(meta);
      }

      box.appendChild(item);
    }

    if (state.isSendingChat) {
      var loading = document.createElement("div");
      loading.className = "ghw-msg ghw-msg--model";
      var lb = document.createElement("div");
      lb.className = "ghw-bubble";
      lb.textContent = "Réflexion en cours…";
      loading.appendChild(lb);
      box.appendChild(loading);
    }

    box.scrollTop = box.scrollHeight;
  }

  function renderQuickActions() {
    var wrap = state.els.chatQuickActions;
    wrap.innerHTML = "";
    var actions = state.currentQuickActions || [];
    for (var i = 0; i < actions.length; i++) {
      (function (label) {
        var btn = document.createElement("button");
        btn.type = "button";
        btn.className = "ghw-chip";
        btn.textContent = label;
        btn.addEventListener("click", function () {
          submitChat(label);
        });
        wrap.appendChild(btn);
      })(String(actions[i]));
    }
  }

  function resetChat() {
    state.history = [];
    state.lastUsedModel = null;
    state.currentQuickActions = state.config.quickActions.slice();
    updateModelBadge();
    renderChatMessages();
    renderQuickActions();
  }

  async function submitChat(rawText) {
    var text = String(rawText || "").trim();
    if (!text || state.isSendingChat) return;

    state.els.chatInput.value = "";
    autoResizeTextarea(state.els.chatInput);

    var historySnapshot = state.history
      .filter(function (m) {
        return !m.isError;
      })
      .map(function (m) {
        return { role: m.role, text: m.text };
      });

    state.history.push({ role: "user", text: text });
    state.isSendingChat = true;
    state.els.chatSendBtn.disabled = true;
    renderChatMessages();

    try {
      var replyText = "";
      var usedModel = "";
      var nextActions = null;

      if (state.config.mode === "backend") {
        var bRes = await callBackendChat(text, historySnapshot);
        replyText = bRes.text;
        usedModel = bRes.model;
        nextActions = bRes.quickActions;
      } else {
        var contents = historySnapshot.map(function (m) {
          return {
            role: m.role === "model" ? "model" : "user",
            parts: [{ text: m.text }]
          };
        });
        contents.push({ role: "user", parts: [{ text: text }] });

        var cRes = await callGeminiClient(contents, true);
        replyText = cRes.text;
        usedModel = cRes.model;
      }

      var extracted = extractQuickActions(replyText, nextActions || state.config.quickActions);
      state.lastUsedModel = usedModel;
      updateModelBadge();

      state.history.push({
        role: "model",
        text: extracted.text || "Réponse vide.",
        model: usedModel
      });
      state.currentQuickActions = nextActions && nextActions.length ? nextActions : extracted.actions;
    } catch (err) {
      var safeMsg = redactSecret(err && err.message ? err.message : String(err), getStoredApiKey());
      state.history.push({
        role: "model",
        text: "**Erreur :** " + safeMsg,
        isError: true
      });
    } finally {
      state.isSendingChat = false;
      state.els.chatSendBtn.disabled = false;
      renderChatMessages();
      renderQuickActions();
    }
  }

  async function submitHelpQuestion(rawQuestion) {
    var question = String(rawQuestion || "").trim();
    if (!question || state.isSendingHelp) return;

    var ansEl = state.els.helpAnswer;
    var badgeEl = state.els.helpModelBadge;
    state.isSendingHelp = true;
    ansEl.classList.add("is-visible");
    ansEl.innerHTML = "<em>Recherche dans le manuel…</em>";

    try {
      var result;
      if (state.config.mode === "backend") {
        result = await callBackendHelp(question);
      } else {
        result = await callGeminiClient(
          [{ role: "user", parts: [{ text: "Question sur le manuel : " + question }] }],
          false
        );
      }
      ansEl.innerHTML = renderSafeMarkdown(result.text || "Aucune réponse.");
      if (result.model) {
        badgeEl.textContent = result.model;
        badgeEl.style.display = "inline-flex";
      }
    } catch (err) {
      var safeMsg = redactSecret(err && err.message ? err.message : String(err), getStoredApiKey());
      ansEl.innerHTML = renderSafeMarkdown("**Erreur :** " + safeMsg);
    } finally {
      state.isSendingHelp = false;
    }
  }

  /* ------------------------------------------------------------------ */
  /* Dictée vocale Web Speech API (fr-FR)                               */
  /* ------------------------------------------------------------------ */

  function toggleVoiceDictation() {
    var SpeechRec = global.SpeechRecognition || global.webkitSpeechRecognition;
    if (!SpeechRec) return;

    if (state.isRecording && state.recognition) {
      state.recognition.stop();
      return;
    }

    var rec = new SpeechRec();
    rec.lang = "fr-FR";
    rec.interimResults = true;
    rec.continuous = false;
    state.recognition = rec;
    state.isRecording = true;
    state.els.micBtn.classList.add("ghw-btn--recording");

    var baseText = state.els.chatInput.value ? state.els.chatInput.value.trim() + " " : "";

    rec.onresult = function (event) {
      var transcript = "";
      for (var i = 0; i < event.results.length; i++) {
        transcript += event.results[i][0].transcript;
      }
      state.els.chatInput.value = baseText + transcript;
      autoResizeTextarea(state.els.chatInput);
    };

    rec.onerror = function () {
      stopVoiceUI();
    };

    rec.onend = function () {
      stopVoiceUI();
    };

    try {
      rec.start();
    } catch (_err) {
      stopVoiceUI();
    }
  }

  function stopVoiceUI() {
    state.isRecording = false;
    state.recognition = null;
    if (state.els.micBtn) {
      state.els.micBtn.classList.remove("ghw-btn--recording");
    }
  }

  /* ------------------------------------------------------------------ */
  /* API Publique                                                       */
  /* ------------------------------------------------------------------ */

  function openHelp() {
    if (!state.mounted) init({});
    if (state.dockVisible === false) return;
    state.activePanel = "help";
    state.els.backdrop.classList.add("is-open");
    state.els.drawer.classList.remove("is-open");
    state.els.modal.classList.add("is-open");
  }

  function openChat() {
    if (!state.mounted) init({});
    if (state.dockVisible === false) return;
    state.activePanel = "chat";
    state.els.backdrop.classList.add("is-open");
    state.els.modal.classList.remove("is-open");
    state.els.drawer.classList.add("is-open");
    updateKeyButtonStatus();
    setTimeout(function () {
      if (state.els.chatInput) state.els.chatInput.focus();
    }, 60);
  }

  function close() {
    if (!state.mounted) return;
    state.activePanel = null;
    state.keyDrawerOpen = false;
    state.els.backdrop.classList.remove("is-open");
    state.els.modal.classList.remove("is-open");
    state.els.drawer.classList.remove("is-open");
    state.els.keyDrawer.classList.remove("is-open");
  }

  function init(config) {
    state.config = normalizeConfig(config);
    var apply = function () {
      mountWidget();
      renderConfigIntoUI();
    };
    if (document.body) {
      apply();
    } else {
      document.addEventListener("DOMContentLoaded", apply, { once: true });
    }
    return global.GeminiHelpWidget;
  }

  function setVisible(visible) {
    state.dockVisible = Boolean(visible);
    if (!state.mounted || !state.els || !state.els.dock || !state.host) return;
    if (state.dockVisible) {
      state.host.style.display = "block";
      state.els.dock.classList.remove("is-hidden");
      document.documentElement.style.setProperty("--ghw-bar-height", state.host.offsetHeight + "px");
    } else {
      state.host.style.display = "none";
      state.els.dock.classList.add("is-hidden");
      document.documentElement.style.setProperty("--ghw-bar-height", "0px");
      close();
    }
  }

  global.GeminiHelpWidget = {
    init: init,
    openHelp: openHelp,
    openChat: openChat,
    close: close,
    setVisible: setVisible
  };
})(typeof window !== "undefined" ? window : globalThis);
