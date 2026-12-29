# Bootstrap digest-engine + digest-state (private repos). Requires: gh (logged in), git, python 3.12+.
# Run from the engine\ folder:  powershell -ExecutionPolicy Bypass -File bootstrap\bootstrap.ps1
$ErrorActionPreference = 'Stop'
$OutputEncoding = [Text.UTF8Encoding]::new($false)

$EngineName = if ($env:ENGINE_NAME) { $env:ENGINE_NAME } else { 'digest-engine' }
$StateName  = if ($env:STATE_NAME)  { $env:STATE_NAME }  else { 'digest-state' }
$Here = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$Template = Join-Path $Here 'state-template'
if (!(Test-Path $Template)) { $Template = (Resolve-Path (Join-Path $Here '..\state-template')).Path }
$Py = if ($env:PYTHON) { $env:PYTHON } elseif (Test-Path "$Here\.venv\Scripts\python.exe") { "$Here\.venv\Scripts\python.exe" } else { 'python' }

function Read-Secret([string]$Prompt) {
    $s = Read-Host -AsSecureString $Prompt
    [Runtime.InteropServices.Marshal]::PtrToStringBSTR([Runtime.InteropServices.Marshal]::SecureStringToBSTR($s))
}
function Read-Default([string]$Prompt, [string]$Default) {
    $v = Read-Host "$Prompt [$Default]"; if ([string]::IsNullOrWhiteSpace($v)) { $Default } else { $v }
}
function Check { if ($LASTEXITCODE -ne 0) { throw "command failed ($LASTEXITCODE)" } }

gh auth status *> $null; Check
$Owner = (gh api user -q .login); Check
Write-Host "Owner: $Owner"

$Pass = Read-Secret 'Passphrase (min 12 chars)'
if ($Pass -ne (Read-Secret 'Repeat passphrase')) { throw 'Passphrases differ' }
$Tz       = Read-Default 'Timezone' 'Asia/Kolkata'

$E = "$Owner/$EngineName"; $S = "$Owner/$StateName"
gh repo view $E *> $null; if ($LASTEXITCODE -ne 0) { gh repo create $E --private -d 'Personal digest engine'; Check }
gh repo view $S *> $null; if ($LASTEXITCODE -ne 0) { gh repo create $S --private -d 'Personal digest state (encrypted)'; Check }

$Work = Join-Path ([IO.Path]::GetTempPath()) ("digest-bootstrap-" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $Work | Out-Null
try {
    # state repo
    $StateDir = Join-Path $Work 'state'
    Copy-Item -Recurse $Template $StateDir
    Push-Location $Here
    $Pass | & $Py -m digest_engine init-state --dir $StateDir --passphrase-stdin; Check
    Pop-Location
    Push-Location $StateDir
    git init -q -b main; git add -A; git commit -qm 'init digest-state'; Check
    git remote add origin "https://github.com/$S.git"; git push -q -u origin main; Check
    Pop-Location

    # engine repo
    $EngDir = Join-Path $Work 'engine'
    robocopy $Here $EngDir /E /XD .git node_modules .venv __pycache__ local-state .pytest_cache /XF *.db pairing-code.txt /NFL /NDL /NJH /NJS /NP | Out-Null
    Push-Location $EngDir
    git init -q -b main; git add -A; git commit -qm 'init digest-engine'; Check
    git remote add origin "https://github.com/$E.git"; git push -q -u origin main; Check
    Pop-Location
} finally {
    Remove-Item -Recurse -Force $Work -ErrorAction SilentlyContinue
}

Write-Host @"

Create two fine-grained tokens at https://github.com/settings/personal-access-tokens/new :
  1) STATE_TOKEN: repo $StateName only, Contents: Read and write.  (Engine uses it.)
  2) ENGINE_DISPATCH_TOKEN: repo $EngineName only, Contents: Read and write.  (Relay uses it to dispatch.)
A third token for the extension (repo $StateName, Contents: Read and write) is entered in the extension only.
"@
$StateToken = Read-Secret 'Paste STATE_TOKEN'
$Dispatch   = Read-Secret 'Paste ENGINE_DISPATCH_TOKEN'

gh secret set STATE_TOKEN -R $E -b $StateToken; Check
gh secret set DIGEST_PASSPHRASE -R $E -b $Pass; Check
gh variable set STATE_REPO   -R $E -b $S; Check
gh variable set TZ           -R $E -b $Tz; Check
gh secret set ENGINE_DISPATCH_TOKEN -R $S -b $Dispatch; Check
gh variable set ENGINE_REPO -R $S -b $E; Check
Remove-Variable Pass, StateToken, Dispatch

Write-Host "`nDone. See the README to set up optional AI summaries on $E."
Write-Host 'Pairing code (paste into the extension):'
Push-Location $Here
& $Py -m digest_engine pairing-code $Owner $StateName $EngineName
Pop-Location
