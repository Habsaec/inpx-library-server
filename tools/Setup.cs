// Windows per-user bootstrapper. The embedded ZIP is produced by scripts/build-release.js.
using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Net;
using System.Net.Sockets;
using System.Reflection;
using System.Text;
using System.Threading.Tasks;
using System.Windows.Forms;

public sealed class Setup : Form {
    readonly bool ru = System.Globalization.CultureInfo.CurrentUICulture.TwoLetterISOLanguageName == "ru";
    readonly TextBox folder = new TextBox(), data = new TextBox(), port = new TextBox();
    readonly TextBox password = new TextBox(), confirm = new TextBox();
    readonly CheckBox startup = new CheckBox(), launch = new CheckBox();
    readonly Button install = new Button();
    readonly Label status = new Label();
    bool busy;
    string T(string russian, string english) { return ru ? russian : english; }

    [STAThread]
    public static void Main() {
        Application.EnableVisualStyles();
        Application.Run(new Setup());
    }

    public Setup() {
        Text = "INPX Library Server";
        Font = new Font("Segoe UI", 10);
        AutoScaleMode = AutoScaleMode.Dpi;
        ClientSize = new Size(600, 505);
        FormBorderStyle = FormBorderStyle.FixedDialog;
        MaximizeBox = false;
        StartPosition = FormStartPosition.CenterScreen;
        BackColor = Color.White;
        var title = new Label { Text = T("Установка библиотеки", "Install your library"),
            Font = new Font(Font, FontStyle.Bold) };
        Add(title, 24, 20, 550, 28);
        folder.Text = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "INPX Library Server");
        Field(folder, T("Папка сервера","Server folder"), 54, true);
        data.Text = Path.Combine(folder.Text, "data");
        string previous = folder.Text;
        folder.TextChanged += delegate {
            if (data.Text == Path.Combine(previous, "data")) data.Text = Path.Combine(folder.Text, "data");
            previous = folder.Text;
        };
        Field(data, T("Папка данных","Data folder"), 100, true);
        port.Text = "3000";
        Field(port, T("Порт","Port"), 146, false);
        password.UseSystemPasswordChar = confirm.UseSystemPasswordChar = true;
        Field(password, T("Пароль admin","Admin password"), 192, false);
        Field(confirm, T("Повторите пароль","Repeat password"), 238, false);
        startup.Text = T("Запускать при входе в Windows","Start when I sign in to Windows");
        launch.Text = T("Запустить сервер и открыть браузер","Start the server and open the browser");
        launch.Checked = true;
        Add(startup, 24, 280, 540, 30);
        Add(launch, 24, 312, 540, 30);
        status.Text = T("Нужен интернет. Используйте пустую папку сервера и пароль от 8 символов.",
            "Internet access required. Choose an empty server folder and a password of at least 8 characters.");
        Add(status, 24, 360, 545, 72);
        install.Text = T("Установить","Install");
        Add(install, 405, 442, 168, 40);
        AcceptButton = install;
        install.Click += Install;
        FormClosing += (s, args) => { args.Cancel = busy; };
    }

    void Add(Control control, int x, int y, int width, int height) {
        control.SetBounds(x, y, width, height);
        Controls.Add(control);
    }

    void Field(TextBox box, string label, int top, bool browse) {
        Add(new Label { Text = label }, 24, top + 3, 158, 30);
        Add(box, 182, top, browse ? 340 : 390, 30);
        if (!browse) return;
        var button = new Button { Text = "…", AccessibleName = label };
        Add(button, 528, top - 2, 45, 30);
        button.Click += delegate {
            using (var dialog = new FolderBrowserDialog { Description = label })
                if (dialog.ShowDialog(this) == DialogResult.OK) box.Text = dialog.SelectedPath;
        };
    }

    static void CheckPort(int value) {
        var listener = new TcpListener(IPAddress.Any, value);
        try { listener.ExclusiveAddressUse = true; listener.Start(); } finally { listener.Stop(); }
    }

    static string LocalFolder(string text) {
        if (text.Length < 3 || text[1] != ':' || text[2] != '\\' ||
            text.IndexOfAny(new [] {'"', '%', '!', '\r', '\n'}) >= 0)
            throw new IOException("Invalid local folder");
        return Path.GetFullPath(text);
    }

    static void Extract(string root) {
        Directory.CreateDirectory(root);
        var prefix = root.TrimEnd('\\') + "\\";
        using (var stream = Assembly.GetExecutingAssembly().GetManifestResourceStream("server.zip"))
        using (var zip = new ZipArchive(stream, ZipArchiveMode.Read)) {
            foreach (var item in zip.Entries) {
                var name = item.FullName.Substring(item.FullName.IndexOf('/') + 1);
                if (string.IsNullOrEmpty(name)) continue;
                var dest = Path.GetFullPath(Path.Combine(root, name));
                if (!dest.StartsWith(prefix, StringComparison.OrdinalIgnoreCase) || name.Contains(":"))
                    throw new InvalidDataException();
                if (name.EndsWith("/") || name.EndsWith("\\")) {
                    Directory.CreateDirectory(dest);
                    continue;
                }
                Directory.CreateDirectory(Path.GetDirectoryName(dest));
                item.ExtractToFile(dest, false);
            }
        }
    }

    static void Run(string root, string exe, string args, string secret = null) {
        var info = new ProcessStartInfo(exe, args) {
            WorkingDirectory = root, UseShellExecute = false, CreateNoWindow = true
        };
        foreach (var key in new [] { "INPX_BOOTSTRAP_ADMIN_PASSWORD", "PORT", "DATA_DIR", "SESSION_SECRET" })
            info.EnvironmentVariables.Remove(key);
        if (secret != null) info.EnvironmentVariables["INPX_BOOTSTRAP_ADMIN_PASSWORD"] = secret;
        bool installing = args.Contains("install.cmd");
        if (installing) info.RedirectStandardOutput = true;
        using (var proc = Process.Start(info)) {
            if (installing) {
                using (var log = new StreamWriter(Path.Combine(root, "install.log"), true))
                    log.Write(proc.StandardOutput.ReadToEnd());
            }
            proc.WaitForExit();
            if (proc.ExitCode != 0) throw new IOException(Path.GetFileName(exe) + " (" + proc.ExitCode + ")");
        }
    }

    async void Install(object sender, EventArgs args) {
        int value;
        if (password.Text.Trim().Length < 8 || password.Text != confirm.Text) {
            status.Text = T("Укажите одинаковые пароли от 8 символов.","Passwords must match and contain at least 8 characters."); return;
        }
        if (!int.TryParse(port.Text, out value) || value < 1 || value > 65535) {
            status.Text = T("Укажите порт от 1 до 65535.","Enter a port between 1 and 65535."); return;
        }
        string root = "", stage = "";
        bool extracted = false;
        try {
            root = LocalFolder(folder.Text.Trim());
            string dir = LocalFolder(data.Text.Trim());
            if (Directory.Exists(root) && Directory.EnumerateFileSystemEntries(root).Any())
                throw new IOException(T("Выберите пустую папку сервера.","Select an empty server folder."));
            if (File.Exists(Path.Combine(dir, "library.db")))
                throw new IOException(T("В этой папке уже есть база.","This folder already contains a database."));
            CheckPort(value);
            string secret = password.Text;
            busy = true;
            foreach (Control c in Controls) c.Enabled = c == status;
            stage = status.Text = T("Распаковка и установка зависимостей. Это может занять несколько минут…",
                                     "Extracting and installing dependencies. This may take a few minutes…");
            await Task.Run(() => {
                Extract(root);
                extracted = true;
                Directory.CreateDirectory(dir);
                using (var file = new FileStream(Path.Combine(root, ".env"), FileMode.CreateNew))
                using (var writer = new StreamWriter(file, new UTF8Encoding(false))) {
                    writer.WriteLine("PORT=" + value);
                    writer.WriteLine("DATA_DIR=\"" + dir.Replace('\\', '/') + "\"");
                }
                Run(root, Path.Combine(Environment.SystemDirectory, "cmd.exe"), "/d /c install.cmd --setup");
            });
            string node = Path.Combine(root, "runtime", "node.exe");
            if (!File.Exists(node)) node = "node.exe";
            stage = status.Text = T("Создание администратора…","Creating the administrator…");
            await Task.Run(() => Run(root, node, "scripts/setup-admin.mjs", secret));
            password.Clear(); confirm.Clear();
            if (startup.Checked) {
                stage = status.Text = T("Настройка автозапуска…","Configuring startup…");
                var shortcut = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Startup), "INPX Library Server.lnk");
                if (File.Exists(shortcut)) throw new IOException(T("Ярлык уже существует.","Shortcut already exists."));
                dynamic shell = Activator.CreateInstance(Type.GetTypeFromProgID("WScript.Shell"));
                dynamic link = shell.CreateShortcut(shortcut);
                link.TargetPath = Path.Combine(root, "start-server.cmd");
                link.WorkingDirectory = root;
                link.Arguments = "--background";
                link.WindowStyle = 7;
                link.Save();
            }
            if (launch.Checked) {
                stage = status.Text = T("Запуск сервера…", "Starting the server…");
                CheckPort(value);
                await Task.Run(() => Run(root, node, "scripts/server-control.js start"));
                Process.Start("http://localhost:" + value + "/login");
            }
            status.Text = T("Готово. Войдите как admin и пройдите мастер настройки. ", "Installed. Sign in as admin and follow the setup wizard. ") + "http://localhost:" + value;
        } catch (Exception ex) {
            status.Text = ex.Message + (extracted ? T(" Проверьте install.log и запустите install.cmd в папке сервера.", " Check install.log and run install.cmd in the server folder.") : "");
        } finally {
            busy = false;
            if (!extracted) foreach (Control c in Controls) c.Enabled = true;
            else {
                install.Click -= Install;
                install.Text = T("Закрыть","Close");
                install.Enabled = true;
                install.Click += delegate { Close(); };
            }
        }
    }
}
