param([Parameter(Mandatory=$true)][ValidateSet('Verify','Android','Windows')][string]$Stage,
      [string]$BuildTicket, [string]$BuildAttempt)
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
$versions = Get-Content (Join-Path $repo 'version.json') -Raw | ConvertFrom-Json
$version = $versions.windows
if ($versions.android -ne $version) { throw 'This client release requires matching Android/Windows versions' }
$release = "D:\Artifacts\ClipCascade\releases\$version"
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$scratch = "D:\Temp\clipcascade-retry-$version\$Stage-$stamp-$PID"
New-Item -ItemType Directory -Force -Path $scratch, "$release\verification" | Out-Null
$env:TEMP = $scratch
$env:TMP = $scratch
$python = 'C:\Users\darka\AppData\Local\Programs\Python\Python311\python.exe'

function Assert-MobileNodeModules {
    param(
        [Parameter(Mandatory=$true)][string]$BasePython,
        [Parameter(Mandatory=$true)][string]$MobileDir
    )
    $check = @'
import json, pathlib, sys
mobile = pathlib.Path(sys.argv[1])
lock_path = mobile / "package-lock.json"
inst_path = mobile / "node_modules" / ".package-lock.json"
if not inst_path.is_file():
    sys.exit("node_modules/.package-lock.json is missing; run npm ci --include=dev in ClipCascade_Mobile/src")
expected = json.loads(lock_path.read_text(encoding="utf-8")).get("packages", {})
actual = json.loads(inst_path.read_text(encoding="utf-8")).get("packages", {})
for pkg_path, pkg in expected.items():
    if not pkg_path:
        continue
    if pkg_path not in actual:
        if pkg.get("optional"):
            continue
        sys.exit(f"Missing installed package {pkg_path}@{pkg.get('version')}; run npm ci --include=dev in ClipCascade_Mobile/src")
    if actual[pkg_path].get("version") != pkg.get("version"):
        sys.exit(f"Stale package {pkg_path} (installed {actual[pkg_path].get('version')}, lockfile {pkg.get('version')}); run npm ci --include=dev in ClipCascade_Mobile/src")
'@
    & $BasePython -B -c $check $MobileDir
    if ($LASTEXITCODE -ne 0) { throw "Mobile node_modules check failed; run npm ci --include=dev in ClipCascade_Mobile/src" }
}

function Initialize-DesktopVenv {
    param(
        [Parameter(Mandatory=$true)][string]$BasePython,
        [Parameter(Mandatory=$true)][string]$VenvPath,
        [Parameter(Mandatory=$true)][string]$RepoRoot,
        [switch]$IncludeBuildTools,
        [string]$FreezeOutput
    )
    if (Test-Path -LiteralPath $VenvPath) {
        throw "Venv path already exists: $VenvPath"
    }
    & $BasePython -m venv $VenvPath | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "Failed to create venv at $VenvPath (exit $LASTEXITCODE)" }
    $venvPython = Join-Path $VenvPath 'Scripts\python.exe'
    $req = Join-Path $RepoRoot 'ClipCascade_Desktop\src\requirements_win.txt'
    $constraints = Join-Path $RepoRoot 'ClipCascade_Desktop\src\constraints_win.txt'
    & $venvPython -m pip install --disable-pip-version-check -r $req -c $constraints | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "pip install requirements_win.txt failed (exit $LASTEXITCODE)" }
    if ($IncludeBuildTools) {
        & $venvPython -m pip install --disable-pip-version-check -c $constraints 'pyinstaller==6.21.0' 'pyinstaller-hooks-contrib==2026.6' | Out-Null
        if ($LASTEXITCODE -ne 0) { throw "pip install PyInstaller build tools failed (exit $LASTEXITCODE)" }
    }
    if ($FreezeOutput) {
        & $venvPython -m pip freeze --disable-pip-version-check | Set-Content -LiteralPath $FreezeOutput -Encoding UTF8
        if ($LASTEXITCODE -ne 0) { throw "pip freeze failed (exit $LASTEXITCODE)" }
    }
    return $venvPython
}

