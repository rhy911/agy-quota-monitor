$ErrorActionPreference = 'Stop'

$TaskName = 'AgyQuotaPushAgent'
$AgentDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$EnvFile = Join-Path $AgentDir '.env'
$AgentScript = Join-Path $AgentDir 'push-agent.mjs'
$OldLauncher = Join-Path $AgentDir 'run-hidden.exe'

if (-not (Test-Path $EnvFile)) {
    throw "Missing $EnvFile. Copy agent\.env.example to agent\.env and configure SERVER_URL and API_KEY first."
}

$NodePath = (Get-Command node).Source

Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if (Test-Path $OldLauncher) {
    Remove-Item $OldLauncher -Force -ErrorAction SilentlyContinue
}

$Principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType S4U
$Action = New-ScheduledTaskAction -Execute $NodePath -Argument "`"$AgentScript`""
$LogonTrigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$RepeatTrigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 5)

$Settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -StartWhenAvailable `
    -ExecutionTimeLimit (New-TimeSpan -Minutes 2)

Register-ScheduledTask `
    -TaskName $TaskName `
    -Action $Action `
    -Principal $Principal `
    -Trigger @($LogonTrigger, $RepeatTrigger) `
    -Settings $Settings `
    -Description 'Polls Google Antigravity quota every 5 minutes and pushes to Home Server' `
    -Force | Out-Null

Start-ScheduledTask -TaskName $TaskName
Write-Host "Registered and started scheduled task '$TaskName' (every 5 minutes, Session 0 background)."
