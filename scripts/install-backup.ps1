param([switch]$UpdateSchedule)
$ErrorActionPreference = 'Stop'
$folder = Join-Path $env:LOCALAPPDATA 'CivicConnectBackup'
$task = 'CivicConnect Daily Encrypted Backup'
$node = (Get-Command node.exe).Source
if (!(Test-Path (Join-Path $folder 'mongodb-database-tools-windows-x86_64-100.20.1\bin\mongodump.exe'))) { throw 'Database Tools missing' }
$exe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$arguments = '-NoProfile -NonInteractive -WindowStyle Hidden -File "' + (Join-Path $folder 'run-backup.ps1') + '"'
# Local time. In India 03:30 is a last chance for the previous UTC date.
$times = '03:30','08:00','12:00','16:00','20:00','23:30'
$triggers = foreach ($time in $times) { New-ScheduledTaskTrigger -Daily -At $time }
$existing = Get-ScheduledTask -TaskName $task -TaskPath '\' -ErrorAction SilentlyContinue
if ($UpdateSchedule) {
    if (!$existing -or $existing.State -ne 'Ready') { throw 'Expected an existing idle, enabled backup task.' }
    $actions = @($existing.Actions)
    $mirrorArguments = '-NoProfile -NonInteractive -WindowStyle Hidden -File "' + (Join-Path $folder 'windows-mirror.ps1') + '"'
    if ($actions.Count -ne 1 -or $actions[0].Execute -ne $exe -or
        $actions[0].Arguments -notin @($arguments, $mirrorArguments) -or $actions[0].WorkingDirectory -ne $folder) {
        throw 'Unexpected backup action. Schedule not changed.'
    }
    Set-ScheduledTask -TaskName $task -TaskPath '\' -Trigger $triggers | Out-Null
    $updated = Get-ScheduledTask -TaskName $task -TaskPath '\'
    $hours = foreach ($trigger in $updated.Triggers) {
        if ($trigger.DaysInterval -ne 1 -or !$trigger.Enabled) { throw 'Expected enabled daily triggers.' }
        ([DateTimeOffset]::Parse($trigger.StartBoundary)).LocalDateTime.ToString('HH:mm')
    }
    if (Compare-Object $times $hours) { throw 'Schedule verification failed.' }
    Write-Output "Verified daily checks at $($times -join ', ') local time."
    return
}
if ($existing) { throw 'Task already exists. Use -UpdateSchedule for an existing installation.' }
foreach ($file in 'atlas-backup.cjs','run-backup.ps1') {
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot $file) -Destination $folder
}
[IO.File]::WriteAllText((Join-Path $folder 'node.path'),$node)
$action = New-ScheduledTaskAction -Execute $exe -Argument $arguments -WorkingDirectory $folder
$principal = New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 30) -ExecutionTimeLimit (New-TimeSpan -Hours 1)
Register-ScheduledTask -TaskName $task -TaskPath '\' -Action $action -Principal $principal -Trigger $triggers -Settings $settings | Select-Object TaskName,State
Get-ScheduledTaskInfo -TaskName $task | Select-Object NextRunTime
