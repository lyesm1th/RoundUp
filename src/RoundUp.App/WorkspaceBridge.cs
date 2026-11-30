using System.Net;
using System.Net.Http.Headers;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Microsoft.Web.WebView2.Core;

namespace RoundUp.App;

/// <summary>
/// Native bridge for the optional Cloudflare workspace. No request to the
/// original GeoZamir backend is intercepted or forwarded through a proxy.
/// Cloud API tokens stay in the Windows user DPAPI store, never in WebView JS.
/// </summary>
internal sealed class WorkspaceBridge
{
    private static readonly Uri ApiBase = new("https://roundup-workspace-api.moriarty-soa.workers.dev");
    private static readonly HttpClient Client = new() { Timeout = TimeSpan.FromSeconds(18) };
    private static readonly byte[] Entropy = Encoding.UTF8.GetBytes("RoundUp.Workspace.UserToken.v1");
    private readonly CoreWebView2 _web;
    private readonly Action<string> _log;
    private readonly string _tokenFile;
    private static string? _token;
    private static bool _sessionInitialized;
    private static bool _localOnly;
    private static string? _actorId;
    private static readonly object QueueLock = new();
    private static readonly byte[] PhotoEntropy = Encoding.UTF8.GetBytes("RoundUp.Workspace.PhotoCache.v1");
    private static readonly Dictionary<string,DateTime> PhotoGrants = new();
    private static System.Windows.Forms.NotifyIcon? _notificationIcon;
    private static readonly object PhotoLock = new();

    private static readonly byte[] QueueEntropy = Encoding.UTF8.GetBytes("RoundUp.Workspace.ImportQueue.v1");

    internal static bool HasStartupSession => _sessionInitialized;
    internal static void SetStartupSession(string? token)
    {
        _token = IsToken(token) ? token : null;
        _localOnly = _token is null;
        _sessionInitialized = true;
    }

    internal static void CaptureLauncherSession()
    {
        var token = Environment.GetEnvironmentVariable("ROUNDUP_SESSION_TOKEN");
        var local = Environment.GetEnvironmentVariable("ROUNDUP_LOCAL_ONLY") == "1";
        Environment.SetEnvironmentVariable("ROUNDUP_SESSION_TOKEN", null);
        Environment.SetEnvironmentVariable("ROUNDUP_LOCAL_ONLY", null);
        if (IsToken(token) || local)
        {
            _token = IsToken(token) ? token : null;
            _localOnly = local;
            _sessionInitialized = true;
        }
    }

    internal WorkspaceBridge(CoreWebView2 web, string dataDirectory, Action<string> log)
    {
        _web = web;
        _log = log;
        string settings = Path.Combine(dataDirectory, "settings");
        Directory.CreateDirectory(settings);
        _tokenFile = Path.Combine(settings, "workspace-token.dat");
        if (!_sessionInitialized) { _token = ReadToken(); _sessionInitialized = true; }
    }

    private string? ReadToken()
    {
        try
        {
            if (!File.Exists(_tokenFile)) return null;
            var ciphertext = File.ReadAllBytes(_tokenFile);
            var plain = ProtectedData.Unprotect(ciphertext, Entropy, DataProtectionScope.CurrentUser);
            var token = Encoding.UTF8.GetString(plain);
            return IsToken(token) ? token : null;
        }
        catch (Exception e)
        {
            _log("RoundUp Workspace: credential cannot be decrypted for this Windows user: " + e.GetType().Name);
            return null;
        }
    }

    private static bool IsToken(string? token) =>
        token is { Length: 67 } && token.StartsWith("ru_", StringComparison.Ordinal) &&
        token.Skip(3).All(c => c is >= '0' and <= '9' or >= 'a' and <= 'f');

