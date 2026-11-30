using System.Diagnostics;
using System.Net.Http;
using System.Security.Cryptography;

namespace RoundUp.Launcher;

// The running Windows EXE is locked. A verified copy of the new launcher waits
// for the old process, atomically swaps the installed EXE, then starts it.
internal static class LauncherSelfUpdate
{
    private const string Prefix = "launcher-stage-";
    private static readonly HttpClient Client = new() { Timeout = TimeSpan.FromMinutes(5) };
    static LauncherSelfUpdate() { Client.DefaultRequestHeaders.UserAgent.ParseAdd("RoundUpLauncher/2.0"); }
    private static Version Normalize(Version v) => new(v.Major,v.Minor,Math.Max(0,v.Build),Math.Max(0,v.Revision));
    internal static Version CurrentVersion => Normalize(typeof(LauncherSelfUpdate).Assembly.GetName().Version ?? new Version(0,0));
    internal static Version FileVersion(string path)
    {
        if(!File.Exists(path))return new Version(0,0,0,0);
        var v=FileVersionInfo.GetVersionInfo(path);
        return new Version(Math.Max(0,v.FileMajorPart),Math.Max(0,v.FileMinorPart),Math.Max(0,v.FileBuildPart),Math.Max(0,v.FilePrivatePart));
    }
    private static bool ParseVersion(string? value,out Version version)
    {
        if(Version.TryParse(value?.TrimStart('v','V'),out var parsed)&&parsed.Build>=0)
        {version=Normalize(parsed);return true;}
        version=new Version(0,0,0,0);return false;
    }
    private static bool ValidHash(string? hash) => hash is {Length:64} && hash.All(Uri.IsHexDigit);
    private static string Hash(string path){using var f=File.OpenRead(path);return Convert.ToHexString(SHA256.HashData(f));}
    private static string Stage(string id)
    {
        if(!Guid.TryParseExact(id,"N",out var parsed))throw new InvalidDataException("Некоректний ідентифікатор оновлення.");
        return Path.Combine(AppPaths.Updates,Prefix+parsed.ToString("N"));
    }
    internal static bool IsNeeded(ReleaseInfo release) =>
        ValidHash(release.LauncherSha256) && ParseVersion(release.LauncherVersion,out var online) && online>CurrentVersion;

    internal static async Task StageAndStartAsync(ReleaseInfo release,Action<string> status)
    {
        if(!IsNeeded(release))throw new InvalidOperationException("Оновлення лаунчера не потрібне.");
        var id=Guid.NewGuid().ToString("N");
        var stage=Stage(id);
        Directory.CreateDirectory(stage);
        var file=Path.Combine(stage,"RoundUpLauncher.exe");
        try
        {
            status("Завантажуємо новий лаунчер…");
            var url="https://github.com/"+ReleaseUpdater.ReleaseRepository+"/releases/download/"+release.Tag+"/"+ReleaseUpdater.LauncherAsset;
            using var timeout=new CancellationTokenSource(TimeSpan.FromMinutes(5));
            using(var request=new HttpRequestMessage(HttpMethod.Get,url))
            using(var response=await Client.SendAsync(request,HttpCompletionOption.ResponseHeadersRead,timeout.Token))
            {
                response.EnsureSuccessStatusCode();
                if(response.Content.Headers.ContentLength is > 350_000_000)throw new InvalidDataException("Лаунчер завеликий.");
                await using var stream=await response.Content.ReadAsStreamAsync(timeout.Token);
                await using var output=File.Create(file);
                var buffer=new byte[128*1024];long total=0;
                int n;while((n=await stream.ReadAsync(buffer.AsMemory(),timeout.Token))>0)
                {
                    total+=n;if(total>350_000_000)throw new InvalidDataException("Лаунчер завеликий.");
                    await output.WriteAsync(buffer.AsMemory(0,n),timeout.Token);
                }
            }
            status("Перевіряємо SHA-256 лаунчера…");
            if(!string.Equals(Hash(file),release.LauncherSha256,StringComparison.OrdinalIgnoreCase)||
               !ParseVersion(release.LauncherVersion,out var expected)||FileVersion(file)!=expected)
                throw new InvalidDataException("Цілісність або версія лаунчера не збігається.");
            using var parent=Process.GetCurrentProcess();
            var start=new ProcessStartInfo(file){UseShellExecute=false,WorkingDirectory=stage};
            foreach(var arg in new[]{"--apply-launcher-update",id,parent.Id.ToString(),parent.StartTime.ToUniversalTime().Ticks.ToString(),release.LauncherSha256!,expected.ToString()})
                start.ArgumentList.Add(arg);
            using var worker=Process.Start(start)??throw new IOException("Не вдалося запустити оновлення лаунчера.");
            status("Перезапускаємо лаунчер…");
        }
        catch{try{Directory.Delete(stage,true);}catch{}throw;}
    }

