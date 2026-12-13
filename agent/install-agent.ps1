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
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class Program {
    const uint GENERIC_ALL = 0x10000000u;
    const uint CREATE_NO_WINDOW = 0x08000000u;
    const int STARTF_USESHOWWINDOW = 0x00000001;
    const uint INFINITE = 0xFFFFFFFFu;

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct STARTUPINFO {
        public int cb;
        public string lpReserved;
        public string lpDesktop;
        public string lpTitle;
        public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
        public short wShowWindow, cbReserved2;
        public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct PROCESS_INFORMATION {
        public IntPtr hProcess;
        public IntPtr hThread;
        public int dwProcessId;
        public int dwThreadId;
    }

    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern IntPtr CreateDesktopW(string name, IntPtr dev, IntPtr mode, int flags, uint access, IntPtr sa);

    [DllImport("user32.dll", SetLastError = true)]
    static extern bool CloseDesktop(IntPtr hDesktop);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool CreateProcessW(
        string app, StringBuilder cmdLine, IntPtr pa, IntPtr ta, bool inherit,
        uint flags, IntPtr env, string cwd, ref STARTUPINFO si, out PROCESS_INFORMATION pi);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern uint WaitForSingleObject(IntPtr handle, uint ms);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetExitCodeProcess(IntPtr handle, out uint code);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool CloseHandle(IntPtr handle);

    static string Quote(string s) {
        return "\"" + s.Replace("\"", "\\\"") + "\"";
    }

    public static int Main(string[] args) {
        if (args.Length < 2) return 2;
        const string deskName = "AgyQuotaHidden";
        IntPtr hDesk = CreateDesktopW(deskName, IntPtr.Zero, IntPtr.Zero, 0, GENERIC_ALL, IntPtr.Zero);
        try {
            var si = new STARTUPINFO();
            si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
            si.dwFlags = STARTF_USESHOWWINDOW;
            si.wShowWindow = 0;
            if (hDesk != IntPtr.Zero) {
                si.lpDesktop = "WinSta0\\" + deskName;
            }
            var cmdLine = new StringBuilder(Quote(args[0]) + " " + Quote(args[1]));
            PROCESS_INFORMATION pi;
            if (!CreateProcessW(args[0], cmdLine, IntPtr.Zero, IntPtr.Zero, false,
                CREATE_NO_WINDOW, IntPtr.Zero, null, ref si, out pi)) {
                return Marshal.GetLastWin32Error();
            }
            try {
                WaitForSingleObject(pi.hProcess, INFINITE);
                uint code = 0;
                GetExitCodeProcess(pi.hProcess, out code);
                return (int)code;
            } finally {
                CloseHandle(pi.hThread);
                CloseHandle(pi.hProcess);
            }
        } finally {
            if (hDesk != IntPtr.Zero) CloseDesktop(hDesk);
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
