// Weng v1.1.1 Windows process suspension and reversible priority helper.
// Build: csc.exe /nologo /target:exe /platform:x64 /optimize+ /out:weng-mode-helper.exe weng-mode-helper.cs /reference:System.Web.Extensions.dll /reference:System.Management.dll
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Management;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;
using System.Web.Script.Serialization;

internal static class WengModeHelper
{
    private const int ProcessSuspendResume = 0x0800;
    private const int ProcessQueryLimitedInformation = 0x1000;
    private const int ProcessSetQuota = 0x0100;
    private const int ProcessSetInformation = 0x0200;

    private static readonly HashSet<string> PriorityAllowedImages = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
    {
        "node.exe", "dsh.exe", "dsh-x64.exe", "dsh-arm64.exe", "fang-job-host.exe",
        "deepseek harness.exe", "脚手架+.exe"
    };

    private static readonly HashSet<string> HardDeniedImages = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
    {
        "system", "registry", "memory compression", "secure system", "idle",
        "wininit.exe", "services.exe", "lsass.exe", "lsaiso.exe", "lsm.exe", "smss.exe",
        "csrss.exe", "winlogon.exe", "dwm.exe", "explorer.exe", "sihost.exe",
        "runtimebroker.exe", "svchost.exe", "msmpeng.exe", "securityhealthservice.exe",
        "securityhealthsystray.exe", "spoolsv.exe", "audiodg.exe", "ctfmon.exe",
        "textinputhost.exe", "weng.exe", "weng launcher.exe", "脚手架+.exe", "脚手架+ launcher.exe",
        "fang+.exe", "fang+ launcher.exe", "fangplus.exe", "deepseek harness.exe",
        "weng-mode-helper.exe", "conhost.exe", "fontdrvhost.exe", "dllhost.exe"
    };

    [DllImport("ntdll.dll")]
    private static extern int NtSuspendProcess(IntPtr processHandle);

    [DllImport("ntdll.dll")]
    private static extern int NtResumeProcess(IntPtr processHandle);

