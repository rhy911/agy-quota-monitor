$ErrorActionPreference = 'Stop'

$TaskName = 'AgyQuotaPushAgent'
$AgentDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$EnvFile = Join-Path $AgentDir '.env'
$AgentScript = Join-Path $AgentDir 'push-agent.mjs'
$OldVbsHelper = Join-Path $AgentDir 'run-hidden.vbs'

if (-not (Test-Path $EnvFile)) {
    throw "Missing $EnvFile. Copy agent\.env.example to agent\.env and configure SERVER_URL and API_KEY first."
}

$NodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $NodeCmd) {
    throw 'Node.js was not found in PATH.'
}
$NodePath = $NodeCmd.Source

if (Test-Path $OldVbsHelper) {
    Remove-Item $OldVbsHelper -Force
}

$Action = New-ScheduledTaskAction -Execute 'conhost.exe' -Argument "--headless `"$NodePath`" `"$AgentScript`""
$LogonTrigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$RepeatTrigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 5)
$LogonTrigger.Repetition = $RepeatTrigger.Repetition

$Settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -StartWhenAvailable `
    -ExecutionTimeLimit (New-TimeSpan -Minutes 2)

Register-ScheduledTask `
    -TaskName $TaskName `
    -Action $Action `
    -Trigger @($LogonTrigger, $RepeatTrigger) `
    -Settings $Settings `
    -Description 'Polls Google Antigravity /usage every 5 minutes and pushes to Home Server' `
    -Force | Out-Null

Start-ScheduledTask -TaskName $TaskName
Write-Host "Registered and started scheduled task '$TaskName' (every 5 minutes, headless)."
