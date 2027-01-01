// play-watch: turns the quiet switch (PC-QUIET.md) on while the person plays a game and off after.
//
// Built as a windowless program by install-play-watch.ps1. Options:
//   --state DIR     where PC-QUIET.md, pc-play.json, pc-play.log and pc-balance.json live
//   --every-ms N    time between two looks (default 5000)
//   --seconds N     stop after N seconds (tests)
//   --once          print one look as JSON and leave
//   --replay FILE   no looking: read looks from FILE, one JSON object a line, and act on those.
//                   Only files below --state are written. No other program is touched.
//
// WHAT COUNTS AS PLAYING.
//   - A game from a store in front, or behind another window while it keeps the graphics card busy.
//   - A game from our own folders, or one the fleet started, only while a real mouse, keyboard or
//     controller is used with it in front. Input made by a program has no device, which tells a test
//     from a person. Only "a device was used" is read, never which key.
//
// THE SWITCH. The file says what threads may not start. One this program wrote is removed again
// offMinutes after the last sign of play. One that differs from what it wrote was set or edited by
// hand: it is never changed and never removed here. When somebody removes this program's own file
// while the game runs, that holds until the game is over.
//
// WHILE THE FILE EXISTS, whoever wrote it: programs the fleet started that use the processor go to
// the lowest priority and get their old one back afterwards. With endLoud, test browsers that
// cannot be muted are ended, only when the fleet started them. Nothing else is ever ended.
//
// "The fleet started it" is the session variable a program inherits from a Claude session, or a
// parent that has it. A program whose mark cannot be read counts as not ours.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Win32;
using Microsoft.Win32.SafeHandles;

// One look at the computer. Everything the rule may use is in here, so a file of looks can replay it.
class Look
{
    public double T;          // seconds on any clock that only goes forward
    public string Front;      // program of the window in front
    public bool Ours;         // from our folders, or started by the fleet
    public bool Full;         // Windows reports a full screen game
    public double Gpu;        // how busy Front keeps the card, percent
    public bool Real;         // a real device was used while an own game was in front
    public double Idle;       // seconds since any input
    public string Back;       // a store game that is running but not in front
    public double BackGpu;
    public bool RemovedByHand; // replay only: somebody deletes the switch before this look
}

class Config
{
    public double offMinutes = 10, awayFrontMinutes = 180, awayBackMinutes = 20, busyGpu = 15;
    public bool endLoud = false;
    public List<string> ownFolders = new List<string>();
    public List<string> games = new List<string>();
    public List<string> notGames = new List<string>();
    // Full folders that hold nothing but test browsers: what plays from there is muted, game or not.
    public List<string> muteFolders = new List<string>();

    // Into the same object, so the running rule sees new settings. What the file no longer
    // names goes back to its default. False when the file does not parse.
    public bool Load(string file)
    {
        try
        {
            var c = new Config();
            c.Fill(file);
            foreach (var f in typeof(Config).GetFields()) f.SetValue(this, f.GetValue(c));
            return true;
        }
        catch (Exception) { return false; }
    }
    void Fill(string file)
    {
        var c = this;
        if (!File.Exists(file)) return;
        var all = (Dictionary<string, object>)new JavaScriptSerializer().DeserializeObject(File.ReadAllText(file));
        object o;
        if (!all.TryGetValue("play", out o)) return;
        var p = (Dictionary<string, object>)o;
        foreach (var f in typeof(Config).GetFields())
        {
            object v;
            if (!p.TryGetValue(f.Name, out v)) continue;
            if (f.FieldType == typeof(double)) f.SetValue(c, Convert.ToDouble(v, CultureInfo.InvariantCulture));
            else if (f.FieldType == typeof(bool)) f.SetValue(c, (bool)v);
            else { var l = new List<string>(); foreach (var s in (object[])v) l.Add((string)s); f.SetValue(c, l); }
        }
    }
}

class Games
{
    // Where the stores put games. Their own launchers live beside them, so those are named below.
    static readonly Regex Folder = new Regex(@"\\steamapps\\common\\|\\XboxGames\\|\\Epic Games\\|\\GOG Galaxy\\Games\\|\\GOG Games\\|\\Riot Games\\|\\EA Games\\|\\Ubisoft Game Launcher\\games\\|-Win(64|GDK)-Shipping\.exe$", RegexOptions.IgnoreCase);
    static readonly Regex Never = new Regex(@"^(wallpaper(32|64|engine.*)|steam|steamwebhelper|steamvr.*|vr(server|monitor|compositor)|epicgameslauncher|epicwebhelper|unrealcefsubprocess|riotclient.*|galaxyclient.*|eadesktop|ubisoftconnect|upc|battle\.net|gamebar.*|xbox.*|chrome|chrome-headless-shell|msedge.*|firefox|brave|opera|playwright|webkit.*|spotify|vlc|mpc-.*|obs64|code|cursor|devenv|windowsterminal|claude|explorer|blender|unrealeditor.*|unity.*|godot.*|fl64|fl|photoshop|resolve|node|python.*|java.*|pwsh|powershell|cmd|crash.*|unitycrashhandler.*)\.exe$", RegexOptions.IgnoreCase);
    public readonly HashSet<string> Seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
    readonly Config config;
    public Games(Config c) { config = c; }

