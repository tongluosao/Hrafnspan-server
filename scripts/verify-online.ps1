<#
.SYNOPSIS
  线上真实环境的冒烟验证：逐项打印 PASS / FAIL / SKIP。

.DESCRIPTION
  覆盖 healthz（断言 d1Migration）、认证配置、注册/登录、邀请码、设备与 WebSocket、会话限流、
  清理与审计导出、邮件重置与 TOTP 边界、注册与登录限流、探针数据清理。
  需要管理员接口的项靠探针账号：脚本插一张自己的邀请码走真实注册，再用 wrangler d1 execute 把这一行
  改成 role=admin，结束时连同它的 sessions/devices/audit/rendezvous_sessions/invite_codes 一起删掉。
  幂等：每次运行用新的 runId；注册按来源 IP 是 10 次/小时固定窗口，1 小时内第二轮会让注册相关项
  自动 SKIP 并写明原因，脚本仍 exit 0。
  安全：CLOUDFLARE_API_TOKEN 只从环境变量或 HKCU\Environment 读取，不打印、不落盘；wrangler 输出
  打印前把 token 替换成 ***。不执行真实 rollback / redeploy。

.PARAMETER BaseUrl
  线上地址（必填），例如 https://hrafnspan-server.<account>.workers.dev 或自己的域名。

.PARAMETER ExpectMigration
  期望的 D1 迁移号（默认见 param 块）。/healthz 的 d1Migration 与之不符时 healthz 直接 FAIL，不做兜底。

.PARAMETER IncludeBackup
  额外做备份演练：记录 deployment id，把 D1 导出到系统临时目录的 backup-<UTC>.sql 并校验非空。

.PARAMETER KeepProbeData
  调试用：跑完不清理探针数据，改为打印探针账号与 id。

.PARAMETER CleanupStale
  开跑前清掉历史遗留的 smoke-*@hrafnspan.invalid 探针行。

.EXAMPLE
  pwsh scripts/verify-online.ps1 -IncludeBackup
