// Loaded by Windows PowerShell only for dashboard samples. Read page metadata, never file contents.
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;

public static class LibraryMemory {
    [StructLayout(LayoutKind.Sequential)]
    struct Region {
        public IntPtr Base, AllocationBase;
        public uint Protection;
        public UIntPtr Size;
        public uint State, CurrentProtection, Type;
    }

    [DllImport("psapi.dll")]
    static extern bool QueryWorkingSet(IntPtr process, [Out] long[] pages, int bytes);
    [DllImport("psapi.dll", CharSet = CharSet.Unicode)]
    static extern uint GetMappedFileName(IntPtr process, IntPtr address, StringBuilder name, int capacity);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    static extern uint QueryDosDevice(string drive, StringBuilder path, int capacity);
    [DllImport("kernel32.dll")]
    static extern UIntPtr VirtualQueryEx(IntPtr process, IntPtr address, out Region region, int size);

    public static string Read(int pid, string file) {
        if (IntPtr.Size != 8 || file.Length < 3 || file[1] != ':') return null;
        var name = new StringBuilder(32768);
        if (QueryDosDevice(file.Substring(0, 2), name, name.Capacity) == 0) return null;
        string target = name.ToString() + file.Substring(2);
        using (var proc = Process.GetProcessById(pid)) {
            int page = Environment.SystemPageSize;
            long count = proc.WorkingSet64 / page + 16384;
            if (count > 8388608) return null;
            var pages = new long[count];
            if (!QueryWorkingSet(proc.Handle, pages, pages.Length * 8)) return null;

            long start = 0, end = 0, database = 0;
            bool matched = false;
            int size = Marshal.SizeOf(typeof(Region));
            for (int i = 1; i <= pages[0]; i++) {
                long address = pages[i] & -(long)page;
                if (address < start || address >= end) {
                    Region r;
                    if (VirtualQueryEx(proc.Handle, new IntPtr(address), out r, size) == UIntPtr.Zero) return null;
                    start = r.Base.ToInt64();
                    end = start + (long)r.Size;
                    matched = false;
                    if (r.Type == 0x40000) { // MEM_MAPPED
                        name.Length = 0;
                        matched = GetMappedFileName(proc.Handle, r.Base, name, name.Capacity) != 0
                            && String.Equals(name.ToString(), target, StringComparison.OrdinalIgnoreCase);
                    }
                }
                if (matched) database += page;
            }
            return (pages[0] * page) + " " + database;
        }
    }
}
