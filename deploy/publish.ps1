<#
.SYNOPSIS
    一键发布：建仓库并推送（GitHub / Hugging Face Space），再打印云端部署的后续步骤。

.DESCRIPTION
    两条通道，可用 -Target 选其中一条或两条：
      通道 repo（GitHub）  建仓库 POST api.github.com/user/repos -> git remote add origin -> git push origin main
      通道 hf（HF Space）  建 Space POST huggingface.co/api/repos/create -> git remote add hf -> git push hf main:main
    每条通道都是「建 -> 推 -> 立刻把 remote 里的 token 摘掉并读回校验」，失败给中文原因。

    阶段可单独跳过：-SkipCreate（不建仓库/不建 Space）、-SkipPush（不推送，两个通道都跳过）。

.PARAMETER Token
    GitHub PAT。classic 勾 repo；fine-grained 勾 Administration: Read and write + Contents: Read and write。

.PARAMETER Repo
    已存在的 GitHub 仓库，写成 owner/name 或完整 URL。

.PARAMETER RepoName
    新建 GitHub 仓库名；没给 -Repo 时用它，owner 取 token 的登录名。

.PARAMETER Private
    GitHub 仓库设为私有（默认公开）。

.PARAMETER Target
    repo（默认，只走 GitHub）/ hf（只走 Hugging Face Space）/ both（两条都走）。

.PARAMETER HfRepo
    HF Space，写成 user/space 或 https://huggingface.co/spaces/user/space。

.PARAMETER HfToken
    Hugging Face 的 write token（hf_ 开头）。只在本进程内存里用，不写进任何文件。

.PARAMETER HfPrivate
    Space 设为私有（默认公开；公开 Space 任何人都能看见源码和运行实例）。

.PARAMETER SkipCreate
    跳过「建仓库 / 建 Space」，直接推送（仓库已经建好了）。

.PARAMETER SkipPush
    跳过推送（两条通道都跳过，只打印后续步骤）。

.PARAMETER DryRun
    只做参数校验 + 打印将要执行的命令（token 打码成 ghp_*** / hf_***）；不发网络请求、不改本地仓库。

.EXAMPLE
    .\deploy\publish.ps1 -DryRun -RepoName demo-test

.EXAMPLE
    .\deploy\publish.ps1 -DryRun -Target both -HfRepo demo/space -HfToken hf_xxx

.EXAMPLE
    .\deploy\publish.ps1 -Target hf -HfToken hf_xxx -HfRepo myname/music-unlock

.NOTES
    退出码：0 成功 / 1 参数错误 / 2 远端 API 失败 / 3 git 操作失败。
