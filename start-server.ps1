$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot

$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) { throw "Node.js 22 LTS (or newer compatible LTS) must be installed first." }
$major = [int]((& node -p "process.versions.node.split('.')[0]"))
if ($major -lt 22) { throw "Please install Node.js 22 LTS or newer. Detected: $(& node --version)" }

if (-not (Test-Path ".env")) {
  throw "The .env file is missing. Copy .env.example to .env and set unique JWT_SECRET, BOOTSTRAP_ADMIN_USERNAME and BOOTSTRAP_ADMIN_PASSWORD values."
}

$npm = Get-Command npm.cmd -ErrorAction SilentlyContinue
if (-not $npm) { throw "npm.cmd was not found. Reinstall Node.js 22 LTS or newer with npm included." }

Write-Host "Installing dependencies..."
& $npm.Source install
if ($LASTEXITCODE -ne 0) { throw "npm install failed with exit code $LASTEXITCODE" }

Write-Host "Building the dashboard..."
& $npm.Source run build
if ($LASTEXITCODE -ne 0) { throw "Dashboard build failed with exit code $LASTEXITCODE" }

$port = if ($env:PORT) { $env:PORT } else { "8091" }
Write-Host "Starting the central inventory server on port $port..."
& $npm.Source run server
if ($LASTEXITCODE -ne 0) { throw "Inventory server exited with code $LASTEXITCODE" }
