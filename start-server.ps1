$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot

$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) { throw "Node.js 22 LTS (or newer compatible LTS) must be installed first." }
$major = [int]((& node -p "process.versions.node.Split('.')[0]"))
if ($major -lt 22) { throw "Please install Node.js 22 LTS or newer. Detected: $(& node --version)" }

if (-not (Test-Path ".env")) {
  throw "The .env file is missing. Copy .env.example to .env and set unique JWT_SECRET, BOOTSTRAP_ADMIN_USERNAME and BOOTSTRAP_ADMIN_PASSWORD values."
}

Write-Host "Installing dependencies..."
npm install
Write-Host "Building the dashboard..."
npm run build
Write-Host "Starting the central inventory server on port 8091..."
npm run server
