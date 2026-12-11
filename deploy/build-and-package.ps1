# EmPilot - Build & Package for Enterprise Self-Hosting
# Usage: .\deploy\build-and-package.ps1 -ServerUrl "http://192.168.1.10:8000"

param(
    [Parameter(Mandatory=$true)]
    [string]$ServerUrl
)

$Root = Split-Path $PSScriptRoot -Parent
$Chrome = "C:\Program Files\Google\Chrome\Application\chrome.exe"
$ExtDir = "$Root\.output\chrome-mv3"
$KeyFile = "$Root\extension.pem"
$StaticDir = "$Root\backend\app\static"
$Version = (Get-Content "$Root\package.json" | ConvertFrom-Json).version

Write-Host "Building EmPilot v$Version for $ServerUrl"

# 1. Build extension
Set-Location $Root
npm run build
if ($LASTEXITCODE -ne 0) { Write-Error "Build failed"; exit 1 }

# 2. Pack as .crx
& $Chrome --pack-extension="$ExtDir" --pack-extension-key="$KeyFile" --no-message-box
Start-Sleep -Seconds 2
Copy-Item "$Root\.output\chrome-mv3.crx" "$StaticDir\empilot.crx" -Force
Write-Host "Packed empilot.crx"

# 3. Write update_manifest.xml with correct server URL and version
$manifest = @"
<?xml version='1.0' encoding='UTF-8'?>
<gupdate xmlns='http://www.google.com/update2/response' protocol='2.0'>
  <app appid='jfnmdcocfabfnhkfdgcpfnnfpcneepoe'>
    <updatecheck codebase='$ServerUrl/ext/empilot.crx' version='$Version' />
  </app>
</gupdate>
"@
Set-Content "$StaticDir\update_manifest.xml" $manifest -Encoding utf8
Write-Host "Updated update_manifest.xml"

# 4. Write .reg file with correct server URL
$reg = @"
Windows Registry Editor Version 5.00

[HKEY_LOCAL_MACHINE\SOFTWARE\Policies\Google\Chrome\ExtensionInstallForcelist]
"1"="jfnmdcocfabfnhkfdgcpfnnfpcneepoe;$ServerUrl/ext/update_manifest.xml"
"@
Set-Content "$PSScriptRoot\empilot-install.reg" $reg -Encoding unicode
Write-Host "Updated empilot-install.reg"

Write-Host ""
Write-Host "Done. Next steps:"
Write-Host "  1. Start your backend: cd backend && uvicorn app.main:app --host 0.0.0.0 --port 8000"
Write-Host "  2. Give deploy\empilot-install.reg to IT - run as Administrator on each machine"
Write-Host "  3. Chrome will silently install EmPilot on next launch"
