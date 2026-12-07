# immortal 配置生成器 · 一次性扫描脚本
# 作用：扫描 immortal/modules/ 下的模块，把清单写进 manifest-data.js（页面会自动读取），
#       然后用默认浏览器打开生成器页面。只跑一次就退出，不驻留任何进程。
# 调用：由「启动配置生成器.vbs」隐藏运行；也可以在 PowerShell 里手动运行来排查问题。
$ErrorActionPreference = 'Stop'
$builder = $PSScriptRoot
$modulesDir = Join-Path (Split-Path -Parent $builder) 'modules'

# 与框架同一规则：modules/ 下含 index.js 的一级子文件夹才算模块；config-card.js 是它的配置卡片
$modules = @()
if (Test-Path -LiteralPath $modulesDir) {
  foreach ($dir in (Get-ChildItem -LiteralPath $modulesDir -Directory | Where-Object { $_.Name -notlike '.*' } | Sort-Object Name)) {
    if (-not (Test-Path -LiteralPath (Join-Path $dir.FullName 'index.js'))) { continue }
    $cardPath = Join-Path $dir.FullName 'config-card.js'
    $cardSource = $null
    if (Test-Path -LiteralPath $cardPath) { $cardSource = [System.IO.File]::ReadAllText($cardPath) }
    $modules += @{ name = $dir.Name; hasIndex = $true; card = $null; cardSource = $cardSource }
  }
}

$manifest = @{ ok = $true; scannedAt = (Get-Date -Format 'yyyy-MM-dd HH:mm'); modules = @($modules) }
$json = ConvertTo-Json -InputObject $manifest -Depth 4
[System.IO.File]::WriteAllText((Join-Path $builder 'manifest-data.js'), 'window.IMMORTAL_MANIFEST = ' + $json + ';', (New-Object System.Text.UTF8Encoding($false)))

Start-Process (Join-Path $builder 'config-builder.html')
