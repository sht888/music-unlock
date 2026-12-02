<#
.SYNOPSIS
    免 PAT 推送：靠 Git Credential Manager 弹浏览器授权，把 main 推到 GitHub。

.DESCRIPTION
    GitHub 账号 + 本机已装 Git Credential Manager（credential.helper=manager）时，
    push 会弹浏览器让你点 Authorize，**不需要手工造 PAT、不把任何 token 写进文件**。

    流程：
      阶段 1  参数与本地状态   规范化仓库 URL、查当前分支 / 工作区是否干净 / 本地分支是否存在
      阶段 2  远端预检         GitHub API 匿名确认仓库存在（404 -> 仓库不存在或拼错）；ls-remote 取远端 HEAD
      阶段 3  配 origin        add 或 set-url，读回校验（并记下运行前的 origin 以便失败回滚）
      阶段 4  push             打印「马上会弹出浏览器…」，git push -u origin <branch>
      阶段 5  读回校验         git ls-remote 取远端 commit 与本地 HEAD 比对，一致才算成功
      阶段 6  后续步骤         GitHub 地址 / Render Blueprint 直连 / 域名几分钟后出

.PARAMETER RepoUrl
    仓库地址，三种写法都收：owner/repo、https://github.com/owner/repo、末尾带不带 .git 都行。
    只支持 github.com；带空格或中文会直接报错。

.PARAMETER Branch
    要推的分支，默认 main。要求本地存在同名分支。

.PARAMETER DryRun
    只做校验 + 打印将执行的命令；不联网、不改 remote。

.PARAMETER SkipRepoCheck
    跳过「GitHub API 匿名确认仓库存在」这一步。私有仓库匿名查也是 404，用它可以跳过误判。

.EXAMPLE
    .\deploy\push-gcm.ps1 -DryRun -RepoUrl alice/music-unlock

.EXAMPLE
    .\deploy\push-gcm.ps1 -RepoUrl https://github.com/alice/music-unlock.git

.NOTES
    退出码：0 成功 / 1 参数或本地状态错误 / 2 远端预检失败 / 3 推送或校验失败。
#>
[CmdletBinding()]
param(
    [string]$RepoUrl = '',
    [string]$Branch = 'main',
    [switch]$DryRun,
    [switch]$SkipRepoCheck
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Continue'

try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }
try { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 } catch { }

$ExitParam = 1
$ExitRemote = 2
$ExitPush = 3
$EmptyTree = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'

# ------------------------------------------------------------------ 输出
function Write-Step([string]$Text) {
    Write-Host ''
    Write-Host "==== $Text ====" -ForegroundColor Cyan
}
function Write-Ok([string]$Text) { Write-Host "[通过] $Text" -ForegroundColor Green }
function Write-Fail([string]$Text) { Write-Host "[错误] $Text" -ForegroundColor Red }
function Write-Warn([string]$Text) { Write-Host "[注意] $Text" -ForegroundColor Yellow }
function Write-Info([string]$Text) { Write-Host "       $Text" -ForegroundColor Gray }

# ------------------------------------------------------------------ 本地 git（短命令，不需要超时）
function Invoke-Git {
    param(
        [string[]]$GitArgs = @(),
        [switch]$AllowFail
    )
    $prev = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    $raw = @()
    $code = 0
    try {
        $global:LASTEXITCODE = 0
        $raw = & git @GitArgs 2>&1
        $code = $global:LASTEXITCODE
    } catch {
        $raw = @($_.Exception.Message)
        $code = 127
    } finally {
        $ErrorActionPreference = $prev
    }
    $lines = @()
    foreach ($item in @($raw)) {
        if ($null -eq $item) { continue }
        $lines += $item.ToString()
    }
    return [pscustomobject]@{
        ExitCode = [int]$code
        Output   = ($lines -join "`n")
        Lines    = $lines
    }
}

# ------------------------------------------------------------------ 带超时的外部命令（push / ls-remote 用，防止 GCM 卡住）
# 不用 Start-Process：PowerShell 5.1 里它和 -RedirectStandard* 一起用时 $proc.ExitCode 会读成 0（把失败当成功）。
# 直接用 System.Diagnostics.Process，退出码和输出都是确定的，而且完全不需要落临时文件。
function ConvertTo-ArgString {
    param([string[]]$Items = @())
    $parts = @()
    foreach ($a in $Items) {
        $s = [string]$a
        if ($s -eq '') { $parts += '""'; continue }
        if ($s -match '[^\w@%+=:,./\\-]') {
            $esc = $s -replace '(\\+)"', '$1$1\"' -replace '(\\+)$', '$1$1'
            $parts += ('"' + $esc + '"')
        } else {
            $parts += $s
        }
    }
    return ($parts -join ' ')
}

