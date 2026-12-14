# Stops the ReviewHunter that runs from one install folder, so that the setup program can replace its files.
# Called by ReviewHunter-Setup.exe before it copies anything (only when the folder already holds an install).
#
#   1. Polite stop: ask the running app to shut down (it closes its database cleanly).
#   2. Safety net: end any process whose program file is inside the install folder
#      (the app's Python, the browser launcher helper). Nothing outside that folder is touched.
#
# The library (~/ReviewHunter: database, PDFs, settings) is never touched.
param(
    [Parameter(Mandatory = $true)][string]$App      # install folder, e.g. C:\Users\me\AppData\Local\Programs\ReviewHunter
)

# ---------------------------------------------------------------- parameters
$Ports = @(8765) + (8767..8774)     # preferred port + fallbacks (doi_hunter_web/ports.py); 8766 is the Word add-in
$TimeoutSec = 2                     # per request: the app answers on the local machine in a few milliseconds
$GraceSec = 3                       # time left to the app to close after the polite stop
# ----------------------------------------------------------------

$ErrorActionPreference = 'SilentlyContinue'
$ProgressPreference = 'SilentlyContinue'
$root = [IO.Path]::GetFullPath($App).TrimEnd('\')

# 1) Polite stop: only an app that reports THIS folder as its root is asked to stop.
$asked = $false
foreach ($port in $Ports) {
    try {
        $info = Invoke-RestMethod -Uri "http://127.0.0.1:$port/api/system/instance" -TimeoutSec $TimeoutSec -ErrorAction Stop
    } catch { continue }
    if ($info.app -ne 'ReviewHunter' -or -not $info.root) { continue }
    if ([IO.Path]::GetFullPath([string]$info.root).TrimEnd('\') -ine $root) { continue }
    try {
        Invoke-RestMethod -Uri "http://127.0.0.1:$port/api/system/shutdown" -Method Post -Body '{}' `
            -ContentType 'application/json' -TimeoutSec 5 -ErrorAction Stop | Out-Null
        $asked = $true
    } catch { }
}
if ($asked) { Start-Sleep -Seconds $GraceSec }

# 2) Safety net: processes started from a program file inside the install folder.
$prefix = $root + '\'
Get-CimInstance Win32_Process |
    Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase) } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
exit 0
