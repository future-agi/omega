# scripts/windows-ordinary-user.ps1 <program> [arguments]
# Runs a program as the same user without admin rights and without the right to make symbolic links, which is how
# most people run Omega on Windows. A CI runner has both, and passes where an ordinary user gets EPERM.
# For CI: it turns Developer Mode off while the program runs, and a run that is killed leaves it off.
# The program gets this process's environment, folder and output; its exit code is the exit code here.
$ErrorActionPreference = "Stop"
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;
public static class OrdinaryUser {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct StartupInfo { public int size; public string reserved, desktop, title; public int x, y, width, height, columns, rows, fill, flags; public short show, reservedSize; public IntPtr reservedData, input, output, error; }
  [StructLayout(LayoutKind.Sequential)]
  struct ProcessInfo { public IntPtr process, thread; public int processId, threadId; }
  [DllImport("advapi32", SetLastError = true)] static extern bool SaferCreateLevel(int scope, int level, int open, out IntPtr handle, IntPtr reserved);
  [DllImport("advapi32", SetLastError = true)] static extern bool SaferComputeTokenFromLevel(IntPtr level, IntPtr token, out IntPtr result, int flags, IntPtr reserved);
  [DllImport("advapi32", SetLastError = true)] static extern bool SaferCloseLevel(IntPtr level);
  [DllImport("advapi32", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool CreateProcessAsUserW(IntPtr token, string program, StringBuilder command, IntPtr processAttributes, IntPtr threadAttributes, bool inherit, int flags, IntPtr environment, string folder, ref StartupInfo start, out ProcessInfo info);
  [DllImport("kernel32", SetLastError = true)] static extern int WaitForSingleObject(IntPtr handle, int milliseconds);
  [DllImport("kernel32", SetLastError = true)] static extern bool GetExitCodeProcess(IntPtr process, out int code);
  [DllImport("kernel32")] static extern IntPtr GetStdHandle(int which);
  [DllImport("kernel32")] static extern bool SetHandleInformation(IntPtr handle, int mask, int flags);
  [DllImport("kernel32")] static extern bool CloseHandle(IntPtr handle);
  static void Check(bool ok) { if (!ok) throw new Win32Exception(Marshal.GetLastWin32Error()); }
  public static int Run(string command, string folder) {
    IntPtr level, token;
    Check(SaferCreateLevel(2, 0x20000, 1, out level, IntPtr.Zero)); // the user's scope, "normal user"
    Check(SaferComputeTokenFromLevel(level, IntPtr.Zero, out token, 0, IntPtr.Zero));
    SaferCloseLevel(level);
    var start = new StartupInfo();
    start.size = Marshal.SizeOf(typeof(StartupInfo));
    start.flags = 0x100; // use the three handles below
    start.input = GetStdHandle(-10); start.output = GetStdHandle(-11); start.error = GetStdHandle(-12);
    foreach (var handle in new[] { start.input, start.output, start.error }) SetHandleInformation(handle, 1, 1);
    ProcessInfo info;
    Check(CreateProcessAsUserW(token, null, new StringBuilder(command), IntPtr.Zero, IntPtr.Zero, true, 0, IntPtr.Zero, folder, ref start, out info));
    CloseHandle(token); CloseHandle(info.thread);
    WaitForSingleObject(info.process, -1);
    int code; Check(GetExitCodeProcess(info.process, out code)); CloseHandle(info.process);
    return code;
  }
}
'@

function Invoke-AsOrdinaryUser([string[]] $words) {
  $program = (Get-Command $words[0] -CommandType Application | Select-Object -First 1).Source
  $quoted = @($program) + @($words | Select-Object -Skip 1) | ForEach-Object {
    if ($_ -match '"') { throw "an argument with a double quote is not supported: $_" }
    if ($_ -match '\s' -or $_ -eq "") { '"' + ($_ -replace '(\\+)$', '$1$1') + '"' } else { $_ }
  }
  [OrdinaryUser]::Run(($quoted -join " "), (Get-Location).ProviderPath)
}

if ($args.Count -eq 0) { throw "usage: windows-ordinary-user.ps1 <program> [arguments]" }
# Developer Mode, which the CI image has on, lets every user make symbolic links. Most people do not have it.
$key = "HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\AppModelUnlock"
$name = "AllowDevelopmentWithoutDevLicense"
$developerMode = (Get-ItemProperty -Path $key -Name $name -ErrorAction SilentlyContinue).$name
$scratch = Join-Path ([IO.Path]::GetTempPath()) ("omega-ordinary-" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $scratch | Out-Null
try {
  if ($developerMode -eq 1) { Set-ItemProperty -Path $key -Name $name -Value 0 }
  $probe = Join-Path $scratch "probe.cjs"
  Set-Content -LiteralPath $probe -Encoding ascii -Value @(
    "try { require('node:fs').symlinkSync('there', require('node:path').join(__dirname, 'link')); }"
    "catch (error) { process.exit(error.code === 'EPERM' ? 0 : 2); }"
    "process.exit(1);"
  )
  $code = Invoke-AsOrdinaryUser @("node", $probe)
  if ($code -ne 0) { throw "the program would still be allowed to make symbolic links (probe exit code $code), so this run would prove nothing" }
  Write-Output "without admin rights, symbolic links refused: $($args -join ' ')"
  $code = Invoke-AsOrdinaryUser $args
} finally {
  if ($developerMode -eq 1) { Set-ItemProperty -Path $key -Name $name -Value 1 }
  Remove-Item -LiteralPath $scratch -Recurse -Force -ErrorAction SilentlyContinue
}
exit $code
