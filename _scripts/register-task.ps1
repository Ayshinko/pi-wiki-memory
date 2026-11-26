# Register (or remove) the daily wiki job on Windows.
#   powershell -NoProfile -ExecutionPolicy Bypass -File _scripts/register-task.ps1
#   powershell -NoProfile -ExecutionPolicy Bypass -File _scripts/register-task.ps1 -Remove
param(
    [string]$WikiDir = (Join-Path $HOME "wiki"),
    [string]$Time = "20:00",      # 24h HH:mm
    [string]$TaskName = "Wiki Nightly",
    [switch]$Remove
)

$ErrorActionPreference = "Stop"
$WikiDir = (Resolve-Path $WikiDir).Path
$script = Join-Path $WikiDir "_scripts\update-wiki.mjs"
if (-not (Test-Path $script)) { Write-Error "not found: $script"; exit 1 }
if ($Time -notmatch '^\d{2}:\d{2}$') { Write-Error "-Time wants HH:mm, got $Time"; exit 1 }

if ($Remove) {
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
    Write-Host "removed task: $TaskName"
    exit 0
}

$node = (Get-Command node.exe).Source
$action = New-ScheduledTaskAction -Execute $node -Argument "`"$script`" --wiki-dir `"$WikiDir`""
$trigger = New-ScheduledTaskTrigger -Daily -At $Time
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::FromHours(2))
Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -Force | Out-Null

Write-Host "scheduled: $TaskName daily at $Time (runs late if the machine was off, because StartWhenAvailable)"
Write-Host "  check it once by hand: node `"$script`" --dry-run"
Write-Host "  remove later: powershell -File _scripts\register-task.ps1 -Remove"
