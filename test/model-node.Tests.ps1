# model-node.ps1 -Check picks a model by video memory and changes nothing.
$script = Join-Path $PSScriptRoot '..' 'scripts' 'model-node.ps1'
function Assert-Check([string]$Name, [string[]]$Arguments, [int]$ExitCode, [string]$Expected) {
    $output = (& pwsh -NoProfile -File $script @Arguments *>&1 | Out-String)
    if ($LASTEXITCODE -eq $ExitCode -and $output -match [regex]::Escape($Expected)) { Write-Host "[PASS] $Name"; return }
    Write-Host "[FAIL] $Name (exit $LASTEXITCODE)`n$output"
    $global:failed++
}
$global:failed = 0
Assert-Check '16 GB card' @('-Check', '-VramMB', '16376') 0 'UD-IQ3_XXS'
Assert-Check '24 GB card' @('-Check', '-VramMB', '24564') 0 'UD-Q3_K_XL'
Assert-Check '8 GB card' @('-Check', '-VramMB', '8192') 0 'mimo-v2.6:9b'
Assert-Check 'too small a card' @('-Check', '-VramMB', '6000') 1 'smallest preset needs 7900 MB'
Assert-Check 'own model on a small card' @('-Check', '-VramMB', '6000', '-Model', 'llama3.2:3b') 0 'llama3.2:3b'
Assert-Check 'a router address that is a range' @('-Check', '-VramMB', '16376', '-RouterIp', '0.0.0.0/0') 1 'must be one IPv4 address'
Assert-Check 'a model name with shell characters' @('-Check', '-VramMB', '16376', '-Model', 'x; y') 1 'Not a model name'
if (Test-Path (Join-Path $PSScriptRoot '..' '.env.model-node')) { Write-Host '[FAIL] -Check wrote .env.model-node'; $global:failed++ }
if ($global:failed) { exit 1 }
