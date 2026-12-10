# Генерує PNG-іконки застосунку (жовтий фон + блискавка). Запуск: powershell -File scripts/make-icons.ps1
Add-Type -AssemblyName System.Drawing
$out = Join-Path $PSScriptRoot '..\web\icons'
New-Item -ItemType Directory -Force $out | Out-Null

function New-Icon([int]$size, [string]$name, [double]$scale = 0.62, [bool]$badge = $false) {
  $bmp = New-Object System.Drawing.Bitmap $size, $size
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = 'AntiAlias'
  if ($badge) {
    $g.Clear([System.Drawing.Color]::Transparent)
  } else {
    $rect = New-Object System.Drawing.Rectangle 0, 0, $size, $size
    $brush = New-Object System.Drawing.Drawing2D.LinearGradientBrush $rect, ([System.Drawing.Color]::FromArgb(255, 255, 224, 102)), ([System.Drawing.Color]::FromArgb(255, 255, 170, 0)), 60
    $g.FillRectangle($brush, $rect)
  }
  # Блискавка в одиничному квадраті 0..1
  $pts = @(@(0.58, 0.04), @(0.20, 0.56), @(0.47, 0.56), @(0.40, 0.96), @(0.80, 0.40), @(0.53, 0.40), @(0.58, 0.04))
  $off = $size * (1 - $scale) / 2
  $poly = $pts | ForEach-Object { New-Object System.Drawing.PointF ([float]($off + $_[0] * $size * $scale)), ([float]($off + $_[1] * $size * $scale)) }
  if ($badge) {
    $g.FillPolygon([System.Drawing.Brushes]::White, [System.Drawing.PointF[]]$poly)
  } else {
    $shadow = $poly | ForEach-Object { New-Object System.Drawing.PointF ($_.X + $size * 0.012), ($_.Y + $size * 0.018) }
    $g.FillPolygon((New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(60, 120, 60, 0))), [System.Drawing.PointF[]]$shadow)
    $g.FillPolygon((New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(255, 28, 28, 30))), [System.Drawing.PointF[]]$poly)
  }
  $bmp.Save((Join-Path $out $name), [System.Drawing.Imaging.ImageFormat]::Png)
  $g.Dispose(); $bmp.Dispose()
}

New-Icon 180 'apple-touch-icon.png'
New-Icon 192 'icon-192.png'
New-Icon 512 'icon-512.png'
New-Icon 512 'icon-maskable-512.png' 0.46
New-Icon 72 'badge-72.png' 0.8 $true
Get-ChildItem $out | Select-Object Name, Length