function Get-TaskText {
    param($Task)
    if ($null -eq $Task) { return '' }
    try {
        if ($Task.Wait(3000)) { return [string]$Task.Result }
    } catch { }
    return ''
}

function Invoke-NativeTimed {
    param(
        [string]$Exe = 'git',
        [string[]]$ArgList = @(),
        [string]$WorkDir = '',
        [int]$TimeoutSec = 180
    )
    $code = 1
    $timedOut = $false
    $text = ''
    try {
        $psi = New-Object System.Diagnostics.ProcessStartInfo
        $psi.FileName = $Exe
        $psi.Arguments = (ConvertTo-ArgString -Items $ArgList)
        if (-not [string]::IsNullOrEmpty($WorkDir)) { $psi.WorkingDirectory = $WorkDir }
        $psi.UseShellExecute = $false
        $psi.RedirectStandardOutput = $true
        $psi.RedirectStandardError = $true
        $psi.CreateNoWindow = $true
        $proc = [System.Diagnostics.Process]::Start($psi)
        $outTask = $proc.StandardOutput.ReadToEndAsync()
        $errTask = $proc.StandardError.ReadToEndAsync()
        $finished = $proc.WaitForExit($TimeoutSec * 1000)
        if (-not $finished) {
            $timedOut = $true
            try { $proc.Kill() } catch { }
            try { $null = $proc.WaitForExit(5000) } catch { }
            $code = 124
        } else {
            $proc.WaitForExit()
            $code = [int]$proc.ExitCode
        }
        $parts = @()
        $o = Get-TaskText -Task $outTask
        $e = Get-TaskText -Task $errTask
        if (-not [string]::IsNullOrEmpty($o)) { $parts += $o.Trim() }
        if (-not [string]::IsNullOrEmpty($e)) { $parts += $e.Trim() }
        $text = ($parts -join "`n")
        try { $proc.Dispose() } catch { }
    } catch {
        $text = $_.Exception.Message
        $code = 127
    }
    return [pscustomobject]@{
        ExitCode = [int]$code
        Output   = $text
        TimedOut = $timedOut
    }
}

# ------------------------------------------------------------------ 匿名 GET（查仓库是否存在）
function Invoke-AnonGet {
    param([string]$Uri = '')
    $headers = @{
        Accept                   = 'application/vnd.github+json'
        'User-Agent'             = 'music-unlock-push-gcm'
        'X-GitHub-Api-Version'   = '2022-11-28'
    }
    try {
        $data = Invoke-RestMethod -Method 'GET' -Uri $Uri -Headers $headers -TimeoutSec 30 -ErrorAction Stop
        return [pscustomobject]@{ Ok = $true; Status = 200; Data = $data; Message = '' }
    } catch {
        $status = 0
        $resp = $null
        try { $resp = $_.Exception.Response } catch { $resp = $null }
        if ($null -ne $resp) {
            try { $status = [int]$resp.StatusCode } catch { $status = 0 }
            if ($status -eq 0) { try { $status = [int]$resp.StatusCode.value__ } catch { $status = 0 } }
        }
        $msg = ''
        try {
            if ($null -ne $_.ErrorDetails) {
                if (-not [string]::IsNullOrEmpty($_.ErrorDetails.Message)) { $msg = [string]$_.ErrorDetails.Message }
            }
        } catch { }
        if ([string]::IsNullOrEmpty($msg)) {
            try { $msg = [string]$_.Exception.Message } catch { $msg = '未知网络错误' }
        }
        return [pscustomobject]@{ Ok = $false; Status = $status; Data = $null; Message = $msg }
    }
}

function Get-RemoteUrl {
    param([string]$Root = '', [string]$Name = 'origin')
    if ([string]::IsNullOrEmpty($Root)) { return '' }
    $r = Invoke-Git -GitArgs @('-C', $Root, 'config', '--get', ('remote.' + $Name + '.url')) -AllowFail
    if ($r.ExitCode -eq 0) { return $r.Output.Trim() }
    return ''
}