    [DllImport("ntdll.dll")]
    private static extern int NtQueryInformationProcess(IntPtr processHandle, int processInformationClass,
        ref ProcessBasicInformation processInformation, int processInformationLength, out int returnLength);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr OpenProcess(int desiredAccess, bool inheritHandle, int processId);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr handle);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetProcessTimes(IntPtr processHandle, out long creationTime,
        out long exitTime, out long kernelTime, out long userTime);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool QueryFullProcessImageName(IntPtr processHandle, int flags,
        StringBuilder executableName, ref int size);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetPriorityClass(IntPtr handle, uint priorityClass);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint GetPriorityClass(IntPtr handle);

    [DllImport("psapi.dll", SetLastError = true)]
    private static extern bool EmptyWorkingSet(IntPtr processHandle);

    private delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    [DllImport("user32.dll")]
    private static extern bool EnumWindows(EnumWindowsProc callback, IntPtr lParam);

    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);

    [DllImport("user32.dll")]
    private static extern bool IsWindowVisible(IntPtr hWnd);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam,
        uint flags, uint timeout, out IntPtr result);

    [StructLayout(LayoutKind.Sequential)]
    private struct ProcessBasicInformation
    {
        public IntPtr Reserved1;
        public IntPtr PebBaseAddress;
        public IntPtr Reserved2_0;
        public IntPtr Reserved2_1;
        public IntPtr UniqueProcessId;
        public IntPtr InheritedFromUniqueProcessId;
    }

    private sealed class ProcessIdentity
    {
        public int Pid;
        public string Image;
        public string ExecutablePath;
        public long StartTicks;
    }

    private static int Main(string[] args)
    {
        try
        {
            if (args.Length == 0 || args[0] == "status")
            {
                WriteResult(new Dictionary<string, object>
                {
                    { "ok", true },
                    { "supported", Environment.OSVersion.Platform == PlatformID.Win32NT },
                    { "isAdministrator", IsAdministrator() },
                    { "pid", Process.GetCurrentProcess().Id },
                    { "architecture", Environment.Is64BitProcess ? "x64" : "x86" }
                });
                return 0;
            }
            switch (args[0].ToLowerInvariant())
            {
                case "list":
                    WriteResult(new Dictionary<string, object> { { "ok", true }, { "rows", ListProcesses() } });
                    return 0;
                case "inspect":
                    return Inspect(args);
                case "suspend":
                    return ChangeSuspension(args, true);
                case "resume":
                    return ChangeSuspension(args, false);
                case "priority":
                    return ChangePriority(args);
                case "responsive":
                    return Responsive(args);
                default:
                    return Failure("unknown-command", "Supported commands: status, list, inspect, suspend, resume, priority, responsive.");
            }
        }
        catch (Exception error)
        {
            return Failure("helper-failure", error.Message);
        }
    }

    private static bool IsAdministrator()
    {
        using (WindowsIdentity identity = WindowsIdentity.GetCurrent())
        {
            return new WindowsPrincipal(identity).IsInRole(WindowsBuiltInRole.Administrator);
        }
    }

    private static List<Dictionary<string, object>> ListProcesses()
    {
        List<Dictionary<string, object>> rows = new List<Dictionary<string, object>>();
        Dictionary<int, string[]> metadata = ReadProcessMetadata();
        foreach (Process process in Process.GetProcesses())
        {
            using (process)
            {
                Dictionary<string, object> row = new Dictionary<string, object>();
                row["pid"] = process.Id;
                row["ppid"] = ParentProcessId(process.Id);
                try { row["name"] = process.ProcessName + ".exe"; }
                catch { row["name"] = ""; }
                try { row["createdAt"] = process.StartTime.ToUniversalTime().Ticks.ToString(); }
                catch { row["createdAt"] = "0"; }
                try { row["workingSetMB"] = Math.Round((double)process.WorkingSet64 / 1048576.0); }
                catch { row["workingSetMB"] = 0.0; }
                try { row["mainWindow"] = process.MainWindowHandle != IntPtr.Zero; }
                catch { row["mainWindow"] = false; }
                string executablePath = "";
                string[] processMetadata;
                if (metadata.TryGetValue(process.Id, out processMetadata))
                {
                    executablePath = processMetadata[0];
                    row["commandLine"] = processMetadata[1];
                }
                else row["commandLine"] = "";
                if (string.IsNullOrEmpty(executablePath))
                {
                    try { executablePath = process.MainModule.FileName; }
                    catch { }
                }
                row["executablePath"] = executablePath;
                if (!string.IsNullOrEmpty(executablePath))
                {
                    try { row["name"] = Path.GetFileName(executablePath); }
                    catch { }
                }
                row["priority"] = ReadPriority(process.Id);
                row["protectedImage"] = IsHardDeniedImage((string)row["name"]);
                rows.Add(row);
            }
        }
        return rows;
    }

    private static Dictionary<int, string[]> ReadProcessMetadata()
    {
        Dictionary<int, string[]> values = new Dictionary<int, string[]>();
        try
        {
            using (ManagementObjectSearcher searcher = new ManagementObjectSearcher(
                "SELECT ProcessId, ExecutablePath, CommandLine FROM Win32_Process"))
            using (ManagementObjectCollection results = searcher.Get())
            {
                foreach (ManagementBaseObject item in results)
                {
                    using (item)
                    {
                        int pid = Convert.ToInt32(item["ProcessId"]);
                        values[pid] = new string[]
                        {
                            Convert.ToString(item["ExecutablePath"]) ?? "",
                            Convert.ToString(item["CommandLine"]) ?? ""
                        };
                    }
                }
            }
        }
        catch { }
        return values;
    }

    private static int ParentProcessId(int pid)
    {
        IntPtr handle = OpenProcess(ProcessQueryLimitedInformation, false, pid);
        if (handle == IntPtr.Zero) return 0;
        try
        {
            ProcessBasicInformation info = new ProcessBasicInformation();
            int length;
            int status = NtQueryInformationProcess(handle, 0, ref info, Marshal.SizeOf(info), out length);
            return status == 0 ? info.InheritedFromUniqueProcessId.ToInt32() : 0;
        }
        finally { CloseHandle(handle); }
    }

    private static int Responsive(string[] args)
    {
        int pid;
        if (args.Length < 2 || !int.TryParse(args[1], out pid) || pid <= 0) return Failure("bad-pid", "A positive PID is required.");
        int probed = 0;
        bool hasWindow = false;
        bool responding = true;
        EnumWindows(delegate(IntPtr hWnd, IntPtr lParam)
        {
            uint windowPid;
            GetWindowThreadProcessId(hWnd, out windowPid);
            if (windowPid != (uint)pid) return true;
            if (!IsWindowVisible(hWnd)) return true;
            hasWindow = true;
            probed++;
            IntPtr result;
            // WM_NULL ping with SMTO_ABORTIFHUNG. A zero return means the window
            // did not pump messages within the timeout: the process is hung or
            // suspended, which is exactly what the caller must roll back on.
            IntPtr delivered = SendMessageTimeout(hWnd, 0, IntPtr.Zero, IntPtr.Zero, 0x0002, 500, out result);
            if (delivered == IntPtr.Zero) responding = false;
            return probed < 8;
        }, IntPtr.Zero);
        WriteResult(new Dictionary<string, object>
        {
            { "ok", true },
            { "pid", pid },
            { "hasWindow", hasWindow },
            { "windowsProbed", probed },
            { "responding", hasWindow ? responding : true }
        });
        return 0;
    }

    private static int Inspect(string[] args)
    {
        int pid;
        if (args.Length < 2 || !int.TryParse(args[1], out pid) || pid <= 0) return Failure("bad-pid", "A positive PID is required.");
        try
        {
            using (Process process = Process.GetProcessById(pid))
            {
                WriteResult(new Dictionary<string, object>
                {
                    { "ok", true },
                    { "pid", pid },
                    { "image", process.ProcessName + ".exe" },
                    { "startTicks", process.StartTime.ToUniversalTime().Ticks.ToString() },
                    { "workingSetMB", Math.Round((double)process.WorkingSet64 / 1048576.0) },
                    { "priority", ReadPriority(process.Id) },
                    { "totalProcessorMs", process.TotalProcessorTime.TotalMilliseconds },
                    { "hasExited", process.HasExited }
                });
                return 0;
            }
        }
        catch (ArgumentException) { return Failure("process-not-found", "The process has exited."); }
        catch (Exception error) { return Failure("process-inspect-failed", error.Message); }
    }

    private static int ChangeSuspension(string[] args, bool suspend)
    {
        int pid;
        long expectedStartTicks;
        if (args.Length < 4 || !int.TryParse(args[1], out pid) || pid <= 0
            || !long.TryParse(args[2], out expectedStartTicks) || expectedStartTicks <= 0
            || string.IsNullOrWhiteSpace(args[3]))
        {
            return Failure("identity-required", "Usage: <suspend|resume> <pid> <expectedStartTicks> <expectedImage> [trim]");
        }
        string expectedImage = args[3];
        if (pid == Process.GetCurrentProcess().Id || pid <= 4 || IsHardDeniedImage(expectedImage))
            return Failure("protected-process", "The selected process is hard-protected.");
        int access = ProcessSuspendResume | ProcessQueryLimitedInformation | (suspend ? ProcessSetQuota : 0);
        IntPtr handle = OpenProcess(access, false, pid);
        if (handle == IntPtr.Zero)
            return Failure("open-process-failed", new Win32Exception(Marshal.GetLastWin32Error()).Message);
        try
        {
            ProcessIdentity identity = ReadIdentity(handle, pid);
            if (identity.StartTicks != expectedStartTicks || !string.Equals(identity.Image, expectedImage, StringComparison.OrdinalIgnoreCase))
                return Failure("process-identity-mismatch", "PID identity changed; no process action was performed.");
            if (IsHardDeniedImage(identity.Image)) return Failure("protected-process", "The live process identity is hard-protected.");
            int status = suspend ? NtSuspendProcess(handle) : NtResumeProcess(handle);
            if (status != 0) return Failure("native-status-0x" + status.ToString("X8"), "The Windows process operation failed.");
            bool trimmed = false;
            if (suspend && args.Length >= 5 && args[4] == "trim") trimmed = EmptyWorkingSet(handle);
            WriteResult(new Dictionary<string, object>
            {
                { "ok", true },
                { "pid", pid },
                { "image", identity.Image },
                { "startTicks", identity.StartTicks.ToString() },
                { "suspended", suspend },
                { "workingSetTrimmed", trimmed }
            });
            return 0;
        }
        finally { CloseHandle(handle); }
    }

    private static uint ReadPriority(int pid)
    {
        IntPtr handle = OpenProcess(ProcessQueryLimitedInformation, false, pid);
        if (handle == IntPtr.Zero) return 0;
        try
        {
            uint value = GetPriorityClass(handle);
            return value == 0 ? 0 : value;
        }
        finally { CloseHandle(handle); }
    }

    private static int ChangePriority(string[] args)
    {
        int pid;
        long expectedStartTicks;
        uint requested;
        if (args.Length < 5 || !int.TryParse(args[1], out pid) || pid <= 0
            || !long.TryParse(args[2], out expectedStartTicks) || expectedStartTicks <= 0
            || string.IsNullOrWhiteSpace(args[3]) || !uint.TryParse(args[4], out requested))
            return Failure("priority-identity-required", "Usage: priority <pid> <expectedStartTicks> <expectedImage> <priorityClass>");
        if (requested != 32 && requested != 16384 && requested != 32768)
            return Failure("priority-not-allowed", "Only Normal, BelowNormal and AboveNormal are supported.");
        if (!PriorityAllowedImages.Contains(args[3]))
            return Failure("priority-protected-process", "Only explicitly identified DSH hosts can change priority.");
        IntPtr handle = OpenProcess(ProcessSetInformation | ProcessQueryLimitedInformation, false, pid);
        if (handle == IntPtr.Zero)
            return Failure("open-process-failed", new Win32Exception(Marshal.GetLastWin32Error()).Message);
        try
        {
            ProcessIdentity identity = ReadIdentity(handle, pid);
            if (identity.StartTicks != expectedStartTicks || !string.Equals(identity.Image, args[3], StringComparison.OrdinalIgnoreCase))
                return Failure("process-identity-mismatch", "PID identity changed; no priority action was performed.");
            if (!PriorityAllowedImages.Contains(identity.Image))
                return Failure("priority-protected-process", "The live image is not an allowed DSH host.");
            uint original = GetPriorityClass(handle);
            if (original == 0) return Failure("priority-query-failed", new Win32Exception(Marshal.GetLastWin32Error()).Message);
            if (!SetPriorityClass(handle, requested))
                return Failure("priority-set-failed", new Win32Exception(Marshal.GetLastWin32Error()).Message);
            WriteResult(new Dictionary<string, object>
            {
                { "ok", true }, { "pid", pid }, { "image", identity.Image },
                { "startTicks", identity.StartTicks.ToString() },
                { "originalPriority", original }, { "priority", requested }
            });
            return 0;
        }
        finally { CloseHandle(handle); }
    }

    private static ProcessIdentity ReadIdentity(IntPtr handle, int pid)
    {
        long creation, exit, kernel, user;
        if (!GetProcessTimes(handle, out creation, out exit, out kernel, out user))
            throw new Win32Exception(Marshal.GetLastWin32Error());
        StringBuilder buffer = new StringBuilder(32768);
        int size = buffer.Capacity;
        if (!QueryFullProcessImageName(handle, 0, buffer, ref size))
            throw new Win32Exception(Marshal.GetLastWin32Error());
        string executablePath = buffer.ToString();
        return new ProcessIdentity
        {
            Pid = pid,
            ExecutablePath = executablePath,
            Image = Path.GetFileName(executablePath),
            StartTicks = DateTime.FromFileTimeUtc(creation).Ticks
        };
    }

    private static bool IsHardDeniedImage(string image)
    {
        string normalized = (image ?? "").Trim();
        return normalized.Length == 0 || HardDeniedImages.Contains(normalized);
    }

    private static int Failure(string code, string detail)
    {
        WriteResult(new Dictionary<string, object> { { "ok", false }, { "error", code }, { "detail", detail } });
        return 2;
    }

    private static void WriteResult(object value)
    {
        JavaScriptSerializer serializer = new JavaScriptSerializer();
        Console.OutputEncoding = new UTF8Encoding(false);
        Console.WriteLine(serializer.Serialize(value));
    }
}
