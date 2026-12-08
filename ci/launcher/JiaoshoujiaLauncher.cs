// 脚手架+ v1.5.0 Launcher
// Build:
//   csc.exe /nologo /target:winexe /platform:x64 /optimize+ /out:性能模式—启动器.exe JiaoshoujiaLauncher.cs
//     /win32icon:性能模式—启动器.ico
//     /reference:System.Windows.Forms.dll /reference:System.Drawing.dll /reference:System.Management.dll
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
using System.Management;
using System.Net;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Windows.Forms;

[assembly: AssemblyTitle("性能模式—启动器")]
[assembly: AssemblyDescription("脚手架+ 性能模式启动器")]
[assembly: AssemblyProduct("脚手架+")]
[assembly: AssemblyVersion("1.5.0.0")]
[assembly: AssemblyFileVersion("1.5.0.0")]

internal static class JiaoshoujiaLauncher
{
    private const string ProductName = "脚手架+";
    // The installer keeps the upstream executable filename; product branding lives in productName.
    private const string ExeName = "DeepSeek Harness";
    private const int HeapMinGB = 1;
    // The Electron main process and the Host child accept 1..16 GiB. The UI
    // must not promise the Fang worker's separate 1..512 GiB range.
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

    [DllImport("user32.dll")]
    private static extern bool ReleaseCapture();

    [DllImport("user32.dll")]
    private static extern IntPtr SendMessage(IntPtr hWnd, int message, IntPtr wParam, IntPtr lParam);

    private const int WmNcLButtonDown = 0x00A1;
    private const int HtCaption = 2;

    [StructLayout(LayoutKind.Sequential)]
    private sealed class MemoryStatusEx
    {
        public uint Length = (uint)Marshal.SizeOf(typeof(MemoryStatusEx));
        public uint MemoryLoad;
        public ulong TotalPhysical;
        public ulong AvailablePhysical;
        public ulong TotalPageFile;
        public ulong AvailablePageFile;
        public ulong TotalVirtual;
        public ulong AvailableVirtual;
        public ulong AvailableExtendedVirtual;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GlobalMemoryStatusEx(MemoryStatusEx status);

    private sealed class RepairForm : Form
    {
        private readonly Instance instance;
        private readonly string executablePath;
        private readonly TextBox reportBox;
        private readonly Label summaryLabel;
        private readonly Label statusLabel;
        private readonly CheckBox onlineCheck;
        private readonly Button scanButton;
        private readonly Button repairButton;
        private readonly Button monitorButton;
        private readonly Button openButton;
        private readonly Button closeButton;
        private bool busy;
        private bool canRepair;
        private string reportPath = "";
        private string reportDir = "";

        public RepairForm(Instance item, string exe)
        {
            instance = item;
            executablePath = exe;
            Text = "DSH 客户端一键修复 — " + item.Name;
            StartPosition = FormStartPosition.CenterParent;
            FormBorderStyle = FormBorderStyle.Sizable;
            MinimizeBox = false;
            MaximizeBox = true;
            ShowInTaskbar = false;
            Width = S(920);
            Height = S(700);
            MinimumSize = new Size(S(760), S(520));
            Font = NF(9F, FontStyle.Regular);

            TableLayoutPanel root = new TableLayoutPanel();
            root.Dock = DockStyle.Fill;
            root.ColumnCount = 1;
            root.RowCount = 3;
            root.Padding = new Padding(S(12));
            root.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100F));
            root.RowStyles.Add(new RowStyle(SizeType.Absolute, S(64)));
            root.RowStyles.Add(new RowStyle(SizeType.Percent, 100F));
            root.RowStyles.Add(new RowStyle(SizeType.Absolute, S(58)));

