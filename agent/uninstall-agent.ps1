$ErrorActionPreference = 'Stop'

$TaskName = 'AgyQuotaPushAgent'
$LauncherExe = Join-Path (Split-Path -Parent $MyInvocation.MyCommand.Path) 'run-hidden.exe'

$Existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if ($Existing) {
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
    Write-Host "Removed scheduled task '$TaskName'."
} else {
    Write-Host "Scheduled task '$TaskName' was not registered."
}

if (Test-Path $LauncherExe) {
    Remove-Item $LauncherExe -Force
}
