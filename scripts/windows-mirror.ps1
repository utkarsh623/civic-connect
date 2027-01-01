param([switch]$Configure, [switch]$Activate, [switch]$RestoreTest)
$ErrorActionPreference = 'Stop'
$folder = Join-Path $env:LOCALAPPDATA 'CivicConnectBackup'
$dir = Join-Path $folder 'r2'
$node = [IO.File]::ReadAllText((Join-Path $folder 'node.path')).Trim()
$exe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$task = 'CivicConnect Daily Encrypted Backup'
$installed = Join-Path $folder 'windows-mirror.ps1'
$bundle = Join-Path $folder 'windows-mirror.cjs'
$configPath = Join-Path $folder 'r2-reader.dpapi'
function Read-LocalSecret([string]$file) {
    $secure = ConvertTo-SecureString ([IO.File]::ReadAllText($file))
    try { (New-Object System.Net.NetworkCredential('', $secure)).Password }
    finally { $secure.Dispose() }
}
function Get-BackupTask {
    $current = Get-ScheduledTask -TaskName $task -TaskPath '\'
    $expected = '-NoProfile -NonInteractive -WindowStyle Hidden -File "' + (Join-Path $folder 'run-backup.ps1') + '"'
    if ($current.State -ne 'Ready' -or @($current.Actions).Count -ne 1 -or
        $current.Actions.Execute -ne $exe -or $current.Actions.WorkingDirectory -ne $folder -or
        $current.Actions.Arguments -ne $expected) { throw 'Expected the idle original Atlas task.' }
    return $current
}
if ($Activate) { $null = Get-BackupTask }
if ($Configure) {
    $endpoint = (Read-Host 'Account R2 HTTPS endpoint').Trim()
    if ($endpoint -cnotmatch '^https://[a-f0-9]{32}\.r2\.cloudflarestorage\.com/?$') { throw 'Invalid R2 endpoint' }
    $config = @{endpoint=$endpoint}
    foreach ($name in 'accessKeyId','secretAccessKey') {
        $value = Read-Host "Bucket read-only $name" -AsSecureString
        try {
            if (!$value.Length) { throw 'Empty credential' }
            $config[$name] = (New-Object System.Net.NetworkCredential('', $value)).Password.Trim()
        } finally { $value.Dispose() }
    }
} else { $config = (Read-LocalSecret $configPath) | ConvertFrom-Json }
$secret = Read-LocalSecret (Join-Path $folder 'cloud-archive-key.dpapi')
$OutputEncoding = New-Object Text.UTF8Encoding($false)
$payload = @{endpoint=$config.endpoint;accessKeyId=$config.accessKeyId;secretAccessKey=$config.secretAccessKey;secret=$secret;probeReader=[bool]($Configure -or $Activate -or $RestoreTest)}
$candidate = Join-Path $PSScriptRoot 'windows-mirror.cjs'
$status = Join-Path $dir 'status.txt'
if ($Activate) {
    $build = Join-Path $PSScriptRoot '..\node_modules\.bin\esbuild.cmd'
    & $build $candidate --bundle --platform=node --target=node24 "--outfile=$bundle"
    if ($LASTEXITCODE) { throw 'Build failed' }
    $candidate = $bundle
}
$scheduled = $PSCommandPath -eq $installed
if ($scheduled -and ($Activate -or $Configure -or $RestoreTest)) { throw 'Use the repository script for setup and restore.' }
$result = 'FAILED local'
try {
    $startDay = [DateTime]::UtcNow.ToString('yyyy-MM-dd')
    $output = $payload | ConvertTo-Json -Compress | & $node $candidate
    if ($LASTEXITCODE -eq 2) {
        $result = 'FAILED incomplete'
        throw ('Missing UTC dates: ' + (($output | ConvertFrom-Json).gaps -join ', '))
    }
    if ($LASTEXITCODE) { throw 'R2 sync or authentication failed.' }
    $verified = $output | ConvertFrom-Json
    if ($verified.files.Count -ne 7 -or $verified.files[0] -ne "atlas-$startDay.ccbak") { throw 'Unexpected mirror inventory' }
    if ($Activate -or $RestoreTest -or $Configure) {
        $env:MONGOMS_RUNTIME_DOWNLOAD = 'false'
        $secret | & $node (Join-Path $PSScriptRoot 'atlas-restore.cjs') cloud (Join-Path $dir $verified.files[0])
        if ($LASTEXITCODE) { throw 'Restore failed. Task unchanged.' }
    }
    if ($Configure) {
        $protected = ConvertTo-SecureString ($config | ConvertTo-Json -Compress) -AsPlainText -Force | ConvertFrom-SecureString
        [IO.File]::WriteAllText($configPath, $protected)
    }
    if ($Activate) {
        $current = Get-BackupTask
        Copy-Item -LiteralPath $PSCommandPath -Destination $installed
        $argsText = '-NoProfile -NonInteractive -WindowStyle Hidden -File "' + $installed + '"'
        $action = New-ScheduledTaskAction -Execute $exe -Argument $argsText -WorkingDirectory $folder
        Set-ScheduledTask -TaskName $task -TaskPath '\' -Action $action | Out-Null
        if ((Get-ScheduledTask -TaskName $task -TaskPath '\').Actions.Arguments -ne $argsText) {
            Set-ScheduledTask -TaskName $task -TaskPath '\' -Action $current.Actions | Out-Null
            throw 'Task verification failed'
        }
    }
    $result = 'OK'
    Write-Output "Authenticated seven encrypted R2 copies through $startDay UTC."
} finally {
    if ($scheduled -and (Test-Path $dir)) {
        [IO.File]::WriteAllText($status,"$(Get-Date -Format o) $result")
    }
}
