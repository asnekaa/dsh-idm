param([int]$Id = 0)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

# IDM writes UTF-8 bytes into ANSI strings. Use this system's ANSI code page
# (not a hard-coded 936) so the reverse decoding works on every Windows locale.
$ansi = [System.Text.Encoding]::Default
if ($ansi.CodePage -eq 65001) {
  $ansi = [System.Text.Encoding]::GetEncoding([System.Globalization.CultureInfo]::CurrentCulture.TextInfo.ANSICodePage)
}
$ansiStrict = [System.Text.Encoding]::GetEncoding(
  $ansi.CodePage,
  [System.Text.EncoderFallback]::ExceptionFallback,
  [System.Text.DecoderFallback]::ExceptionFallback
)
$utf8Strict = New-Object System.Text.UTF8Encoding($false, $true)

function Convert-IdmText([string]$value, [switch]$KeepReplacement) {
  if ([string]::IsNullOrEmpty($value)) { return $null }
  try {
    # Strict ANSI encoding rejects real Unicode text that is not representable
    # in the ANSI code page, so it is returned unchanged instead of becoming '?'.
    $bytes = $ansiStrict.GetBytes($value)
    if ($KeepReplacement) {
      return [System.Text.Encoding]::UTF8.GetString($bytes)
    }
    return $utf8Strict.GetString($bytes)
  } catch {
    return $value
  }
}

function Get-Int64($p, [string]$name) {
  $value = $p.$name
  if ($null -eq $value) { return $null }
  if ($value -is [byte[]]) {
    if ($value.Length -ge 8) { return [BitConverter]::ToInt64($value, 0) }
    if ($value.Length -ge 4) { return [BitConverter]::ToUInt32($value, 0) }
    if ($value.Length -ge 1) { return [int64]$value[0] }
    return $null
  }
  return [int64]$value
}

# EncLNFSW holds the final save path as UTF-16 code units XORed with 0x0F.
function Convert-IdmPath($value) {
  if ($null -eq $value -or -not ($value -is [byte[]]) -or $value.Length -lt 2) { return $null }
  $chars = New-Object System.Collections.Generic.List[char]
  for ($i = 0; $i -lt $value.Length - 1; $i += 2) {
    $unit = [int]$value[$i] -bor ([int]$value[$i + 1] -shl 8)
    if ($unit -eq 0) { break }
    $char = [char]($unit -bxor 0x0F)
    if ([int]$char -eq 0x0F) { break }
    $chars.Add($char)
  }
  return (-join $chars)
}

function Get-TaskName($p) {
  $name = $p.FR_FNCD
  if ([string]::IsNullOrEmpty($name)) { $name = $p.FileName }
  if ([string]::IsNullOrEmpty($name)) { return $null }
  $name = Convert-IdmText $name
  if ($name -match '%[0-9A-Fa-f]{2}') {
    try { $name = [System.Uri]::UnescapeDataString($name) } catch { }
  }
  return $name
}

$base = 'HKCU:\Software\DownloadManager'
if ($Id -gt 0) {
  $keys = @(Get-Item ("$base\$Id") -ErrorAction SilentlyContinue)
  if ($keys.Count -eq 0 -or $null -eq $keys[0]) { '{"error":"not_found"}'; exit 0 }
} else {
  $keys = @(Get-ChildItem $base -ErrorAction Stop | Where-Object { $_.PSChildName -match '^\d+$' })
}

$tasks = foreach ($key in $keys) {
  $p = Get-ItemProperty $key.PSPath
  $statusCode = $null
  if ($null -ne $p.Status) { $statusCode = [int]$p.Status }
  $status = switch ($statusCode) {
    0 { 'failed' }
    1 { 'downloading' }
    2 { 'stopped' }
    3 { 'completed' }
    4 { 'queued' }
    default { if ($null -eq $statusCode) { 'queued' } else { 'unknown' } }
  }
  $savePath = Convert-IdmPath $p.EncLNFSW
  if ([string]::IsNullOrEmpty($savePath)) { $savePath = $p.LocalFileName }
  $lastResult = Convert-IdmText $p.lastResult -KeepReplacement
  if ($null -ne $lastResult) { $lastResult = ($lastResult -replace '\\n|\r|\n', ' ').Trim() }

  [PSCustomObject]@{
    id = [int]$key.PSChildName
    status = $status
    statusCode = $statusCode
    url = $p.Url0
    fileName = Get-TaskName $p
    savePath = $savePath
    downloaded = Get-Int64 $p 'Downloaded'
    totalSize = if ($null -ne (Get-Int64 $p 'FileSize')) { Get-Int64 $p 'FileSize' } else { Get-Int64 $p 'FRFileSize' }
    speed = if ($null -ne $p.Speed) { [int64]$p.Speed } else { $null }
    dateAdded = $p.dateAdded
    lastResult = $lastResult
  }
}

if ($Id -gt 0) {
  @($tasks)[0] | ConvertTo-Json -Compress -Depth 4
} else {
  ConvertTo-Json -InputObject @($tasks | Sort-Object id -Descending) -Compress -Depth 4
}
