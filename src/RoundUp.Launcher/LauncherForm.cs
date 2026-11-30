using System;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.Threading.Tasks;
using System.Windows.Forms;

namespace RoundUp.Launcher;

internal sealed class LauncherForm : Form
{
    private static readonly Color Background = Color.FromArgb(13, 33, 40);
    private static readonly Color Surface = Color.FromArgb(19, 42, 52);
    private static readonly Color Stroke = Color.FromArgb(48, 77, 87);
    private static readonly Color Muted = Color.FromArgb(154, 174, 184);
    private static readonly Color Mint = Color.FromArgb(100, 226, 176);
    private static readonly Color White = Color.FromArgb(239, 248, 246);

    private readonly Label statusTitle = new();
    private readonly Label statusDetail = new();
    private readonly Label installedVersion = new();
    private readonly Label availableVersion = new();
    private readonly RoundedButton primary = new(true);
    private readonly RoundedButton retry = new(false);
    private readonly ProgressBar progress = new();
    private Color indicator = Mint;
    private Panel? indicatorControl;
    private ReleaseInfo? latest;
    private bool busy;

    private readonly LaunchSession session;
    private bool skipLauncherUpdate;

    internal LauncherForm(LaunchSession session, bool skipLauncherUpdate = false)
    {
        this.session = session;
        this.skipLauncherUpdate = skipLauncherUpdate;
        Text = "RoundUp — запуск і оновлення · лаунчер " + LauncherSelfUpdate.CurrentVersion;
        ClientSize = new Size(612, 504);
        FormBorderStyle = FormBorderStyle.FixedSingle;
        MaximizeBox = false;
        StartPosition = FormStartPosition.CenterScreen;
        BackColor = Background;
        ForeColor = White;
        Font = new Font("Segoe UI", 10f);
        AutoScaleMode = AutoScaleMode.Dpi;
        DoubleBuffered = true;
        // Use the branded embedded EXE icon instead of WinForms' default window icon.
        try
        {
            if (Environment.ProcessPath is { } exe)
                Icon = Icon.ExtractAssociatedIcon(exe) ?? Icon;
        }
        catch (Exception ex)
        {
            LauncherLog.Write("Window icon fallback: " + ex.Message);
        }

        var logo = new Panel { Location = new Point(35, 31), Size = new Size(79, 79), BackColor = Background };
        logo.Paint += PaintRoundUpLogo;
        Controls.Add(logo);

        Controls.Add(new Label
        {
            Text = "RoundUp",
            Location = new Point(127, 35),
            Size = new Size(315, 54),
            Font = new Font("Segoe UI", 30f, FontStyle.Bold),
            ForeColor = White,
            BackColor = Background
        });
        Controls.Add(new Label
        {
            Text = "Карта об'їздів та контроль охоплення територій",
            Location = new Point(130, 87),
            Size = new Size(446, 24),
            Font = new Font("Segoe UI", 10.2f),
            ForeColor = Muted,
            BackColor = Background
        });

        var statusCard = new RoundedPanel
        {
            Location = new Point(35, 137),
            Size = new Size(542, 140),
            FillColor = Surface,
            BorderColor = Stroke,
            BackColor = Background,
            CornerRadius = 18
        };
        Controls.Add(statusCard);

        var stateDot = new Panel
        {
            Location = new Point(25, 26),
            Size = new Size(19, 19),
            BackColor = Surface
        };
        stateDot.Paint += (_, e) =>
        {
            e.Graphics.SmoothingMode = SmoothingMode.AntiAlias;
            using var brush = new SolidBrush(indicator);
            e.Graphics.FillEllipse(brush, 3, 3, 13, 13);
        };
        indicatorControl = stateDot;
        statusCard.Controls.Add(stateDot);

        statusTitle.Text = "Перевірка оновлень";
        statusTitle.Location = new Point(56, 23);
        statusTitle.Size = new Size(459, 40);
        statusTitle.ForeColor = White;
        statusTitle.BackColor = Surface;
        statusTitle.Font = new Font("Segoe UI", 15f, FontStyle.Bold);
        statusCard.Controls.Add(statusTitle);

        statusDetail.Text = "З'єднуємося з GitHub…";
        statusDetail.Location = new Point(26, 79);
        statusDetail.Size = new Size(487, 42);
        statusDetail.Font = new Font("Segoe UI", 10f);
        statusDetail.ForeColor = Muted;
        statusDetail.BackColor = Surface;
        statusCard.Controls.Add(statusDetail);

        var currentBox = CreateVersionCard(35, "ВСТАНОВЛЕНА ВЕРСІЯ", out installedVersion);
        var remoteBox = CreateVersionCard(313, "ДОСТУПНА ВЕРСІЯ", out availableVersion);
        Controls.Add(currentBox);
        Controls.Add(remoteBox);
        installedVersion.Text = ReleaseUpdater.InstalledVersion ?? "Не встановлена";
        availableVersion.Text = "Перевіряємо";

        primary.Location = new Point(35, 369);
        primary.Size = new Size(377, 58);
        primary.Font = new Font("Segoe UI", 13f, FontStyle.Bold);
        primary.Text = "Перевіряємо…";
        primary.Enabled = false;
        primary.Click += async (_, _) => await PrimaryClickAsync();
        Controls.Add(primary);

        retry.Location = new Point(424, 369);
        retry.Size = new Size(153, 58);
        retry.Font = new Font("Segoe UI", 10.1f, FontStyle.Bold);
        retry.Text = "Оновити статус";
        retry.Click += async (_, _) => await CheckAsync();
        Controls.Add(retry);

        progress.Location = new Point(35, 441);
        progress.Size = new Size(542, 5);
        progress.Style = ProgressBarStyle.Marquee;
        progress.MarqueeAnimationSpeed = 28;
        progress.Visible = false;
        Controls.Add(progress);

        Controls.Add(new Label
        {
            Text = "●  Ваші проєкти, фото й архіви залишаються на цьому комп'ютері.",
            Location = new Point(37, 463),
            Size = new Size(541, 24),
            Font = new Font("Segoe UI", 9.2f),
            ForeColor = Muted,
            BackColor = Background
        });

        Shown += async (_, _) =>
        {
            LauncherLog.Write("ui-shown");
            await AppBootstrap.PrepareInstalledCopyAsync();
            await CheckAsync();
        };
    }