    private void SaveToken(string token, bool remember = true)
    {
        if (!IsToken(token)) throw new WorkspaceError(400, "Некоректний ключ доступу.");
        if (!remember)
        {
            if (File.Exists(_tokenFile)) File.Delete(_tokenFile);
            _token = token; _localOnly = false; return;
        }
        var ciphertext = ProtectedData.Protect(
            Encoding.UTF8.GetBytes(token), Entropy, DataProtectionScope.CurrentUser);
        var tmp = _tokenFile + "." + Guid.NewGuid().ToString("N") + ".tmp";
        File.WriteAllBytes(tmp, ciphertext);
        File.Move(tmp, _tokenFile, overwrite: true);
        _token = token; _localOnly = false;
    }

    private static string GetString(JsonElement root, string key)
    {
        return root.TryGetProperty(key, out var value) && value.ValueKind == JsonValueKind.String
            ? value.GetString() ?? "" : "";
    }

    internal async void OnMessage(object? sender, CoreWebView2WebMessageReceivedEventArgs e)
    {
        string id = "";
        try
        {
            using var document = JsonDocument.Parse(e.WebMessageAsJson);
            var root = document.RootElement;
            if (root.ValueKind != JsonValueKind.Object || GetString(root, "channel") != "roundup-workspace") return;
            id = GetString(root, "requestId");
            if (id.Length > 80) return;
            var result = await DispatchAsync(root);
            _web.PostWebMessageAsJson(JsonSerializer.Serialize(new { channel = "roundup-workspace-result", requestId = id, ok = true, data = result }));
        }
        catch (Exception error)
        {
            int status = error is WorkspaceError webError ? webError.Status : 500;
            string message = error is WorkspaceError ? error.Message : "Не вдалося виконати запит спільної бази";
            _log("RoundUp Workspace request error: " + status + " " + error.GetType().Name);
            try
            {
                _web.PostWebMessageAsJson(JsonSerializer.Serialize(new
                {
                    channel = "roundup-workspace-result", requestId = id, ok = false,
                    error = message, status
                }));
            }
            catch (InvalidOperationException) { /* the window closed during the request */ }
        }
    }

