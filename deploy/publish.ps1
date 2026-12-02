<#
.SYNOPSIS
    一键发布：建 GitHub 仓库 -> 推送 main -> 打印云端部署的后续步骤。

.DESCRIPTION
    三个阶段，每个阶段都能单独跳过，失败给中文原因：

      阶段 1  建仓库        POST https://api.github.com/user/repos        （-SkipCreate 跳过）
      阶段 2  配 remote 推送  git remote add/set-url + git push -u main     （-SkipPush   跳过）
                            推送成功后立刻把 origin 改回不含 token 的 URL
      阶段 3  打印后续步骤   Render Blueprint 链接 / 仓库变量 API_BASE_URL / Pages 开关

    token 只在本进程内存里用，绝不写进任何文件（连 .git/config 都会在推送后立刻清干净）。

.PARAMETER Token
    GitHub PAT。classic 勾 repo；fine-grained 勾 Administration: Read and write + Contents: Read and write。

.PARAMETER Repo
    已存在的仓库，写成 owner/name 或完整 URL（https://github.com/owner/name）。

.PARAMETER RepoName
    新建仓库名；没给 -Repo 时用它，owner 取 token 的登录名。

.PARAMETER Private
    新仓库设为私有（默认公开，公开仓库才能白嫖 Pages / Actions）。

.PARAMETER SkipCreate
    跳过阶段 1（仓库已经建好了）。

.PARAMETER SkipPush
    跳过阶段 2（代码已经推过了，只想看后续步骤）。

.PARAMETER DryRun
    只做参数校验 + 打印将要执行的命令（token 打码成 ghp_***）；不发任何网络请求、不改本地仓库。

.EXAMPLE
    .\deploy\publish.ps1 -DryRun -RepoName demo-test

.EXAMPLE
    .\deploy\publish.ps1 -Token ghp_xxxxxxxx -RepoName music-unlock

.NOTES
    退出码：0 成功 / 1 参数错误 / 2 GitHub API 失败 / 3 git 操作失败。
#>
[CmdletBinding()]
param(
    [string]$Token = '',
    [string]$Repo = '',
    [string]$RepoName = '',
    [switch]$Private,
    [switch]$SkipCreate,
    [switch]$SkipPush,
    [switch]$DryRun
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Continue'

# 中文输出在重定向/管道里也不乱码（拿不到控制台时忽略）
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }
try { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 } catch { }

$ExitParam = 1
$ExitApi = 2
$ExitGit = 3

# ------------------------------------------------------------------ 输出小工具
function Write-Step([string]$Text) {
    Write-Host ''
    Write-Host "==== $Text ====" -ForegroundColor Cyan
}
function Write-Ok([string]$Text) { Write-Host "[通过] $Text" -ForegroundColor Green }
function Write-Fail([string]$Text) { Write-Host "[错误] $Text" -ForegroundColor Red }
function Write-Warn([string]$Text) { Write-Host "[注意] $Text" -ForegroundColor Yellow }
function Write-Info([string]$Text) { Write-Host "       $Text" -ForegroundColor Gray }

# 把 token 从任何文本里打码：先按原值替换，再兜底抓 URL 里的 userinfo
function Mask-Secret([string]$Text) {
    if ([string]::IsNullOrEmpty($Text)) { return '' }
    $out = $Text
    if (-not [string]::IsNullOrEmpty($Token) -and $Token.Length -ge 6) {
        $out = $out.Replace($Token, 'ghp_***')
    }
    $out = [regex]::Replace($out, 'https://[^/\s@]+@github\.com', 'https://ghp_***@github.com')
    return $out
}

# ------------------------------------------------------------------ git 包装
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
        # 显式走 $global:LASTEXITCODE：函数作用域里读裸 $LASTEXITCODE 可能读到被上层的副本，导致把失败当成功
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
    $obj = [pscustomobject]@{
        ExitCode = [int]$code
        Output   = ($lines -join "`n")
        Lines    = $lines
    }
    if ($obj.ExitCode -ne 0 -and -not $AllowFail) {
        Write-Fail ("git 执行失败（退出码 {0}）：git {1}" -f $obj.ExitCode, ($GitArgs -join ' '))
        if ($obj.Output) { Write-Info (Mask-Secret $obj.Output) }
    }
    return $obj
}