# credential.helper 的简短描述（判断 GCM 在不在）
function Get-CredHelperDesc {
    $prev = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    $raw = @()
    try {
        $global:LASTEXITCODE = 0
        $raw = & git config --get-all credential.helper 2>&1
    } catch {
        $raw = @()
    } finally {
        $ErrorActionPreference = $prev
    }
    $items = @()
    foreach ($item in @($raw)) {
        if ($null -eq $item) { continue }
        $t = $item.ToString().Trim()
        if (-not [string]::IsNullOrEmpty($t)) { $items += $t }
    }
    if ($items.Count -eq 0) { return '（未配置 credential.helper）' }
    return ($items -join ', ')
}

Write-Host '############################################################' -ForegroundColor Cyan
Write-Host '#   music-unlock  免 PAT 推送（Git Credential Manager 浏览器授权）  #' -ForegroundColor Cyan
Write-Host '############################################################' -ForegroundColor Cyan

# ================================================================== 阶段 1
Write-Step '阶段 1 参数与本地状态'
$problems = @()

# ---- URL 规范化
$RepoOwner = ''
$RepoName = ''
$WebUrl = ''
$PushUrl = ''
$rawUrl = ''
if ($null -ne $RepoUrl) { $rawUrl = $RepoUrl.Trim() }

if ([string]::IsNullOrEmpty($rawUrl)) {
    $problems += '缺少 -RepoUrl。写成 owner/repo 或 https://github.com/owner/repo。'
} elseif ($rawUrl -match '[^\x20-\x7E]') {
    $problems += ('-RepoUrl 里有非 ASCII 字符（中文/全角/emoji）："{0}"。GitHub 仓库名只能是字母数字和 . _ -，换成纯英文的 owner/repo。' -f $rawUrl)
} elseif ($rawUrl -match '\s') {
    $problems += ('-RepoUrl 里不能有空格："{0}"。GitHub 仓库名只能是字母数字和 . _ -。' -f $rawUrl)
} else {
    $work = $rawUrl
    $hostPart = ''
    $hadScheme = $work -match '://'
    if ($hadScheme) { $work = ($work -split '://', 2)[1] }
    $segs = @($work -split '/')
    if ($hadScheme -or $segs.Count -ge 3) {
        $hostPart = $segs[0]
        if ($segs.Count -ge 2) {
            $work = (@($segs) | Select-Object -Skip 1) -join '/'
        } else {
            $work = ''
        }
    } else {
        $work = (@($segs) | Select-Object -Skip 0) -join '/'
    }
    if (-not [string]::IsNullOrEmpty($hostPart)) {
        $hostLow = $hostPart.ToLower()
        if ($hostLow -ne 'github.com' -and $hostLow -ne 'www.github.com') {
            $problems += ('只支持 github.com 的地址，你给的是 "{0}"。' -f $hostPart)
        }
    }
    $work = $work.Trim()
    while ($work.EndsWith('/')) { $work = $work.Substring(0, $work.Length - 1) }
    if ($work.ToLower().EndsWith('.git')) { $work = $work.Substring(0, $work.Length - 4) }
    while ($work.EndsWith('/')) { $work = $work.Substring(0, $work.Length - 1) }
    if ($work -match '^[A-Za-z0-9][A-Za-z0-9._-]{0,38}/[A-Za-z0-9._-]{1,100}$') {
        $p = $work -split '/', 2
        $RepoOwner = $p[0]
        $RepoName = $p[1]
    } else {
        $problems += ('-RepoUrl 格式不对："{0}"。要写成 owner/repo（如 alice/music-unlock）或 https://github.com/alice/music-unlock，不要带空格/端口/查询串。' -f $rawUrl)
    }
}

if (-not [string]::IsNullOrEmpty($RepoName)) {
    $WebUrl = 'https://github.com/' + $RepoOwner + '/' + $RepoName
    $PushUrl = $WebUrl + '.git'
}

# ---- 分支名
$BranchOk = $false
if ([string]::IsNullOrWhiteSpace($Branch)) {
    $problems += '缺少 -Branch，默认 main；空字符串不合法。'
} elseif ($Branch -match '^[A-Za-z0-9._/-]{1,100}$' -and -not $Branch.StartsWith('-') -and -not $Branch.Contains('..')) {
    $BranchOk = $true
} else {
    $problems += ('-Branch 非法："{0}"。只用字母数字和 . _ / -，不能以 - 开头、不能含 ..。' -f $Branch)
}

# ---- 本地仓库状态
$GitRoot = ''
$CurBranch = ''
$HeadSha = ''
$LocalBranchSha = ''
$DirtyLines = @()
$totalCommits = 0

