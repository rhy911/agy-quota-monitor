$ErrorActionPreference = 'Stop'

$TaskName = 'AgyQuotaPushAgent'
$AgentDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$EnvFile = Join-Path $AgentDir '.env'
$AgentScript = Join-Path $AgentDir 'push-agent.mjs'
$LauncherExe = Join-Path $AgentDir 'run-hidden.exe'

if (-not (Test-Path $EnvFile)) {
    throw "Missing $EnvFile. Copy agent\.env.example to agent\.env and configure SERVER_URL and API_KEY first."
}

$NodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $NodeCmd) {
    throw 'Node.js was not found in PATH.'
}
$NodePath = $NodeCmd.Source

$CscPath = @(
    (Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'),
    (Join-Path $env:WINDIR 'Microsoft.NET\Framework\v4.0.30319\csc.exe')
) | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $CscPath) {
    throw 'Built-in .NET C# compiler (csc.exe) was not found.'
}

Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue

$TempCs = Join-Path $env:TEMP ("agy-run-hidden-" + [guid]::NewGuid().ToString('N') + '.cs')
$CsSource = @'
using System.Diagnostics;
public static class Program {
    public static int Main(string[] args) {
        if (args.Length < 2) return 2;
        var psi = new ProcessStartInfo {
            FileName = args[0],
            Arguments = "\"" + args[1].Replace("\"", "\\\"") + "\"",
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true
        };
        using (var p = Process.Start(psi)) {
            p.OutputDataReceived += delegate { };
            p.ErrorDataReceived += delegate { };
            p.BeginOutputReadLine();
            p.BeginErrorReadLine();
            p.WaitForExit();
            return p.ExitCode;
        }
    }
}
'@
try {
    [System.IO.File]::WriteAllText($TempCs, $CsSource, [System.Text.Encoding]::ASCII)
    & $CscPath /nologo /optimize+ /target:winexe "/out:$LauncherExe" $TempCs | Out-Null
    if ($LASTEXITCODE -ne 0) {
        throw "Failed to compile $LauncherExe (exit code $LASTEXITCODE)."
    }
} finally {
    if (Test-Path $TempCs) {
        Remove-Item $TempCs -Force -ErrorAction SilentlyContinue
    }
}

$Action = New-ScheduledTaskAction -Execute $LauncherExe -Argument "`"$NodePath`" `"$AgentScript`""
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
    -Trigger @($LogonTrigger, $RepeatTrigger) `
    -Settings $Settings `
    -Description 'Polls Google Antigravity /usage every 5 minutes and pushes to Home Server' `
    -Force | Out-Null

Start-ScheduledTask -TaskName $TaskName
Write-Host "Registered and started scheduled task '$TaskName' (every 5 minutes, no window)."
