// 脚手架+ v1.0.0 Launcher
// Build:
//   csc.exe /nologo /target:winexe /platform:x64 /optimize+ /out:性能模式—启动器.exe JiaoshoujiaLauncher.cs
//     /win32icon:性能模式—启动器.ico
//     /reference:System.Windows.Forms.dll /reference:System.Drawing.dll
//
// Responsibilities:
// - one row per isolated instance (userData + DSH_HOME + V8 heap + archive target)
// - launch the installed 脚手架+ with per-instance env and a heap js-flag
// - probe the runtime-granted heap limit before promising a number
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Globalization;
using System.IO;
using System.Net;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Windows.Forms;

[assembly: AssemblyTitle("性能模式—启动器")]
[assembly: AssemblyDescription("脚手架+ 性能模式启动器")]
[assembly: AssemblyProduct("脚手架+")]
[assembly: AssemblyVersion("1.0.1.0")]
[assembly: AssemblyFileVersion("1.0.1.0")]

internal static class JiaoshoujiaLauncher
{
    private const string ProductName = "脚手架+";
    // electron-builder uses the Unicode product name for the installed executable.
    private const string ExeName = "脚手架+";
    private const int HeapMinGB = 1;
    private const int HeapMaxGB = 16;
    private const int ArchiveMinGB = 16;
    private const int ArchiveMaxGB = 512;