$gitOk = ($null -ne (Get-Command git -ErrorAction SilentlyContinue))
if (-not $gitOk) {
    $problems += 'PATH 里找不到 git。先装 git（https://git-scm.com/download/win）。'
} else {
    $top = Invoke-Git -GitArgs @('rev-parse', '--show-toplevel') -AllowFail
    if ($top.ExitCode -eq 0 -and -not [string]::IsNullOrWhiteSpace($top.Output)) {
        $GitRoot = $top.Output.Trim()
    } else {
        $problems += '当前目录不在 git 仓库里。先 cd 到仓库根目录。'
    }
}

if (-not [string]::IsNullOrEmpty($GitRoot)) {
    $cb = Invoke-Git -GitArgs @('-C', $GitRoot, 'rev-parse', '--abbrev-ref', 'HEAD') -AllowFail
    if ($cb.ExitCode -eq 0) { $CurBranch = $cb.Output.Trim() }

    $h = Invoke-Git -GitArgs @('-C', $GitRoot, 'rev-parse', 'HEAD') -AllowFail
    if ($h.ExitCode -eq 0) { $HeadSha = $h.Output.Trim() }

    if ($BranchOk) {
        $lb = Invoke-Git -GitArgs @('-C', $GitRoot, 'rev-parse', '--verify', '--quiet', ('refs/heads/' + $Branch)) -AllowFail
        if ($lb.ExitCode -eq 0) {
            $LocalBranchSha = $lb.Output.Trim()
        } else {
            $problems += ('本地没有分支 "{0}"。先 git switch -c {0}（或把 -Branch 改成现有分支，见 git branch）。' -f $Branch)
        }
    }

    $st = Invoke-Git -GitArgs @('-C', $GitRoot, 'status', '--porcelain') -AllowFail
    if ($st.ExitCode -eq 0 -and -not [string]::IsNullOrWhiteSpace($st.Output)) {
        $DirtyLines = @($st.Lines)
        $problems += ('工作区不干净，有 {0} 处未提交改动。本脚本不会自动 commit：先 git add -A 然后 git commit -m "…"，再重跑。' -f $DirtyLines.Count)
    }

    if ($BranchOk -and -not [string]::IsNullOrEmpty($LocalBranchSha)) {
        $cnt = Invoke-Git -GitArgs @('-C', $GitRoot, 'rev-list', '--count', $Branch) -AllowFail
        if ($cnt.ExitCode -eq 0) {
            $parsed = 0
            if ([int]::TryParse($cnt.Output.Trim(), [ref]$parsed)) { $totalCommits = $parsed }
        }
    }
}

# ---- 校验表
Write-Host ('  -RepoUrl    : {0}' -f $(if ([string]::IsNullOrEmpty($rawUrl)) { '（未给）' } else { $rawUrl }))
Write-Host ('  规范化 web  : {0}' -f $(if ([string]::IsNullOrEmpty($WebUrl)) { '（未定）' } else { $WebUrl }))
Write-Host ('  规范化 push : {0}' -f $(if ([string]::IsNullOrEmpty($PushUrl)) { '（未定）' } else { $PushUrl }))
Write-Host ('  owner/repo  : {0}' -f $(if ([string]::IsNullOrEmpty($RepoName)) { '（未定）' } else { $RepoOwner + '/' + $RepoName }))
Write-Host ('  -Branch     : {0}' -f $Branch)
Write-Host ('  git 仓库根  : {0}' -f $(if ([string]::IsNullOrEmpty($GitRoot)) { '（未识别）' } else { $GitRoot }))
Write-Host ('  当前分支    : {0}' -f $(if ([string]::IsNullOrEmpty($CurBranch)) { '（未知）' } else { $CurBranch }))
Write-Host ('  本地 HEAD   : {0}' -f $(if ([string]::IsNullOrEmpty($HeadSha)) { '（未知）' } else { $HeadSha.Substring(0, [Math]::Min(7, $HeadSha.Length)) }))
Write-Host ('  本地提交数  : {0}' -f $(if ($totalCommits -gt 0) { $totalCommits } else { '（未知）' }))
Write-Host ('  工作区      : {0}' -f $(if ($DirtyLines.Count -gt 0) { ('不干净（' + $DirtyLines.Count + ' 处）') } else { '干净' }))
Write-Host ('  凭据助手    : {0}' -f (Get-CredHelperDesc))
Write-Host ('  -DryRun     : {0}' -f $(if ($DryRun) { '是（不联网、不改 remote）' } else { '否' }))
Write-Host ('  -SkipRepoCheck : {0}' -f $(if ($SkipRepoCheck) { '是（不做匿名存在性检查）' } else { '否' }))

