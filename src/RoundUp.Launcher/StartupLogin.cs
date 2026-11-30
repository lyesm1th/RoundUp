using System;
using System.Drawing;
using System.IO;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Threading.Tasks;
using System.Windows.Forms;

namespace RoundUp.Launcher;

internal sealed record LaunchSession(string? Token);
internal sealed record RememberedCredentials(string Login, string Password);

internal static class StartupAuth
{
    private static readonly Uri BaseUri = new("https://roundup-workspace-api.moriarty-soa.workers.dev");
    private static readonly HttpClient Client = new() { Timeout = TimeSpan.FromSeconds(18) };
    private static readonly byte[] Entropy = Encoding.UTF8.GetBytes("RoundUp.Workspace.UserToken.v1");
    private static string TokenFile => Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "RoundUp", "settings", "workspace-token.dat");

    private static readonly byte[] CredentialEntropy = Encoding.UTF8.GetBytes("RoundUp.Workspace.Credentials.v1");
    private static string CredentialFile => Path.Combine(Path.GetDirectoryName(TokenFile)!, "workspace-credentials.dat");

    internal static RememberedCredentials? ReadCredentials()
    {
        try
        {
            if (!File.Exists(CredentialFile)) return null;
            var plain = ProtectedData.Unprotect(File.ReadAllBytes(CredentialFile), CredentialEntropy, DataProtectionScope.CurrentUser);
            try
            {
                var result = JsonSerializer.Deserialize<RememberedCredentials>(plain);
                return result is not null && result.Login is { Length: > 0 and <= 80 } &&
                    result.Password is { Length: > 0 and <= 128 } ? result : null;
            }
            finally { CryptographicOperations.ZeroMemory(plain); }
        }
        catch { return null; }
    }

    internal static void ForgetCredentials()
    {
        if (File.Exists(CredentialFile)) File.Delete(CredentialFile);
    }

    internal static void SaveCredentials(string login, string password, bool remember)
    {
        if (!remember) { ForgetCredentials(); return; }
        Directory.CreateDirectory(Path.GetDirectoryName(CredentialFile)!);
        var bytes = JsonSerializer.SerializeToUtf8Bytes(new RememberedCredentials(login,password));
        byte[] encrypted;
        try { encrypted = ProtectedData.Protect(bytes, CredentialEntropy, DataProtectionScope.CurrentUser); }
        finally { CryptographicOperations.ZeroMemory(bytes); }
        var temp = CredentialFile + "." + Guid.NewGuid().ToString("N") + ".tmp";
        try { File.WriteAllBytes(temp,encrypted); File.Move(temp,CredentialFile,overwrite:true); }
        finally { if (File.Exists(temp)) File.Delete(temp); }
    }

    internal static bool IsToken(string? value) =>
        value is { Length: 67 } && value.StartsWith("ru_", StringComparison.Ordinal) &&
        System.Linq.Enumerable.All(value[3..], c => c is >= '0' and <= '9' or >= 'a' and <= 'f');

    internal static string? ReadSaved()
    {
        try
        {
            if (!File.Exists(TokenFile)) return null;
            var plain = ProtectedData.Unprotect(File.ReadAllBytes(TokenFile), Entropy, DataProtectionScope.CurrentUser);
            try { var value = Encoding.UTF8.GetString(plain); return IsToken(value) ? value : null; }
            finally { CryptographicOperations.ZeroMemory(plain); }
        }
        catch { return null; }
    }

    internal static void Save(string token, bool remember)
    {
        if (!IsToken(token)) throw new InvalidDataException("Сервер не повернув дійсну сесію.");
        if (!remember)
        {
            if (File.Exists(TokenFile)) File.Delete(TokenFile);
            return;
        }
        Directory.CreateDirectory(Path.GetDirectoryName(TokenFile)!);
        var plain = Encoding.UTF8.GetBytes(token);
        byte[] encrypted;
        try { encrypted = ProtectedData.Protect(plain, Entropy, DataProtectionScope.CurrentUser); }
        finally { CryptographicOperations.ZeroMemory(plain); }
        var temp = TokenFile + "." + Guid.NewGuid().ToString("N") + ".tmp";
        try { File.WriteAllBytes(temp, encrypted); File.Move(temp, TokenFile, overwrite:true); }
        finally { if (File.Exists(temp)) File.Delete(temp); }
    }

    private static async Task<JsonElement> RequestAsync(string path, string? token, object? body)
    {
        using var request = new HttpRequestMessage(body is null ? HttpMethod.Get : HttpMethod.Post, new Uri(BaseUri,path));
        if (token is not null) request.Headers.Authorization = new AuthenticationHeaderValue("Bearer",token);
        if (body is not null) request.Content = new StringContent(JsonSerializer.Serialize(body),Encoding.UTF8,"application/json");
        using var response = await Client.SendAsync(request);
        var text = await response.Content.ReadAsStringAsync();
        JsonDocument doc;
        try { doc = JsonDocument.Parse(text); }
        catch (JsonException) { throw new InvalidDataException("Спільний сервер повернув некоректну відповідь."); }
        using (doc)
        {
            if (!response.IsSuccessStatusCode)
            {
                var error = doc.RootElement.TryGetProperty("error", out var e) ? e.GetString() : null;
                throw new InvalidOperationException(error ?? "Вхід не виконано.");
            }
            return doc.RootElement.Clone();
        }
    }

    internal static async Task<JsonElement> ValidateAsync(string token) =>
        (await RequestAsync("/v1/me", token, null)).GetProperty("user");

    internal static async Task<string> LoginAsync(string login, string password)
    {
        var response = await RequestAsync("/v1/login", null, new { login, password });
        var token = response.GetProperty("apiToken").GetString();
        if (!IsToken(token)) throw new InvalidDataException("Сервер не повернув дійсну сесію.");
        return token!;
    }
}

