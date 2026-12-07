set shell := ["pwsh.exe", "-NoLogo", "-NoProfile", "-Command"]

# Liste les commandes disponibles
default:
    @just --list

# Vérification rapide Python (lint + format + typage)
check:
    uv run ruff check .
    uv run ruff format --check .
    uv run ty check .

# Correction automatique lint + format Python
fix:
    uv run ruff check --fix .
    uv run ruff format .

# Tests Python
test-py *args="":
    uv run pytest -q {{args}}

# Tests JS natifs (PWAs)
test-js *args="":
    node --test {{args}}

# Génère un bundle d'audit plafonné à 450 Ko (ex: just bundle src/ 400 .py)
bundle target="." max_kb="450" ext="":
    uv run python C:\Workspace\00_INFRA\scripts\tools\make_bundle.py {{target}} --max-kb {{max_kb}} --ext "{{ext}}" --out audit_bundle.md

# Hygiène Git avant ou après session Antigravity
diff:
    git status -sb
    git diff --stat