if ($DirtyLines.Count -gt 0) {
    Write-Host ''
    Write-Warn '未提交的文件（前 10 条）：'
    $show = $DirtyLines
    if ($show.Count -gt 10) { $show = @($show[0..9]) }
    foreach ($d in $show) { Write-Info ('  ' + $d) }
}

if ($problems.Count -gt 0) {
    Write-Host ''
    Write-Fail ('阶段 1 没通过，共 {0} 处：' -f $problems.Count)
    foreach ($p in $problems) { Write-Host ('  - {0}' -f $p) -ForegroundColor Red }
    exit $ExitParam
}
Write-Ok '参数与本地状态检查通过'

if (-not [string]::IsNullOrEmpty($CurBranch) -and $CurBranch -ne $Branch) {
    Write-Warn ('当前在分支 "{0}"，要推的是 "{1}"：脚本会推本地 refs/heads/{1}，不会切换分支。' -f $CurBranch, $Branch)
}

# ================================================================== DryRun
if ($DryRun) {
    $promptShow = '$env:GIT_TERMINAL_PROMPT=1'
    $promptNote = '让 Git Credential Manager 能弹浏览器（不设它 GCM 可能静默失败）'
    if (-not [string]::IsNullOrEmpty($env:GIT_TERMINAL_PROMPT)) {
        $promptShow = '$env:GIT_TERMINAL_PROMPT=' + $env:GIT_TERMINAL_PROMPT
        $promptNote = '沿用当前进程已有的设置'
    }
    Write-Step 'DryRun：将要执行的命令（一条都没真跑）'
    Write-Host '--- 阶段 2 远端预检 ---' -ForegroundColor Yellow
    if ($SkipRepoCheck) {
        Write-Info '（-SkipRepoCheck：跳过匿名存在性检查）'
    } else {
        Write-Info ('GET https://api.github.com/repos/' + $RepoOwner + '/' + $RepoName + '    # 匿名；404 = 仓库不存在或拼错')
    }
    Write-Info ('git -C "{0}" ls-remote --heads "{1}" {2}    # 取远端 HEAD，用于算「推送 N 个文件」' -f $GitRoot, $PushUrl, $Branch)
    Write-Host ''
    Write-Host '--- 阶段 3 配 origin ---' -ForegroundColor Yellow
    Write-Info ('git -C "{0}" remote add origin "{1}"     # origin 已存在则改成 set-url' -f $GitRoot, $PushUrl)
    Write-Info ('git -C "{0}" config --get remote.origin.url    # 读回校验' -f $GitRoot)
    Write-Host ''
    Write-Host '--- 阶段 4 推送（会弹浏览器）---' -ForegroundColor Yellow
    Write-Info $promptShow
    Write-Info '马上会弹出浏览器，请点 Authorize 完成 GitHub 登录'
    Write-Info ('git -C "{0}" push -u origin {1}' -f $GitRoot, $Branch)
    Write-Host ''
    Write-Host '--- 阶段 5 读回校验 ---' -ForegroundColor Yellow
    Write-Info ('git -C "{0}" ls-remote --heads origin {1}    # 与本地 git rev-parse {1} 比对' -f $GitRoot, $Branch)
    Write-Host ''
    Write-Host '--- 阶段 6 后续步骤 ---' -ForegroundColor Yellow
    Write-Info ('GitHub：' + $WebUrl)
    Write-Info ('Render Blueprint：https://dashboard.render.com/blueprint/new?repo=' + $WebUrl)
    Write-Info ($promptShow + '   # ' + $promptNote)
    Write-Host ''
    Write-Host '------------------------------------------------------------' -ForegroundColor Cyan
    Write-Host 'DryRun 结束：没有联网、没有改 remote、没有弹任何窗口。' -ForegroundColor Green
    Write-Host '去掉 -DryRun 就会真的推。' -ForegroundColor Green
    exit 0
}

# ================================================================== 阶段 2 远端预检
Write-Step '阶段 2 远端预检'