    private static readonly string ConfigRoot = Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), ProductName, "launcher");
    private static readonly string ConfigFile = Path.Combine(ConfigRoot, "instances.tsv");
    // Keep instance DSH homes under the client's own data root instead of the
    // old product-name folder; the desktop process uses the same @Weng-ai tree.
    private static readonly string DataRoot = Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "@Weng-ai", "dsh-desktop");

    [DllImport("user32.dll")]
    private static extern bool SetProcessDPIAware();

    private sealed class Instance
    {
        public string Name;
        public int HeapGB = 8;
        public int ArchiveGB = 64;
        public string ExecutablePath = "";
        public string Mode = "standard";
    }

    private sealed class LauncherBridge
    {
        public string Origin = "";
        public string Token = "";
        public int Pid;
        public string InstanceId = "";
    }

    private static readonly List<Instance> Instances = new List<Instance>();
    private static ListView list;
    private static ComboBox heapBox;
    private static NumericUpDown archiveBox;
    private static TextBox pathBox;
    private static Label statusLabel;
    private static Label modeStatusLabel;
    private static Form mainForm;
    private static Timer modeTimer;
    private static readonly Dictionary<Control, float> OriginalFontSizes = new Dictionary<Control, float>();
    private static readonly Dictionary<string, Button> ModeButtons = new Dictionary<string, Button>();
    private static bool loading;
    private static bool modeBusy;
    private static bool modeSyncBusy;
    private static string requestedInstance = "";
    private static bool layoutScaling;
    private static Size layoutSize = Size.Empty;

    [STAThread]
    private static void Main(string[] args)
    {
        try { SetProcessDPIAware(); } catch { }
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        Directory.CreateDirectory(ConfigRoot);
        for (int i = 0; i < args.Length; i++)
        {
            if (string.Equals(args[i], "--instance", StringComparison.OrdinalIgnoreCase) && i + 1 < args.Length)
                requestedInstance = (args[i + 1] ?? "").Trim();
        }
        LoadInstances();
        mainForm = BuildWindow();
        Application.Run(mainForm);
    }

    private sealed class RatioLauncherForm : Form
    {
        private const int WmSizing = 0x0214;

        protected override void WndProc(ref Message message)
        {
            // Keep the whole window at 5:3 while an edge/corner is dragged.
            // The resize handler below scales the controls and their fonts by
            // the same factor, so a larger window does not leave tiny content.
            if (message.Msg == WmSizing)
            {
                int edge = message.WParam.ToInt32();
                int left = Marshal.ReadInt32(message.LParam, 0);
                int top = Marshal.ReadInt32(message.LParam, 4);
                int right = Marshal.ReadInt32(message.LParam, 8);
                int bottom = Marshal.ReadInt32(message.LParam, 12);
                int width = right - left;
                int height = bottom - top;
                if (edge == 1 || edge == 2)
                {
                    height = (int)Math.Round(width * 3.0 / 5.0);
                    if (edge == 1) right = left + width;
                    else left = right - width;
                    bottom = top + height;
                }
                else
                {
                    width = (int)Math.Round(height * 5.0 / 3.0);
                    if (edge == 3 || edge == 4 || edge == 5) left = right - width;
                    else right = left + width;
                }
                Marshal.WriteInt32(message.LParam, 0, left);
                Marshal.WriteInt32(message.LParam, 4, top);
                Marshal.WriteInt32(message.LParam, 8, right);
                Marshal.WriteInt32(message.LParam, 12, bottom);
                message.Result = (IntPtr)1;
                return;
            }
            base.WndProc(ref message);
        }
    }

    private static void ScaleWindowContents(Control parent, float factor)
    {
        foreach (Control control in parent.Controls)
        {
            if (!OriginalFontSizes.ContainsKey(control)) OriginalFontSizes[control] = control.Font.Size;
            control.Font = new Font(control.Font.FontFamily, OriginalFontSizes[control] * factor, control.Font.Style);
            ScaleWindowContents(control, factor);
        }
    }

    private static Form BuildWindow()
    {
        Form form = new RatioLauncherForm();
        form.Text = "性能模式—启动器 v1.0.1";
        // Keep the launcher inside the usable screen at 150%/200% Windows DPI.
        // The previous DPI auto-scaling made the design wider than a
        // 1600px desktop and clipped the right-hand instance panel.
        form.AutoScaleMode = AutoScaleMode.None;
        // The launcher is 1000x600 by default. Its resize window message
        // preserves the same aspect ratio during edge/corner dragging.
        form.Width = 1000;
        form.Height = 600;
        form.MinimumSize = new Size(760, 456);
        form.StartPosition = FormStartPosition.CenterScreen;
        form.Font = new Font("Microsoft YaHei UI", 9F);

        Label title = new Label();
        title.Text = "多实例 / 多堆 / 动态隔离";
        title.Font = new Font("Microsoft YaHei UI", 14F, FontStyle.Bold);
        title.SetBounds(16, 12, 500, 30);
        form.Controls.Add(title);

        Label hint = new Label();
        hint.Text = "每个实例拥有独立 userData、DSH_HOME 与 Host V8 堆；V8 堆上限 1–16 GiB，16–512 GiB 是磁盘会话档案目标。";
        hint.ForeColor = Color.DimGray;
        hint.SetBounds(18, 44, 800, 22);
        form.Controls.Add(hint);

        list = new ListView();
        list.View = View.Details;
        list.FullRowSelect = true;
        list.HideSelection = false;
        list.SetBounds(16, 74, 520, 330);
        list.Columns.Add("实例", 140);
        list.Columns.Add("V8 堆", 80);
        list.Columns.Add("档案目标", 100);
        list.Columns.Add("模式", 64);
        list.Columns.Add("状态", 116);
        list.SelectedIndexChanged += delegate { ShowSelected(); };
        form.Controls.Add(list);

        Panel side = new Panel();
        side.SetBounds(552, 74, 280, 330);
        side.BorderStyle = BorderStyle.FixedSingle;
        form.Controls.Add(side);

        Label nameLabel = new Label();
        nameLabel.Text = "实例名（字母/数字/-/_）";
        nameLabel.SetBounds(12, 12, 250, 20);
        side.Controls.Add(nameLabel);

        TextBox nameBox = new TextBox();
        nameBox.SetBounds(12, 34, 250, 24);
        nameBox.Name = "nameBox";
        side.Controls.Add(nameBox);

        Label heapLabel = new Label();
        heapLabel.Text = "V8 堆上限";
        heapLabel.SetBounds(12, 66, 120, 20);
        side.Controls.Add(heapLabel);

        heapBox = new ComboBox();
        heapBox.DropDownStyle = ComboBoxStyle.DropDownList;
        heapBox.SetBounds(12, 88, 120, 24);
        heapBox.Items.AddRange(new object[] { 8, 12, 16 });
        heapBox.SelectedIndex = 0;
        side.Controls.Add(heapBox);

        Label archiveLabel = new Label();
        archiveLabel.Text = "磁盘档案目标 (GiB)";
        archiveLabel.SetBounds(142, 66, 130, 20);
        side.Controls.Add(archiveLabel);

        archiveBox = new NumericUpDown();
        archiveBox.SetBounds(142, 88, 120, 24);
        archiveBox.Minimum = ArchiveMinGB;
        archiveBox.Maximum = ArchiveMaxGB;
        archiveBox.Value = 64;
        side.Controls.Add(archiveBox);

        Label pathLabel = new Label();
        pathLabel.Text = "客户端可执行文件";
        pathLabel.SetBounds(12, 122, 250, 20);
        side.Controls.Add(pathLabel);

        pathBox = new TextBox();
        pathBox.SetBounds(12, 144, 190, 24);
        side.Controls.Add(pathBox);

        Button browse = new Button();
        browse.Text = "浏览";
        browse.SetBounds(206, 143, 56, 26);
        browse.Click += delegate { BrowseExecutable(); };
        side.Controls.Add(browse);

        Button probe = new Button();
        probe.Text = "探测实测堆上限";
        probe.SetBounds(12, 180, 250, 30);
        probe.Click += delegate { ProbeHeap(); };
        side.Controls.Add(probe);

        Button add = new Button();
        add.Text = "新建 / 保存实例";
        add.SetBounds(12, 220, 250, 30);
        add.Click += delegate { SaveFromForm(); };
        side.Controls.Add(add);

        Button launch = new Button();
        launch.Text = "启动所选实例";
        launch.SetBounds(12, 258, 250, 34);
        launch.Font = new Font("Microsoft YaHei UI", 9F, FontStyle.Bold);
        launch.Click += delegate { LaunchSelected(); };
        side.Controls.Add(launch);

        Button remove = new Button();
        remove.Text = "删除所选实例";
        remove.SetBounds(12, 298, 250, 26);
        remove.ForeColor = Color.Firebrick;
        remove.Click += delegate { RemoveSelected(); };
        side.Controls.Add(remove);

        Panel modePanel = new Panel();
        modePanel.SetBounds(16, 414, 816, 92);
        modePanel.BorderStyle = BorderStyle.FixedSingle;
        form.Controls.Add(modePanel);

        Label modeTitle = new Label();
        modeTitle.Text = "运行模式";
        modeTitle.Font = new Font("Microsoft YaHei UI", 10F, FontStyle.Bold);
        modeTitle.SetBounds(12, 8, 100, 22);
        modePanel.Controls.Add(modeTitle);

        modeStatusLabel = new Label();
        modeStatusLabel.Text = "正在读取客户端真实模式…";
        modeStatusLabel.ForeColor = Color.DimGray;
        modeStatusLabel.SetBounds(112, 9, 690, 20);
        modePanel.Controls.Add(modeStatusLabel);

        AddModeButton(modePanel, "hibernate", "休眠", 12);
        AddModeButton(modePanel, "standard", "标准", 178);
        AddModeButton(modePanel, "performance", "性能", 344);

        Label modeHint = new Label();
        modeHint.Text = "点击切换的是正在运行的客户端真实模式；未检测到客户端时只显示状态，不会伪造切换。";
        modeHint.ForeColor = Color.DimGray;
        modeHint.SetBounds(12, 62, 790, 18);
        modePanel.Controls.Add(modeHint);

        statusLabel = new Label();
        statusLabel.SetBounds(16, 516, 816, 54);
        statusLabel.ForeColor = Color.DimGray;
        form.Controls.Add(statusLabel);

        form.FormClosing += delegate { SaveInstances(); if (modeTimer != null) modeTimer.Stop(); };
        layoutSize = form.Size;
        form.Resize += delegate
        {
            if (layoutScaling || form.WindowState == FormWindowState.Minimized || layoutSize.IsEmpty) return;
            if (form.Size == layoutSize) return;
            float factor = form.Width / (float)layoutSize.Width;
            if (factor <= 0) return;
            layoutScaling = true;
            try
            {
                foreach (Control control in form.Controls) control.Scale(new SizeF(factor, factor));
                foreach (ColumnHeader column in list.Columns)
                    column.Width = Math.Max(20, (int)Math.Round(column.Width * factor));
                ScaleWindowContents(form, factor);
                layoutSize = form.Size;
            }
            finally { layoutScaling = false; }
        };
        ReloadList();
        SelectRequestedInstance();
        modeTimer = new Timer();
        modeTimer.Interval = 4000;
        modeTimer.Tick += delegate { SyncModeStatus(); };
        modeTimer.Start();
        SyncModeStatus();
        return form;
    }

    private static void AddModeButton(Panel panel, string mode, string label, int x)
    {
        Button button = new Button();
        button.Text = label;
        button.Tag = mode;
        button.SetBounds(x, 30, 154, 30);
        button.FlatStyle = FlatStyle.Flat;
        button.FlatAppearance.BorderSize = 1;
        button.TextImageRelation = TextImageRelation.ImageBeforeText;
        button.ImageAlign = ContentAlignment.MiddleLeft;
        button.TextAlign = ContentAlignment.MiddleCenter;
        button.Image = BuildModeIcon(mode, 22);
        button.Click += delegate { SwitchMode(mode); };
        ModeButtons[mode] = button;
        panel.Controls.Add(button);
    }

    private static string NormalizeMode(string mode)
    {
        string value = (mode ?? "").Trim().ToLowerInvariant();
        if (value == "hibernate" || value == "performance" || value == "standard") return value;
        return "standard";
    }

    private static string ModeLabel(string mode)
    {
        switch (NormalizeMode(mode))
        {
            case "hibernate": return "休眠";
            case "performance": return "性能";
            default: return "标准";
        }
    }

    private static Color ModeColor(string mode)
    {
        switch (NormalizeMode(mode))
        {
            case "hibernate": return Color.FromArgb(21, 128, 61);
            case "performance": return Color.FromArgb(194, 65, 12);
            default: return Color.FromArgb(29, 78, 216);
        }
    }

    private static Color ModeSoft(string mode)
    {
        switch (NormalizeMode(mode))
        {
            case "hibernate": return Color.FromArgb(220, 252, 231);
            case "performance": return Color.FromArgb(255, 237, 213);
            default: return Color.FromArgb(219, 234, 254);
        }
    }

    private static void ApplyModeButtons(string current)
    {
        string mode = NormalizeMode(current);
        foreach (KeyValuePair<string, Button> pair in ModeButtons)
        {
            bool active = pair.Key == mode;
            Button button = pair.Value;
            button.BackColor = active ? ModeSoft(pair.Key) : Color.White;
            button.ForeColor = active ? ModeColor(pair.Key) : Color.DimGray;
            button.FlatAppearance.BorderColor = active ? ModeColor(pair.Key) : Color.Gainsboro;
            button.Font = new Font("Microsoft YaHei UI", 9F, active ? FontStyle.Bold : FontStyle.Regular);
            button.Enabled = !modeBusy;
        }
    }

    private static Image BuildModeIcon(string mode, int size)
    {
        Bitmap bitmap = new Bitmap(size, size);
        using (Graphics graphics = Graphics.FromImage(bitmap))
        {
            graphics.SmoothingMode = SmoothingMode.AntiAlias;
            graphics.Clear(Color.Transparent);
            Color color = ModeColor(mode);
            using (SolidBrush brush = new SolidBrush(color))
            using (Pen pen = new Pen(color, 2F))
            {
                if (NormalizeMode(mode) == "performance")
                {
                    graphics.TranslateTransform(size / 2F, size / 2F);
                    graphics.RotateTransform(-18F);
                    graphics.TranslateTransform(-size / 2F, -size / 2F);
                }
                using (GraphicsPath body = new GraphicsPath())
                {
                    body.AddEllipse(3, 7, size - 6, size - 12);
                    body.AddPolygon(new PointF[]
                    {
                        new PointF(4, 10), new PointF(0, 6), new PointF(1, 14)
                    });
                    body.AddPolygon(new PointF[]
                    {
                        new PointF(size * 0.45F, 7), new PointF(size * 0.55F, 1), new PointF(size * 0.63F, 8)
                    });
                    graphics.FillPath(brush, body);
                }
                using (SolidBrush white = new SolidBrush(Color.White))
                {
                    graphics.FillEllipse(white, size - 9, 12, 3, 3);
                }
                if (NormalizeMode(mode) == "hibernate")
                {
                    graphics.DrawLine(pen, size - 9, 13, size - 5, 13);
                    graphics.DrawString("z", new Font("Segoe UI", 6F, FontStyle.Bold), brush, size - 8, 1);
                    graphics.DrawString("z", new Font("Segoe UI", 8F, FontStyle.Bold), brush, size - 4, -3);
                }
                if (NormalizeMode(mode) == "performance")
                {
                    graphics.ResetTransform();
                    using (Pen speed = new Pen(color, 2F))
                    {
                        speed.StartCap = LineCap.Round;
                        speed.EndCap = LineCap.Round;
                        graphics.DrawLine(speed, 1, 6, 9, 6);
                        graphics.DrawLine(speed, 0, 11, 7, 11);
                        graphics.DrawLine(speed, 2, 16, 8, 16);
                    }
                }
            }
        }
        return bitmap;
    }

    private static LauncherBridge ReadBridge(string instanceName)
    {
        string[] paths = new string[]
        {
            Path.Combine(DataRoot, "instances", instanceName ?? "", "launcher-bridge.json"),
            Path.Combine(DataRoot, "launcher-bridge.json")
        };
        for (int i = 0; i < paths.Length; i++)
        {
            try
            {
                if (!File.Exists(paths[i])) continue;
                string json = File.ReadAllText(paths[i], Encoding.UTF8);
                LauncherBridge bridge = new LauncherBridge();
                bridge.Origin = JsonString(json, "origin");
                bridge.Token = JsonString(json, "token");
                bridge.InstanceId = JsonString(json, "instanceId");
                int pid;
                if (!int.TryParse(JsonString(json, "pid"), out pid)) pid = 0;
                bridge.Pid = pid;
                if (string.IsNullOrEmpty(bridge.Origin)) continue;
                if (i == 1 && !string.IsNullOrEmpty(bridge.InstanceId) &&
                    !string.Equals(bridge.InstanceId, instanceName, StringComparison.OrdinalIgnoreCase)) continue;
                if (pid > 0 && !ProcessAlive(pid)) continue;
                return bridge;
            }
            catch { }
        }
        return null;
    }

    private static bool ProcessAlive(int pid)
    {
        try
        {
            Process process = Process.GetProcessById(pid);
            return !process.HasExited;
        }
        catch { return false; }
    }

    private static string JsonString(string json, string key)
    {
        if (string.IsNullOrEmpty(json)) return "";
        Match match = Regex.Match(json, "\"" + Regex.Escape(key) + "\"\\s*:\\s*\"((?:\\\\.|[^\"\\\\])*)\"");
        if (!match.Success) return "";
        return Regex.Unescape(match.Groups[1].Value);
    }

    private static string ErrorJson(string message)
    {
        return "{\"error\":\"" + (message ?? "").Replace("\\", "\\\\").Replace("\"", "\\\"") + "\"}";
    }

    private static string HttpJson(string method, string url, string token, string body, out int status)
    {
        status = 0;
        try
        {
            HttpWebRequest request = (HttpWebRequest)WebRequest.Create(url);
            request.Method = method;
            request.Timeout = 15000;
            request.ReadWriteTimeout = 15000;
            request.ContentType = "application/json";
            request.Accept = "application/json";
            if (!string.IsNullOrEmpty(token)) request.Headers["x-fang-auth"] = token;
            if (body != null)
            {
                byte[] bytes = Encoding.UTF8.GetBytes(body);
                request.ContentLength = bytes.Length;
                using (Stream stream = request.GetRequestStream()) stream.Write(bytes, 0, bytes.Length);
            }
            using (HttpWebResponse response = (HttpWebResponse)request.GetResponse())
            using (StreamReader reader = new StreamReader(response.GetResponseStream(), Encoding.UTF8))
            {
                status = (int)response.StatusCode;
                return reader.ReadToEnd();
            }
        }
        catch (WebException error)
        {
            HttpWebResponse response = error.Response as HttpWebResponse;
            if (response != null)
            {
                status = (int)response.StatusCode;
                try
                {
                    using (StreamReader reader = new StreamReader(response.GetResponseStream(), Encoding.UTF8))
                        return reader.ReadToEnd();
                }
                finally { response.Close(); }
            }
            return ErrorJson(error.Message);
        }
        catch (Exception error)
        {
            return ErrorJson(error.Message);
        }
    }

    private static void SwitchMode(string mode)
    {
        if (modeBusy || list.SelectedItems.Count == 0) return;
        Instance item = (Instance)list.SelectedItems[0].Tag;
        LauncherBridge bridge = ReadBridge(item.Name);
        if (bridge == null)
        {
            modeStatusLabel.Text = "未检测到运行中的客户端；请先启动所选实例，再切换运行模式。";
            return;
        }
        modeBusy = true;
        ApplyModeButtons(item.Mode);
        modeStatusLabel.Text = "正在切换到「" + ModeLabel(mode) + "」…";
        string instanceName = item.Name;
        System.Threading.ThreadPool.QueueUserWorkItem(delegate
        {
            int status;
            string json = HttpJson("POST", bridge.Origin + "/fang/api/dsh-mode", bridge.Token,
                "{\"mode\":\"" + NormalizeMode(mode) + "\"}", out status);
            if (mainForm == null || mainForm.IsDisposed) return;
            try
            {
                mainForm.BeginInvoke(new Action(delegate { FinishModeSwitch(instanceName, mode, json, status); }));
            }
            catch { modeBusy = false; }
        });
    }

    private static void FinishModeSwitch(string instanceName, string target, string json, int status)
    {
        modeBusy = false;
        string error = JsonString(json, "error");
        if (status >= 200 && status < 300 && string.IsNullOrEmpty(error))
        {
            Instance item = Find(instanceName);
            if (item != null)
            {
                item.Mode = NormalizeMode(JsonString(json, "mode"));
                SaveInstances();
                UpdateInstanceRow(item);
                ApplyModeButtons(item.Mode);
            }
            modeStatusLabel.Text = "已切换到「" + ModeLabel(target) + "」；客户端右下角按钮会按真实状态更新。";
            SetStatus("模式切换完成：" + ModeLabel(target) + "。");
            return;
        }
        if (error == "administrator-required")
            modeStatusLabel.Text = "切换失败：需要以管理员身份启动客户端（休眠/性能模式需要管理员）。";
        else if (error == "helper-unavailable")
            modeStatusLabel.Text = "切换失败：当前客户端缺少三态模式 helper。";
        else if (!string.IsNullOrEmpty(error))
            modeStatusLabel.Text = "切换失败：" + error;
        else
            modeStatusLabel.Text = "切换失败：HTTP " + status.ToString(CultureInfo.InvariantCulture);
        ApplyModeButtons(Find(instanceName) == null ? "standard" : Find(instanceName).Mode);
    }

    private static void SyncModeStatus()
    {
        if (modeBusy || modeSyncBusy || list == null || list.SelectedItems.Count == 0) return;
        Instance item = (Instance)list.SelectedItems[0].Tag;
        LauncherBridge bridge = ReadBridge(item.Name);
        if (bridge == null)
        {
            modeStatusLabel.Text = "未检测到运行中的客户端；启动实例后可读取真实模式。";
            return;
        }
        modeSyncBusy = true;
        string instanceName = item.Name;
        System.Threading.ThreadPool.QueueUserWorkItem(delegate
        {
            int status;
            string json = HttpJson("GET", bridge.Origin + "/fang/api/dsh-mode", bridge.Token, null, out status);
            if (mainForm == null || mainForm.IsDisposed) return;
            try
            {
                mainForm.BeginInvoke(new Action(delegate { ApplyModeStatus(instanceName, json, status); }));
            }
            catch { }
            finally { modeSyncBusy = false; }
        });
    }

    private static void ApplyModeStatus(string instanceName, string json, int status)
    {
        if (modeBusy) return;
        string error = JsonString(json, "error");
        if (status < 200 || status >= 300 || !string.IsNullOrEmpty(error))
        {
            modeStatusLabel.Text = "读取模式失败：" + (string.IsNullOrEmpty(error) ? "HTTP " + status.ToString(CultureInfo.InvariantCulture) : error);
            return;
        }
        if (json.IndexOf("\"supported\":true", StringComparison.OrdinalIgnoreCase) < 0)
        {
            modeStatusLabel.Text = "当前客户端不支持三态模式（需 Windows 母体且 helper 可用）。";
            return;
        }
        string mode = NormalizeMode(JsonString(json, "mode"));
        string phase = JsonString(json, "phase");
        Instance item = Find(instanceName);
        if (item != null && NormalizeMode(item.Mode) != mode)
        {
            item.Mode = mode;
            SaveInstances();
            UpdateInstanceRow(item);
        }
        ApplyModeButtons(mode);
        modeStatusLabel.Text = "当前：" + ModeLabel(mode) + (phase == "applying" ? "（切换中…）" : "；点击上方按钮切换");
    }

    private static void UpdateInstanceRow(Instance item)
    {
        if (list == null || item == null) return;
        for (int i = 0; i < list.Items.Count; i++)
        {
            if (object.ReferenceEquals(list.Items[i].Tag, item))
            {
                list.Items[i].SubItems[3].Text = ModeLabel(item.Mode);
                list.Items[i].SubItems[4].Text = File.Exists(item.ExecutablePath) ? "就绪" : "缺少可执行文件";
                return;
            }
        }
    }

    private static void SelectRequestedInstance()
    {
        if (!string.IsNullOrEmpty(requestedInstance)) SelectByName(requestedInstance);
    }

    private static void ReloadList()
    {
        loading = true;
        list.Items.Clear();
        for (int i = 0; i < Instances.Count; i++)
        {
            Instance item = Instances[i];
            ListViewItem row = new ListViewItem(item.Name);
            row.SubItems.Add(item.HeapGB + " GiB");
            row.SubItems.Add(item.ArchiveGB + " GiB");
            row.SubItems.Add(ModeLabel(item.Mode));
            row.SubItems.Add(File.Exists(item.ExecutablePath) ? "就绪" : "缺少可执行文件");
            row.Tag = item;
            list.Items.Add(row);
        }
        loading = false;
        if (list.Items.Count > 0) list.Items[0].Selected = true;
    }

    private static void ShowSelected()
    {
        if (loading || list.SelectedItems.Count == 0) return;
        Instance item = (Instance)list.SelectedItems[0].Tag;
        TextBox nameBox = (TextBox)list.Parent.Controls.Find("nameBox", true)[0];
        nameBox.Text = item.Name;
        heapBox.SelectedItem = item.HeapGB;
        if (heapBox.SelectedIndex < 0) heapBox.SelectedIndex = 0;
        archiveBox.Value = Math.Max(ArchiveMinGB, Math.Min(ArchiveMaxGB, item.ArchiveGB));
        pathBox.Text = item.ExecutablePath;
        ApplyModeButtons(item.Mode);
        SyncModeStatus();
    }

    private static void SaveFromForm()
    {
        TextBox nameBox = (TextBox)list.Parent.Controls.Find("nameBox", true)[0];
        string name = (nameBox.Text ?? "").Trim();
        if (!Regex.IsMatch(name, "^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$"))
        {
            MessageBox.Show("实例名只能使用字母、数字、- 和 _，且以字母或数字开头（最多 32 字符）。", ProductName,
                MessageBoxButtons.OK, MessageBoxIcon.Warning);
            return;
        }
        Instance existing = Find(name);
        if (existing == null)
        {
            existing = new Instance();
            existing.Name = name;
            Instances.Add(existing);
        }
        existing.HeapGB = Convert.ToInt32(heapBox.SelectedItem, CultureInfo.InvariantCulture);
        existing.ArchiveGB = Decimal.ToInt32(archiveBox.Value);
        existing.ExecutablePath = (pathBox.Text ?? "").Trim();
        SaveInstances();
        ReloadList();
        SelectByName(name);
        SetStatus("已保存实例 " + name + "：V8 堆 " + existing.HeapGB + " GiB，档案目标 " + existing.ArchiveGB + " GiB。");
    }

    private static void RemoveSelected()
    {
        if (list.SelectedItems.Count == 0) return;
        Instance item = (Instance)list.SelectedItems[0].Tag;
        if (MessageBox.Show("删除实例配置 " + item.Name + "？不会删除已有 DSH_HOME 数据。", ProductName,
            MessageBoxButtons.OKCancel, MessageBoxIcon.Question) != DialogResult.OK) return;
        Instances.Remove(item);
        SaveInstances();
        ReloadList();
        SetStatus("已删除实例配置 " + item.Name + "（数据目录保留）。");
    }

    private static void LaunchSelected()
    {
        if (list.SelectedItems.Count == 0) return;
        Instance item = (Instance)list.SelectedItems[0].Tag;
        string exe = ResolveExecutable(item.ExecutablePath);
        if (exe == null)
        {
            MessageBox.Show("找不到 脚手架+ 可执行文件。请在右侧选择安装目录下的 脚手架+.exe。", ProductName,
                MessageBoxButtons.OK, MessageBoxIcon.Warning);
            return;
        }
        try
        {
            ProcessStartInfo start = new ProcessStartInfo(exe);
            start.UseShellExecute = false;
            start.Arguments = "--js-flags=--max-old-space-size=" + (item.HeapGB * 1024).ToString(CultureInfo.InvariantCulture);
            start.EnvironmentVariables["JIAOSHOUJIA_INSTANCE_ID"] = item.Name;
            start.EnvironmentVariables["JIAOSHOUJIA_HEAP_GB"] = item.HeapGB.ToString(CultureInfo.InvariantCulture);
            start.EnvironmentVariables["JIAOSHOUJIA_ARCHIVE_GB"] = item.ArchiveGB.ToString(CultureInfo.InvariantCulture);
            start.EnvironmentVariables["DSH_HOME"] = Path.Combine(DataRoot, "instances", item.Name, "dsh-home");
            Process process = Process.Start(start);
            SetStatus("已启动实例 " + item.Name + "（PID " + (process == null ? "?" : process.Id.ToString()) +
                "）。默认以普通权限运行；三态冻结需手动以管理员身份启动。");
        }
        catch (Exception error)
        {
            MessageBox.Show("启动失败：" + error.Message, ProductName, MessageBoxButtons.OK, MessageBoxIcon.Error);
        }
    }

    private static void BrowseExecutable()
    {
        OpenFileDialog dialog = new OpenFileDialog();
        dialog.Filter = "脚手架+ (" + ExeName + ".exe)|" + ExeName + ".exe|可执行文件 (*.exe)|*.exe";
        dialog.Title = "选择 " + ExeName + ".exe";
        if (dialog.ShowDialog() == DialogResult.OK) pathBox.Text = dialog.FileName;
    }

    private static void ProbeHeap()
    {
        string exe = ResolveExecutable(pathBox.Text);
        if (exe == null)
        {
            MessageBox.Show("请先选择 脚手架+.exe，才能探测它真实授予的堆上限。", ProductName,
                MessageBoxButtons.OK, MessageBoxIcon.Warning);
            return;
        }
        int heap = Convert.ToInt32(heapBox.SelectedItem, CultureInfo.InvariantCulture);
        string scriptPath = Path.Combine(Path.GetTempPath(), "jiaoshoujia-heap-probe-" + Guid.NewGuid().ToString("N") + ".cjs");
        try
        {
            File.WriteAllText(scriptPath,
                "const v8=require('node:v8');const s=v8.getHeapStatistics();" +
                "process.stdout.write(JSON.stringify({limit:s.heap_size_limit,runtime:process.versions.electron||process.version}));",
                new UTF8Encoding(false));
            ProcessStartInfo start = new ProcessStartInfo(exe);
            start.UseShellExecute = false;
            start.RedirectStandardOutput = true;
            start.RedirectStandardError = true;
            start.CreateNoWindow = true;
            start.Arguments = "--max-old-space-size=" + (heap * 1024).ToString(CultureInfo.InvariantCulture) + " \"" + scriptPath + "\"";
            start.EnvironmentVariables["ELECTRON_RUN_AS_NODE"] = "1";
            using (Process process = Process.Start(start))
            {
                string output = process.StandardOutput.ReadToEnd();
                string error = process.StandardError.ReadToEnd();
                process.WaitForExit(20000);
                if (process.HasExited == false)
                {
                    try { process.Kill(); } catch { }
                    SetStatus("探测超时：运行时 20 秒内没有返回 heap_size_limit。");
                    return;
                }
                if (process.ExitCode != 0 || output.Trim().Length == 0)
                {
                    SetStatus("探测失败（exit " + process.ExitCode + "）：" + Trim(error, 300));
                    return;
                }
                double limitGB = ParseLimitGB(output);
                if (limitGB <= 0)
                {
                    SetStatus("探测输出无法解析：" + Trim(output, 300));
                    return;
                }
                string verdict = limitGB + 0.05 < heap
                    ? "低于请求的 " + heap + " GiB：运行时存在钳制，界面应按 " + limitGB.ToString("0.##", CultureInfo.InvariantCulture) + " GiB 显示。"
                    : "与请求一致。";
                SetStatus("实测 heap_size_limit = " + limitGB.ToString("0.##", CultureInfo.InvariantCulture) + " GiB；" + verdict);
            }
        }
        catch (Exception error)
        {
            SetStatus("探测失败：" + error.Message);
        }
        finally
        {
            try { File.Delete(scriptPath); } catch { }
        }
    }

    private static double ParseLimitGB(string json)
    {
        Match match = Regex.Match(json, "\"limit\"\\s*:\\s*(\\d+)");
        if (!match.Success) return 0;
        long bytes;
        if (!long.TryParse(match.Groups[1].Value, out bytes)) return 0;
        return Math.Round(bytes / 1073741824.0, 2);
    }

    private static string ResolveExecutable(string configured)
    {
        if (!string.IsNullOrEmpty(configured) && File.Exists(configured)) return configured;
        string[] candidates = new string[]
        {
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Programs", ProductName, ExeName + ".exe"),
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Programs", ExeName, ExeName + ".exe"),
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), ProductName, ExeName + ".exe"),
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), ExeName, ExeName + ".exe"),
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86), ProductName, ExeName + ".exe"),
            Path.Combine(AppDomain.CurrentDomain.BaseDirectory, ExeName + ".exe"),
            Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "..", ExeName + ".exe")
        };
        for (int i = 0; i < candidates.Length; i++)
        {
            string full = Path.GetFullPath(candidates[i]);
            if (File.Exists(full)) return full;
        }
        return null;
    }

    private static Instance Find(string name)
    {
        for (int i = 0; i < Instances.Count; i++)
            if (string.Equals(Instances[i].Name, name, StringComparison.OrdinalIgnoreCase)) return Instances[i];
        return null;
    }

    private static void SelectByName(string name)
    {
        for (int i = 0; i < list.Items.Count; i++)
        {
            Instance item = (Instance)list.Items[i].Tag;
            if (string.Equals(item.Name, name, StringComparison.OrdinalIgnoreCase))
            {
                list.Items[i].Selected = true;
                list.Items[i].Focused = true;
                return;
            }
        }
    }

    private static void LoadInstances()
    {
        try
        {
            if (File.Exists(ConfigFile))
            {
                string[] lines = File.ReadAllLines(ConfigFile, Encoding.UTF8);
                for (int i = 0; i < lines.Length; i++)
                {
                    if (lines[i].Trim().Length == 0 || lines[i].StartsWith("#")) continue;
                    string[] parts = lines[i].Split('\t');
                    if (parts.Length < 4) continue;
                    Instance item = new Instance();
                    item.Name = parts[0];
                    int heap;
                    int archive;
                    item.HeapGB = int.TryParse(parts[1], out heap) ? Math.Max(HeapMinGB, Math.Min(HeapMaxGB, heap)) : 8;
                    item.ArchiveGB = int.TryParse(parts[2], out archive) ? Math.Max(ArchiveMinGB, Math.Min(ArchiveMaxGB, archive)) : 64;
                    item.ExecutablePath = parts[3];
                    item.Mode = parts.Length > 4 ? NormalizeMode(parts[4]) : "standard";
                    Instances.Add(item);
                }
            }
        }
        catch { }
        if (Instances.Count == 0)
        {
            Instance primary = new Instance();
            primary.Name = "main";
            primary.HeapGB = 8;
            primary.ArchiveGB = 64;
            Instances.Add(primary);
        }
    }

    private static void SaveInstances()
    {
        try
        {
            Directory.CreateDirectory(ConfigRoot);
            StringBuilder text = new StringBuilder();
            text.AppendLine("# " + ProductName + " Launcher instances: name<TAB>heapGB<TAB>archiveGB<TAB>executable");
            for (int i = 0; i < Instances.Count; i++)
            {
                Instance item = Instances[i];
                text.Append(item.Name).Append('\t')
                    .Append(item.HeapGB.ToString(CultureInfo.InvariantCulture)).Append('\t')
                    .Append(item.ArchiveGB.ToString(CultureInfo.InvariantCulture)).Append('\t')
                    .Append(item.ExecutablePath ?? "").Append('\t')
                    .Append(NormalizeMode(item.Mode)).AppendLine();
            }
            File.WriteAllText(ConfigFile, text.ToString(), new UTF8Encoding(false));
        }
        catch (Exception error)
        {
            SetStatus("保存实例配置失败：" + error.Message);
        }
    }

    private static void SetStatus(string text)
    {
        statusLabel.Text = text;
    }

    private static string Trim(string value, int max)
    {
        if (string.IsNullOrEmpty(value)) return "";
        return value.Length <= max ? value : value.Substring(0, max) + "…";
    }
}


