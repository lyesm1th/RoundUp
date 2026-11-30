# Windows PowerShell 5.1+: verify and optionally restore a RoundUp local backup.
[CmdletBinding()]
param([string]$BackupZip,[switch]$Restore,[string]$DataRoot=(Join-Path $env:LOCALAPPDATA 'RoundUp'))
$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem
if(!$BackupZip){
    Add-Type -AssemblyName System.Windows.Forms
    $dialog=New-Object System.Windows.Forms.OpenFileDialog
    $dialog.Title='Select a RoundUp local backup'
    $dialog.Filter='RoundUp local backup (local-*.zip)|local-*.zip|ZIP (*.zip)|*.zip'
    $initial=Join-Path $DataRoot 'backups\roundup'
    if(Test-Path -LiteralPath $initial){$dialog.InitialDirectory=$initial}
    if($dialog.ShowDialog() -ne [System.Windows.Forms.DialogResult]::OK){return}
    $BackupZip=$dialog.FileName
}
$allowed=@('projects','photos','imports')
function Safe-Path([string]$Name){
    if(!$Name -or $Name.Length -gt 1024 -or $Name.Contains('\') -or $Name.StartsWith('/')){throw "Invalid ZIP path"}
    $parts=$Name.Split('/')
    if($parts.Count -lt 2 -or $parts[0] -cnotin $allowed){throw "Unexpected backup directory: $Name"}
    foreach($part in $parts){
        if(!$part -or $part -eq '.' -or $part -eq '..' -or $part -match '[<>:"\\|?*\x00-\x1f]' -or $part.EndsWith('.') -or $part.EndsWith(' ') -or $part -match '^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\.|$)'){throw "Unsafe filename: $Name"}
    }
    return $Name
}
function Assert-Closed {
    if(Get-Process RoundUp,GeoZamir,GeoZamirCore,RoundUpLauncher -ErrorAction SilentlyContinue){throw 'Close RoundUp, GeoZamir and the launcher before restoring.'}
}
$root=[IO.Path]::GetFullPath($DataRoot)
$stage=$null
$committed=$false
$rollbackFailed=$false
$files=0
try{
    if($Restore){
        Assert-Closed
        if(!(Test-Path -LiteralPath $root -PathType Container)){throw 'RoundUp data directory is missing. Install RoundUp first.'}
        $stage=Join-Path $root ('recovery-stage-'+[Guid]::NewGuid().ToString('N'))
        New-Item -ItemType Directory -Path $stage | Out-Null
        foreach($d in $allowed){New-Item -ItemType Directory -Path (Join-Path $stage $d)|Out-Null}
    }
    $zip=[IO.Compression.ZipFile]::OpenRead([IO.Path]::GetFullPath($BackupZip))
    try{
        $entries=@{}
        foreach($entry in $zip.Entries){
            if($entries.ContainsKey($entry.FullName)){throw 'Duplicate ZIP entry'}
            $entries[$entry.FullName]=$entry
        }
        if(!$entries.ContainsKey('manifest.json') -or $entries['manifest.json'].FullName -cne 'manifest.json' -or $entries['manifest.json'].Length -gt 64MB){throw 'Invalid backup manifest'}
        $reader=New-Object IO.StreamReader($entries['manifest.json'].Open())
        try{$manifest=$reader.ReadToEnd()|ConvertFrom-Json}finally{$reader.Dispose()}
        if($manifest.format -ne 'roundup-local-v1' -or $null -eq $manifest.files){throw 'Unsupported local backup format'}
        $seen=@{}
        foreach($item in @($manifest.files)){
            $name=Safe-Path ([string]$item.path)
            if($seen.ContainsKey($name) -or !$entries.ContainsKey($name)){throw "Missing or duplicate file: $name"}
            $seen[$name]=$true
            $entry=$entries[$name]
            if($entry.FullName -cne $name -or $entry.Length -ne [long]$item.size -or [string]$item.sha256 -notmatch '^[0-9a-fA-F]{64}$'){throw "Invalid metadata: $name"}
            if($Restore){
                $dest=[IO.Path]::GetFullPath((Join-Path $stage ($name.Replace('/','\'))))
                if(!$dest.StartsWith($stage+'\',[StringComparison]::OrdinalIgnoreCase)){throw 'Unsafe extraction destination'}
                [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($dest))|Out-Null
                [IO.Compression.ZipFileExtensions]::ExtractToFile($entry,$dest,$false)
                $actual=(Get-FileHash -LiteralPath $dest -Algorithm SHA256).Hash
            }else{
                $stream=$entry.Open()
                try{$actual=(Get-FileHash -InputStream $stream -Algorithm SHA256).Hash}finally{$stream.Dispose()}
            }
            if($actual -ne [string]$item.sha256){throw "SHA-256 mismatch: $name"}
            $files++
        }
        if($entries.Count -ne ($files+1)){throw 'Unexpected entries outside the manifest'}
    }finally{$zip.Dispose()}
    Write-Host "VERIFIED: $files files, SHA-256 matches." -ForegroundColor Green
    if(!$Restore){return}
    Write-Host "Restore projects/photos/imports into $root. Existing folders will be moved to a separate recovery backup. App/settings will not be changed."
    if((Read-Host 'Type RESTORE to continue') -cne 'RESTORE'){Write-Host 'Cancelled; no data changed.';return}
    Assert-Closed
    foreach($d in $allowed){
        $existing=Join-Path $root $d
        if(Test-Path -LiteralPath $existing){
            $item=Get-Item -LiteralPath $existing -Force
            if(!$item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)){throw "Unsafe existing directory: $existing"}
        }
    }
    $previous=Join-Path $root ('backups\recovery-before-'+(Get-Date -Format 'yyyyMMdd-HHmmss')+'-'+[Guid]::NewGuid().ToString('N').Substring(0,6))
    [IO.Directory]::CreateDirectory($previous)|Out-Null
    $moved=New-Object 'System.Collections.Generic.List[string]'
    $installed=New-Object 'System.Collections.Generic.List[string]'
    try{
        foreach($d in $allowed){
            $target=Join-Path $root $d
            if(Test-Path -LiteralPath $target){[IO.Directory]::Move($target,(Join-Path $previous $d));$moved.Add($d)}
            [IO.Directory]::Move((Join-Path $stage $d),$target)
            $installed.Add($d)
        }
        $committed=$true
    }catch{
        $original=$_
        try{
            foreach($d in $installed){[IO.Directory]::Move((Join-Path $root $d),(Join-Path $stage $d))}
            foreach($d in $moved){[IO.Directory]::Move((Join-Path $previous $d),(Join-Path $root $d))}
        }catch{$rollbackFailed=$true;Write-Warning "Automatic rollback incomplete. Do not delete $previous or $stage."}
        throw $original
    }
    Write-Host "RESTORED. Previous data: $previous" -ForegroundColor Green
}finally{
    if($stage -and !$rollbackFailed -and (Test-Path -LiteralPath $stage)){Remove-Item -LiteralPath $stage -Recurse -Force}
}