# ------------------------------------------------------------------ GitHub REST 包装
function Invoke-GitHub {
    param(
        [string]$Method = 'GET',
        [string]$Uri = '',
        [string]$JsonBody = ''
    )
    $headers = @{
        Authorization          = "Bearer $Token"
        Accept                 = 'application/vnd.github+json'
        'X-GitHub-Api-Version' = '2022-11-28'
        'User-Agent'           = 'music-unlock-publish-script'
    }
    $splat = @{
        Method      = $Method
        Uri         = $Uri
        Headers     = $headers
        TimeoutSec  = 60
        ErrorAction = 'Stop'
    }
    if (-not [string]::IsNullOrEmpty($JsonBody)) {
        $splat['Body'] = $JsonBody
        $splat['ContentType'] = 'application/json; charset=utf-8'
    }
    try {
        $data = Invoke-RestMethod @splat
        return [pscustomobject]@{ Ok = $true; Status = 200; Data = $data; Message = '' }
    } catch {
        $status = 0
        $resp = $null
        try { $resp = $_.Exception.Response } catch { $resp = $null }
        if ($null -ne $resp) {
            try { $status = [int]$resp.StatusCode } catch { $status = 0 }
            if ($status -eq 0) {
                try { $status = [int]$resp.StatusCode.value__ } catch { $status = 0 }
            }
        }
        $msg = ''
        try {
            if ($null -ne $_.ErrorDetails) {
                if (-not [string]::IsNullOrEmpty($_.ErrorDetails.Message)) { $msg = [string]$_.ErrorDetails.Message }
            }
        } catch { }
        if ([string]::IsNullOrEmpty($msg) -and $null -ne $resp) {
            try {
                $stream = $resp.GetResponseStream()
                if ($null -ne $stream) {
                    $sr = New-Object System.IO.StreamReader($stream)
                    $msg = $sr.ReadToEnd()
                    $sr.Dispose()
                }
            } catch { }
        }
        if ([string]::IsNullOrEmpty($msg)) {
            try { $msg = [string]$_.Exception.Message } catch { $msg = '未知网络错误' }
        }
        return [pscustomobject]@{ Ok = $false; Status = $status; Data = $null; Message = $msg }
    }
}

# ================================================================== 参数校验
Write-Host '############################################################' -ForegroundColor Cyan
Write-Host '#             music-unlock  一键发布（GitHub -> 公网）      #' -ForegroundColor Cyan
Write-Host '############################################################' -ForegroundColor Cyan

Write-Step '参数校验'

$problems = @()
$tokenBound = $PSBoundParameters.ContainsKey('Token')
$tokenGiven = ($tokenBound -and -not [string]::IsNullOrWhiteSpace($Token))
$needsToken = -not ($SkipCreate -and $SkipPush)

if ($tokenBound -and [string]::IsNullOrWhiteSpace($Token)) {
    $problems += '-Token 传了空字符串。要么整条去掉 -Token（只有 -DryRun 允许不传），要么给一个能建仓库的 GitHub PAT。'
}
if (-not $tokenBound -and $needsToken -and -not $DryRun) {
    $problems += '缺少 -Token。真实发布会调 GitHub API、再 git push，必须给 PAT；想先干跑加 -DryRun。'
}
if ($tokenGiven -and $Token.Length -lt 20) {
    $problems += ('-Token 只有 {0} 位，不像 GitHub PAT（classic 是 ghp_ 开头共 40 位）。' -f $Token.Length)
}

# ---- -Repo 解析：支持 owner/name 与完整 URL
$OwnerFromRepo = ''
$NameFromRepo = ''
$repoRaw = ''
if (-not [string]::IsNullOrWhiteSpace($Repo)) {
    $repoRaw = $Repo.Trim()
    $work = $repoRaw
    $hadScheme = $work -match '://'
    if ($hadScheme) { $work = ($work -split '://', 2)[1] }
    # 只有「带 scheme」或「至少三段」时才把第一段当主机名剥掉：
    #   https://github.com/owner/name -> owner/name ; github.com/owner/name -> owner/name ; owner/name 原样
    $segCount = @($work -split '/').Count
    if ($hadScheme -or $segCount -ge 3) {
        $firstSlash = $work.IndexOf('/')
        if ($firstSlash -ge 0) { $work = $work.Substring($firstSlash + 1) } else { $work = '' }
    }
    $work = $work.Trim('/')
    if ($work.ToLower().EndsWith('.git')) { $work = $work.Substring(0, $work.Length - 4) }
    $work = $work.Trim('/')
    if ($work -match '^[A-Za-z0-9][A-Za-z0-9._-]{0,38}/[A-Za-z0-9._-]{1,100}$') {
        $p = $work -split '/', 2
        $OwnerFromRepo = $p[0]
        $NameFromRepo = $p[1]
    } else {
        $problems += ('-Repo 格式不对："{0}"。要写成 owner/name（如 alice/music-unlock）或 https://github.com/alice/music-unlock，不能带空格。' -f $repoRaw)
    }
}

