# Build and register Neothais Flick-12 for Windows. Run from an elevated PowerShell
# (registration writes to HKLM) on a machine with Rust (MSVC toolchain) installed:
#
#   powershell -ExecutionPolicy Bypass -File native\shells\windows-tsf\install.ps1
#   powershell -ExecutionPolicy Bypass -File native\shells\windows-tsf\install.ps1 -Uninstall
param([switch]$Uninstall)
$ErrorActionPreference = 'Stop'

$dest = Join-Path $env:ProgramFiles 'Neothais'
$dll = Join-Path $dest 'neothais_tsf.dll'

if ($Uninstall) {
    if (Test-Path $dll) { & regsvr32.exe /s /u $dll; if ($LASTEXITCODE) { throw "regsvr32 /u failed ($LASTEXITCODE)" } }
    Write-Host "Unregistered. Remove $dest after signing out (apps may still have the DLL loaded)."
    return
}

$native = Resolve-Path (Join-Path $PSScriptRoot '..\..')
$repo = Resolve-Path (Join-Path $native '..')
Push-Location $native
try { cargo build --release -p neothais-tsf; if ($LASTEXITCODE) { throw 'cargo build failed' } }
finally { Pop-Location }

New-Item -ItemType Directory -Force $dest | Out-Null
# A DLL already loaded by running apps cannot be overwritten; rename it out of the way.
if (Test-Path $dll) { Move-Item -Force $dll "$dll.old-$(Get-Date -Format yyyyMMddHHmmss)" }
Copy-Item (Join-Path $native 'target\release\neothais_tsf.dll') $dll
Copy-Item (Join-Path $repo 'methods\flick12-ja-pc\data\mozc-oss.ntjd') $dest -Force
Copy-Item (Join-Path $repo 'methods\flick12-ja-pc\data\LICENSE-mozc-dictionary.txt') $dest -Force

& regsvr32.exe /s $dll
if ($LASTEXITCODE) { throw "regsvr32 failed ($LASTEXITCODE)" }
Write-Host "Installed to $dest."
Write-Host "Add it under Settings > Time & language > Language & region > Japanese > Language options > Keyboards,"
Write-Host "or switch to it with Win+Space."