if (-not $SkipRepoCheck) {
    $check = Invoke-AnonGet -Uri ('https://api.github.com/repos/' + $RepoOwner + '/' + $RepoName)
    if ($check.Ok) {
        Write-Ok ('仓库存在：' + $WebUrl)
    } elseif ($check.Status -eq 404) {
        Write-Fail ('仓库不存在或拼错：' + $WebUrl)
        Write-Info '匿名访问私有仓库也会是 404。确认仓库已经在 GitHub 上建好、owner/repo 没拼错。'
        Write-Info '如果确认仓库存在（私有），加 -SkipRepoCheck 跳过这一步重跑。'
        $origNow = Get-RemoteUrl -Root $GitRoot -Name 'origin'
        if ([string]::IsNullOrEmpty($origNow)) {
            Write-Info 'origin 未改动：失败发生在远端预检阶段，还没轮到配 remote（当前没有 origin）。'
        } else {
            Write-Info ('origin 未改动：失败发生在远端预检阶段，还没轮到配 remote（当前 origin = ' + $origNow + '）。')
        }
        exit $ExitRemote
    } elseif ($check.Status -eq 403 -or $check.Status -eq 401) {
        Write-Warn ('匿名查仓库被拒（HTTP {0}，通常是 API 限流）。跳过存在性检查继续。' -f $check.Status)
    } elseif ($check.Status -eq 0) {
        Write-Fail '连不上 api.github.com（DNS/代理/防火墙）。先确认浏览器能打开 https://api.github.com/zen。'
        Write-Info $check.Message
        exit $ExitRemote
    } else {
        Write-Warn ('匿名查仓库返回 HTTP {0}，跳过存在性检查继续。' -f $check.Status)
    }
} else {
    Write-Info '（-SkipRepoCheck：已跳过匿名存在性检查）'
}

# 取远端当前 HEAD（用于算推送了多少文件；取不到不当失败）
$RemoteOldSha = ''
$ls = Invoke-NativeTimed -Exe 'git' -ArgList @('-C', $GitRoot, 'ls-remote', '--heads', $PushUrl, $Branch) -WorkDir $GitRoot -TimeoutSec 45
if ($ls.TimedOut) {
    Write-Warn 'ls-remote 45 秒没回来，跳过「远端当前 HEAD」统计。'
} elseif ($ls.ExitCode -ne 0) {
    Write-Warn 'ls-remote 没成功（私有仓库或网络问题），继续推送；推送阶段会再暴露真实原因。'
} else {
    foreach ($line in @($ls.Output -split "`n")) {
        $t = $line.Trim()
        if ($t -match '^([0-9a-f]{40})\s+refs/heads/(.+)$') {
            if ($Matches[2] -eq $Branch) { $RemoteOldSha = $Matches[1] }
        }
    }
    if ([string]::IsNullOrEmpty($RemoteOldSha)) {
        Write-Info ('远端还没有分支 {0}（首次推送）' -f $Branch)
    } else {
        Write-Info ('远端当前 {0} = {1}' -f $Branch, $RemoteOldSha.Substring(0, 7))
    }
}

# ================================================================== 阶段 3 配 origin
Write-Step '阶段 3 配 origin'
$OriginBefore = Get-RemoteUrl -Root $GitRoot -Name 'origin'
if ([string]::IsNullOrEmpty($OriginBefore)) {
    Write-Info '运行前没有 origin -> git remote add'
    $null = Invoke-Git -GitArgs @('-C', $GitRoot, 'remote', 'add', 'origin', $PushUrl) -AllowFail
} else {
    Write-Info ('origin 运行前是：' + $OriginBefore + ' -> git remote set-url')
    $null = Invoke-Git -GitArgs @('-C', $GitRoot, 'remote', 'set-url', 'origin', $PushUrl) -AllowFail
}

$OriginNow = Get-RemoteUrl -Root $GitRoot -Name 'origin'
if ($OriginNow -ne $PushUrl) {
    $null = Invoke-Git -GitArgs @('-C', $GitRoot, 'remote', 'remove', 'origin') -AllowFail
    $null = Invoke-Git -GitArgs @('-C', $GitRoot, 'remote', 'add', 'origin', $PushUrl) -AllowFail
    $OriginNow = Get-RemoteUrl -Root $GitRoot -Name 'origin'
}

function Restore-Origin {
    if ([string]::IsNullOrEmpty($OriginBefore)) {
        $null = Invoke-Git -GitArgs @('-C', $GitRoot, 'remote', 'remove', 'origin') -AllowFail
        Write-Info 'origin 已恢复：运行前没有 origin，现在也删掉（不留指向失败仓库的 remote）'
    } else {
        $null = Invoke-Git -GitArgs @('-C', $GitRoot, 'remote', 'set-url', 'origin', $OriginBefore) -AllowFail
        Write-Info ('origin 已恢复成运行前的地址：' + $OriginBefore)
    }
}