    internal static void Apply(string[] args)
    {
        string? backup=null;string? tmp=null;bool replaced=false;Process? child=null;
        try
        {
            if(args.Length!=6||!int.TryParse(args[2],out var pid)||pid<=0||
               !long.TryParse(args[3],out var ticks)||!ValidHash(args[4])||!ParseVersion(args[5],out var expected))
                throw new InvalidDataException("Некоректний запит оновлення.");
            var stage=Stage(args[1]);
            var source=Path.Combine(stage,"RoundUpLauncher.exe");
            if(!string.Equals(Path.GetFullPath(Environment.ProcessPath??""),source,StringComparison.OrdinalIgnoreCase)||
               !string.Equals(Hash(source),args[4],StringComparison.OrdinalIgnoreCase)||FileVersion(source)!=expected)
                throw new InvalidDataException("Не підтверджено пакет лаунчера.");
            try
            {
                using var parent=Process.GetProcessById(pid);
                if(parent.StartTime.ToUniversalTime().Ticks!=ticks||!parent.WaitForExit(45_000))
                    throw new IOException("Попередній лаунчер ще працює.");
            }
            catch(ArgumentException){/* The parent already exited. */}
            using var guard=new FileStream(Path.Combine(AppPaths.Updates,"launcher-swap.lock"),FileMode.OpenOrCreate,FileAccess.ReadWrite,FileShare.None);
            var target=AppPaths.LauncherExe;
            if(File.Exists(target)&&FileVersion(target)>expected)
            {
                using var newer=Process.Start(new ProcessStartInfo(target){UseShellExecute=false,WorkingDirectory=AppPaths.Root});
                return;
            }
            tmp=target+"."+args[1]+".tmp";
            File.Copy(source,tmp,false);
            if(!string.Equals(Hash(tmp),args[4],StringComparison.OrdinalIgnoreCase))throw new InvalidDataException("Копія пошкоджена.");
            if(File.Exists(target))
            {
                backup=Path.Combine(AppPaths.AppBackups,"launcher-"+args[1]+".exe");
                File.Replace(tmp,target,backup,true);
            }
            else File.Move(tmp,target);
            replaced=true;
            var start=new ProcessStartInfo(target){UseShellExecute=false,WorkingDirectory=AppPaths.Root};
            start.ArgumentList.Add("--launcher-restarted");start.ArgumentList.Add(args[1]);
            start.ArgumentList.Add("--skip-launcher-update");
            child=Process.Start(start)??throw new IOException("Новий лаунчер не запустився.");
            var ack=Path.Combine(stage,"started.ok");
            var end=DateTime.UtcNow.AddSeconds(40);
            while(DateTime.UtcNow<end&&!File.Exists(ack)&&!child.HasExited)Thread.Sleep(250);
            if(!File.Exists(ack))throw new IOException("Новий лаунчер не підтвердив запуск.");
            LauncherLog.Write("launcher-self-update-success: "+expected);
            // Keep only the immediately previous launcher; never touch program/data backups.
            foreach(var old in Directory.GetFiles(AppPaths.AppBackups,"launcher-*.exe"))
                if(old!=backup)try{File.Delete(old);}catch{}
        }
        catch(Exception error)
        {
            LauncherLog.Write("launcher-self-update-failed: "+error);
            try
            {
                if(child is not null&&!child.HasExited){child.Kill();child.WaitForExit(5000);}
                if(replaced&&backup is not null&&File.Exists(backup))
                    File.Replace(backup,AppPaths.LauncherExe,AppPaths.LauncherExe+".failed-"+Guid.NewGuid().ToString("N"),true);
                // A failed first install has no old EXE to restore; the verified new file is retained.
                if(File.Exists(AppPaths.LauncherExe))
                {
                    var restart=new ProcessStartInfo(AppPaths.LauncherExe){UseShellExecute=false,WorkingDirectory=AppPaths.Root};
                    restart.ArgumentList.Add("--skip-launcher-update");
                    using var previous=Process.Start(restart);
                }
            }
            catch(Exception rollback){LauncherLog.Write("launcher-rollback-failed: "+rollback);}
        }
        finally{child?.Dispose();if(tmp is not null)try{File.Delete(tmp);}catch{}}
    }
    internal static void Acknowledge(string[] args)
    {
        if(args.Length>=2&&args[0]=="--launcher-restarted")
        {
            try{File.WriteAllText(Path.Combine(Stage(args[1]),"started.ok"),CurrentVersion.ToString());}
            catch(Exception e){LauncherLog.Write("launcher-ack-failed: "+e.Message);}
        }
    }
    internal static void Cleanup()
    {
        try{foreach(var dir in Directory.GetDirectories(AppPaths.Updates,Prefix+"*"))
            if(Directory.GetCreationTimeUtc(dir)<DateTime.UtcNow.AddDays(-2))try{Directory.Delete(dir,true);}catch{}}
        catch{}
    }
}
