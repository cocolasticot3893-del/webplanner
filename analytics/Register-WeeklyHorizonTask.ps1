<#
.SYNOPSIS
    Enregistre une tâche planifiée Windows hebdomadaire (dimanche 21h30) pour
    mettre à jour `athlete_horizon.duckdb` et `data/horizon_snapshot.json`.

.DESCRIPTION
    Par défaut, le script fonctionne en mode simulation (`-DryRun` actif tant que
    `-Apply` n'est pas explicitement fourni) afin de ne jamais modifier le
    Planificateur de tâches Windows sans validation explicite de l'utilisateur.

.PARAMETER Apply
    Enregistre réellement la tâche planifiée dans Windows Task Scheduler.

.PARAMETER TaskName
    Nom de la tâche planifiée (défaut : WebPlanner-Horizon-WeeklySync).

.EXAMPLE
    .\Register-WeeklyHorizonTask.ps1
    Affiche la configuration prévue sans modifier le système (mode DryRun par défaut).

.EXAMPLE
    .\Register-WeeklyHorizonTask.ps1 -Apply
    Enregistre la tâche planifiée hebdomadaire pour chaque dimanche à 21h30.
#>
[CmdletBinding(SupportsShouldProcess = $true, ConfirmImpact = 'Medium')]
param(
    [switch]$Apply,
    [ValidatePattern('^[A-Za-z0-9._-]+$')]
    [string]$TaskName = 'WebPlanner-Horizon-WeeklySync'
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$BatchPath = Join-Path $ScriptDir 'Sync-HorizonNow.bat'

if (-not (Test-Path -LiteralPath $BatchPath)) {
    throw "Script batch introuvable : $BatchPath"
}

$Action = New-ScheduledTaskAction `
    -Execute 'cmd.exe' `
    -Argument "/c `"$BatchPath`"" `
    -WorkingDirectory $ScriptDir

$Trigger = New-ScheduledTaskTrigger `
    -Weekly `
    -DaysOfWeek Sunday `
    -At '21:30'

$Settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -StartWhenAvailable `
    -ExecutionTimeLimit (New-TimeSpan -Minutes 20)

$Principal = New-ScheduledTaskPrincipal `
    -UserId $env:USERNAME `
    -LogonType Interactive `
    -RunLevel Limited

if (-not $Apply) {
    Write-Host "[DRY-RUN] Aucune modification appliquee au Planificateur de taches Windows." -ForegroundColor Yellow
    Write-Host "  TaskName   : $TaskName"
    Write-Host "  Schedule   : Chaque dimanche a 21:30 (StartWhenAvailable = True)"
    Write-Host "  Execute    : cmd.exe /c `"$BatchPath`""
    Write-Host "  WorkingDir : $ScriptDir"
    Write-Host "  Pour enregistrer reellement la tache, relancez avec : .\Register-WeeklyHorizonTask.ps1 -Apply"
    exit 0
}

if ($PSCmdlet.ShouldProcess($TaskName, "Enregistrer la tache planifiee hebdomadaire (Dimanche 21:30)")) {
    Register-ScheduledTask `
        -TaskName $TaskName `
        -Action $Action `
        -Trigger $Trigger `
        -Settings $Settings `
        -Principal $Principal `
        -Description "Synchronisation hebdomadaire DuckDB + export horizon_snapshot.json pour WebPlanner." `
        -Force | Out-Null

    Write-Host "[OK] Tache planifiee '$TaskName' enregistree (chaque dimanche a 21:30)." -ForegroundColor Green
}