# ---- -RepoName 校验
$NameFromArg = ''
if (-not [string]::IsNullOrWhiteSpace($RepoName)) {
    $rn = $RepoName.Trim()
    if ($rn -eq '.' -or $rn -eq '..' -or $rn -notmatch '^[A-Za-z0-9._-]{1,100}$') {
        $problems += ('-RepoName 非法："{0}"。只能字母数字和 . _ -，长度 1~100，不能是 . 或 ..。' -f $rn)
    } else {
        $NameFromArg = $rn
    }
}

if (-not [string]::IsNullOrEmpty($NameFromRepo) -and -not [string]::IsNullOrEmpty($NameFromArg) -and $NameFromRepo -ne $NameFromArg) {
    $problems += ('参数冲突：-Repo 里的仓库名是 "{0}"，-RepoName 是 "{1}"，两个只留一个。' -f $NameFromRepo, $NameFromArg)
}

$Owner = $OwnerFromRepo
$RepoFinal = ''
if (-not [string]::IsNullOrEmpty($NameFromArg)) { $RepoFinal = $NameFromArg }
elseif (-not [string]::IsNullOrEmpty($NameFromRepo)) { $RepoFinal = $NameFromRepo }

if ([string]::IsNullOrEmpty($RepoFinal)) {
    $problems += '缺少目标仓库：给 -Repo owner/name（已有仓库）或 -RepoName 新仓库名（owner 取 token 登录名）。'
}

# ---- git 环境（只读检查，DryRun 也做）
$GitRoot = ''
$gitAvailable = $false
$gitCmd = Get-Command git -ErrorAction SilentlyContinue
if ($null -ne $gitCmd) { $gitAvailable = $true }

if (-not $gitAvailable) {
    if (-not $SkipPush) {
        $problems += 'PATH 里找不到 git。阶段 2 要推送，先装 git（https://git-scm.com/download/win），或加 -SkipPush 只做建仓库。'
    }
} else {
    $top = Invoke-Git -GitArgs @('rev-parse', '--show-toplevel') -AllowFail
    if ($top.ExitCode -eq 0 -and -not [string]::IsNullOrWhiteSpace($top.Output)) {
        $GitRoot = $top.Output.Trim()
    } elseif (-not $SkipPush) {
        $problems += '当前目录不在 git 仓库里。阶段 2 要推送，先 cd 到仓库根目录再跑（或加 -SkipPush）。'
    }
}

$BranchNow = ''
if (-not [string]::IsNullOrEmpty($GitRoot)) {
    $br = Invoke-Git -GitArgs @('-C', $GitRoot, 'rev-parse', '--abbrev-ref', 'HEAD') -AllowFail
    if ($br.ExitCode -eq 0 -and -not [string]::IsNullOrWhiteSpace($br.Output)) { $BranchNow = $br.Output.Trim() }
    if (-not [string]::IsNullOrEmpty($BranchNow) -and $BranchNow -ne 'main' -and -not $SkipPush) {
        $problems += ('当前分支是 "{0}"，不是 main。脚本只推 main：git switch main 之后再跑。' -f $BranchNow)
    }
}

# ---- 校验结果表
$tokenDesc = '未提供（DryRun 允许）'
if ($tokenGiven) { $tokenDesc = ('已提供（{0} 位，输出里一律打码 ghp_***）' -f $Token.Length) }
elseif ($tokenBound) { $tokenDesc = '空字符串（非法）' }

$ownerDesc = $Owner
if ([string]::IsNullOrEmpty($ownerDesc)) {
    if ($DryRun) { $ownerDesc = '（未给；DryRun 不联网解析，会写成占位符）' }
    else { $ownerDesc = '（未给；阶段 1 会用 token 换登录名）' }
}