    public static string Name(string path) { return path == null ? "" : path.Substring(path.LastIndexOf('\\') + 1); }
    static bool In(List<string> list, string path)
    {
        foreach (var s in list)
            if (s.Length > 0 && (path.IndexOf(s, StringComparison.OrdinalIgnoreCase) >= 0)) return true;
        return false;
    }
    public bool Excluded(string path) { return string.IsNullOrEmpty(path) || Never.IsMatch(Name(path)) || In(config.notGames, path); }
    public bool Own(string path) { return path != null && In(config.ownFolders, path); }
    public bool Is(string path)
    {
        if (Excluded(path)) return false;
        return Folder.IsMatch(path) || Seen.Contains(path) || In(config.games, path);
    }

    // Windows keeps its own list of every game it has seen run, from any store or none.
    public void Refresh()
    {
        try
        {
            using (var k = Registry.CurrentUser.OpenSubKey(@"System\GameConfigStore\Children"))
            {
                if (k == null) return;
                foreach (var name in k.GetSubKeyNames())
                    using (var g = k.OpenSubKey(name))
                    {
                        var p = g == null ? null : g.GetValue("MatchedExeFullPath") as string;
                        if (!string.IsNullOrEmpty(p)) Seen.Add(p);
                    }
            }
        }
        catch (Exception) { }
    }
}

// Is the person playing? Only looks go in, so the same rule runs live and in a test.
class Rule
{
    readonly Config c;
    readonly Games games;
    readonly List<double> real = new List<double>();
    string last = "";
    public bool Playing;
    public double LastSign = double.NegativeInfinity;
    public string Why = "no game", Game = "";
    public Rule(Config config, Games g) { c = config; games = g; }

    string Sign(Look l)
    {
        bool known = games.Is(l.Front);
        bool ours = l.Ours || games.Own(l.Front);
        if (!string.IsNullOrEmpty(l.Front) && !games.Excluded(l.Front))
        {
            if (ours)
            {
                if (l.Real && (known || l.Full || l.Gpu >= c.busyGpu)) real.Add(l.T);
                real.RemoveAll(t => l.T - t > 120);
                int recent = real.FindAll(t => l.T - t <= 30).Count;
                if (recent >= 3 || (Playing && real.Count > 0)) { Game = Games.Name(l.Front); return "our own game, played by hand"; }
            }
            else if ((known || l.Full) && l.Idle < c.awayFrontMinutes * 60) { Game = Games.Name(l.Front); return "game in front"; }
        }
        if (!string.IsNullOrEmpty(l.Back) && l.BackGpu >= c.busyGpu && l.Idle < c.awayBackMinutes * 60) { Game = Games.Name(l.Back); return "game behind another window, using the card"; }
        return null;
    }

    // Returns true when the answer changed.
    public bool Step(Look l)
    {
        string sign = Sign(l);
        bool before = Playing;
        if (sign != null)
        {
            // Two looks in a row, so a launcher or a splash screen that flashes past does not count.
            if (Playing || last == Game) { Playing = true; LastSign = l.T; Why = sign; }
            last = Game;
        }
        else
        {
            last = "";
            if (Playing && l.T - LastSign >= c.offMinutes * 60) { Playing = false; Why = "no game for " + c.offMinutes.ToString(CultureInfo.InvariantCulture) + " minutes"; real.Clear(); }
        }
        return before != Playing;
    }
}

// The file threads read. Hand-set files are only looked at, never written.
class Switch
{
    public const string Mark = "<!-- set by play-watch -->";
    readonly string file, memo;
    string removedFor;        // the game during which somebody removed it
    // The last answer that was certain. A file another program holds open says nothing new.
    public string Known = "none";
    string mine;              // hash of what this program wrote, kept across a restart
    public Switch(string dir)
    {
        file = Path.Combine(dir, "PC-QUIET.md");
        memo = Path.Combine(dir, "pc-play-switch.txt");
        if (File.Exists(memo)) mine = File.ReadAllText(memo).Trim();
    }
    static string Hash(byte[] b) { using (var s = SHA256.Create()) return BitConverter.ToString(s.ComputeHash(b)).Replace("-", ""); }

    // "none", "play" (ours, unchanged), "hand", or "unknown" while the file cannot be read.
    public string State()
    {
        try { return Known = !File.Exists(file) ? "none" : mine != null && Hash(File.ReadAllBytes(file)) == mine ? "play" : "hand"; }
        catch (FileNotFoundException) { return Known = "none"; }
        catch (IOException) { return "unknown"; }
        catch (UnauthorizedAccessException) { return "unknown"; }
    }

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern SafeFileHandle CreateFile(string f, uint access, uint share, IntPtr security, uint how, uint flags, IntPtr template);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetFileInformationByHandle(SafeFileHandle h, int what, ref byte value, int size);

    static string Text(string game)
    {
        return "# Quiet PC: a game is running\n\n" + Mark + "\n\n" +
            "Set by itself on " + DateTime.Now.ToString("yyyy-MM-dd HH:mm", CultureInfo.InvariantCulture) + " (" + game + "). It goes away by itself about 10 minutes after the game.\n\n" +
            "While this file exists, no thread starts any of these on this PC: full tests or builds, dev servers, test browsers, renders, song or voice processing, game runs, large searches.\n\n" +
            "Allowed: reading, writing, thinking, small edits, commits, pushes, mail. At most one short command at a time.\n\n" +
            "Before heavy work ask `where-to-run.js ask --kind <kind> --repo <name>`: it answers PC, Mac or wait.\n\n" +
            "To keep the switch on after the game, change this file: an edited one is never removed by itself.\n";
    }

