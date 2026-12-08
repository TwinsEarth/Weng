#requires -Version 5.1
<#
.SYNOPSIS
  DSH 客户端诊断、可回滚修复与后台崩溃监控。
.DESCRIPTION
  由“脚手架+”启动器调用，也可单独运行。
  - Scan：只读扫描配置、锁、桥接、缓存、日志、崩溃转储，生成 Markdown/JSON 报告。
  - Repair：只执行安全、可回滚的修复；所有改动先移入 repair\recycle，不结束客户端进程。
  - Monitor：后台跟随客户端进程，记录退出/崩溃事件、日志证据和 Windows 事件日志。
  本地经验来自 docs/ERROR-BOOK.md 的精选条目；-Online 时额外拉取知识库，失败自动回退本地。
#>
[CmdletBinding()]
param(
    [ValidateSet('Scan', 'Repair', 'Monitor')]
    [string]$Action = 'Scan',
    [string]$InstanceName = 'main',
    [string]$DshHome = '',
    [string]$DataRoot = '',
    [string]$ExecutablePath = '',
    [int]$ProcessId = 0,
    [switch]$Confirm,
    [switch]$Online,
    [string]$OnlineKnowledgeUrl = 'https://raw.githubusercontent.com/TwinsEarth/Weng/main/ci/launcher/repair/knowledge.json',
    [int]$MonitorSeconds = 0,
    [int]$IntervalSeconds = 5,
    [string]$ReportRoot = ''
)

$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false) } catch { }
$OutputEncoding = [Console]::OutputEncoding

$script:ToolVersion = '1.0.0'
$script:Stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$script:Findings = New-Object System.Collections.ArrayList
$script:RepairActions = New-Object System.Collections.ArrayList
$script:FixTargets = @{}
$script:Knowledge = @()
$script:OnlineStatus = '未启用'
$script:RunningProcesses = @()
$script:LogFindingIds = @{}
$script:Mode = $Action
$script:ReportDir = ''
$script:RecycleDir = ''
$script:BeforeFindings = 0

function Write-Utf8 {
    param([string]$Path, [string]$Text)
    $parent = Split-Path -Parent $Path
    if ($parent -and -not (Test-Path -LiteralPath $parent)) {
        New-Item -ItemType Directory -Force -Path $parent | Out-Null
    }
    [System.IO.File]::WriteAllText($Path, $Text, (New-Object System.Text.UTF8Encoding($false)))
}

function Add-FixTarget {
    param([string]$Id, [string]$Path)
    if (-not $script:FixTargets.ContainsKey($Id)) {
        $script:FixTargets[$Id] = New-Object System.Collections.ArrayList
    }
    if (-not $script:FixTargets[$Id].Contains($Path)) {
        $script:FixTargets[$Id].Add($Path) | Out-Null
    }
}

function Add-Finding {
    param(
        [string]$Id,
        [ValidateSet('critical', 'warn', 'info')]
        [string]$Severity,
        [string]$Title,
        [string]$Evidence,
        [string]$RootCause,
        [string]$Remediation,
        [string]$Risk,
        [bool]$AutoFix = $false,
        [string]$Source = 'builtin'
    )
    foreach ($existing in $script:Findings) {
        if ($existing.Id -eq $Id -and $existing.Evidence -eq $Evidence) { return }
    }
    $blocked = ($script:RunningProcesses.Count -gt 0)
    if ($AutoFix -and $blocked) {
        $Remediation = $Remediation + ' 需先退出客户端后再执行。'
    }
    $item = [PSCustomObject]@{
        Id          = $Id
        Severity    = $Severity
        Title       = $Title
        Evidence    = $Evidence
        RootCause   = $RootCause
        Remediation = $Remediation
        Risk        = $Risk
        AutoFix     = $AutoFix
        Blocked     = ($AutoFix -and $blocked)
        Fixed       = $false
        FixNote     = ''
        Source      = $Source
    }
    $script:Findings.Add($item) | Out-Null
}

function Add-RepairAction {
    param([string]$ActionText, [string]$Target, [string]$Result, [string]$Backup = '')
    $script:RepairActions.Add([PSCustomObject]@{
        Action = $ActionText
        Target = $Target
        Result = $Result
        Backup = $Backup
    }) | Out-Null
}

