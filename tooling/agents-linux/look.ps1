# look.ps1 - prints the paths of all running programs, one line per look, for agents-linux.js.
# Asks for a path once per program, with the light call that also answers for programs run as administrator.
# [measured 2027-01-01] the usual way (MainModule) took over 30 seconds on a loaded PC, this one about 0.03.
param([int]$EveryMs = 5000, [switch]$Once)
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
public static class Look {
    [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(int access, bool inherit, int pid);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool QueryFullProcessImageName(IntPtr h, int flags, StringBuilder name, ref int size);
    static Dictionary<string, string> known = new Dictionary<string, string>();
    public static string Line() {
        var now = new Dictionary<string, string>();
        var paths = new SortedSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var p in Process.GetProcesses()) {
            // Windows gives a number again after a program ended, so the name is part of the key.
            string key = p.Id + "/" + p.ProcessName, path;
            if (!known.TryGetValue(key, out path)) {
                path = "";
                IntPtr h = OpenProcess(0x1000, false, p.Id);
                if (h != IntPtr.Zero) {
                    var b = new StringBuilder(2048); int n = b.Capacity;
                    if (QueryFullProcessImageName(h, 0, b, ref n)) path = b.ToString();
                    CloseHandle(h);
                }
                // No path at all: the name still finds a game that the settings name.
                if (path == "") path = "\\" + p.ProcessName + ".exe";
            }
            now[key] = path; paths.Add(path);
            p.Dispose();
        }
        known = now;
        return string.Join("|", paths);
    }
}
'@
while ($true) {
  [Console]::Out.WriteLine([Look]::Line())
  [Console]::Out.Flush()
  if ($Once) { break }
  Start-Sleep -Milliseconds $EveryMs
}
