$ErrorActionPreference = 'Stop'

$TaskName = 'AgyQuotaPushAgent'
$AgentDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$VbsHelper = Join-Path $AgentDir 'run-hidden.vbs'

$Existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if ($Existing) {
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
    Write-Host "Removed scheduled task '$TaskName'."
} else {
    Write-Host "Scheduled task '$TaskName' was not registered."
}

if (Test-Path $VbsHelper) {
    Remove-Item $VbsHelper -Force
}
