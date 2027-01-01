# Builds play-watch.exe from the source beside it and registers the task AutodevPlayWatch:
# no window, no sound, starts at sign-in. It turns the quiet switch on while a game is played.
# Running this again rebuilds it and replaces the registration. What it does: play-watch.cs.
# Rollback: & .\install-play-watch.ps1 -Remove
param([switch]$BuildOnly, [switch]$Remove, [string]$OutDir, [string]$StateDir)
$ErrorActionPreference = 'Stop'

$TaskName = 'AutodevPlayWatch'
$Base = Join-Path $env:USERPROFILE '.claude\autodev'
if (-not $OutDir) { $OutDir = Join-Path $Base 'pc-balance' }
if (-not $StateDir) { $StateDir = Join-Path $Base 'state' }
$Exe = Join-Path $OutDir 'play-watch.exe'
$Csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'

if (-not $BuildOnly) {
    if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
        Stop-ScheduledTask -TaskName $TaskName
        if ($Remove) { Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false }
    }
    # Ending the task can leave the program behind: end this build's own watcher by pid.
    Get-Process play-watch -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $Exe } | ForEach-Object { Stop-Process -Id $_.Id -Force; $_.WaitForExit(5000) | Out-Null }
    if ($Remove) {
        # One last short run without a game gives lowered programs their priority back.
        $file = Join-Path $StateDir 'PC-QUIET.md'
        if ((Test-Path $file) -and (Get-Content $file -Raw).Contains('<!-- set by play-watch -->')) { Write-Host "left in place, delete it if no game runs: $file" }
        elseif ((Test-Path $Exe) -and -not (Test-Path $file)) { Start-Process $Exe -ArgumentList "--state `"$StateDir`" --seconds 2 --every-ms 1000" -Wait }
        Write-Host "removed $TaskName"
        return
    }
}

New-Item -ItemType Directory -Force $OutDir | Out-Null
# winexe: a program without a console, so no window can appear.
$New = "$Exe.new"
$out = & $Csc /nologo /target:winexe /platform:x64 /optimize+ /r:System.Web.Extensions.dll /r:System.Windows.Forms.dll "/out:$New" (Join-Path $PSScriptRoot 'play-watch.cs')
if ($LASTEXITCODE -ne 0) { throw "build failed: $out" }
# The file of a program that just ended stays locked for a moment.
for ($i = 1; ; $i++) {
    try { Move-Item -LiteralPath $New -Destination $Exe -Force; break }
    catch { if ($i -ge 40) { throw }; Start-Sleep -Milliseconds 500 }
}
Write-Host "built $Exe"
if ($BuildOnly) { return }

$action = New-ScheduledTaskAction -Execute $Exe -Argument "--state `"$StateDir`"" -WorkingDirectory $OutDir
$trigger = @(
    (New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"),
    # Every 5 minutes as well: a running watcher ignores it, an ended one starts again.
    (New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 5))
)
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
    -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -Priority 7
$started = Get-Date
Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -Force `
    -Description 'Turns the quiet switch on while a game is played and off about 10 minutes after. Lowers the priority of programs the fleet started.' | Out-Null
Start-ScheduledTask -TaskName $TaskName
$status = Join-Path $StateDir 'pc-play.json'
for ($i = 0; $i -lt 40 -and -not ((Test-Path $status) -and (Get-Item $status).LastWriteTime -gt $started); $i++) { Start-Sleep -Milliseconds 500 }
Write-Host "task state: $((Get-ScheduledTask -TaskName $TaskName).State)"
Get-Content $status
