# Builds the claude.ai link version (dist/job-estimator.html) from index.html:
# drops the document wrapper and the web-app block (config.js, manifest, icons),
# which the claude.ai page provides itself.
$root = Split-Path -Parent $PSScriptRoot
$src  = Join-Path $root 'index.html'
$dist = Join-Path $root 'dist'
New-Item -ItemType Directory -Force $dist | Out-Null
$text = [IO.File]::ReadAllText($src)
$text = [regex]::Replace($text, '(?s)<!--web-app-->.*?<!--/web-app-->\r?\n?', '')
$skip = '^(<!doctype html>|<html lang="en">|<head>|<meta charset="utf-8">|<meta name="viewport"[^>]*>|</head>|<body>|</body>|</html>)$'
$lines = $text -split "\r?\n" | Where-Object { $_ -notmatch $skip }
[IO.File]::WriteAllLines((Join-Path $dist 'job-estimator.html'), $lines, (New-Object Text.UTF8Encoding($false)))
Write-Host "Built dist/job-estimator.html"
