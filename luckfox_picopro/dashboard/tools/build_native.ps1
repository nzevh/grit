$ErrorActionPreference = "Stop"
Set-Location (Join-Path $PSScriptRoot "../native")
if (!(Test-Path "godot-cpp/.git")) {
    git clone --depth 1 --branch godot-4.4.1-stable https://github.com/godotengine/godot-cpp.git godot-cpp
    if ($LASTEXITCODE -ne 0) { throw "godot-cpp clone failed" }
}
foreach ($target in @("template_debug","template_release")) {
    python -m SCons build_profile="$PWD/build_profile.json" platform=windows target=$target arch=x86_64 -j 4
    if ($LASTEXITCODE -ne 0) { throw "Native build failed" }
}
Copy-Item ../addons/neuma_native/neuma.gdextension.template ../addons/neuma_native/neuma.gdextension -Force