function Resolve-Paths {
    if (-not $DataRoot) {
        $DataRoot = Join-Path $env:APPDATA '@Weng-ai\dsh-desktop'
    }
    $DataRoot = [System.IO.Path]::GetFullPath($DataRoot)
    if (-not $DshHome) {
        $instanceHome = Join-Path $DataRoot ('instances\' + $InstanceName + '\dsh-home')
        if (Test-Path -LiteralPath $instanceHome) {
            $DshHome = $instanceHome
        } elseif ($env:DSH_HOME) {
            $DshHome = $env:DSH_HOME
        } else {
            $DshHome = Join-Path $HOME '.dsh'
        }
    }
    $DshHome = [System.IO.Path]::GetFullPath($DshHome)
    if (-not $ReportRoot) {
        $ReportRoot = Join-Path $DataRoot 'repair'
    }
    $ReportRoot = [System.IO.Path]::GetFullPath($ReportRoot)
    $script:DataRoot = $DataRoot
    $script:DshHome = $DshHome
    $script:ReportRoot = $ReportRoot
    $script:ProfileDir = Join-Path $DshHome 'profiles\desktop'
    $script:PatchFile = Join-Path $script:ProfileDir 'cordis.patch.yml'
    $script:ReportDir = Join-Path $ReportRoot ('reports\' + $script:Stamp + '-' + $InstanceName)
    $script:RecycleDir = Join-Path $ReportRoot ('recycle\' + $script:Stamp)
}

function Test-ProcessAlive {
    param([int]$TargetId)
    if ($TargetId -le 0) { return $false }
    try {
        $null = Get-Process -Id $TargetId -ErrorAction Stop
        return $true
    } catch {
        return $false
    }
}

function Get-DshProcesses {
    $name = 'DeepSeek Harness'
    if ($ExecutablePath) {
        $candidate = [System.IO.Path]::GetFileNameWithoutExtension($ExecutablePath)
        if ($candidate) { $name = $candidate }
    }
    $list = @(Get-Process -Name $name -ErrorAction SilentlyContinue)
    if ($ExecutablePath) {
        $wanted = [System.IO.Path]::GetFullPath($ExecutablePath)
        $list = @($list | Where-Object {
            try { $_.Path -and ([System.IO.Path]::GetFullPath($_.Path) -eq $wanted) } catch { $false }
        })
        return $list
    }
    if ($list.Count -eq 0) {
        $list = @(Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue)
    }
    return $list
}

function Load-Knowledge {
    $local = Join-Path $PSScriptRoot 'knowledge.json'
    $entries = New-Object System.Collections.ArrayList
    if (Test-Path -LiteralPath $local) {
        try {
            $json = Get-Content -LiteralPath $local -Raw -Encoding UTF8 | ConvertFrom-Json
            foreach ($entry in @($json.entries)) { $entries.Add($entry) | Out-Null }
        } catch {
            $script:OnlineStatus = '本地 knowledge.json 解析失败：' + $_.Exception.Message
        }
    }
    if ($Online) {
        try {
            [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
            $response = Invoke-WebRequest -UseBasicParsing -Uri $OnlineKnowledgeUrl -TimeoutSec 3
            $remote = $response.Content | ConvertFrom-Json
            $known = @{}
            foreach ($entry in $entries) { $known[$entry.id] = $true }
            $added = 0
            foreach ($entry in @($remote.entries)) {
                if (-not $known.ContainsKey($entry.id)) {
                    $entries.Add($entry) | Out-Null
                    $added++
                }
            }
            $script:OnlineStatus = '已联网加载 ' + $added + ' 条增量经验（' + $OnlineKnowledgeUrl + '）'
        } catch {
            $script:OnlineStatus = '联网失败，已回退本地经验：' + $_.Exception.Message
        }
    }
    $script:Knowledge = @($entries)
}

function Test-PlatformIncompatible {
    param([string]$Id)
    $isWindows = ($env:OS -eq 'Windows_NT')
    if ($isWindows) { return ($Id -eq 'cua-macos') }
    return ($Id -eq 'cua-windows')
}

function Get-YamlBlock {
    param([string[]]$Lines, [string]$Id)
    $start = -1
    for ($i = 0; $i -lt $Lines.Count; $i++) {
        if ($Lines[$i] -match ('^\s*-\s*id:\s*' + [regex]::Escape($Id) + '\s*$')) {
            $start = $i
            break
        }
    }
    if ($start -lt 0) { return $null }
    $end = $Lines.Count - 1
    for ($j = $start + 1; $j -lt $Lines.Count; $j++) {
        if ($Lines[$j] -match '^\s*-\s+id:\s*') { $end = $j - 1; break }
        if ($Lines[$j] -match '^\S' -and $Lines[$j] -notmatch '^\s*#') { $end = $j - 1; break }
    }
    return [PSCustomObject]@{ Start = $start; End = $end }
}

function Get-YamlDisabled {
    param([string[]]$Lines, [int]$Start, [int]$End)
    for ($i = $Start; $i -le $End; $i++) {
        if ($Lines[$i] -match '^\s*disabled:\s*(true|false)\s*$') {
            return ($Matches[1] -eq 'true')
        }
    }
    return $null
}

function Remove-YamlBlock {
    param([string[]]$Lines, [int]$Start, [int]$End)
    $result = New-Object System.Collections.ArrayList
    for ($i = 0; $i -lt $Lines.Count; $i++) {
        if ($i -lt $Start -or $i -gt $End) { $result.Add($Lines[$i]) | Out-Null }
    }
    return $result.ToArray()
}

function Get-FreeGB {
    param([string]$Path)
    try {
        $root = [System.IO.Path]::GetPathRoot([System.IO.Path]::GetFullPath($Path))
        if (-not $root) { return -1 }
        $drive = Get-PSDrive -Name $root.Substring(0, 1) -ErrorAction SilentlyContinue
        if ($drive) { return [math]::Round($drive.Free / 1GB, 2) }
    } catch { }
    return -1
}

function Get-LogCandidates {
    $files = @()
    $roots = @()
    if ($script:DataRoot) {
        $roots += $script:DataRoot
        $roots += (Join-Path $script:DataRoot 'logs')
    }
    if ($script:DshHome) {
        $roots += (Join-Path $script:DshHome 'logs')
        $roots += $script:DshHome
    }
    if ($ExecutablePath) {
        $exeDir = Split-Path -Parent $ExecutablePath
        if ($exeDir) { $roots += $exeDir }
    }
    $officialHome = [System.IO.Path]::GetFullPath((Join-Path $HOME '.dsh'))
    if ($script:DshHome -and ([System.IO.Path]::GetFullPath($script:DshHome) -ieq $officialHome)) {
        $roots += (Join-Path $env:APPDATA '@deepseek-ai\dsh-desktop\logs')
        $roots += (Join-Path $env:LOCALAPPDATA 'DeepSeek Harness\logs')
    }
    $seen = @{}
    foreach ($root in $roots) {
        if (-not $root -or -not (Test-Path -LiteralPath $root)) { continue }
        $isLogsDir = ((Get-Item -LiteralPath $root).Name -eq 'logs')
        $items = @()
        if ($isLogsDir) {
            $items = @(Get-ChildItem -LiteralPath $root -Recurse -File -ErrorAction SilentlyContinue)
        } else {
            $items = @(Get-ChildItem -LiteralPath $root -File -ErrorAction SilentlyContinue)
        }
        foreach ($item in $items) {
            if ($item.Length -gt 20MB) { continue }
            if ($item.LastWriteTime -lt (Get-Date).AddDays(-7)) { continue }
            $ext = $item.Extension.ToLowerInvariant()
            if (@('.log', '.txt', '.jsonl', '.out', '.err') -notcontains $ext) { continue }
            if ($seen.ContainsKey($item.FullName)) { continue }
            $seen[$item.FullName] = $true
            $files += $item.FullName
        }
    }
    return @($files | Sort-Object { (Get-Item -LiteralPath $_).LastWriteTime } -Descending | Select-Object -First 60)
}

function Get-TailLines {
    param([string]$Path, [int]$Count = 300)
    try { return @(Get-Content -LiteralPath $Path -Tail $Count -ErrorAction Stop) } catch { return @() }
}

function Find-LogFindings {
    $files = @(Get-LogCandidates)
    if ($files.Count -eq 0) {
        Add-Finding -Id 'no-logs' -Severity 'info' -Title '未找到近期日志' `
            -Evidence ('已检查：' + $script:DataRoot + '；' + $script:DshHome) `
            -RootCause '客户端可能尚未运行，或日志目录不在默认位置。' `
            -Remediation '启动客户端一次后重新扫描；若仍无日志，检查启动器传入的 DSH_HOME。' `
            -Risk '没有日志证据时只能做配置与文件级判断，无法确认运行时崩溃原因。'
        return
    }
    foreach ($file in $files) {
        $lines = @(Get-TailLines -Path $file -Count 300)
        if ($lines.Count -eq 0) { continue }
        $text = ($lines -join "`n")
        foreach ($entry in $script:Knowledge) {
            if (-not $entry.patterns) { continue }
            foreach ($pattern in @($entry.patterns)) {
                if (-not $pattern) { continue }
                $matched = $false
                try {
                    $matched = [regex]::IsMatch($text, [string]$pattern, [System.Text.RegularExpressions.RegexOptions]::IgnoreCase)
                } catch {
                    $matched = ($text.IndexOf([string]$pattern, [System.StringComparison]::OrdinalIgnoreCase) -ge 0)
                }
                if (-not $matched) { continue }
                $evidenceLine = ''
                foreach ($line in $lines) {
                    try {
                        if ($line -match [string]$pattern) { $evidenceLine = $line; break }
                    } catch {
                        if ($line.IndexOf([string]$pattern, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) {
                            $evidenceLine = $line
                            break
                        }
                    }
                }
                if (-not $evidenceLine) { $evidenceLine = $lines[$lines.Count - 1] }
                if ($script:LogFindingIds.ContainsKey([string]$entry.id)) { break }
                $evidence = $file + ' :: ' + $evidenceLine.Trim()
                if ($evidence.Length -gt 500) { $evidence = $evidence.Substring(0, 500) + '…' }
                Add-Finding -Id ([string]$entry.id) -Severity ([string]$entry.severity) `
                    -Title ([string]$entry.title) -Evidence $evidence `
                    -RootCause ([string]$entry.rootCause) -Remediation ([string]$entry.fix) `
                    -Risk ([string]$entry.risk) -AutoFix $false -Source ([string]$entry.source)
                $script:LogFindingIds[[string]$entry.id] = $true
                break
            }
        }
    }
}

function Invoke-Scan {
    $script:Findings.Clear()
    $script:FixTargets = @{}
    $script:LogFindingIds = @{}
    $script:RunningProcesses = @(Get-DshProcesses)

    if (-not (Test-Path -LiteralPath $script:DshHome)) {
        Add-Finding -Id 'dsh-home-missing' -Severity 'warn' -Title 'DSH_HOME 不存在' `
            -Evidence $script:DshHome -RootCause '实例尚未首次启动，或启动器实例名/DSH_HOME 指向错误。' `
            -Remediation '确认实例名与启动器配置；首次启动后 DSH 会自动创建目录。' `
            -Risk '若客户端仍闪退，需结合启动参数和日志进一步定位。'
    }

    if ($ExecutablePath -and -not (Test-Path -LiteralPath $ExecutablePath)) {
        Add-Finding -Id 'exe-missing' -Severity 'critical' -Title '客户端可执行文件不存在' `
            -Evidence $ExecutablePath -RootCause '安装目录被移动/删除，或实例路径配置过期。' `
            -Remediation '在启动器中重新选择 DeepSeek Harness.exe，或重新安装客户端。' `
            -Risk '无法启动客户端，也无法读取其版本与资源完整性。'
    } elseif ($ExecutablePath) {
        $exeDir = Split-Path -Parent $ExecutablePath
        $asar = Join-Path $exeDir 'resources\app.asar'
        if (-not (Test-Path -LiteralPath $asar)) {
            Add-Finding -Id 'asar-missing' -Severity 'critical' -Title '客户端主资源 app.asar 缺失' `
                -Evidence $asar -RootCause '安装不完整、杀毒软件隔离，或手工替换文件失败。' `
                -Remediation '重新安装同版本客户端；不要手工拼装 resources 目录。' `
                -Risk '客户端无法加载主进程代码，通常启动即退出。'
        }
    }

    if (Test-Path -LiteralPath $script:PatchFile) {
        $patchLines = @(Get-Content -LiteralPath $script:PatchFile -Encoding UTF8)
        if (($patchLines -join "`n") -match "`t") {
            Add-Finding -Id 'yaml-tab' -Severity 'warn' -Title 'cordis.patch.yml 含 Tab 字符' `
                -Evidence $script:PatchFile -RootCause 'YAML 不允许用 Tab 缩进，加载器可能直接拒绝该补丁层。' `
                -Remediation '把 Tab 改为空格；修复前先备份。工具不会自动改写用户配置。' `
                -Risk '错误缩进会导致整个 profile 补丁层加载失败，表现为插件不生效或启动报错。'
        }
        foreach ($id in @('cua-macos', 'cua-windows')) {
            $block = Get-YamlBlock -Lines $patchLines -Id $id
            if ($null -eq $block) { continue }
            $disabled = Get-YamlDisabled -Lines $patchLines -Start $block.Start -End $block.End
            if ((Test-PlatformIncompatible -Id $id) -and ($disabled -eq $false)) {
                Add-Finding -Id 'cua-platform-override' -Severity 'critical' `
                    -Title ('平台不兼容的 CUA 覆盖：' + $id + ' 被强制启用') `
                    -Evidence ($script:PatchFile + ' 第 ' + ($block.Start + 1) + ' 行：- id: ' + $id + ' / disabled: false') `
                    -RootCause ('当前平台没有 ' + $id + ' 包；profile 覆盖了 bundle 的按平台禁用默认值。') `
                    -Remediation ('删除该 ' + $id + ' 覆盖项并重启客户端；修复会先备份 cordis.patch.yml。') `
                    -Risk '强制启用会报 ModuleNotFoundError / 组件启用失败；不改安装包也可恢复。' `
                    -AutoFix $true -Source 'ERROR-BOOK / CUA 平台错配'
                Add-FixTarget -Id 'cua-platform-override' -Path $script:PatchFile
            }
            if ($id -eq 'cua-windows' -and $disabled -eq $true) {
                Add-Finding -Id 'cua-windows-disabled' -Severity 'info' `
                    -Title 'Windows CUA 被显式禁用' `
                    -Evidence ($script:PatchFile + ' 第 ' + ($block.Start + 1) + ' 行') `
                    -RootCause '用户或旧配置写入了 disabled: true。' `
                    -Remediation '若需要 Windows 桌面操作，删除该覆盖并重启；若不需要则保持禁用。' `
                    -Risk '启用前需确认安装包内存在 @deepseek-ai/dsh-cua-windows，否则会报模块缺失。'
            }
        }
    } else {
        Add-Finding -Id 'patch-missing' -Severity 'info' -Title '未找到 profile 补丁层' `
            -Evidence $script:PatchFile -RootCause 'profile 可能使用默认 bundle 配置，尚未生成用户补丁层。' `
            -Remediation '若客户端可正常启动则无需处理；若插件配置异常，先启动一次生成 profile。' `
            -Risk '无法从补丁层判断 CUA/插件覆盖状态。'
    }

    if ($script:RunningProcesses.Count -eq 0) {
        foreach ($name in @('SingletonLock', 'SingletonCookie', 'SingletonSocket', 'SingletonPort')) {
            $path = Join-Path $script:DataRoot $name
            if (Test-Path -LiteralPath $path) {
                Add-Finding -Id 'stale-singleton' -Severity 'warn' -Title ('陈旧 Electron 单例文件：' + $name) `
                    -Evidence $path -RootCause '上次客户端异常退出，Electron 单例锁未清理。' `
                    -Remediation '移动到 repair\recycle 后重启客户端；不会删除用户数据。' `
                    -Risk '残留锁可能导致新进程误判已有实例而直接退出。' `
                    -AutoFix $true -Source 'ERROR-BOOK / Electron'
                Add-FixTarget -Id 'stale-singleton' -Path $path
            }
        }
    }

    $bridgeCandidates = @(
        (Join-Path $script:DataRoot 'launcher-bridge.json'),
        (Join-Path $script:DataRoot ('instances\' + $InstanceName + '\launcher-bridge.json')),
        (Join-Path $script:DshHome 'launcher-bridge.json'),
        (Join-Path $script:DshHome 'endpoint.json')
    )
    foreach ($path in $bridgeCandidates) {
        if (-not (Test-Path -LiteralPath $path)) { continue }
        $stale = $false
        $detail = ''
        try {
            $obj = Get-Content -LiteralPath $path -Raw -Encoding UTF8 | ConvertFrom-Json
            $bridgePid = 0
            foreach ($prop in @('pid', 'processId', 'mainPid')) {
                if ($obj.PSObject.Properties.Name -contains $prop) {
                    $bridgePid = [int]$obj.$prop
                    break
                }
            }
            if ($bridgePid -le 0) {
                $stale = $true
                $detail = '缺少有效 pid 字段'
            } elseif (-not (Test-ProcessAlive -TargetId $bridgePid)) {
                $stale = $true
                $detail = 'pid ' + $bridgePid + ' 已不存在'
            }
        } catch {
            $stale = $true
            $detail = 'JSON 解析失败：' + $_.Exception.Message
        }
        if ($stale -and $script:RunningProcesses.Count -eq 0) {
            Add-Finding -Id 'stale-bridge' -Severity 'warn' -Title '僵尸桥接/端点文件' `
                -Evidence ($path + '（' + $detail + '）') `
                -RootCause '上次客户端异常退出，launcher-bridge / endpoint 未清理。' `
                -Remediation '移动到 repair\recycle；下次启动会重建。' `
                -Risk '启动器可能把请求发往已退出的进程，表现为“模式切换无响应”。' `
                -AutoFix $true -Source 'ERROR-BOOK / 桥接'
            Add-FixTarget -Id 'stale-bridge' -Path $path
        }
    }

    Find-LogFindings

    $gpuEvidence = ($script:LogFindingIds.ContainsKey('gpu-crash') -or $script:LogFindingIds.ContainsKey('renderer-gone') -or $script:LogFindingIds.ContainsKey('cache-corrupt'))
    if ($gpuEvidence -and $script:RunningProcesses.Count -eq 0) {
        foreach ($name in @('GPUCache', 'Code Cache', 'ShaderCache', 'DawnGraphiteCache', 'DawnWebGPUCache', 'Cache')) {
            $path = Join-Path $script:DataRoot $name
            if (Test-Path -LiteralPath $path) {
                Add-Finding -Id 'gpu-cache' -Severity 'warn' -Title ('GPU/渲染缓存可疑：' + $name) `
                    -Evidence $path -RootCause '日志出现 GPU/渲染进程崩溃或缓存迁移失败，缓存可能损坏。' `
                    -Remediation '移动到 repair\recycle 后重启；客户端会重建缓存。' `
                    -Risk '会丢失窗口/GPU 缓存，不影响会话、凭据和插件数据。' `
                    -AutoFix $true -Source 'ERROR-BOOK / Electron GPU'
                Add-FixTarget -Id 'gpu-cache' -Path $path
            }
        }
    }

    $monitorLock = Join-Path $script:ReportRoot ('monitor\' + $InstanceName + '.lock')
    if (Test-Path -LiteralPath $monitorLock) {
        $lockPid = 0
        try { $lockPid = [int](Get-Content -LiteralPath $monitorLock -TotalCount 1) } catch { }
        if (-not (Test-ProcessAlive -TargetId $lockPid)) {
            Add-Finding -Id 'stale-monitor-lock' -Severity 'info' -Title '陈旧后台监控锁' `
                -Evidence ($monitorLock + '（pid ' + $lockPid + '）') `
                -RootCause '上次监控进程异常退出，锁文件未清理。' `
                -Remediation '移动到 repair\recycle；不影响客户端。' `
                -Risk '可能导致新监控误判已有监控在运行。' `
                -AutoFix $true -Source 'builtin'
            Add-FixTarget -Id 'stale-monitor-lock' -Path $monitorLock
        }
    }

    $crashDir = Join-Path $script:ReportRoot 'crashes'
    if (Test-Path -LiteralPath $crashDir) {
        $latest = Get-ChildItem -LiteralPath $crashDir -File -Filter ('*' + $InstanceName + '*.md') -ErrorAction SilentlyContinue |
            Sort-Object LastWriteTime -Descending | Select-Object -First 1
        if ($latest) {
            $ageHours = [math]::Round(((Get-Date) - $latest.LastWriteTime).TotalHours, 1)
            if ($ageHours -le 24) {
                Add-Finding -Id 'recent-crash-report' -Severity 'warn' -Title '24 小时内有崩溃/退出报告' `
                    -Evidence ($latest.FullName + '（' + $ageHours + ' 小时前）') `
                    -RootCause '后台监控记录了客户端退出；具体原因见报告中的日志与事件证据。' `
                    -Remediation '打开报告核对 exit code、Windows 事件日志和日志尾部；按报告建议处理。' `
                    -Risk '若报告为普通退出而非崩溃，不应据此修改客户端文件。'
            }
        }
    }

    $freeGB = Get-FreeGB -Path $script:DataRoot
    if ($freeGB -ge 0 -and $freeGB -lt 5) {
        Add-Finding -Id 'disk-low' -Severity 'warn' -Title '数据盘可用空间不足' `
            -Evidence ($script:DataRoot + ' 所在盘剩余 ' + $freeGB + ' GB') `
            -RootCause '日志、缓存、归档或会话数据增长。' `
            -Remediation '清理旧归档/日志或迁移数据盘；工具不会自动删除用户数据。' `
            -Risk '磁盘写满会导致 profile 写入失败、Electron 缓存损坏或启动卡死。'
    }

    $instancesFile = Join-Path $env:APPDATA '脚手架+\launcher\instances.tsv'
    if (Test-Path -LiteralPath $instancesFile) {
        try {
            $line = Get-Content -LiteralPath $instancesFile -Encoding UTF8 |
                Where-Object { $_ -and -not $_.StartsWith('#') -and ($_.Split("`t")[0] -eq $InstanceName) } |
                Select-Object -First 1
            if ($line) {
                $parts = $line.Split("`t")
                if ($parts.Count -ge 2) {
                    $heapGB = 0
                    [void][int]::TryParse($parts[1], [ref]$heapGB)
                    $os = Get-CimInstance Win32_OperatingSystem -ErrorAction SilentlyContinue
                    $totalGB = 0
                    if ($os) { $totalGB = [math]::Round($os.TotalVisibleMemorySize / 1MB, 2) }
                    if ($heapGB -gt 16) {
                        Add-Finding -Id 'heap-too-high' -Severity 'warn' -Title '实例堆上限超过客户端契约' `
                            -Evidence ($instancesFile + '：' + $InstanceName + ' = ' + $heapGB + ' GiB') `
                            -RootCause '旧配置或手工编辑超出 1–16 GiB 契约。' `
                            -Remediation '在启动器中把堆上限调到 16 GiB 以内并保存。' `
                            -Risk '超过契约不会获得更多堆，反而增加 OOM 与系统换页风险。'
                    } elseif ($totalGB -gt 0 -and $heapGB -gt ($totalGB * 0.8)) {
                        Add-Finding -Id 'heap-near-physical' -Severity 'warn' -Title '堆上限接近物理内存' `
                            -Evidence ($heapGB.ToString() + ' GiB / 物理内存 ' + $totalGB + ' GiB') `
                            -RootCause '堆预算设置过高。' `
                            -Remediation '降到物理内存的 50%–70%，并保留系统与其他进程余量。' `
                            -Risk '高负载时可能触发系统级换页或整机卡死。'
                    }
                }
            }
        } catch { }
    }
}

function Move-ToRecycle {
    param([string]$Path, [string]$Reason)
    if (-not (Test-Path -LiteralPath $Path)) { return '' }
    $destDir = Join-Path $script:RecycleDir $Reason
    if (-not (Test-Path -LiteralPath $destDir)) { New-Item -ItemType Directory -Force -Path $destDir | Out-Null }
    $name = Split-Path -Leaf $Path
    $dest = Join-Path $destDir $name
    if (Test-Path -LiteralPath $dest) {
        $dest = Join-Path $destDir ($name + '.' + (Get-Date -Format 'HHmmssfff'))
    }
    Move-Item -LiteralPath $Path -Destination $dest -Force
    return $dest
}

function Repair-CuaOverride {
    $patch = $script:PatchFile
    if (-not (Test-Path -LiteralPath $patch)) { return }
    $lines = @(Get-Content -LiteralPath $patch -Encoding UTF8)
    $backup = ''
    $changed = $false
    $again = $true
    while ($again) {
        $again = $false
        foreach ($id in @('cua-macos', 'cua-windows')) {
            if (-not (Test-PlatformIncompatible -Id $id)) { continue }
            $block = Get-YamlBlock -Lines $lines -Id $id
            if ($null -eq $block) { continue }
            $disabled = Get-YamlDisabled -Lines $lines -Start $block.Start -End $block.End
            if ($disabled -ne $false) { continue }
            if (-not $backup) {
                $backup = $patch + '.bak-repair-' + $script:Stamp
                Copy-Item -LiteralPath $patch -Destination $backup -Force
            }
            $lines = Remove-YamlBlock -Lines $lines -Start $block.Start -End $block.End
            $changed = $true
            $again = $true
            break
        }
    }
    if ($changed) {
        [System.IO.File]::WriteAllLines($patch, [string[]]$lines, (New-Object System.Text.UTF8Encoding($false)))
        Add-RepairAction -ActionText '删除平台不兼容 CUA 覆盖' -Target $patch -Result '已写入' -Backup $backup
    }
}

function Repair-MoveTargets {
    param([string]$Id, [string]$Reason, [string]$ActionText)
    if (-not $script:FixTargets.ContainsKey($Id)) { return }
    foreach ($path in @($script:FixTargets[$Id])) {
        try {
            $dest = Move-ToRecycle -Path $path -Reason $Reason
            if ($dest) { Add-RepairAction -ActionText $ActionText -Target $path -Result '已移入回收目录' -Backup $dest }
        } catch {
            Add-RepairAction -ActionText $ActionText -Target $path -Result ('失败：' + $_.Exception.Message)
        }
    }
}

function Invoke-Repair {
    if (-not $Confirm) { throw 'Repair 需要 -Confirm 才会改动文件。' }
    $script:Mode = 'Repair'
    $script:BeforeFindings = $script:Findings.Count
    $script:RecycleDir = Join-Path $script:ReportRoot ('recycle\' + $script:Stamp)
    if ($script:RunningProcesses.Count -gt 0) {
        Add-RepairAction -ActionText '修复前置检查' -Target $script:InstanceName -Result '客户端正在运行，已跳过所有文件改动'
    } else {
        if ($script:FixTargets.ContainsKey('cua-platform-override')) { Repair-CuaOverride }
        Repair-MoveTargets -Id 'stale-singleton' -Reason 'stale-singleton' -ActionText '清理陈旧单例锁'
        Repair-MoveTargets -Id 'stale-bridge' -Reason 'stale-bridge' -ActionText '清理僵尸桥接/端点'
        Repair-MoveTargets -Id 'gpu-cache' -Reason 'gpu-cache' -ActionText '清理 GPU/渲染缓存'
        Repair-MoveTargets -Id 'stale-monitor-lock' -Reason 'stale-monitor-lock' -ActionText '清理陈旧监控锁'
    }
    Invoke-Scan
}

function Get-SeverityWeight {
    param([string]$Severity)
    switch ($Severity) { 'critical' { return 3 } 'warn' { return 2 } default { return 1 } }
}

function Get-Status {
    if (@($script:Findings | Where-Object { $_.Severity -eq 'critical' }).Count -gt 0) { return 'fail' }
    if (@($script:Findings | Where-Object { $_.Severity -eq 'warn' }).Count -gt 0) { return 'warn' }
    return 'ok'
}

function Write-Report {
    $status = Get-Status
    $critical = @($script:Findings | Where-Object { $_.Severity -eq 'critical' }).Count
    $warn = @($script:Findings | Where-Object { $_.Severity -eq 'warn' }).Count
    $info = @($script:Findings | Where-Object { $_.Severity -eq 'info' }).Count
    $repairable = @($script:Findings | Where-Object { $_.AutoFix -and -not $_.Blocked }).Count
    $repaired = @($script:RepairActions | Where-Object { $_.Result -eq '已移入回收目录' -or $_.Result -eq '已写入' }).Count
    $running = if ($script:RunningProcesses.Count -gt 0) { '1' } else { '0' }
    $processText = '未运行'
    if ($script:RunningProcesses.Count -gt 0) {
        $processText = (($script:RunningProcesses | ForEach-Object { $_.Id }) -join ',')
    }
    $summaryLine = $status + '：发现 ' + $script:Findings.Count + ' 项（严重 ' + $critical + ' / 警告 ' + $warn + ' / 提示 ' + $info + '），可自动修复 ' + $repairable + ' 项。'

    $sb = New-Object System.Text.StringBuilder
    [void]$sb.AppendLine('# DSH 客户端诊断报告')
    [void]$sb.AppendLine('')
    [void]$sb.AppendLine('- 实例：`' + $InstanceName + '`')
    [void]$sb.AppendLine('- 模式：`' + $script:Mode + '`')
    [void]$sb.AppendLine('- 时间：' + (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'))
    [void]$sb.AppendLine('- DSH_HOME：`' + $script:DshHome + '`')
    [void]$sb.AppendLine('- 客户端进程：' + $processText)
    [void]$sb.AppendLine('- 联网经验：' + $script:OnlineStatus)
    [void]$sb.AppendLine('- 结论：**' + $summaryLine + '**')
    [void]$sb.AppendLine('')
    [void]$sb.AppendLine('## 结论与建议')
    if ($critical -gt 0) {
        [void]$sb.AppendLine('存在严重问题：先处理下方“严重”项，再重启客户端。不要直接删除会话、凭据或插件目录。')
    } elseif ($warn -gt 0) {
        [void]$sb.AppendLine('未发现必然阻断启动的严重问题，但有警告项；按“处理建议”逐项确认即可。')
    } else {
        [void]$sb.AppendLine('未发现异常。若客户端仍崩溃，请用“后台监控”复现一次，以取得退出瞬间的日志和事件证据。')
    }
    [void]$sb.AppendLine('')
    [void]$sb.AppendLine('## 发现')
    if ($script:Findings.Count -eq 0) {
        [void]$sb.AppendLine('无。')
    } else {
        [void]$sb.AppendLine('| 级别 | 编号 | 现象 | 证据 | 初步原因 | 处理建议 | 风险提醒 |')
        [void]$sb.AppendLine('| --- | --- | --- | --- | --- | --- | --- |')
        $ordered = @($script:Findings | Sort-Object @{ Expression = { Get-SeverityWeight $_.Severity }; Descending = $true })
        foreach ($f in $ordered) {
            $evidence = $f.Evidence.Replace('|', '\|')
            if ($evidence.Length -gt 360) { $evidence = $evidence.Substring(0, 360) + '…' }
            [void]$sb.AppendLine('| ' + $f.Severity + ' | ' + $f.Id + ' | ' + $f.Title.Replace('|', '\|') + ' | ' + $evidence + ' | ' + $f.RootCause.Replace('|', '\|') + ' | ' + $f.Remediation.Replace('|', '\|') + ' | ' + $f.Risk.Replace('|', '\|') + ' |')
        }
    }
    [void]$sb.AppendLine('')
    [void]$sb.AppendLine('## 修复动作')
    if ($script:RepairActions.Count -eq 0) {
        [void]$sb.AppendLine('无（当前为扫描模式，未改动任何文件）。')
    } else {
        [void]$sb.AppendLine('| 动作 | 目标 | 结果 | 备份/回收位置 |')
        [void]$sb.AppendLine('| --- | --- | --- | --- |')
        foreach ($a in $script:RepairActions) {
            [void]$sb.AppendLine('| ' + $a.Action.Replace('|', '\|') + ' | `' + $a.Target.Replace('|', '\|') + '` | ' + $a.Result.Replace('|', '\|') + ' | `' + $a.Backup.Replace('|', '\|') + '` |')
        }
    }
    [void]$sb.AppendLine('')
    [void]$sb.AppendLine('## 风险提醒')
    [void]$sb.AppendLine('- 工具不会结束正在运行的客户端，也不会删除会话、凭据、插件或安装包。')
    [void]$sb.AppendLine('- 自动修复只覆盖：平台不兼容 CUA 覆盖、陈旧单例锁、僵尸桥接/端点、日志指向的 GPU/渲染缓存、陈旧监控锁。')
    [void]$sb.AppendLine('- 所有移动/改写都先落到 `repair\recycle` 或 `.bak-repair-*`；确认无误后再由用户手工清理。')
    [void]$sb.AppendLine('- 若报告把普通退出误判为崩溃，请以日志尾部、Windows 事件日志和退出码为准。')
    [void]$sb.AppendLine('')
    [void]$sb.AppendLine('## 日志与证据')
    $files = @(Get-LogCandidates)
    if ($files.Count -eq 0) {
        [void]$sb.AppendLine('未找到近期日志文件。')
    } else {
        foreach ($file in $files | Select-Object -First 6) {
            [void]$sb.AppendLine('### `' + $file + '`')
            [void]$sb.AppendLine('```text')
            $tail = @(Get-TailLines -Path $file -Count 20)
            foreach ($line in $tail) {
                if ($line.Length -gt 240) { $line = $line.Substring(0, 240) + '…' }
                [void]$sb.AppendLine($line)
            }
            [void]$sb.AppendLine('```')
            [void]$sb.AppendLine('')
        }
    }

    $reportPath = Join-Path $script:ReportDir 'report.md'
    $summaryPath = Join-Path $script:ReportDir 'summary.txt'
    $jsonPath = Join-Path $script:ReportDir 'summary.json'
    Write-Utf8 -Path $reportPath -Text $sb.ToString()
    $summaryLines = @(
        'STATUS=' + $status
        'INSTANCE=' + $InstanceName
        'MODE=' + $script:Mode
        'SCANNED_AT=' + (Get-Date -Format 'yyyy-MM-ddTHH:mm:ssK')
        'FINDINGS=' + $script:Findings.Count
        'CRITICAL=' + $critical
        'WARN=' + $warn
        'INFO=' + $info
        'REPAIRABLE=' + $repairable
        'REPAIRED=' + $repaired
        'RUNNING=' + $running
        'PROCESS_IDS=' + $processText
        'ONLINE=' + $(if ($Online) { '1' } else { '0' })
        'ONLINE_STATUS=' + $script:OnlineStatus
        'REPORT=' + $reportPath
        'SUMMARY=' + $summaryLine
    )
    Write-Utf8 -Path $summaryPath -Text ($summaryLines -join "`r`n")
    $json = [PSCustomObject]@{
        status = $status
        instance = $InstanceName
        mode = $script:Mode
        scannedAt = (Get-Date -Format 'o')
        findings = @($script:Findings)
        repairActions = @($script:RepairActions)
        onlineStatus = $script:OnlineStatus
        report = $reportPath
        summary = $summaryLine
    }
    Write-Utf8 -Path $jsonPath -Text ($json | ConvertTo-Json -Depth 6)
    Write-Output ('REPORT=' + $reportPath)
    Write-Output ('SUMMARY_PATH=' + $summaryPath)
    Write-Output ('STATUS=' + $status)
    Write-Output ('FINDINGS=' + $script:Findings.Count)
    Write-Output ('CRITICAL=' + $critical)
    Write-Output ('WARN=' + $warn)
    Write-Output ('INFO=' + $info)
    Write-Output ('REPAIRABLE=' + $repairable)
    Write-Output ('REPAIRED=' + $repaired)
    Write-Output ('RUNNING=' + $running)
    Write-Output ('SUMMARY_TEXT=' + $summaryLine)
}

function Write-MonitorEvent {
    param([string]$Path, [hashtable]$Event)
    $line = ($Event | ConvertTo-Json -Compress -Depth 5)
    [System.IO.File]::AppendAllText($Path, $line + "`r`n", (New-Object System.Text.UTF8Encoding($false)))
}

function Get-RecentEventLog {
    param([datetime]$Since)
    $rows = @()
    try {
        $events = Get-WinEvent -FilterHashtable @{ LogName = 'Application'; StartTime = $Since; Level = 2 } -MaxEvents 80 -ErrorAction SilentlyContinue
        foreach ($e in $events) {
            $message = ''
            try { $message = $e.Message } catch { }
            if ($message -match 'DeepSeek Harness|dsh|electron|Node\.js') {
                $rows += [PSCustomObject]@{
                    Time = $e.TimeCreated.ToString('yyyy-MM-dd HH:mm:ss')
                    Id = $e.Id
                    Provider = $e.ProviderName
                    Message = $message
                }
            }
        }
    } catch { }
    return @($rows)
}

function Get-RecentCrashDumps {
    param([datetime]$Since)
    $rows = @()
    $dir = Join-Path $env:LOCALAPPDATA 'CrashDumps'
    if (Test-Path -LiteralPath $dir) {
        $rows = @(Get-ChildItem -LiteralPath $dir -File -Filter '*.dmp' -ErrorAction SilentlyContinue |
            Where-Object { $_.LastWriteTime -ge $Since } |
            Sort-Object LastWriteTime -Descending |
            Select-Object -First 10)
    }
    return $rows
}

function Write-CrashReport {
    param([string]$Reason, [datetime]$StartedAt)
    $endedAt = Get-Date
    $crashPattern = $false
    foreach ($id in $script:LogFindingIds.Keys) {
        if ($id -match 'crash|oom|gpu|renderer|uncaught|module|port') { $crashPattern = $true }
    }
    $status = if ($crashPattern) { 'crash' } else { 'exit' }
    $crashDir = Join-Path $script:ReportRoot 'monitor\crashes'
    if (-not (Test-Path -LiteralPath $crashDir)) { New-Item -ItemType Directory -Force -Path $crashDir | Out-Null }
    $reportPath = Join-Path $crashDir ($script:Stamp + '-' + $InstanceName + '.md')
    $sb = New-Object System.Text.StringBuilder
    [void]$sb.AppendLine('# DSH 客户端退出/崩溃报告')
    [void]$sb.AppendLine('')
    [void]$sb.AppendLine('- 实例：`' + $InstanceName + '`')
    [void]$sb.AppendLine('- 监控开始：' + $StartedAt.ToString('yyyy-MM-dd HH:mm:ss'))
    [void]$sb.AppendLine('- 记录时间：' + $endedAt.ToString('yyyy-MM-dd HH:mm:ss'))
    [void]$sb.AppendLine('- 结束原因：' + $Reason)
    [void]$sb.AppendLine('- 判定：**' + $status + '**（crash 表示日志命中崩溃模式；exit 表示未命中，可能是正常退出）')
    [void]$sb.AppendLine('- 进程 PID：' + $ProcessId)
    [void]$sb.AppendLine('')
    [void]$sb.AppendLine('## 现象')
    if ($status -eq 'crash') {
        [void]$sb.AppendLine('监控期间日志命中崩溃/异常模式，客户端随后退出。具体命中项见“日志证据”。')
    } else {
        [void]$sb.AppendLine('客户端进程已退出，但监控未在日志尾部命中崩溃模式。可能是用户正常退出、更新重启或监控超时。')
    }
    [void]$sb.AppendLine('')
    [void]$sb.AppendLine('## 日志证据')
    $files = @(Get-LogCandidates)
    if ($files.Count -eq 0) {
        [void]$sb.AppendLine('未找到日志文件。')
    } else {
        foreach ($file in $files | Select-Object -First 8) {
            [void]$sb.AppendLine('### `' + $file + '`')
            [void]$sb.AppendLine('```text')
            foreach ($line in @(Get-TailLines -Path $file -Count 40)) {
                if ($line.Length -gt 240) { $line = $line.Substring(0, 240) + '…' }
                [void]$sb.AppendLine($line)
            }
            [void]$sb.AppendLine('```')
            [void]$sb.AppendLine('')
        }
    }
    [void]$sb.AppendLine('## Windows 应用程序事件')
    $events = @(Get-RecentEventLog -Since $StartedAt.AddMinutes(-2))
    if ($events.Count -eq 0) {
        [void]$sb.AppendLine('未找到与 DeepSeek Harness / dsh / Electron 相关的错误级事件。')
    } else {
        foreach ($e in $events | Select-Object -First 12) {
            [void]$sb.AppendLine('- ' + $e.Time + ' · ' + $e.Provider + ' · ' + $e.Id + '：' + (($e.Message -replace "`r?`n", ' ').Substring(0, [Math]::Min(500, ($e.Message -replace "`r?`n", ' ').Length))))
        }
    }
    [void]$sb.AppendLine('')
    [void]$sb.AppendLine('## 崩溃转储')
    $dumps = @(Get-RecentCrashDumps -Since $StartedAt.AddMinutes(-2))
    if ($dumps.Count -eq 0) {
        [void]$sb.AppendLine('未发现新的 .dmp 文件。')
    } else {
        foreach ($d in $dumps) { [void]$sb.AppendLine('- `' + $d.FullName + '`（' + $d.Length + ' bytes，' + $d.LastWriteTime.ToString('yyyy-MM-dd HH:mm:ss') + '）') }
    }
    [void]$sb.AppendLine('')
    [void]$sb.AppendLine('## 初步原因与建议')
    if ($status -eq 'crash') {
        [void]$sb.AppendLine('1. 先按报告中的日志关键字定位：OOM、GPU、渲染进程、模块缺失或端口占用。')
        [void]$sb.AppendLine('2. 退出客户端后运行启动器的“一键修复”，只做可回滚的锁/桥接/缓存清理。')
        [void]$sb.AppendLine('3. 若同一错误重复出现，保留本报告和对应日志，再升级到代码/安装包排查。')
    } else {
        [void]$sb.AppendLine('1. 若是用户主动退出或更新重启，无需修复。')
        [void]$sb.AppendLine('2. 若客户端在无提示情况下消失，请再次启动监控并复现，重点看退出前 120 行日志和 Windows 事件。')
    }
    [void]$sb.AppendLine('')
    [void]$sb.AppendLine('## 风险提醒')
    [void]$sb.AppendLine('- 本报告是证据汇总，不替代代码级根因分析；不要把“未命中关键字”当作“没有崩溃”。')
    [void]$sb.AppendLine('- 不要删除 `sessions`、`.credentials.yaml`、`profiles` 或插件目录来“试试看”。')
    Write-Utf8 -Path $reportPath -Text $sb.ToString()
    $summaryPath = Join-Path $crashDir ($script:Stamp + '-' + $InstanceName + '.txt')
    $crashSummaryLines = @(
        'STATUS=' + $status
        'INSTANCE=' + $InstanceName
        'PID=' + $ProcessId
        'STARTED_AT=' + $StartedAt.ToString('o')
        'ENDED_AT=' + $endedAt.ToString('o')
        'REASON=' + $Reason
        'REPORT=' + $reportPath
    )
    Write-Utf8 -Path $summaryPath -Text ($crashSummaryLines -join "`r`n")
    Write-Output ('CRASH_STATUS=' + $status)
    Write-Output ('CRASH_REPORT=' + $reportPath)
    Write-Output ('CRASH_SUMMARY=' + $summaryPath)
}

function Invoke-Monitor {
    $script:Mode = 'Monitor'
    $monitorDir = Join-Path $script:ReportRoot 'monitor'
    if (-not (Test-Path -LiteralPath $monitorDir)) { New-Item -ItemType Directory -Force -Path $monitorDir | Out-Null }
    $lockPath = Join-Path $monitorDir ($InstanceName + '.lock')
    $jsonlPath = Join-Path $monitorDir ($InstanceName + '.jsonl')
    if (Test-Path -LiteralPath $lockPath) {
        $oldPid = 0
        try { $oldPid = [int](Get-Content -LiteralPath $lockPath -TotalCount 1) } catch { }
        if (Test-ProcessAlive -TargetId $oldPid) {
            Write-Output ('MONITOR_ALREADY_RUNNING=' + $oldPid)
            return
        }
        Move-ToRecycle -Path $lockPath -Reason 'stale-monitor-lock' | Out-Null
    }
    if ($ProcessId -le 0) {
        $candidates = @(Get-DshProcesses)
        if ($candidates.Count -eq 0) {
            Write-Output 'MONITOR_ERROR=未找到客户端进程'
            return
        }
        $ProcessId = ($candidates | Sort-Object StartTime -Descending | Select-Object -First 1).Id
    }
    $startedAt = Get-Date
    Write-Utf8 -Path $lockPath -Text ([string]$PID)
    Write-MonitorEvent -Path $jsonlPath -Event @{ event = 'start'; at = $startedAt.ToString('o'); monitorPid = $PID; targetPid = $ProcessId; instance = $InstanceName }
    $seen = @{}
    $lastHeartbeat = Get-Date
    $lastScan = (Get-Date).AddSeconds(-30)
    $reason = '进程退出'
    try {
        while ($true) {
            $alive = Test-ProcessAlive -TargetId $ProcessId
            if (-not $alive) { break }
            if ($MonitorSeconds -gt 0 -and ((Get-Date) - $startedAt).TotalSeconds -ge $MonitorSeconds) {
                $reason = '监控超时'
                break
            }
            Start-Sleep -Seconds ([Math]::Max(1, $IntervalSeconds))
            if (((Get-Date) - $lastHeartbeat).TotalMinutes -ge 5) {
                Write-MonitorEvent -Path $jsonlPath -Event @{ event = 'heartbeat'; at = (Get-Date).ToString('o'); targetPid = $ProcessId; workingSetMB = [math]::Round((Get-Process -Id $ProcessId -ErrorAction SilentlyContinue).WorkingSet64 / 1MB, 1) }
                $lastHeartbeat = Get-Date
            }
            if (((Get-Date) - $lastScan).TotalSeconds -ge 30) {
                $lastScan = Get-Date
                Find-LogFindings
                foreach ($f in $script:Findings) {
                    $key = $f.Id + '|' + $f.Evidence
                    if ($seen.ContainsKey($key)) { continue }
                    $seen[$key] = $true
                    Write-MonitorEvent -Path $jsonlPath -Event @{ event = 'finding'; at = (Get-Date).ToString('o'); id = $f.Id; severity = $f.Severity; title = $f.Title; evidence = $f.Evidence }
                }
                $script:Findings.Clear()
            }
        }
    } finally {
        try { if (Test-Path -LiteralPath $lockPath) { Remove-Item -LiteralPath $lockPath -Force } } catch { }
        Write-MonitorEvent -Path $jsonlPath -Event @{ event = 'exit'; at = (Get-Date).ToString('o'); targetPid = $ProcessId; reason = $reason }
        Write-CrashReport -Reason $reason -StartedAt $startedAt
    }
}

try {
    Resolve-Paths
    Load-Knowledge
    switch ($Action) {
        'Scan' {
            Invoke-Scan
            Write-Report
        }
        'Repair' {
            Invoke-Scan
            Invoke-Repair
            Write-Report
        }
        'Monitor' {
            Invoke-Monitor
        }
    }
} catch {
    Write-Output ('ERROR=' + $_.Exception.Message)
    Write-Output ('ERROR_TYPE=' + $_.Exception.GetType().FullName)
    exit 3
}
