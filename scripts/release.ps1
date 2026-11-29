# Thin wrapper: the logic lives in release.mjs so both shells behave the same.
$ErrorActionPreference = 'Stop'
& node (Join-Path $PSScriptRoot 'release.mjs') @args
exit $LASTEXITCODE