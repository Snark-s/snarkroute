# Starts the Workshop when the owner signs in to Windows (owner, 02.12.2026).
# One Task Scheduler entry runs the same LAUNCHER.vbs as the desktop shortcut: hidden console, no admin rights.
# If the Workshop is already running, the launcher only opens its page. Install again at any time; -Remove undoes it.
param([switch]$Remove)
$ErrorActionPreference = 'Stop'
$name = 'SnarkRoute Workshop Autostart'
if ($Remove) { Unregister-ScheduledTask -TaskName $name -Confirm:$false; Write-Output "Removed: $name"; exit 0 }
$root = Split-Path -Parent $PSScriptRoot
$launcher = Join-Path $root 'LAUNCHER.vbs'
if (-not (Test-Path -LiteralPath $launcher)) { throw "Launcher not found: $launcher" }
$user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$action = New-ScheduledTaskAction -Execute (Join-Path $env:SystemRoot 'System32\wscript.exe') -Argument ('//B //Nologo "' + $launcher + '"') -WorkingDirectory $root
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
$trigger.Delay = 'PT30S'  # the proxy client and Persona Bridge start first
# Priority 4: Task Scheduler's default 7 would make every Workshop process below normal.
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -Priority 4 -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 5)
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Description 'Starts the SnarkRoute Workshop at sign-in' -Force | Out-Null
Write-Output "Installed: $name"