    protected override void OnPaintBackground(PaintEventArgs e)
    {
        e.Graphics.Clear(Background);
    }

    private RoundedPanel CreateVersionCard(int x, string caption, out Label value)
    {
        var panel = new RoundedPanel
        {
            Location = new Point(x, 289),
            Size = new Size(264, 65),
            FillColor = Color.FromArgb(17, 39, 48),
            BorderColor = Color.FromArgb(43, 68, 78),
            BackColor = Background,
            CornerRadius = 13
        };
        panel.Controls.Add(new Label
        {
            Text = caption,
            Location = new Point(17, 11),
            Size = new Size(232, 18),
            Font = new Font("Segoe UI", 8.2f, FontStyle.Bold),
            ForeColor = Muted,
            BackColor = panel.FillColor
        });
        value = new Label
        {
            Location = new Point(17, 30),
            Size = new Size(235, 28),
            Font = new Font("Segoe UI", 12f, FontStyle.Bold),
            ForeColor = White,
            BackColor = panel.FillColor
        };
        panel.Controls.Add(value);
        return panel;
    }

    private static void PaintRoundUpLogo(object? sender, PaintEventArgs e)
    {
        var g = e.Graphics;
        g.Clear(Background);
        g.SmoothingMode = SmoothingMode.AntiAlias;
        var saved = g.Save();
        try
        {
            var bounds = ((Control)sender!).ClientRectangle;
            g.ScaleTransform(bounds.Width / 80f, bounds.Height / 80f);
            using var tile = Drawing.MakeRounded(new Rectangle(1, 1, 78, 78), 19);
            using var gradient = new LinearGradientBrush(new Rectangle(0, 0, 80, 80),
                Color.FromArgb(27, 115, 108), Color.FromArgb(8, 47, 52), 48f);
            g.FillPath(gradient, tile);
            using var outline = new Pen(Color.FromArgb(48, 148, 134), 0.9f);
            g.DrawPath(outline, tile);
            // One coherent route stroke, behind a continuous map-pin silhouette.
            using var route = new GraphicsPath();
            route.StartFigure();
            route.AddLine(17, 56, 51, 56);
            route.AddBezier(51, 56, 65, 56, 65, 68, 51, 68);
            route.AddLine(51, 68, 33, 68);
            route.AddBezier(33, 68, 28, 68, 26, 71, 26, 74);
            using var routePen = new Pen(Color.FromArgb(67, 209, 183), 3.6f)
            { StartCap = LineCap.Round, EndCap = LineCap.Round, LineJoin = LineJoin.Round };
            g.DrawPath(routePen, route);
            using var node = new SolidBrush(Color.FromArgb(224, 255, 241));
            g.FillEllipse(node, 12, 52, 8, 8);
            using var center = new SolidBrush(Color.FromArgb(14, 79, 76));
            g.FillEllipse(center, 14, 54, 4, 4);
            using var pin = new GraphicsPath(FillMode.Alternate);
            pin.StartFigure();
            pin.AddBezier(40, 10, 31, 10, 24, 17, 24, 27);
            pin.AddBezier(24, 27, 24, 38, 35, 48, 40, 55);
            pin.AddBezier(40, 55, 45, 48, 56, 38, 56, 27);
            pin.AddBezier(56, 27, 56, 17, 49, 10, 40, 10);
            pin.CloseFigure();
            pin.AddEllipse(33, 20, 14, 14);
            using var pinFill = new LinearGradientBrush(new Rectangle(24, 10, 32, 45),
                Color.FromArgb(143, 250, 201), Color.FromArgb(44, 211, 139), LinearGradientMode.Vertical);
            g.FillPath(pinFill, pin);
        }
        finally { g.Restore(saved); }
    }