internal sealed class StartupLogin : Form
{
    private readonly TextBox username = new() { Width=350, MaxLength=80 };
    private readonly TextBox password = new() { Width=350, MaxLength=128, UseSystemPasswordChar=true };
    private readonly CheckBox remember = new() { Text="Запам’ятати вхід на цьому комп’ютері", AutoSize=true };
    private readonly Button signIn = new() { Text="Увійти", Width=350, Height=42 };
    private readonly Button resume = new() { Text="Продовжити", Width=350, Height=40, Visible=false };
    private readonly Button local = new() { Text="Локальний режим без спільної бази", Width=350, Height=38 };
    private readonly Label status = new() { AutoSize=false, Width=350, Height=62, ForeColor=Color.FromArgb(160,190,190) };
    private string? savedToken;
    private string? savedLogin;
    internal LaunchSession? Session { get; private set; }

    internal StartupLogin(Action<string>? log = null)
    {
        Text="RoundUp — вхід";
        ClientSize=new Size(416,520);
        AutoScaleMode=AutoScaleMode.Dpi;
        StartPosition=FormStartPosition.CenterScreen;
        FormBorderStyle=FormBorderStyle.FixedDialog;
        MaximizeBox=false;
        MinimizeBox=false;
        BackColor=Color.FromArgb(18,37,44);
        ForeColor=Color.FromArgb(239,248,246);
        Font=new Font("Segoe UI",10f);
        var layout=new FlowLayoutPanel { Dock=DockStyle.Fill,FlowDirection=FlowDirection.TopDown,WrapContents=false,Padding=new Padding(30,22,20,12),AutoScroll=true };
        layout.Controls.Add(new Label {Text="RoundUp",Font=new Font("Segoe UI",26f,FontStyle.Bold),AutoSize=true});
        layout.Controls.Add(new Label {Text="Вхід до робочої бази",Font=new Font("Segoe UI",12f),AutoSize=true,Margin=new Padding(3,0,3,14)});
        layout.Controls.Add(new Label {Text="Логін",AutoSize=true});layout.Controls.Add(username);
        layout.Controls.Add(new Label {Text="Пароль",AutoSize=true});layout.Controls.Add(password);
        layout.Controls.Add(remember);
        signIn.BackColor=Color.FromArgb(100,226,176);signIn.ForeColor=Color.FromArgb(9,44,36);
        signIn.FlatStyle=FlatStyle.Flat;signIn.FlatAppearance.BorderSize=0;
        foreach(var secondary in new[]{resume,local})
        {
            secondary.UseVisualStyleBackColor=false;
            secondary.BackColor=Color.FromArgb(36,66,74);
            secondary.ForeColor=Color.FromArgb(239,248,246);
            secondary.FlatStyle=FlatStyle.Flat;
            secondary.FlatAppearance.BorderColor=Color.FromArgb(112,157,160);
            secondary.FlatAppearance.BorderSize=1;
            secondary.FlatAppearance.MouseOverBackColor=Color.FromArgb(49,85,91);
            secondary.FlatAppearance.MouseDownBackColor=Color.FromArgb(59,100,105);
            secondary.UseCompatibleTextRendering=true;
        }
        signIn.UseVisualStyleBackColor=false;
        resume.AutoEllipsis=true;
        local.Text="Локальний режим (без спільної бази)";
        remember.Text="Запам’ятати логін і пароль на цьому ПК";
        username.TextChanged+=(_,_)=>UpdateResume();
        password.TextChanged+=(_,_)=>UpdateResume();
        layout.Controls.Add(signIn);layout.Controls.Add(resume);layout.Controls.Add(local);layout.Controls.Add(status);
        Controls.Add(layout);
        AcceptButton=signIn;
        signIn.Click+=async (_,_)=>await SignInAsync();
        resume.Click+=async (_,_)=>await ResumeAsync();
        local.Click+=(_,_)=> {Session=new LaunchSession(null);DialogResult=DialogResult.OK;Close();};
        Shown+=async (_,_)=> {
            log?.Invoke("ui-shown: startup login");
            var credentials=StartupAuth.ReadCredentials();
            if(credentials is not null)
            {
                username.Text=credentials.Login;
                password.Text=credentials.Password;
                remember.Checked=true;
            }
            savedToken=StartupAuth.ReadSaved();
            if(savedToken is null)
            {
                if(credentials is not null)status.Text="Логін і пароль збережено. Натисніть «Увійти».";
                return;
            }
            remember.Checked=true;
            SetBusy(true);
            status.Text="Перевіряємо збережену сесію…";
            try
            {
                var user=await StartupAuth.ValidateAsync(savedToken);
                savedLogin=user.TryGetProperty("login",out var login)&&login.ValueKind==JsonValueKind.String?login.GetString():null;
                if(credentials is null && savedLogin is not null)username.Text=savedLogin;
                if(credentials is not null && !string.Equals(credentials.Login,savedLogin,StringComparison.OrdinalIgnoreCase))
                {
                    savedToken=null;
                    savedLogin=null;
                    status.Text="Збережені логін і пароль. Натисніть «Увійти».";
                    return;
                }
                resume.Text="Продовжити як "+(user.GetProperty("display_name").GetString()??"користувач");
                UpdateResume();
                status.Text=credentials is null?"Сесія підтверджена. Для збереження пароля введіть його один раз і натисніть «Увійти».":"Логін і пароль збережено. Можна увійти або продовжити сесію.";
            }
            catch {status.Text="Збережена сесія недоступна. Увійдіть повторно або відкрийте локальний режим.";}
            finally {if(!IsDisposed)SetBusy(false);}
        };
    }
    private void UpdateResume()
    {
        resume.Visible=savedToken is not null && savedLogin is not null &&
            string.Equals(username.Text.Trim(),savedLogin,StringComparison.OrdinalIgnoreCase);
    }
    private void SetBusy(bool value)
    {
        signIn.Enabled=!value;resume.Enabled=!value;local.Enabled=!value;username.Enabled=!value;password.Enabled=!value;remember.Enabled=!value;
    }
    private async Task SignInAsync()
    {
        if(string.IsNullOrWhiteSpace(username.Text)||password.Text.Length==0){status.Text="Введіть логін і пароль.";return;}
        SetBusy(true);status.Text="Авторизація…";
        try { var token=await StartupAuth.LoginAsync(username.Text.Trim(),password.Text); StartupAuth.SaveCredentials(username.Text.Trim(),password.Text,remember.Checked); Complete(token); }
        catch(HttpRequestException){status.Text="Немає з’єднання зі спільною базою.";}
        catch(TaskCanceledException){status.Text="Сервер не відповідає. Спробуйте ще раз.";}
        catch(Exception ex){status.Text=ex.Message;}
        finally{if(!IsDisposed)SetBusy(false);}
    }
    private async Task ResumeAsync()
    {
        if(savedToken is null||!resume.Visible)return;
        SetBusy(true);
        try{await StartupAuth.ValidateAsync(savedToken);Complete(savedToken);}
        catch{status.Text="Сесія недійсна або сервер недоступний. Увійдіть повторно.";}
        finally{if(!IsDisposed)SetBusy(false);}
    }
    private void Complete(string token)
    {
        StartupAuth.Save(token,remember.Checked);
        if(!remember.Checked)StartupAuth.ForgetCredentials();
        password.Clear();
        Session=new LaunchSession(token);DialogResult=DialogResult.OK;Close();
    }
}
