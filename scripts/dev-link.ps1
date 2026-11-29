# Thin wrapper: the logic lives in dev-link.mjs so both shells behave the same.
$ErrorActionPreference = 'Stop'
& node (Join-Path $PSScriptRoot 'dev-link.mjs') @args
exit $LASTEXITCODE