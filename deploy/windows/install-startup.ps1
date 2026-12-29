# Register a per-user task, with no stored password and no elevation.
[CmdletBinding(SupportsShouldProcess)]
param([switch]$Replace)

$ErrorActionPreference = 'Stop'
$taskName = 'Prompt Relay Desktop'
$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$bridge = Join-Path $root 'desktop\bridge.mjs'
$node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
$user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$hostExe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'

foreach ($file in @($bridge, (Join-Path $root '.env'), $hostExe)) {
    if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { throw "Missing file: $file" }
}
if (-not (Test-Path -LiteralPath (Join-Path $root 'node_modules') -PathType Container)) {
    throw 'Run npm ci --ignore-scripts in the project directory first.'
}
$existing = Get-ScheduledTask -TaskPath '\' -TaskName $taskName -ErrorAction SilentlyContinue
if ($existing -and -not $Replace) {
    Write-Output "Task already registered ($($existing.State)). Use -Replace to update its definition."
    return
}

$command = "& '" + $node.Replace("'", "''") + "' '" + $bridge.Replace("'", "''") + "'; exit " + '$LASTEXITCODE'
$arguments = '-NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -Command "' + $command + '"'
$action = New-ScheduledTaskAction -Execute $hostExe -Argument $arguments -WorkingDirectory $root
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
    -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -RestartCount 5 -RestartInterval (New-TimeSpan -Minutes 1)
if ($PSCmdlet.ShouldProcess($taskName, 'Register at Windows logon and start if idle')) {
    Register-ScheduledTask -TaskName $taskName -TaskPath '\' -Action $action -Trigger $trigger -Principal $principal `
        -Settings $settings -Description 'Connect the signed-in Windows account to Prompt Relay over SSH.' -Force:$Replace | Out-Null
    if ((Get-ScheduledTask -TaskName $taskName -TaskPath '\').State -ne 'Running') {
        Start-ScheduledTask -TaskName $taskName -TaskPath '\'
    }
    Get-ScheduledTask -TaskName $taskName -TaskPath '\' | Select-Object TaskName, State
}
