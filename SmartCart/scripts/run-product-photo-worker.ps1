param([Parameter(Mandatory = $true)][string]$NodeExecutable)

$project = Split-Path -Parent $PSScriptRoot
$logDirectory = Join-Path $project 'logs'
$logFile = Join-Path $logDirectory 'catalog-photos.log'
[void](New-Item -ItemType Directory -Path $logDirectory -Force)

Push-Location -LiteralPath $project
try {
  & $NodeExecutable '.\node_modules\tsx\dist\cli.mjs' '.\scripts\backfill-product-photos.ts' --resume --minutes 25 2>&1 |
    ForEach-Object { Write-Output $_; Add-Content -LiteralPath $logFile -Value "[$(Get-Date -Format o)] $_" -Encoding UTF8 }
  exit $LASTEXITCODE
} finally {
  Pop-Location
}
