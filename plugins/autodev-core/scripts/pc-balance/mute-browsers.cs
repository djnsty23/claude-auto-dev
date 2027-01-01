// Mutes test browsers in the Windows volume list, whatever flags they were started with.
//
// Only programs below a folder that holds nothing but test browsers, `muteFolders` in the
// settings. Windows remembers a mute for a program FILE, so muting an automated copy of the
// installed Chrome could leave the person's own Chrome silent later. That one has to be
// started with --mute-audio instead, which check-muted-browsers.js looks after.
// It only ever mutes. It never unmutes, ends or turns down anything.
using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

static class Mute
{
    [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")] class DeviceEnumerator { }
    [ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IDeviceEnumerator { [PreserveSig] int EnumAudioEndpoints(int flow, int states, out IDevices list); }
    [ComImport, Guid("0BD7A1BE-7A1A-44DB-8397-CC5392387B5E"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IDevices { [PreserveSig] int GetCount(out int n); [PreserveSig] int Item(int i, out IDevice d); }
    [ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IDevice { [PreserveSig] int Activate(ref Guid id, int context, IntPtr options, [MarshalAs(UnmanagedType.IUnknown)] out object o); }
    [ComImport, Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IManager { int NotUsed1(); int NotUsed2(); [PreserveSig] int GetSessionEnumerator(out ISessions s); }
    [ComImport, Guid("E2F5BB11-0570-40CA-ACDD-3AA01277DEE8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface ISessions { [PreserveSig] int GetCount(out int n); [PreserveSig] int GetSession(int i, [MarshalAs(UnmanagedType.IUnknown)] out object s); }
    [ComImport, Guid("bfb7ff88-7239-4fc9-8fa2-07c950be9c6d"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface ISession
    {
        // The nine calls of the first interface version and two of the second come before the one used here.
        int N1(); int N2(); int N3(); int N4(); int N5(); int N6(); int N7(); int N8(); int N9(); int N10(); int N11();
        [PreserveSig] int GetProcessId(out int pid);
    }
    [ComImport, Guid("87CE5498-68D6-44E5-9215-6DA47EF883D8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IVolume { int N1(); int N2(); [PreserveSig] int SetMute([MarshalAs(UnmanagedType.Bool)] bool on, ref Guid context); [PreserveSig] int GetMute([MarshalAs(UnmanagedType.Bool)] out bool on); }

    [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool QueryFullProcessImageName(IntPtr h, int flags, StringBuilder s, ref int size);

    static void Free(object o) { if (o != null) Marshal.ReleaseComObject(o); }

    static string PathOf(int pid)
    {
        IntPtr h = OpenProcess(0x1000, false, pid);
        if (h == IntPtr.Zero) return null;
        var s = new StringBuilder(1024);
        int n = s.Capacity;
        bool ok = QueryFullProcessImageName(h, 0, s, ref n);
        CloseHandle(h);
        return ok ? s.ToString() : null;
    }

    // The folders that can be used: full ones, at least two below the drive, with one \ at the end.
    // Anything else is left out, because a half one would reach programs nobody meant.
    public static List<string> Whole(List<string> folders)
    {
        var whole = new List<string>();
        foreach (var f in folders)
        {
            try
            {
                string x = Environment.ExpandEnvironmentVariables(f).Replace('/', '\\');
                if (x.Length < 4 || !char.IsLetter(x[0]) || x[1] != ':' || x[2] != '\\') continue;
                x = Path.GetFullPath(x).TrimEnd('\\') + "\\";
                if (x.Split('\\').Length >= 4 && !HoldsMore(x)) whole.Add(x);
            }
            catch (Exception) { /* no path */ }
        }
        return whole;
    }

    // A folder that Windows or the user keeps programs of every kind below.
    static bool HoldsMore(string x)
    {
        foreach (var k in new[] { Environment.SpecialFolder.UserProfile, Environment.SpecialFolder.LocalApplicationData, Environment.SpecialFolder.ApplicationData,
            Environment.SpecialFolder.ProgramFiles, Environment.SpecialFolder.ProgramFilesX86, Environment.SpecialFolder.System })
        {
            string s = Environment.GetFolderPath(k);
            if (s.Length > 0 && ((s + "\\").StartsWith(x, StringComparison.OrdinalIgnoreCase) || (s + "\\Programs\\").Equals(x, StringComparison.OrdinalIgnoreCase))) return true;
        }
        return false;
    }

    public static bool IsTestBrowser(string path, List<string> folders)
    {
        if (string.IsNullOrEmpty(path)) return false;
        foreach (var f in folders)
            if (path.StartsWith(f, StringComparison.OrdinalIgnoreCase)) return true;
        return false;
    }

    // One look at every sound a program makes on every device. Returns how many were muted now.
    // `seen`, when given, gets one line for each: muted or not, test browser or not, program.
    // With `change` false it only looks. `folders` come from Whole.
    public static int Look(List<string> folders, List<string> seen, bool change)
    {
        int muted = 0;
        object all = null;
        IDevices devices = null;
        try
        {
            all = new DeviceEnumerator();
            if (((IDeviceEnumerator)all).EnumAudioEndpoints(0, 1, out devices) != 0) return 0;
            int count;
            devices.GetCount(out count);
            for (int i = 0; i < count; i++)
            {
                IDevice d = null;
                object m = null;
                ISessions list = null;
                try
                {
                    if (devices.Item(i, out d) != 0) continue;
                    var id = typeof(IManager).GUID;
                    if (d.Activate(ref id, 23, IntPtr.Zero, out m) != 0 || ((IManager)m).GetSessionEnumerator(out list) != 0) continue;
                    int n;
                    list.GetCount(out n);
                    for (int k = 0; k < n; k++)
                    {
                        object s = null;
                        try
                        {
                            int pid;
                            bool on;
                            if (list.GetSession(k, out s) != 0 || ((ISession)s).GetProcessId(out pid) < 0 || pid <= 0) continue;
                            string path = PathOf(pid);
                            bool ours = IsTestBrowser(path, folders);
                            var v = (IVolume)s;
                            if (v.GetMute(out on) != 0) continue;
                            var context = Guid.Empty;
                            if (change && ours && !on && v.SetMute(true, ref context) == 0) { muted++; on = true; }
                            if (seen != null) seen.Add((on ? "muted" : "heard") + "\t" + (ours ? "test browser" : "not ours") + "\t" + pid + "\t" + path);
                        }
                        catch (Exception) { /* this one ended meanwhile, the next ones still count */ }
                        finally { Free(s); }
                    }
                }
                finally { Free(list); Free(m); Free(d); }
            }
        }
        finally { Free(devices); Free(all); }
        return muted;
    }
}
