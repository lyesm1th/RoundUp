using System;
using System.Windows.Forms;

namespace RoundUp.Launcher;

internal static class Program
{
    [STAThread]
    private static void Main(string[] args)
    {
        try
        {
            if (args.Length > 0 && args[0] == "--apply-launcher-update")
            {
                AppPaths.CreateDirectories();
                LauncherSelfUpdate.Apply(args);
                return;
            }
            ApplicationConfiguration.Initialize();
            Application.SetUnhandledExceptionMode(UnhandledExceptionMode.CatchException);
            Application.ThreadException += (_, e) =>
            {
                LauncherLog.Write("UI crash: " + e.Exception);
                MessageBox.Show(e.Exception.Message, "RoundUp — помилка",
                    MessageBoxButtons.OK, MessageBoxIcon.Error);
            };
            AppDomain.CurrentDomain.UnhandledException += (_, e) =>
                LauncherLog.Write("Fatal crash: " + e.ExceptionObject);

            AppPaths.CreateDirectories();
            LauncherLog.Write("RoundUp launcher process started");
            // Never silently exit or relaunch before showing the window.
            // Installation problems must not prevent opening the launcher.
            using var login = new StartupLogin(LauncherLog.Write);
            LauncherSelfUpdate.Acknowledge(args);
            LauncherSelfUpdate.Cleanup();
            if (login.ShowDialog() != DialogResult.OK || login.Session is null) return;
            Application.Run(new LauncherForm(login.Session, args.Contains("--skip-launcher-update")));
        }
        catch (Exception ex)
        {
            LauncherLog.Write("Startup failed: " + ex);
            MessageBox.Show(
                "Не вдалося відкрити RoundUp. Подробиці записані у журнал запуску.\n\n" + ex,
                "RoundUp — помилка запуску", MessageBoxButtons.OK, MessageBoxIcon.Error);
        }
    }
}
