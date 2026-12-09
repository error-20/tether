# TETHER Windows wrapper: forwards to scripts/tether.sh inside WSL.
#   .\scripts\tether.ps1 up | demo | test | status | verify | report | down
# `up` also opens node station/lan-proxy.js in a new window (phones/iPad reach https://<this-pc>:9443/).
param([Parameter(ValueFromRemainingArguments = $true)] [string[]] $Rest)

$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$drive = $repo.Substring(0, 1).ToLower()
$wslRepo = "/mnt/$drive" + ($repo.Substring(2) -replace '\\', '/')
$distro = if ($env:TETHER_DISTRO) { $env:TETHER_DISTRO } else { 'Ubuntu' }

if (-not $Rest -or $Rest.Count -eq 0) { $Rest = @('help') }
$cmd = $Rest[0]

if ($cmd -eq 'up') {
  $proxy = Join-Path $repo 'station\lan-proxy.js'
  if (Test-Path $proxy) {
    Write-Host '[tether] starting station/lan-proxy.js in a new window'
    Start-Process -FilePath node -ArgumentList @($proxy) -WorkingDirectory $repo
  }
}

& wsl.exe -d $distro --cd $wslRepo -- bash scripts/tether.sh @Rest
exit $LASTEXITCODE