Write-Host ('  -Token      : {0}' -f $tokenDesc)
Write-Host ('  -Repo       : {0}' -f $(if ([string]::IsNullOrEmpty($repoRaw)) { '（未给）' } else { $repoRaw }))
Write-Host ('  -RepoName   : {0}' -f $(if ([string]::IsNullOrEmpty($NameFromArg)) { '（未给）' } else { $NameFromArg }))
Write-Host ('  owner       : {0}' -f $ownerDesc)
Write-Host ('  仓库名      : {0}' -f $(if ([string]::IsNullOrEmpty($RepoFinal)) { '（未定）' } else { $RepoFinal }))
Write-Host ('  -Private    : {0}' -f $(if ($Private) { '是（私有仓库，Pages 要付费计划）' } else { '否（公开）' }))
Write-Host ('  -SkipCreate : {0}' -f $(if ($SkipCreate) { '是（跳过阶段 1）' } else { '否' }))
Write-Host ('  -SkipPush   : {0}' -f $(if ($SkipPush) { '是（跳过阶段 2）' } else { '否' }))
Write-Host ('  -DryRun     : {0}' -f $(if ($DryRun) { '是（不发网络请求、不改仓库）' } else { '否' }))
Write-Host ('  git 仓库根  : {0}' -f $(if ([string]::IsNullOrEmpty($GitRoot)) { '（未识别）' } else { $GitRoot }))
Write-Host ('  当前分支    : {0}' -f $(if ([string]::IsNullOrEmpty($BranchNow)) { '（未知）' } else { $BranchNow }))

if ($problems.Count -gt 0) {
    Write-Host ''
    Write-Fail ('参数校验没通过，共 {0} 处：' -f $problems.Count)
    foreach ($p in $problems) { Write-Host ('  - {0}' -f $p) -ForegroundColor Red }
    Write-Host ''
    Write-Host '改好再跑。-DryRun 用的是同一套校验规则，不会因为干跑就放宽。'
    exit $ExitParam
}
Write-Ok '参数校验通过'

# 工作区脏不脏（只是提醒，不拦）
if (-not [string]::IsNullOrEmpty($GitRoot)) {
    $dirty = Invoke-Git -GitArgs @('-C', $GitRoot, 'status', '--short') -AllowFail
    if ($dirty.ExitCode -eq 0 -and -not [string]::IsNullOrWhiteSpace($dirty.Output)) {
        Write-Warn '工作区有未提交改动：推送只带走已提交的内容，没提交的改动不会上线。'
    }
}

# ================================================================== DryRun
if ($DryRun) {
    $ownerShow = $Owner
    if ([string]::IsNullOrEmpty($ownerShow)) { $ownerShow = '<你的GitHub登录名>' }
    $tokenShow = 'ghp_***'
    $pushUrlShow = 'https://' + $tokenShow + '@github.com/' + $ownerShow + '/' + $RepoFinal + '.git'
    $cleanUrlShow = 'https://github.com/' + $ownerShow + '/' + $RepoFinal + '.git'
    $webUrlShow = 'https://github.com/' + $ownerShow + '/' + $RepoFinal
    $rootShow = $GitRoot
    if ([string]::IsNullOrEmpty($rootShow)) { $rootShow = '<当前目录>' }

    Write-Step 'DryRun：将要执行的命令（token 已打码，一条都没真跑）'

    Write-Host '--- 阶段 1 建仓库 ---' -ForegroundColor Yellow
    if ($SkipCreate) {
        Write-Info '（-SkipCreate：跳过，不建仓库）'
    } else {
        Write-Info 'POST https://api.github.com/user/repos'
        Write-Info ('  Authorization: Bearer ' + $tokenShow)
        Write-Info '  Accept: application/vnd.github+json'
        Write-Info '  User-Agent: music-unlock-publish-script'
        Write-Info ('  body: {{"name":"{0}","private":{1},"auto_init":false}}' -f $RepoFinal, $Private.ToString().ToLower())
        Write-Info '返回 422 = 仓库已存在 -> 识别为「已存在，继续」'
    }

    Write-Host ''
    Write-Host '--- 阶段 2 配 remote 并推送 ---' -ForegroundColor Yellow
    if ($SkipPush) {
        Write-Info '（-SkipPush：跳过，不配 remote、不推送）'
    } else {
        Write-Info ('git -C "{0}" remote add origin "{1}"     # origin 已存在则改成 set-url' -f $rootShow, $pushUrlShow)
        Write-Info ('git -C "{0}" -c credential.helper= push -u origin main' -f $rootShow)
        Write-Info ('git -C "{0}" remote set-url origin "{1}"   # 推送后立刻把 token 从 .git/config 摘掉' -f $rootShow, $cleanUrlShow)
        Write-Info ('git -C "{0}" config branch.main.remote origin          # -u 写进去的上游也清干净' -f $rootShow)
        Write-Info ('git -C "{0}" config branch.main.merge refs/heads/main' -f $rootShow)
    }

    Write-Host ''
    Write-Host '--- 阶段 3 打印后续步骤 ---' -ForegroundColor Yellow
    Write-Info ('Render Blueprint 直连：https://dashboard.render.com/blueprint/new?repo=' + $webUrlShow)
    Write-Info ('仓库变量：API_BASE_URL = https://<服务名>.onrender.com')
    Write-Info 'Pages 开关：仓库 Settings -> Pages -> Source = GitHub Actions'

    Write-Host ''
    Write-Host '------------------------------------------------------------' -ForegroundColor Cyan
    Write-Host 'DryRun 结束：没有发出任何网络请求，没有改动本地仓库。' -ForegroundColor Green
    Write-Host '去掉 -DryRun 并带上 -Token 就是真发布。' -ForegroundColor Green
    exit 0
}

