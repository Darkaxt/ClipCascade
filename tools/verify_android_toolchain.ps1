param([ValidateSet('Configure','Release')][string]$Stage = 'Release',
      [Parameter(Mandatory=$true)][string]$BuildTicket, [Parameter(Mandatory=$true)][string]$BuildAttempt)
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
$evidence = "D:\Artifacts\ClipCascade\toolchain-$(Get-Date -Format 'yyyyMMdd')"
$scratch = "D:\Temp\clipcascade-toolchain-$(Get-Date -Format 'yyyyMMdd')\$Stage"
$jdk = 'D:\Tools\jdk25-microsoft\jdk-25.0.5.1+2'
New-Item -ItemType Directory -Force -Path $evidence, $scratch | Out-Null
$env:TEMP = $scratch
$env:TMP = $scratch
$env:JAVA_HOME = $jdk
$env:PATH = "$jdk\bin;$env:PATH"
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$gate = Join-Path $env:LOCALAPPDATA 'Tools\llm-coordinator\bin\coordinator-client.exe'
$tasks = if ($Stage -eq 'Configure') { @('help') } else {
    @('wrapper', '--gradle-version', '9.9.3', '--distribution-type', 'bin',
      '--gradle-distribution-sha256-sum', '4f2135b741f272acc88c168a52202a0a63fceee0cd61ee753da79694cd2b1e4b',
      ':app:testReleaseUnitTest', ':app:lintRelease', ':app:assembleRelease')
}
$gradleArgs = @(
    '-Dorg.gradle.java.installations.auto-detect=false',
    '-Dorg.gradle.java.installations.auto-download=false',
    "-Dorg.gradle.java.installations.paths=$jdk",
    '--info'
) + $tasks
$ErrorActionPreference = 'Continue'
& $gate gradle run --project "$repo\ClipCascade_Mobile\src\android" `
    --build-ticket $BuildTicket --build-attempt $BuildAttempt `
    --owner-task "Verify Android $Stage with Gradle 9.9.3 and JDK 25" -- @gradleArgs `
    *> "$evidence\$Stage-$stamp-result.json"
$result = $LASTEXITCODE
$ErrorActionPreference = 'Stop'
if ($result -ne 0) { throw "Gradle gate failed ($result); evidence: $evidence" }
Write-Output "Verified $Stage; evidence: $evidence; scratch: $scratch"
