#requires -Version 7.2
param(
    [string]$Api = $(if ($env:TRACE_API_URL) { $env:TRACE_API_URL } else { 'http://127.0.0.1:8080' }),
    [uint64]$ProjectId = $env:TRACE_PROJECT_ID,
    [guid]$SessionId = [guid]::NewGuid(),
    [switch]$VerifyExisting
)
$ErrorActionPreference = 'Stop'
$origin = [uri]$Api
if (!$origin.IsAbsoluteUri -or !$origin.IsLoopback -or $origin.Scheme -notin 'http','https' -or
    $origin.UserInfo -or $origin.PathAndQuery -ne '/' -or $origin.Fragment) {
    throw 'Use an HTTP(S) loopback origin without a path or credentials'
}
if (!$ProjectId -or !$env:TRACE_TOKEN) { throw 'Set TRACE_PROJECT_ID and TRACE_TOKEN' }
$demo = Get-Content -LiteralPath "$PSScriptRoot/../../docs/Go-Server-v2.0-trace-demo.json" -Raw -Encoding UTF8 | ConvertFrom-Json
$expected = $demo.expected
$session = "$($origin.GetLeftPart('Authority'))/api/v1/projects/$ProjectId/trace-sessions/$SessionId"
function Invoke-TraceDemo([string]$Method, [string]$Path, [int]$Status, $Event) {
    $params = @{
        Method = $Method
        Uri = "$session$Path"
        Headers = @{ Authorization = "Bearer $env:TRACE_TOKEN" }
        MaximumRedirection = 0
        TimeoutSec = 15
        SkipHttpErrorCheck = $true
    }
    if ($null -ne $Event) {
        $params.ContentType = 'application/json; charset=utf-8'
        $params.Body = $Event | ConvertTo-Json -Depth 16 -Compress
    }
    $response = Invoke-RestMethod @params -StatusCodeVariable httpStatus
    if ($httpStatus -ne $Status -or $response.code -ne 'SUCCESS') {
        throw "$Method $Path expected $Status, got $httpStatus $($response.code)"
    }
    return $response.data
}

function Confirm-TraceMap {
    $graph = Invoke-TraceDemo GET '/graph' 200
    $contains = @($graph.edges | Where-Object kind -eq 'contains').Count
    $calls = @($graph.edges | Where-Object kind -eq 'calls').Count
    $notRun = @($graph.checks | Where-Object result -eq 'not_run').Count
    if ($graph.as_of_seq -cne [string]$expected.last_seq -or $graph.status -ne $expected.status -or
        $graph.nodes.Count -ne $expected.nodes_including_root -or $contains -ne $expected.contains_edges -or
        $calls -ne $expected.calls_edges -or $graph.edges.Count -ne ($contains + $calls) -or
        $notRun -ne $expected.checks.not_run -or $graph.checks.Count -ne $notRun) { throw 'unexpected graph' }
    return ($graph | ConvertTo-Json -Depth 16 -Compress)
}

Write-Host "Session $SessionId"
if ($VerifyExisting) { $before = Confirm-TraceMap }
foreach ($retry in @($false, $true)) {
    if ($VerifyExisting -and !$retry) { continue }
    $seq = 0
    foreach ($event in $demo.events) {
        $seq++
        $last = if ($retry) { $expected.last_seq } else { $seq }
        if ($seq -eq 1) {
            $status = if ($retry) { 200 } else { 201 }
            $ack = Invoke-TraceDemo PUT '' $status $event
        } else {
            $ack = Invoke-TraceDemo POST '/events' 200 $event
        }
        if ($ack.seq -isnot [string] -or $ack.seq -ne [string]$seq -or $ack.last_seq -ne [string]$last -or
            $ack.duplicate -isnot [bool] -or $ack.duplicate -ne $retry) { throw "unexpected receipt for $seq" }
    }
    $snapshot = Confirm-TraceMap
    if (!$retry) { $before = $snapshot }
    elseif ($before -cne $snapshot) { throw 'graph changed on retry' }
    Write-Host "Verified $seq receipts and graph (retry=$retry)"
}
$page = Invoke-TraceDemo GET '/events?after_seq=0&limit=200' 200
if ($page.has_more -or $page.events.Count -ne $expected.last_seq) { throw 'unexpected event count' }
for ($i = 0; $i -lt $page.events.Count; $i++) {
    if ($page.events[$i].seq -ne [string]($i+1) -or $page.events[$i].operation_id -cne $demo.events[$i].operation_id) {
        throw "unexpected stored event at $i"
    }
}
[pscustomobject]@{ SessionId = $SessionId; Events = $page.events.Count; Status = $page.status; RetryVerified = $true }
