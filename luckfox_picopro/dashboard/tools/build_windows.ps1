$ErrorActionPreference = "Stop"
Set-Location (Join-Path $PSScriptRoot "..")
$Godot = if ($env:GODOT) { $env:GODOT } else { "godot" }
New-Item -ItemType Directory -Force dist/windows | Out-Null
& $Godot --headless --path . --editor --import --quit
if ($LASTEXITCODE -ne 0) { throw "Asset import failed" }
& $Godot --headless --path . --script tests/smoke.gd
if ($LASTEXITCODE -ne 0) { throw "Tests failed" }
& $Godot --headless --path . --export-release "Windows Desktop" dist/windows/NEUMA.exe
if ($LASTEXITCODE -ne 0) { throw "Export failed" }
Compress-Archive -Path dist/windows/* -DestinationPath dist/NEUMA-Windows-x64.zip -Force