    private void SetBusy(bool value)
    {
        busy = value;
        retry.Enabled = !value;
        primary.Enabled = !value;
        progress.Visible = value;
    }

    private async Task CheckAsync()
    {
        if (busy) return;
        SetBusy(true);
        indicator = Mint; indicatorControl?.Invalidate();
        statusTitle.Text = "Перевіряємо оновлення";
        statusDetail.Text = "Шукаємо останню збірку RoundUp на GitHub…";
        installedVersion.Text = ReleaseUpdater.InstalledVersion ?? "Не встановлена";
        availableVersion.Text = "Перевіряємо";

        try
        {
            latest = await ReleaseUpdater.CheckAsync();
            availableVersion.Text = latest.Tag;
            if (!skipLauncherUpdate && LauncherSelfUpdate.IsNeeded(latest))
            {
                statusTitle.Text = "Оновлення лаунчера";
                try
                {
                    await LauncherSelfUpdate.StageAndStartAsync(latest, message => statusDetail.Text = message);
                    Close();
                    return;
                }
                catch (Exception error)
                {
                    LauncherLog.Write("launcher-update-deferred: " + error);
                    statusDetail.Text = "Лаунчер не оновлено; поточна версія доступна.";
                }
            }
            if (ReleaseUpdater.UpdateAvailable(ReleaseUpdater.InstalledVersion, latest.Tag))
            {
                statusTitle.Text = ReleaseUpdater.InstalledVersion is null
                    ? "RoundUp готовий до встановлення"
                    : "Доступне оновлення";
                statusDetail.Text = "Нову збірку можна завантажити одним натисканням.";
                primary.Text = ReleaseUpdater.InstalledVersion is null ? "Встановити RoundUp" : "Оновити RoundUp";
            }
            else
            {
                statusTitle.Text = "Усе актуально";
                statusDetail.Text = "Встановлена остання версія. Можна працювати.";
                primary.Text = "Запустити RoundUp";
            }
            LauncherLog.Write("update-check-success: " + latest.Tag);
        }
        catch (Exception ex)
        {
            indicator = Color.FromArgb(238, 185, 102); indicatorControl?.Invalidate();
            latest = null;
            LauncherLog.Write("update-check-failed: " + ex);
            statusTitle.Text = ReleaseUpdater.InstalledVersion is not null
                ? "Офлайн-режим доступний"
                : "Збірку поки не знайдено";
            statusDetail.Text = ReleaseUpdater.InstalledVersion is not null
                ? "Не вдалося отримати оновлення (" + (ex is System.Net.Http.HttpRequestException http && http.StatusCode.HasValue ? "HTTP " + (int)http.StatusCode.Value : ex.GetType().Name) + "). Локальна версія доступна."
                : "Поки доступний лише лаунчер. Повний інтерпретатор ще не опублікований.";
            availableVersion.Text = "Недоступна";
            primary.Text = ReleaseUpdater.InstalledVersion is not null
                ? "Запустити RoundUp" : "Збірка недоступна";
        }
        finally
        {
            if (!IsDisposed)
            {
            SetBusy(false);
            installedVersion.Text = ReleaseUpdater.InstalledVersion ?? "Не встановлена";
            primary.Enabled = File.Exists(AppPaths.AppExe) ||
                (latest is not null &&
                ReleaseUpdater.UpdateAvailable(ReleaseUpdater.InstalledVersion, latest.Tag));
            }
        }
    }