#>
[CmdletBinding()]
param(
    [string]$Token = '',
    [string]$Repo = '',
    [string]$RepoName = '',
    [switch]$Private,
    [string]$Target = 'repo',
    [string]$HfRepo = '',
    [string]$HfToken = '',
    [switch]$HfPrivate,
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

# 把 token 从任何文本里打码（GitHub 与 HF 两套都处理，外加 URL userinfo 兜底）
function Mask-Secret([string]$Text) {
    if ([string]::IsNullOrEmpty($Text)) { return '' }
    $out = $Text
    if (-not [string]::IsNullOrEmpty($Token) -and $Token.Length -ge 6) {
        $out = $out.Replace($Token, 'ghp_***')
    }
    if (-not [string]::IsNullOrEmpty($HfToken) -and $HfToken.Length -ge 6) {
        $out = $out.Replace($HfToken, 'hf_***')
    }
    $out = [regex]::Replace($out, 'https://[^/\s@]+@github\.com', 'https://ghp_***@github.com')
    $out = [regex]::Replace($out, 'https://[^/\s@]+:[^/\s@]+@huggingface\.co', 'https://hf_***:hf_***@huggingface.co')
    return $out
}

# 把 "owner/name" 或完整 URL 拆成 owner + name
function Split-OwnerName {
    param([string]$Text)
    $out = [pscustomobject]@{ Owner = ''; Name = ''; Work = ''; Ok = $false }
    if ([string]::IsNullOrWhiteSpace($Text)) { return $out }
    $work = $Text.Trim()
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
    $out.Work = $work
    if ($work -match '^[A-Za-z0-9][A-Za-z0-9._-]{0,95}/[A-Za-z0-9][A-Za-z0-9._-]{0,95}$') {
        $p = $work -split '/', 2
        $out.Owner = $p[0]
        $out.Name = $p[1]
        $out.Ok = $true
    }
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

# 读回 remote 的真实 URL（不靠退出码猜状态）
function Get-RemoteUrl {
    param([string]$Root, [string]$Name)
    $r = Invoke-Git -GitArgs @('-C', $Root, 'config', '--get', ('remote.' + $Name + '.url')) -AllowFail
    if ($r.ExitCode -eq 0) { return $r.Output.Trim() }
    return ''
}

# ------------------------------------------------------------------ HTTP 包装
function Invoke-Api {
    param(
        [string]$Method = 'GET',
        [string]$Uri = '',
        [string]$AuthToken = '',
        [string]$JsonBody = ''
    )
    $headers = @{
        Accept = 'application/json'
    }
    if (-not [string]::IsNullOrEmpty($AuthToken)) { $headers['Authorization'] = 'Bearer ' + $AuthToken }
    # GitHub 要 UA + API 版本头；HF 不挑，多带这两个头也不影响
    $headers['User-Agent'] = 'music-unlock-publish-script'
    $headers['X-GitHub-Api-Version'] = '2022-11-28'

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
Write-Host '#        music-unlock  一键发布（GitHub / HF Space）        #' -ForegroundColor Cyan
Write-Host '############################################################' -ForegroundColor Cyan

Write-Step '参数校验'

$problems = @()

# ---- 通道选择
$TargetNorm = $Target.Trim().ToLower()
if ($TargetNorm -ne 'repo' -and $TargetNorm -ne 'hf' -and $TargetNorm -ne 'both') {
    $problems += ('-Target 非法："{0}"。只能是 repo（GitHub）、hf（Hugging Face Space）、both（两条都走）。' -f $Target)
    $TargetNorm = 'repo'
}
$doRepo = ($TargetNorm -eq 'repo' -or $TargetNorm -eq 'both')
$doHf = ($TargetNorm -eq 'hf' -or $TargetNorm -eq 'both')

# ---- GitHub 通道 token
$tokenBound = $PSBoundParameters.ContainsKey('Token')
$tokenGiven = ($tokenBound -and -not [string]::IsNullOrWhiteSpace($Token))
$needsGithubToken = $doRepo -and -not ($SkipCreate -and $SkipPush)
if ($doRepo) {
    if ($tokenBound -and [string]::IsNullOrWhiteSpace($Token)) {
        $problems += '-Token 传了空字符串。要么整条去掉 -Token（只有 -DryRun 允许不传），要么给一个能建仓库的 GitHub PAT。'
    }
    if (-not $tokenBound -and $needsGithubToken -and -not $DryRun) {
        $problems += '缺少 -Token。GitHub 通道要调 API + git push，必须给 PAT；想先干跑加 -DryRun。'
    }
    if ($tokenGiven -and $Token.Length -lt 20) {
        $problems += ('-Token 只有 {0} 位，不像 GitHub PAT（classic 是 ghp_ 开头共 40 位）。' -f $Token.Length)
    }
}

# ---- HF 通道 token
$hfTokenBound = $PSBoundParameters.ContainsKey('HfToken')
$hfTokenGiven = ($hfTokenBound -and -not [string]::IsNullOrWhiteSpace($HfToken))
# 规则：非 DryRun 必须给；DryRun + 只走 hf 也必须给（否则干跑里没有可打码的推送命令，等于没验）；
#       -SkipCreate -SkipPush 全跳过时不需要（只是打印后续步骤）
$needsHfToken = $doHf -and -not ($SkipCreate -and $SkipPush) -and ((-not $DryRun) -or ($TargetNorm -eq 'hf'))
if ($doHf) {
    if ($hfTokenBound -and [string]::IsNullOrWhiteSpace($HfToken)) {
        $problems += '-HfToken 传了空字符串。要么整条去掉（-DryRun 且 -Target 是 both 时允许不传），要么给一个 hf_ 开头的 write token。'
    }
    if (-not $hfTokenBound -and $needsHfToken) {
        $problems += '缺少 -HfToken。HF 通道要建 Space + git push，必须给 Hugging Face 的 hf_ write token（https://huggingface.co/settings/tokens 建一个 write 权限的）。'
    }
    if ($hfTokenGiven -and $HfToken.Length -lt 12) {
        $problems += ('-HfToken 只有 {0} 位，不像 HF token（hf_ 开头，几十位）。' -f $HfToken.Length)
    }
}

# ---- GitHub 仓库坐标
$OwnerFromRepo = ''
$NameFromRepo = ''
$repoRaw = ''
$NameFromArg = ''
if ($doRepo) {
    if (-not [string]::IsNullOrWhiteSpace($Repo)) {
        $repoRaw = $Repo.Trim()
        $parsedRepo = Split-OwnerName -Text $Repo
        if ($parsedRepo.Ok) {
            $OwnerFromRepo = $parsedRepo.Owner
            $NameFromRepo = $parsedRepo.Name
        } else {
            $problems += ('-Repo 格式不对："{0}"。要写成 owner/name（如 alice/music-unlock）或 https://github.com/alice/music-unlock，不能带空格。' -f $repoRaw)
        }
    }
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
} elseif (-not [string]::IsNullOrWhiteSpace($Repo) -or -not [string]::IsNullOrWhiteSpace($RepoName)) {
    Write-Warn '-Target 不含 repo：-Repo / -RepoName 被忽略。'
}

$Owner = $OwnerFromRepo
$RepoFinal = ''
if (-not [string]::IsNullOrEmpty($NameFromArg)) { $RepoFinal = $NameFromArg }
elseif (-not [string]::IsNullOrEmpty($NameFromRepo)) { $RepoFinal = $NameFromRepo }
# 一个都没给 -> 用项目名当默认仓库名（省掉一条必填参数；owner 仍取 token 登录名）
if ($doRepo -and [string]::IsNullOrEmpty($RepoFinal) -and [string]::IsNullOrWhiteSpace($Repo) -and [string]::IsNullOrWhiteSpace($RepoName)) {
    $RepoFinal = 'music-unlock'
    Write-Info '没给 -Repo / -RepoName -> 默认仓库名用 music-unlock（owner 取 token 登录名）'
}
if ($doRepo -and [string]::IsNullOrEmpty($RepoFinal)) {
    $problems += '缺少 GitHub 仓库：给 -Repo owner/name（已有仓库）或 -RepoName 新仓库名（owner 取 token 登录名）。'
    $doRepo = $false
}

# ---- HF Space 坐标
$HfOwner = ''
$HfSpace = ''
if ($doHf) {
    if ([string]::IsNullOrWhiteSpace($HfRepo)) {
        $problems += '缺少 HF Space：给 -HfRepo user/space（如 myname/music-unlock），user 必须和 -HfToken 属于同一个账号。'
    } else {
        $parsedHf = Split-OwnerName -Text $HfRepo
        if ($parsedHf.Ok) {
            $HfOwner = $parsedHf.Owner
            $HfSpace = $parsedHf.Name
        } else {
            $problems += ('-HfRepo 格式不对："{0}"。要写成 user/space（如 myname/music-unlock）或 https://huggingface.co/spaces/myname/music-unlock，不能带空格。' -f $HfRepo.Trim())
        }
    }
    if (-not $HfPrivate -and -not $DryRun) {
        Write-Warn 'Space 默认是公开的：任何人能看到源码、也能访问运行实例。要私有就加 -HfPrivate。'
    }
}

# ---- git 环境（只读检查，DryRun 也做）
$GitRoot = ''
$gitAvailable = $false
$gitCmd = Get-Command git -ErrorAction SilentlyContinue
if ($null -ne $gitCmd) { $gitAvailable = $true }

if (-not $gitAvailable) {
    if (-not $SkipPush) {
        $problems += 'PATH 里找不到 git。推送要 git，先装 git（https://git-scm.com/download/win），或加 -SkipPush 只做建仓库。'
    }
} else {
    $top = Invoke-Git -GitArgs @('rev-parse', '--show-toplevel') -AllowFail
    if ($top.ExitCode -eq 0 -and -not [string]::IsNullOrWhiteSpace($top.Output)) {
        $GitRoot = $top.Output.Trim()
    } elseif (-not $SkipPush) {
        $problems += '当前目录不在 git 仓库里。推送要推送，先 cd 到仓库根目录再跑（或加 -SkipPush）。'
    }
}

$BranchNow = ''
if (-not [string]::IsNullOrEmpty($GitRoot)) {
    $br = Invoke-Git -GitArgs @('-C', $GitRoot, 'rev-parse', '--abbrev-ref', 'HEAD') -AllowFail
    if ($br.ExitCode -eq 0 -and -not [string]::IsNullOrWhiteSpace($br.Output)) { $BranchNow = $br.Output.Trim() }
    if (-not [string]::IsNullOrEmpty($BranchNow) -and $BranchNow -ne 'main' -and -not $SkipPush) {
        $problems += ('当前分支是 "{0}"，不是 main。两条通道都只推 main：git switch main 之后再跑。' -f $BranchNow)
    }
}

# ---- 校验结果表
$tokenDesc = '未提供'
if ($tokenGiven) { $tokenDesc = ('已提供（{0} 位，输出里一律打码 ghp_***）' -f $Token.Length) }
elseif ($tokenBound) { $tokenDesc = '空字符串（非法）' }
if (-not $doRepo) { $tokenDesc = '不需要（本次不跑 GitHub 通道）' }

$hfTokenDesc = '未提供'
if ($hfTokenGiven) { $hfTokenDesc = ('已提供（{0} 位，输出里一律打码 hf_***）' -f $HfToken.Length) }
elseif ($hfTokenBound) { $hfTokenDesc = '空字符串（非法）' }
if (-not $doHf) { $hfTokenDesc = '不需要（本次不跑 HF 通道）' }

$ownerDesc = $Owner
if ([string]::IsNullOrEmpty($ownerDesc)) {
    if (-not $doRepo) { $ownerDesc = '（不适用）' }
    elseif ($DryRun) { $ownerDesc = '（未给；DryRun 不联网解析，会写成占位符）' }
    else { $ownerDesc = '（未给；会用 token 换登录名）' }
}

$targetDesc = 'repo（只走 GitHub）'
if ($TargetNorm -eq 'hf') { $targetDesc = 'hf（只走 Hugging Face Space）' }
elseif ($TargetNorm -eq 'both') { $targetDesc = 'both（GitHub + HF 都走）' }

Write-Host ('  -Target     : {0}' -f $targetDesc)
Write-Host ('  -Token      : {0}' -f $tokenDesc)
Write-Host ('  -Repo       : {0}' -f $(if ([string]::IsNullOrEmpty($repoRaw)) { '（未给）' } else { $repoRaw }))
Write-Host ('  -RepoName   : {0}' -f $(if ([string]::IsNullOrEmpty($NameFromArg)) { '（未给）' } else { $NameFromArg }))
Write-Host ('  owner       : {0}' -f $ownerDesc)
Write-Host ('  仓库名      : {0}' -f $(if ([string]::IsNullOrEmpty($RepoFinal)) { '（不适用）' } else { $RepoFinal }))
Write-Host ('  -Private    : {0}' -f $(if ($Private) { '是（私有仓库，Pages 要付费计划）' } else { '否（公开）' }))
Write-Host ('  -HfToken    : {0}' -f $hfTokenDesc)
Write-Host ('  -HfRepo     : {0}' -f $(if ([string]::IsNullOrWhiteSpace($HfRepo)) { '（未给）' } else { $HfRepo.Trim() }))
Write-Host ('  HF Space    : {0}' -f $(if ([string]::IsNullOrEmpty($HfSpace)) { '（不适用）' } else { ($HfOwner + '/' + $HfSpace) }))
Write-Host ('  -HfPrivate  : {0}' -f $(if ($HfPrivate) { '是（私有 Space）' } else { '否（公开 Space）' }))
Write-Host ('  -SkipCreate : {0}' -f $(if ($SkipCreate) { '是（不建仓库 / 不建 Space）' } else { '否' }))
Write-Host ('  -SkipPush   : {0}' -f $(if ($SkipPush) { '是（不推送，两条通道都跳过）' } else { '否' }))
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
if (-not [string]::IsNullOrEmpty($GitRoot) -and -not $SkipPush) {
    $dirty = Invoke-Git -GitArgs @('-C', $GitRoot, 'status', '--short') -AllowFail
    if ($dirty.ExitCode -eq 0 -and -not [string]::IsNullOrWhiteSpace($dirty.Output)) {
        Write-Warn '工作区有未提交改动：推送只带走已提交的内容，没提交的改动不会上线。'
    }
}

# ================================================================== DryRun
if ($DryRun) {
    $rootShow = $GitRoot
    if ([string]::IsNullOrEmpty($rootShow)) { $rootShow = '<当前目录>' }

    if ($doRepo) {
        $ownerShow = $Owner
        if ([string]::IsNullOrEmpty($ownerShow)) { $ownerShow = '<你的GitHub登录名>' }
        $pushUrlShow = 'https://ghp_***@github.com/' + $ownerShow + '/' + $RepoFinal + '.git'
        $cleanUrlShow = 'https://github.com/' + $ownerShow + '/' + $RepoFinal + '.git'
        $webUrlShow = 'https://github.com/' + $ownerShow + '/' + $RepoFinal

        Write-Step 'DryRun · GitHub 通道（token 已打码，一条都没真跑）'
        Write-Host '--- 建仓库 ---' -ForegroundColor Yellow
        if ($SkipCreate) {
            Write-Info '（-SkipCreate：跳过，不建仓库）'
        } else {
            Write-Info 'POST https://api.github.com/user/repos'
            Write-Info ('  Authorization: Bearer ghp_***')
            Write-Info '  Accept: application/vnd.github+json'
            Write-Info '  User-Agent: music-unlock-publish-script'
            Write-Info ('  body: {{"name":"{0}","private":{1},"auto_init":false}}' -f $RepoFinal, $Private.ToString().ToLower())
            Write-Info '返回 422 = 仓库已存在 -> 识别为「已存在，继续」'
        }
        Write-Host ''
        Write-Host '--- 配 remote 并推送 ---' -ForegroundColor Yellow
        if ($SkipPush) {
            Write-Info '（-SkipPush：跳过，不配 remote、不推送）'
        } else {
            Write-Info ('git -C "{0}" remote add origin "{1}"     # origin 已存在则改成 set-url' -f $rootShow, $pushUrlShow)
            Write-Info ('git -C "{0}" -c credential.helper= push -u origin main' -f $rootShow)
            Write-Info ('git -C "{0}" remote set-url origin "{1}"   # 推送后立刻把 token 从 .git/config 摘掉' -f $rootShow, $cleanUrlShow)
            Write-Info ('git -C "{0}" config branch.main.remote origin' -f $rootShow)
            Write-Info ('git -C "{0}" config branch.main.merge refs/heads/main' -f $rootShow)
        }
        Write-Host ''
        Write-Host '--- 后续步骤 ---' -ForegroundColor Yellow
        Write-Info ('Render Blueprint 直连：https://dashboard.render.com/blueprint/new?repo=' + $webUrlShow)
        Write-Info '仓库变量：API_BASE_URL = https://<服务名>.onrender.com（用 Pages 版前端时才需要）'
        Write-Info 'Pages 开关：仓库 Settings -> Pages -> Source = GitHub Actions'
    }

    if ($doHf) {
        $hfOwnerShow = $HfOwner
        if ([string]::IsNullOrEmpty($hfOwnerShow)) { $hfOwnerShow = '<你的HF用户名>' }
        $hfPushUrlShow = 'https://' + $hfOwnerShow + ':hf_***@huggingface.co/spaces/' + $hfOwnerShow + '/' + $HfSpace
        $hfCleanUrlShow = 'https://huggingface.co/spaces/' + $hfOwnerShow + '/' + $HfSpace
        $hfAppUrlShow = 'https://' + $hfOwnerShow + '-' + $HfSpace + '.hf.space'

        Write-Step 'DryRun · Hugging Face Space 通道（token 已打码，一条都没真跑）'
        Write-Host '--- 建 Space ---' -ForegroundColor Yellow
        if ($SkipCreate) {
            Write-Info '（-SkipCreate：跳过，不建 Space）'
        } else {
            Write-Info 'GET https://huggingface.co/api/whoami-v2    # 拿 token 对应账号（-HfRepo 的 owner 与它不同则按组织建）'
            Write-Info 'POST https://huggingface.co/api/repos/create'
            Write-Info '  Authorization: Bearer hf_***'
            Write-Info ('  body: {{"type":"space","name":"{0}","private":{1},"sdk":"docker"}}' -f $HfSpace, $HfPrivate.ToString().ToLower())
            Write-Info '返回 409 = Space 已存在 -> 识别为「已存在，继续」'
        }
        Write-Host ''
        Write-Host '--- 配 remote 并推送（HF 用的分支是 main）---' -ForegroundColor Yellow
        if ($SkipPush) {
            Write-Info '（-SkipPush：跳过，不配 remote、不推送）'
        } else {
            Write-Info ('git -C "{0}" remote add hf "{1}"     # hf 已存在则改成 set-url' -f $rootShow, $hfPushUrlShow)
            Write-Info ('git -C "{0}" -c credential.helper= push hf main:main' -f $rootShow)
            Write-Info ('git -C "{0}" remote set-url hf "{1}"   # 推送后立刻把 token 从 .git/config 摘掉' -f $rootShow, $hfCleanUrlShow)
        }
        Write-Host ''
        Write-Host '--- 后续步骤 ---' -ForegroundColor Yellow
        Write-Info ('访问地址：' + $hfAppUrlShow)
        Write-Info '首访约 30 秒（第一次要跑 Docker build，构建完成前打开是 404/503）'
        Write-Info '构建日志：Space 页面 -> Settings -> Build logs（失败原因都在这里）'
        Write-Info '前端与服务同域，HF 这条**不需要** API_BASE_URL；只有用 GitHub Pages 版前端时才要把 API_BASE_URL 填成上面这个 hf.space 域名'
    }

    Write-Host ''
    Write-Host '------------------------------------------------------------' -ForegroundColor Cyan
    Write-Host 'DryRun 结束：没有发出任何网络请求，没有改动本地仓库。' -ForegroundColor Green
    Write-Host '去掉 -DryRun 并带上对应 token 就是真发布。' -ForegroundColor Green
    exit 0
}

# ================================================================== GitHub 通道
$FullName = ''
if ($doRepo) {
    if ([string]::IsNullOrEmpty($Owner)) {
        Write-Step 'GitHub 前置：用 token 换登录名'
        $me = Invoke-Api -Method 'GET' -Uri 'https://api.github.com/user' -AuthToken $Token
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
        Write-Step 'GitHub 阶段 1 建仓库：-SkipCreate 已跳过'
        Write-Info ('假定 https://github.com/' + $FullName + ' 已存在')
    } else {
        Write-Step 'GitHub 阶段 1 建仓库'
        $payload = @{
            name        = $RepoFinal
            private     = [bool]$Private
            auto_init   = $false
            description = 'music-unlock web (node, zero dependencies)'
        } | ConvertTo-Json -Compress
        Write-Info ('POST https://api.github.com/user/repos  body=' + $payload)
        $res = Invoke-Api -Method 'POST' -Uri 'https://api.github.com/user/repos' -AuthToken $Token -JsonBody $payload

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

    if ($SkipPush) {
        Write-Step 'GitHub 阶段 2 配 remote 并推送：-SkipPush 已跳过'
    } else {
        Write-Step 'GitHub 阶段 2 配 remote 并推送'
        $tokenUrl = 'https://' + $Token + '@github.com/' + $FullName + '.git'
        $cleanUrl = 'https://github.com/' + $FullName + '.git'
        $pushOk = $false

        $curUrl = Get-RemoteUrl -Root $GitRoot -Name 'origin'
        if ([string]::IsNullOrEmpty($curUrl)) {
            Write-Info '本地还没有 origin -> git remote add'
            $null = Invoke-Git -GitArgs @('-C', $GitRoot, 'remote', 'add', 'origin', $tokenUrl) -AllowFail
        } else {
            Write-Info ('origin 已存在（' + (Mask-Secret $curUrl) + '）-> git remote set-url')
            $null = Invoke-Git -GitArgs @('-C', $GitRoot, 'remote', 'set-url', 'origin', $tokenUrl) -AllowFail
        }

        # 读回校验：origin 必须真的指向带 token 的临时地址，否则清掉重加一次
        $mounted = Get-RemoteUrl -Root $GitRoot -Name 'origin'
        if ($mounted -ne $tokenUrl) {
            $null = Invoke-Git -GitArgs @('-C', $GitRoot, 'remote', 'remove', 'origin') -AllowFail
            $null = Invoke-Git -GitArgs @('-C', $GitRoot, 'remote', 'add', 'origin', $tokenUrl) -AllowFail
            $mounted = Get-RemoteUrl -Root $GitRoot -Name 'origin'
        }

        try {
            if ($mounted -ne $tokenUrl) {
                Write-Fail '配 remote 失败：origin 没能指到临时推送地址（.git/config 读回来的值对不上）。'
                exit $ExitGit
            }
            Write-Info '推送中（这条 push 禁用了 credential.helper，token 不会进 Windows 凭据管理器）…'
            $push = Invoke-Git -GitArgs @('-C', $GitRoot, '-c', 'credential.helper=', 'push', '-u', 'origin', 'main') -AllowFail
            $pushOk = ($push.ExitCode -eq 0)
            if ($pushOk) {
                Write-Ok '推送成功：main 已推到 GitHub'
                if (-not [string]::IsNullOrWhiteSpace($push.Output)) { Write-Info (Mask-Secret $push.Output) }
            } else {
                Write-Fail ('推送失败（退出码 {0}）。' -f $push.ExitCode)
                Write-Info (Mask-Secret $push.Output)
                Write-Info '常见原因：token 没有 Contents:write；远端有本地没有的提交（先 git pull --rebase origin main）；网络到 github.com 不通。'
            }
        } finally {
            # 关键：无论成败，立刻把 token 从 .git/config 里摘掉
            Invoke-Git -GitArgs @('-C', $GitRoot, 'remote', 'set-url', 'origin', $cleanUrl) -AllowFail | Out-Null
            Invoke-Git -GitArgs @('-C', $GitRoot, 'config', 'branch.main.remote', 'origin') -AllowFail | Out-Null
            Invoke-Git -GitArgs @('-C', $GitRoot, 'config', 'branch.main.merge', 'refs/heads/main') -AllowFail | Out-Null
            Write-Info ('origin 已改回不含 token 的 URL：' + $cleanUrl)
            Write-Info '（这一步必做：token 停在 .git/config 里，等于把仓库写权限留在本机磁盘上）'

            $afterUrl = Get-RemoteUrl -Root $GitRoot -Name 'origin'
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

    Write-Step 'GitHub 后续步骤（云端怎么让陌生人访问）'
    $cleanUrl2 = 'https://github.com/' + $FullName + '.git'
    $webUrl = 'https://github.com/' + $FullName
    Write-Host ''
    Write-Host '1) Render Blueprint（读仓库里的 render.yaml）：' -ForegroundColor Yellow
    Write-Info ('https://dashboard.render.com/blueprint/new?repo=' + $webUrl)
    Write-Host '2) 仓库变量 API_BASE_URL = https://<服务名>.onrender.com（用 Pages 前端时才需要，不带结尾斜杠）' -ForegroundColor Yellow
    Write-Host '3) Pages：Settings -> Pages -> Source = GitHub Actions' -ForegroundColor Yellow
    Write-Host 'GitHub Pages 只发前端，API 必须指向 Render / HF 的域名。' -ForegroundColor Red
}

# ================================================================== HF Space 通道
if ($doHf) {
    Write-Step 'HF 阶段 1 建 Space'

    # whoami 既用于核对 owner，也用于判断要不要按组织建；
    # -SkipCreate -SkipPush 全跳过时不需要联网（owner 已经从 -HfRepo 里拿全了）。
    $hfLogin = ''
    if (-not ($SkipCreate -and $SkipPush)) {
        $who = Invoke-Api -Method 'GET' -Uri 'https://huggingface.co/api/whoami-v2' -AuthToken $HfToken
        if ($who.Ok) {
            try {
                if ($who.Data.PSObject.Properties['name']) { $hfLogin = [string]$who.Data.name }
            } catch { $hfLogin = '' }
        }
        if ([string]::IsNullOrEmpty($hfLogin)) {
            Write-Fail ('拿不到 HF token 对应的账号（HTTP {0}）。token 可能没写权限/已失效，或网络到 huggingface.co 不通。' -f $who.Status)
            Write-Info (Mask-Secret $who.Message)
            exit $ExitApi
        }
        Write-Ok ('HF token 登录名：' + $hfLogin)
    } else {
        Write-Info '（-SkipCreate -SkipPush：不联网，直接用 -HfRepo 里给的坐标）'
    }
    if ([string]::IsNullOrEmpty($HfOwner)) {
        $HfOwner = $hfLogin
        Write-Info ('-HfRepo 没给 owner，按当前账号建：' + $HfOwner + '/' + $HfSpace)
    }

    if ($SkipCreate) {
        Write-Step 'HF 阶段 1 建 Space：-SkipCreate 已跳过'
        Write-Info ('假定 https://huggingface.co/spaces/' + $HfOwner + '/' + $HfSpace + ' 已存在')
    } else {
        $spaceBody = @{
            type    = 'space'
            name    = $HfSpace
            private = [bool]$HfPrivate
            sdk     = 'docker'
        }
        if ($HfOwner -ne $hfLogin) {
            # owner 不是本人 -> 按组织建（需要该组织的 write 权限）
            $spaceBody['organization'] = $HfOwner
        }
        $spaceJson = $spaceBody | ConvertTo-Json -Compress
        Write-Info ('POST https://huggingface.co/api/repos/create  body=' + $spaceJson)
        $mk = Invoke-Api -Method 'POST' -Uri 'https://huggingface.co/api/repos/create' -AuthToken $HfToken -JsonBody $spaceJson

        if ($mk.Ok) {
            Write-Ok ('Space 已创建：https://huggingface.co/spaces/' + $HfOwner + '/' + $HfSpace)
        } elseif ($mk.Status -eq 409 -or $mk.Status -eq 400) {
            $msgText = Mask-Secret $mk.Message
            if ($msgText -match 'already') {
                Write-Ok ('Space 已存在（HTTP ' + $mk.Status + '），继续：https://huggingface.co/spaces/' + $HfOwner + '/' + $HfSpace)
            } else {
                Write-Fail ('建 Space 被拒（HTTP {0}）：{1}' -f $mk.Status, $msgText)
                Write-Info '-HfRepo 的 owner 必须是 -HfToken 所属账号或它有写权限的组织；Space 名只能字母数字和 - _ .'
                exit $ExitApi
            }
        } elseif ($mk.Status -eq 401 -or $mk.Status -eq 403) {
            Write-Fail ('HTTP {0}：HF token 无效或没有 write 权限。到 https://huggingface.co/settings/tokens 建一个 write 权限的 token。' -f $mk.Status)
            Write-Info (Mask-Secret $mk.Message)
            exit $ExitApi
        } elseif ($mk.Status -eq 0) {
            Write-Fail '连不上 huggingface.co（DNS/代理/防火墙）。先确认浏览器能打开 https://huggingface.co 再跑。'
            Write-Info (Mask-Secret $mk.Message)
            exit $ExitApi
        } else {
            Write-Fail ('建 Space 失败，HTTP {0}。' -f $mk.Status)
            Write-Info (Mask-Secret $mk.Message)
            exit $ExitApi
        }
    }

    $hfPushUrl = 'https://' + $HfOwner + ':' + $HfToken + '@huggingface.co/spaces/' + $HfOwner + '/' + $HfSpace
    $hfCleanUrl = 'https://huggingface.co/spaces/' + $HfOwner + '/' + $HfSpace
    $hfAppUrl = 'https://' + $HfOwner + '-' + $HfSpace + '.hf.space'

    if ($SkipPush) {
        Write-Step 'HF 阶段 2 配 remote 并推送：-SkipPush 已跳过'
    } else {
        Write-Step 'HF 阶段 2 配 remote 并推送（HF 用的分支是 main）'
        $hfPushOk = $false

        $curHf = Get-RemoteUrl -Root $GitRoot -Name 'hf'
        if ([string]::IsNullOrEmpty($curHf)) {
            Write-Info '本地还没有 hf 这个 remote -> git remote add'
            $null = Invoke-Git -GitArgs @('-C', $GitRoot, 'remote', 'add', 'hf', $hfPushUrl) -AllowFail
        } else {
            Write-Info ('hf 已存在（' + (Mask-Secret $curHf) + '）-> git remote set-url')
            $null = Invoke-Git -GitArgs @('-C', $GitRoot, 'remote', 'set-url', 'hf', $hfPushUrl) -AllowFail
        }

        $hfMounted = Get-RemoteUrl -Root $GitRoot -Name 'hf'
        if ($hfMounted -ne $hfPushUrl) {
            $null = Invoke-Git -GitArgs @('-C', $GitRoot, 'remote', 'remove', 'hf') -AllowFail
            $null = Invoke-Git -GitArgs @('-C', $GitRoot, 'remote', 'add', 'hf', $hfPushUrl) -AllowFail
            $hfMounted = Get-RemoteUrl -Root $GitRoot -Name 'hf'
        }

        try {
            if ($hfMounted -ne $hfPushUrl) {
                Write-Fail '配 remote 失败：hf 没能指到临时推送地址（.git/config 读回来的值对不上）。'
                exit $ExitGit
            }
            Write-Info '推送到 HF（同样禁用 credential.helper）…'
            $hfPush = Invoke-Git -GitArgs @('-C', $GitRoot, '-c', 'credential.helper=', 'push', 'hf', 'main:main') -AllowFail
            $hfPushOk = ($hfPush.ExitCode -eq 0)
            if ($hfPushOk) {
                Write-Ok '推送成功：main 已推到 HF Space（会自动开始 build）'
                if (-not [string]::IsNullOrWhiteSpace($hfPush.Output)) { Write-Info (Mask-Secret $hfPush.Output) }
            } else {
                Write-Fail ('推送失败（退出码 {0}）。' -f $hfPush.ExitCode)
                Write-Info (Mask-Secret $hfPush.Output)
                Write-Info '常见原因：token 没有 write 权限；Space 名与远端不一致；本地有未提交改动导致 main 与远端分叉（先 git pull hf main --rebase）。'
            }
        } finally {
            # 关键：无论成败，立刻把 token 从 .git/config 里摘掉
            Invoke-Git -GitArgs @('-C', $GitRoot, 'remote', 'set-url', 'hf', $hfCleanUrl) -AllowFail | Out-Null
            Write-Info ('hf 已改回不含 token 的 URL：' + $hfCleanUrl)
            Write-Info '（这一步必做：token 停在 .git/config 里，等于把 Space 的写权限留在本机磁盘上）'

            $hfAfter = Get-RemoteUrl -Root $GitRoot -Name 'hf'
            if ($hfAfter -ne $hfCleanUrl) {
                Write-Warn 'hf 没改成干净地址，强制覆盖 remote.hf.url'
                Invoke-Git -GitArgs @('-C', $GitRoot, 'config', '--local', '--replace-all', 'remote.hf.url', $hfCleanUrl) -AllowFail | Out-Null
            }

            $cfgPath2 = Join-Path $GitRoot '.git\config'
            if (Test-Path -LiteralPath $cfgPath2) {
                $cfgText3 = Get-Content -LiteralPath $cfgPath2 -Raw
                if ($null -ne $cfgText3 -and -not [string]::IsNullOrEmpty($HfToken) -and $cfgText3.Contains($HfToken)) {
                    Write-Warn '.git/config 里还有 HF token 残留，正在强制覆盖 hf URL'
                    Invoke-Git -GitArgs @('-C', $GitRoot, 'config', '--local', '--replace-all', 'remote.hf.url', $hfCleanUrl) -AllowFail | Out-Null
                    $cfgText4 = Get-Content -LiteralPath $cfgPath2 -Raw
                    if ($null -ne $cfgText4 -and $cfgText4.Contains($HfToken)) {
                        Write-Fail ('仍有残留。手工执行：git -C "{0}" remote set-url hf "{1}"' -f $GitRoot, $hfCleanUrl)
                    } else {
                        Write-Ok 'HF token 已从 .git/config 清除'
                    }
                } else {
                    Write-Ok '.git/config 里没有 HF token 残留'
                }
            }
        }

        if (-not $hfPushOk) { exit $ExitGit }
    }

    Write-Step 'HF 后续步骤'
    Write-Host ''
    Write-Host ('访问地址：' + $hfAppUrl) -ForegroundColor Green
    Write-Info '首访约 30 秒——第一次要先跑 Docker build，build 完成前打开是 404/503，别急着判定失败'
    Write-Info ('构建日志：https://huggingface.co/spaces/' + $HfOwner + '/' + $HfSpace + ' -> Settings -> Build logs')
    Write-Info '前端与服务同域，HF 这条**不需要** API_BASE_URL'
    Write-Info '只有「用 GitHub Pages 版前端」时，才要回 GitHub 仓库把 API_BASE_URL 填成上面这个 hf.space 域名'
    Write-Info ('验证：curl -i ' + $hfAppUrl + '/healthz  ->  200，且 JSON 里 cloud 字段含 SPACE_ID')
}

Write-Host ''
Write-Host '------------------------------------------------------------' -ForegroundColor Cyan
if ($doRepo -and -not [string]::IsNullOrEmpty($FullName)) {
    Write-Host ('GitHub：https://github.com/' + $FullName) -ForegroundColor Green
}
if ($doHf -and -not [string]::IsNullOrEmpty($HfSpace)) {
    Write-Host ('HF Space：https://' + $HfOwner + '-' + $HfSpace + '.hf.space') -ForegroundColor Green
}
Write-Host '细节看 deploy/PUBLISH.md、deploy/HF-SPACE.md、deploy/public-checklist.md。' -ForegroundColor Green
exit 0
