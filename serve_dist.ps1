param(
    [string]$RootDir = "",
    [int]$Port = 18129,
    [switch]$NoBrowser
)

$ErrorActionPreference = "Stop"
if ([string]::IsNullOrWhiteSpace($RootDir)) {
    $RootDir = $PSScriptRoot
}
$root = Join-Path $RootDir "dist"
if (-not (Test-Path (Join-Path $root "index.html") -PathType Leaf)) {
    throw "Missing dist\index.html in $RootDir"
}

$listener = New-Object System.Net.HttpListener
$prefix = "http://127.0.0.1:$Port/"
$listener.Prefixes.Add($prefix)
$listener.Start()

$mimeTypes = @{
    ".html" = "text/html; charset=utf-8"
    ".js"   = "application/javascript; charset=utf-8"
    ".css"  = "text/css; charset=utf-8"
    ".png"  = "image/png"
    ".jpg"  = "image/jpeg"
    ".jpeg" = "image/jpeg"
    ".webp" = "image/webp"
    ".svg"  = "image/svg+xml"
    ".json" = "application/json; charset=utf-8"
    ".webm" = "video/webm"
    ".mp4"  = "video/mp4"
    ".ico"  = "image/x-icon"
}

Write-Host "========================================================"
Write-Host "  Xiaoke Perspective & 3D Billboard Studio"
Write-Host "  URL: $prefix"
Write-Host "  Keep this window open while using. Close to exit."
Write-Host "========================================================"

if (-not $NoBrowser) {
    Start-Process $prefix
}

$fullRoot = [System.IO.Path]::GetFullPath($root)
try {
    while ($listener.IsListening) {
        $ctx = $listener.GetContext()
        try {
            $reqPath = $ctx.Request.Url.AbsolutePath.TrimStart('/')
            if ([string]::IsNullOrEmpty($reqPath)) { $reqPath = "index.html" }
            $reqPath = [Uri]::UnescapeDataString($reqPath).Replace('/', [System.IO.Path]::DirectorySeparatorChar)
            $filePath = Join-Path $fullRoot $reqPath
            $fullFile = [System.IO.Path]::GetFullPath($filePath)

            if (-not $fullFile.StartsWith($fullRoot) -or -not (Test-Path $fullFile -PathType Leaf)) {
                $ctx.Response.StatusCode = 404
                $ctx.Response.Close()
                continue
            }

            $ext = [System.IO.Path]::GetExtension($fullFile).ToLowerInvariant()
            $ctx.Response.ContentType = if ($mimeTypes.ContainsKey($ext)) { $mimeTypes[$ext] } else { "application/octet-stream" }
            $bytes = [System.IO.File]::ReadAllBytes($fullFile)
            $ctx.Response.ContentLength64 = $bytes.Length
            $ctx.Response.OutputStream.Write($bytes, 0, $bytes.Length)
            $ctx.Response.Close()
        } catch {
            try { $ctx.Response.Abort() } catch {}
        }
    }
} finally {
    $listener.Stop()
}