# ================================================================== 阶段 1
if ([string]::IsNullOrEmpty($Owner)) {
    Write-Step '阶段 1 前置：用 token 换登录名'
    $me = Invoke-GitHub -Method 'GET' -Uri 'https://api.github.com/user'
    if (-not $me.Ok) {
        Write-Fail ('拿不到 token 对应的账号（HTTP {0}）。token 可能无效/过期，或网络到 api.github.com 不通。' -f $me.Status)
        Write-Info (Mask-Secret $me.Message)
        exit $ExitApi
    }
    $login = ''
    try {
        if ($me.Data.PSObject.Properties['login']) { $login = [string]$me.Data.login }
    } catch { $login = '' }
    if ([string]::IsNullOrEmpty($login)) {
        Write-Fail 'token 校验通过但响应里没有 login 字段，无法确定 owner。改用 -Repo owner/name 显式指定。'
        exit $ExitApi
    }
    $Owner = $login
    Write-Ok ('token 登录名：' + $Owner)
}

$FullName = $Owner + '/' + $RepoFinal

if ($SkipCreate) {
    Write-Step '阶段 1 建仓库：-SkipCreate 已跳过'
    Write-Info ('假定 https://github.com/' + $FullName + ' 已存在')
} else {
    Write-Step '阶段 1 建仓库'
    $payload = @{
        name        = $RepoFinal
        private     = [bool]$Private
        auto_init   = $false
        description = 'music-unlock web (node, zero dependencies)'
    } | ConvertTo-Json -Compress
    Write-Info ('POST https://api.github.com/user/repos  body=' + $payload)
    $res = Invoke-GitHub -Method 'POST' -Uri 'https://api.github.com/user/repos' -JsonBody $payload

    if ($res.Ok) {
        $created = $FullName
        try {
            if ($res.Data.PSObject.Properties['full_name']) { $created = [string]$res.Data.full_name }
        } catch { }
        Write-Ok ('仓库已创建：https://github.com/' + $created)
    } elseif ($res.Status -eq 422) {
        Write-Ok ('仓库已存在（HTTP 422），继续：https://github.com/' + $FullName)
        Write-Info '422 通常是「同名仓库已存在」；如果是别的 422（名字非法/被保留），下面这行会写出来。'
        Write-Info (Mask-Secret $res.Message)
    } elseif ($res.Status -eq 401) {
        Write-Fail 'HTTP 401：token 无效、已过期或被吊销。重新生成一个 PAT 再跑。'
        Write-Info (Mask-Secret $res.Message)
        exit $ExitApi
    } elseif ($res.Status -eq 403) {
        Write-Fail 'HTTP 403：token 权限不够（需要 classic 的 repo，或 fine-grained 的 Administration: Read and write），或触发了 API 限流。'
        Write-Info (Mask-Secret $res.Message)
        exit $ExitApi
    } elseif ($res.Status -eq 0) {
        Write-Fail '连不上 api.github.com（DNS/代理/防火墙）。先确认浏览器能打开 https://api.github.com/zen。'
        Write-Info (Mask-Secret $res.Message)
        exit $ExitApi
    } else {
        Write-Fail ('建仓库失败，HTTP {0}。' -f $res.Status)
        Write-Info (Mask-Secret $res.Message)
        exit $ExitApi
    }
}

