# SPDX-License-Identifier: AGPL-3.0-or-later
# Weng instance archive engine. Windows PowerShell 5.1 compatible.
#
# Archive mode writes <DataRoot>\archive\<instance>\<instance>-<stamp>.tar.zst
# (or .tar.gz when zstd is unavailable), a sidecar .manifest.json, and a
# .files.txt listing. Restore mode verifies the archive hash before extracting.
param(
    [Parameter(Mandatory = $true)][ValidateSet('Archive', 'Restore')][string]$Mode,
    [Parameter(Mandatory = $true)][string]$InstanceName,
    [Parameter(Mandatory = $true)][string]$DshHome,
    [Parameter(Mandatory = $true)][string]$DataRoot,
    [int]$ArchiveGB = 64,
    [string]$ArchivePath = '',
    [string]$TargetPath = '',
    [switch]$Prune,
    [switch]$Force
)

$ErrorActionPreference = 'Stop'

function Write-Result($value) {
    $value | ConvertTo-Json -Depth 6 -Compress
}

function Fail($message) {
    Write-Result @{ ok = $false; mode = $Mode; error = $message }
    exit 1
}

function Get-DirectorySize([string]$path) {
    if (-not (Test-Path -LiteralPath $path)) { return [int64]0 }
    $sum = (Get-ChildItem -LiteralPath $path -Recurse -File -Force -ErrorAction SilentlyContinue |
        Measure-Object -Property Length -Sum).Sum
    if ($null -eq $sum) { return [int64]0 }
    return [int64]$sum
}

function Get-TarExe {
    $candidate = Join-Path $env:WINDIR 'System32\tar.exe'
    if (Test-Path -LiteralPath $candidate) { return $candidate }
    return 'tar.exe'
}

