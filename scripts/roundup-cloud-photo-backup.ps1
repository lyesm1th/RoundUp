# Incremental, private R2 photo backup/restore through the existing authorized API.
# Windows PowerShell 5.1+. No secrets in arguments, logs, or backup files.
[CmdletBinding()]
param([string]$BackupRoot=(Join-Path $env:LOCALAPPDATA 'RoundUp\backups\roundup\r2'),[switch]$Restore)
$ErrorActionPreference='Stop'
[Net.ServicePointManager]::SecurityProtocol=[Net.SecurityProtocolType]::Tls12
$base='https://roundup-workspace-api.moriarty-soa.workers.dev'
$root=[IO.Path]::GetFullPath($BackupRoot)
function Assert-Guid([string]$Value){
    if($Value -notmatch '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'){throw 'Invalid identifier'}
}
function Save-Atomic([string]$Path,[byte[]]$Bytes){
    $tmp=$Path+'.'+[Guid]::NewGuid().ToString('N')+'.tmp'
    try{
        [IO.File]::WriteAllBytes($tmp,$Bytes)
        if(Test-Path -LiteralPath $Path){
            $old=$Path+'.'+[Guid]::NewGuid().ToString('N')+'.old'
            [IO.File]::Replace($tmp,$Path,$old)
            Remove-Item -LiteralPath $old -Force -ErrorAction SilentlyContinue
        }else{[IO.File]::Move($tmp,$Path)}
    }finally{if(Test-Path -LiteralPath $tmp){Remove-Item -LiteralPath $tmp -Force}}
}
function Call-Api([string]$Path,[string]$Method='GET',$Json=$null){
    $args=@{Uri=$base+$Path;Method=$Method;Headers=$script:auth;TimeoutSec=60;MaximumRedirection=0}
    if($null -ne $Json){$args.ContentType='application/json';$args.Body=($Json|ConvertTo-Json -Compress -Depth 10)}
    Invoke-RestMethod @args
}
function Check-PhotoFile([string]$Path,$Meta){
    if(!(Test-Path -LiteralPath $Path -PathType Leaf)){return $false}
    if([string]$Meta.sha256 -notmatch '^[0-9a-fA-F]{64}$' -or (Get-Item -LiteralPath $Path).Length -ne [long]$Meta.size){return $false}
    return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash -eq [string]$Meta.sha256
}
if($Restore){
    if(!(Test-Path -LiteralPath $root -PathType Container)){throw 'Photo backup directory not found'}
    Write-Host 'Restore only missing photos into existing D1 visits. Existing R2 keys will not be overwritten. The storage budget still applies.'
    if((Read-Host 'Type RESTORE PHOTOS to proceed') -cne 'RESTORE PHOTOS'){return}
}else{[IO.Directory]::CreateDirectory($root)|Out-Null}
$credential=Get-Credential -Message 'RoundUp director account (not GitHub or Windows credentials)'
if(!$credential){return}
$login=$null
try{
    $secret=$credential.GetNetworkCredential().Password
    try{
        $login=Invoke-RestMethod -Uri ($base+'/v1/login') -Method POST -ContentType 'application/json' -Body (@{login=$credential.UserName;password=$secret}|ConvertTo-Json -Compress) -TimeoutSec 30 -MaximumRedirection 0
    }finally{$secret=$null;$credential=$null}
    if([string]$login.apiToken -notmatch '^ru_[a-f0-9]{64}$'){throw 'Invalid session'}
    $script:auth=@{Authorization='Bearer '+$login.apiToken}
    if($login.user.role -ne 'admin'){throw 'Director access required'}
    $ok=0;$unchanged=0;$failures=0
    if(!$Restore){
        $after='0'
        do{
            $page=Call-Api ('/v1/backup?table=visits&after='+[Uri]::EscapeDataString($after))
            if($page.table -ne 'visits'){throw 'Invalid backup response'}
            foreach($visit in @($page.rows)){
                Assert-Guid $visit.id;Assert-Guid $visit.object_id
                $id=[string]$visit.id
                $dir=Join-Path $root $id
                try{
                    $list=(Call-Api "/v1/visits/$id/photos").photos
                    if(!@($list).Count){continue}
                    [IO.Directory]::CreateDirectory($dir)|Out-Null
                    foreach($photo in @($list)){
                        Assert-Guid $photo.id
                        $pid=[string]$photo.id
                        $path=Join-Path $dir "$pid.bin";$metaPath=Join-Path $dir "$pid.json"
                        if(Test-Path -LiteralPath $metaPath){
                            $meta=Get-Content -LiteralPath $metaPath -Raw|ConvertFrom-Json
                            if($meta.visitId -eq $id -and $meta.photoId -eq $pid -and $meta.size -eq $photo.size -and (Check-PhotoFile $path $meta)){$unchanged++;continue}
                        }
                        $data=Call-Api "/v1/visits/$id/photos/$pid"
                        if($data.id -ne $pid -or $data.mime -notin @('image/jpeg','image/png','image/webp')){throw 'Invalid photo response'}
                        $bytes=[Convert]::FromBase64String([string]$data.base64)
                        if($bytes.Length -ne [long]$photo.size -or $bytes.Length -gt 8MB -or !$bytes.Length){throw 'Photo size mismatch'}
                        Save-Atomic $path $bytes
                        $meta=@{visitId=$id;objectId=$visit.object_id;photoId=$pid;mime=$data.mime;size=$bytes.Length;sha256=(Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash.ToLowerInvariant()}
                        Save-Atomic $metaPath ([Text.Encoding]::UTF8.GetBytes(($meta|ConvertTo-Json -Compress)))
                        $ok++
                    }
                }catch{$failures++;Write-Warning "Visit $id could not be fully backed up. Retry later."}
                Start-Sleep -Milliseconds 150
            }
            $next=[string]$page.nextAfter
            if($next -and ($next -notmatch '^\d{1,15}$' -or [long]$next -le [long]$after)){throw 'Invalid pagination cursor'}
            $after=$next
        }while($after)
    }else{
        foreach($dir in Get-ChildItem -LiteralPath $root -Directory){
            $id=$dir.Name
            if($dir.Attributes -band [IO.FileAttributes]::ReparsePoint){continue}
            try{
                Assert-Guid $id
                $known=@{}
                foreach($p in @((Call-Api "/v1/visits/$id/photos").photos)){Assert-Guid $p.id;$known[[string]$p.id]=$p.size}
                foreach($file in Get-ChildItem -LiteralPath $dir.FullName -Filter '*.json' -File){
                    $meta=Get-Content -LiteralPath $file.FullName -Raw|ConvertFrom-Json
                    Assert-Guid $meta.photoId
                    if($meta.visitId -ne $id -or $file.BaseName -ne $meta.photoId -or $meta.mime -notin @('image/jpeg','image/png','image/webp')){throw 'Invalid metadata'}
                    $pid=[string]$meta.photoId;$path=Join-Path $dir.FullName "$pid.bin"
                    if(!(Check-PhotoFile $path $meta)){throw 'Local SHA-256 verification failed'}
                    if($known.ContainsKey($pid)){
                        if($known[$pid] -ne $meta.size){throw 'Existing cloud key differs in size; not overwritten'}
                        $unchanged++;continue
                    }
                    $null=Invoke-RestMethod -Uri ($base+"/v1/visits/$id/photos/$pid") -Method PUT -Headers $script:auth -ContentType $meta.mime -InFile $path -TimeoutSec 60 -MaximumRedirection 0
                    $ok++
                    Start-Sleep -Milliseconds 150
                }
            }catch{$failures++;Write-Warning "Visit $id could not be fully restored. Retry after checking D1 access and R2 budget."}
        }
    }
    Write-Host "Processed: $ok; already present and verified locally: $unchanged; incomplete visits: $failures"
    if($failures){throw 'Some visits are incomplete; rerun after resolving errors.'}
}finally{
    if($script:auth){try{$null=Call-Api '/v1/logout' 'POST'}catch{}}
    $script:auth=$null;$login=$null
}