    private async Task<object> DispatchAsync(JsonElement root)
    {
        var action = GetString(root, "action");
        switch (action)
        {
            case "status":
                if (_token is null) return new { signedIn = false, localOnly = _localOnly, url = ApiBase.ToString() };
                try
                {
                    var me = await ApiAsync("GET", "/v1/me", null, _token, null);
                    _actorId = me.GetProperty("user").GetProperty("id").GetString();
                    return new { signedIn = true, user = me.GetProperty("user"), url = ApiBase.ToString() };
                }
                catch (WorkspaceError authError) when (authError.Status is 401 or 403)
                {
                    _actorId = null;
                    return new { signedIn = false, expired = true, url = ApiBase.ToString() };
                }

            case "login":
                {
                    var candidate = GetString(root, "token");
                    if (IsToken(candidate))
                    {
                        var me = await ApiAsync("GET", "/v1/me", null, candidate, null);
                        RoundUp.Launcher.StartupAuth.ForgetCredentials();
                        SaveToken(candidate);
                        _actorId = me.GetProperty("user").GetProperty("id").GetString();
                        return new { signedIn = true, user = me.GetProperty("user") };
                    }
                    var credentials = JsonSerializer.SerializeToElement(new { login = GetString(root, "login"), password = GetString(root, "password") });
                    var result = await ApiAsync("POST", "/v1/login", credentials, null, null);
                    var remember = root.TryGetProperty("remember", out var opt) && opt.ValueKind == JsonValueKind.True;
                    RoundUp.Launcher.StartupAuth.SaveCredentials(GetString(root,"login").Trim(),GetString(root,"password"),remember);
                    SaveToken(result.GetProperty("apiToken").GetString() ?? "", remember);
                    _actorId = result.GetProperty("user").GetProperty("id").GetString();
                    return new { signedIn = true, user = result.GetProperty("user") };
                }

            case "setup":
                {
                    var secret = GetString(root, "setupSecret");
                    var displayName = GetString(root, "displayName");
                    if (secret.Length < 32) throw new WorkspaceError(400, "Потрібен секрет початкового налаштування.");
                    var body = JsonSerializer.SerializeToElement(new { displayName, login = GetString(root, "login"), password = GetString(root, "password") });
                    var result = await ApiAsync("POST", "/v1/setup", body, null, secret);
                    var token = result.GetProperty("apiToken").GetString();
                    if (token is null) throw new WorkspaceError(503, "Сервер не повернув ключ керівника.");
                    RoundUp.Launcher.StartupAuth.ForgetCredentials();
                    SaveToken(token);
                    _actorId = result.GetProperty("userId").GetString();
                    // Do not post raw admin token to WebView or write it to logs.
                    return new { signedIn = true, user = new { id = result.GetProperty("userId").GetString(), display_name = displayName, role = "admin" } };
                }

            case "copyToken":
                if (_token is null) throw new WorkspaceError(401, "Спочатку увійдіть.");
                System.Windows.Forms.Clipboard.SetText(_token);
                return new { copied = true };

            case "logout":
                if (_token is not null)
                {
                    try { await ApiAsync("POST", "/v1/logout", null, _token, null); }
                    catch (WorkspaceError) { /* local logout is still available offline */ }
                }
                try { if (File.Exists(_tokenFile)) File.Delete(_tokenFile); RoundUp.Launcher.StartupAuth.ForgetCredentials(); }
                catch (IOException) { throw new WorkspaceError(500, "Не вдалося видалити локальний ключ."); }
                catch (UnauthorizedAccessException) { throw new WorkspaceError(500, "Немає доступу до локального ключа."); }
                _token = null; _actorId = null; _localOnly = false;
                lock (PhotoLock) PhotoGrants.Clear();
                return new { signedIn = false };

            case "inboxRead":
            case "inboxWrite":
            case "inboxAlert":
            {
                if (_token is null || !Guid.TryParseExact(_actorId,"D",out var accountId))
                    throw new WorkspaceError(401,"Спочатку увійдіть.");
                var directory = Path.Combine(Path.GetDirectoryName(_tokenFile)!, "inbox", accountId.ToString("D"));
                Directory.CreateDirectory(directory);
                var file = Path.Combine(directory,"read.dat");
                if (action=="inboxRead")
                {
                    try { if(File.Exists(file)){using var d=JsonDocument.Parse(ProtectedData.Unprotect(File.ReadAllBytes(file),PhotoEntropy,DataProtectionScope.CurrentUser));return d.RootElement.Clone();} }catch{}
                    return new { seen = Array.Empty<string>() };
                }
                if(action=="inboxWrite")
                {
                    if(!root.TryGetProperty("seen",out var seen)||seen.ValueKind!=JsonValueKind.Array||seen.GetArrayLength()>2000)
                        throw new WorkspaceError(400,"Некоректний стан сповіщень.");
                    var bytes=JsonSerializer.SerializeToUtf8Bytes(new{seen});
                    if(bytes.Length>256*1024)throw new WorkspaceError(400,"Забагато сповіщень.");
                    var temp=file+"."+Guid.NewGuid().ToString("N")+".tmp";
                    try{File.WriteAllBytes(temp,ProtectedData.Protect(bytes,PhotoEntropy,DataProtectionScope.CurrentUser));File.Move(temp,file,true);}
                    finally{if(File.Exists(temp))File.Delete(temp);}
                    return new {ok=true};
                }
                if(_notificationIcon is null)
                    _notificationIcon=new System.Windows.Forms.NotifyIcon{Icon=System.Drawing.SystemIcons.Information,Text="RoundUp",Visible=true};
                _notificationIcon.ShowBalloonTip(5000,"RoundUp","Нові повідомлення або нагадування. Відкрийте дзвіночок у RoundUp.",System.Windows.Forms.ToolTipIcon.Info);
                return new {ok=true};
            }

            case "queuePut":
            case "queueRead":
            case "queueAck":
                return ImportQueue(action, root);

            case "photoUpload":
            {
                if (_token is null || _actorId is null || GetString(root,"actorId") != _actorId)
                    throw new WorkspaceError(401,"Потрібна сесія власника.");
                if(!Guid.TryParseExact(GetString(root,"visitId"),"D",out var v) ||
                   !Guid.TryParseExact(GetString(root,"photoId"),"D",out var ph))
                    throw new WorkspaceError(400,"Некоректний ідентифікатор фото.");
                var encoded=GetString(root,"base64");
                if(encoded.Length>1_500_000)throw new WorkspaceError(413,"Стиснене фото завелике.");
                byte[] bytes;
                try{bytes=Convert.FromBase64String(encoded);}catch(FormatException){throw new WorkspaceError(400,"Некоректне фото.");}
                if(bytes.Length==0||bytes.Length>1024*1024)throw new WorkspaceError(413,"Фото більше 1 МБ.");
                var session=_token;var actor=_actorId;
                using var req=new HttpRequestMessage(HttpMethod.Put,new Uri(ApiBase,$"/v1/visits/{v:D}/photos/{ph:D}"));
                req.Headers.Authorization=new AuthenticationHeaderValue("Bearer",session);
                req.Content=new ByteArrayContent(bytes);
                req.Content.Headers.ContentType=new MediaTypeHeaderValue("image/jpeg");
                using var res=await Client.SendAsync(req);
                var text=await res.Content.ReadAsStringAsync();
                using var parsed=JsonDocument.Parse(text);
                if(!res.IsSuccessStatusCode)throw new WorkspaceError((int)res.StatusCode,GetString(parsed.RootElement,"error"));
                if(_actorId!=actor||_token!=session)throw new WorkspaceError(401,"Сесію змінено.");
                var manifest=Path.Combine(PhotoRoot,actor,v.ToString("D"),"manifest.dat");
                try{File.Delete(manifest);}catch{}
                return parsed.RootElement.Clone();
            }
            case "backupStatus":
                return RoundUpBackups.Status(Path.GetDirectoryName(Path.GetDirectoryName(_tokenFile)!)!);
            case "backupStart":
            {
                if(_token is null||_actorId is null)throw new WorkspaceError(401,"Спочатку увійдіть.");
                var session=_token;var actor=_actorId;
                var me=await ApiAsync("GET","/v1/me",null,session,null);
                if(GetString(me.GetProperty("user"),"role")!="admin")throw new WorkspaceError(403,"Потрібні права керівника.");
                if(_actorId!=actor||_token!=session)throw new WorkspaceError(401,"Сесію змінено.");
                var force=root.TryGetProperty("force",out var f)&&f.ValueKind==JsonValueKind.True;
                var dataRoot=Path.GetDirectoryName(Path.GetDirectoryName(_tokenFile)!)!;
                RoundUpBackups.StartLocal(dataRoot,force,_log);
                RoundUpBackups.StartCloud(dataRoot,actor,force,async path=>{
                    if(_actorId!=actor||_token!=session)throw new InvalidOperationException("Сесію змінено.");
                    return await ApiAsync("GET",path,null,session,null);
                },_log);
                return RoundUpBackups.Status(dataRoot);
            }
            case "backupOpen":
            {
                var dir=RoundUpBackups.Root(Path.GetDirectoryName(Path.GetDirectoryName(_tokenFile)!)!);
                Directory.CreateDirectory(dir);
                System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo(dir){UseShellExecute=true});
                return new {ok=true};
            }
            case "exportReport":
            {
                if(_token is null||_actorId is null)throw new WorkspaceError(401,"Спочатку увійдіть.");
                if(!root.TryGetProperty("rows",out var rows)||rows.ValueKind!=JsonValueKind.Array||rows.GetArrayLength()>10000)
                    throw new WorkspaceError(400,"Некоректний звіт.");
                using var dialog=new System.Windows.Forms.SaveFileDialog{Filter="Excel (*.xlsx)|*.xlsx",FileName="RoundUp-report.xlsx",AddExtension=true,OverwritePrompt=true};
                if(dialog.ShowDialog()!=System.Windows.Forms.DialogResult.OK)return new {saved=false};
                RoundUpBackups.WriteExcel(dialog.FileName,rows);
                return new {saved=true};
            }
            case "api":
            {
                if (_token is null) throw new WorkspaceError(401, "Спочатку увійдіть у спільне середовище.");
                var method = GetString(root, "method").ToUpperInvariant();
                var path = GetString(root, "path");
                if (method is not ("GET" or "POST" or "PUT" or "PATCH"))
                    throw new WorkspaceError(400, "Недозволений метод.");
                if (!path.StartsWith("/v1/", StringComparison.Ordinal) ||
                    path.Contains("://", StringComparison.Ordinal) || path.Contains('\\') ||
                    path.StartsWith("//", StringComparison.Ordinal) ||
                    path.StartsWith("/v1/setup", StringComparison.Ordinal) || path.StartsWith("/v1/login", StringComparison.Ordinal))
                    throw new WorkspaceError(400, "Недозволений шлях API.");
                JsonElement? payload = root.TryGetProperty("body", out var bodyElement) ? bodyElement : null;
                var session = _token;
                var actor = _actorId;
                if (method == "GET" && TryPhotoPath(path, out var visitId, out var photoId))
                {
                    bool force = root.TryGetProperty("force", out var fresh) && fresh.ValueKind == JsonValueKind.True;
                    return await CachedPhotoAsync(path, visitId, photoId, session, actor, force);
                }
                var result = await ApiAsync(method, path, payload, session, null);
                if ((method=="POST" && path=="/v1/me/password") || (method=="PATCH" && path=="/v1/me"))
                    RoundUp.Launcher.StartupAuth.ForgetCredentials();
                if (method == "GET" && actor is not null && _actorId == actor && _token == session &&
                    System.Text.RegularExpressions.Regex.IsMatch(path, @"^/v1/objects/[0-9a-fA-F-]{36}/visits$") &&
                    result.TryGetProperty("visits", out var visits) && visits.ValueKind == JsonValueKind.Array)
                {
                    lock (PhotoLock)
                    {
                        foreach (var entry in visits.EnumerateArray())
                        {
                            var visit = entry.GetProperty("id").GetString();
                            if (Guid.TryParseExact(visit,"D",out var parsed))
                                PhotoGrants[actor+"/"+parsed.ToString("D")] = DateTime.UtcNow.AddMinutes(10);
                        }
                        foreach(var expired in PhotoGrants.Where(x=>x.Value<DateTime.UtcNow).Select(x=>x.Key).ToArray()) PhotoGrants.Remove(expired);
                    }
                }
                return result;
            }

            default:
                throw new WorkspaceError(400, "Невідома команда спільного середовища.");
        }
    }


    // Queue files survive app restarts and local core port changes. Never include passwords or tokens.
    private object ImportQueue(string action, JsonElement root)
    {
        var actor = GetString(root, "actorId");
        if (_token is null || _actorId != actor || !Guid.TryParseExact(actor, "D", out var actorGuid))
            throw new WorkspaceError(401, "Потрібна підтверджена сесія власника черги.");
        var directory = Path.Combine(Path.GetDirectoryName(_tokenFile)!, "import-queue", actorGuid.ToString("D"));
        static string ItemId(JsonElement item)
        {
            if (!item.TryGetProperty("id", out var value) || value.ValueKind != JsonValueKind.String ||
                !Guid.TryParseExact(value.GetString(), "D", out var id))
                throw new WorkspaceError(400, "Некоректний запис черги.");
            return id.ToString("D");
        }
        lock (QueueLock)
        {
            Directory.CreateDirectory(directory);
            if (action == "queuePut")
            {
                if (!root.TryGetProperty("items", out var items) || items.ValueKind != JsonValueKind.Array || items.GetArrayLength() > 50)
                    throw new WorkspaceError(400, "Некоректний пакет черги.");
                foreach (var item in items.EnumerateArray())
                {
                    var id = ItemId(item);
                    var file = Path.Combine(directory, id + ".dat");
                    if (File.Exists(file)) continue;
                    var bytes = Encoding.UTF8.GetBytes(item.GetRawText());
                    if (bytes.Length > 24 * 1024) throw new WorkspaceError(400, "Запис черги завеликий.");
                    var ciphertext = ProtectedData.Protect(bytes, QueueEntropy, DataProtectionScope.CurrentUser);
                    var tmp = file + "." + Guid.NewGuid().ToString("N") + ".tmp";
                    try { File.WriteAllBytes(tmp,ciphertext); File.Move(tmp,file); }
                    finally { if (File.Exists(tmp)) File.Delete(tmp); }
                }
            }
            if (action == "queueAck")
            {
                var id = ItemId(root);
                var file = Path.Combine(directory, id + ".dat");
                if (File.Exists(file)) File.Delete(file);
            }
            var paths = Directory.GetFiles(directory,"*.dat").OrderBy(p => p,StringComparer.Ordinal).ToArray();
            if (action != "queueRead") return new { count = paths.Length };
            var after = GetString(root,"after");
            var selected = paths.Where(p => string.CompareOrdinal(Path.GetFileNameWithoutExtension(p),after)>0).Take(51).ToArray();
            var results = new List<JsonElement>();
            foreach (var file in selected.Take(50))
            {
                try
                {
                    var plaintext = ProtectedData.Unprotect(File.ReadAllBytes(file),QueueEntropy,DataProtectionScope.CurrentUser);
                    try { using var doc=JsonDocument.Parse(plaintext); results.Add(doc.RootElement.Clone()); }
                    finally { CryptographicOperations.ZeroMemory(plaintext); }
                }
                catch { throw new WorkspaceError(500, "Пошкоджено локальний запис черги. Оригінальні архіви залишилися на диску."); }
            }
            return new { items=results, count=paths.Length, nextAfter=selected.Length>50?Path.GetFileNameWithoutExtension(selected[49]):null };
        }
    }


    private static bool TryPhotoPath(string path, out string visit, out string? photo)
    {
        visit="";photo=null;
        var parts=path.Split('/');
        if(parts.Length is not (5 or 6)||parts[0]!=""||parts[1]!="v1"||parts[2]!="visits"||parts[4]!="photos"||
           !Guid.TryParseExact(parts[3],"D",out var visitGuid))return false;
        visit=visitGuid.ToString("D");
        if(parts.Length==6){if(!Guid.TryParseExact(parts[5],"D",out var photoGuid))return false;photo=photoGuid.ToString("D");}
        return true;
    }
    private string PhotoRoot => Path.Combine(Path.GetDirectoryName(_tokenFile)!, "photo-cache-v1");

    private async Task<JsonElement> CachedPhotoAsync(string path,string visit,string? photo,string token,string? actor,bool force)
    {
        if(!Guid.TryParseExact(actor,"D",out var actorGuid))return await ApiAsync("GET",path,null,token,null);
        string key=actor+"/"+visit;
        bool granted;
        lock(PhotoLock) granted=PhotoGrants.TryGetValue(key,out var until)&&until>DateTime.UtcNow;
        var directory=Path.Combine(PhotoRoot,actorGuid.ToString("D"),visit);
        var file=Path.Combine(directory,(photo??"manifest")+".dat");
        if(granted&&!force)
        {
            try
            {
                if(File.Exists(file)&&new FileInfo(file).Length<=12L*1024*1024)
                {
                    // Photo objects are immutable; only the list can change. Empty lists expire faster.
                    var plain=ProtectedData.Unprotect(File.ReadAllBytes(file),PhotoEntropy,DataProtectionScope.CurrentUser);
                    try
                    {
                        using var doc=JsonDocument.Parse(plain);
                        var value=doc.RootElement;
                        var stored=value.GetProperty("stored").GetDateTime();
                        var data=value.GetProperty("data");
                        var lifetime=photo is not null?TimeSpan.MaxValue:
                            TimeSpan.FromMinutes(data.GetProperty("photos").GetArrayLength()==0?1:5);
                        if(DateTime.UtcNow-stored<lifetime&&_token==token&&_actorId==actor)
                        {
                            try{File.SetLastAccessTimeUtc(file,DateTime.UtcNow);}catch{}
                            return data.Clone();
                        }
                    }
                    finally{CryptographicOperations.ZeroMemory(plain);}
                }
            }
            catch{ /* Corrupt/evicted cache is never a substitute for the server. */ }
        }
        var result=await ApiAsync("GET",path,null,token,null);
        if(_token!=token||_actorId!=actor)throw new WorkspaceError(401,"Сесія змінилася.");
        try
        {
            Directory.CreateDirectory(directory);
            var bytes=JsonSerializer.SerializeToUtf8Bytes(new{stored=DateTime.UtcNow,data=result});
            try
            {
                if(bytes.Length<=12*1024*1024)
                {
                    var encrypted=ProtectedData.Protect(bytes,PhotoEntropy,DataProtectionScope.CurrentUser);
                    var temp=file+"."+Guid.NewGuid().ToString("N")+".tmp";
                    try{File.WriteAllBytes(temp,encrypted);File.Move(temp,file,true);}
                    finally{if(File.Exists(temp))File.Delete(temp);}
                }
            }finally{CryptographicOperations.ZeroMemory(bytes);}

        }catch{ /* Full disk or cache failure does not prevent viewing authorized photos. */ }
        return result;
    }
    private static async Task<JsonElement> ApiAsync(
        string method, string path, JsonElement? body, string? token, string? setupSecret)
    {
        using var request = new HttpRequestMessage(new HttpMethod(method), new Uri(ApiBase, path));
        if (token is not null) request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
        if (setupSecret is not null) request.Headers.TryAddWithoutValidation("X-RoundUp-Setup-Secret", setupSecret);
        if (body.HasValue)
            request.Content = new StringContent(body.Value.GetRawText(), Encoding.UTF8, "application/json");
        try
        {
            using var response = await Client.SendAsync(request);
            var text = await response.Content.ReadAsStringAsync();
            JsonElement data;
            try
            {
                using var document = JsonDocument.Parse(text);
                data = document.RootElement.Clone();
            }
            catch (JsonException) { throw new WorkspaceError((int)response.StatusCode, "Сервер повернув некоректну відповідь."); }
            if (!response.IsSuccessStatusCode)
            {
                var error = data.ValueKind == JsonValueKind.Object &&
                    data.TryGetProperty("error", out var detail) && detail.ValueKind == JsonValueKind.String
                    ? detail.GetString() : null;
                throw new WorkspaceError((int)response.StatusCode, error ?? "Помилка сервера RoundUp.");
            }
            return data;
        }
        catch (HttpRequestException)
        {
            throw new WorkspaceError(0, "Немає з'єднання зі спільною базою. Локальний RoundUp продовжує працювати.");
        }
        catch (TaskCanceledException)
        {
            throw new WorkspaceError(0, "Сервер RoundUp не відповідає. Повторіть спробу пізніше.");
        }
    }

    private sealed class WorkspaceError(int status, string message) : Exception(message)
    {
        internal int Status { get; } = status;
    }
}
