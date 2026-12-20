<#
.SYNOPSIS
  Read the OAuth client credentials the installed Gemini desktop app is using.

.DESCRIPTION
  Some Google accounts are restricted to a single OAuth client and reject every other
  client at the token exchange (403 access_denied / "Account Restricted"). The client the
  official desktop app is allowed to use is not stored in a readable config file and is
  not a literal in any binary: it is assembled at runtime and only exists inside the
  process while a sign-in or token refresh is in flight.

  This script scans the memory of running Gemini.exe processes for an OAuth token request
  and prints the client_id / client_secret pair it finds. Open the app and trigger a sign-in
  (or let it refresh) first, then run this. Nothing is written to disk by default.

  Output is a credential. Treat it like a password: it authorises token requests for your
  own Google account, and it is personal to your installation.

.PARAMETER Json
  Emit JSON instead of a human-readable summary.

.PARAMETER NoSecret
  Print clientId only. Use this when you need the id for a bug report.

.EXAMPLE
  pwsh -NoProfile -File scripts/win32-extract-oauth-client.ps1

.EXAMPLE
  pwsh -NoProfile -File scripts/win32-extract-oauth-client.ps1 -Json
#>
[CmdletBinding()]
param(
  [switch]$Json,
  [switch]$NoSecret
)

$ErrorActionPreference = 'Stop'

if (-not $IsWindows -and $PSVersionTable.PSVersion.Major -ge 6) {
  throw 'This script targets Windows; the Gemini desktop app is Windows-only.'
}

$procs = @(Get-Process -Name Gemini -ErrorAction SilentlyContinue)
if ($procs.Count -eq 0) {
  throw 'No Gemini process is running. Start the Gemini desktop app, sign in (or let it refresh), then retry.'
}

# The token request is form-encoded and always carries client_id and client_secret adjacently,
# so the whole pair is matched: a bare id in a UI string cannot be mistaken for a credential.
# Live memory is read through a small inline C# helper: PowerShell has no managed API for
# ReadProcessMemory, and shipping a binary is out of scope for this repository.
if (-not ('OAuthClientScanner' -as [type])) {
  Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;

public static class OAuthClientScanner {
    [DllImport("kernel32", SetLastError = true)]
    static extern IntPtr OpenProcess(int access, bool inherit, int pid);
    [DllImport("kernel32", SetLastError = true)]
    static extern bool ReadProcessMemory(IntPtr proc, IntPtr addr, byte[] buffer, IntPtr size, out IntPtr read);
    [DllImport("kernel32", SetLastError = true)]
    static extern int VirtualQueryEx(IntPtr proc, IntPtr addr, out MEMORY_BASIC_INFORMATION info, IntPtr length);
    [DllImport("kernel32", SetLastError = true)]
    static extern bool CloseHandle(IntPtr handle);

    [StructLayout(LayoutKind.Sequential)]
    struct MEMORY_BASIC_INFORMATION {
        public IntPtr BaseAddress;
        public IntPtr AllocationBase;
        public uint AllocationProtect;
        public uint Alignment1;
        public IntPtr RegionSize;
        public uint State;
        public uint Protect;
        public uint Type;
        public uint Alignment2;
    }

    const int PROCESS_QUERY_INFORMATION = 0x0400;
    const int PROCESS_VM_READ = 0x0010;
    const uint MEM_COMMIT = 0x1000;
    const uint PAGE_NOACCESS = 0x01;
    const uint PAGE_GUARD = 0x100;

    public static List<string> Scan(int pid) {
        var hits = new List<string>();
        IntPtr h = OpenProcess(PROCESS_QUERY_INFORMATION | PROCESS_VM_READ, false, pid);
        if (h == IntPtr.Zero) return hits;
        var re = new Regex("client_id=(\\d+-[a-z0-9]+\\.apps\\.googleusercontent\\.com)&client_secret=(GOCSPX-[A-Za-z0-9_\\-]+)");
        long addr = 0;
        MEMORY_BASIC_INFORMATION info;
        try {
            while (addr < 0x7FFFFFFFFFFF) {
                if (VirtualQueryEx(h, new IntPtr(addr), out info, new IntPtr(Marshal.SizeOf(typeof(MEMORY_BASIC_INFORMATION)))) == 0) break;
                long size = info.RegionSize.ToInt64();
                bool readable = info.State == MEM_COMMIT && info.Protect != PAGE_NOACCESS
                                && (info.Protect & PAGE_GUARD) == 0 && size > 0 && size < 256L * 1024 * 1024;
                if (readable) {
                    var buffer = new byte[size];
                    IntPtr read;
                    if (ReadProcessMemory(h, info.BaseAddress, buffer, new IntPtr(size), out read) && read.ToInt64() > 0) {
                        string chunk = Encoding.ASCII.GetString(buffer, 0, (int)read.ToInt64());
                        foreach (Match m in re.Matches(chunk)) {
                            string pair = m.Groups[1].Value + " " + m.Groups[2].Value;
                            if (!hits.Contains(pair)) hits.Add(pair);
                        }
                    }
                }
                addr += size;
            }
        } finally {
            CloseHandle(h);
        }
        return hits;
    }
}
'@
}

$results = New-Object System.Collections.Generic.List[string]
foreach ($p in $procs) {
  foreach ($hit in [OAuthClientScanner]::Scan($p.Id)) { if (-not $results.Contains($hit)) { $results.Add($hit) } }
}

if ($results.Count -eq 0) {
  Write-Error ('No OAuth client credentials found in ' + $procs.Count + ' Gemini process(es). Open the app and sign in (or switch account) so it performs a token request, then run this again within a minute or two.')
  exit 1
}

$first = $results[0] -split ' '
$clientId = $first[0]
$clientSecret = $first[1]

if ($Json) {
  [pscustomobject]@{
    clientId     = $clientId
    clientSecret = if ($NoSecret) { $null } else { $clientSecret }
    candidates   = $results.Count
  } | ConvertTo-Json -Compress
} else {
  if ($results.Count -gt 1) {
    Write-Host ('Found ' + $results.Count + ' distinct pairs; showing the first.') -ForegroundColor Yellow
  }
  Write-Host ('clientId     : ' + $clientId)
  if ($NoSecret) {
    Write-Host  'clientSecret : (suppressed by -NoSecret)'
  } else {
    Write-Host ('clientSecret : ' + $clientSecret)
  }
}