    private async Task PrimaryClickAsync()
    {
        if (busy) return;

        if (latest is not null &&
            ReleaseUpdater.UpdateAvailable(ReleaseUpdater.InstalledVersion, latest.Tag))
        {
            SetBusy(true);
            indicator = Mint; indicatorControl?.Invalidate();
            statusTitle.Text = "Встановлення оновлення";
            try
            {
                await ReleaseUpdater.InstallAsync(latest, message => statusDetail.Text = message);
                statusTitle.Text = "Оновлення встановлено";
                statusDetail.Text = "Тепер можна запустити RoundUp.";
                installedVersion.Text = ReleaseUpdater.InstalledVersion ?? "Не встановлена";
                primary.Text = "Запустити RoundUp";
                LauncherLog.Write("installation-success: " + latest.Tag);
            }
            catch (Exception ex)
            {
                LauncherLog.Write("installation-failed: " + ex);
                indicator = Color.FromArgb(255, 132, 132); indicatorControl?.Invalidate();
                statusTitle.Text = "Помилка оновлення";
                statusDetail.Text = (ex is System.Net.Http.HttpRequestException http && http.StatusCode.HasValue ? "HTTP " + (int)http.StatusCode.Value : ex.GetType().Name) + ". Попередню версію збережено.";
                progress.Visible = false;
                MessageBox.Show(ex.Message, "RoundUp — оновлення",
                    MessageBoxButtons.OK, MessageBoxIcon.Warning);
            }
            finally
            {
                SetBusy(false);
                // Keep installation retry available after a failed first download.
                primary.Enabled = File.Exists(AppPaths.AppExe) ||
                    (latest is not null &&
                     ReleaseUpdater.UpdateAvailable(ReleaseUpdater.InstalledVersion, latest.Tag));
            }
            return;
        }

        if (!File.Exists(AppPaths.AppExe))
        {
            await CheckAsync();
            return;
        }
        if (Process.GetProcessesByName("RoundUp").Any())
        {
            MessageBox.Show("Спочатку закрийте відкрите вікно RoundUp, щоб запустити нову сесію.", "RoundUp — запуск", MessageBoxButtons.OK, MessageBoxIcon.Information);
            return;
        }
        try
        {
            var start = new ProcessStartInfo
            {
                FileName = AppPaths.AppExe,
                WorkingDirectory = AppPaths.AppDirectory,
                UseShellExecute = false
            };
            start.Environment.Remove("ROUNDUP_SESSION_TOKEN");
            start.Environment.Remove("ROUNDUP_LOCAL_ONLY");
            if (session.Token is not null) start.Environment["ROUNDUP_SESSION_TOKEN"] = session.Token;
            else start.Environment["ROUNDUP_LOCAL_ONLY"] = "1";
            Process.Start(start);
            LauncherLog.Write("app-start-success");
            Close();
        }
        catch (Exception ex)
        {
            LauncherLog.Write("app-start-failed: " + ex);
            MessageBox.Show(ex.Message, "RoundUp — запуск",
                MessageBoxButtons.OK, MessageBoxIcon.Error);
        }
    }
}

