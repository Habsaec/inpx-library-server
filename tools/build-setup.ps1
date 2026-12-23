$ErrorActionPreference = 'Stop'
Set-Location (Split-Path -Parent $PSScriptRoot)
$compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (!(Test-Path -LiteralPath $compiler)) { throw 'Requires .NET Framework 4.5+ on Windows' }
$node = if (Test-Path runtime\node.exe) { '.\runtime\node.exe' } else { 'node' }
& $node scripts/build-release.js --setup
if ($LASTEXITCODE) { throw 'Server archive build failed' }
$version = (Get-Content package.json -Raw | ConvertFrom-Json).version
$zip = "release\setup\inpx-library-server-$version.zip"
& $compiler /nologo /target:winexe /codepage:65001 /optimize+ /out:release\setup\Setup.exe "/resource:$zip,server.zip" /reference:System.IO.Compression.dll /reference:System.IO.Compression.FileSystem.dll tools\Setup.cs
if ($LASTEXITCODE) { throw 'Setup build failed' }
Get-Item release\setup\Setup.exe
