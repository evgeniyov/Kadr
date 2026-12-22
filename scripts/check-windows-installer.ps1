# Installs the last MSI release, upgrades it with the new EXE, reinstalls over the running
# app and uninstalls. For disposable CI machines only: it changes the current user's Kadr.
$ErrorActionPreference = 'Stop'
if (-not $env:CI) { throw 'Run this check only on a disposable CI machine.' }

$package = Get-Content package.json -Raw | ConvertFrom-Json
$setup = (Resolve-Path "dist/Kadr-$($package.version)-win-x64.exe").Path
$app = Join-Path $env:LOCALAPPDATA 'Programs\Kadr\Kadr.exe'
$classes = 'HKCU:\Software\Classes'
$uninstall = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*', 'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*'

function Assert($condition, $message) { if (-not $condition) { throw "FAIL $message" }; Write-Host "PASS $message" }
function Run($file, $arguments) {
  $process = Start-Process $file $arguments -PassThru
  if (-not $process.WaitForExit(180000)) { throw "$file timed out" }
  if ($process.ExitCode -ne 0) { throw "$file exited with $($process.ExitCode)" }
}
function Entries { @(Get-ItemProperty $uninstall -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -like 'Kadr*' }) }
function Check-Installed($step) {
  $entries = Entries
  Assert ($entries.Count -eq 1 -and $entries[0].DisplayVersion -eq $package.version) "$step leaves one installed Kadr $($package.version)"
  Assert ((Get-Item $app).VersionInfo.ProductVersion -like "$($package.version)*") "$step installs the new app"
  foreach ($association in $package.build.mac.fileAssociations) {
    foreach ($ext in $association.ext) {
      $names = (Get-Item "$classes\.$ext\OpenWithProgids").GetValueNames()
      if ($names -notcontains "Kadr.$($association.name)") { throw "FAIL .$ext is not registered" }
    }
    $menu = Get-Item "$classes\SystemFileAssociations\$($association.name)\shell\KadrEdit"
    $label = -join ([char[]](0x420,0x435,0x434,0x430,0x43A,0x442,0x438,0x440,0x43E,0x432,0x430,0x442,0x44C,0x20,0x432)) + ' Kadr'
    Assert ($menu.GetValue('') -eq $label) "$step registers the $($association.name) menu"
    Assert ($menu.OpenSubKey('command').GetValue('') -eq "`"$app`" `"%1`"") "$step points the $($association.name) menu at the app"
  }
}

gh release download v1.0.17 --repo $env:GITHUB_REPOSITORY --pattern '*.msi' --dir $env:RUNNER_TEMP
if ($LASTEXITCODE) { throw 'Cannot download the MSI release' }
Run msiexec.exe "/i `"$env:RUNNER_TEMP\Kadr-1.0.17-win-x64.msi`" /qn /norestart"
Assert ((Test-Path $app) -and (Entries).Count -eq 1) 'the MSI release is installed'

Run $setup '/S'
Check-Installed 'upgrading the MSI'

$running = Start-Process $app -PassThru
Start-Sleep 10
Assert (-not $running.HasExited) 'the installed app starts and keeps running'
Run $setup '/S'
Check-Installed 'reinstalling over the running app'

$remove = Join-Path (Split-Path $app) 'Uninstall Kadr.exe'
Run $remove '/S'
for ($i = 0; $i -lt 60 -and (Test-Path $app); $i++) { Start-Sleep 1 } # The uninstaller continues from a temporary copy.
Assert (-not (Test-Path $app)) 'uninstalling removes the app'
for ($i = 0; $i -lt 30 -and (Entries).Count; $i++) { Start-Sleep 1 }
Assert ((Entries).Count -eq 0) 'uninstalling removes the entry in Windows Settings'
Assert (-not (Test-Path "$classes\Kadr.Image") -and -not (Test-Path "$classes\Applications\Kadr.exe")) 'uninstalling removes the file associations'