internal static class Drawing
{
    internal static GraphicsPath MakeRounded(Rectangle bounds, int radius)
    {
        var r = Math.Min(radius * 2, Math.Min(bounds.Width, bounds.Height));
        var path = new GraphicsPath();
        path.AddArc(bounds.X, bounds.Y, r, r, 180, 90);
        path.AddArc(bounds.Right - r, bounds.Y, r, r, 270, 90);
        path.AddArc(bounds.Right - r, bounds.Bottom - r, r, r, 0, 90);
        path.AddArc(bounds.X, bounds.Bottom - r, r, r, 90, 90);
        path.CloseFigure();
        return path;
    }
}

internal sealed class RoundedPanel : Panel
{
    internal Color FillColor { get; set; } = Color.FromArgb(22, 36, 47);
    internal Color BorderColor { get; set; } = Color.FromArgb(45, 65, 78);
    internal int CornerRadius { get; set; } = 16;

    internal RoundedPanel()
    {
        DoubleBuffered = true;
    }

    protected override void OnPaint(PaintEventArgs e)
    {
        e.Graphics.SmoothingMode = SmoothingMode.AntiAlias;
        e.Graphics.Clear(Parent?.BackColor ?? BackColor);
        using var path = Drawing.MakeRounded(new Rectangle(1, 1, Width - 3, Height - 3), CornerRadius);
        using var fill = new SolidBrush(FillColor);
        using var stroke = new Pen(BorderColor, 1f);
        e.Graphics.FillPath(fill, path);
        e.Graphics.DrawPath(stroke, path);
    }
}

internal sealed class RoundedButton : Button
{
    private readonly bool accent;

    internal RoundedButton(bool accent)
    {
        this.accent = accent;
        FlatStyle = FlatStyle.Flat;
        FlatAppearance.BorderSize = 0;
        BackColor = Color.FromArgb(13, 33, 40);
        UseVisualStyleBackColor = false;
        Cursor = Cursors.Hand;
        SetStyle(ControlStyles.UserPaint | ControlStyles.AllPaintingInWmPaint |
                 ControlStyles.OptimizedDoubleBuffer, true);
    }

    protected override void OnPaint(PaintEventArgs e)
    {
        e.Graphics.SmoothingMode = SmoothingMode.AntiAlias;
        e.Graphics.Clear(Parent?.BackColor ?? BackColor);
        var normal = accent ? Color.FromArgb(100, 226, 176) : Color.FromArgb(38, 57, 69);
        var inactive = Color.FromArgb(55, 69, 76);
        using var fill = new SolidBrush(Enabled ? normal : inactive);
        using var path = Drawing.MakeRounded(new Rectangle(0, 0, Width - 1, Height - 1), 13);
        e.Graphics.FillPath(fill, path);
        if (!accent)
        {
            using var stroke = new Pen(Color.FromArgb(68, 90, 99), 1f);
            e.Graphics.DrawPath(stroke, path);
        }
        TextRenderer.DrawText(e.Graphics, Text, Font, ClientRectangle,
            Enabled && accent ? Color.FromArgb(9, 44, 36) : Color.FromArgb(223, 236, 236),
            TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter |
            TextFormatFlags.SingleLine);
    }
}
