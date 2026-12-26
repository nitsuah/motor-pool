# model-node.ps1 - run only a local model on this machine, for another machine's 9router.
#
#   .\scripts\model-node.ps1 -Check                   # show the GPU, the model it gets and the download size; change nothing
#   .\scripts\model-node.ps1                          # start it, reachable from this machine only
#   .\scripts\model-node.ps1 -RouterIp 192.168.1.10   # start it for the 9router at that address (run as Administrator)
#   .\scripts\model-node.ps1 -Stop                    # stop it; the downloaded model stays
#
# Models by video memory: config/device-profiles.json "model_nodes". Pick another one with -Model and -Context.
# Works in Windows PowerShell 5.1 and PowerShell 7. Needs Docker Desktop and an NVIDIA GPU.
param(
    [switch]$Check,
    [switch]$Stop,
    [string]$RouterIp,
    [string]$Model,
    [int]$Context = 0,
    [int]$Port = 11435,
    [int]$VramMB = -1
)

$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$envFile = Join-Path $root '.env.model-node'
$compose = @('compose', '--env-file', $envFile, '-f', (Join-Path $root 'config\docker-compose.model-node.yml'))
$rule = 'motor-pool model node'

function Stop-WithMessage([string]$Text) { Write-Host $Text -ForegroundColor Red; exit 1 }
function Invoke-Docker {
    & docker @args
    if ($LASTEXITCODE -ne 0) { Stop-WithMessage "docker $($args[0]) failed (exit $LASTEXITCODE)" }
}

if ($Stop) {
    if (-not (Test-Path $envFile)) { Stop-WithMessage 'No model node was set up here.' }
    Invoke-Docker @compose down
    exit 0
}

if ($RouterIp) {
    $address = $null
    if (-not [System.Net.IPAddress]::TryParse($RouterIp, [ref]$address) -or $address.AddressFamily -ne 'InterNetwork' -or $address.ToString() -ne $RouterIp) {
        Stop-WithMessage "-RouterIp must be one IPv4 address, not '$RouterIp'"
    }
}

$gpu = 'given by -VramMB'
if ($VramMB -lt 0) {
    $line = $null
    try { $line = (& nvidia-smi --query-gpu=name,memory.total --format=csv,noheader,nounits 2>$null | Select-Object -First 1) } catch { $line = $null }
    if (-not $line) { Stop-WithMessage 'No NVIDIA GPU found (nvidia-smi gave no answer). A model node needs one.' }
    $parts = $line -split ',\s*'
    $gpu = $parts[0]
    $VramMB = [int]$parts[1]
}

$nodes = (Get-Content (Join-Path $root 'config\device-profiles.json') -Raw | ConvertFrom-Json).model_nodes
$pick = $nodes | Where-Object { $VramMB -ge $_.vram_mb_min } | Sort-Object vram_mb_min -Descending | Select-Object -First 1
if (-not $pick -and -not $Model) { Stop-WithMessage "$gpu has $VramMB MB of video memory; the smallest preset needs $(($nodes | Measure-Object vram_mb_min -Minimum).Minimum) MB. Use -Model to choose one yourself." }
$size = 'unknown size'
if (-not $Model) { $Model = $pick.model; $size = "$($pick.download_gb) GB" }
if ($Model -notmatch '^[A-Za-z0-9][A-Za-z0-9._:/-]*$') { Stop-WithMessage "Not a model name: $Model" }
if ($Context -le 0) { $Context = if ($pick) { [int]$pick.context } else { 32768 } }

Write-Host "GPU:      $gpu ($VramMB MB)"
Write-Host "Model:    $Model ($size to download)"
Write-Host "Context:  $Context tokens"
if ($Check) { exit 0 }

$admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if ($RouterIp -and -not $admin) { Stop-WithMessage 'Opening the port for another machine changes the Windows firewall. Run this again as Administrator.' }

# The token is made once and stays in .env.model-node (git ignores it). It is never printed.
$token = $null
if (Test-Path $envFile) { $token = (Get-Content $envFile | Where-Object { $_ -match '^MODEL_NODE_TOKEN=[0-9a-f]{64}$' } | Select-Object -First 1) -replace '^MODEL_NODE_TOKEN=', '' }
if (-not $token) {
    $bytes = New-Object byte[] 32
    $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
    $rng.GetBytes($bytes)
    $rng.Dispose()
    $token = -join ($bytes | ForEach-Object { $_.ToString('x2') })
}
$bind = if ($RouterIp) { '0.0.0.0' } else { '127.0.0.1' }
$lines = @("MODEL_NODE_TOKEN=$token", "MODEL_NODE_BIND=$bind", "MODEL_NODE_PORT=$Port", "MODEL_NODE_CONTEXT=$Context")
[IO.File]::WriteAllText($envFile, (($lines -join "`n") + "`n"))

Invoke-Docker @compose up -d --wait
Write-Host "Downloading $Model (skipped when it is already here) ..."
Invoke-Docker @compose exec -T ollama ollama pull $Model

if ($RouterIp) {
    Get-NetFirewallRule -DisplayName $rule -ErrorAction SilentlyContinue | Remove-NetFirewallRule
    New-NetFirewallRule -DisplayName $rule -Direction Inbound -Action Allow -Protocol TCP -LocalPort $Port -RemoteAddress $RouterIp -Profile Private | Out-Null
}

# Ask it something through the gate, as the router will.
$body = @{ model = $Model; max_tokens = 256; messages = @(@{ role = 'user'; content = 'Reply with the word ready.' }) } | ConvertTo-Json -Depth 4
$watch = [Diagnostics.Stopwatch]::StartNew()
try {
    $reply = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/v1/chat/completions" -Method Post -ContentType 'application/json' -Headers @{ Authorization = "Bearer $token" } -Body $body -TimeoutSec 900
} catch { Stop-WithMessage "The model did not answer: $($_.Exception.Message)" }
if (-not $reply.choices) { Stop-WithMessage 'The model answered without a reply.' }
Write-Host ("Answered in {0:n0} s (the first answer includes loading the model)." -f $watch.Elapsed.TotalSeconds) -ForegroundColor Green
# How much of the model is on the GPU. Anything but "100% GPU" is slow.
Invoke-Docker @compose exec -T ollama ollama ps

$self = '127.0.0.1'
if ($RouterIp) { $self = '<this machine''s IP address>' }
Write-Host ''
Write-Host 'Add it in the 9router dashboard as an OpenAI-compatible provider:'
Write-Host "  Base URL:  http://${self}:$Port/v1"
Write-Host "  API key:   MODEL_NODE_TOKEN in $envFile"
Write-Host "  Model:     $Model"