if (-not [string]::IsNullOrEmpty($Owner) -and -not [string]::IsNullOrEmpty($GitRoot)) {
    # owner 与 token 登录名不同只是提醒（组织仓库常见）
}

# ================================================================== 阶段 2
if ($SkipPush) {
    Write-Step '阶段 2 配 remote 并推送：-SkipPush 已跳过'
} else {
    Write-Step '阶段 2 配 remote 并推送'
    $tokenUrl = 'https://' + $Token + '@github.com/' + $FullName + '.git'
    $cleanUrl = 'https://github.com/' + $FullName + '.git'
    $pushOk = $false
    $pushCode = 0
    $pushOut = ''

    # 先把当前 origin 读出来，再动手；动手后读回真实 URL 校验（不靠退出码猜状态）
    $curUrl = ''
    $cur = Invoke-Git -GitArgs @('-C', $GitRoot, 'config', '--get', 'remote.origin.url') -AllowFail
    if ($cur.ExitCode -eq 0) { $curUrl = $cur.Output.Trim() }

    if ([string]::IsNullOrEmpty($curUrl)) {
        Write-Info '本地还没有 origin -> git remote add'
        $null = Invoke-Git -GitArgs @('-C', $GitRoot, 'remote', 'add', 'origin', $tokenUrl) -AllowFail
    } else {
        Write-Info ('origin 已存在（' + (Mask-Secret $curUrl) + '）-> git remote set-url')
        $null = Invoke-Git -GitArgs @('-C', $GitRoot, 'remote', 'set-url', 'origin', $tokenUrl) -AllowFail
    }

    # 读回校验：origin 必须真的指向带 token 的临时地址，否则清掉重加一次
    $mounted = ''
    $chk = Invoke-Git -GitArgs @('-C', $GitRoot, 'config', '--get', 'remote.origin.url') -AllowFail
    if ($chk.ExitCode -eq 0) { $mounted = $chk.Output.Trim() }
    if ($mounted -ne $tokenUrl) {
        $null = Invoke-Git -GitArgs @('-C', $GitRoot, 'remote', 'remove', 'origin') -AllowFail
        $null = Invoke-Git -GitArgs @('-C', $GitRoot, 'remote', 'add', 'origin', $tokenUrl) -AllowFail
        $mounted = ''
        $chk2 = Invoke-Git -GitArgs @('-C', $GitRoot, 'config', '--get', 'remote.origin.url') -AllowFail
        if ($chk2.ExitCode -eq 0) { $mounted = $chk2.Output.Trim() }
    }

    try {
        if ($mounted -ne $tokenUrl) {
            Write-Fail '配 remote 失败：origin 没能指到临时推送地址（.git/config 读回来的值对不上）。'
            exit $ExitGit
        }
        Write-Info '推送中（这条 push 禁用了 credential.helper，token 不会进 Windows 凭据管理器）…'
        $push = Invoke-Git -GitArgs @('-C', $GitRoot, '-c', 'credential.helper=', 'push', '-u', 'origin', 'main') -AllowFail
        $pushOk = ($push.ExitCode -eq 0)
        $pushCode = $push.ExitCode
        $pushOut = $push.Output
        if ($pushOk) {
            Write-Ok '推送成功：main 已推到远端'
            if (-not [string]::IsNullOrWhiteSpace($pushOut)) { Write-Info (Mask-Secret $pushOut) }
        } else {
            Write-Fail ('推送失败（退出码 {0}）。' -f $pushCode)
            Write-Info (Mask-Secret $pushOut)
            Write-Info '常见原因：token 没有 Contents:write；远端有本地没有的提交（先 git pull --rebase origin main）；网络到 github.com 不通。'
        }
    } finally {
        # 关键：无论成败，立刻把 token 从 .git/config 里摘掉
        Invoke-Git -GitArgs @('-C', $GitRoot, 'remote', 'set-url', 'origin', $cleanUrl) -AllowFail | Out-Null
        Invoke-Git -GitArgs @('-C', $GitRoot, 'config', 'branch.main.remote', 'origin') -AllowFail | Out-Null
        Invoke-Git -GitArgs @('-C', $GitRoot, 'config', 'branch.main.merge', 'refs/heads/main') -AllowFail | Out-Null
        Write-Info ('origin 已改回不含 token 的 URL：' + $cleanUrl)
        Write-Info '（这一步必做：token 停在 .git/config 里，等于把仓库写权限留在本机磁盘上）'

        # 读回校验，不信退出码
        $afterUrl = ''
        $afterChk = Invoke-Git -GitArgs @('-C', $GitRoot, 'config', '--get', 'remote.origin.url') -AllowFail
        if ($afterChk.ExitCode -eq 0) { $afterUrl = $afterChk.Output.Trim() }
        if ($afterUrl -ne $cleanUrl) {
            Write-Warn 'origin 没改成干净地址，强制覆盖 remote.origin.url'
            Invoke-Git -GitArgs @('-C', $GitRoot, 'config', '--local', '--replace-all', 'remote.origin.url', $cleanUrl) -AllowFail | Out-Null
        }

        $cfgPath = Join-Path $GitRoot '.git\config'
        if (Test-Path -LiteralPath $cfgPath) {
            $cfgText = Get-Content -LiteralPath $cfgPath -Raw
            if ($null -ne $cfgText -and -not [string]::IsNullOrEmpty($Token) -and $cfgText.Contains($Token)) {
                Write-Warn '.git/config 里还有 token 残留，正在强制覆盖 origin URL'
                Invoke-Git -GitArgs @('-C', $GitRoot, 'config', '--local', '--replace-all', 'remote.origin.url', $cleanUrl) -AllowFail | Out-Null
                $cfgText2 = Get-Content -LiteralPath $cfgPath -Raw
                if ($null -ne $cfgText2 -and $cfgText2.Contains($Token)) {
                    Write-Fail ('仍有残留。手工执行：git -C "{0}" remote set-url origin "{1}"' -f $GitRoot, $cleanUrl)
                } else {
                    Write-Ok 'token 已从 .git/config 清除'
                }
            } else {
                Write-Ok '.git/config 里没有 token 残留'
            }
        }
    }

    if (-not $pushOk) { exit $ExitGit }
}