if ($Stage -eq 'Verify') {
    Assert-MobileNodeModules -BasePython $python -MobileDir "$repo\ClipCascade_Mobile\src"
    $venvPython = Initialize-DesktopVenv -BasePython $python -VenvPath "$scratch\venv" -RepoRoot $repo -FreezeOutput "$release\verification\desktop-venv-freeze-$stamp.txt"
    Push-Location "$repo\ClipCascade_Desktop\src"
    try {
        $ErrorActionPreference = 'Continue'
        & $venvPython -B -m unittest discover -s tests *> "$release\verification\desktop-tests-$stamp.log"
        $result = $LASTEXITCODE
        $ErrorActionPreference = 'Stop'
        if ($result -ne 0) { throw 'Desktop verification failed; inspect saved test log' }
    } finally { Pop-Location }
    Push-Location "$repo\ClipCascade_Mobile\src"
    try {
        $ErrorActionPreference = 'Continue'
        & node node_modules/jest/bin/jest.js --runInBand --silent --cacheDirectory "$scratch\jest" *> "$release\verification\mobile-tests-$stamp.log"
        $result = $LASTEXITCODE
        $ErrorActionPreference = 'Stop'
        if ($result -ne 0) { throw 'Mobile verification failed; inspect saved test log' }
    } finally { Pop-Location }
    & $venvPython -B "$repo\tools\verify_windows_clipboard.py" --read-only *> "$release\verification\native-acquisition-$stamp.json"
    if ($LASTEXITCODE -ne 0) { throw 'Native read-only clipboard acquisition verification failed' }
} elseif ($Stage -eq 'Android') {
    Assert-MobileNodeModules -BasePython $python -MobileDir "$repo\ClipCascade_Mobile\src"
    $env:JAVA_HOME = 'D:\Tools\jdk25-microsoft\jdk-25.0.5.1+2'
    $env:PATH = "$env:JAVA_HOME\bin;$env:PATH"
    $env:CMAKE_BUILD_PARALLEL_LEVEL = '2'
    $env:NINJA_NUM_JOBS = '2'
    $log = "$release\verification\android-build-$stamp.log"
    $ErrorActionPreference = 'Continue'
    if (-not $BuildTicket -or -not $BuildAttempt) { throw 'Android stage needs -BuildTicket and -BuildAttempt from coordinator-client gradle build-prepare' }
    $coordinator = Join-Path $env:LOCALAPPDATA 'Tools\llm-coordinator\bin\coordinator-client.exe'
    & $coordinator gradle run --project "$repo\ClipCascade_Mobile\src\android" --build-ticket $BuildTicket --build-attempt $BuildAttempt --owner-task "Verify native contracts and package Android $version" -- '-Dorg.gradle.java.installations.auto-detect=false' '-Dorg.gradle.java.installations.auto-download=false' "-Dorg.gradle.java.installations.paths=$env:JAVA_HOME" :app:testReleaseUnitTest :app:lintRelease :app:assembleRelease *> $log
    $result = $LASTEXITCODE
    $ErrorActionPreference = 'Stop'
    if ($result -ne 0) { throw "Gradle gate failed: $result" }
    Copy-Item -LiteralPath "$repo\ClipCascade_Mobile\src\android\app\build\outputs\apk\release\app-release.apk" -Destination "$release\ClipCascade-Android-$version.apk"
} else {
    $venvPython = Initialize-DesktopVenv -BasePython $python -VenvPath "$scratch\venv" -RepoRoot $repo -IncludeBuildTools -FreezeOutput "$release\verification\windows-venv-freeze-$stamp.txt"
    $env:PYINSTALLER_CONFIG_DIR = "$scratch\pyinstaller-cache"
    Push-Location "$repo\ClipCascade_Desktop\src"
    try {
        $ErrorActionPreference = 'Continue'
        & $venvPython -B -m PyInstaller --noconfirm --workpath "$scratch\work" --distpath $release ClipCascade_win.spec *> "$release\verification\windows-build-$stamp.log"
        $result = $LASTEXITCODE
        $ErrorActionPreference = 'Stop'
        if ($result -ne 0) { throw 'PyInstaller failed; inspect saved build log' }
    } finally { Pop-Location }
    Move-Item -LiteralPath "$release\ClipCascade.exe" -Destination "$release\ClipCascade-Windows-$version.exe" -Force
    & $venvPython -B "$repo\tools\verify_windows_package.py" "$release\ClipCascade-Windows-$version.exe"
    if ($LASTEXITCODE -ne 0) { throw 'Packaged Windows source verification failed' }
}
Write-Output "Completed $Stage for client release $version; artifacts: $release; task scratch: $scratch"