    // What happened, for the log, or null.
    public string Apply(bool playing, bool started, string game)
    {
        string s = State();
        if (s == "unknown") return null;       // the next look is seconds away
        if (playing)
        {
            if (started || game != removedFor) removedFor = null;
            if (s == "hand") { Forget(); return started ? "a switch set by hand is there and stays" : null; }
            if (s == "play") return null;
            if (mine != null && !started) { Forget(); removedFor = game; return "the switch was removed by hand, it stays off until this game is over"; }
            if (removedFor != null) return null;
            var b = new UTF8Encoding(false).GetBytes(Text(game));
            // Whole on the disk before it gets its name, so a stop leaves no half file that looks hand-set.
            string h = Hash(b), part = file + ".new";
            using (var f = new FileStream(part, FileMode.Create, FileAccess.Write, FileShare.None)) { f.Write(b, 0, b.Length); f.Flush(true); }
            File.WriteAllText(memo, h);
            mine = h;
            try { File.Move(part, file); }
            catch (IOException)
            {
                Forget();
                File.Delete(part);
                if (File.Exists(file)) return "somebody set the switch by hand at the same moment, it stays";
                throw;
            }
            return "switch on";
        }
        if (mine == null) return null;
        if (s == "none") { Forget(); return "the switch was already gone"; }
        if (s == "hand") { Forget(); return "the switch was edited by hand, it stays"; }
        // Compared and deleted through one handle. While it is open nobody can write, rename or replace the file.
        using (var h = CreateFile(file, 0x80010000, 1, IntPtr.Zero, 3, 0, IntPtr.Zero))
        {
            if (h.IsInvalid) return null;      // somebody has it open: the next look tries again
            using (var f = new FileStream(h, FileAccess.Read))
            {
                var b = new byte[f.Length];
                int n = 0, r;
                while (n < b.Length && (r = f.Read(b, n, b.Length - n)) > 0) n += r;
                if (Hash(b) != mine) { Forget(); return "the switch was edited by hand, it stays"; }
                byte yes = 1;
                if (!SetFileInformationByHandle(h, 4, ref yes, 1)) return null;
            }
        }
        Forget();
        return "switch off";
    }
    void Forget() { mine = null; try { File.Delete(memo); } catch (IOException) { } }
}