# ================================================================== 阶段 3
Write-Step '阶段 3 后续步骤（云端怎么让陌生人访问）'

$cleanUrl = 'https://github.com/' + $FullName + '.git'
$webUrl = 'https://github.com/' + $FullName
$blueprint = 'https://dashboard.render.com/blueprint/new?repo=' + $webUrl

Write-Host ''
Write-Host '1) 打开 Render Blueprint（浏览器直接点，会读仓库里的 render.yaml）：' -ForegroundColor Yellow
Write-Info $blueprint
Write-Info '   -> Apply 之后等首次构建（2~4 分钟），拿到 https://<服务名>.onrender.com'

Write-Host ''
Write-Host '2) 回 GitHub 仓库设置变量（Pages 前端要知道 API 在哪）：' -ForegroundColor Yellow
Write-Info '   Settings -> Secrets and variables -> Actions -> Variables -> New repository variable'
Write-Info '   API_BASE_URL = https://<服务名>.onrender.com    （不要带结尾斜杠）'

Write-Host ''
Write-Host '3) 打开 Pages（只发前端静态页）：' -ForegroundColor Yellow
Write-Info '   Settings -> Pages -> Source = GitHub Actions'
Write-Info '   推一次 main（或手动跑 pages 工作流）后，页面在 https://<owner>.github.io/<repo>/'

Write-Host ''
Write-Host 'GitHub Pages 只发前端，API 必须指向 Render 域名。' -ForegroundColor Red
Write-Host '（Pages 上没有 Node 运行时，/api/* 一律 404；域名没填对就是「页面能开但点了不出声」）' -ForegroundColor Red

Write-Host ''
Write-Host '验证（三条，拿到 Render 域名后跑）：' -ForegroundColor Yellow
Write-Info ('curl -i https://<服务名>.onrender.com/healthz')
Write-Info ('curl -i "https://<服务名>.onrender.com/api/sources"')
Write-Info ('curl -i -r 0-1023 "https://<服务名>.onrender.com/api/stream?source=netease&id=186001&level=standard"   # 期望 206')

Write-Host ''
Write-Host '------------------------------------------------------------' -ForegroundColor Cyan
Write-Host ('完成：https://github.com/' + $FullName) -ForegroundColor Green
Write-Host '下一步细节看 deploy/PUBLISH.md 与 deploy/public-checklist.md。' -ForegroundColor Green
exit 0
