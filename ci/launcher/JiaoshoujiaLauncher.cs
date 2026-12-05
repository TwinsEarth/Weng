// 脚手架+ v1.0.0 Launcher
// Build:
//   csc.exe /nologo /target:winexe /platform:x64 /optimize+ /out:JiaoshoujiaLauncher.exe JiaoshoujiaLauncher.cs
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
using System.Globalization;
using System.IO;
using System.Text;
using System.Text.RegularExpressions;
using System.Windows.Forms;

internal static class JiaoshoujiaLauncher
{
    private const string ProductName = "脚手架+";
    // electron-builder derives the executable name from the ASCII product name.
    private const string ExeName = "JiaoshoujiaPlus";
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

    private sealed class Instance
    {
        public string Name;
        public int HeapGB = 8;
        public int ArchiveGB = 64;
        public string ExecutablePath = "";
    }

    private static readonly List<Instance> Instances = new List<Instance>();
    private static ListView list;
    private static ComboBox heapBox;
    private static NumericUpDown archiveBox;
    private static TextBox pathBox;
    private static Label statusLabel;
    private static bool loading;

    [STAThread]
    private static void Main()
    {
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        Directory.CreateDirectory(ConfigRoot);
        LoadInstances();
        Application.Run(BuildWindow());
    }

    private static Form BuildWindow()
    {
        Form form = new Form();
        form.Text = ProductName + " Launcher v1.0.0";
        form.Width = 860;
        form.Height = 520;
        form.MinimumSize = new Size(760, 460);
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
        list.Columns.Add("状态", 180);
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

        statusLabel = new Label();
        statusLabel.SetBounds(16, 418, 816, 44);
        statusLabel.ForeColor = Color.DimGray;
        form.Controls.Add(statusLabel);

        form.FormClosing += delegate { SaveInstances(); };
        ReloadList();
        return form;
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
            if (!File.Exists(ConfigFile)) return;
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
                Instances.Add(item);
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
                    .Append(item.ExecutablePath ?? "").AppendLine();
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