static class PlayWatch
{
    [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
    [DllImport("kernel32.dll")] static extern uint GetPriorityClass(IntPtr h);
    [DllImport("kernel32.dll")] static extern bool SetPriorityClass(IntPtr h, uint c);
    [DllImport("kernel32.dll")] static extern bool TerminateProcess(IntPtr h, uint code);
    [DllImport("kernel32.dll")] static extern bool GetProcessTimes(IntPtr h, out long created, out long exit, out long kernel, out long user);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool QueryFullProcessImageName(IntPtr h, int flags, StringBuilder s, ref int size);
    [DllImport("kernel32.dll")] static extern bool ReadProcessMemory(IntPtr h, IntPtr at, byte[] into, IntPtr size, out IntPtr read);
    [DllImport("ntdll.dll")] static extern int NtQuerySystemInformation(int what, IntPtr buffer, int size, out int needed);
    [DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr h, int what, IntPtr buffer, int size, out int needed);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern int GetWindowThreadProcessId(IntPtr w, out int pid);
    [StructLayout(LayoutKind.Sequential)] struct LastInput { public uint Size, Time; }
    [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LastInput i);
    [DllImport("shell32.dll")] static extern int SHQueryUserNotificationState(out int state);
    [DllImport("xinput1_4.dll")] static extern int XInputGetState(int pad, byte[] state);
    [DllImport("pdh.dll", CharSet = CharSet.Unicode)] static extern uint PdhOpenQuery(string source, IntPtr user, out IntPtr query);
    [DllImport("pdh.dll", CharSet = CharSet.Unicode)] static extern uint PdhAddEnglishCounter(IntPtr query, string path, IntPtr user, out IntPtr counter);
    [DllImport("pdh.dll")] static extern uint PdhCollectQueryData(IntPtr query);
    [DllImport("pdh.dll", CharSet = CharSet.Unicode)] static extern uint PdhGetFormattedCounterArray(IntPtr counter, uint format, ref int size, out int count, IntPtr buffer);
    [DllImport("pdh.dll")] static extern uint PdhCloseQuery(IntPtr query);

    class Proc
    {
        public int Pid, Parent, Base, Tries;
        public long Created, Cpu;
        public double Cores;
        public string Name, Path;
        public bool Asked, Ours;
    }
    class Lowered { public int Pid; public long Created, Ended; public uint Was; public string Name; }

    static Dictionary<int, Proc> live = new Dictionary<int, Proc>();
    static List<Lowered> lowered = new List<Lowered>();
    static int bufSize = 1 << 21;
    static IntPtr buf = Marshal.AllocHGlobal(bufSize);
    static string dir, log;
    static Config config;
    static Games games;
    static string only;       // test: nothing outside this folder is lowered or ended
    static string frontFile;  // test: "pid real" in place of the window in front
    static long quietSince;   // when this quiet time began, as a file time
    static readonly JavaScriptSerializer json = new JavaScriptSerializer();
    // Programs he would notice slowing down. Playwright's own copies of a browser are not his.
    static readonly Regex His = new Regex(@"^(claude|spotify|chrome|msedge|msedgewebview2|firefox|brave|whatsapp.*|discord|slack|teams|ms-teams|zoom|steam.*|explorer|obs64|logi.*|dwm|audiodg|code|cursor|devenv|windowsterminal|notepad|notepad\+\+)\.exe$", RegexOptions.IgnoreCase);
    static readonly Regex Loud = new Regex(@"\\ms-playwright\\webkit-\d+\\", RegexOptions.IgnoreCase);

    static List<Proc> Snapshot()
    {
        int need, status = NtQuerySystemInformation(5, buf, bufSize, out need);
        while (status == unchecked((int)0xC0000004))
        {
            Marshal.FreeHGlobal(buf);
            bufSize = need + (1 << 18);
            buf = Marshal.AllocHGlobal(bufSize);
            status = NtQuerySystemInformation(5, buf, bufSize, out need);
        }
        if (status != 0) throw new Exception("process list failed: " + status.ToString("x"));
        var list = new List<Proc>(1000);
        for (IntPtr at = buf; ;)
        {
            var p = new Proc();
            p.Created = Marshal.ReadInt64(at, 32);
            p.Cpu = Marshal.ReadInt64(at, 40) + Marshal.ReadInt64(at, 48);
            int len = (ushort)Marshal.ReadInt16(at, 56);
            IntPtr name = Marshal.ReadIntPtr(at, 64);
            p.Name = name == IntPtr.Zero ? "Idle" : Marshal.PtrToStringUni(name, len / 2);
            p.Base = Marshal.ReadInt32(at, 72);
            p.Pid = (int)Marshal.ReadInt64(at, 80);
            p.Parent = (int)Marshal.ReadInt64(at, 88);
            list.Add(p);
            int next = Marshal.ReadInt32(at);
            if (next == 0) return list;
            at = new IntPtr(at.ToInt64() + next);
        }
    }

    static long Pointer(IntPtr h, long at)
    {
        var b = new byte[8];
        IntPtr n;
        return ReadProcessMemory(h, new IntPtr(at), b, new IntPtr(8), out n) ? BitConverter.ToInt64(b, 0) : 0;
    }

    // Whether a Claude session started this program. Only yes or no leaves here: the rest of
    // the environment can hold secrets and is never kept.
    static bool HasSession(int pid)
    {
        IntPtr h = OpenProcess(0x1010, false, pid);
        if (h == IntPtr.Zero) return false;
        IntPtr info = Marshal.AllocHGlobal(48);
        try
        {
            int need;
            if (NtQueryInformationProcess(h, 0, info, 48, out need) != 0) return false;
            long peb = Marshal.ReadInt64(info, 8);
            long pars = peb == 0 ? 0 : Pointer(h, peb + 0x20);
            long env = pars == 0 ? 0 : Pointer(h, pars + 0x80);
            long size = pars == 0 ? 0 : Pointer(h, pars + 0x3F0);
            if (env == 0 || size <= 0 || size > (1 << 20)) return false;
            var b = new byte[size];
            IntPtr n;
            if (!ReadProcessMemory(h, new IntPtr(env), b, new IntPtr(size), out n)) return false;
            return Encoding.Unicode.GetString(b).IndexOf((char)0 + "CLAUDE_CODE_SESSION_ID=", StringComparison.Ordinal) >= 0;
        }
        finally { Marshal.FreeHGlobal(info); CloseHandle(h); }
    }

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

    static Proc ParentOf(Proc p)
    {
        Proc up;
        // A pid is used again after its program ends, so a parent must be older than its child.
        return p.Parent != 0 && live.TryGetValue(p.Parent, out up) && up.Created <= p.Created && up != p ? up : null;
    }

    static string Full(Proc p)
    {
        if (!p.Asked) { p.Asked = true; p.Path = PathOf(p.Pid) ?? "\\" + p.Name; }
        return p.Path;
    }

    static bool Ours(Proc p)
    {
        if (p.Ours) return true;
        // The memory of a store game is never opened: its protection could take that for an attack.
        if (p.Tries < 3 && games.Is(Full(p)) && !games.Own(p.Path)) p.Tries = 3;
        // In its first moments a program's memory is not ready to read, so the answer no is asked again.
        if (p.Tries < 3 && p.Pid > 4) { p.Tries++; if (HasSession(p.Pid)) return p.Ours = true; }
        var up = ParentOf(p);
        for (int i = 0; up != null && i < 30; i++, up = ParentOf(up))
        {
            // Parents are asked too, so a store game the fleet starts for a test is known without opening the game.
            if (!up.Ours && up.Tries < 3 && up.Pid > 4 && !His.IsMatch(up.Name) && !(games.Is(Full(up)) && !games.Own(up.Path))) { up.Tries++; up.Ours = HasSession(up.Pid); }
            if (up.Ours) return p.Ours = true;
        }
        return false;
    }

    // Started by the fleet, and within reach of this run.
    static bool Mine(Proc p) { return (only == null || Full(p).StartsWith(only, StringComparison.OrdinalIgnoreCase)) && Ours(p); }

    static void Update(double seconds)
    {
        var next = new Dictionary<int, Proc>();
        foreach (var s in Snapshot())
        {
            Proc p;
            if (live.TryGetValue(s.Pid, out p) && p.Created == s.Created)
            {
                p.Cores = seconds > 0 ? (s.Cpu - p.Cpu) / 1e7 / seconds : 0;
                p.Cpu = s.Cpu;
                p.Base = s.Base;
                next[s.Pid] = p;
            }
            else next[s.Pid] = s;
        }
        live = next;
    }

    // ---- the graphics card, one program at a time ----
    static IntPtr gpuQuery = IntPtr.Zero, gpuCounter;
    static int gpuPid;
    static double Gpu(int pid)
    {
        if (pid != gpuPid)
        {
            if (gpuQuery != IntPtr.Zero) PdhCloseQuery(gpuQuery);
            gpuQuery = IntPtr.Zero;
            gpuPid = pid;
            if (pid == 0 || PdhOpenQuery(null, IntPtr.Zero, out gpuQuery) != 0) { gpuQuery = IntPtr.Zero; return 0; }
            if (PdhAddEnglishCounter(gpuQuery, @"\GPU Engine(pid_" + pid + @"_*)\Utilization Percentage", IntPtr.Zero, out gpuCounter) != 0) { PdhCloseQuery(gpuQuery); gpuQuery = IntPtr.Zero; gpuPid = 0; return 0; }
            PdhCollectQueryData(gpuQuery);
            Thread.Sleep(300);
        }
        if (gpuQuery == IntPtr.Zero || PdhCollectQueryData(gpuQuery) != 0) return 0;
        int size = 0, count;
        PdhGetFormattedCounterArray(gpuCounter, 0x200, ref size, out count, IntPtr.Zero);
        if (size <= 0) return 0;
        IntPtr b = Marshal.AllocHGlobal(size);
        double most = 0;
        if (PdhGetFormattedCounterArray(gpuCounter, 0x200, ref size, out count, b) == 0)
            for (int i = 0; i < count; i++)
            {
                uint bad = (uint)Marshal.ReadInt32(b, i * 24 + 8);
                double v = BitConverter.Int64BitsToDouble(Marshal.ReadInt64(b, i * 24 + 16));
                if (bad <= 1 && v > most) most = v;
            }
        Marshal.FreeHGlobal(b);
        return most;
    }

    // ---- was a real device used? ----
    [StructLayout(LayoutKind.Sequential)] struct RawDevice { public ushort Page, Usage; public uint Flags; public IntPtr Target; }
    [DllImport("user32.dll", SetLastError = true)] static extern bool RegisterRawInputDevices(RawDevice[] d, int n, int size);
    [DllImport("user32.dll")] static extern int GetRawInputData(IntPtr h, uint what, byte[] b, ref int size, int header);
    class Ear : NativeWindow
    {
        public bool Real;
        public Ear() { CreateHandle(new CreateParams { Parent = new IntPtr(-3) }); }
        protected override void WndProc(ref Message m)
        {
            if (m.Msg == 0xFF)
            {
                // Only the header is asked for. Its device is empty when a program made the input.
                var b = new byte[24];
                int n = 24;
                if (GetRawInputData(m.LParam, 0x10000005, b, ref n, 24) > 0 && BitConverter.ToInt64(b, 8) != 0) Real = true;
            }
            base.WndProc(ref m);
        }
    }
    static Ear ear;
    static readonly uint[] packets = new uint[4];
    static bool PadUsed()
    {
        bool used = false;
        for (int i = 0; i < 4; i++)
        {
            var s = new byte[16];
            try { if (XInputGetState(i, s) != 0) continue; } catch (DllNotFoundException) { return false; }
            uint p = BitConverter.ToUInt32(s, 0);
            // A worn stick moves a little by itself, so only a button, a trigger or a real push counts.
            bool pushed = BitConverter.ToUInt16(s, 4) != 0 || s[6] > 40 || s[7] > 40;
            for (int k = 8; k < 16; k += 2) if (Math.Abs((int)BitConverter.ToInt16(s, k)) > 9000) pushed = true;
            if (pushed && packets[i] != 0 && packets[i] != p) used = true;
            packets[i] = p;
        }
        return used;
    }
    static bool RealInput(int ms)
    {
        if (PadUsed()) return true;
        if (ear == null) ear = new Ear();
        ear.Real = false;
        int size = Marshal.SizeOf(typeof(RawDevice));
        var on = new[] { new RawDevice { Page = 1, Usage = 2, Flags = 0x100, Target = ear.Handle }, new RawDevice { Page = 1, Usage = 6, Flags = 0x100, Target = ear.Handle } };
        if (!RegisterRawInputDevices(on, 2, size)) return false;
        var w = Stopwatch.StartNew();
        while (!ear.Real && w.ElapsedMilliseconds < ms) { Application.DoEvents(); Thread.Sleep(20); }
        RegisterRawInputDevices(new[] { new RawDevice { Page = 1, Usage = 2, Flags = 1 }, new RawDevice { Page = 1, Usage = 6, Flags = 1 } }, 2, size);
        return ear.Real;
    }

    static int frontPid, gamePid;
    static long gameCreated;
    // The game that is being played. It stays known while he looks at another window.
    static void Played(Proc p) { gamePid = p.Pid; gameCreated = p.Created; }
    static Look See(double t)
    {
        var l = new Look { T = t };
        int pid;
        bool planted = frontFile != null, touched = false;
        if (planted) { var w = File.ReadAllText(frontFile).Trim().Split(' '); pid = int.Parse(w[0], CultureInfo.InvariantCulture); touched = w[1] == "1"; }
        else GetWindowThreadProcessId(GetForegroundWindow(), out pid);
        frontPid = pid;
        Proc front = null;
        if (pid > 4 && live.TryGetValue(pid, out front))
        {
            l.Front = Full(front);
            l.Ours = Ours(front) || games.Own(front.Path);
        }
        var i = new LastInput { Size = 8 };
        if (GetLastInputInfo(ref i)) l.Idle = unchecked((uint)Environment.TickCount - i.Time) / 1000.0;
        int state;
        l.Full = SHQueryUserNotificationState(out state) == 0 && state == 3;
        if (l.Ours && !games.Excluded(l.Front))
        {
            l.Gpu = planted ? 100 : Gpu(pid);
            if (games.Is(l.Front) || l.Full || l.Gpu >= config.busyGpu) l.Real = planted ? touched : RealInput(1000);
            if (l.Real) Played(front);
            return l;
        }
        if (games.Is(l.Front)) { Played(front); return l; }
        // A store game that is not in front: the one that uses the most processor.
        Proc back = null;
        foreach (var p in live.Values)
        {
            if (p.Cores < 0.05 || p.Pid <= 4) continue;
            if (games.Is(Full(p)) && !games.Own(p.Path) && (back == null || p.Cores > back.Cores) && !Ours(p)) back = p;
        }
        if (back != null) { l.Back = back.Path; l.BackGpu = Gpu(back.Pid); }
        else if (gpuPid != 0) Gpu(0);
        return l;
    }

    static void SaveLowered()
    {
        string f = Path.Combine(dir, "pc-play-lowered.json");
        if (lowered.Count == 0) File.Delete(f); else File.WriteAllText(f, json.Serialize(lowered));
    }

    static bool Same(IntPtr h, long created) { long c, e, k, u; return GetProcessTimes(h, out c, out e, out k, out u) && c == created; }

    // The game itself, what started it and what it started keep their priority, also when the fleet started it.
    static bool BelongsToGame(Proc p)
    {
        Proc f;
        if (!live.TryGetValue(gamePid, out f) || f.Created != gameCreated) return false;
        var at = f;
        for (int i = 0; at != null && i < 30; i++, at = ParentOf(at)) if (at == p) return true;
        at = p;
        for (int i = 0; at != null && i < 30; i++, at = ParentOf(at)) if (at == f) return true;
        return false;
    }

    static bool IsHis(Proc p) { return His.IsMatch(p.Name) && Full(p).IndexOf("\\ms-playwright\\", StringComparison.OrdinalIgnoreCase) < 0; }

    static bool SetClass(int pid, long created, uint onlyFrom, uint to)
    {
        IntPtr h = OpenProcess(0x1200, false, pid);
        if (h == IntPtr.Zero) return false;
        bool ok = Same(h, created) && (onlyFrom == 0 || GetPriorityClass(h) == onlyFrom) && SetPriorityClass(h, to);
        CloseHandle(h);
        return ok;
    }

    // A program started by a lowered one begins at the lowest priority too, so it has to be known to
    // be given it back, also when its parent has left. Ended parents are kept for a minute for that.
    static int Adopt()
    {
        long now = DateTime.UtcNow.ToFileTimeUtc();
        foreach (var x in lowered) { Proc p; if (x.Ended == 0 && (!live.TryGetValue(x.Pid, out p) || p.Created != x.Created)) x.Ended = now; }
        lowered.RemoveAll(x => x.Ended != 0 && now - x.Ended > 60 * 10000000L);
        var have = new HashSet<int>();
        foreach (var x in lowered) if (x.Ended == 0) have.Add(x.Pid);
        int n = 0;
        for (bool more = true; more;)
        {
            more = false;
            foreach (var p in live.Values)
            {
                if (p.Pid <= 4 || p.Base > 4 || have.Contains(p.Pid)) continue;
                var from = lowered.Find(x => x.Pid == p.Parent && x.Created <= p.Created && (x.Ended == 0 || p.Created <= x.Ended));
                // Parent never seen: it came and went between two looks of this quiet time.
                bool orphan = from == null && quietSince != 0 && p.Created >= quietSince && ParentOf(p) == null;
                if ((from == null && !orphan) || !Mine(p) || IsHis(p)) continue;
                lowered.Add(new Lowered { Pid = p.Pid, Created = p.Created, Was = from == null ? 0x20 : from.Was, Name = p.Name });
                have.Add(p.Pid);
                n++;
                more = true;
            }
        }
        return n;
    }

    static int Calm(out int raised)
    {
        int up = 0, n = Adopt(), adopted = n;
        // Ours was lowered while another window was in front, and now he plays it.
        lowered.RemoveAll(x =>
        {
            Proc p;
            if (x.Ended != 0 || !live.TryGetValue(x.Pid, out p) || !BelongsToGame(p)) return false;
            if (SetClass(x.Pid, x.Created, 0x40, x.Was)) up++;
            return true;
        });
        raised = up;
        var have = new HashSet<int>();
        foreach (var x in lowered) if (x.Ended == 0) have.Add(x.Pid);
        foreach (var p in live.Values)
        {
            if (p.Pid <= 4 || p.Pid == frontPid || p.Cores < 0.1 || p.Base <= 4 || have.Contains(p.Pid)) continue;
            if (!Mine(p) || BelongsToGame(p) || IsHis(p)) continue;
            IntPtr h = OpenProcess(0x1200, false, p.Pid);
            if (h == IntPtr.Zero) continue;
            uint was = Same(h, p.Created) ? GetPriorityClass(h) : 0;
            if (was != 0 && was != 0x40 && SetPriorityClass(h, 0x40)) { lowered.Add(new Lowered { Pid = p.Pid, Created = p.Created, Was = was, Name = p.Name }); n++; }
            CloseHandle(h);
        }
        if (n > 0 || up > 0) SaveLowered();
        return n - adopted;
    }

    // In rounds: a program started just before its parent got the priority back shows up in the next list.
    static int Restore()
    {
        int n = 0;
        var done = new HashSet<Lowered>();
        for (int round = 0; round < 5; round++)
        {
            int now = 0;
            Adopt();
            foreach (var x in lowered)
                if (x.Ended == 0 && done.Add(x)) { now++; if (SetClass(x.Pid, x.Created, 0x40, x.Was)) n++; }
            if (round > 0 && now == 0) break;
            Update(0);
        }
        lowered.Clear();
        quietSince = 0;
        SaveLowered();
        return n;
    }

    static void ReadLowered()
    {
        string f = Path.Combine(dir, "pc-play-lowered.json");
        try
        {
            if (!File.Exists(f)) return;
            lowered = json.Deserialize<List<Lowered>>(File.ReadAllText(f)) ?? lowered;
            if (lowered.Count > 0) quietSince = File.GetCreationTimeUtc(f).ToFileTimeUtc();
        }
        catch (Exception) { }
    }

    static int EndLoud()
    {
        int n = 0;
        foreach (var p in live.Values)
        {
            if (p.Name.IndexOf("WebKit", StringComparison.OrdinalIgnoreCase) < 0 && !p.Name.Equals("Playwright.exe", StringComparison.OrdinalIgnoreCase)) continue;
            string path = PathOf(p.Pid);
            if (path == null || !Loud.IsMatch(path) || !Mine(p)) continue;
            IntPtr h = OpenProcess(0x1001, false, p.Pid);
            if (h == IntPtr.Zero) continue;
            if (Same(h, p.Created) && TerminateProcess(h, 1)) n++;
            CloseHandle(h);
        }
        return n;
    }

    static void Log(string s)
    {
        for (int i = 0; i < 5; i++)
            try
            {
                var f = new FileInfo(log);
                if (f.Exists && f.Length > 500000) { File.Delete(log + ".1"); File.Move(log, log + ".1"); }
                File.AppendAllText(log, DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss", CultureInfo.InvariantCulture) + " " + s + "\r\n", new UTF8Encoding(false));
                return;
            }
            catch (IOException) { Thread.Sleep(50); }
    }

    static void Status(Rule r, string sw)
    {
        var o = new Dictionary<string, object> {
            { "at", DateTime.UtcNow.ToString("yyyy-MM-ddTHH:mm:ssZ", CultureInfo.InvariantCulture) }, { "pid", Process.GetCurrentProcess().Id },
            { "playing", r.Playing }, { "game", r.Playing ? r.Game : "" }, { "why", r.Why }, { "switch", sw }, { "lowered", lowered.Count } };
        string f = Path.Combine(dir, "pc-play.json"), tmp = f + ".tmp";
        try
        {
            File.WriteAllText(tmp, json.Serialize(o));
            if (File.Exists(f)) File.Replace(tmp, f, null); else File.Move(tmp, f);
        }
        catch (IOException) { }      // a reader has it open: the next one is seconds away
        catch (UnauthorizedAccessException) { }
    }

    static int Replay(string file)
    {
        var rule = new Rule(config, games);
        var sw = new Switch(dir);
        foreach (var line in File.ReadAllLines(file))
        {
            if (line.Trim().Length == 0) continue;
            var l = json.Deserialize<Look>(line);
            if (l.RemovedByHand) File.Delete(Path.Combine(dir, "PC-QUIET.md"));
            bool changed = rule.Step(l);
            string did = sw.Apply(rule.Playing, changed && rule.Playing, rule.Game);
            if (changed || did != null) Console.WriteLine(l.T.ToString(CultureInfo.InvariantCulture) + "\t" + (rule.Playing ? "playing" : "not playing") + "\t" + rule.Why + "\t" + (did ?? "-"));
        }
        sw.State();
        Status(rule, sw.Known);
        return 0;
    }

    static readonly List<string> muteNews = new List<string>();
    static void MuteLoop()
    {
        List<string> set = null, whole = null;
        string failed = null;
        for (;; Thread.Sleep(1000))
        {
            try
            {
                if (set != config.muteFolders)
                {
                    set = config.muteFolders;
                    whole = Mute.Whole(set);
                    if (whole.Count < set.Count) lock (muteNews) muteNews.Add((set.Count - whole.Count) + " of muteFolders left out: each has to be a full path, two folders deep, and hold test browsers only");
                }
                if (whole.Count == 0) continue;
                int n = Mute.Look(whole, null, true);
                if (n > 0) lock (muteNews) muteNews.Add("muted " + n + " test browser sounds");
                failed = null;
            }
            catch (Exception e)
            {
                // Once per kind, not once per second.
                if (failed != e.GetType().Name) lock (muteNews) muteNews.Add("cannot mute: " + e.GetType().Name + " " + e.Message);
                failed = e.GetType().Name;
            }
        }
    }

    [STAThread]
    static int Main(string[] a)
    {
        string replay = null;
        double seconds = 0;
        int every = 5000;
        bool once = false, restore = false, sounds = false;
        dir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), @".claude\autodev\state");
        for (int i = 0; i < a.Length; i++)
        {
            if (a[i] == "--once") once = true;
            else if (a[i] == "--restore") restore = true;
            else if (a[i] == "--sounds") sounds = true;
            else if (i + 1 >= a.Length) return 2;
            else if (a[i] == "--state") dir = a[++i];
            else if (a[i] == "--replay") replay = a[++i];
            else if (a[i] == "--only") only = Path.GetFullPath(a[++i]).TrimEnd('\\') + "\\";
            else if (a[i] == "--front") frontFile = a[++i];
            else if (a[i] == "--every-ms") every = int.Parse(a[++i], CultureInfo.InvariantCulture);
            else if (a[i] == "--seconds") seconds = double.Parse(a[++i], CultureInfo.InvariantCulture);
            else return 2;
        }
        dir = Path.GetFullPath(dir);
        Directory.CreateDirectory(dir);
        log = Path.Combine(dir, "pc-play.log");
        string configFile = Path.Combine(dir, "pc-balance.json");
        config = new Config();
        bool read = config.Load(configFile);
        games = new Games(config);
        if (replay != null) return Replay(replay);
        if (sounds)
        {
            // What plays now, and whether it is muted. Changes nothing.
            var heard = new List<string>();
            Mute.Look(Mute.Whole(config.muteFolders), heard, false);
            foreach (var l in heard) Console.WriteLine(l);
            return 0;
        }
        games.Refresh();
        if (once)
        {
            Update(0);
            Thread.Sleep(1000);
            Update(1);
            Console.WriteLine(json.Serialize(See(0)));
            return 0;
        }
        bool first;
        var one = new Mutex(true, "play-watch-" + dir.ToLowerInvariant().Replace('\\', '/'), out first);
        if (!first) return 3;
        ReadLowered();
        if (restore)
        {
            // For the installer: no watcher runs any more, whatever the switch says.
            Update(0);
            if (lowered.Count > 0) Log("gave " + Restore() + " programs their priority back, on request");
            return 0;
        }
        var rule = new Rule(config, games);
        var sw = new Switch(dir);
        var clock = Stopwatch.StartNew();
        double before = 0, listed = 0, wrote = -99;
        int errors = 0;
        DateTime configAt = File.GetLastWriteTimeUtc(configFile);
        // A switch left by an earlier run of this program goes off after the usual wait, counted from now.
        if (sw.State() == "play") { rule.Playing = true; rule.LastSign = 0; rule.Why = "the switch was on when this watcher started"; }
        if (!read) Log("settings cannot be read, defaults are used");
        Log("watcher started, switch: " + sw.State() + ", games known to Windows: " + games.Seen.Count);
        // On a thread of its own: sound cannot wait for the next look at the programs, and a sound
        // service that hangs must not stop the watch.
        new Thread(MuteLoop) { IsBackground = true }.Start();
        while (seconds == 0 || clock.Elapsed.TotalSeconds < seconds)
        {
            double t = clock.Elapsed.TotalSeconds;
            try
            {
                lock (muteNews) { foreach (var m in muteNews) Log(m); muteNews.Clear(); }
                var at = File.GetLastWriteTimeUtc(configFile);
                if (at != configAt) { configAt = at; Log(config.Load(configFile) ? "settings read again" : "settings cannot be read, the old ones stay"); }
                if (t - listed > 300) { listed = t; games.Refresh(); }
                Update(t - before);
                before = t;
                var l = See(t);
                bool changed = rule.Step(l);
                string did = sw.Apply(rule.Playing, changed && rule.Playing, rule.Game);
                if (changed) Log(rule.Playing ? "playing " + rule.Game + ": " + rule.Why : "not playing: " + rule.Why);
                if (did != null) Log(did);
                sw.State();
                string state = sw.Known;
                if (state != "none")
                {
                    if (quietSince == 0) quietSince = DateTime.UtcNow.ToFileTimeUtc();
                    int up, n = Calm(out up), e = config.endLoud ? EndLoud() : 0;
                    if (n > 0) Log("lowered " + n + " programs the fleet started");
                    if (up > 0) Log("gave " + up + " programs of the game that is played their priority back");
                    if (e > 0) Log("ended " + e + " test browser programs that cannot be muted");
                }
                else if (lowered.Count > 0) Log("gave " + Restore() + " programs their priority back");
                if (changed || did != null || t - wrote >= 30) { wrote = t; Status(rule, state); }
                errors = 0;
            }
            catch (Exception e)
            {
                Log("watcher error: " + e.GetType().Name + " " + e.Message);
                // Out of memory once can leave a part of .NET unusable until the program starts anew. The task does that.
                if (++errors >= 3) return 1;
                Thread.Sleep(10000);
            }
            int rest = every - (int)((clock.Elapsed.TotalSeconds - t) * 1000);
            if (rest > 0) Thread.Sleep(rest);
        }
        if (lowered.Count > 0) Log("watcher ends and gave " + Restore() + " programs their priority back");
        GC.KeepAlive(one);
        return 0;
    }
}