            TableLayoutPanel header = new TableLayoutPanel();
            header.Dock = DockStyle.Fill;
            header.ColumnCount = 1;
            header.RowCount = 2;
            header.Margin = new Padding(0);
            header.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100F));
            header.RowStyles.Add(new RowStyle(SizeType.Absolute, S(28)));
            header.RowStyles.Add(new RowStyle(SizeType.Absolute, S(32)));

            Label titleLabel = new Label();
            titleLabel.Dock = DockStyle.Fill;
            titleLabel.TextAlign = ContentAlignment.MiddleLeft;
            titleLabel.Font = NF(12F, FontStyle.Bold);
            titleLabel.Text = "实例 " + item.Name + "  ·  " + exe;

            summaryLabel = new Label();
            summaryLabel.Dock = DockStyle.Fill;
            summaryLabel.TextAlign = ContentAlignment.MiddleLeft;
            summaryLabel.AutoEllipsis = true;
            summaryLabel.ForeColor = Color.FromArgb(90, 96, 105);
            summaryLabel.Text = "尚未扫描。点击“开始扫描”生成只读诊断报告。";
            header.Controls.Add(titleLabel, 0, 0);
            header.Controls.Add(summaryLabel, 0, 1);

            reportBox = new TextBox();
            reportBox.Dock = DockStyle.Fill;
            reportBox.Multiline = true;
            reportBox.ReadOnly = true;
            reportBox.ScrollBars = ScrollBars.Both;
            reportBox.WordWrap = false;
            reportBox.BackColor = Color.White;
            reportBox.Font = new Font("Consolas", 9F * Math.Max(0.75F, uiScale));
            reportBox.Margin = new Padding(0, S(6), 0, S(6));
            reportBox.Text = "正在准备诊断工具…";

            TableLayoutPanel bottom = new TableLayoutPanel();
            bottom.Dock = DockStyle.Fill;
            bottom.ColumnCount = 7;
            bottom.RowCount = 1;
            bottom.Margin = new Padding(0);
            bottom.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, S(184)));
            bottom.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, S(84)));
            bottom.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, S(104)));
            bottom.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, S(104)));
            bottom.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, S(84)));
            bottom.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, S(68)));
            bottom.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100F));
            bottom.RowStyles.Add(new RowStyle(SizeType.Percent, 100F));

            onlineCheck = new CheckBox();
            onlineCheck.Text = "联网补充经验（3 秒超时）";
            onlineCheck.Dock = DockStyle.Fill;
            onlineCheck.TextAlign = ContentAlignment.MiddleLeft;
            onlineCheck.Font = NF(9F, FontStyle.Regular);
            onlineCheck.Margin = new Padding(0, S(4), S(4), S(4));

            scanButton = MakeButton("开始扫描", ButtonKind.Secondary);
            scanButton.Dock = DockStyle.Fill;
            scanButton.Margin = new Padding(S(3), S(4), 0, S(4));
            scanButton.Click += delegate { RunScan(); };

            repairButton = MakeButton("执行修复", ButtonKind.Primary);
            repairButton.Dock = DockStyle.Fill;
            repairButton.Margin = new Padding(S(3), S(4), 0, S(4));
            repairButton.Enabled = false;
            repairButton.Click += delegate { RunRepair(); };

            monitorButton = MakeButton("后台监控", ButtonKind.Secondary);
            monitorButton.Dock = DockStyle.Fill;
            monitorButton.Margin = new Padding(S(3), S(4), 0, S(4));
            monitorButton.Click += delegate { RunMonitor(); };

            openButton = MakeButton("打开报告", ButtonKind.Secondary);
            openButton.Dock = DockStyle.Fill;
            openButton.Margin = new Padding(S(3), S(4), 0, S(4));
            openButton.Enabled = false;
            openButton.Click += delegate { OpenReports(); };

            closeButton = MakeButton("关闭", ButtonKind.Secondary);
            closeButton.Dock = DockStyle.Fill;
            closeButton.Margin = new Padding(S(3), S(4), 0, S(4));
            closeButton.Click += delegate { Close(); };

            statusLabel = new Label();
            statusLabel.Dock = DockStyle.Fill;
            statusLabel.TextAlign = ContentAlignment.MiddleLeft;
            statusLabel.AutoEllipsis = true;
            statusLabel.ForeColor = Color.FromArgb(90, 96, 105);
            statusLabel.Margin = new Padding(S(6), S(4), 0, S(4));
            statusLabel.Text = "就绪";

            bottom.Controls.Add(onlineCheck, 0, 0);
            bottom.Controls.Add(scanButton, 1, 0);
            bottom.Controls.Add(repairButton, 2, 0);
            bottom.Controls.Add(monitorButton, 3, 0);
            bottom.Controls.Add(openButton, 4, 0);
            bottom.Controls.Add(closeButton, 5, 0);
            bottom.Controls.Add(statusLabel, 6, 0);

            root.Controls.Add(header, 0, 0);
            root.Controls.Add(reportBox, 0, 1);
            root.Controls.Add(bottom, 0, 2);
            Controls.Add(root);

            Shown += delegate { RunScan(); };
        }

        private void SetBusy(bool value)
        {
            busy = value;
            onlineCheck.Enabled = !value;
            scanButton.Enabled = !value;
            monitorButton.Enabled = !value;
            openButton.Enabled = !value && Directory.Exists(reportDir);
            closeButton.Enabled = !value;
            repairButton.Enabled = !value && canRepair;
            Cursor = value ? Cursors.WaitCursor : Cursors.Default;
        }

        private void RunScan()
        {
            if (busy) return;
            bool online = onlineCheck.Checked;
            busy = true;
            canRepair = false;
            SetBusy(true);
            statusLabel.Text = "正在只读扫描（不结束进程、不改动文件）…";
            summaryLabel.Text = "扫描中…";
            System.Threading.ThreadPool.QueueUserWorkItem(delegate
            {
                RepairRunResult result = RunRepairTool("Scan", instance, executablePath, online, false);
                Finish(result, false);
            });
        }

        private void RunRepair()
        {
            if (busy || !canRepair) return;
            string notice = "对实例 " + instance.Name + " 执行可回滚修复？\n\n" +
                "只处理：平台不兼容的 cua-* 覆盖、无进程时的单例锁、陈旧桥接文件、GPU/Code Cache、陈旧监控锁。\n" +
                "所有改动先移入 " + Path.Combine(DataRoot, "repair", "recycle") + "。\n" +
                "不会结束客户端；客户端运行中会拒绝清理。\n\n" +
                "修复后需要退出并重启客户端才生效。";
            if (MessageBox.Show(notice, ProductName, MessageBoxButtons.YesNoCancel, MessageBoxIcon.Question) != DialogResult.Yes)
                return;
            bool online = onlineCheck.Checked;
            busy = true;
            SetBusy(true);
            statusLabel.Text = "正在执行修复（可回滚）…";
            summaryLabel.Text = "修复中…";
            System.Threading.ThreadPool.QueueUserWorkItem(delegate
            {
                RepairRunResult result = RunRepairTool("Repair", instance, executablePath, online, true);
                Finish(result, true);
            });
        }

        private void RunMonitor()
        {
            int pid = FindRunningMainPid(instance);
            if (pid <= 0)
            {
                MessageBox.Show("没有检测到正在运行的客户端。请先启动实例，再使用后台监控。",
                    ProductName, MessageBoxButtons.OK, MessageBoxIcon.Information);
                return;
            }
            bool ok = StartRepairMonitor(instance, pid);
            statusLabel.Text = ok
                ? "后台监控已启动：PID " + pid + "；退出/崩溃会写入 repair\\monitor\\crashes。"
                : "后台监控启动失败；请查看 repair 目录权限。";
        }

        private void OpenReports()
        {
            string dir = Directory.Exists(reportDir) ? reportDir : Path.Combine(DataRoot, "repair");
            try
            {
                if (Directory.Exists(dir)) Process.Start("explorer.exe", "\"" + dir + "\"");
            }
            catch { }
        }

        private void Finish(RepairRunResult result, bool afterRepair)
        {
            if (IsDisposed) return;
            try
            {
                BeginInvoke(new Action(delegate { ApplyResult(result, afterRepair); }));
            }
            catch { }
        }

        private void ApplyResult(RepairRunResult result, bool afterRepair)
        {
            if (IsDisposed) return;
            busy = false;
            reportPath = result.ReportPath;
            reportDir = string.IsNullOrEmpty(reportPath) ? "" : Path.GetDirectoryName(reportPath);
            if (File.Exists(reportPath))
                reportBox.Text = File.ReadAllText(reportPath, Encoding.UTF8);
            else
                reportBox.Text = "未生成报告。\n\nSTDOUT:\n" + result.Output + "\n\nSTDERR:\n" + result.Error;

            Dictionary<string, string> summary = ParseSummary(result.Output);
            string status = GetValue(summary, "STATUS");
            string repairable = GetValue(summary, "REPAIRABLE");
            string repaired = GetValue(summary, "REPAIRED");
            bool running = GetValue(summary, "RUNNING") == "1";
            int repairableCount = ParseInt(repairable);
            canRepair = !running && repairableCount > 0 && result.ExitCode == 0;

            string headline = result.Summary;
            if (string.IsNullOrEmpty(headline))
                headline = string.IsNullOrEmpty(status) ? "扫描未返回摘要。" : "STATUS=" + status;
            summaryLabel.Text = headline;
            summaryLabel.ForeColor = status == "fail"
                ? Color.FromArgb(190, 32, 38)
                : (status == "warn" ? Color.FromArgb(180, 100, 0) : Color.FromArgb(20, 120, 60));

            if (!string.IsNullOrEmpty(result.Error) && result.ExitCode != 0)
                statusLabel.Text = "执行失败：" + Trim(result.Error, 120);
            else if (running)
                statusLabel.Text = "客户端正在运行：只扫描，不自动清理锁/缓存。";
            else
                statusLabel.Text = "完成：可修复 " + (string.IsNullOrEmpty(repairable) ? "0" : repairable) +
                    " 项" + (afterRepair ? "，已修复 " + (string.IsNullOrEmpty(repaired) ? "0" : repaired) + " 项" : "") + "。";

            SetBusy(false);
            openButton.Enabled = Directory.Exists(reportDir);
            if (afterRepair && !IsDisposed)
            {
                if (running && ParseInt(repaired) == 0)
                    MessageBox.Show("客户端仍在运行，未做任何改动。\n\n请退出客户端后重新打开本窗口执行修复。",
                        ProductName, MessageBoxButtons.OK, MessageBoxIcon.Information);
                else
                    MessageBox.Show("修复完成。\n\n建议退出并重启客户端后重新扫描复测。\n报告：" + reportPath,
                        ProductName, MessageBoxButtons.OK, MessageBoxIcon.Information);
            }
        }

        private static Dictionary<string, string> ParseSummary(string output)
        {
            Dictionary<string, string> map = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            if (string.IsNullOrEmpty(output)) return map;
            string[] lines = output.Replace("\r\n", "\n").Split(new char[] { '\n' });
            for (int i = 0; i < lines.Length; i++)
            {
                string line = lines[i].Trim();
                int index = line.IndexOf('=');
                if (index > 0) map[line.Substring(0, index).Trim()] = line.Substring(index + 1).Trim();
            }
            return map;
        }

        private static string GetValue(Dictionary<string, string> map, string key)
        {
            string value;
            return map.TryGetValue(key, out value) ? value : "";
        }

        private static int ParseInt(string value)
        {
            int parsed;
            return int.TryParse(value, NumberStyles.Integer, CultureInfo.InvariantCulture, out parsed) ? parsed : 0;
        }

        private static string Trim(string text, int max)
        {
            if (string.IsNullOrEmpty(text)) return "";
            text = text.Replace("\r", " ").Replace("\n", " ").Trim();
            return text.Length <= max ? text : text.Substring(0, max) + "…";
        }
    }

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

    private static readonly Color CanvasColor = Color.FromArgb(242, 243, 247);
    private static readonly Color SurfaceColor = Color.White;
    private static readonly Color LineColor = Color.FromArgb(228, 230, 238);
    private static readonly Color InkColor = Color.FromArgb(27, 30, 39);
    private static readonly Color MutedColor = Color.FromArgb(138, 143, 156);
    private static readonly Color FaintColor = Color.FromArgb(160, 165, 176);
    private static readonly Color AccentColor = Color.FromArgb(99, 102, 241);
    private static readonly Color AccentSoft = Color.FromArgb(238, 240, 254);
    private static readonly Color DangerColor = Color.FromArgb(220, 38, 38);
    private static readonly Color GreenColor = Color.FromArgb(34, 197, 94);
    private static readonly Color TitleBarColor = Color.FromArgb(11, 13, 16);
    private static readonly Color TitleTextColor = Color.FromArgb(199, 203, 212);
    private static readonly Color SideColor = Color.FromArgb(21, 23, 28);
    private static readonly Color SideTextColor = Color.FromArgb(231, 233, 238);
    private static readonly Color SideSubColor = Color.FromArgb(138, 143, 156);

    private static readonly List<Instance> Instances = new List<Instance>();
    private static readonly Dictionary<string, ModeButton> ModeButtons = new Dictionary<string, ModeButton>();
    private static readonly List<Font> fontGeneration = new List<Font>();
    private static ListView list;
    private static NumericUpDown heapBox;
    private static HeapSlider heapSlider;
    private static NumericUpDown archiveBox;
    private static TextBox nameBox;
    private static TextBox pathBox;
    private static Label statusLabel;
    private static Label modeStatusLabel;
    private static Form mainForm;
    private static Timer modeTimer;
    private static Timer layoutTimer;
    private static TableLayoutPanel root;
    private static Panel headerPanel;
    private static Label titleLabel;
    private static Label subtitleLabel;
    private static Label listTitle;
    private static Label listCountLabel;
    private static Label listFooterLabel;
    private static Label heapLabel;
    private static Label heapLimitLabel;
    private static Label pathLabel;
    private static Label modeTitle;
    private static Label nameLabel;
    private static Pill versionBadge;
    private static Card listCard;
    private static Card editorCard;
    private static Card modeCard;
    private static TableLayoutPanel mainGrid;
    private static TableLayoutPanel listGrid;
    private static TableLayoutPanel editorGrid;
    private static TableLayoutPanel heapRow;
    private static TableLayoutPanel budgetRow;
    private static TableLayoutPanel pathRow;
    private static TableLayoutPanel actionRow;
    private static TableLayoutPanel modeGrid;
    private static Panel statusPanel;
    private static Button browseButton;
    private static Button probeButton;
    private static Button archiveButton;
    private static Button restoreButton;
    private static Button repairButton;
    private static Button saveButton;
    private static Button launchButton;
    private static Button removeButton;
    private static Font headerFont;
    private static float dpiScale = 1F;
    private static float uiScale = 1F;
    private static bool heapSync;
    private static int measuredHeapMaxGB = 16;
    private static double availablePhysicalGB = -1;
    private static bool loading;
    private static bool modeBusy;
    private static bool modeSyncBusy;
    private static string requestedInstance = "";
    private static string configWarning = "";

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

    private sealed class FixedSizeLauncherForm : Form
    {
        // Borderless chrome keeps the custom title strip, but the window has no
        // resize grips and no maximize path; the launcher is a fixed 800x600 UI.
    }
    private static Panel appPanel;
    private static TableLayoutPanel appGrid;
    private static Panel sidePanel;
    private static TableLayoutPanel sideGrid;
    private static Panel logoIconBox;
    private static PictureBox logoIcon;
    private static Label logoName;
    private static Label logoVersion;
    private static TableLayoutPanel navGrid;
    private static TableLayoutPanel sideModes;
    private static Panel mainPanel;
    private static TableLayoutPanel mainGrid2;
    private static Panel topBar;
    private static Label crumbBold;
    private static Label crumbRest;
    private static TextBox searchBox;
    private static Pill avatarBadge;
    private static TableLayoutPanel colsGrid;
    private static Panel listHeaderPanel;
    private static Button newButton;
    private static Label heapValueLabel;
    private static StatPanel statHeapPanel;
    private static StatPanel statArchivePanel;
    private static PictureBox titleIcon;
    private static Button minButton;
    private static Button maxButton;
    private static Button closeButton;

    private static Form BuildWindow()
    {
        Form form = new FixedSizeLauncherForm();
        form.Text = "性能模式—启动器 v1.5.0";
        form.AutoScaleMode = AutoScaleMode.None;
        form.FormBorderStyle = FormBorderStyle.None;
        // The approved design base is 1200x800 in 96-DPI units. v1.5.0 pins
        // the actual window to 800x600 and scales the base layout down uniformly.
        dpiScale = 1F;
        using (Graphics probeGraphics = form.CreateGraphics()) dpiScale = probeGraphics.DpiX / 96F;
        if (dpiScale < 0.75F) dpiScale = 0.75F;
        if (dpiScale > 3F) dpiScale = 3F;
        form.Width = (int)Math.Round(800 * dpiScale);
        form.Height = (int)Math.Round(600 * dpiScale);
        form.MinimumSize = new Size(form.Width, form.Height);
        form.MaximumSize = new Size(form.Width, form.Height);
        form.MaximizeBox = false;
        form.StartPosition = FormStartPosition.CenterScreen;
        form.BackColor = CanvasColor;
        form.Font = new Font("Microsoft YaHei UI", 9F);
        mainForm = form;

        root = new TableLayoutPanel();
        root.Dock = DockStyle.Fill;
        root.BackColor = CanvasColor;
        root.ColumnCount = 1;
        root.RowCount = 2;
        root.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100F));
        root.RowStyles.Add(new RowStyle(SizeType.Absolute, 36F));
        root.RowStyles.Add(new RowStyle(SizeType.Percent, 100F));
        form.Controls.Add(root);

        headerPanel = new Panel();
        headerPanel.Dock = DockStyle.Fill;
        headerPanel.Margin = new Padding(0);
        headerPanel.BackColor = TitleBarColor;
        root.Controls.Add(headerPanel, 0, 0);

        titleIcon = new PictureBox();
        titleIcon.SizeMode = PictureBoxSizeMode.Normal;
        titleIcon.BackColor = TitleBarColor;
        headerPanel.Controls.Add(titleIcon);

        titleLabel = MakeLabel("性能模式 · 启动器", TitleTextColor, ContentAlignment.MiddleLeft);
        headerPanel.Controls.Add(titleLabel);

        minButton = MakeTitleButton("—");
        minButton.Click += delegate { mainForm.WindowState = FormWindowState.Minimized; };
        headerPanel.Controls.Add(minButton);
        maxButton = MakeTitleButton("□");
        maxButton.Visible = false;
        maxButton.Enabled = false;
        headerPanel.Controls.Add(maxButton);
        closeButton = MakeTitleButton("×");
        closeButton.FlatAppearance.MouseOverBackColor = Color.FromArgb(196, 43, 28);
        closeButton.Click += delegate { mainForm.Close(); };
        headerPanel.Controls.Add(closeButton);
        EnableTitleBarDrag(headerPanel, titleIcon, titleLabel);

        appPanel = new Panel();
        appPanel.Dock = DockStyle.Fill;
        appPanel.Margin = new Padding(0);
        appPanel.BackColor = CanvasColor;
        root.Controls.Add(appPanel, 0, 1);

        appGrid = new TableLayoutPanel();
        appGrid.Dock = DockStyle.Fill;
        appGrid.Margin = new Padding(0);
        appGrid.ColumnCount = 2;
        appGrid.RowCount = 1;
        appGrid.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, 192F));
        appGrid.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100F));
        appGrid.RowStyles.Add(new RowStyle(SizeType.Percent, 100F));
        appPanel.Controls.Add(appGrid);

        sidePanel = new Panel();
        sidePanel.Dock = DockStyle.Fill;
        sidePanel.Margin = new Padding(0);
        sidePanel.BackColor = SideColor;
        appGrid.Controls.Add(sidePanel, 0, 0);

        sideGrid = new TableLayoutPanel();
        sideGrid.Dock = DockStyle.Fill;
        sideGrid.Margin = new Padding(0);
        sideGrid.ColumnCount = 1;
        sideGrid.RowCount = 9;
        sideGrid.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100F));
        sideGrid.RowStyles.Add(new RowStyle(SizeType.Absolute, 44F));
        sideGrid.RowStyles.Add(new RowStyle(SizeType.Absolute, 14F));
        sideGrid.RowStyles.Add(new RowStyle(SizeType.Absolute, 98F));
        sideGrid.RowStyles.Add(new RowStyle(SizeType.Absolute, 14F));
        sideGrid.RowStyles.Add(new RowStyle(SizeType.Absolute, 16F));
        sideGrid.RowStyles.Add(new RowStyle(SizeType.Absolute, 8F));
        sideGrid.RowStyles.Add(new RowStyle(SizeType.Absolute, 494F));
        sideGrid.RowStyles.Add(new RowStyle(SizeType.Percent, 100F));
        sideGrid.RowStyles.Add(new RowStyle(SizeType.Absolute, 32F));
        sidePanel.Controls.Add(sideGrid);

        Panel logoPanel = new Panel();
        logoPanel.Dock = DockStyle.Fill;
        logoPanel.Margin = new Padding(0);
        logoPanel.BackColor = SideColor;
        sideGrid.Controls.Add(logoPanel, 0, 0);
        logoIconBox = new Panel();
        logoIconBox.BackColor = AccentColor;
        logoPanel.Controls.Add(logoIconBox);
        logoIcon = new PictureBox();
        logoIcon.SizeMode = PictureBoxSizeMode.Normal;
        logoIcon.BackColor = AccentColor;
        logoIconBox.Controls.Add(logoIcon);
        logoName = MakeLabel("DSH Launcher", SideTextColor, ContentAlignment.MiddleLeft);
        logoPanel.Controls.Add(logoName);
        logoVersion = MakeLabel("v1.5.0 · Desktop", SideSubColor, ContentAlignment.MiddleLeft);
        logoPanel.Controls.Add(logoVersion);

        navGrid = new TableLayoutPanel();
        navGrid.Dock = DockStyle.Fill;
        navGrid.Margin = new Padding(0);
        navGrid.ColumnCount = 1;
        navGrid.RowCount = 5;
        navGrid.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100F));
        navGrid.RowStyles.Add(new RowStyle(SizeType.Absolute, 30F));
        navGrid.RowStyles.Add(new RowStyle(SizeType.Absolute, 4F));
        navGrid.RowStyles.Add(new RowStyle(SizeType.Absolute, 30F));
        navGrid.RowStyles.Add(new RowStyle(SizeType.Absolute, 4F));
        navGrid.RowStyles.Add(new RowStyle(SizeType.Absolute, 30F));
        sideGrid.Controls.Add(navGrid, 0, 2);
        navGrid.Controls.Add(new NavItem("实例", true), 0, 0);
        navGrid.Controls.Add(new NavItem("运行日志", false), 0, 2);
        navGrid.Controls.Add(new NavItem("设置", false), 0, 4);

        modeTitle = MakeLabel("运行模式", SideSubColor, ContentAlignment.MiddleLeft);
        modeTitle.Dock = DockStyle.Fill;
        modeTitle.Margin = new Padding(0);
        sideGrid.Controls.Add(modeTitle, 0, 4);

        sideModes = new TableLayoutPanel();
        sideModes.Dock = DockStyle.Fill;
        sideModes.Margin = new Padding(0);
        sideModes.ColumnCount = 1;
        sideModes.RowCount = 5;
        sideModes.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100F));
        sideModes.RowStyles.Add(new RowStyle(SizeType.Absolute, 158F));
        sideModes.RowStyles.Add(new RowStyle(SizeType.Absolute, 10F));
        sideModes.RowStyles.Add(new RowStyle(SizeType.Absolute, 158F));
        sideModes.RowStyles.Add(new RowStyle(SizeType.Absolute, 10F));
        sideModes.RowStyles.Add(new RowStyle(SizeType.Absolute, 158F));
        sideGrid.Controls.Add(sideModes, 0, 6);
        AddModeButton(sideModes, "hibernate", "仅守护", 0);
        AddModeButton(sideModes, "standard", "不干预调度", 2);
        AddModeButton(sideModes, "performance", "DSH 优先调度", 4);

        modeStatusLabel = MakeLabel("正在读取客户端真实模式…", SideSubColor, ContentAlignment.TopLeft);
        modeStatusLabel.Dock = DockStyle.Fill;
        modeStatusLabel.Margin = new Padding(0);
        modeStatusLabel.AutoEllipsis = true;
        sideGrid.Controls.Add(modeStatusLabel, 0, 8);

        mainPanel = new Panel();
        mainPanel.Dock = DockStyle.Fill;
        mainPanel.Margin = new Padding(0);
        mainPanel.BackColor = CanvasColor;
        appGrid.Controls.Add(mainPanel, 1, 0);

        mainGrid2 = new TableLayoutPanel();
        mainGrid2.Dock = DockStyle.Fill;
        mainGrid2.Margin = new Padding(0);
        mainGrid2.ColumnCount = 1;
        mainGrid2.RowCount = 3;
        mainGrid2.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100F));
        mainGrid2.RowStyles.Add(new RowStyle(SizeType.Absolute, 56F));
        mainGrid2.RowStyles.Add(new RowStyle(SizeType.Percent, 100F));
        mainGrid2.RowStyles.Add(new RowStyle(SizeType.Absolute, 28F));
        mainPanel.Controls.Add(mainGrid2);

        topBar = new Panel();
        topBar.Dock = DockStyle.Fill;
        topBar.Margin = new Padding(0);
        topBar.BackColor = SurfaceColor;
        topBar.Paint += delegate(object sender, PaintEventArgs e)
        {
            using (Pen pen = new Pen(LineColor))
                e.Graphics.DrawLine(pen, 0, topBar.Height - 1, topBar.Width, topBar.Height - 1);
        };
        mainGrid2.Controls.Add(topBar, 0, 0);
        crumbBold = MakeLabel("实例", InkColor, ContentAlignment.MiddleLeft);
        topBar.Controls.Add(crumbBold);
        crumbRest = MakeLabel(" / main", MutedColor, ContentAlignment.MiddleLeft);
        topBar.Controls.Add(crumbRest);
        searchBox = new TextBox();
        searchBox.BorderStyle = BorderStyle.FixedSingle;
        searchBox.ReadOnly = true;
        searchBox.TabStop = false;
        searchBox.Text = "搜索实例或命令…";
        searchBox.BackColor = SurfaceColor;
        searchBox.ForeColor = FaintColor;
        topBar.Controls.Add(searchBox);
        avatarBadge = new Pill();
        avatarBadge.Text = "FW";
        topBar.Controls.Add(avatarBadge);

        Panel colsPanel = new Panel();
        colsPanel.Dock = DockStyle.Fill;
        colsPanel.Margin = new Padding(0);
        colsPanel.BackColor = CanvasColor;
        mainGrid2.Controls.Add(colsPanel, 0, 1);
        colsGrid = new TableLayoutPanel();
        colsGrid.Dock = DockStyle.Fill;
        colsGrid.Margin = new Padding(0);
        colsGrid.ColumnCount = 3;
        colsGrid.RowCount = 1;
        colsGrid.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100F));
        colsGrid.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, 16F));
        colsGrid.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, 280F));
        colsGrid.RowStyles.Add(new RowStyle(SizeType.Percent, 100F));
        colsPanel.Controls.Add(colsGrid);

        listCard = new Card();
        listCard.Dock = DockStyle.Fill;
        listCard.Margin = new Padding(0);
        listCard.Padding = new Padding(20);
        colsGrid.Controls.Add(listCard, 0, 0);

        listGrid = new TableLayoutPanel();
        listGrid.Dock = DockStyle.Fill;
        listGrid.Margin = new Padding(0);
        listGrid.ColumnCount = 1;
        listGrid.RowCount = 3;
        listGrid.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100F));
        listGrid.RowStyles.Add(new RowStyle(SizeType.Absolute, 44F));
        listGrid.RowStyles.Add(new RowStyle(SizeType.Absolute, 16F));
        listGrid.RowStyles.Add(new RowStyle(SizeType.Percent, 100F));
        listCard.Controls.Add(listGrid);

        listHeaderPanel = new Panel();
        listHeaderPanel.Dock = DockStyle.Fill;
        listHeaderPanel.Margin = new Padding(0);
        listHeaderPanel.BackColor = SurfaceColor;
        listGrid.Controls.Add(listHeaderPanel, 0, 0);
        listTitle = MakeLabel("实例显示", InkColor, ContentAlignment.MiddleLeft);
        listTitle.AutoSize = true;
        listHeaderPanel.Controls.Add(listTitle);
        listCountLabel = MakeLabel("", FaintColor, ContentAlignment.MiddleLeft);
        listCountLabel.AutoSize = true;
        listHeaderPanel.Controls.Add(listCountLabel);
        newButton = MakeButton("+ 新建", ButtonKind.Primary);
        newButton.Click += delegate { CreateInstance(); };
        listHeaderPanel.Controls.Add(newButton);

        list = new BufferedListView();
        list.View = View.Details;
        list.FullRowSelect = true;
        list.MultiSelect = false;
        list.HideSelection = false;
        list.HeaderStyle = ColumnHeaderStyle.Nonclickable;
        list.BorderStyle = BorderStyle.None;
        list.OwnerDraw = true;
        list.Dock = DockStyle.Fill;
        list.Margin = new Padding(0);
        list.BackColor = SurfaceColor;
        list.ForeColor = InkColor;
        list.Columns.Add("实例", 220);
        list.Columns.Add("V8 堆", 90);
        list.Columns.Add("档案目标", 100);
        list.Columns.Add("模式", 80);
        list.Columns.Add("状态", 150);
        list.SelectedIndexChanged += delegate { ShowSelected(); };
        list.DrawColumnHeader += delegate(object sender, DrawListViewColumnHeaderEventArgs e) { DrawListHeader(e); };
        list.DrawItem += delegate(object sender, DrawListViewItemEventArgs e) { DrawListItem(e); };
        list.DrawSubItem += delegate(object sender, DrawListViewSubItemEventArgs e) { DrawListSubItem(e); };
        list.Resize += delegate { LayoutListColumns(); };
        listGrid.Controls.Add(list, 0, 2);

        editorCard = new Card();
        editorCard.Dock = DockStyle.Fill;
        editorCard.Margin = new Padding(0);
        editorCard.Padding = new Padding(18);
        colsGrid.Controls.Add(editorCard, 2, 0);

        editorGrid = new TableLayoutPanel();
        editorGrid.Dock = DockStyle.Fill;
        editorGrid.Margin = new Padding(0);
        editorGrid.ColumnCount = 1;
        editorGrid.RowCount = 22;
        editorGrid.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100F));
        for (int i = 0; i < 22; i++) editorGrid.RowStyles.Add(new RowStyle(SizeType.Absolute, 10F));
        editorGrid.RowStyles[19] = new RowStyle(SizeType.Percent, 100F);
        editorCard.Controls.Add(editorGrid);

        Panel opHeadPanel = new Panel();
        opHeadPanel.Name = "opHeadPanel";
        opHeadPanel.Dock = DockStyle.Fill;
        opHeadPanel.Margin = new Padding(0);
        opHeadPanel.BackColor = SurfaceColor;
        editorGrid.Controls.Add(opHeadPanel, 0, 0);
        Label opHead = MakeLabel("实例操作", InkColor, ContentAlignment.MiddleLeft);
        opHead.Name = "opHead";
        opHeadPanel.Controls.Add(opHead);
        opHeadLabel = opHead;
        Label opTag = MakeLabel("MAIN", FaintColor, ContentAlignment.MiddleRight);
        opTag.Name = "opTag";
        opHeadPanel.Controls.Add(opTag);
        opTagLabel = opTag;

        nameLabel = MakeLabel("实例名", MutedColor, ContentAlignment.BottomLeft);
        nameLabel.Dock = DockStyle.Fill;
        nameLabel.Margin = new Padding(0);
        editorGrid.Controls.Add(nameLabel, 0, 2);
        nameBox = new TextBox();
        nameBox.BorderStyle = BorderStyle.FixedSingle;
        nameBox.Dock = DockStyle.Fill;
        nameBox.Margin = new Padding(0);
        editorGrid.Controls.Add(nameBox, 0, 3);

        heapLabel = MakeLabel("主 Host 堆上限（1–16 GiB）", MutedColor, ContentAlignment.BottomLeft);
        heapLabel.Dock = DockStyle.Fill;
        heapLabel.Margin = new Padding(0);
        editorGrid.Controls.Add(heapLabel, 0, 5);

        heapRow = new TableLayoutPanel();
        heapRow.Dock = DockStyle.Fill;
        heapRow.Margin = new Padding(0);
        heapRow.ColumnCount = 2;
        heapRow.RowCount = 1;
        heapRow.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100F));
        heapRow.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
        heapRow.RowStyles.Add(new RowStyle(SizeType.Percent, 100F));
        editorGrid.Controls.Add(heapRow, 0, 6);
        heapLimitLabel = MakeLabel("实测上限 · 待探测", FaintColor, ContentAlignment.BottomLeft);
        heapLimitLabel.Dock = DockStyle.Fill;
        heapLimitLabel.Margin = new Padding(0);
        heapRow.Controls.Add(heapLimitLabel, 0, 0);
        heapValueLabel = MakeLabel("8 GiB", InkColor, ContentAlignment.BottomRight);
        heapValueLabel.AutoSize = true;
        heapValueLabel.Anchor = AnchorStyles.Right | AnchorStyles.Bottom;
        heapValueLabel.Margin = new Padding(0);
        heapRow.Controls.Add(heapValueLabel, 1, 0);

        heapSlider = new HeapSlider();
        heapSlider.Dock = DockStyle.Fill;
        heapSlider.Margin = new Padding(0);
        heapSlider.Minimum = HeapMinGB;
        heapSlider.Maximum = measuredHeapMaxGB;
        heapSlider.Value = 8;
        heapSlider.ValueChanged += delegate
        {
            if (heapSync) return;
            heapSync = true;
            heapBox.Value = Math.Max(heapBox.Minimum, Math.Min(heapBox.Maximum, heapSlider.Value));
            heapSync = false;
            RefreshHeapValue();
        };
        editorGrid.Controls.Add(heapSlider, 0, 7);

        budgetRow = new TableLayoutPanel();
        budgetRow.Dock = DockStyle.Fill;
        budgetRow.Margin = new Padding(0);
        budgetRow.ColumnCount = 3;
        budgetRow.RowCount = 1;
        budgetRow.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 50F));
        budgetRow.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, 10F));
        budgetRow.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 50F));
        budgetRow.RowStyles.Add(new RowStyle(SizeType.Percent, 100F));
        editorGrid.Controls.Add(budgetRow, 0, 9);

        statHeapPanel = new StatPanel("堆");
        budgetRow.Controls.Add(statHeapPanel, 0, 0);
        heapBox = new NumericUpDown();
        heapBox.BorderStyle = BorderStyle.None;
        heapBox.TextAlign = HorizontalAlignment.Left;
        heapBox.Dock = DockStyle.Fill;
        heapBox.Margin = new Padding(0);
        heapBox.Minimum = HeapMinGB;
        heapBox.Maximum = measuredHeapMaxGB;
        heapBox.Value = 8;
        heapBox.ValueChanged += delegate
        {
            if (heapSync) return;
            heapSync = true;
            heapSlider.Value = Math.Max(heapSlider.Minimum, Math.Min(heapSlider.Maximum, Decimal.ToInt32(heapBox.Value)));
            heapSync = false;
            RefreshHeapValue();
        };
        statHeapPanel.Controls.Add(heapBox);

        statArchivePanel = new StatPanel("档案");
        budgetRow.Controls.Add(statArchivePanel, 2, 0);
        archiveBox = new NumericUpDown();
        archiveBox.BorderStyle = BorderStyle.None;
        archiveBox.TextAlign = HorizontalAlignment.Left;
        archiveBox.Dock = DockStyle.Fill;
        archiveBox.Margin = new Padding(0);
        archiveBox.Minimum = ArchiveMinGB;
        archiveBox.Maximum = ArchiveMaxGB;
        archiveBox.Value = 64;
        statArchivePanel.Controls.Add(archiveBox);

        pathLabel = MakeLabel("客户端可执行文件", MutedColor, ContentAlignment.BottomLeft);
        pathLabel.Dock = DockStyle.Fill;
        pathLabel.Margin = new Padding(0);
        editorGrid.Controls.Add(pathLabel, 0, 11);
        pathRow = new TableLayoutPanel();
        pathRow.Dock = DockStyle.Fill;
        pathRow.Margin = new Padding(0);
        pathRow.ColumnCount = 3;
        pathRow.RowCount = 1;
        pathRow.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100F));
        pathRow.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, 8F));
        pathRow.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, 60F));
        pathRow.RowStyles.Add(new RowStyle(SizeType.Percent, 100F));
        editorGrid.Controls.Add(pathRow, 0, 12);
        pathBox = new TextBox();
        pathBox.BorderStyle = BorderStyle.FixedSingle;
        pathBox.Dock = DockStyle.Fill;
        pathBox.Margin = new Padding(0);
        pathRow.Controls.Add(pathBox, 0, 0);
        browseButton = MakeButton("浏览", ButtonKind.Secondary);
        browseButton.Dock = DockStyle.Fill;
        browseButton.Margin = new Padding(0);
        browseButton.Click += delegate { BrowseExecutable(); };
        pathRow.Controls.Add(browseButton, 2, 0);

        probeButton = MakeButton("探测实测堆上限", ButtonKind.Secondary);
        probeButton.Dock = DockStyle.Fill;
        probeButton.Margin = new Padding(0);
        probeButton.Click += delegate { ProbeHeap(); };
        editorGrid.Controls.Add(probeButton, 0, 14);

        archiveButton = MakeButton("归档所选实例", ButtonKind.Secondary);
        archiveButton.Dock = DockStyle.Fill;
        archiveButton.Margin = new Padding(0);
        archiveButton.Click += delegate { ArchiveSelected(); };
        editorGrid.Controls.Add(archiveButton, 0, 15);

        removeButton = MakeButton("删除所选实例", ButtonKind.Danger);
        removeButton.Dock = DockStyle.Fill;
        removeButton.Margin = new Padding(0);
        removeButton.Click += delegate { RemoveSelected(); };
        editorGrid.Controls.Add(removeButton, 0, 16);

        restoreButton = MakeButton("恢复归档…", ButtonKind.Secondary);
        restoreButton.Dock = DockStyle.Fill;
        restoreButton.Margin = new Padding(0);
        restoreButton.Click += delegate { RestoreSelected(); };
        editorGrid.Controls.Add(restoreButton, 0, 17);

        saveButton = MakeButton("新建 / 保存实例", ButtonKind.Secondary);
        saveButton.Dock = DockStyle.Fill;
        saveButton.Margin = new Padding(0);
        saveButton.Click += delegate { SaveFromForm(); };
        editorGrid.Controls.Add(saveButton, 0, 18);

        repairButton = MakeButton("一键修复 DSH 客户端", ButtonKind.Secondary);
        repairButton.Dock = DockStyle.Fill;
        repairButton.Margin = new Padding(0);
        repairButton.Click += delegate { RepairSelected(); };
        editorGrid.Controls.Add(repairButton, 0, 20);

        launchButton = MakeButton("启动所选实例", ButtonKind.Primary);
        launchButton.Dock = DockStyle.Fill;
        launchButton.Margin = new Padding(0);
        launchButton.Click += delegate { LaunchSelected(); };
        editorGrid.Controls.Add(launchButton, 0, 21);

        statusPanel = new Panel();
        statusPanel.Dock = DockStyle.Fill;
        statusPanel.Margin = new Padding(0);
        statusPanel.BackColor = SurfaceColor;
        statusPanel.Paint += delegate(object sender, PaintEventArgs e) { DrawStatusBar(e.Graphics); };
        mainGrid2.Controls.Add(statusPanel, 0, 2);
        statusLabel = MakeLabel("就绪，选择实例后可探测堆上限或启动客户端。", MutedColor, ContentAlignment.MiddleLeft);
        statusLabel.Dock = DockStyle.Fill;
        statusLabel.Padding = new Padding(30, 0, 0, 0);
        statusPanel.Controls.Add(statusLabel);

        form.FormClosing += delegate
        {
            SaveInstances();
            if (modeTimer != null) modeTimer.Stop();
            if (layoutTimer != null) layoutTimer.Stop();
        };
        layoutTimer = new Timer();
        layoutTimer.Interval = 120;
        layoutTimer.Tick += delegate
        {
            layoutTimer.Stop();
            ApplyScale();
        };
        form.Resize += delegate
        {
            if (root == null) return;
            layoutTimer.Stop();
            layoutTimer.Start();
        };
        form.Shown += delegate { ApplyScale(); };

        ReloadList();
        ApplyScale();
        SelectRequestedInstance();
        if (configWarning.Length > 0) SetStatus(configWarning);
        modeTimer = new Timer();
        modeTimer.Interval = 4000;
        modeTimer.Tick += delegate { SyncModeStatus(); };
        modeTimer.Start();
        SyncModeStatus();
        return form;
    }

    private static void RefreshHeapValue()
    {
        if (heapValueLabel != null && heapBox != null)
            heapValueLabel.Text = Decimal.ToInt32(heapBox.Value).ToString(CultureInfo.InvariantCulture) + " GiB";
    }

    private static void EnableTitleBarDrag(params Control[] controls)
    {
        foreach (Control control in controls)
        {
            control.MouseDown += delegate(object sender, MouseEventArgs e)
            {
                if (e.Button != MouseButtons.Left) return;
                // Borderless windows receive no non-client area, so the title strip
                // explicitly hands the drag to the OS caption loop.
                ReleaseCapture();
                SendMessage(mainForm.Handle, WmNcLButtonDown, (IntPtr)HtCaption, IntPtr.Zero);
            };
        }
    }

    private static Button MakeTitleButton(string glyph)
    {
        Button button = new Button();
        button.Text = glyph;
        button.FlatStyle = FlatStyle.Flat;
        button.FlatAppearance.BorderSize = 0;
        button.BackColor = TitleBarColor;
        button.ForeColor = TitleTextColor;
        button.FlatAppearance.MouseOverBackColor = Color.FromArgb(35, 38, 46);
        button.FlatAppearance.MouseDownBackColor = Color.FromArgb(45, 48, 58);
        button.TabStop = false;
        button.Cursor = Cursors.Hand;
        return button;
    }

    private static void AddModeButton(TableLayoutPanel grid, string mode, string subtitle, int row)
    {
        ModeButton button = new ModeButton(mode, subtitle);
        button.Dock = DockStyle.Fill;
        button.Margin = new Padding(0);
        button.Click += delegate { SwitchMode(mode); };
        ModeButtons[mode] = button;
        grid.Controls.Add(button, 0, row);
    }

    private enum ButtonKind
    {
        Primary,
        Secondary,
        Danger
    }

    private static Label MakeLabel(string text, Color color, ContentAlignment align)
    {
        Label label = new Label();
        label.Text = text;
        label.AutoSize = false;
        label.ForeColor = color;
        label.TextAlign = align;
        label.BackColor = Color.Transparent;
        return label;
    }

    private static Button MakeButton(string text, ButtonKind kind)
    {
        Button button = new Button();
        button.Text = text;
        button.AutoEllipsis = true;
        button.Cursor = Cursors.Hand;
        button.UseVisualStyleBackColor = false;
        button.FlatStyle = FlatStyle.Flat;
        button.FlatAppearance.BorderSize = 1;
        if (kind == ButtonKind.Primary)
        {
            button.BackColor = AccentColor;
            button.ForeColor = Color.White;
            button.FlatAppearance.BorderSize = 0;
            button.FlatAppearance.MouseOverBackColor = Color.FromArgb(87, 90, 240);
            button.FlatAppearance.MouseDownBackColor = Color.FromArgb(74, 77, 224);
        }
        else if (kind == ButtonKind.Danger)
        {
            button.BackColor = SurfaceColor;
            button.ForeColor = DangerColor;
            button.FlatAppearance.BorderColor = Color.FromArgb(243, 198, 198);
            button.FlatAppearance.MouseOverBackColor = Color.FromArgb(253, 242, 242);
            button.FlatAppearance.MouseDownBackColor = Color.FromArgb(252, 228, 228);
        }
        else
        {
            button.BackColor = SurfaceColor;
            button.ForeColor = InkColor;
            button.FlatAppearance.BorderColor = Color.FromArgb(216, 219, 230);
            button.FlatAppearance.MouseOverBackColor = Color.FromArgb(247, 248, 251);
            button.FlatAppearance.MouseDownBackColor = Color.FromArgb(240, 241, 246);
        }
        return button;
    }

    private static int S(int pixels)
    {
        return (int)Math.Round(pixels * dpiScale * uiScale);
    }

    private static Font NF(float points, FontStyle style)
    {
        Font font = new Font("Microsoft YaHei UI", points * uiScale, style);
        fontGeneration.Add(font);
        return font;
    }

    // Rebuild the approved 1200x800 proposal-01 layout at the current fixed size.
    private static void ApplyScale()
    {
        if (mainForm == null || root == null) return;
        int clientWidth = mainForm.ClientSize.Width;
        int clientHeight = mainForm.ClientSize.Height;
        if (clientWidth < 320 || clientHeight < 240) return;
        float factor = Math.Min(clientWidth / (1200F * dpiScale), clientHeight / (800F * dpiScale));
        if (factor < 0.6F) factor = 0.6F;
        if (factor > 2.6F) factor = 2.6F;
        uiScale = factor;
        root.PerformLayout();

        List<Font> previousFonts = new List<Font>(fontGeneration);
        fontGeneration.Clear();

        root.RowStyles[0].Height = S(36);
        appGrid.ColumnStyles[0].Width = S(192);
        sideGrid.Padding = new Padding(S(16));
        sideGrid.RowStyles[0].Height = S(44);
        sideGrid.RowStyles[1].Height = S(14);
        sideGrid.RowStyles[2].Height = S(98);
        sideGrid.RowStyles[3].Height = S(14);
        sideGrid.RowStyles[4].Height = S(16);
        sideGrid.RowStyles[5].Height = S(8);
        sideGrid.RowStyles[6].Height = S(158) * 3 + S(10) * 2;
        sideModes.Padding = new Padding(0, 0, Math.Max(0, S(160) - S(158)), 0);
        sideGrid.RowStyles[8].Height = S(32);
        navGrid.RowStyles[0].Height = S(30);
        navGrid.RowStyles[1].Height = S(4);
        navGrid.RowStyles[2].Height = S(30);
        navGrid.RowStyles[3].Height = S(4);
        navGrid.RowStyles[4].Height = S(30);
        sideModes.RowStyles[0].Height = S(158);
        sideModes.RowStyles[1].Height = S(10);
        sideModes.RowStyles[2].Height = S(158);
        sideModes.RowStyles[3].Height = S(10);
        sideModes.RowStyles[4].Height = S(158);

        int titleHeight = S(36);
        if (titleIcon.Image != null) titleIcon.Image.Dispose();
        titleIcon.Image = BuildModeIcon("standard", S(14), Color.White, TitleBarColor);
        titleIcon.Bounds = new Rectangle(S(14), (titleHeight - S(14)) / 2, S(14), S(14));
        titleLabel.Font = NF(9F, FontStyle.Regular);
        titleLabel.Bounds = new Rectangle(S(34), 0, Math.Max(S(120), headerPanel.Width - S(190)), titleHeight);
        minButton.Font = NF(9F, FontStyle.Regular);
        maxButton.Font = NF(9F, FontStyle.Regular);
        closeButton.Font = NF(10F, FontStyle.Regular);
        int buttonWidth = S(46);
        closeButton.Bounds = new Rectangle(headerPanel.Width - buttonWidth, 0, buttonWidth, titleHeight);
        minButton.Bounds = new Rectangle(headerPanel.Width - buttonWidth * 2, 0, buttonWidth, titleHeight);

        logoIconBox.Bounds = new Rectangle(0, S(5), S(34), S(34));
        if (logoIcon.Image != null) logoIcon.Image.Dispose();
        logoIcon.Image = BuildModeIcon("standard", S(22), Color.White, AccentColor);
        logoIcon.Bounds = new Rectangle((S(34) - S(22)) / 2, (S(34) - S(22)) / 2, S(22), S(22));
        logoName.Font = NF(11.25F, FontStyle.Bold);
        logoName.Bounds = new Rectangle(S(38), 0, Math.Max(S(80), sidePanel.Width - S(16) * 2 - S(38)), S(22));
        logoVersion.Font = NF(7.5F, FontStyle.Regular);
        logoVersion.Bounds = new Rectangle(S(38), S(22), Math.Max(S(80), sidePanel.Width - S(16) * 2 - S(38)), S(18));
        foreach (Control nav in navGrid.Controls)
        {
            NavItem item = nav as NavItem;
            if (item != null) item.UiScale = uiScale;
        }
        modeTitle.Font = NF(8.25F, FontStyle.Regular);
        modeStatusLabel.Font = NF(7.5F, FontStyle.Regular);
        foreach (KeyValuePair<string, ModeButton> pair in ModeButtons) pair.Value.UiScale = uiScale;

        mainGrid2.RowStyles[0].Height = S(56);
        mainGrid2.RowStyles[2].Height = S(28);
        int topWidth = topBar.Width;
        int topHeight = S(56);
        crumbBold.Font = NF(11.25F, FontStyle.Bold);
        crumbBold.Bounds = new Rectangle(S(16), 0, S(44), topHeight);
        crumbRest.Font = NF(11.25F, FontStyle.Regular);
        crumbRest.Bounds = new Rectangle(S(60), 0, S(140), topHeight);
        searchBox.Font = NF(9F, FontStyle.Regular);
        int searchHeight = Math.Min(S(34), searchBox.PreferredHeight);
        searchBox.Bounds = new Rectangle(topWidth - S(200) - S(46), (topHeight - searchHeight) / 2, S(200), searchHeight);
        avatarBadge.Font = NF(8.25F, FontStyle.Bold);
        avatarBadge.Bounds = new Rectangle(topWidth - S(30) - S(16), (topHeight - S(30)) / 2, S(30), S(30));

        colsGrid.Padding = new Padding(S(16));
        colsGrid.ColumnStyles[1].Width = S(16);
        colsGrid.ColumnStyles[2].Width = S(280);

        listCard.Padding = new Padding(S(20));
        listGrid.RowStyles[0].Height = S(44);
        listGrid.RowStyles[1].Height = S(16);
        int listHeaderWidth = listHeaderPanel.Width;
        listTitle.Font = NF(19.5F, FontStyle.Bold);
        listTitle.Location = new Point(0, (S(44) - listTitle.PreferredHeight) / 2);
        listCountLabel.Font = NF(9.75F, FontStyle.Regular);
        listCountLabel.Location = new Point(listTitle.Right + S(10), (S(44) - listCountLabel.PreferredHeight) / 2);
        newButton.Font = NF(16.5F, FontStyle.Bold);
        newButton.Bounds = new Rectangle(Math.Max(0, listHeaderWidth - S(110)), 0, S(110), S(44));
        headerFont = NF(9F, FontStyle.Bold);
        list.Font = NF(10.5F, FontStyle.Regular);
        ImageList previousImages = list.SmallImageList;
        ImageList rowImages = new ImageList();
        rowImages.ImageSize = new Size(1, S(52));
        list.SmallImageList = rowImages;
        if (previousImages != null) previousImages.Dispose();

        editorCard.Padding = new Padding(S(18));
        int[] rowHeights = new int[] { 24, 12, 17, 40, 12, 17, 30, 24, 12, 48, 12, 17, 40, 14, 44, 10, 44, 10, 44, 0, 44, 84 };
        for (int i = 0; i < rowHeights.Length; i++)
        {
            if (rowHeights[i] > 0) editorGrid.RowStyles[i].Height = S(rowHeights[i]);
        }
        budgetRow.ColumnStyles[1].Width = S(10);
        pathRow.ColumnStyles[1].Width = S(8);
        pathRow.ColumnStyles[2].Width = S(60);
        opHeadFont = NF(12F, FontStyle.Bold);
        opTagFont = NF(7.5F, FontStyle.Bold);
        foreach (Control child in editorGrid.Controls)
        {
            Label label = child as Label;
            if (label == null || label == heapValueLabel || label == opHeadLabel || label == opTagLabel) continue;
            label.Font = NF(9F, FontStyle.Regular);
        }
        if (opHeadLabel != null) opHeadLabel.Font = opHeadFont;
        if (opTagLabel != null) opTagLabel.Font = opTagFont;
        Control opHeadPanel = opHeadLabel == null ? null : opHeadLabel.Parent;
        if (opHeadPanel != null)
        {
            opHeadLabel.Bounds = new Rectangle(0, 0, S(150), opHeadPanel.Height);
            opTagLabel.Bounds = new Rectangle(Math.Max(0, opHeadPanel.Width - S(80)), 0, S(80), opHeadPanel.Height);
        }
        nameLabel.Font = NF(9F, FontStyle.Regular);
        heapLabel.Font = NF(9F, FontStyle.Regular);
        pathLabel.Font = NF(9F, FontStyle.Regular);
        heapLimitLabel.Font = NF(8.25F, FontStyle.Regular);
        heapValueLabel.Font = NF(19.5F, FontStyle.Bold);
        heapSlider.UiScale = uiScale;
        heapBox.Font = NF(10.5F, FontStyle.Bold);
        archiveBox.Font = NF(10.5F, FontStyle.Bold);
        statHeapPanel.UiScale = uiScale;
        statArchivePanel.UiScale = uiScale;
        nameBox.Font = NF(10.5F, FontStyle.Regular);
        pathBox.Font = NF(10.5F, FontStyle.Regular);
        int nameTop = Math.Max(0, (S(40) - nameBox.PreferredHeight) / 2);
        nameBox.Margin = new Padding(0, nameTop, 0, Math.Max(0, S(40) - nameBox.PreferredHeight - nameTop));
        int pathTop = Math.Max(0, (S(40) - pathBox.PreferredHeight) / 2);
        pathBox.Margin = new Padding(0, pathTop, 0, Math.Max(0, S(40) - pathBox.PreferredHeight - pathTop));
        listBoldFont = NF(10.5F, FontStyle.Bold);
        browseButton.Font = NF(12F, FontStyle.Regular);
        probeButton.Font = NF(12F, FontStyle.Regular);
        removeButton.Font = NF(12F, FontStyle.Regular);
        saveButton.Font = NF(12F, FontStyle.Regular);
        repairButton.Font = NF(12F, FontStyle.Regular);
        launchButton.Font = NF(19.5F, FontStyle.Bold);

        statusLabel.Font = NF(9F, FontStyle.Regular);
        statusLabel.Padding = new Padding(S(30), 0, 0, 0);

        editorGrid.PerformLayout();
        colsGrid.PerformLayout();
        mainGrid2.PerformLayout();
        sideGrid.PerformLayout();
        appGrid.PerformLayout();
        root.PerformLayout();
        LayoutListColumns();
        RefreshHeapValue();
        statusPanel.Invalidate();
        topBar.Invalidate();
        sidePanel.Invalidate();
        // Dispose the superseded font generation only after every control has been
        // re-pointed at the new generation, so no live control ever holds a disposed Font.
        for (int i = 0; i < previousFonts.Count; i++) previousFonts[i].Dispose();
    }

    private static Font opHeadFont;
    private static Font opTagFont;
    private static Label opHeadLabel;
    private static Label opTagLabel;

    private static void LayoutListColumns()
    {
        if (list == null || list.Columns.Count != 5) return;
        int width = list.ClientSize.Width;
        if (width <= 0) return;
        int available = Math.Max(S(200), width - 2);
        int[] percent = new int[] { 34, 14, 16, 13, 23 };
        int used = 0;
        for (int i = 0; i < percent.Length; i++)
        {
            int columnWidth = i == percent.Length - 1
                ? Math.Max(S(60), available - used)
                : Math.Max(S(40), (int)Math.Round(available * percent[i] / 100.0));
            list.Columns[i].Width = columnWidth;
            used += columnWidth;
        }
    }

    private static void DrawListHeader(DrawListViewColumnHeaderEventArgs e)
    {
        using (SolidBrush brush = new SolidBrush(SurfaceColor))
            e.Graphics.FillRectangle(brush, e.Bounds);
        using (Pen pen = new Pen(LineColor))
            e.Graphics.DrawLine(pen, e.Bounds.Left, e.Bounds.Bottom - 1, e.Bounds.Right, e.Bounds.Bottom - 1);
        Font font = headerFont != null ? headerFont : list.Font;
        Rectangle textRect = new Rectangle(e.Bounds.Left + S(12), e.Bounds.Top, Math.Max(8, e.Bounds.Width - S(18)), e.Bounds.Height);
        TextRenderer.DrawText(e.Graphics, e.Header.Text, font, textRect, MutedColor,
            TextFormatFlags.Left | TextFormatFlags.VerticalCenter | TextFormatFlags.EndEllipsis | TextFormatFlags.NoPrefix);
    }

    private static void DrawListItem(DrawListViewItemEventArgs e)
    {
        bool selected = (e.State & ListViewItemStates.Selected) != 0;
        using (SolidBrush brush = new SolidBrush(selected ? AccentSoft : SurfaceColor))
            e.Graphics.FillRectangle(brush, e.Bounds);
    }

    private static void DrawListSubItem(DrawListViewSubItemEventArgs e)
    {
        Color color = InkColor;
        if (e.ColumnIndex == 1) color = AccentColor;
        else if (e.ColumnIndex == 3) color = AccentColor;
        else if (e.ColumnIndex == 4) color = e.SubItem.Text == "就绪" ? GreenColor : DangerColor;
        Font font = list.Font;
        if (e.ColumnIndex == 0 || e.ColumnIndex == 1) font = listBoldFont != null ? listBoldFont : list.Font;
        Rectangle textRect = new Rectangle(e.Bounds.Left + S(12), e.Bounds.Top, Math.Max(8, e.Bounds.Width - S(18)), e.Bounds.Height);
        TextRenderer.DrawText(e.Graphics, e.SubItem.Text, font, textRect, color,
            TextFormatFlags.Left | TextFormatFlags.VerticalCenter | TextFormatFlags.EndEllipsis | TextFormatFlags.NoPrefix);
    }

    private static Font listBoldFont;

    private static void DrawStatusBar(Graphics graphics)
    {
        if (statusPanel == null) return;
        graphics.SmoothingMode = SmoothingMode.AntiAlias;
        using (Pen pen = new Pen(LineColor))
            graphics.DrawLine(pen, 0, 0, statusPanel.Width, 0);
        int dot = Math.Max(6, S(8));
        using (SolidBrush brush = new SolidBrush(GreenColor))
            graphics.FillEllipse(brush, S(16), (statusPanel.Height - dot) / 2, dot, dot);
    }

    private static GraphicsPath RoundRect(Rectangle bounds, int radius)
    {
        GraphicsPath path = new GraphicsPath();
        int diameter = Math.Max(1, Math.Min(radius * 2, Math.Min(bounds.Width, bounds.Height)));
        if (diameter < 2)
        {
            path.AddRectangle(bounds);
            return path;
        }
        path.AddArc(bounds.Left, bounds.Top, diameter, diameter, 180, 90);
        path.AddArc(bounds.Right - diameter, bounds.Top, diameter, diameter, 270, 90);
        path.AddArc(bounds.Right - diameter, bounds.Bottom - diameter, diameter, diameter, 0, 90);
        path.AddArc(bounds.Left, bounds.Bottom - diameter, diameter, diameter, 90, 90);
        path.CloseFigure();
        return path;
    }

    private sealed class Card : Panel
    {
        public Card()
        {
            BackColor = SurfaceColor;
            DoubleBuffered = true;
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            base.OnPaint(e);
            e.Graphics.SmoothingMode = SmoothingMode.AntiAlias;
            using (GraphicsPath path = RoundRect(new Rectangle(0, 0, Width - 1, Height - 1), S(10)))
            using (Pen pen = new Pen(LineColor))
                e.Graphics.DrawPath(pen, path);
        }
    }

    private sealed class StatPanel : Panel
    {
        private readonly string caption;
        private float scale = 1F;
        private Font captionFont;

        public StatPanel(string text)
        {
            caption = text;
            BackColor = SurfaceColor;
            DoubleBuffered = true;
            Padding = new Padding(10, 22, 10, 6);
            captionFont = new Font("Microsoft YaHei UI", 8.25F, FontStyle.Regular);
        }

        public float UiScale
        {
            get { return scale; }
            set
            {
                scale = value;
                Padding = new Padding(S(10), S(22), S(10), S(6));
                if (captionFont != null) captionFont.Dispose();
                captionFont = new Font("Microsoft YaHei UI", 8.25F * scale, FontStyle.Regular);
                Invalidate();
            }
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            base.OnPaint(e);
            e.Graphics.SmoothingMode = SmoothingMode.AntiAlias;
            using (GraphicsPath path = RoundRect(new Rectangle(0, 0, Width - 1, Height - 1), S(8)))
            using (Pen pen = new Pen(LineColor))
                e.Graphics.DrawPath(pen, path);
            TextRenderer.DrawText(e.Graphics, caption, captionFont,
                new Rectangle(S(10), S(6), Math.Max(10, Width - S(20)), S(16)), MutedColor,
                TextFormatFlags.Left | TextFormatFlags.VerticalCenter | TextFormatFlags.NoPrefix);
        }
    }

    private sealed class NavItem : Control
    {
        private readonly bool active;
        private float scale = 1F;
        private Font textFont;

        public NavItem(string text, bool active)
        {
            this.active = active;
            Text = text;
            Dock = DockStyle.Fill;
            SetStyle(ControlStyles.AllPaintingInWmPaint | ControlStyles.OptimizedDoubleBuffer
                | ControlStyles.UserPaint | ControlStyles.ResizeRedraw, true);
            BackColor = SideColor;
            textFont = new Font("Microsoft YaHei UI", 9.75F, FontStyle.Regular);
        }

        public float UiScale
        {
            get { return scale; }
            set
            {
                scale = value;
                if (textFont != null) textFont.Dispose();
                textFont = new Font("Microsoft YaHei UI", 9.75F * scale, active ? FontStyle.Bold : FontStyle.Regular);
                Invalidate();
            }
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            e.Graphics.SmoothingMode = SmoothingMode.AntiAlias;
            if (active)
            {
                using (GraphicsPath path = RoundRect(new Rectangle(0, 0, Width - 1, Height - 1), S(8)))
                using (SolidBrush brush = new SolidBrush(Color.FromArgb(38, 42, 54)))
                    e.Graphics.FillPath(brush, path);
            }
            int box = S(13);
            int boxTop = (Height - box) / 2;
            using (Pen pen = new Pen(active ? Color.FromArgb(165, 180, 252) : SideSubColor, Math.Max(1, S(1))))
                e.Graphics.DrawRectangle(pen, S(10), boxTop, box, box);
            Rectangle textRect = new Rectangle(S(32), 0, Math.Max(20, Width - S(40)), Height);
            TextRenderer.DrawText(e.Graphics, Text, textFont, textRect,
                active ? Color.FromArgb(165, 180, 252) : SideSubColor,
                TextFormatFlags.Left | TextFormatFlags.VerticalCenter | TextFormatFlags.EndEllipsis | TextFormatFlags.NoPrefix);
        }
    }

    private sealed class Pill : Control
    {
        private float scale = 1F;

        public Pill()
        {
            SetStyle(ControlStyles.AllPaintingInWmPaint | ControlStyles.OptimizedDoubleBuffer | ControlStyles.UserPaint, true);
            BackColor = SurfaceColor;
        }

        public float UiScale
        {
            get { return scale; }
            set { scale = value; Invalidate(); }
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            e.Graphics.SmoothingMode = SmoothingMode.AntiAlias;
            Rectangle bounds = new Rectangle(0, 0, Width - 1, Height - 1);
            using (GraphicsPath path = RoundRect(bounds, Height / 2))
            using (SolidBrush brush = new SolidBrush(AccentSoft))
                e.Graphics.FillPath(brush, path);
            TextRenderer.DrawText(e.Graphics, Text, Font, bounds, AccentColor,
                TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter | TextFormatFlags.NoPrefix);
        }
    }

    private sealed class ModeButton : Control
    {
        private readonly string mode;
        private readonly string subtitle;
        private bool active;
        private bool hover;
        private float scale;
        private Font titleFont;
        private Font subtitleFont;
        private Font keyFont;
        private Image icon;
        private int iconSize;

        public ModeButton(string mode, string subtitle)
        {
            this.mode = mode;
            this.subtitle = subtitle;
            SetStyle(ControlStyles.AllPaintingInWmPaint | ControlStyles.OptimizedDoubleBuffer
                | ControlStyles.UserPaint | ControlStyles.ResizeRedraw | ControlStyles.Selectable, true);
            titleFont = new Font("Microsoft YaHei UI", 12.75F, FontStyle.Bold);
            subtitleFont = new Font("Microsoft YaHei UI", 7.5F, FontStyle.Regular);
            keyFont = new Font("Microsoft YaHei UI", 8.25F, FontStyle.Regular);
            Cursor = Cursors.Hand;
            TabStop = true;
            BackColor = SideColor;
            AccessibleName = ModeLabel(mode);
        }

        public bool Active
        {
            get { return active; }
            set { if (active == value) return; active = value; Invalidate(); }
        }

        public float UiScale
        {
            get { return scale; }
            set
            {
                if (Math.Abs(scale - value) < 0.001F) return;
                scale = value;
                if (titleFont != null) titleFont.Dispose();
                if (subtitleFont != null) subtitleFont.Dispose();
                if (keyFont != null) keyFont.Dispose();
                titleFont = new Font("Microsoft YaHei UI", 12.75F * scale, FontStyle.Bold);
                subtitleFont = new Font("Microsoft YaHei UI", 7.5F * scale, FontStyle.Regular);
                keyFont = new Font("Microsoft YaHei UI", 8.25F * scale, FontStyle.Regular);
                if (icon != null) { icon.Dispose(); icon = null; }
                Invalidate();
            }
        }

        protected override void OnMouseEnter(EventArgs e)
        {
            hover = true;
            Invalidate();
            base.OnMouseEnter(e);
        }

        protected override void OnMouseLeave(EventArgs e)
        {
            hover = false;
            Invalidate();
            base.OnMouseLeave(e);
        }

        protected override void OnEnabledChanged(EventArgs e)
        {
            Invalidate();
            base.OnEnabledChanged(e);
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            e.Graphics.SmoothingMode = SmoothingMode.AntiAlias;
            Color background = active ? AccentColor : (hover && Enabled ? Color.FromArgb(35, 39, 50) : Color.FromArgb(29, 32, 39));
            Color border = active ? AccentColor : Color.FromArgb(42, 46, 56);
            Color body = active ? Color.White : SideTextColor;
            Color eye = active ? AccentColor : Color.FromArgb(29, 32, 39);
            Color sub = active ? Color.FromArgb(221, 225, 255) : SideSubColor;
            using (GraphicsPath path = RoundRect(new Rectangle(0, 0, Width - 1, Height - 1), S(10)))
            using (SolidBrush brush = new SolidBrush(background))
                e.Graphics.FillPath(brush, path);
            using (GraphicsPath path = RoundRect(new Rectangle(0, 0, Width - 1, Height - 1), S(10)))
            using (Pen pen = new Pen(border))
                e.Graphics.DrawPath(pen, path);

            int size = S(54);
            if (icon == null || iconSize != size)
            {
                if (icon != null) icon.Dispose();
                icon = BuildModeIcon(mode, size, body, eye);
                iconSize = size;
            }
            e.Graphics.DrawImage(icon, (Width - size) / 2, (int)Math.Round(Height * 0.20F), size, size);

            string key = mode == "hibernate" ? "zz" : (mode == "performance" ? "ϟ" : "·");
            Size keySize = TextRenderer.MeasureText(key, keyFont);
            TextRenderer.DrawText(e.Graphics, key, keyFont,
                new Rectangle(Width - keySize.Width - S(10), S(8), keySize.Width, keySize.Height), sub,
                TextFormatFlags.Left | TextFormatFlags.VerticalCenter | TextFormatFlags.NoPrefix);

            string title = ModeLabel(mode);
            Size titleSize = TextRenderer.MeasureText(title, titleFont);
            TextRenderer.DrawText(e.Graphics, title, titleFont,
                new Rectangle(0, (int)Math.Round(Height * 0.60F), Width, titleSize.Height), Enabled ? body : FaintColor,
                TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter | TextFormatFlags.EndEllipsis | TextFormatFlags.NoPrefix);
            Size subtitleSize = TextRenderer.MeasureText(subtitle, subtitleFont);
            TextRenderer.DrawText(e.Graphics, subtitle, subtitleFont,
                new Rectangle(S(8), (int)Math.Round(Height * 0.60F) + titleSize.Height + S(2), Width - S(16), subtitleSize.Height), Enabled ? sub : FaintColor,
                TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter | TextFormatFlags.EndEllipsis | TextFormatFlags.NoPrefix);
        }
    }

    private sealed class HeapSlider : Control
    {
        private int minimum = 1;
        private int maximum = 16;
        private int value = 8;
        private float scale = 1F;
        private bool dragging;

        public event EventHandler ValueChanged;

        public HeapSlider()
        {
            SetStyle(ControlStyles.AllPaintingInWmPaint | ControlStyles.OptimizedDoubleBuffer
                | ControlStyles.UserPaint | ControlStyles.ResizeRedraw | ControlStyles.Selectable, true);
            Cursor = Cursors.Hand;
            TabStop = true;
            BackColor = SurfaceColor;
        }

        public float UiScale
        {
            get { return scale; }
            set { scale = value; Invalidate(); }
        }

        public int Minimum
        {
            get { return minimum; }
            set
            {
                minimum = Math.Max(1, value);
                if (maximum < minimum) maximum = minimum;
                if (this.value < minimum) SetValue(minimum, true);
                Invalidate();
            }
        }

        public int Maximum
        {
            get { return maximum; }
            set
            {
                maximum = Math.Max(minimum, value);
                if (this.value > maximum) SetValue(maximum, true);
                Invalidate();
            }
        }

        public int Value
        {
            get { return value; }
            set { SetValue(value, true); }
        }

        private void SetValue(int next, bool raise)
        {
            next = Math.Max(minimum, Math.Min(maximum, next));
            if (next == value) return;
            value = next;
            Invalidate();
            if (raise && ValueChanged != null) ValueChanged(this, EventArgs.Empty);
        }

        private double Ratio(int candidate)
        {
            if (maximum <= minimum) return 0;
            if (candidate <= minimum) return 0;
            if (candidate >= maximum) return 1;
            return (Math.Log(candidate) - Math.Log(minimum)) / (Math.Log(maximum) - Math.Log(minimum));
        }

        private int FromRatio(double ratio)
        {
            if (ratio <= 0) return minimum;
            if (ratio >= 1) return maximum;
            double mapped = Math.Exp(Math.Log(minimum) + ratio * (Math.Log(maximum) - Math.Log(minimum)));
            return Math.Max(minimum, Math.Min(maximum, (int)Math.Round(mapped)));
        }

        private void SetFromX(int x)
        {
            int inset = (int)Math.Round(9 * scale);
            int width = Math.Max(1, Width - inset * 2);
            double ratio = (x - inset) / (double)width;
            if (ratio < 0) ratio = 0;
            if (ratio > 1) ratio = 1;
            Value = FromRatio(ratio);
        }

        protected override void OnMouseDown(MouseEventArgs e)
        {
            if (e.Button == MouseButtons.Left && Enabled)
            {
                dragging = true;
                Capture = true;
                Focus();
                SetFromX(e.X);
            }
            base.OnMouseDown(e);
        }

        protected override void OnMouseMove(MouseEventArgs e)
        {
            if (dragging) SetFromX(e.X);
            base.OnMouseMove(e);
        }

        protected override void OnMouseUp(MouseEventArgs e)
        {
            dragging = false;
            Capture = false;
            base.OnMouseUp(e);
        }

        protected override void OnKeyDown(KeyEventArgs e)
        {
            if (e.KeyCode == Keys.Left || e.KeyCode == Keys.Down) Value = value - 1;
            else if (e.KeyCode == Keys.Right || e.KeyCode == Keys.Up) Value = value + 1;
            else if (e.KeyCode == Keys.Home) Value = minimum;
            else if (e.KeyCode == Keys.End) Value = maximum;
            else base.OnKeyDown(e);
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            e.Graphics.SmoothingMode = SmoothingMode.AntiAlias;
            int inset = (int)Math.Round(9 * scale);
            int trackHeight = Math.Max(3, (int)Math.Round(4 * scale));
            int thumbRadius = Math.Max(6, (int)Math.Round(8 * scale));
            int top = (Height - trackHeight) / 2;
            Rectangle track = new Rectangle(inset, top, Math.Max(10, Width - inset * 2), trackHeight);
            using (GraphicsPath path = RoundRect(track, trackHeight / 2))
            using (SolidBrush brush = new SolidBrush(Enabled ? LineColor : Color.FromArgb(240, 242, 245)))
                e.Graphics.FillPath(brush, path);

            int thumbX = inset + (int)Math.Round((Width - inset * 2) * Ratio(value));
            if (thumbX > track.Left)
            {
                Rectangle filled = new Rectangle(track.Left, top, thumbX - track.Left, trackHeight);
                using (GraphicsPath path = RoundRect(filled, trackHeight / 2))
                using (SolidBrush brush = new SolidBrush(Enabled ? AccentColor : Color.FromArgb(180, 188, 200)))
                    e.Graphics.FillPath(brush, path);
            }
            Rectangle thumb = new Rectangle(thumbX - thumbRadius, Height / 2 - thumbRadius, thumbRadius * 2, thumbRadius * 2);
            using (SolidBrush brush = new SolidBrush(Color.White)) e.Graphics.FillEllipse(brush, thumb);
            using (Pen pen = new Pen(Enabled ? AccentColor : Color.FromArgb(180, 188, 200), Math.Max(2, (int)Math.Round(3 * scale))))
                e.Graphics.DrawEllipse(pen, thumb);
        }
    }

    private sealed class BufferedListView : ListView
    {
        public BufferedListView()
        {
            DoubleBuffered = true;
        }

        protected override void WndProc(ref Message m)
        {
            base.WndProc(ref m);
            if (m.Msg == 0x000F) DrawEmptyHint();
        }

        private void DrawEmptyHint()
        {
            int rowHeight = SmallImageList != null ? SmallImageList.ImageSize.Height : S(52);
            using (Font hintFont = new Font("Microsoft YaHei UI", Math.Max(6F, 9.75F * uiScale), FontStyle.Regular))
            {
                int headerHeight = hintFont.Height + S(10);
                int top = headerHeight + Items.Count * rowHeight;
                Rectangle area = new Rectangle(0, top, ClientSize.Width, Math.Max(0, ClientSize.Height - top));
                if (area.Height < S(24)) return;
                using (Graphics graphics = CreateGraphics())
                {
                    TextRenderer.DrawText(graphics, "选择左侧实例查看详情", hintFont, area, FaintColor,
                        TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter | TextFormatFlags.NoPrefix);
                }
            }
        }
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
        return AccentColor;
    }

    private static Color ModeSoft(string mode)
    {
        return AccentSoft;
    }

    private static void ApplyModeButtons(string current)
    {
        string mode = NormalizeMode(current);
        foreach (KeyValuePair<string, ModeButton> pair in ModeButtons)
        {
            pair.Value.Active = pair.Key == mode;
            pair.Value.Enabled = !modeBusy;
        }
    }

    private static Image BuildModeIcon(string mode, int size, Color bodyColor, Color eyeColor)
    {
        Bitmap bitmap = new Bitmap(size, size);
        using (Graphics graphics = Graphics.FromImage(bitmap))
        {
            graphics.SmoothingMode = SmoothingMode.AntiAlias;
            graphics.Clear(Color.Transparent);
            // Draw on a 24-unit canvas and scale once, so the whale keeps its
            // proportions and stroke weight at every icon size.
            const float unit = 24F;
            float iconScale = size / unit;
            graphics.ScaleTransform(iconScale, iconScale);
            Color color = bodyColor;
            string normalized = NormalizeMode(mode);
            bool performance = normalized == "performance";
            bool hibernate = normalized == "hibernate";
            float shift = performance ? 0.5F : 0F;
            using (SolidBrush brush = new SolidBrush(color))
            using (Pen pen = new Pen(color, 1.7F))
            using (Pen zPen = new Pen(color, 1.3F))
            {
                if (performance)
                {
                    // A bolt above the whale reads as "performance" at large
                    // sizes; horizontal speed bars turned into a comb and cut
                    // through the body when the icon was enlarged.
                    PointF[] bolt = new PointF[]
                    {
                        new PointF(17.5F, 0.5F), new PointF(21.5F, 0.5F), new PointF(19.5F, 3.8F),
                        new PointF(21.8F, 3.8F), new PointF(16.8F, 8.2F), new PointF(18.2F, 4.8F),
                        new PointF(15.8F, 4.8F)
                    };
                    graphics.FillPolygon(brush, bolt);
                }
                using (GraphicsPath body = new GraphicsPath())
                {
                    body.AddEllipse(3.5F + shift, 7F, 17.5F, 12F);
                    body.AddPolygon(new PointF[]
                    {
                        new PointF(4F + shift, 10.5F), new PointF(0.8F + shift, 6.8F), new PointF(1.6F + shift, 14.2F)
                    });
                    body.AddPolygon(new PointF[]
                    {
                        new PointF(11F + shift, 7.2F), new PointF(13.2F + shift, 3.2F), new PointF(15.2F + shift, 8F)
                    });
                    graphics.FillPath(brush, body);
                }
                if (hibernate)
                {
                    graphics.DrawLine(pen, 17.8F + shift, 13F, 20.2F + shift, 13F);
                    DrawZ(graphics, zPen, 19.2F, 0.8F, 3F, 3F);
                    DrawZ(graphics, zPen, 21.2F, 4F, 2.2F, 2.2F);
                }
                using (SolidBrush eyeBrush = new SolidBrush(eyeColor))
                    graphics.FillEllipse(eyeBrush, 17.8F + shift, 11.8F, 2.6F, 2.6F);
            }
        }
        return bitmap;
    }

    private static void DrawZ(Graphics graphics, Pen pen, float x, float y, float width, float height)
    {
        graphics.DrawLine(pen, x, y, x + width, y);
        graphics.DrawLine(pen, x + width, y, x, y + height);
        graphics.DrawLine(pen, x, y + height, x + width, y + height);
    }

    private static LauncherBridge ReadBridgeFile(string path, string instanceName, bool requireInstance)
    {
        try
        {
            if (!File.Exists(path)) return null;
            string json = File.ReadAllText(path, Encoding.UTF8);
            LauncherBridge bridge = new LauncherBridge();
            bridge.Origin = JsonString(json, "origin");
            bridge.Token = JsonString(json, "token");
            bridge.InstanceId = JsonString(json, "instanceId");
            int pid = JsonInt(json, "pid");
            bridge.Pid = pid;
            if (string.IsNullOrEmpty(bridge.Origin)) return null;
            if (requireInstance && !string.IsNullOrEmpty(bridge.InstanceId) &&
                !string.Equals(bridge.InstanceId, instanceName, StringComparison.OrdinalIgnoreCase)) return null;
            if (pid > 0 && !ProcessAlive(pid)) return null;
            return bridge;
        }
        catch { return null; }
    }

    private static LauncherBridge ReadBridge(string instanceName)
    {
        LauncherBridge bridge = ReadBridgeFile(
            Path.Combine(DataRoot, "instances", instanceName ?? "", "launcher-bridge.json"), instanceName, true);
        if (bridge != null) return bridge;
        // Older launches may have written the bridge under a different display
        // name; accept the root fallback only when it belongs to this instance.
        bridge = ReadBridgeFile(Path.Combine(DataRoot, "launcher-bridge.json"), instanceName, false);
        if (bridge != null) return bridge;
        try
        {
            foreach (string directory in Directory.GetDirectories(Path.Combine(DataRoot, "instances")))
            {
                if (!string.Equals(Path.GetFileName(directory), instanceName ?? "", StringComparison.OrdinalIgnoreCase)) continue;
                bridge = ReadBridgeFile(Path.Combine(directory, "launcher-bridge.json"), instanceName, true);
                if (bridge != null) return bridge;
            }
        }
        catch { }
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

    private static int ParentProcessId(int pid)
    {
        try
        {
            using (ManagementObjectSearcher searcher = new ManagementObjectSearcher(
                "SELECT ParentProcessId FROM Win32_Process WHERE ProcessId=" + pid.ToString(CultureInfo.InvariantCulture)))
            using (ManagementObjectCollection rows = searcher.Get())
            {
                foreach (ManagementBaseObject row in rows)
                {
                    object value = row["ParentProcessId"];
                    if (value != null) return Convert.ToInt32(value, CultureInfo.InvariantCulture);
                }
            }
        }
        catch { }
        return 0;
    }

    private static int FindMainProcessId(int bridgePid)
    {
        int pid = bridgePid;
        try
        {
            using (Process process = Process.GetProcessById(bridgePid))
            {
                if (string.Equals(process.ProcessName, ExeName, StringComparison.OrdinalIgnoreCase))
                    return bridgePid;
            }
        }
        catch { }
        for (int depth = 0; depth < 8 && pid > 0; depth++)
        {
            int parent = ParentProcessId(pid);
            if (parent <= 0) break;
            try
            {
                using (Process process = Process.GetProcessById(parent))
                {
                    if (string.Equals(process.ProcessName, ExeName, StringComparison.OrdinalIgnoreCase))
                        return parent;
                }
            }
            catch { }
            pid = parent;
        }
        return 0;
    }

    private static int FindRunningMainPid(Instance item)
    {
        string expected = ResolveExecutable(item == null ? null : item.ExecutablePath);
        Process[] processes = Process.GetProcessesByName(ExeName);
        int fallback = 0;
        try
        {
            for (int i = 0; i < processes.Length; i++)
            {
                try
                {
                    if (processes[i].HasExited) continue;
                    string path = null;
                    try { path = processes[i].MainModule == null ? null : processes[i].MainModule.FileName; } catch { }
                    if (!string.IsNullOrEmpty(expected) && !string.IsNullOrEmpty(path) &&
                        string.Equals(Path.GetFullPath(path), Path.GetFullPath(expected), StringComparison.OrdinalIgnoreCase))
                        return processes[i].Id;
                    if (fallback == 0) fallback = processes[i].Id;
                }
                catch { }
            }
        }
        finally
        {
            for (int i = 0; i < processes.Length; i++) { try { processes[i].Dispose(); } catch { } }
        }
        return fallback;
    }

    private static bool StopProcessTree(int pid, int timeoutMs)
    {
        if (pid <= 0) return false;
        try
        {
            string taskkill = Path.Combine(Environment.SystemDirectory, "taskkill.exe");
            ProcessStartInfo stop = new ProcessStartInfo(taskkill,
                "/PID " + pid.ToString(CultureInfo.InvariantCulture) + " /T /F");
            stop.UseShellExecute = false;
            stop.CreateNoWindow = true;
            using (Process process = Process.Start(stop))
            {
                if (process != null && !process.WaitForExit(timeoutMs))
                {
                    try { process.Kill(); } catch { }
                }
            }
            int waited = 0;
            while (waited < timeoutMs)
            {
                if (!ProcessAlive(pid)) return true;
                System.Threading.Thread.Sleep(200);
                waited += 200;
            }
            return !ProcessAlive(pid);
        }
        catch { return false; }
    }

    private static LauncherBridge WaitForBridge(string instanceName, int timeoutMs)
    {
        int waited = 0;
        while (waited < timeoutMs)
        {
            LauncherBridge bridge = ReadBridge(instanceName);
            if (bridge != null) return bridge;
            System.Threading.Thread.Sleep(500);
            waited += 500;
        }
        return null;
    }

    private static int JsonInt(string json, string key)
    {
        if (string.IsNullOrEmpty(json)) return 0;
        Match match = Regex.Match(json, "\"" + Regex.Escape(key) + "\"\\s*:\\s*\"?(-?\\d+)\"?");
        int value;
        return match.Success && int.TryParse(match.Groups[1].Value, NumberStyles.Integer,
            CultureInfo.InvariantCulture, out value) ? value : 0;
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
            item.Mode = NormalizeMode(mode);
            SaveInstances();
            UpdateInstanceRow(item);
            ApplyModeButtons(item.Mode);
            string instanceName = item.Name;
            int runningPid = FindRunningMainPid(item);
            if (runningPid > 0)
            {
                if (!ProbeHeap()) return;
                item.HeapGB = Decimal.ToInt32(heapBox.Value);
                // The client is running but its plugin did not publish a bridge
                // (for example an older bundle). Restart it so the bundled Fang 3.13.5
                // plugin can publish the bridge and apply the selected mode.
                modeBusy = true;
                modeStatusLabel.Text = "未读取到模式桥接，正在重启主程序并切换到「" + ModeLabel(mode) + "」…";
                SetStatus("正在重启主程序以应用模式：" + ModeLabel(mode) + "。");
                System.Threading.ThreadPool.QueueUserWorkItem(delegate
                {
                    RestartForMode(instanceName, mode, runningPid);
                });
                return;
            }
            // No client is running: start the selected instance with the target
            // mode, then wait for its bridge and apply it once the host is ready.
            if (!ProbeHeap()) return;
            item.HeapGB = Decimal.ToInt32(heapBox.Value);
            modeBusy = true;
            modeStatusLabel.Text = "未检测到运行中的客户端，正在启动并切换到「" + ModeLabel(mode) + "」…";
            SetStatus("正在启动实例 " + instanceName + "，应用模式：" + ModeLabel(mode) + "。");
            try
            {
                StartInstance(item);
            }
            catch (Exception failure)
            {
                modeBusy = false;
                modeStatusLabel.Text = "启动失败：" + failure.Message;
                SetStatus("启动失败：" + failure.Message);
                return;
            }
            System.Threading.ThreadPool.QueueUserWorkItem(delegate
            {
                StartForMode(instanceName, mode);
            });
            return;
        }
        modeBusy = true;
        ApplyModeButtons(item.Mode);
        modeStatusLabel.Text = "正在切换到「" + ModeLabel(mode) + "」…";
        string runningInstance = item.Name;
        int bridgePid = bridge.Pid;
        System.Threading.ThreadPool.QueueUserWorkItem(delegate
        {
            int status;
            string json = HttpJson("POST", bridge.Origin + "/fang/api/dsh-mode", bridge.Token,
                "{\"mode\":\"" + NormalizeMode(mode) + "\"}", out status);
            if (mainForm == null || mainForm.IsDisposed) return;
            try
            {
                mainForm.BeginInvoke(new Action(delegate { FinishModeSwitch(runningInstance, mode, json, status, bridgePid); }));
            }
            catch { modeBusy = false; }
        });
    }

    private static void StartForMode(string instanceName, string target)
    {
        string error = null;
        try
        {
            LauncherBridge bridge = WaitForBridge(instanceName, 45000);
            if (bridge == null) throw new InvalidOperationException("主程序启动后未在 45 秒内就绪。");
            int status;
            string json = HttpJson("POST", bridge.Origin + "/fang/api/dsh-mode", bridge.Token,
                "{\"mode\":\"" + NormalizeMode(target) + "\"}", out status);
            string modeError = JsonString(json, "error");
            if (status < 200 || status >= 300 || !string.IsNullOrEmpty(modeError))
                throw new InvalidOperationException("应用模式失败：" +
                    (string.IsNullOrEmpty(modeError) ? "HTTP " + status.ToString(CultureInfo.InvariantCulture) : modeError));
        }
        catch (Exception failure)
        {
            error = failure.Message;
        }
        if (mainForm == null || mainForm.IsDisposed) return;
        try
        {
            mainForm.BeginInvoke(new Action(delegate { FinishRestart(instanceName, target, error); }));
        }
        catch { modeBusy = false; }
    }

    private static void FinishModeSwitch(string instanceName, string target, string json, int status, int bridgePid)
    {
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
            modeBusy = false;
            modeStatusLabel.Text = "已切换到「" + ModeLabel(target) + "」；右下角按钮会按真实状态更新。";
            SetStatus("模式切换完成：" + ModeLabel(target) + "。");
            return;
        }
        modeBusy = false;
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

    private static void RestartForMode(string instanceName, string target, int bridgePid)
    {
        string error = null;
        try
        {
            int mainPid = FindMainProcessId(bridgePid);
            if (mainPid <= 0) throw new InvalidOperationException("找不到主程序进程，无法重启。");
            if (!StopProcessTree(mainPid, 15000)) throw new InvalidOperationException("停止主程序超时。");
            System.Threading.Thread.Sleep(800);
            Instance item = Find(instanceName);
            if (item == null) throw new InvalidOperationException("实例配置已被删除。");
            Process started = StartInstance(item);
            if (started == null) throw new InvalidOperationException("无法启动主程序。");
            int startedPid = started.Id;
            System.Threading.ThreadPool.QueueUserWorkItem(delegate
            {
                System.Threading.Thread.Sleep(8000);
                StartRepairMonitor(item, startedPid);
            });
            LauncherBridge bridge = WaitForBridge(instanceName, 45000);
            if (bridge == null) throw new InvalidOperationException("主程序重启后未在 45 秒内就绪。");
            int status;
            string json = HttpJson("POST", bridge.Origin + "/fang/api/dsh-mode", bridge.Token,
                "{\"mode\":\"" + NormalizeMode(target) + "\"}", out status);
            string modeError = JsonString(json, "error");
            if (status < 200 || status >= 300 || !string.IsNullOrEmpty(modeError))
                throw new InvalidOperationException("重启后重新应用模式失败：" +
                    (string.IsNullOrEmpty(modeError) ? "HTTP " + status.ToString(CultureInfo.InvariantCulture) : modeError));
        }
        catch (Exception failure)
        {
            error = failure.Message;
        }
        if (mainForm == null || mainForm.IsDisposed) return;
        try
        {
            mainForm.BeginInvoke(new Action(delegate { FinishRestart(instanceName, target, error); }));
        }
        catch { modeBusy = false; }
    }

    private static void FinishRestart(string instanceName, string target, string error)
    {
        modeBusy = false;
        Instance item = Find(instanceName);
        if (item != null) ApplyModeButtons(item.Mode);
        if (string.IsNullOrEmpty(error))
        {
            modeStatusLabel.Text = "已切换到「" + ModeLabel(target) + "」并重启主程序；右下角按钮会按真实状态更新。";
            SetStatus("模式切换完成并已重启主程序：" + ModeLabel(target) + "。");
            SyncModeStatus();
            return;
        }
        modeStatusLabel.Text = "模式已切换，但重启主程序失败：" + error + "；请手动重启客户端。";
        SetStatus("模式已切换，但重启失败：" + error);
    }

    private static void SyncModeStatus()
    {
        if (modeBusy || modeSyncBusy || list == null || list.SelectedItems.Count == 0) return;
        Instance item = (Instance)list.SelectedItems[0].Tag;
        LauncherBridge bridge = ReadBridge(item.Name);
        if (bridge == null)
        {
            int runningPid = FindRunningMainPid(item);
            modeStatusLabel.Text = runningPid > 0
                ? "检测到主程序正在运行，但尚未读取到模式桥接；点击上方模式按钮将重启并应用。"
                : "未检测到运行中的客户端；点击上方模式按钮将启动客户端并应用。";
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
        if (listCountLabel != null) listCountLabel.Text = "共 " + Instances.Count + " 个";
        if (list.Items.Count > 0) list.Items[0].Selected = true;
    }

    private static void ShowSelected()
    {
        if (loading || list.SelectedItems.Count == 0) return;
        Instance item = (Instance)list.SelectedItems[0].Tag;
        nameBox.Text = item.Name;
        if (item.HeapGB > heapBox.Maximum)
        {
            // Preserve a saved large-heap request until it is probed; launching
            // still requires a successful runtime measurement.
            heapBox.Maximum = item.HeapGB;
            heapSlider.Maximum = item.HeapGB;
        }
        heapSync = true;
        heapBox.Value = Math.Max(HeapMinGB, Math.Min(HeapMaxGB, item.HeapGB));
        heapSlider.Value = Math.Max(heapSlider.Minimum, Math.Min(heapSlider.Maximum, item.HeapGB));
        heapSync = false;
        archiveBox.Value = Math.Max(ArchiveMinGB, Math.Min(ArchiveMaxGB, item.ArchiveGB));
        pathBox.Text = item.ExecutablePath;
        if (crumbRest != null) crumbRest.Text = " / " + item.Name;
        RefreshHeapValue();
        ApplyModeButtons(item.Mode);
        SyncModeStatus();
    }

    private static void CreateInstance()
    {
        string name = "instance2";
        for (int index = 2; Find(name) != null; index++) name = "instance" + index;
        Instance item = new Instance();
        item.Name = name;
        item.HeapGB = Math.Max(HeapMinGB, Math.Min(8, measuredHeapMaxGB > 0 ? measuredHeapMaxGB : 8));
        item.ArchiveGB = 64;
        item.ExecutablePath = ResolveExecutable(null) ?? "";
        item.Mode = "standard";
        Instances.Add(item);
        SaveInstances();
        ReloadList();
        SelectByName(name);
        ShowSelected();
        nameBox.Focus();
        nameBox.SelectAll();
        SetStatus("已新建实例 " + name + "；可直接启动，或修改名称/路径后点「新建 / 保存实例」。");
    }

    private static void SaveFromForm()
    {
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
            Instance selected = list.SelectedItems.Count == 0 ? null : (Instance)list.SelectedItems[0].Tag;
            if (selected != null && !string.Equals(selected.Name, "main", StringComparison.OrdinalIgnoreCase))
            {
                // Renaming the instance created by the New button should update
                // that row instead of adding a duplicate.
                selected.Name = name;
                existing = selected;
            }
            else
            {
                existing = new Instance();
                existing.Name = name;
                Instances.Add(existing);
            }
        }
        existing.HeapGB = Decimal.ToInt32(heapBox.Value);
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

    private static string QuoteArg(string value)
    {
        return "\"" + (value ?? "").Replace("\"", "\\\"") + "\"";
    }

    private static string ArchiveScriptPath()
    {
        string[] candidates = new string[]
        {
            Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "archive", "archive-instance.ps1"),
            Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "..", "archive", "archive-instance.ps1"),
        };
        for (int i = 0; i < candidates.Length; i++)
        {
            string full = Path.GetFullPath(candidates[i]);
            if (File.Exists(full)) return full;
        }
        return null;
    }

    private static void RunArchiveScript(string arguments, string label)
    {
        string script = ArchiveScriptPath();
        if (script == null)
        {
            MessageBox.Show("找不到 archive-instance.ps1。请重新安装客户端，或确认安装目录下的 archive 文件夹存在。",
                ProductName, MessageBoxButtons.OK, MessageBoxIcon.Warning);
            return;
        }
        SetStatus(label + "：正在执行归档引擎…");
        System.Threading.ThreadPool.QueueUserWorkItem(delegate
        {
            string output = "";
            string error = "";
            int exitCode = -1;
            try
            {
                ProcessStartInfo start = new ProcessStartInfo("powershell.exe");
                start.UseShellExecute = false;
                start.CreateNoWindow = true;
                start.RedirectStandardOutput = true;
                start.RedirectStandardError = true;
                start.Arguments = "-NoProfile -ExecutionPolicy Bypass -File " + QuoteArg(script) + " " + arguments;
                using (Process process = new Process())
                {
                    process.StartInfo = start;
                    process.Start();
                    var outputTask = process.StandardOutput.ReadToEndAsync();
                    var errorTask = process.StandardError.ReadToEndAsync();
                    if (!process.WaitForExit(600000))
                    {
                        try { process.Kill(); } catch { }
                        error = "归档引擎超过 10 分钟未结束，已终止。";
                    }
                    else
                    {
                        exitCode = process.ExitCode;
                    }
                    output = outputTask.GetAwaiter().GetResult();
                    string stderr = errorTask.GetAwaiter().GetResult();
                    if (error.Length == 0) error = stderr;
                }
            }
            catch (Exception failure)
            {
                error = failure.Message;
            }
            if (mainForm == null || mainForm.IsDisposed) return;
            try
            {
                mainForm.BeginInvoke(new Action(delegate
                {
                    if (exitCode == 0)
                        SetStatus(label + "：完成。" + Trim(output, 400));
                    else
                        SetStatus(label + "：失败（exit " + exitCode + "）。" + Trim(error.Length > 0 ? error : output, 400));
                }));
            }
            catch { }
        });
    }

    private static string RepairScriptPath()
    {
        string[] candidates = new string[]
        {
            Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "repair", "Repair-DshClient.ps1"),
            Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "..", "repair", "Repair-DshClient.ps1"),
        };
        for (int i = 0; i < candidates.Length; i++)
        {
            string full = Path.GetFullPath(candidates[i]);
            if (File.Exists(full)) return full;
        }
        return null;
    }

    private static RepairRunResult RunRepairTool(string action, Instance item, string executablePath, bool online, bool confirm)
    {
        RepairRunResult result = new RepairRunResult();
        string script = RepairScriptPath();
        if (script == null)
        {
            result.Error = "找不到 repair\\Repair-DshClient.ps1。请重新安装客户端，或确认安装目录下的 repair 文件夹存在。";
            return result;
        }
        string dshHome = Path.Combine(DataRoot, "instances", item.Name, "dsh-home");
        string arguments = "-NoProfile -ExecutionPolicy Bypass -File " + QuoteArg(script) +
            " -Action " + action +
            " -InstanceName " + QuoteArg(item.Name) +
            " -DshHome " + QuoteArg(dshHome) +
            " -DataRoot " + QuoteArg(DataRoot) +
            " -ExecutablePath " + QuoteArg(executablePath) +
            " -ReportRoot " + QuoteArg(Path.Combine(DataRoot, "repair")) +
            (online ? " -Online" : "") +
            (confirm ? " -Confirm" : "");
        try
        {
            ProcessStartInfo start = new ProcessStartInfo("powershell.exe");
            start.UseShellExecute = false;
            start.CreateNoWindow = true;
            start.RedirectStandardOutput = true;
            start.RedirectStandardError = true;
            start.StandardOutputEncoding = Encoding.UTF8;
            start.StandardErrorEncoding = Encoding.UTF8;
            start.Arguments = arguments;
            using (Process process = new Process())
            {
                process.StartInfo = start;
                process.Start();
                var outputTask = process.StandardOutput.ReadToEndAsync();
                var errorTask = process.StandardError.ReadToEndAsync();
                if (!process.WaitForExit(300000))
                {
                    try { process.Kill(); } catch { }
                    result.Error = "修复工具超过 5 分钟未结束，已终止。";
                }
                else
                {
                    result.ExitCode = process.ExitCode;
                }
                result.Output = outputTask.GetAwaiter().GetResult();
                result.Error = result.Error.Length > 0 ? result.Error : errorTask.GetAwaiter().GetResult();
            }
        }
        catch (Exception failure)
        {
            result.Error = failure.Message;
        }
        result.ReportPath = ReadOutputValue(result.Output, "REPORT=");
        result.SummaryPath = ReadOutputValue(result.Output, "SUMMARY_PATH=");
        result.Summary = ReadOutputValue(result.Output, "SUMMARY_TEXT=");
        return result;
    }

    private static string ReadOutputValue(string output, string prefix)
    {
        if (string.IsNullOrEmpty(output)) return "";
        string[] lines = output.Replace("\r\n", "\n").Split(new char[] { '\n' });
        for (int i = 0; i < lines.Length; i++)
        {
            string line = lines[i].Trim();
            if (line.StartsWith(prefix, StringComparison.Ordinal)) return line.Substring(prefix.Length).Trim();
        }
        return "";
    }

    private static bool StartRepairMonitor(Instance item, int processId)
    {
        if (item == null || processId <= 0) return false;
        string script = RepairScriptPath();
        if (script == null) return false;
        try
        {
            string dshHome = Path.Combine(DataRoot, "instances", item.Name, "dsh-home");
            ProcessStartInfo start = new ProcessStartInfo("powershell.exe");
            start.UseShellExecute = false;
            start.CreateNoWindow = true;
            start.WindowStyle = ProcessWindowStyle.Hidden;
            start.Arguments = "-NoProfile -ExecutionPolicy Bypass -File " + QuoteArg(script) +
                " -Action Monitor" +
                " -InstanceName " + QuoteArg(item.Name) +
                " -DshHome " + QuoteArg(dshHome) +
                " -DataRoot " + QuoteArg(DataRoot) +
                " -ExecutablePath " + QuoteArg(ResolveExecutable(item.ExecutablePath)) +
                " -ReportRoot " + QuoteArg(Path.Combine(DataRoot, "repair")) +
                " -ProcessId " + processId.ToString(CultureInfo.InvariantCulture) +
                " -MonitorSeconds 43200 -IntervalSeconds 5";
            using (Process monitor = Process.Start(start))
            {
                if (monitor != null) monitor.Dispose();
            }
            return true;
        }
        catch
        {
            return false;
        }
    }

    private static void RepairSelected()
    {
        if (list.SelectedItems.Count == 0) return;
        Instance item = (Instance)list.SelectedItems[0].Tag;
        string executablePath = ResolveExecutable(item.ExecutablePath);
        if (!File.Exists(executablePath))
        {
            MessageBox.Show("实例 " + item.Name + " 的客户端可执行文件不存在：\n" + executablePath +
                "\n\n请先在编辑器里修正路径并保存。", ProductName, MessageBoxButtons.OK, MessageBoxIcon.Warning);
            return;
        }
        if (RepairScriptPath() == null)
        {
            MessageBox.Show("找不到 repair\\Repair-DshClient.ps1。请重新安装客户端，或确认安装目录下的 repair 文件夹存在。",
                ProductName, MessageBoxButtons.OK, MessageBoxIcon.Warning);
            return;
        }
        RepairForm dialog = new RepairForm(item, executablePath);
        dialog.ShowDialog(mainForm);
        SetStatus("一键修复窗口已关闭；报告在 " + Path.Combine(DataRoot, "repair", "reports") + "。");
    }

    private sealed class RepairRunResult
    {
        public int ExitCode = -1;
        public string Output = "";
        public string Error = "";
        public string ReportPath = "";
        public string SummaryPath = "";
        public string Summary = "";
    }

    private static void ArchiveSelected()
    {
        if (list.SelectedItems.Count == 0) return;
        Instance item = (Instance)list.SelectedItems[0].Tag;
        string dshHome = Path.Combine(DataRoot, "instances", item.Name, "dsh-home");
        if (!Directory.Exists(dshHome))
        {
            MessageBox.Show("实例 " + item.Name + " 的 DSH_HOME 不存在：\n" + dshHome, ProductName,
                MessageBoxButtons.OK, MessageBoxIcon.Warning);
            return;
        }
        DialogResult choice = MessageBox.Show(
            "归档实例 " + item.Name + " 的 DSH_HOME？\n\n" + dshHome +
            "\n\n是：归档成功并校验后把源数据移入 archive\\recycle\n否：只归档，保留源数据\n取消：停止",
            ProductName, MessageBoxButtons.YesNoCancel, MessageBoxIcon.Question);
        if (choice == DialogResult.Cancel) return;
        bool prune = choice == DialogResult.Yes;
        string arguments = "-Mode Archive -InstanceName " + QuoteArg(item.Name) +
            " -DshHome " + QuoteArg(dshHome) +
            " -DataRoot " + QuoteArg(DataRoot) +
            " -ArchiveGB " + item.ArchiveGB.ToString(CultureInfo.InvariantCulture) +
            (prune ? " -Prune" : "");
        RunArchiveScript(arguments, "归档 " + item.Name);
    }

    private static void RestoreSelected()
    {
        if (list.SelectedItems.Count == 0) return;
        Instance item = (Instance)list.SelectedItems[0].Tag;
        OpenFileDialog dialog = new OpenFileDialog();
        dialog.Filter = "Weng 归档 (*.tar.zst;*.tar.gz)|*.tar.zst;*.tar.gz|所有文件 (*.*)|*.*";
        dialog.Title = "选择要恢复到实例 " + item.Name + " 的归档";
        if (dialog.ShowDialog() != DialogResult.OK) return;
        string dshHome = Path.Combine(DataRoot, "instances", item.Name, "dsh-home");
        if (Directory.Exists(dshHome) && Directory.GetFileSystemEntries(dshHome).Length > 0)
        {
            if (MessageBox.Show("目标实例目录非空，恢复会先把现有目录整体移入 archive\\recycle，再落位归档内容：\n" + dshHome + "\n\n继续？",
                ProductName, MessageBoxButtons.OKCancel, MessageBoxIcon.Warning) != DialogResult.OK) return;
        }
        string arguments = "-Mode Restore -InstanceName " + QuoteArg(item.Name) +
            " -DshHome " + QuoteArg(dshHome) +
            " -DataRoot " + QuoteArg(DataRoot) +
            " -ArchivePath " + QuoteArg(dialog.FileName) +
            " -TargetPath " + QuoteArg(dshHome) + " -Force";
        RunArchiveScript(arguments, "恢复 " + item.Name);
    }

    private static void LaunchSelected()
    {
        if (list.SelectedItems.Count == 0) return;
        Instance item = (Instance)list.SelectedItems[0].Tag;
        string exe = ResolveExecutable(item.ExecutablePath);
        if (exe == null)
        {
            MessageBox.Show("找不到 " + ExeName + " 可执行文件。请在右侧选择安装目录下的 " + ExeName + ".exe。", ProductName,
                MessageBoxButtons.OK, MessageBoxIcon.Warning);
            return;
        }
        if (!ProbeHeap()) return;
        item.HeapGB = Decimal.ToInt32(heapBox.Value);
        try
        {
            Process process = StartInstance(item);
            int pid = process == null ? 0 : process.Id;
            bool monitored = pid > 0 && StartRepairMonitor(item, pid);
            SetStatus("已启动实例 " + item.Name + "（PID " + (pid > 0 ? pid.ToString() : "?") +
                "）。默认以普通权限运行；三态冻结需手动以管理员身份启动。" +
                (monitored ? " 后台崩溃监控已启动。" : ""));
        }
        catch (Exception error)
        {
            MessageBox.Show("启动失败：" + error.Message, ProductName, MessageBoxButtons.OK, MessageBoxIcon.Error);
        }
    }

    private static Process StartInstance(Instance item)
    {
        string exe = ResolveExecutable(item.ExecutablePath);
        if (exe == null) throw new InvalidOperationException("找不到 " + ExeName + ".exe。");
        // Single heap contract: the UI, the Electron main process, the Host
        // child and the launcher all use the measured 1..16 GiB value.
        int runtimeLimit = measuredHeapMaxGB > 0 ? Math.Min(HeapMaxGB, measuredHeapMaxGB) : HeapMaxGB;
        int effectiveHeap = Math.Max(HeapMinGB, Math.Min(item.HeapGB, runtimeLimit));
        item.HeapGB = effectiveHeap;
        ProcessStartInfo start = new ProcessStartInfo(exe);
        start.UseShellExecute = false;
        start.Arguments = "--js-flags=--max-old-space-size=" + (effectiveHeap * 1024).ToString(CultureInfo.InvariantCulture);
        start.EnvironmentVariables["JIAOSHOUJIA_INSTANCE_ID"] = item.Name;
        start.EnvironmentVariables["JIAOSHOUJIA_HEAP_GB"] = effectiveHeap.ToString(CultureInfo.InvariantCulture);
        start.EnvironmentVariables["JIAOSHOUJIA_RUNTIME_HEAP_LIMIT_GB"] = runtimeLimit.ToString(CultureInfo.InvariantCulture);
        start.EnvironmentVariables["JIAOSHOUJIA_EFFECTIVE_HEAP_GB"] = effectiveHeap.ToString(CultureInfo.InvariantCulture);
        start.EnvironmentVariables["JIAOSHOUJIA_MODE"] = item.Mode;
        start.EnvironmentVariables["JIAOSHOUJIA_AVAILABLE_PHYSICAL_GB"] = availablePhysicalGB.ToString("0.##", CultureInfo.InvariantCulture);
        start.EnvironmentVariables["JIAOSHOUJIA_ARCHIVE_GB"] = item.ArchiveGB.ToString(CultureInfo.InvariantCulture);
        start.EnvironmentVariables["DSH_HOME"] = Path.Combine(DataRoot, "instances", item.Name, "dsh-home");
        return Process.Start(start);
    }

    private static void BrowseExecutable()
    {
        OpenFileDialog dialog = new OpenFileDialog();
        dialog.Filter = "脚手架+ (" + ExeName + ".exe)|" + ExeName + ".exe|可执行文件 (*.exe)|*.exe";
        dialog.Title = "选择 " + ExeName + ".exe";
        if (dialog.ShowDialog() == DialogResult.OK) pathBox.Text = dialog.FileName;
    }

    private static string HostProbeExecutable(string desktopExe)
    {
        // The Electron executable owns only the UI. Production Host and Fang
        // Workers run on this bundled Node, so probe the runtime that actually
        // receives JIAOSHOUJIA_HEAP_GB instead of reporting Electron's 4 GiB clamp.
        string directory = Path.GetDirectoryName(desktopExe) ?? "";
        string bundledNode = Path.Combine(directory, "resources", "runtime", "primary-runtime",
            "dependencies", "node", "bin", "node.exe");
        return File.Exists(bundledNode) ? bundledNode : desktopExe;
    }

    private static bool ProbeHeap()
    {
        string exe = ResolveExecutable(pathBox.Text);
        if (exe == null)
        {
            MessageBox.Show("请先选择 " + ExeName + ".exe，才能探测它真实授予的堆上限。", ProductName,
                MessageBoxButtons.OK, MessageBoxIcon.Warning);
            return false;
        }
        int requested = Decimal.ToInt32(heapBox.Value);
        string probeExe = HostProbeExecutable(exe);
        string scriptPath = Path.Combine(ConfigRoot, "heap-probe-" + Guid.NewGuid().ToString("N") + ".cjs");
        try
        {
            Directory.CreateDirectory(ConfigRoot);
            File.WriteAllText(scriptPath,
                "const v8=require('node:v8');const s=v8.getHeapStatistics();" +
                "process.stdout.write(JSON.stringify({limit:s.heap_size_limit,runtime:process.versions.electron||process.version}));",
                new UTF8Encoding(false));
            ProcessStartInfo start = new ProcessStartInfo(probeExe);
            start.UseShellExecute = false;
            start.RedirectStandardOutput = true;
            start.RedirectStandardError = true;
            start.CreateNoWindow = true;
            // Probe the maximum accepted input, not just the current selection.
            // The reported heap_size_limit is the only source for slider.Maximum.
            start.Arguments = "--max-old-space-size=" + (HeapMaxGB * 1024).ToString(CultureInfo.InvariantCulture) + " \"" + scriptPath + "\"";
            start.EnvironmentVariables["ELECTRON_RUN_AS_NODE"] = "1";
            using (Process process = new Process())
            {
                process.StartInfo = start;
                StringBuilder outputBuffer = new StringBuilder();
                StringBuilder errorBuffer = new StringBuilder();
                process.OutputDataReceived += delegate(object sender, DataReceivedEventArgs line) { if (line.Data != null) outputBuffer.AppendLine(line.Data); };
                process.ErrorDataReceived += delegate(object sender, DataReceivedEventArgs line) { if (line.Data != null) errorBuffer.AppendLine(line.Data); };
                if (!process.Start())
                {
                    SetStatus("探测失败：无法启动所选运行时；保持当前默认，不启动超大堆。");
                    return false;
                }
                process.BeginOutputReadLine();
                process.BeginErrorReadLine();
                if (process.WaitForExit(20000) == false)
                {
                    try { process.Kill(); } catch { }
                    SetStatus("探测超时：运行时 20 秒内没有返回 heap_size_limit；保持当前默认，不启动超大堆。");
                    return false;
                }
                process.WaitForExit();
                string output = outputBuffer.ToString();
                string error = errorBuffer.ToString();
                if (process.ExitCode != 0 || output.Trim().Length == 0)
                {
                    SetStatus("探测失败（exit " + process.ExitCode + "）：" + Trim(error, 300));
                    return false;
                }
                double limitGB = ParseLimitGB(output);
                if (limitGB <= 0)
                {
                    SetStatus("探测输出无法解析：" + Trim(output, 300));
                    return false;
                }
                availablePhysicalGB = ReadAvailablePhysicalGB();
                measuredHeapMaxGB = Math.Max(HeapMinGB, Math.Min(HeapMaxGB, (int)Math.Floor(limitGB + 0.05)));
                if (heapLimitLabel != null)
                    heapLimitLabel.Text = "实测上限 " + measuredHeapMaxGB.ToString(CultureInfo.InvariantCulture) + " GiB";
                int effective = Math.Min(requested, measuredHeapMaxGB);
                heapSync = true;
                try
                {
                    // Reset both values before shrinking Maximum; this ordering also
                    // works when expanding from a previously clamped runtime.
                    heapBox.Value = heapBox.Minimum;
                    heapSlider.Value = heapSlider.Minimum;
                    heapBox.Maximum = measuredHeapMaxGB;
                    heapSlider.Maximum = measuredHeapMaxGB;
                    heapBox.Value = Math.Max(HeapMinGB, effective);
                    heapSlider.Value = Math.Max(HeapMinGB, effective);
                }
                finally { heapSync = false; }
                string memory = availablePhysicalGB > 0
                    ? "；可用物理内存 " + availablePhysicalGB.ToString("0.##", CultureInfo.InvariantCulture) + " GiB"
                    : "；物理内存读取失败";
                bool clamped = limitGB + 0.05 < 4.5;
                string verdict = clamped
                    ? "；检测到当前 Host 运行时约 4 GiB 钳制，主 Host 不伪装成超大堆"
                    : (limitGB + 0.05 < requested ? "；请求超过实测上限，已显示有效值，请确认后再启动" : "；请求可生效");
                if (requested > availablePhysicalGB && availablePhysicalGB > 0)
                    verdict += "；警告：请求超过可用物理内存，可能交换或触发子 Host 隔离";
                SetStatus("实测 heap_size_limit = " + limitGB.ToString("0.##", CultureInfo.InvariantCulture) + " GiB；滑块上限 = " +
                    measuredHeapMaxGB + " GiB" + memory + verdict + "。");
                return requested <= measuredHeapMaxGB;
            }
        }
        catch (Exception error)
        {
            SetStatus("探测失败：" + error.Message + "；保持当前默认，不启动超大堆。");
            return false;
        }
        finally
        {
            try { File.Delete(scriptPath); } catch { }
        }
    }

    private static double ReadAvailablePhysicalGB()
    {
        try
        {
            MemoryStatusEx status = new MemoryStatusEx();
            return GlobalMemoryStatusEx(status) ? Math.Round(status.AvailablePhysical / 1073741824.0, 2) : -1;
        }
        catch { return -1; }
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
                ShowSelected();
                return;
            }
        }
    }

    private static void LoadInstances()
    {
        configWarning = "";
        try
        {
            if (File.Exists(ConfigFile))
            {
                string[] lines = File.ReadAllLines(ConfigFile, Encoding.UTF8);
                HashSet<string> seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                for (int i = 0; i < lines.Length; i++)
                {
                    if (lines[i].Trim().Length == 0 || lines[i].StartsWith("#")) continue;
                    string[] parts = lines[i].Split('\t');
                    if (parts.Length < 4) continue;
                    string name = (parts[0] ?? "").Trim();
                    if (!Regex.IsMatch(name, "^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$"))
                    {
                        configWarning = "实例配置第 " + (i + 1) + " 行名称非法，已跳过：" + Trim(name, 40);
                        continue;
                    }
                    if (!seen.Add(name))
                    {
                        configWarning = "实例配置存在重复名称，已跳过：" + name;
                        continue;
                    }
                    Instance item = new Instance();
                    item.Name = name;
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
        catch (Exception error)
        {
            configWarning = "读取实例配置失败，已使用内存默认值：" + error.Message;
        }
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
        string temp = ConfigFile + ".tmp";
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
            File.WriteAllText(temp, text.ToString(), new UTF8Encoding(false));
            if (File.Exists(ConfigFile))
                File.Replace(temp, ConfigFile, ConfigFile + ".bak", true);
            else
                File.Move(temp, ConfigFile);
        }
        catch (Exception error)
        {
            try { if (File.Exists(temp)) File.Delete(temp); } catch { }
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