function Test-PathWithin([string]$child, [string]$parent) {
    $c = [System.IO.Path]::GetFullPath($child).TrimEnd('\', '/')
    $p = [System.IO.Path]::GetFullPath($parent).TrimEnd('\', '/')
    if ($c.Equals($p, [System.StringComparison]::OrdinalIgnoreCase)) { return $true }
    return $c.StartsWith($p + [System.IO.Path]::DirectorySeparatorChar, [System.StringComparison]::OrdinalIgnoreCase)
}

function Assert-SafeArchive([string]$archiveFile) {
    $tar = Get-TarExe
    $entries = & $tar -tf $archiveFile
    if ($LASTEXITCODE -ne 0) { throw "archive listing failed with exit $LASTEXITCODE" }
    foreach ($line in @($entries)) {
        $entry = [string]$line
        if ([string]::IsNullOrWhiteSpace($entry)) { continue }
        $normalized = $entry.Replace('\', '/')
        if ($normalized.StartsWith('/') -or $normalized -match '^[A-Za-z]:' -or $normalized -match '(^|/)\.\.(/|$)') {
            throw "unsafe archive entry: $entry"
        }
    }
    $verbose = & $tar -tvf $archiveFile
    if ($LASTEXITCODE -ne 0) { throw "archive verbose listing failed with exit $LASTEXITCODE" }
    foreach ($line in @($verbose)) {
        if ([string]$line -match '^[lh]') { throw "archive contains link entry: $line" }
    }
    return @($entries)
}

function Invoke-Tar([string[]]$arguments) {
    $tar = Get-TarExe
    & $tar @arguments
    if ($LASTEXITCODE -ne 0) { throw "tar failed with exit $LASTEXITCODE" }
}

if ($InstanceName -notmatch '^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$') {
    Fail "invalid instance name: $InstanceName"
}
if ($ArchiveGB -lt 16 -or $ArchiveGB -gt 512) {
    Fail "archive budget out of range: $ArchiveGB"
}

$dataRootFull = [System.IO.Path]::GetFullPath($DataRoot)
$dshHomeFull = [System.IO.Path]::GetFullPath($DshHome)

if ($Mode -eq 'Archive') {
    if (-not (Test-Path -LiteralPath $dshHomeFull)) { Fail "DSH_HOME does not exist: $dshHomeFull" }
    $expectedRoot = [System.IO.Path]::GetFullPath((Join-Path $dataRootFull "instances\$InstanceName"))
    if (-not (Test-PathWithin $dshHomeFull $expectedRoot)) {
        Fail "DSH_HOME is outside the selected instance: $dshHomeFull"
    }
    $sourceBytes = Get-DirectorySize $dshHomeFull
    $budgetBytes = [int64]$ArchiveGB * 1GB
    if ($sourceBytes -gt $budgetBytes) {
        Fail ("source is {0:N2} GiB, above the {1} GiB archive budget" -f ($sourceBytes / 1GB), $ArchiveGB)
    }

    $fileRecords = New-Object System.Collections.Generic.List[object]
    foreach ($file in (Get-ChildItem -LiteralPath $dshHomeFull -Recurse -File -Force -ErrorAction Stop)) {
        $relative = $file.FullName.Substring($dshHomeFull.Length).TrimStart('\', '/')
        $fileRecords.Add([ordered]@{
            path = $relative
            bytes = [int64]$file.Length
            sha256 = (Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
        })
    }

    $archiveDir = Join-Path $dataRootFull "archive\$InstanceName"
    New-Item -ItemType Directory -Force -Path $archiveDir | Out-Null
    $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
    $base = Join-Path $archiveDir "$InstanceName-$stamp"
    $tarPath = "$base.tar"
    $zstd = Get-Command zstd.exe -ErrorAction SilentlyContinue
    $format = 'tar.gz'
    $archiveFile = "$base.tar.gz"

    if ($null -ne $zstd) {
        Invoke-Tar @('-cf', $tarPath, '-C', $dshHomeFull, '.')
        & $zstd.Source -q -f $tarPath -o "$tarPath.zst"
        if ($LASTEXITCODE -ne 0) { throw "zstd failed with exit $LASTEXITCODE" }
        Remove-Item -LiteralPath $tarPath -Force
        $format = 'tar.zst'
        $archiveFile = "$tarPath.zst"
    } else {
        Invoke-Tar @('-czf', $archiveFile, '-C', $dshHomeFull, '.')
    }

    $entries = Assert-SafeArchive $archiveFile
    $filesFile = "$base.files.txt"
    $entries | Set-Content -LiteralPath $filesFile -Encoding UTF8
    $hash = (Get-FileHash -LiteralPath $archiveFile -Algorithm SHA256).Hash.ToLowerInvariant()
    $bytes = (Get-Item -LiteralPath $archiveFile).Length
    $manifest = [ordered]@{
        schema = 1
        instance = $InstanceName
        createdAt = (Get-Date).ToUniversalTime().ToString('o')
        source = $dshHomeFull
        sourceBytes = $sourceBytes
        archive = $archiveFile
        format = $format
        bytes = $bytes
        sha256 = $hash
        entryCount = @($entries).Count
        fileList = $filesFile
        files = $fileRecords
        restoreOrder = 'tar extract in listed order; verify archive and file sha256 before extract/commit'
        archiveBudgetGB = $ArchiveGB
    }
    $manifestFile = "$base.manifest.json"
    $manifest | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $manifestFile -Encoding UTF8

    if ($Prune) {
        $recycleRoot = Join-Path $dataRootFull 'archive\recycle'
        New-Item -ItemType Directory -Force -Path $recycleRoot | Out-Null
        $recyclePath = Join-Path $recycleRoot ("$InstanceName-$stamp")
        Move-Item -LiteralPath $dshHomeFull -Destination $recyclePath -Force
    }

    Write-Result ([ordered]@{
        ok = $true
        mode = 'Archive'
        archive = $archiveFile
        manifest = $manifestFile
        format = $format
        bytes = $bytes
        sha256 = $hash
        entryCount = @($entries).Count
        sourceBytes = $sourceBytes
        pruned = [bool]$Prune
    })
    exit 0
}

if ([string]::IsNullOrWhiteSpace($ArchivePath)) { Fail 'ArchivePath is required for Restore' }
$archiveFull = [System.IO.Path]::GetFullPath($ArchivePath)
if (-not (Test-Path -LiteralPath $archiveFull)) { Fail "archive does not exist: $archiveFull" }
$targetFull = if ([string]::IsNullOrWhiteSpace($TargetPath)) { $dshHomeFull } else { [System.IO.Path]::GetFullPath($TargetPath) }
$expectedRoot = [System.IO.Path]::GetFullPath((Join-Path $dataRootFull "instances\$InstanceName"))
if (-not (Test-PathWithin $targetFull $expectedRoot)) {
    Fail "restore target is outside the selected instance: $targetFull"
}

$manifestFile = if ($archiveFull.EndsWith('.tar.zst', [System.StringComparison]::OrdinalIgnoreCase)) {
    $archiveFull.Substring(0, $archiveFull.Length - '.tar.zst'.Length) + '.manifest.json'
} elseif ($archiveFull.EndsWith('.tar.gz', [System.StringComparison]::OrdinalIgnoreCase)) {
    $archiveFull.Substring(0, $archiveFull.Length - '.tar.gz'.Length) + '.manifest.json'
} else {
    [System.IO.Path]::ChangeExtension($archiveFull, '.manifest.json')
}
if (-not (Test-Path -LiteralPath $manifestFile)) {
    Fail "archive manifest is required for restore: $manifestFile"
}
$manifest = Get-Content -LiteralPath $manifestFile -Raw | ConvertFrom-Json
$actual = (Get-FileHash -LiteralPath $archiveFull -Algorithm SHA256).Hash.ToLowerInvariant()
if ($manifest.sha256 -ne $actual) { Fail "archive sha256 mismatch: expected $($manifest.sha256), got $actual" }

$targetHadItems = $false
if (Test-Path -LiteralPath $targetFull) {
    $existing = @(Get-ChildItem -LiteralPath $targetFull -Force -ErrorAction SilentlyContinue)
    $targetHadItems = $existing.Count -gt 0
    if ($targetHadItems -and -not $Force) {
        Fail "target is not empty: $targetFull (pass -Force to overwrite)"
    }
}

$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$stagingRoot = Join-Path $dataRootFull 'archive\.restore'
New-Item -ItemType Directory -Force -Path $stagingRoot | Out-Null
$staging = Join-Path $stagingRoot "$InstanceName-$stamp"
$tempTar = Join-Path $stagingRoot "$InstanceName-$stamp.restore.tar"
$extractTar = $archiveFull
$verifiedFiles = 0

try {
    if ($archiveFull.EndsWith('.tar.zst', [System.StringComparison]::OrdinalIgnoreCase)) {
        $zstd = Get-Command zstd.exe -ErrorAction SilentlyContinue
        if ($null -eq $zstd) { Fail 'zstd.exe is required to restore a .tar.zst archive' }
        & $zstd.Source -q -d -f $archiveFull -o $tempTar
        if ($LASTEXITCODE -ne 0) { throw "zstd failed with exit $LASTEXITCODE" }
        $extractTar = $tempTar
    } elseif (-not $archiveFull.EndsWith('.tar.gz', [System.StringComparison]::OrdinalIgnoreCase)) {
        Fail "unsupported archive format: $archiveFull"
    }

    [void](Assert-SafeArchive $extractTar)
    New-Item -ItemType Directory -Force -Path $staging | Out-Null
    Invoke-Tar @('-xf', $extractTar, '-C', $staging)

    if ($null -ne $manifest.files) {
        foreach ($record in @($manifest.files)) {
            $relative = [string]$record.path
            $candidate = [System.IO.Path]::GetFullPath((Join-Path $staging $relative))
            if (-not (Test-PathWithin $candidate $staging)) {
                Fail "manifest path escapes restore target: $relative"
            }
            if (-not (Test-Path -LiteralPath $candidate -PathType Leaf)) { Fail "restored file missing: $relative" }
            $actualFile = (Get-FileHash -LiteralPath $candidate -Algorithm SHA256).Hash.ToLowerInvariant()
            if ($actualFile -ne ([string]$record.sha256).ToLowerInvariant()) {
                Fail "restored file sha256 mismatch: $relative"
            }
            $verifiedFiles++
        }
    }

    if ($targetHadItems) {
        $recycleRoot = Join-Path $dataRootFull 'archive\recycle'
        New-Item -ItemType Directory -Force -Path $recycleRoot | Out-Null
        Move-Item -LiteralPath $targetFull -Destination (Join-Path $recycleRoot "$InstanceName-restore-$stamp") -Force
    } elseif (Test-Path -LiteralPath $targetFull) {
        Remove-Item -LiteralPath $targetFull -Force
    }
    Move-Item -LiteralPath $staging -Destination $targetFull -Force
} catch {
    Fail ("restore failed: " + $_.Exception.Message)
} finally {
    if (Test-Path -LiteralPath $staging) { Remove-Item -LiteralPath $staging -Recurse -Force -ErrorAction SilentlyContinue }
    if (Test-Path -LiteralPath $tempTar) { Remove-Item -LiteralPath $tempTar -Force -ErrorAction SilentlyContinue }
}

Write-Result ([ordered]@{
    ok = $true
    mode = 'Restore'
    archive = $archiveFull
    target = $targetFull
    bytes = (Get-Item -LiteralPath $archiveFull).Length
    verifiedFiles = $verifiedFiles
})
exit 0
