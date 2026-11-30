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

internal static class StartupAuth
{
    private static readonly Uri BaseUri = new("https://roundup-workspace-api.moriarty-soa.workers.dev");
    private static readonly HttpClient Client = new() { Timeout = TimeSpan.FromSeconds(18) };
    private static readonly byte[] Entropy = Encoding.UTF8.GetBytes("RoundUp.Workspace.UserToken.v1");
    private static string TokenFile => Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "RoundUp", "settings", "workspace-token.dat");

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
    internal LaunchSession? Session { get; private set; }

    internal StartupLogin(Action<string>? log = null)
    {
        Text="RoundUp — вхід";
        ClientSize=new Size(416,490);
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
        resume.ForeColor=Color.FromArgb(18,37,44);local.ForeColor=Color.FromArgb(18,37,44);
        layout.Controls.Add(signIn);layout.Controls.Add(resume);layout.Controls.Add(local);layout.Controls.Add(status);
        Controls.Add(layout);
        AcceptButton=signIn;
        signIn.Click+=async (_,_)=>await SignInAsync();
        resume.Click+=async (_,_)=>await ResumeAsync();
        local.Click+=(_,_)=> {Session=new LaunchSession(null);DialogResult=DialogResult.OK;Close();};
        Shown+=async (_,_)=> {
            log?.Invoke("ui-shown: startup login");
            savedToken=StartupAuth.ReadSaved();
            if(savedToken is null)return;
            remember.Checked=true;
            SetBusy(true);
            status.Text="Перевіряємо збережену сесію…";
            try
            {
                var user=await StartupAuth.ValidateAsync(savedToken);
                if(user.TryGetProperty("login",out var login)&&login.ValueKind==JsonValueKind.String)username.Text=login.GetString()??"";
                resume.Text="Продовжити як "+(user.GetProperty("display_name").GetString()??"користувач");
                resume.Visible=true;
                status.Text="Сесію підтверджено. Можна продовжити або ввійти іншим користувачем.";
            }
            catch {status.Text="Збережена сесія недоступна. Увійдіть повторно або відкрийте локальний режим.";}
            finally {SetBusy(false);}
        };
    }
    private void SetBusy(bool value)
    {
        signIn.Enabled=!value;resume.Enabled=!value;local.Enabled=!value;username.Enabled=!value;password.Enabled=!value;remember.Enabled=!value;
    }
    private async Task SignInAsync()
    {
        if(string.IsNullOrWhiteSpace(username.Text)||password.Text.Length==0){status.Text="Введіть логін і пароль.";return;}
        SetBusy(true);status.Text="Авторизація…";
        try { var token=await StartupAuth.LoginAsync(username.Text.Trim(),password.Text); Complete(token); }
        catch(HttpRequestException){status.Text="Немає з’єднання зі спільною базою.";}
        catch(TaskCanceledException){status.Text="Сервер не відповідає. Спробуйте ще раз.";}
        catch(Exception ex){status.Text=ex.Message;}
        finally{if(!IsDisposed)SetBusy(false);}
    }
    private async Task ResumeAsync()
    {
        if(savedToken is null)return;
        SetBusy(true);
        try{await StartupAuth.ValidateAsync(savedToken);Complete(savedToken);}
        catch{status.Text="Сесія недійсна або сервер недоступний. Увійдіть повторно.";}
        finally{if(!IsDisposed)SetBusy(false);}
    }
    private void Complete(string token)
    {
        StartupAuth.Save(token,remember.Checked);
        password.Clear();
        Session=new LaunchSession(token);DialogResult=DialogResult.OK;Close();
    }
}