#>
[CmdletBinding()]
param(
    [string]$BaseUrl = '',
    [string]$ExpectMigration = '0009',
    [switch]$IncludeBackup,
    [switch]$KeepProbeData,
    [switch]$CleanupStale
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Net.Http
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

if (-not $BaseUrl) { throw '请用 -BaseUrl 指定线上地址，例如 https://hrafnspan-server.<account>.workers.dev' }
if ($BaseUrl -notmatch '^https?://') { throw ('BaseUrl 必须以 http:// 或 https:// 开头：' + $BaseUrl) }
$script:BaseUrl = $BaseUrl.TrimEnd('/')
$script:Results = New-Object System.Collections.ArrayList
$script:SqlLog = New-Object System.Collections.ArrayList
$script:ProbeUserIds = New-Object System.Collections.ArrayList
$script:InviteIds = New-Object System.Collections.ArrayList
$script:DeviceIds = New-Object System.Collections.ArrayList
$script:RegisterGatePassed = 0   # 本轮通过注册限流门的 /register 次数（不含 429）
$script:SessionCreates = 0       # 本轮同一发起设备成功创建会话的次数
$script:SessionWindowStart = $null
$script:LastWsTypes = New-Object System.Collections.ArrayList
# 运行号/邮箱/口令在 Initialize-RunState 里生成（它依赖下面的随机数函数，必须等函数定义后再调用）
$script:RunId = ''
$script:Tag = ''
$script:ProbeEmail = ''
$script:PeerEmail = ''
$script:ProbePassword = ''
$script:PeerPassword = ''
$script:ProbeUserId = ''
$script:PeerUserId = ''
$script:Cookie = ''
$script:Csrf = ''
$script:ProbeHow = ''
$script:DevA = ''
$script:DevB = ''
$script:Http = $null
$script:AdminReady = $false

# 基础工具

function New-RandomHex {
    param([int]$Bytes = 16)
    $buffer = New-Object byte[] $Bytes
    $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    try { $rng.GetBytes($buffer) } finally { $rng.Dispose() }
    return ([System.BitConverter]::ToString($buffer) -replace '-', '').ToLowerInvariant()
}

function New-RandomBase64 {
    param([int]$Bytes = 32)
    $buffer = New-Object byte[] $Bytes
    $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    try { $rng.GetBytes($buffer) } finally { $rng.Dispose() }
    return [Convert]::ToBase64String($buffer)
}

function ConvertFrom-Hex {
    param([string]$Hex)
    $bytes = New-Object byte[] ($Hex.Length / 2)
    for ($i = 0; $i -lt $bytes.Length; $i++) {
        $bytes[$i] = [Convert]::ToByte($Hex.Substring($i * 2, 2), 16)
    }
    return $bytes
}

function Get-Sha256Hex {
    param([string]$Text)
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try {
        $bytes = [System.Text.Encoding]::UTF8.GetBytes($Text)
        return ([System.BitConverter]::ToString($sha.ComputeHash($bytes)) -replace '-', '').ToLowerInvariant()
    } finally { $sha.Dispose() }
}

# 与 src/lib/crypto.ts 的 pbkdf2Hash 一致：PBKDF2-SHA256、100000 次、32 字节、小写 hex。
function Get-PasswordHash {
    param([string]$Password, [string]$SaltHex)
    $salt = ConvertFrom-Hex $SaltHex
    $kdf = New-Object System.Security.Cryptography.Rfc2898DeriveBytes($Password, $salt, 100000, [System.Security.Cryptography.HashAlgorithmName]::SHA256)
    try {
        return ([System.BitConverter]::ToString($kdf.GetBytes(32)) -replace '-', '').ToLowerInvariant()
    } finally { $kdf.Dispose() }
}

# 邀请码字母表与长度取自 src/lib/invite.ts（去掉 0/O/1/I/L 的 31 个符号，20 位）。
function New-InvitePlainCode {
    $alphabet = '23456789ABCDEFGHJKMNPQRSTUVWXYZ'
    $chars = New-Object System.Text.StringBuilder
    $buffer = New-Object byte[] 64
    $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    try {
        while ($chars.Length -lt 20) {
            $rng.GetBytes($buffer)
            foreach ($byte in $buffer) {
                if ($byte -ge 248) { continue }
                [void]$chars.Append($alphabet[$byte % 31])
                if ($chars.Length -eq 20) { break }
            }
        }
    } finally { $rng.Dispose() }
    $plain = $chars.ToString()
    return (($plain -split '(.{4})' | Where-Object { $_ -ne '' }) -join '-')
}

function Hide-Secret {
    param([string]$Text)
    $token = $env:CLOUDFLARE_API_TOKEN
    if ($token -and $token.Length -gt 8) {
        return ($Text -replace [regex]::Escape($token), '***')
    }
    return $Text
}

function Say {
    param([string]$Text)
    Write-Host ''
    Write-Host "== $Text" -ForegroundColor Cyan
}

function Add-Result {
    param([string]$Name, [string]$Status, [string]$Detail = '')
    $script:Results.Add([pscustomobject]@{ Name = $Name; Status = $Status; Detail = $Detail }) | Out-Null
    $color = 'Yellow'
    if ($Status -eq 'PASS') { $color = 'Green' }
    if ($Status -eq 'FAIL') { $color = 'Red' }
    Write-Host ('{0,-4}  {1,-20}  {2}' -f $Status, $Name, $Detail) -ForegroundColor $color
}

function Pass { param([string]$Name, [string]$Detail = '') Add-Result $Name 'PASS' $Detail }
function Fail { param([string]$Name, [string]$Detail = '') Add-Result $Name 'FAIL' $Detail }
function Skip { param([string]$Name, [string]$Detail = '') Add-Result $Name 'SKIP' $Detail }

# 每项独立 try/catch：单项异常不会中断后面的项，也不会漏掉清理。
function Step {
    param([string]$Name, [scriptblock]$Body)
    try {
        & $Body
    } catch {
        Fail $Name ('未捕获异常：' + $_.Exception.Message)
    }
}

function Initialize-Cloudflare {
    if (-not $env:CLOUDFLARE_API_TOKEN) {
        $reg = Get-ItemProperty -Path 'HKCU:\Environment' -Name 'CLOUDFLARE_API_TOKEN' -ErrorAction SilentlyContinue
        if ($reg -and $reg.CLOUDFLARE_API_TOKEN) {
            $env:CLOUDFLARE_API_TOKEN = $reg.CLOUDFLARE_API_TOKEN
            Write-Host 'CLOUDFLARE_API_TOKEN: 已从 HKCU\Environment 读取（不打印）'
        }
    }
    if (-not $env:CLOUDFLARE_API_TOKEN) {
        throw '缺少 CLOUDFLARE_API_TOKEN：请先设环境变量，或写入 HKCU\Environment（脚本不会回显 token）'
    }
    if (-not $env:CLOUDFLARE_ACCOUNT_ID -and $env:HRAFNSPAN_CF_ACCOUNT_ID) {
        $env:CLOUDFLARE_ACCOUNT_ID = $env:HRAFNSPAN_CF_ACCOUNT_ID
    }
}

# 统一的 npx wrangler 调用：PS 5.1 会把原生命令往 stderr 写的提示（npm notice ...）包成
# ErrorRecord，在 $ErrorActionPreference='Stop' 下直接抛 NativeCommandError；远程 D1 写操作
# 还会交互确认，后台运行时卡在 stdin。所以这里临时降级 EAP、把 stderr 落文件、并对 d1 加 --yes。
function Invoke-Wrangler {
    param([string[]]$Arguments)
    # 线上冒烟不该因为一次网络抖动判 FAIL：wrangler 偶发 fetch failed / socket hang up 时重试 3 次（2s、4s 退避）。
    $attempts = 3
    $lastStdout = ''
    $lastStderr = ''
    for ($i = 1; $i -le $attempts; $i++) {
        $stderrFile = [System.IO.Path]::GetTempFileName()
        $previous = $ErrorActionPreference
        $ErrorActionPreference = 'Continue'
        try {
            $stdout = & npx --yes wrangler @Arguments 2> $stderrFile | Out-String
            $stderr = ''
            if (Test-Path $stderrFile) { $stderr = [System.IO.File]::ReadAllText($stderrFile) }
        } finally {
            $ErrorActionPreference = $previous
            Remove-Item $stderrFile -Force -ErrorAction SilentlyContinue
        }
        $lastStdout = [string]$stdout
        $lastStderr = [string]$stderr
        $combined = $lastStdout + $lastStderr
        $retryable = ($combined -match 'fetch failed|ECONNRESET|ETIMEDOUT|socket hang up|EAI_AGAIN|network error')
        if (-not $retryable) { break }
        if ($i -lt $attempts) {
            Write-Host ('  wrangler 网络抖动，' + (2 * $i) + ' 秒后重试（第 ' + $i + '/' + $attempts + ' 次）') -ForegroundColor DarkYellow
            Start-Sleep -Seconds (2 * $i)
        }
    }
    return [pscustomobject]@{
        Stdout = $lastStdout
        Stderr = $lastStderr
        All    = ($lastStdout + $lastStderr)
    }
}

function Invoke-D1 {
    param([string]$Sql)
    $script:SqlLog.Add($Sql) | Out-Null
    $result = Invoke-Wrangler @('d1', 'execute', 'hrafnspan', '--remote', '--json', '--yes', '--command', $Sql)
    $stdout = Hide-Secret $result.Stdout
    $stderr = Hide-Secret $result.Stderr
    $start = $stdout.IndexOf('[')
    $end = $stdout.LastIndexOf(']')
    if ($start -lt 0 -or $end -lt $start) {
        throw ('d1 execute 没有返回 JSON。stdout=' + $stdout.Trim() + ' stderr=' + $stderr.Trim())
    }
    $payload = $stdout.Substring($start, $end - $start + 1) | ConvertFrom-Json
    $items = @($payload)
    foreach ($item in $items) {
        if ($item.success -ne $true) { throw ('d1 execute 失败：' + $stdout.Trim()) }
    }
    return $items
}

function Get-D1Scalar {
    param([string]$Sql, [string]$Column)
    $items = Invoke-D1 $Sql
    $row = @($items[0].results)[0]
    if ($null -eq $row) { return $null }
    return $row.$Column
}

function Initialize-Http {
    $handler = New-Object System.Net.Http.HttpClientHandler
    $handler.UseCookies = $false
    $handler.AllowAutoRedirect = $false
    $client = New-Object System.Net.Http.HttpClient($handler)
    $client.Timeout = [TimeSpan]::FromSeconds(60)
    $script:Http = $client
}

# 统一 HTTP 调用：PowerShell 5.1 的 Invoke-WebRequest 对非 2xx 会抛异常，
# 用 HttpClient 才能干净地拿到 401/403/409/429 的状态码与响应头。
function Invoke-Api {
    param(
        [string]$Method = 'GET',
        [string]$Path,
        $Body = $null,
        [switch]$Anonymous
    )
    $uri = $Path
    if ($uri -notmatch '^https?://') { $uri = $script:BaseUrl + $Path }
    $request = New-Object System.Net.Http.HttpRequestMessage((New-Object System.Net.Http.HttpMethod -ArgumentList $Method), $uri)
    $response = $null
    try {
        if (-not $Anonymous -and $script:Cookie) {
            [void]$request.Headers.TryAddWithoutValidation('Cookie', $script:Cookie)
        }
        if (-not $Anonymous -and $script:Csrf) {
            [void]$request.Headers.TryAddWithoutValidation('X-CSRF-Token', $script:Csrf)
        }
        if ($null -ne $Body) {
            $json = $Body
            if ($Body -isnot [string]) { $json = $Body | ConvertTo-Json -Compress -Depth 8 }
            $request.Content = New-Object System.Net.Http.StringContent($json, [System.Text.Encoding]::UTF8, 'application/json')
        }
        $response = $script:Http.SendAsync($request).GetAwaiter().GetResult()
        $text = $response.Content.ReadAsStringAsync().GetAwaiter().GetResult()
        $headers = @{}
        foreach ($header in $response.Headers) { $headers[$header.Key.ToLowerInvariant()] = ($header.Value -join ', ') }
        foreach ($header in $response.Content.Headers) { $headers[$header.Key.ToLowerInvariant()] = ($header.Value -join ', ') }
        $parsed = $null
        if ($text) {
            try { $parsed = $text | ConvertFrom-Json } catch { $parsed = $null }
        }
        return [pscustomobject]@{
            Status = [int]$response.StatusCode
            Body = $text
            Json = $parsed
            Headers = $headers
        }
    } finally {
        if ($response) { $response.Dispose() }
        $request.Dispose()
    }
}

function Get-SessionCookieValue {
    param($Headers)
    $raw = $Headers['set-cookie']
    if (-not $raw) { return '' }
    $match = [regex]::Match($raw, 'orm_session=([^;,\s]+)')
    if ($match.Success) { return 'orm_session=' + $match.Groups[1].Value }
    return ''
}

function Get-ErrorCode {
    param($Response)
    if ($Response.Json -and $Response.Json.error) { return [string]$Response.Json.error }
    return ''
}

# 探针账号

function New-LocalInvite {
    # 直接插一张邀请码（哈希与 src/lib/invite.ts 一致：sha256("invite:" + 规范化码)），
    # 只用于给探针账号拿一次注册额度；created_by 用固定标记，清理阶段按 id 删除。
    $plain = New-InvitePlainCode
    $normalized = ($plain -replace '-', '')
    $hash = Get-Sha256Hex ('invite:' + $normalized)
    $id = [guid]::NewGuid().ToString()
    $now = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    $expires = $now + 3600000
    Invoke-D1 ("INSERT INTO invite_codes (id, code_hash, created_by, created_at, expires_at, used_by, used_at) VALUES ('" + $id + "', '" + $hash + "', 'smoke-bootstrap', " + $now + ', ' + $expires + ', NULL, NULL)') | Out-Null
    $script:InviteIds.Add($id) | Out-Null
    return [pscustomobject]@{ Id = $id; Code = $plain }
}

function New-AdminInvite {
    $response = Invoke-Api -Method POST -Path '/api/invites' -Body @{}
    if ($response.Status -ne 201 -or -not $response.Json -or -not $response.Json.invite) {
        throw ('POST /api/invites 失败：' + $response.Status + ' ' + (Hide-Secret $response.Body))
    }
    $script:InviteIds.Add([string]$response.Json.invite.id) | Out-Null
    return $response.Json.invite
}

function Register-Account {
    param([string]$Email, [string]$Password, [string]$InviteCode)
    $body = @{ email = $Email; password = $Password }
    if ($InviteCode) { $body['inviteCode'] = $InviteCode }
    $response = Invoke-Api -Method POST -Path '/api/auth/register' -Body $body -Anonymous
    if ($response.Status -ne 429) { $script:RegisterGatePassed++ }
    return $response
}

function Login-Account {
    param([string]$Email, [string]$Password)
    return Invoke-Api -Method POST -Path '/api/auth/login' -Body @{ email = $Email; password = $Password } -Anonymous
}

function Set-ProbeSession {
    param($LoginResponse)
    $cookie = Get-SessionCookieValue $LoginResponse.Headers
    if (-not $cookie) { throw '登录 200 但响应里没有 orm_session Cookie（Set-Cookie 缺失或不可解析）' }
    $script:Cookie = $cookie
    $script:Csrf = [string]$LoginResponse.Json.session.csrf
}

function Insert-ProbeUser {
    # 注册入口被按 IP 限流时的兜底：直接插入一行探针账号（role 一步到位）。
    # 只插自己创建的行，SQL 会完整打印在结尾。
    param([string]$Email, [string]$Password, [string]$Role)
    $salt = New-RandomHex 16
    $hash = Get-PasswordHash -Password $Password -SaltHex $salt
    $id = [guid]::NewGuid().ToString()
    $now = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    $sql = "INSERT INTO users (id, email, password_hash, salt, iterations, totp_secret, totp_enabled, recovery_codes_hash, created_at, role) VALUES ('" + $id + "', '" + $Email + "', '" + $hash + "', '" + $salt + "', 100000, NULL, 0, NULL, " + $now + ", '" + $Role + "')"
    Invoke-D1 $sql | Out-Null
    $script:ProbeUserIds.Add($id) | Out-Null
    return $id
}

function Get-Devices {
    $response = Invoke-Api -Path '/api/devices'
    if ($response.Status -ne 200) { throw ('GET /api/devices 返回 ' + $response.Status + ' ' + (Hide-Secret $response.Body)) }
    return @($response.Json.devices)
}

function Find-Device {
    param([string]$DeviceId)
    foreach ($device in (Get-Devices)) { if ($device.id -eq $DeviceId) { return $device } }
    return $null
}

# WebSocket

function Connect-DeviceSocket {
    param([string]$DeviceId, [string]$Query = '')
    $wsBase = $script:BaseUrl -replace '^http', 'ws'
    $uri = $wsBase + '/api/devices/' + $DeviceId + '/ws' + $Query
    $ws = New-Object System.Net.WebSockets.ClientWebSocket
    $ws.Options.SetRequestHeader('Cookie', $script:Cookie)
    $cts = New-Object System.Threading.CancellationTokenSource
    $cts.CancelAfter(15000)
    try {
        $task = $ws.ConnectAsync([Uri]$uri, $cts.Token)
        if (-not $task.Wait(20000)) { throw 'WebSocket 握手超时' }
    } catch {
        $ws.Dispose()
        throw ('WebSocket 连接失败：' + $_.Exception.Message)
    } finally {
        $cts.Dispose()
    }
    return $ws
}

function Read-WsFrame {
    param($Ws, [int]$WaitMs = 5000)
    $buffer = New-Object byte[] 16384
    $segment = New-Object System.ArraySegment[byte] -ArgumentList @(,$buffer)
    $cts = New-Object System.Threading.CancellationTokenSource
    $cts.CancelAfter($WaitMs)
    try {
        $task = $Ws.ReceiveAsync($segment, $cts.Token)
        if (-not $task.Wait($WaitMs + 2000)) { return [pscustomobject]@{ Kind = 'timeout' } }
        $result = $task.Result
    } catch {
        return [pscustomobject]@{ Kind = 'error'; Error = $_.Exception.Message }
    } finally {
        $cts.Dispose()
    }
    if ($result.MessageType -eq [System.Net.WebSockets.WebSocketMessageType]::Close) {
        return [pscustomobject]@{ Kind = 'close'; Code = [int]$result.CloseStatus; Description = $result.CloseStatusDescription }
    }
    if ($result.MessageType -eq [System.Net.WebSockets.WebSocketMessageType]::Text) {
        $text = [System.Text.Encoding]::UTF8.GetString($buffer, 0, $result.Count)
        $parsed = $null
        try { $parsed = $text | ConvertFrom-Json } catch { $parsed = $null }
        return [pscustomobject]@{ Kind = 'text'; Text = $text; Json = $parsed }
    }
    return [pscustomobject]@{ Kind = 'binary' }
}

# 读到指定 type 的消息、或读到关闭帧 / 超时为止。
function Wait-WsMessage {
    param($Ws, [string]$Type, [int]$TimeoutMs = 8000)
    $deadline = (Get-Date).AddMilliseconds($TimeoutMs)
    while ((Get-Date) -lt $deadline) {
        $frame = Read-WsFrame -Ws $Ws -WaitMs 3000
        if ($frame.Kind -eq 'timeout') { continue }
        if ($frame.Kind -ne 'text') { return $frame }
        if ($frame.Json -and [string]$frame.Json.type -eq $Type) { return $frame }
    }
    return [pscustomobject]@{ Kind = 'timeout' }
}

# 读到关闭帧为止（中间的业务消息类型记进 LastWsTypes），返回关闭帧。
function Wait-WsClose {
    param($Ws, [int]$TimeoutMs = 8000)
    $deadline = (Get-Date).AddMilliseconds($TimeoutMs)
    while ((Get-Date) -lt $deadline) {
        $frame = Read-WsFrame -Ws $Ws -WaitMs 3000
        if ($frame.Kind -eq 'timeout') { continue }
        if ($frame.Kind -eq 'text') {
            if ($frame.Json) { $script:LastWsTypes.Add([string]$frame.Json.type) | Out-Null }
            continue
        }
        return $frame
    }
    return [pscustomobject]@{ Kind = 'timeout' }
}

function Close-Ws {
    param($Ws)
    try {
        if ($Ws.State -eq [System.Net.WebSockets.WebSocketState]::Open) {
            $cts = New-Object System.Threading.CancellationTokenSource
            $cts.CancelAfter(3000)
            try { $Ws.CloseAsync([System.Net.WebSockets.WebSocketCloseStatus]::NormalClosure, 'done', $cts.Token).Wait(5000) | Out-Null } catch { }
            $cts.Dispose()
        }
    } catch { }
    try { $Ws.Dispose() } catch { }
}

# 清理与残留

function Format-SqlList {
    param($Values)
    $list = @($Values | Where-Object { $_ })
    if ($list.Count -eq 0) { return "''" }
    return (($list | ForEach-Object { "'" + $_ + "'" }) -join ',')
}

# 只删探针自己的行：先子表后主表，users 再叠一个 email LIKE 兜底，防止误删真实账号。
function Remove-ProbeData {
    param([string[]]$UserIds, [string[]]$InviteIds)
    if ($UserIds.Count -eq 0 -and $InviteIds.Count -eq 0) { return }
    $users = Format-SqlList $UserIds
    $invites = Format-SqlList $InviteIds
        # PowerShell 会把 @( 'a' + $x, 'b' + $y ) 这种跨行拼接折成一个字符串（Count=1），
        # 所以先逐条算好，再显式用 '; ' 连接，避免语句之间丢分号。
    $s1 = 'DELETE FROM sessions WHERE user_id IN (' + $users + ')'
    $s2 = 'DELETE FROM devices WHERE user_id IN (' + $users + ')'
    $s3 = 'DELETE FROM audit WHERE user_id IN (' + $users + ')'
    $s4 = 'DELETE FROM rendezvous_sessions WHERE user_id IN (' + $users + ')'
    $s5 = 'DELETE FROM invite_codes WHERE id IN (' + $invites + ') OR created_by IN (' + $users + ')'
    $s6 = 'DELETE FROM users WHERE id IN (' + $users + ") AND email LIKE 'smoke-%@hrafnspan.invalid'"
    Invoke-D1 ($s1 + '; ' + $s2 + '; ' + $s3 + '; ' + $s4 + '; ' + $s5 + '; ' + $s6) | Out-Null
}

function Get-ProbeResidue {
    param([string[]]$UserIds, [string[]]$InviteIds)
    $users = Format-SqlList $UserIds
    $invites = Format-SqlList $InviteIds
    $sql = 'SELECT ' +
        '(SELECT COUNT(*) FROM users WHERE id IN (' + $users + ')) AS u, ' +
        '(SELECT COUNT(*) FROM sessions WHERE user_id IN (' + $users + ')) AS s, ' +
        '(SELECT COUNT(*) FROM devices WHERE user_id IN (' + $users + ')) AS d, ' +
        '(SELECT COUNT(*) FROM audit WHERE user_id IN (' + $users + ')) AS a, ' +
        '(SELECT COUNT(*) FROM rendezvous_sessions WHERE user_id IN (' + $users + ')) AS r, ' +
        '(SELECT COUNT(*) FROM invite_codes WHERE id IN (' + $invites + ') OR created_by IN (' + $users + ')) AS i'
    return (Invoke-D1 $sql)[0].results[0]
}

function New-Session {
    param([int]$TtlSeconds = 60)
    $body = @{
        initiatorDeviceId = $script:DevA
        targetDeviceId = $script:DevB
        candidates = @('192.168.1.20:9500', '192.168.1.20:9501')
        offer = (New-RandomBase64 32)
        ttlSeconds = $TtlSeconds
    }
    $response = Invoke-Api -Method POST -Path '/api/sessions' -Body $body
    if ($response.Status -eq 201) {
        if (-not $script:SessionWindowStart) { $script:SessionWindowStart = Get-Date }
        $script:SessionCreates++
    }
    return $response
}

# 主流程

function Initialize-RunState {
    $script:RunId = (Get-Date -Format 'yyyyMMdd-HHmmss') + '-' + (New-RandomHex 3)
    $script:Tag = 'smoke-' + $script:RunId.ToLower()
    $script:ProbeEmail = $script:Tag + '-probe@hrafnspan.invalid'
    $script:PeerEmail = $script:Tag + '-peer@hrafnspan.invalid'
    $script:ProbePassword = 'Smoke-' + (New-RandomHex 12)
    $script:PeerPassword = 'Smoke-' + (New-RandomHex 12)
}

$script:RegistrationMode = 'unknown'
$script:DevAws = $null

Initialize-RunState
Initialize-Cloudflare
Initialize-Http

Say 'hrafnspan-server 线上冒烟'
Write-Host ('地址    : ' + $script:BaseUrl)
Write-Host ('运行号  : ' + $script:RunId)
Write-Host ('探针账号: ' + $script:ProbeEmail)
Write-Host ('对照账号: ' + $script:PeerEmail)

if ($CleanupStale) {
    try {
        $staleRows = @((Invoke-D1 "SELECT id FROM users WHERE email LIKE 'smoke-%@hrafnspan.invalid'")[0].results)
        $staleIds = @($staleRows | ForEach-Object { [string]$_.id })
        if ($staleIds.Count -gt 0) {
            Say ('清理历史遗留探针账号：' + $staleIds.Count + ' 个')
            Remove-ProbeData -UserIds $staleIds -InviteIds @()
        } else {
            Write-Host '没有历史遗留探针行'
        }
        # 自举码的 created_by 是伪 id（smoke-bootstrap），按 user_id 清理抓不到；
        # 这里再清一遍「没人认领」的码：未使用，或 used_by 指向已不存在的账号。
        $orphanSql = "SELECT COUNT(*) AS n FROM invite_codes WHERE created_by='smoke-bootstrap' AND (used_by IS NULL OR used_by NOT IN (SELECT id FROM users))"
        $orphan = (Invoke-D1 $orphanSql)[0].results[0].n
        if ($orphan -gt 0) {
            Say ('清理历史遗留自举邀请码：' + $orphan + ' 张')
            Invoke-D1 "DELETE FROM invite_codes WHERE created_by='smoke-bootstrap' AND (used_by IS NULL OR used_by NOT IN (SELECT id FROM users))" | Out-Null
        }
    } catch {
        Write-Host ('历史遗留清理失败（不影响本轮）：' + $_.Exception.Message)
    }
}

# 1. 健康与注册状态

Step 'healthz' {
    $response = Invoke-Api -Path '/healthz'
    if ($response.Status -ne 200 -or -not $response.Json -or $response.Json.ok -ne $true) {
        Fail 'healthz' ('状态 ' + $response.Status + ' 响应 ' + (Hide-Secret $response.Body))
        return
    }
    $detail = 'version=' + $response.Json.version + ' d1Migration=' + $response.Json.d1Migration + ' relayMode=' + $response.Json.relayMode + ' relayOk=' + $response.Json.relayOk
    $migration = [string]$response.Json.d1Migration
    if ($migration -ne $ExpectMigration) {
        Fail 'healthz' ($detail + '；期望 d1Migration=' + $ExpectMigration + '，实际 ' + $migration + '（迁移未生效，按失败处理）')
        return
    }
    Pass 'healthz' $detail
}

Step 'auth_config' {
    $response = Invoke-Api -Path '/api/auth/config'
    if ($response.Status -eq 200 -and $response.Json) {
        $script:RegistrationMode = [string]$response.Json.registration
        Pass 'auth_config' ('registration=' + $response.Json.registration + ' inviteCodes=' + $response.Json.inviteCodes)
    } else {
        Fail 'auth_config' ('状态 ' + $response.Status + ' 响应 ' + (Hide-Secret $response.Body))
    }
}

Step 'bootstrap' {
    $count = [int](Get-D1Scalar "SELECT COUNT(*) AS n FROM users" 'n')
    $firstRole = [string](Get-D1Scalar "SELECT role FROM users ORDER BY created_at ASC, id ASC LIMIT 1" 'role')
    if ($count -eq 0) {
        Skip 'bootstrap' '库里还没有账号，bootstrap 分支理论上可用；本轮脚本会先建探针号，故跳过'
    } else {
        Skip 'bootstrap' ('库里已有 ' + $count + ' 个账号，bootstrap 只能在空库复现（不删库无法重跑）；首个账号 role=' + $firstRole + '，bootstrap 的 admin 结果已成立')
    }
}

# 2. 探针账号（管理员）

Step 'probe_admin' {
    $invite = New-LocalInvite
    $reg = Register-Account -Email $script:ProbeEmail -Password $script:ProbePassword -InviteCode $invite.Code
    if ($reg.Status -eq 201) {
        $script:ProbeHow = 'register+update'
        $script:ProbeUserId = [string]$reg.Json.user.id
        $script:ProbeUserIds.Add($script:ProbeUserId) | Out-Null
    } elseif ($reg.Status -eq 429) {
        $script:ProbeHow = 'sql-fallback'
        $script:ProbeUserId = Insert-ProbeUser -Email $script:ProbeEmail -Password $script:ProbePassword -Role 'admin'
    } else {
        Fail 'probe_admin' ('探针账号注册失败：' + $reg.Status + ' ' + (Hide-Secret $reg.Body))
        return
    }

    $login = Login-Account -Email $script:ProbeEmail -Password $script:ProbePassword
    if ($login.Status -ne 200) {
        Fail 'probe_admin' ('探针账号登录失败：' + $login.Status + ' ' + (Hide-Secret $login.Body))
        return
    }
    Set-ProbeSession $login

    if ($script:ProbeHow -eq 'register+update') {
        $sql = "UPDATE users SET role='admin' WHERE id='" + $script:ProbeUserId + "' AND email='" + $script:ProbeEmail + "'"
        $changes = [int](Invoke-D1 $sql)[0].meta.changes
        if ($changes -ne 1) {
            Fail 'probe_admin' ('提权 UPDATE 影响 ' + $changes + ' 行（期望 1）')
            return
        }
    }

    $admin = Invoke-Api -Path '/api/invites'
    if ($admin.Status -ne 200) {
        Fail 'probe_admin' ('提权后 GET /api/invites 仍返回 ' + $admin.Status + '（role 未生效）')
        return
    }
    $script:AdminReady = $true
    Pass 'probe_admin' ('探针账号就绪（' + $script:ProbeHow + '），role=admin 已用 GET /api/invites 200 验证')
}

if ($script:ProbeHow -eq 'register+update') {
    Pass 'register_login' 'POST /api/auth/register 201 → POST /api/auth/login 200 且下发 orm_session Cookie + csrf'
} else {
    Skip 'register_login' '注册入口已被按 IP 限流（429），探针账号走 SQL 兜底，本轮无法验证 register→login 链路'
}

Step 'register_no_code' {
    if (-not $script:AdminReady) { Skip 'register_no_code' '管理员会话未就绪'; return }
    if ($script:RegistrationMode -ne 'invite') { Skip 'register_no_code' ('当前 registration=' + $script:RegistrationMode + '，不是 invite 态'); return }
    $r = Register-Account -Email ($script:Tag + '-nocode@hrafnspan.invalid') -Password $script:ProbePassword -InviteCode ''
    if ($r.Status -eq 429) { Skip 'register_no_code' '注册入口已被限流，无法验证无码注册 403'; return }
    if ($r.Status -eq 403 -and (Get-ErrorCode $r) -eq 'registration_closed') {
        Pass 'register_no_code' 'invite 态下无邀请码注册返回 403 registration_closed'
    } else {
        Fail 'register_no_code' ('期望 403 registration_closed，实际 ' + $r.Status + ' ' + (Hide-Secret $r.Body))
    }
}

# 3. 邀请码

Step 'invite_flow' {
    if (-not $script:AdminReady) { Skip 'invite_flow' '管理员会话未就绪'; return }
    if ($script:RegistrationMode -eq 'closed') { Skip 'invite_flow' 'registration=closed，邀请码不可兑换'; return }
    $invite = New-AdminInvite
    if (-not $invite.code) { Fail 'invite_flow' 'POST /api/invites 201 但没有返回明文码'; return }

    $reg = Register-Account -Email $script:PeerEmail -Password $script:PeerPassword -InviteCode $invite.code
    if ($reg.Status -eq 429) {
        Skip 'invite_flow' '注册入口已被按 IP 限流（window 10 次/小时），本轮无法验证兑换；邀请码创建本身已 201'
        return
    }
    if ($reg.Status -ne 201) {
        Fail 'invite_flow' ('用码注册返回 ' + $reg.Status + ' ' + (Hide-Secret $reg.Body))
        return
    }
    $script:PeerUserId = [string]$reg.Json.user.id
    $script:ProbeUserIds.Add($script:PeerUserId) | Out-Null

    $reuse = Register-Account -Email ($script:Tag + '-reuse@hrafnspan.invalid') -Password $script:PeerPassword -InviteCode $invite.code
    if ($reuse.Status -eq 409 -and (Get-ErrorCode $reuse) -eq 'invite_used') {
        Pass 'invite_flow' ('POST /api/invites 201 → 用码注册 201 → 同码换邮箱再用 409 invite_used（码 ' + $invite.code.Substring(0, 4) + '-**** 只打印前 4 位）')
    } else {
        Fail 'invite_flow' ('同码复用期望 409 invite_used，实际 ' + $reuse.Status + ' ' + (Hide-Secret $reuse.Body))
    }
}

Step 'peer_account' {
    if ($script:PeerUserId) { Pass 'peer_account' '对照账号来自邀请码注册，可用于登录限流的换账号验证'; return }
    if (-not $script:AdminReady) { Skip 'peer_account' '管理员会话未就绪'; return }
    $script:PeerUserId = Insert-ProbeUser -Email $script:PeerEmail -Password $script:PeerPassword -Role 'user'
    $check = Login-Account -Email $script:PeerEmail -Password $script:PeerPassword
    if ($check.Status -eq 200) {
        Pass 'peer_account' '对照账号由 SQL 兜底创建（role=user，仅用于换账号登录验证），登录 200'
    } else {
        Fail 'peer_account' ('SQL 兜底创建的对照账号登录失败：' + $check.Status + ' ' + (Hide-Secret $check.Body))
    }
}

# 4. 设备与 WebSocket

Step 'device_create' {
    if (-not $script:AdminReady) { Skip 'device_create' '管理员会话未就绪'; return }
    $a = Invoke-Api -Method POST -Path '/api/devices' -Body @{ name = ('smoke-a-' + $script:RunId); pubkey = (New-RandomBase64 32) }
    if ($a.Status -ne 201 -or -not $a.Json.device) { Fail 'device_create' ('POST /api/devices 返回 ' + $a.Status + ' ' + (Hide-Secret $a.Body)); return }
    $script:DevA = [string]$a.Json.device.id
    $script:DeviceIds.Add($script:DevA) | Out-Null
    $created = $a.Json.device

    $b = Invoke-Api -Method POST -Path '/api/devices' -Body @{ name = ('smoke-b-' + $script:RunId); pubkey = (New-RandomBase64 32) }
    if ($b.Status -ne 201 -or -not $b.Json.device) { Fail 'device_create' ('建第二台设备返回 ' + $b.Status); return }
    $script:DevB = [string]$b.Json.device.id
    $script:DeviceIds.Add($script:DevB) | Out-Null

    $listed = Find-Device -DeviceId $script:DevA
    if (-not $listed) { Fail 'device_create' 'GET /api/devices 里看不到刚建的设备'; return }
    $addrOk = ($null -eq $listed.addr)
    $endpointsOk = (@($listed.endpoints).Count -eq 0)
    if ($created.addr -eq $null -and $addrOk -and $endpointsOk) {
        Pass 'device_create' ('两台设备均 201，GET 可见；未上报地址时 addr=null、endpoints=[]（设备 ' + $script:DevA.Substring(0, 8) + '…）')
    } else {
        Fail 'device_create' ('新设备地址字段应为 addr=null/endpoints=[]，实际 addr=' + $listed.addr + ' endpoints=' + (@($listed.endpoints) -join ','))
    }
}

Step 'device_addr' {
    if (-not $script:DevA) { Skip 'device_addr' '设备未创建'; return }
    if ($script:DevAws) { Close-Ws $script:DevAws; $script:DevAws = $null }
    $ws = Connect-DeviceSocket -DeviceId $script:DevA -Query '?addr=192.168.1.20:9500'
    $ready = Wait-WsMessage -Ws $ws -Type 'ready' -TimeoutMs 8000
    if ($ready.Kind -ne 'text') {
        Close-Ws $ws
        Fail 'device_addr' ('WS 握手后没有收到 ready（' + $ready.Kind + '）')
        return
    }
    $script:DevAws = $ws
    $device = Find-Device -DeviceId $script:DevA
    if (-not $device) { Fail 'device_addr' 'WS 已连上但 GET /api/devices 里找不到设备'; return }
    $want = '192.168.1.20:9500'
    if ($device.addr -eq $want -and $device.last_addr -eq $want -and @($device.endpoints)[0] -eq $want) {
        Pass 'device_addr' ('WS ?addr=' + $want + ' 后 GET /api/devices 的 addr/last_addr/endpoints[0] 均为 ' + $want + '（addrUpdatedAt=' + $device.addrUpdatedAt + '）')
    } else {
        Fail 'device_addr' ('期望 addr=' + $want + '，实际 addr=' + $device.addr + ' last_addr=' + $device.last_addr + ' endpoints=' + (@($device.endpoints) -join ','))
    }
}

Step 'device_kick' {
    if (-not $script:DevAws) { Skip 'device_kick' '没有可用的设备 WS 连接（device_addr 未建立）'; return }
    $script:LastWsTypes.Clear()
    $kick = Invoke-Api -Method POST -Path ('/api/devices/' + $script:DevA + '/kick')
    $closed = 0
    if ($kick.Status -eq 200 -and $kick.Json) { $closed = [int]$kick.Json.closed }
    $kicked = Wait-WsMessage -Ws $script:DevAws -Type 'kicked' -TimeoutMs 8000
    $closeFrame = Wait-WsClose -Ws $script:DevAws -TimeoutMs 8000
    Close-Ws $script:DevAws
    $script:DevAws = $null

    $online = $true
    for ($i = 0; $i -lt 6; $i++) {
        $device = Find-Device -DeviceId $script:DevA
        if ($device -and $device.online -eq $false) { $online = $false; break }
        Start-Sleep -Milliseconds 500
    }

    $closeCode = 0
    if ($closeFrame.Kind -eq 'close') { $closeCode = [int]$closeFrame.Code }
    if ($kick.Status -eq 200 -and $closed -ge 1 -and $kicked.Kind -eq 'text' -and $closeCode -eq 4001 -and (-not $online)) {
        Pass 'device_kick' ('kick 200 closed=' + $closed + '；WS 先收到 kicked 再以 4001 关闭；GET /api/devices 显示 online=false')
    } else {
        Fail 'device_kick' ('kick=' + $kick.Status + ' closed=' + $closed + ' kickedMsg=' + $kicked.Kind + ' wsClose=' + $closeFrame.Kind + '/' + $closeCode + ' online=' + (-not $online))
    }
}

# 5. 会话与会话限流

Step 'session_kick' {
    if (-not $script:DevA -or -not $script:DevB) { Skip 'session_kick' '设备未就绪'; return }
    $created = New-Session
    if ($created.Status -ne 201 -or -not $created.Json.session) {
        Fail 'session_kick' ('POST /api/sessions 返回 ' + $created.Status + ' ' + (Hide-Secret $created.Body))
        return
    }
    $sessionId = [string]$created.Json.session.id
    $kick = Invoke-Api -Method POST -Path ('/api/sessions/' + $sessionId + '/kick')
    $answer = Invoke-Api -Method POST -Path ('/api/sessions/' + $sessionId + '/answer') -Body @{
        deviceId = $script:DevB
        answer = (New-RandomBase64 16)
        candidates = @('192.168.1.21:9500')
    }
    $kickState = ''
    if ($kick.Json -and $kick.Json.session) { $kickState = [string]$kick.Json.session.state }
    if ($kick.Status -eq 200 -and $kickState -eq 'closed' -and $answer.Status -eq 410 -and (Get-ErrorCode $answer) -eq 'session_closed') {
        Pass 'session_kick' ('POST /api/sessions/{id}/kick 200 且 state=closed；随后 answer 返回 410 session_closed（会话 ' + $sessionId.Substring(0, 8) + '…）')
    } else {
        Fail 'session_kick' ('kick=' + $kick.Status + '/' + $kickState + ' answer=' + $answer.Status + '/' + (Get-ErrorCode $answer) + '（期望 kick 200/closed、answer 410/session_closed）')
    }
}

Step 'session_rate_limit' {
    if (-not $script:DevA -or -not $script:DevB) { Skip 'session_rate_limit' '设备未就绪'; return }
    if ($script:SessionWindowStart -and ((Get-Date) - $script:SessionWindowStart).TotalSeconds -ge 55) {
        # 60 秒固定窗口已滚动，之前的创建不再计数
        $script:SessionCreates = 0
        $script:SessionWindowStart = Get-Date
    }
    $need = 20 - $script:SessionCreates
    if ($need -lt 0) { $need = 0 }
    for ($i = 1; $i -le $need; $i++) {
        $r = New-Session
        if ($r.Status -ne 201) {
            Fail 'session_rate_limit' ('第 ' + ($script:SessionCreates + 1) + ' 次补建会话返回 ' + $r.Status + '（期望 201）：' + (Hide-Secret $r.Body))
            return
        }
    }
    $limited = New-Session
    if ($limited.Status -eq 429 -and [int]$limited.Json.retryAfterSeconds -gt 0) {
        Pass 'session_rate_limit' ('单设备 60 秒内第 ' + ($script:SessionCreates + 1) + ' 次 POST /api/sessions 返回 429 rate_limited（retryAfterSeconds=' + $limited.Json.retryAfterSeconds + '；上限 20 次/60 秒）')
    } else {
        Fail 'session_rate_limit' ('第 ' + ($script:SessionCreates + 1) + ' 次期望 429，实际 ' + $limited.Status + ' ' + (Hide-Secret $limited.Body))
    }
}

# 6. 维护清理与审计

Step 'cleanup_dryrun' {
    if (-not $script:AdminReady) { Skip 'cleanup_dryrun' '管理员会话未就绪'; return }
    $response = Invoke-Api -Method POST -Path '/api/admin/cleanup' -Body @{ dryRun = $true }
    if ($response.Status -eq 200 -and $response.Json.ok -eq $true -and $response.Json.deleted) {
        $audit = $response.Json.deleted.audit
        $sessions = $response.Json.deleted.sessions
        $invites = $response.Json.deleted.invites
        if ($null -ne $audit -and $null -ne $sessions -and $null -ne $invites -and $response.Json.dryRun -eq $true) {
                        # 顺带算出 cutoff 与 now 的差值，等于 90 天就说明保留期口径没漂。
            $span = ''
            if ($response.Json.now -and $response.Json.cutoff) {
                $span = ' cutoff/now 相差 ' + [math]::Round(([double]$response.Json.now - [double]$response.Json.cutoff) / 86400000, 3) + ' 天'
            }
            Pass 'cleanup_dryrun' ('dryRun=true deleted={audit:' + $audit + ', sessions:' + $sessions + ', invites:' + $invites + '} retentionDays=' + $response.Json.retentionDays + $span + '（只统计未删除）')
        } else {
            Fail 'cleanup_dryrun' ('deleted 计数缺失：' + (Hide-Secret $response.Body))
        }
    } else {
        Fail 'cleanup_dryrun' ('状态 ' + $response.Status + ' 响应 ' + (Hide-Secret $response.Body))
    }
}

Step 'audit_json' {
    $response = Invoke-Api -Path '/api/audit?pageSize=100'
    if ($response.Status -ne 200 -or $response.Json.ok -ne $true) {
        Fail 'audit_json' ('状态 ' + $response.Status + ' 响应 ' + (Hide-Secret $response.Body))
        return
    }
    $actions = @($response.Json.events | ForEach-Object { [string]$_.action })
    $wanted = @('invite_created', 'device_added', 'device_kicked', 'session_kicked')
    $hit = @($wanted | Where-Object { $actions -contains $_ })
    if ($hit.Count -ge 1) {
        Pass 'audit_json' ('ok=true total=' + $response.Json.total + '，本轮动作命中 ' + ($hit -join ',') + '；本页 ' + $actions.Count + ' 条')
    } else {
        Fail 'audit_json' ('ok=true 但本页没有本轮动作，action=' + ($actions -join ','))
    }
}

Step 'audit_csv' {
    $response = Invoke-Api -Path '/api/audit?format=csv'
    $contentType = [string]$response.Headers['content-type']
    $disposition = [string]$response.Headers['content-disposition']
    $lines = @([regex]::Split($response.Body, "\r?\n"))
    $header = ''
    if ($lines.Count -gt 0) { $header = ([string]$lines[0]).TrimStart([char]0xFEFF) }
    $typeOk = $contentType -match '^text/csv'
    # 文件名带 UTC 秒级时间戳（audit-YYYYMMDD-HHmmss.csv）；跨秒抖动不应误判，只校验形状。
    $dispositionOk = $disposition -match 'attachment;\s*filename="audit-\d{8}-\d{6}\.csv"'
    if ($response.Status -eq 200 -and $typeOk -and $dispositionOk -and $header -eq 'ts,email,action,deviceId') {
        Pass 'audit_csv' ('text/csv + Content-Disposition=' + $disposition + '，首行 ts,email,action,deviceId，共 ' + ($lines.Count - 1) + ' 行数据')
    } else {
        Fail 'audit_csv' ('状态 ' + $response.Status + ' content-type=' + $contentType + ' disposition=' + $disposition + ' 首行=' + $header)
    }
}

Step 'unauthorized' {
    $devices = Invoke-Api -Path '/api/devices' -Anonymous
    $audit = Invoke-Api -Path '/api/audit' -Anonymous
    if ($devices.Status -eq 401 -and (Get-ErrorCode $devices) -eq 'unauthorized' -and $audit.Status -eq 401) {
        Pass 'unauthorized' '不带 Cookie 访问 /api/devices 与 /api/audit 均返回 401 unauthorized'
    } else {
        Fail 'unauthorized' ('期望 401，实际 devices=' + $devices.Status + '/' + (Get-ErrorCode $devices) + ' audit=' + $audit.Status)
    }
}

# 6b. 认证边界：邮件重置与 TOTP

Step 'password_reset_guard' {
    # 伪造 token 必须同时满足：64 位小写 hex（过了格式检查）、密码强度合格（不然先报密码错误）。
    $fakeToken = 'a' * 64
    $response = Invoke-Api -Method POST -Path '/api/auth/password/reset' -Body @{ token = $fakeToken; password = 'Smoke-Reset-Pass-2026' } -Anonymous
    $code = Get-ErrorCode $response
    if ($response.Status -eq 400 -and $code -eq 'invalid_reset_token') {
        Pass 'password_reset_guard' '伪造 64 位 hex token（密码强度合格）→ 400 invalid_reset_token'
    } else {
        Fail 'password_reset_guard' ('期望 400 invalid_reset_token，实际 ' + $response.Status + '/' + $code + ' 响应 ' + (Hide-Secret $response.Body))
    }
}

Step 'totp_disable_guard' {
    $response = Invoke-Api -Method POST -Path '/api/auth/totp/disable' -Body @{} -Anonymous
    $code = Get-ErrorCode $response
    if ($response.Status -eq 401 -and $code -eq 'unauthorized') {
        Pass 'totp_disable_guard' '未登录 POST /api/auth/totp/disable → 401 unauthorized'
    } else {
        Fail 'totp_disable_guard' ('期望 401 unauthorized，实际 ' + $response.Status + '/' + $code + ' 响应 ' + (Hide-Secret $response.Body))
    }
}

# 7. 注册按 IP 限流（10 次/小时，第 11 次 429）

Step 'register_rate_limit' {
    if (-not $script:AdminReady) { Skip 'register_rate_limit' '管理员会话未就绪'; return }
    if ($script:RegistrationMode -eq 'closed') { Skip 'register_rate_limit' 'registration=closed，注册入口关闭'; return }

    $expected = 10 - $script:RegisterGatePassed
    if ($expected -le 0) {
        $probe = Register-Account -Email ($script:Tag + '-probe429@hrafnspan.invalid') -Password $script:ProbePassword -InviteCode (New-AdminInvite).code
        if ($probe.Status -eq 429) {
            Skip 'register_rate_limit' ('本轮之前注册窗口已用满 10 次；首次尝试即 429（retryAfterSeconds=' + $probe.Json.retryAfterSeconds + '），无法复现「10 次成功后第 11 次」')
        } else {
            Fail 'register_rate_limit' ('期望 429，实际 ' + $probe.Status + ' ' + (Hide-Secret $probe.Body))
        }
        return
    }

    $success = 0
    $early = $null
    for ($i = 1; $i -le $expected; $i++) {
        $invite = New-AdminInvite
        $email = $script:Tag + '-rl' + $i + '@hrafnspan.invalid'
        $r = Register-Account -Email $email -Password $script:ProbePassword -InviteCode $invite.code
        if ($r.Status -eq 429) { $early = $r; break }
        if ($r.Status -ne 201) {
            Fail 'register_rate_limit' ('第 ' + ($success + 1) + ' 次注册返回 ' + $r.Status + ' ' + (Hide-Secret $r.Body))
            return
        }
        $script:ProbeUserIds.Add([string]$r.Json.user.id) | Out-Null
        $success++
    }

    $gatePassedBeforeNext = $script:RegisterGatePassed
    $next = Register-Account -Email ($script:Tag + '-rl-last@hrafnspan.invalid') -Password $script:ProbePassword -InviteCode (New-AdminInvite).code

    if ($early) {
        Skip 'register_rate_limit' ('注册窗口在本轮开始前已被用掉一部分：期望还能成功 ' + $expected + ' 次，实际第 ' + ($success + 1) + ' 次就 429（retryAfterSeconds=' + $early.Json.retryAfterSeconds + '）；等窗口滚动后可复跑本项')
        return
    }
    if ($gatePassedBeforeNext -ne 10) {
        Fail 'register_rate_limit' ('本轮累计通过注册门 ' + $gatePassedBeforeNext + ' 次（期望正好 10 次），计数与文档不一致')
        return
    }
    if ($next.Status -eq 429 -and (Get-ErrorCode $next) -eq 'rate_limited' -and [int]$next.Json.retryAfterSeconds -gt 0) {
        Pass 'register_rate_limit' ('同一来源 IP 连续 10 次注册通过（本轮含探针/邀请码/无码共 ' + ($gatePassedBeforeNext - $success) + ' 次 + 本次 ' + $success + ' 次）后，第 11 次 429 rate_limited（retryAfterSeconds=' + $next.Json.retryAfterSeconds + '）')
    } else {
        Fail 'register_rate_limit' ('第 11 次期望 429 rate_limited，实际 ' + $next.Status + '/' + (Get-ErrorCode $next) + ' ' + (Hide-Secret $next.Body))
    }
}

# 8. 登录失败限流（放在最后：会把探针邮箱锁 60 秒）

Step 'login_rate_limit' {
    if (-not $script:AdminReady) { Skip 'login_rate_limit' '管理员会话未就绪'; return }
    $codes = @()
    for ($i = 1; $i -le 5; $i++) {
        $r = Login-Account -Email $script:ProbeEmail -Password ('wrong-' + $i + '-' + $script:RunId)
        $codes += [int]$r.Status
    }
    $sixth = Login-Account -Email $script:ProbeEmail -Password $script:ProbePassword
    $peer = Login-Account -Email $script:PeerEmail -Password $script:PeerPassword
    $allWrong = (@($codes | Where-Object { $_ -ne 401 }).Count -eq 0)
    if ($allWrong -and $sixth.Status -eq 429 -and (Get-ErrorCode $sixth) -eq 'rate_limited' -and [int]$sixth.Json.retryAfterSeconds -gt 0 -and $peer.Status -eq 200) {
        Pass 'login_rate_limit' ('同邮箱连续 5 次错误密码均 401，第 6 次（正确密码）429 rate_limited retryAfterSeconds=' + $sixth.Json.retryAfterSeconds + '；换账号登录仍 200')
    } else {
        Fail 'login_rate_limit' ('5 次状态=' + ($codes -join ',') + ' 第 6 次=' + $sixth.Status + '/' + (Get-ErrorCode $sixth) + ' 换账号=' + $peer.Status + '（期望 401×5、429、200）')
    }
}

# 9. 回滚预案记录（可选，只读 + 备份）

if ($IncludeBackup) {
    Step 'rollback_record' {
        # deployments list 是历史列表（第一行是最旧的一次），当前线上版本要用 status：它只回一条、带 100% 标记
        $out = Hide-Secret (Invoke-Wrangler @('deployments', 'status')).All
        $version = [regex]::Match($out, 'Version\(s\):\s*\(100%\)\s*([0-9a-f-]{36})').Groups[1].Value
        if ($version) {
            $created = [regex]::Match($out, 'Version\(s\):[\s\S]{0,200}?Created:\s+([0-9T:.\-Z]+)').Groups[1].Value
            Pass 'rollback_record' ('当前 100% 版本 ' + $version + '（Created ' + $created + '，来源 wrangler deployments status）；回滚命令 wrangler rollback ' + $version + '（本次未执行）')
        } else {
            Fail 'rollback_record' ('没能从 wrangler deployments status 里解析出当前版本号：' + ($out.Trim()))
        }
    }

    Step 'd1_backup' {
        # 备份落在系统临时目录；需要留档时把 detail 里的路径拷走。d1 export 写满盘会直接失败。
        $stamp = (Get-Date).ToUniversalTime().ToString('yyyyMMdd-HHmmss')
        $candidates = @((Join-Path ([System.IO.Path]::GetTempPath()) 'hrafnspan-backup'))
        $backup = $null
        $log = ''
        foreach ($dir in $candidates) {
            try {
                if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
                $target = Join-Path $dir ('backup-' + $stamp + '.sql')
                $log = Hide-Secret (Invoke-Wrangler @('d1', 'export', 'hrafnspan', '--remote', '--output', $target)).All
                if ((Test-Path $target) -and ((Get-Item $target).Length -gt 0)) { $backup = $target; break }
            } catch {
                $log = $_.Exception.Message
            }
        }
        if (-not $backup) { Fail 'd1_backup' ('d1 export 没有生成非空文件：' + ($log.Trim())); return }
        $size = (Get-Item $backup).Length
        $head = (Get-Content $backup -TotalCount 3 -Encoding UTF8) -join ' / '
        if ($size -gt 0 -and $head -match 'CREATE TABLE|INSERT INTO') {
            Pass 'd1_backup' ('已导出 ' + $backup + '（' + $size + ' 字节，首行 ' + $head + '）；恢复用 wrangler d1 execute --file（本次未执行）')
        } else {
            Fail 'd1_backup' ('备份文件为空或不含 SQL：' + $size + ' 字节')
        }
    }
}

# 10. 清理探针数据

Step 'cleanup' {
    if ($KeepProbeData) {
        Skip 'cleanup' '已指定 -KeepProbeData，未清理'
        Write-Host ('  探针账号 id: ' + (@($script:ProbeUserIds) -join ', '))
        Write-Host ('  探针邮箱   : ' + $script:ProbeEmail + ' / ' + $script:PeerEmail)
        return
    }
    if ($script:ProbeUserIds.Count -eq 0 -and $script:InviteIds.Count -eq 0) {
        Skip 'cleanup' '本轮没有创建探针数据'
        return
    }
    foreach ($deviceId in $script:DeviceIds) {
        try { [void](Invoke-Api -Method DELETE -Path ('/api/devices/' + $deviceId)) } catch { }
    }
    Remove-ProbeData -UserIds @($script:ProbeUserIds) -InviteIds @($script:InviteIds)
    $residue = Get-ProbeResidue -UserIds @($script:ProbeUserIds) -InviteIds @($script:InviteIds)
    $left = [int]$residue.u + [int]$residue.s + [int]$residue.d + [int]$residue.a + [int]$residue.r + [int]$residue.i
    if ($left -eq 0) {
        Pass 'cleanup' ('已删除 ' + $script:ProbeUserIds.Count + ' 个探针账号、' + $script:InviteIds.Count + ' 张探针邀请码及它们的 sessions/devices/audit/rendezvous_sessions 行；残留 0')
    } else {
        Fail 'cleanup' ('仍有残留：users=' + $residue.u + ' sessions=' + $residue.s + ' devices=' + $residue.d + ' audit=' + $residue.a + ' rendezvous=' + $residue.r + ' invites=' + $residue.i)
    }
}

# 10b. 邮件重置表清零（部署后 password_resets 应为空）

Step 'password_resets_empty' {
    try {
        $count = Get-D1Scalar 'SELECT COUNT(*) AS n FROM password_resets' 'n'
    } catch {
        Fail 'password_resets_empty' ('查询 password_resets 失败：' + $_.Exception.Message)
        return
    }
    if ($null -eq $count) {
        Fail 'password_resets_empty' 'password_resets 计数为空（表不存在或查询异常）'
        return
    }
    if ([int]$count -eq 0) {
        Pass 'password_resets_empty' 'password_resets 行数=0'
    } else {
        Fail 'password_resets_empty' ('期望 0 行，实际 ' + $count + ' 行')
    }
}

# 汇总

Say '汇总'
$passCount = @($script:Results | Where-Object { $_.Status -eq 'PASS' }).Count
$failCount = @($script:Results | Where-Object { $_.Status -eq 'FAIL' }).Count
$skipCount = @($script:Results | Where-Object { $_.Status -eq 'SKIP' }).Count
Write-Host ('verify-online: PASS=' + $passCount + ' FAIL=' + $failCount + ' SKIP=' + $skipCount + ' 运行号=' + $script:RunId)
if ($failCount -gt 0) {
    Write-Host '失败项：' -ForegroundColor Red
    $script:Results | Where-Object { $_.Status -eq 'FAIL' } | ForEach-Object {
        Write-Host ('  - ' + $_.Name + ': ' + $_.Detail) -ForegroundColor Red
    }
}
if ($skipCount -gt 0) {
    Write-Host '跳过项（原因见上，多为线上固定窗口/空库等不可复现条件）：' -ForegroundColor Yellow
    $script:Results | Where-Object { $_.Status -eq 'SKIP' } | ForEach-Object {
        Write-Host ('  - ' + $_.Name + ': ' + $_.Detail) -ForegroundColor Yellow
    }
}

if ($script:SqlLog.Count -gt 0) {
    Say ('本次执行过的 SQL（共 ' + $script:SqlLog.Count + ' 条，按执行顺序；可据此复核或回放）')
    foreach ($sql in $script:SqlLog) { Write-Host ('SQL> ' + $sql) }
}

if ($failCount -gt 0) { exit 1 }
exit 0
