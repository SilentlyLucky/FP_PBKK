# Run PromptLab with Docker Desktop on Windows PowerShell.
#   .\tools\docker.ps1          build and start (first run creates .env.container)
#   .\tools\docker.ps1 stop     stop containers, keep data
#   .\tools\docker.ps1 logs     follow web and worker logs
#   .\tools\docker.ps1 status   show service status
#   .\tools\docker.ps1 down     remove containers, keep data volumes
param([string]$Command = "up")
$ErrorActionPreference = "Stop"

Set-Location (Join-Path $PSScriptRoot "..")
$EnvFile = ".env.container"
$ComposeArgs = @("compose", "--env-file", $EnvFile, "-f", "compose.yaml")
if (Test-Path "compose.workspace.yaml") { $ComposeArgs += @("-f", "compose.workspace.yaml") }

if (-not (Get-Command docker -ErrorAction SilentlyContinue)) {
  Write-Error "Docker tidak ditemukan. Pasang Docker Desktop dulu."
}

function Invoke-Compose([string[]]$Rest) {
  & docker @ComposeArgs @Rest
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}

function Initialize-EnvFile {
  if (-not (Test-Path $EnvFile)) {
    Copy-Item ".env.container.example" $EnvFile
    Write-Host "Membuat $EnvFile dari contoh."
  }
  $lines = Get-Content $EnvFile
  $current = $lines | Where-Object { $_ -match '^PROMPTLAB_POSTGRES_PASSWORD=' }
  if (-not $current -or $current -match '=replace-with-64-hex-characters$' -or $current -match '=$') {
    $bytes = New-Object byte[] 32
    [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
    $password = ($bytes | ForEach-Object { $_.ToString("x2") }) -join ""
    if ($current) {
      $lines = $lines | ForEach-Object {
        if ($_ -match '^PROMPTLAB_POSTGRES_PASSWORD=') { "PROMPTLAB_POSTGRES_PASSWORD=$password" } else { $_ }
      }
    } else {
      $lines += "PROMPTLAB_POSTGRES_PASSWORD=$password"
    }
    Set-Content -Path $EnvFile -Value $lines -Encoding ascii
    Write-Host "Password database dibuat otomatis di $EnvFile."
  }
}

switch ($Command) {
  "up" {
    Initialize-EnvFile
    Invoke-Compose @("up", "-d", "--build", "--wait")
    $portLine = Get-Content $EnvFile | Where-Object { $_ -match '^PROMPTLAB_WEB_PORT=' } | Select-Object -First 1
    $port = if ($portLine) { $portLine.Split("=", 2)[1] } else { "3000" }
    if (-not $port) { $port = "3000" }
    Write-Host "PromptLab siap di http://127.0.0.1:$port"
  }
  "stop" { Invoke-Compose @("stop") }
  "logs" { Invoke-Compose @("logs", "-f", "web", "worker") }
  "status" { Invoke-Compose @("ps") }
  "down" { Invoke-Compose @("down") }
  default { Write-Error "Perintah tidak dikenal: $Command (pakai up, stop, logs, status, down)" }
}