if ($OriginNow -ne $PushUrl) {
    Write-Fail '配 remote 失败：origin 没能指到目标地址（读回报文对不上）。'
    exit $ExitPush
}
Write-Ok ('origin = ' + $PushUrl)

# ================================================================== 阶段 4 push
Write-Step '阶段 4 推送（git push -u origin <branch>）'

$promptBefore = $env:GIT_TERMINAL_PROMPT
if ([string]::IsNullOrEmpty($promptBefore)) {
    $env:GIT_TERMINAL_PROMPT = '1'
    Write-Info 'GIT_TERMINAL_PROMPT=1（脚本补上的：不设它 Git Credential Manager 可能静默失败）'
} else {
    Write-Info ('GIT_TERMINAL_PROMPT=' + $promptBefore + '（沿用调用方已有的设置）')
}
Write-Host ''
Write-Host '  马上会弹出浏览器，请点 Authorize 完成 GitHub 登录' -ForegroundColor Yellow
if (-not [string]::IsNullOrEmpty((Get-CredHelperDesc))) {
    Write-Host ('  凭据助手：' + (Get-CredHelperDesc) + '（授权一次后会被它缓存，下次不用再点）') -ForegroundColor Yellow
}
Write-Host ''

$pushRes = Invoke-NativeTimed -Exe 'git' -ArgList @('-C', $GitRoot, 'push', '-u', 'origin', $Branch) -WorkDir $GitRoot -TimeoutSec 300

if ($pushRes.TimedOut) {
    Write-Fail '推送 300 秒没回来，已中止。多半是浏览器窗口没点 Authorize，或网络断了。'
    Restore-Origin
    exit $ExitPush
}

# 双保险：退出码非 0，或输出里出现 fatal:，都当失败（退出码读错过一次，这里不再只信它）
$pushFailedByText = ($pushRes.Output -match '(?im)^\s*fatal:')
if ($pushRes.ExitCode -ne 0 -or $pushFailedByText) {
    $out = $pushRes.Output
    if ($pushRes.ExitCode -ne 0) {
        Write-Fail ('推送失败（git 退出码 {0}）。' -f $pushRes.ExitCode)
    } else {
        Write-Fail '推送失败（git 输出里出现 fatal:，退出码不可信，按失败处理）。'
    }
    if ($out -match '(?i)repository not found|does not appear to be a git repository|(?<![\d])404(?![\d])') {
        Write-Info '判断：仓库不存在或拼错。回到 GitHub 确认 owner/repo 拼写，确认仓库已经建好。'
    } elseif ($out -match '(?i)terminal prompts disabled|could not read Username|could not read Password|Authentication failed|Permission to .* denied|(?<![\d])40[13](?![\d])') {
        Write-Info '判断：浏览器授权没完成（或没有这个仓库的写权限）。重跑一次，浏览器窗口里点 Authorize；没弹窗就检查 credential.helper=manager 是否还在。'
    } elseif ($out -match '(?i)non-fast-forward|fetch first|rejected') {
        Write-Info ('判断：远端有本地没有的提交（或被分支保护拒绝）。先 git pull --rebase origin ' + $Branch + ' 再重跑。')
    }
    $allLines = @()
    foreach ($l in @($out -split "`n")) {
        if (-not [string]::IsNullOrWhiteSpace($l)) { $allLines += $l.TrimEnd() }
    }
    $tail = $allLines
    if ($allLines.Count -gt 5) { $tail = @($allLines[($allLines.Count - 5)..($allLines.Count - 1)]) }
    Write-Info 'git 原始输出（最后 5 行）：'
    foreach ($l in $tail) { Write-Host ('    ' + $l) -ForegroundColor DarkGray }
    Restore-Origin
    exit $ExitPush
}

Write-Ok 'git push 返回成功'
if (-not [string]::IsNullOrWhiteSpace($pushRes.Output)) {
    foreach ($l in @($pushRes.Output -split "`n")) { Write-Info ('  ' + $l.TrimEnd()) }
}

# ================================================================== 阶段 5 读回校验
Write-Step '阶段 5 读回校验（远端 commit 必须和本地 HEAD 一致）'
$localSha = ''
$lb = Invoke-Git -GitArgs @('-C', $GitRoot, 'rev-parse', ('refs/heads/' + $Branch)) -AllowFail
if ($lb.ExitCode -eq 0) { $localSha = $lb.Output.Trim() }

$verify = Invoke-NativeTimed -Exe 'git' -ArgList @('-C', $GitRoot, 'ls-remote', '--heads', 'origin', $Branch) -WorkDir $GitRoot -TimeoutSec 60
$remoteSha = ''
if ($verify.TimedOut) {
    Write-Fail '读回校验超时（60 秒）。'
} elseif ($verify.ExitCode -ne 0) {
    Write-Fail ('读回校验失败（git 退出码 {0}）。' -f $verify.ExitCode)
    foreach ($l in @($verify.Output -split "`n")) { Write-Host ('    ' + $l) -ForegroundColor DarkGray }
} else {
    foreach ($line in @($verify.Output -split "`n")) {
        $t = $line.Trim()
        if ($t -match '^([0-9a-f]{40})\s+refs/heads/(.+)$') {
            if ($Matches[2] -eq $Branch) { $remoteSha = $Matches[1] }
        }
    }
}

if ([string]::IsNullOrEmpty($remoteSha)) {
    Write-Fail ('远端找不到分支 {0}：推送没真正落地（地址不对、无写权限，或被分支保护规则拦了）。' -f $Branch)
    Restore-Origin
    exit $ExitPush
}

$remoteShort = $remoteSha.Substring(0, [Math]::Min(7, $remoteSha.Length))
if ($remoteSha -ne $localSha) {
    Write-Fail ('远端 commit 与本地不一致：远端 {0} / 本地 {1}。' -f $remoteShort, $localSha.Substring(0, 7))
    Write-Info '常见原因：远端有别人的新提交（先 git pull --rebase），或分支保护规则把这次 push 变成了一次合并。'
    exit $ExitPush
}
Write-Ok ('远端 {0} = 本地 HEAD {1}（一致，推送真的落地了）' -f $remoteShort, $localSha.Substring(0, 7))

# 统计「推送了多少文件 / 多少提交」
$commitCount = 0
$fileCount = 0
$baseSha = $RemoteOldSha
if (-not [string]::IsNullOrEmpty($baseSha)) {
    $hasBase = Invoke-Git -GitArgs @('-C', $GitRoot, 'cat-file', '-e', ($baseSha + '^{commit}')) -AllowFail
    if ($hasBase.ExitCode -ne 0) { $baseSha = '' }
}
if ([string]::IsNullOrEmpty($baseSha)) { $baseSha = $EmptyTree }

$cRange = Invoke-Git -GitArgs @('-C', $GitRoot, 'rev-list', '--count', ($baseSha + '..' + $Branch)) -AllowFail
if ($cRange.ExitCode -eq 0) { $n = 0; if ([int]::TryParse($cRange.Output.Trim(), [ref]$n)) { $commitCount = $n } }
$fDiff = Invoke-Git -GitArgs @('-C', $GitRoot, 'diff', '--name-only', ($baseSha + '..' + $Branch)) -AllowFail
if ($fDiff.ExitCode -eq 0) {
    $fcount = 0
    foreach ($line in @($fDiff.Output -split "`n")) {
        if (-not [string]::IsNullOrWhiteSpace($line)) { $fcount++ }
    }
    $fileCount = $fcount
}
Write-Ok ('已推送 {0} 个文件（{1} 个提交），远端 {2} = {3}' -f $fileCount, $commitCount, $Branch, $remoteShort)

# ================================================================== 阶段 6 后续步骤
Write-Step '阶段 6 后续步骤：让它变成公网网址'
Write-Host ''
Write-Host ('GitHub 仓库：' + $WebUrl) -ForegroundColor Green
Write-Host ('Render Blueprint 直连：https://dashboard.render.com/blueprint/new?repo=' + $WebUrl) -ForegroundColor Green
Write-Info 'Apply 后 2~3 分钟出域名：https://<服务名>.onrender.com'
Write-Info '（Render 免费实例 15 分钟无请求会休眠，首访要等 20~40 秒；想免费又不想等就上 HF Space，见 deploy/HF-SPACE.md）'
Write-Info ('验证：curl -i https://<服务名>.onrender.com/healthz   ->   200，JSON 里能看到 version / sources')
Write-Host ''
Write-Host '------------------------------------------------------------' -ForegroundColor Cyan
Write-Host ('完成：main 已推到 ' + $WebUrl) -ForegroundColor Green
Write-Host '全程没生成 PAT、没有把任何 token 写进文件（凭据由 Git Credential Manager 缓存）。' -ForegroundColor Green
exit 0
