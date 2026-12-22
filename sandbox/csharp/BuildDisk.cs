// BuildDisk.exe: the sandbox's build disk (docs/design/build-disk-2026-12.md). One dynamic VHDX on the PC, seen through
// the mapped folder C:\AgentBuildDisk, attached here, formatted NTFS and mounted at C:\BuildDisk; the bind filter then
// shows folders of the projects from that disk in place. Run by path as the administrator, compiled in the sandbox with
// the .NET Framework csc.exe (C# 5). diskpart, the Storage cmdlets and chkdsk /scan do not work here: this talks to
// virtdisk.dll, the disk's IOCTLs and fmifs.dll directly. Verbs (the exit code says what happened):
//   BuildDisk attach <image> <mountDir> <maxGb> <minFreeGb>   make (when missing), attach, format (new only), mount
//   BuildDisk dirty <mountDir>                                 exit 5 when the volume is marked dirty
//   BuildDisk flush <mountDir>                                 FlushFileBuffers on the volume
//   BuildDisk detach <image> <mountDir>                        unmount, flush, detach
//   BuildDisk bind <virtualRoot> <target>                      the folder shows <target> (a folder on the disk)
//   BuildDisk bind-local <...\node_modules>                    the folder shows a local folder this tool picks (disk or C:\nvm\local-binds)
//   BuildDisk unbind <virtualRoot>                             removes that mapping
//   BuildDisk backing <path>                                   the real folder of the share behind a path
// Exit codes: 0 done, 1 failed, 2 refused, 4 nothing there, 5 dirty, 6 no room, 7 in use or access denied, 8 attached
// and proven damaged (wrong layout, no readable file system), 9 attached but the volume is slow to appear (the file is
// kept). A new image is sized to leave minFreeGb free on the PC's drive. Only C:\AgentBuildDisk\build.disk and C:\BuildDisk are accepted, unless the environment
// variable AGENT_BUILD_DISK_TEST is 1 (the self-test, with AGENT_BUILD_DISK_MOUNT naming its mount folder).
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using Microsoft.Win32.SafeHandles;

static class BuildDisk
{
    private const string ImagePath = "C:\\AgentBuildDisk\\build.disk";
    private const string MountPath = "C:\\BuildDisk";
    private const string VolumeLabel = "BuildDisk";
    private const int ExitOk = 0;
    private const int ExitFailed = 1;
    private const int ExitRefused = 2;
    private const int ExitNothing = 4;
    private const int ExitDirty = 5;
    private const int ExitNoRoom = 6;
    private const int ExitInUse = 7;
    private const int ExitNoVolume = 8;
    private const int ExitSlow = 9;
    private const int ErrorAccessDenied = 5;
    private const int ErrorSharingViolation = 32;
    private const int ErrorNotFound = unchecked((int)0x80070490);
    private const int ErrorAlreadyMapped = unchecked((int)0x80070057);
    private const long GiB = 1024L * 1024L * 1024L;
    private const double VolumeWaitSeconds = 15;
    private const double ExistingVolumeWaitSeconds = 60;
    private const long MinCreateGb = 16;

    private sealed class RefusedException : Exception
    {
        public RefusedException(string message) : base(message)
        {
        }
    }

    private static string MountRoot()
    {
        return IsTest() ? (Environment.GetEnvironmentVariable("AGENT_BUILD_DISK_MOUNT") ?? MountPath) : MountPath;
    }

    private static bool IsTest()
    {
        return Environment.GetEnvironmentVariable("AGENT_BUILD_DISK_TEST") == "1";
    }

    private static int Main(string[] args)
    {
        try
        {
            if (args.Length == 5 && args[0] == "attach")
            {
                return Attach(args[1], args[2], long.Parse(args[3]), long.Parse(args[4]));
            }
            if (args.Length == 2 && args[0] == "dirty")
            {
                CheckMount(args[1]);
                return Volume.IsDirty(Volume.NameOfMount(args[1])) ? ExitDirty : ExitOk;
            }
            if (args.Length == 2 && args[0] == "flush")
            {
                CheckMount(args[1]);
                Volume.Flush(Volume.NameOfMount(args[1]));
                return ExitOk;
            }
            if (args.Length == 3 && args[0] == "detach")
            {
                return Detach(args[1], args[2]);
            }
            if (args.Length == 3 && args[0] == "bind")
            {
                return Bind(args[1], args[2]);
            }
            if (args.Length == 2 && args[0] == "bind-local")
            {
                return BindLocal(args[1]);
            }
            if (args.Length == 2 && args[0] == "unbind")
            {
                return Unbind(args[1]);
            }
            if (args.Length == 2 && args[0] == "backing")
            {
                return Backing(args[1]);
            }
            Console.WriteLine("Usage: BuildDisk attach <image> <mountDir> <maxGb> <minFreeGb> | dirty <mountDir> | flush <mountDir> | detach <image> <mountDir> | bind <virtualRoot> <target> | bind-local <node_modules folder> | unbind <virtualRoot> | backing <path>");
            return ExitRefused;
        }
        catch (RefusedException e)
        {
            Console.WriteLine("Refused: " + e.Message);
            return ExitRefused;
        }
        catch (Win32Exception e)
        {
            Console.WriteLine(e.Message + " (Windows error " + e.NativeErrorCode + ")");
            return e.NativeErrorCode == ErrorSharingViolation || e.NativeErrorCode == ErrorAccessDenied ? ExitInUse : ExitFailed;
        }
        catch (Exception e)
        {
            Console.WriteLine(e.Message);
            return ExitFailed;
        }
    }

    private static void CheckImage(string image)
    {
        if (!string.Equals(image, ImagePath, StringComparison.OrdinalIgnoreCase) && !IsTest())
        {
            throw new RefusedException("only " + ImagePath + " can be used as the build disk");
        }
        if (image.IndexOf("..", StringComparison.Ordinal) >= 0)
        {
            throw new RefusedException("no .. in the image path");
        }
    }

    private static void CheckMount(string mount)
    {
        if (!string.Equals(mount.TrimEnd('\\'), MountRoot().TrimEnd('\\'), StringComparison.OrdinalIgnoreCase))
        {
            throw new RefusedException("only " + MountRoot() + " can be the build disk's folder");
        }
    }

    private static int Attach(string image, string mount, long maxGb, long minFreeGb)
    {
        CheckImage(image);
        CheckMount(mount);
        if (maxGb < 1 || maxGb > 2048 || minFreeGb < 0 || minFreeGb > 500)
        {
            throw new RefusedException("the size limits are outside what is allowed");
        }
        mount = mount.TrimEnd('\\');
        if (!Directory.Exists(mount))
        {
            Directory.CreateDirectory(mount);
        }
        if ((File.GetAttributes(mount) & FileAttributes.ReparsePoint) != 0 || Directory.GetFileSystemEntries(mount).Length != 0)
        {
            throw new RefusedException(mount + " is not an empty plain folder");
        }
        bool created = false;
        long virtualGb = maxGb;
        if (!File.Exists(image))
        {
            // The file can grow to its virtual size and never shrinks: size it so a full disk still leaves minFreeGb free.
            long free = Volume.FreeBytes(Path.GetDirectoryName(image));
            long room = (free - minFreeGb * GiB) / GiB;
            virtualGb = Math.Min(maxGb, room);
            if (virtualGb < Math.Min(MinCreateGb, maxGb))
            {
                Console.WriteLine("The PC's drive has " + (free / GiB) + " GB free; the build disk needs " + minFreeGb + " GB left over and at least " + MinCreateGb + " GB of its own.");
                return ExitNoRoom;
            }
            created = true;
        }
        using (VirtualDisk disk = created ? VirtualDisk.Create(image, virtualGb) : VirtualDisk.Open(image))
        {
            if (!created)
            {
                disk.CheckPlain(maxGb);
            }
            disk.Attach();
            int number = disk.DiskNumber();
            if (number < 0)
            {
                throw new InvalidOperationException("The image is not attached.");
            }
            string volume;
            if (created)
            {
                Volume.Partition(number);
                List<string> volumes = Volume.WaitFor(number, 1, TimeSpan.FromSeconds(VolumeWaitSeconds));
                if (volumes.Count != 1)
                {
                    Console.WriteLine("The new disk showed " + volumes.Count + " volumes.");
                    return ExitNoVolume;
                }
                volume = volumes[0];
                Volume.Format(volume, VolumeLabel);
            }
            else
            {
                // Only a positive sign of damage returns ExitNoVolume (the layout was read and is wrong, or the volume
                // is readable but not NTFS). A slow or offline disk returns ExitSlow: the file is kept.
                Volume.BringOnline(number);
                int partitions = Volume.PartitionCount(number);
                if (partitions != 1)
                {
                    Console.WriteLine("The disk has " + partitions + " partitions; exactly one was expected.");
                    return ExitNoVolume;
                }
                List<string> volumes = Volume.WaitFor(number, 1, TimeSpan.FromSeconds(ExistingVolumeWaitSeconds));
                if (volumes.Count != 1)
                {
                    Console.WriteLine("The disk showed " + volumes.Count + " volumes after " + ExistingVolumeWaitSeconds + " s; it is kept and tried again.");
                    return ExitSlow;
                }
                volume = volumes[0];
                string fileSystem = Volume.FileSystemOf(volume);
                if (fileSystem == "RAW")
                {
                    Console.WriteLine("The disk's volume has no readable file system.");
                    return ExitNoVolume;
                }
                if (!string.Equals(fileSystem, "NTFS", StringComparison.OrdinalIgnoreCase))
                {
                    if (fileSystem.Length == 0)
                    {
                        Console.WriteLine("The disk's volume could not be read yet; it is kept and tried again.");
                        return ExitSlow;
                    }
                    Console.WriteLine("The disk's volume is " + fileSystem + ", not NTFS.");
                    return ExitNoVolume;
                }
            }
            Volume.RemoveDriveLetters(volume);
            Volume.SetMount(mount, volume);
            if (!created && Volume.IsDirty(volume))
            {
                Console.WriteLine("dirty");
                return ExitDirty;
            }
            long total;
            long freeBytes;
            Volume.Space(mount, out total, out freeBytes);
            Console.WriteLine("{\"sizeBytes\":" + total + ",\"freeBytes\":" + freeBytes + ",\"virtualGb\":" + virtualGb + ",\"created\":" + (created ? "true" : "false") + "}");
            return ExitOk;
        }
    }

    private static int Detach(string image, string mount)
    {
        CheckImage(image);
        CheckMount(mount);
        mount = mount.TrimEnd('\\');
        // A disk that was attached but never mounted (no usable volume) is only detached.
        string volume = null;
        try
        {
            volume = Volume.NameOfMount(mount);
        }
        catch (Win32Exception)
        {
            volume = null;
        }
        if (volume != null)
        {
            Volume.Flush(volume);
            Volume.RemoveMount(mount);
        }
        using (VirtualDisk disk = VirtualDisk.Open(image))
        {
            disk.Detach();
        }
        return ExitOk;
    }

    private static string FullPath(string path)
    {
        if (path.IndexOf("..", StringComparison.Ordinal) >= 0 || path.Length < 4 || path[1] != ':' || path[2] != '\\' || path.IndexOf('/') >= 0)
        {
            throw new RefusedException("not a plain absolute path: " + path);
        }
        return path.TrimEnd('\\');
    }

    private static int Bind(string virtualRoot, string target)
    {
        virtualRoot = FullPath(virtualRoot);
        target = FullPath(target);
        string disk = MountRoot().TrimEnd('\\');
        if (!target.StartsWith(disk + "\\p\\", StringComparison.OrdinalIgnoreCase))
        {
            throw new RefusedException("a folder is only shown from " + disk + "\\p\\");
        }
        if (virtualRoot.StartsWith(disk, StringComparison.OrdinalIgnoreCase) || IsProtected(virtualRoot))
        {
            throw new RefusedException("this folder cannot be redirected: " + virtualRoot);
        }
        if (!Directory.Exists(target))
        {
            throw new RefusedException("the folder on the disk does not exist: " + target);
        }
        int hr = NativeMethods.BfSetupFilter(IntPtr.Zero, 0, virtualRoot, target, IntPtr.Zero, 0);
        Console.WriteLine("BfSetupFilter 0x" + hr.ToString("X8"));
        return hr == 0 || hr == ErrorAlreadyMapped ? ExitOk : ExitFailed;
    }

    private static string LocalBindsRoot()
    {
        string root = IsTest() ? Environment.GetEnvironmentVariable("AGENT_LOCAL_BINDS") : null;
        return string.IsNullOrEmpty(root) ? "C:\\nvm\\local-binds" : root.TrimEnd('\\');
    }

    /// <summary>FNV-1a over the lower-cased path's UTF-16 units, 8 hex digits (plan.ts fnv1a, CargoShim.TargetOf).</summary>
    private static string Fnv1a(string text)
    {
        uint hash = 2166136261;
        foreach (char c in text.ToLowerInvariant())
        {
            hash = unchecked((hash ^ c) * 16777619);
        }
        return hash.ToString("x8");
    }

    /// <summary>
    /// bind-local: shows `virtualRoot` (a node_modules folder, nothing else) from a local folder this tool picks: the
    /// build disk's p\nm-hash when the disk is mounted, else C:\nvm\local-binds\hash\node_modules. The caller never
    /// names the target. Records the root in local-binds\binds.txt so the daemon unbinds it at shutdown.
    /// </summary>
    private const int MaxLocalBinds = 500;

    private static int BindLocal(string virtualRoot)
    {
        virtualRoot = FullPath(virtualRoot);
        if (!string.Equals(Path.GetFileName(virtualRoot), "node_modules", StringComparison.OrdinalIgnoreCase))
        {
            throw new RefusedException("only a folder named node_modules can be bound: " + virtualRoot);
        }
        string disk = MountRoot().TrimEnd('\\');
        string local = LocalBindsRoot();
        if (virtualRoot.StartsWith(disk + "\\", StringComparison.OrdinalIgnoreCase) || virtualRoot.StartsWith(local + "\\", StringComparison.OrdinalIgnoreCase) || IsProtected(virtualRoot))
        {
            throw new RefusedException("this folder cannot be redirected: " + virtualRoot);
        }
        // The record is read by the daemon at shutdown (parseLocalBinds keeps 500 roots): refuse a 501st rather than lose it.
        string record = Path.Combine(local, "binds.txt");
        string[] recorded = File.Exists(record) ? File.ReadAllLines(record) : new string[0];
        bool known = Array.Exists(recorded, delegate(string line) { return string.Equals(line.Trim(), virtualRoot, StringComparison.OrdinalIgnoreCase); });
        if (!known && recorded.Length >= MaxLocalBinds)
        {
            throw new RefusedException("too many redirected node_modules folders (" + MaxLocalBinds + ")");
        }
        string hash = Fnv1a(virtualRoot);
        string target = Directory.Exists(Path.Combine(disk, ".builddisk"))
            ? Path.Combine(Path.Combine(Path.Combine(disk, "p"), "nm-" + hash), "node_modules")
            : Path.Combine(Path.Combine(local, hash), "node_modules");
        Directory.CreateDirectory(target);
        int hr = NativeMethods.BfSetupFilter(IntPtr.Zero, 0, virtualRoot, target, IntPtr.Zero, 0);
        Console.WriteLine("BfSetupFilter 0x" + hr.ToString("X8") + " " + target);
        if (hr != 0 && hr != ErrorAlreadyMapped)
        {
            return ExitFailed;
        }
        Directory.CreateDirectory(local);
        if (!known)
        {
            File.AppendAllText(record, virtualRoot + "\r\n");
        }
        return ExitOk;
    }

    private static bool IsProtected(string path)
    {
        string lower = path.ToLowerInvariant();
        if (lower.StartsWith("c:\\windows") || lower.StartsWith("c:\\program files") || lower.StartsWith("c:\\agentlaunch") || lower.StartsWith("c:\\agentdata\\run") || lower.StartsWith("c:\\agentbuilddisk"))
        {
            return true;
        }
        // A project may sit under a folder called Content or Config: only a .git part anywhere, or the folder itself being
        // Source, Content or Config, is refused (the host side also checks every part below the project root).
        string[] parts = lower.Split('\\');
        foreach (string part in parts)
        {
            if (part == ".git")
            {
                return true;
            }
        }
        string leaf = parts[parts.Length - 1];
        return leaf == "source" || leaf == "content" || leaf == "config";
    }

    private static int Unbind(string virtualRoot)
    {
        virtualRoot = FullPath(virtualRoot);
        int hr = NativeMethods.BfRemoveMapping(IntPtr.Zero, virtualRoot);
        Console.WriteLine("BfRemoveMapping 0x" + hr.ToString("X8"));
        return hr == 0 || hr == ErrorNotFound ? ExitOk : ExitFailed;
    }

    /// <summary>
    /// The real folder of the share behind a guest path, as \\?\GLOBALROOT\Device\vmsmb\...: the bind filter shows a
    /// mapped folder from that device, and a folder we redirect hides the share's own folder under the same path. The
    /// longest mapping of a share that contains the path wins; mappings to local folders (ours) are ignored.
    /// </summary>
    private static int Backing(string path)
    {
        path = FullPath(path);
        string dos = path.Substring(0, 2);
        StringBuilder device = new StringBuilder(260);
        if (NativeMethods.QueryDosDeviceW(dos, device, device.Capacity) == 0)
        {
            throw new Win32Exception(Marshal.GetLastWin32Error(), "Could not look up " + dos);
        }
        string nt = (device.ToString() + path.Substring(2)).ToLowerInvariant();
        uint size = 1024 * 1024;
        byte[] buffer = new byte[size];
        int hr = NativeMethods.BfGetMappings(1, IntPtr.Zero, "C:\\", IntPtr.Zero, ref size, buffer);
        if (hr != 0 || size < 12)
        {
            Console.WriteLine("BfGetMappings 0x" + hr.ToString("X8"));
            return ExitFailed;
        }
        uint count = BitConverter.ToUInt32(buffer, 8);
        string bestRoot = null;
        string bestTarget = null;
        for (int i = 0; i < count && 12 + (i * 20) + 20 <= size; i++)
        {
            int entry = 12 + (i * 20);
            string root = ReadText(buffer, size, BitConverter.ToUInt32(buffer, entry), BitConverter.ToUInt32(buffer, entry + 4));
            uint targets = BitConverter.ToUInt32(buffer, entry + 12);
            uint targetAt = BitConverter.ToUInt32(buffer, entry + 16);
            if (root == null || targets < 1 || targetAt + 8 > size)
            {
                continue;
            }
            string target = ReadText(buffer, size, BitConverter.ToUInt32(buffer, (int)targetAt), BitConverter.ToUInt32(buffer, (int)targetAt + 4));
            if (target == null || !target.StartsWith("\\Device\\vmsmb\\", StringComparison.OrdinalIgnoreCase))
            {
                continue;
            }
            string lowerRoot = root.TrimEnd('\\').ToLowerInvariant();
            if ((nt == lowerRoot || nt.StartsWith(lowerRoot + "\\", StringComparison.Ordinal)) && (bestRoot == null || lowerRoot.Length > bestRoot.Length))
            {
                bestRoot = lowerRoot;
                bestTarget = target.TrimEnd('\\');
            }
        }
        if (bestRoot == null)
        {
            Console.WriteLine("No shared folder holds " + path);
            return ExitNothing;
        }
        Console.WriteLine("\\\\?\\GLOBALROOT" + bestTarget + RestOf(path, nt, bestRoot));
        return ExitOk;
    }

    /// <summary>The part of the path below the mapping's root, with the path's own letters.</summary>
    private static string RestOf(string path, string lowerNt, string lowerRoot)
    {
        int deviceLength = lowerNt.Length - (path.Length - 2);
        int rest = lowerRoot.Length - deviceLength + 2;
        return rest >= path.Length ? "" : path.Substring(rest);
    }

    private static string ReadText(byte[] buffer, uint size, uint length, uint offset)
    {
        if (offset + length > size || length == 0)
        {
            return null;
        }
        return Encoding.Unicode.GetString(buffer, (int)offset, (int)length);
    }

    private static class NativeMethods
    {
        [DllImport("bindfltapi.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
        public static extern int BfSetupFilter(IntPtr job, uint flags, string virtRoot, string target, IntPtr exceptions, uint exceptionCount);

        [DllImport("bindfltapi.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
        public static extern int BfRemoveMapping(IntPtr job, string virtRoot);

        [DllImport("bindfltapi.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
        public static extern int BfGetMappings(uint flags, IntPtr job, string virtRoot, IntPtr sid, ref uint bufferSize, byte[] buffer);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern int QueryDosDeviceW(string deviceName, StringBuilder target, int max);
    }

    /// <summary>One VHDX through virtdisk.dll (signatures from virtdisk.h): made, opened without its parents, attached for good.</summary>
    private sealed class VirtualDisk : IDisposable
    {
        private const uint DeviceVhdx = 3;
        private static readonly Guid VendorMicrosoft = new Guid("EC984AEC-A0F9-47e9-901F-71415A66345B");
        private const uint AccessAttachRw = 0x00020000;
        private const uint AccessDetach = 0x00040000;
        private const uint AccessGetInfo = 0x00080000;
        private const uint AccessAll = 0x003f0000;
        private const uint OpenFlagNoParents = 0x1;
        private const uint Version1 = 1;
        private const uint AttachNoDriveLetter = 0x2;
        private const uint AttachPermanentLifetime = 0x4;
        private const uint InfoSize = 1;
        private const uint InfoStorageType = 6;
        private const uint InfoProviderSubtype = 7;
        private const uint SubtypeDifferencing = 4;
        private const int ErrorFileExists = 80;
        private const int ErrorAlreadyExists = 183;
        private const int ErrorNotReady = 21;
        private const int ErrorDevNotExist = 55;
        private const int ErrorVirtualDiskNotAttached = unchecked((int)0xC03A0015);

        private IntPtr handle;

        private VirtualDisk(IntPtr handle)
        {
            this.handle = handle;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct StorageType
        {
            public uint DeviceId;
            public Guid VendorId;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct OpenParametersV1
        {
            public uint Version;
            public uint RwDepth;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct CreateParametersV1
        {
            public uint Version;
            public Guid UniqueId;
            public ulong MaximumSize;
            public uint BlockSizeInBytes;
            public uint SectorSizeInBytes;
            public IntPtr ParentPath;
            public IntPtr SourcePath;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct AttachParametersV1
        {
            public uint Version;
            public uint Reserved;
        }

        private static class Virt
        {
            [DllImport("virtdisk.dll", CharSet = CharSet.Unicode)]
            public static extern int OpenVirtualDisk(ref StorageType storageType, string path, uint accessMask, uint flags, ref OpenParametersV1 parameters, out IntPtr handle);

            [DllImport("virtdisk.dll", CharSet = CharSet.Unicode)]
            public static extern int CreateVirtualDisk(ref StorageType storageType, string path, uint accessMask, byte[] securityDescriptor, uint flags, uint providerSpecificFlags, ref CreateParametersV1 parameters, IntPtr overlapped, out IntPtr handle);

            [DllImport("virtdisk.dll")]
            public static extern int AttachVirtualDisk(IntPtr handle, IntPtr securityDescriptor, uint flags, uint providerSpecificFlags, ref AttachParametersV1 parameters, IntPtr overlapped);

            [DllImport("virtdisk.dll")]
            public static extern int DetachVirtualDisk(IntPtr handle, uint flags, uint providerSpecificFlags);

            [DllImport("virtdisk.dll")]
            public static extern int GetVirtualDiskInformation(IntPtr handle, ref uint size, byte[] info, IntPtr used);

            [DllImport("virtdisk.dll", CharSet = CharSet.Unicode)]
            public static extern int GetVirtualDiskPhysicalPath(IntPtr handle, ref uint size, StringBuilder path);

            [DllImport("kernel32.dll", SetLastError = true)]
            [return: MarshalAs(UnmanagedType.Bool)]
            public static extern bool CloseHandle(IntPtr handle);
        }

        private static StorageType Vhdx()
        {
            StorageType type = new StorageType();
            type.DeviceId = DeviceVhdx;
            type.VendorId = VendorMicrosoft;
            return type;
        }

        /// <summary>Opens an existing image; its parents (a differencing disk's) are never opened.</summary>
        public static VirtualDisk Open(string path)
        {
            StorageType type = Vhdx();
            OpenParametersV1 parameters = new OpenParametersV1();
            parameters.Version = Version1;
            parameters.RwDepth = 1;
            IntPtr h;
            int error = Virt.OpenVirtualDisk(ref type, path, AccessAttachRw | AccessDetach | AccessGetInfo, OpenFlagNoParents, ref parameters, out h);
            if (error != 0)
            {
                throw new Win32Exception(error, "Could not open the build disk: " + new Win32Exception(error).Message);
            }
            return new VirtualDisk(h);
        }

        /// <summary>Makes a new dynamic VHDX; refused when any file is there.</summary>
        public static VirtualDisk Create(string path, long maxGb)
        {
            StorageType type = Vhdx();
            CreateParametersV1 parameters = new CreateParametersV1();
            parameters.Version = Version1;
            parameters.MaximumSize = (ulong)maxGb * 1024UL * 1024UL * 1024UL;
            IntPtr h;
            int error = Virt.CreateVirtualDisk(ref type, path, AccessAll, null, 0, 0, ref parameters, IntPtr.Zero, out h);
            if (error == ErrorFileExists || error == ErrorAlreadyExists)
            {
                throw new RefusedException("an image exists already; refusing to create over it");
            }
            if (error != 0)
            {
                throw new Win32Exception(error, "Could not create the build disk: " + new Win32Exception(error).Message);
            }
            return new VirtualDisk(h);
        }

        /// <summary>A VHDX that is not a differencing disk and not bigger than the limit.</summary>
        public void CheckPlain(long maxGb)
        {
            if (BitConverter.ToUInt32(Info(InfoStorageType), 8) != DeviceVhdx)
            {
                throw new RefusedException("the image is not a VHDX disk");
            }
            if (BitConverter.ToUInt32(Info(InfoProviderSubtype), 8) == SubtypeDifferencing)
            {
                throw new RefusedException("the image is a differencing disk (it has a parent file)");
            }
            ulong size = BitConverter.ToUInt64(Info(InfoSize), 8);
            if (size == 0 || size > (ulong)maxGb * 1024UL * 1024UL * 1024UL)
            {
                throw new RefusedException("the image is bigger than the limit of " + maxGb + " GB (reset it to change the size)");
            }
        }

        private byte[] Info(uint version)
        {
            byte[] buffer = new byte[1024];
            BitConverter.GetBytes(version).CopyTo(buffer, 0);
            uint size = (uint)buffer.Length;
            int error = Virt.GetVirtualDiskInformation(handle, ref size, buffer, IntPtr.Zero);
            if (error != 0)
            {
                throw new Win32Exception(error, "Could not read the image's details: " + new Win32Exception(error).Message);
            }
            return buffer;
        }

        /// <summary>The disk number of the attached image (from \\.\PhysicalDriveN), or -1.</summary>
        public int DiskNumber()
        {
            StringBuilder sb = new StringBuilder(260);
            uint size = (uint)(sb.Capacity * 2);
            int error = Virt.GetVirtualDiskPhysicalPath(handle, ref size, sb);
            if (error == ErrorVirtualDiskNotAttached || error == ErrorNotReady || error == ErrorDevNotExist || (error & 0xFFFF) == 0x15)
            {
                return -1;
            }
            if (error != 0)
            {
                throw new Win32Exception(error, "Could not tell whether the image is attached: " + new Win32Exception(error).Message);
            }
            const string Prefix = "\\\\.\\PhysicalDrive";
            int number;
            if (!sb.ToString().StartsWith(Prefix, StringComparison.OrdinalIgnoreCase) || !int.TryParse(sb.ToString().Substring(Prefix.Length), out number))
            {
                throw new InvalidOperationException("Unexpected disk path.");
            }
            return number;
        }

        /// <summary>Attaches until a detach or a restart, with no drive letter.</summary>
        public void Attach()
        {
            AttachParametersV1 parameters = new AttachParametersV1();
            parameters.Version = Version1;
            int error = Virt.AttachVirtualDisk(handle, IntPtr.Zero, AttachNoDriveLetter | AttachPermanentLifetime, 0, ref parameters, IntPtr.Zero);
            if (error != 0)
            {
                throw new Win32Exception(error, "Could not attach the build disk: " + new Win32Exception(error).Message);
            }
        }

        public void Detach()
        {
            int error = Virt.DetachVirtualDisk(handle, 0, 0);
            if (error != 0)
            {
                throw new Win32Exception(error, "Could not detach the build disk (something may still use files on it): " + new Win32Exception(error).Message);
            }
        }

        public void Dispose()
        {
            if (handle != IntPtr.Zero && handle != new IntPtr(-1))
            {
                Virt.CloseHandle(handle);
            }
            handle = IntPtr.Zero;
        }
    }

    /// <summary>The disk and volume work after an attach, by disk number and volume name (layouts from winioctl.h).</summary>
    private static class Volume
    {
        private const uint IoctlVolumeGetDiskExtents = 0x00560000;
        private const uint IoctlDiskGetDriveLayoutEx = 0x00070050;
        private const uint IoctlDiskSetDriveLayoutEx = 0x0007C054;
        private const uint IoctlDiskCreateDisk = 0x0007C058;
        private const uint IoctlDiskUpdateProperties = 0x00070140;
        private const uint IoctlDiskGetDiskAttributes = 0x000700F0;
        private const uint IoctlDiskSetDiskAttributes = 0x0007C0F4;
        private const uint FsctlIsVolumeDirty = 0x00090078;
        private const uint VolumeIsDirty = 0x1;
        private const ulong DiskAttributeOffline = 0x1;
        private const ulong DiskAttributeReadOnly = 0x2;
        private const int PartitionStyleGpt = 1;
        private const int LayoutHeader = 48;
        private const int PartitionEntry = 144;
        private const long Alignment = 1024 * 1024;
        private const int ErrorUnrecognizedVolume = 1005;
        private const int FmifsHardDisk = 0xC;
        private const int FmifsDone = 0xB;
        private const uint GenericRead = 0x80000000;
        private const uint GenericWrite = 0x40000000;
        private const uint FileShareReadWrite = 0x3;
        private const uint OpenExisting = 3;
        private static readonly Guid BasicData = new Guid("EBD0A0A2-B9E5-4433-87C0-68B6B72699C7");

        [UnmanagedFunctionPointer(CallingConvention.StdCall)]
        [return: MarshalAs(UnmanagedType.U1)]
        private delegate bool FormatCallback(int command, int subAction, IntPtr info);

        private static class Native
        {
            [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
            public static extern SafeFileHandle CreateFileW(string fileName, uint access, uint share, IntPtr security, uint creation, uint flags, IntPtr template);

            [DllImport("kernel32.dll", SetLastError = true)]
            [return: MarshalAs(UnmanagedType.Bool)]
            public static extern bool DeviceIoControl(SafeFileHandle device, uint code, byte[] input, int inputSize, byte[] output, int outputSize, out int returned, IntPtr overlapped);

            [DllImport("kernel32.dll", SetLastError = true)]
            [return: MarshalAs(UnmanagedType.Bool)]
            public static extern bool FlushFileBuffers(SafeFileHandle file);

            [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
            public static extern IntPtr FindFirstVolumeW(StringBuilder name, uint size);

            [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
            [return: MarshalAs(UnmanagedType.Bool)]
            public static extern bool FindNextVolumeW(IntPtr find, StringBuilder name, uint size);

            [DllImport("kernel32.dll", SetLastError = true)]
            [return: MarshalAs(UnmanagedType.Bool)]
            public static extern bool FindVolumeClose(IntPtr find);

            [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
            [return: MarshalAs(UnmanagedType.Bool)]
            public static extern bool GetVolumePathNamesForVolumeNameW(string volume, char[] names, uint size, out uint needed);

            [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
            [return: MarshalAs(UnmanagedType.Bool)]
            public static extern bool DeleteVolumeMountPointW(string mountPoint);

            [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
            [return: MarshalAs(UnmanagedType.Bool)]
            public static extern bool SetVolumeMountPointW(string mountPoint, string volume);

            [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
            [return: MarshalAs(UnmanagedType.Bool)]
            public static extern bool GetVolumeNameForVolumeMountPointW(string mountPoint, StringBuilder volume, uint size);

            [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
            [return: MarshalAs(UnmanagedType.Bool)]
            public static extern bool GetVolumeInformationW(string root, StringBuilder volumeName, uint volumeNameSize, out uint serial, out uint maxComponent, out uint flags, StringBuilder fileSystem, uint fileSystemSize);

            [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
            [return: MarshalAs(UnmanagedType.Bool)]
            public static extern bool GetDiskFreeSpaceExW(string directory, out long available, out long total, out long free);

            [DllImport("fmifs.dll", CharSet = CharSet.Unicode)]
            public static extern void FormatEx(string driveRoot, int mediaType, string fileSystem, string label, [MarshalAs(UnmanagedType.U1)] bool quick, int clusterSize, FormatCallback callback);
        }

        private static Win32Exception LastError(string what)
        {
            int code = Marshal.GetLastWin32Error();
            return new Win32Exception(code, what + ": " + new Win32Exception(code).Message);
        }

        private static void Ioctl(SafeFileHandle device, uint code, byte[] input, byte[] output, string what)
        {
            int returned;
            if (!Native.DeviceIoControl(device, code, input, input == null ? 0 : input.Length, output, output == null ? 0 : output.Length, out returned, IntPtr.Zero))
            {
                throw LastError(what);
            }
        }

        /// <summary>Free bytes for the user on the drive that holds this folder.</summary>
        public static long FreeBytes(string folder)
        {
            long available;
            long total;
            long free;
            if (!Native.GetDiskFreeSpaceExW(folder, out available, out total, out free))
            {
                throw LastError("Could not read the free space of " + folder);
            }
            return available;
        }

        public static void Space(string folder, out long total, out long available)
        {
            long free;
            if (!Native.GetDiskFreeSpaceExW(folder, out available, out total, out free))
            {
                throw LastError("Could not read the size of " + folder);
            }
        }

        /// <summary>The volumes (\\?\Volume{...}\) that lie on this disk.</summary>
        public static List<string> OnDisk(int disk)
        {
            List<string> found = new List<string>();
            StringBuilder name = new StringBuilder(64);
            IntPtr find = Native.FindFirstVolumeW(name, (uint)name.Capacity);
            if (find == new IntPtr(-1))
            {
                throw LastError("Could not list the volumes");
            }
            try
            {
                do
                {
                    string volume = name.ToString();
                    if (DisksOf(volume).Contains(disk))
                    {
                        found.Add(volume);
                    }
                    name.Length = 0;
                }
                while (Native.FindNextVolumeW(find, name, (uint)name.Capacity));
            }
            finally
            {
                Native.FindVolumeClose(find);
            }
            return found;
        }

        private static List<int> DisksOf(string volume)
        {
            List<int> disks = new List<int>();
            using (SafeFileHandle h = Native.CreateFileW(volume.TrimEnd('\\'), 0, FileShareReadWrite, IntPtr.Zero, OpenExisting, 0, IntPtr.Zero))
            {
                if (h.IsInvalid)
                {
                    return disks;
                }
                byte[] output = new byte[8 + 24 * 32];
                int returned;
                if (!Native.DeviceIoControl(h, IoctlVolumeGetDiskExtents, null, 0, output, output.Length, out returned, IntPtr.Zero))
                {
                    return disks;
                }
                int count = Math.Min(BitConverter.ToInt32(output, 0), 32);
                for (int i = 0; i < count; i++)
                {
                    disks.Add(BitConverter.ToInt32(output, 8 + 24 * i));
                }
            }
            return disks;
        }

        /// <summary>Waits until `count` volumes are on the disk (a new or attached disk takes a moment).</summary>
        public static List<string> WaitFor(int disk, int count, TimeSpan timeout)
        {
            DateTime until = DateTime.UtcNow + timeout;
            List<string> volumes;
            while (true)
            {
                volumes = OnDisk(disk);
                if (volumes.Count >= count || DateTime.UtcNow > until)
                {
                    return volumes;
                }
                Thread.Sleep(250);
            }
        }

        private static SafeFileHandle OpenDisk(int disk)
        {
            SafeFileHandle h = Native.CreateFileW("\\\\.\\PhysicalDrive" + disk, GenericRead | GenericWrite, FileShareReadWrite, IntPtr.Zero, OpenExisting, 0, IntPtr.Zero);
            if (h.IsInvalid)
            {
                Win32Exception e = LastError("Could not open the attached disk");
                h.Dispose();
                throw e;
            }
            return h;
        }

        public static int PartitionCount(int disk)
        {
            using (SafeFileHandle h = OpenDisk(disk))
            {
                byte[] layout = new byte[LayoutHeader + PartitionEntry * 128];
                Ioctl(h, IoctlDiskGetDriveLayoutEx, null, layout, "Could not read the disk's partitions");
                int style = BitConverter.ToInt32(layout, 0);
                int count = Math.Min(BitConverter.ToInt32(layout, 4), 128);
                int used = 0;
                for (int i = 0; i < count; i++)
                {
                    int at = LayoutHeader + PartitionEntry * i;
                    long length = BitConverter.ToInt64(layout, at + 16);
                    bool typed = style == PartitionStyleGpt ? new Guid(Slice(layout, at + 32, 16)) != Guid.Empty : layout[at + 32] != 0;
                    if (length > 0 && typed)
                    {
                        used++;
                    }
                }
                return used;
            }
        }

        /// <summary>Brings a disk Windows keeps offline or read-only (a SAN policy) online; the data is untouched.</summary>
        public static void BringOnline(int disk)
        {
            using (SafeFileHandle h = OpenDisk(disk))
            {
                byte[] attributes = new byte[16];
                Ioctl(h, IoctlDiskGetDiskAttributes, null, attributes, "Could not read the disk's state");
                if ((BitConverter.ToUInt64(attributes, 8) & (DiskAttributeOffline | DiskAttributeReadOnly)) != 0)
                {
                    byte[] set = new byte[40];
                    BitConverter.GetBytes(40).CopyTo(set, 0);
                    BitConverter.GetBytes(0UL).CopyTo(set, 8);
                    BitConverter.GetBytes(DiskAttributeOffline | DiskAttributeReadOnly).CopyTo(set, 16);
                    Ioctl(h, IoctlDiskSetDiskAttributes, set, null, "Could not bring the disk online");
                }
            }
        }

        /// <summary>A brand-new disk: online, one GPT basic data partition over all of it.</summary>
        public static void Partition(int disk)
        {
            BringOnline(disk);
            using (SafeFileHandle h = OpenDisk(disk))
            {
                byte[] create = new byte[24];
                BitConverter.GetBytes(PartitionStyleGpt).CopyTo(create, 0);
                Guid.NewGuid().ToByteArray().CopyTo(create, 4);
                BitConverter.GetBytes(128).CopyTo(create, 20);
                Ioctl(h, IoctlDiskCreateDisk, create, null, "Could not initialize the new disk");

                byte[] layout = new byte[LayoutHeader + PartitionEntry * 128];
                Ioctl(h, IoctlDiskGetDriveLayoutEx, null, layout, "Could not read the new disk's layout");
                if (BitConverter.ToInt32(layout, 0) != PartitionStyleGpt)
                {
                    throw new InvalidOperationException("The new disk did not become a GPT disk.");
                }
                long usableStart = BitConverter.ToInt64(layout, 8 + 16);
                long usableLength = BitConverter.ToInt64(layout, 8 + 24);
                long start = (usableStart + Alignment - 1) / Alignment * Alignment;
                long end = (usableStart + usableLength) / Alignment * Alignment;
                if (end - start < 512 * Alignment)
                {
                    throw new InvalidOperationException("The new disk is too small.");
                }
                byte[] set2 = new byte[LayoutHeader + PartitionEntry];
                Array.Copy(layout, 0, set2, 0, LayoutHeader);
                BitConverter.GetBytes(1).CopyTo(set2, 4);
                int at = LayoutHeader;
                BitConverter.GetBytes(PartitionStyleGpt).CopyTo(set2, at);
                BitConverter.GetBytes(start).CopyTo(set2, at + 8);
                BitConverter.GetBytes(end - start).CopyTo(set2, at + 16);
                BitConverter.GetBytes(1).CopyTo(set2, at + 24);
                set2[at + 28] = 1;
                BasicData.ToByteArray().CopyTo(set2, at + 32);
                Guid.NewGuid().ToByteArray().CopyTo(set2, at + 48);
                Encoding.Unicode.GetBytes(VolumeLabel).CopyTo(set2, at + 72);
                Ioctl(h, IoctlDiskSetDriveLayoutEx, set2, null, "Could not make the partition");
                Ioctl(h, IoctlDiskUpdateProperties, null, null, "Could not refresh the disk");
            }
        }

        /// <summary>Quick NTFS format (fmifs, what format.com uses); it takes the volume name without its trailing backslash.</summary>
        public static void Format(string volume, string label)
        {
            bool done = false;
            bool ok = false;
            StringBuilder seen = new StringBuilder();
            FormatCallback callback = delegate(int command, int subAction, IntPtr info)
            {
                if (command != 0 && seen.Length < 200)
                {
                    seen.Append(command).Append(' ');
                }
                if (command == FmifsDone)
                {
                    done = true;
                    ok = info != IntPtr.Zero && Marshal.ReadByte(info) != 0;
                }
                return true;
            };
            Native.FormatEx(volume.TrimEnd('\\'), FmifsHardDisk, "NTFS", label, true, 0, callback);
            GC.KeepAlive(callback);
            if (!done || !ok)
            {
                throw new InvalidOperationException("Formatting the new disk failed (steps: " + seen.ToString().Trim() + ").");
            }
        }

        public static string FileSystemOf(string volume)
        {
            StringBuilder name = new StringBuilder(261);
            StringBuilder fs = new StringBuilder(261);
            uint serial;
            uint max;
            uint flags;
            if (!Native.GetVolumeInformationW(volume.EndsWith("\\") ? volume : volume + "\\", name, (uint)name.Capacity, out serial, out max, out flags, fs, (uint)fs.Capacity))
            {
                // ERROR_UNRECOGNIZED_VOLUME: Windows read the volume and found no file system it knows.
                return Marshal.GetLastWin32Error() == ErrorUnrecognizedVolume ? "RAW" : "";
            }
            return fs.ToString();
        }

        /// <summary>Takes away any drive letter Windows gave the volume anyway.</summary>
        public static void RemoveDriveLetters(string volume)
        {
            char[] buffer = new char[4096];
            uint needed;
            if (!Native.GetVolumePathNamesForVolumeNameW(volume, buffer, (uint)buffer.Length, out needed))
            {
                return;
            }
            foreach (string path in new string(buffer, 0, (int)Math.Min(needed, (uint)buffer.Length)).Split('\0'))
            {
                if (path.Length == 3 && path[1] == ':' && path[2] == '\\' && !Native.DeleteVolumeMountPointW(path))
                {
                    throw LastError("Could not take the drive letter " + path + " away from the build disk");
                }
            }
        }

        /// <summary>Mounts the volume on the (empty) folder.</summary>
        public static void SetMount(string folder, string volume)
        {
            if (!volume.StartsWith("\\\\?\\Volume{", StringComparison.OrdinalIgnoreCase))
            {
                throw new InvalidOperationException("Not a volume name.");
            }
            if (!Native.SetVolumeMountPointW(folder.TrimEnd('\\') + "\\", volume))
            {
                throw LastError("Could not mount the build disk on " + folder);
            }
        }

        public static void RemoveMount(string folder)
        {
            if (!Native.DeleteVolumeMountPointW(folder.TrimEnd('\\') + "\\"))
            {
                throw LastError("Could not unmount the build disk from " + folder);
            }
        }

        /// <summary>The volume (\\?\Volume{...}\) mounted on the folder.</summary>
        public static string NameOfMount(string folder)
        {
            StringBuilder volume = new StringBuilder(64);
            if (!Native.GetVolumeNameForVolumeMountPointW(folder.TrimEnd('\\') + "\\", volume, (uint)volume.Capacity))
            {
                throw LastError("The build disk is not mounted on " + folder);
            }
            return volume.ToString();
        }

        private static SafeFileHandle OpenVolume(string volume)
        {
            SafeFileHandle h = Native.CreateFileW(volume.TrimEnd('\\'), GenericRead | GenericWrite, FileShareReadWrite, IntPtr.Zero, OpenExisting, 0, IntPtr.Zero);
            if (h.IsInvalid)
            {
                Win32Exception e = LastError("Could not open the build disk's volume");
                h.Dispose();
                throw e;
            }
            return h;
        }

        public static void Flush(string volume)
        {
            using (SafeFileHandle h = OpenVolume(volume))
            {
                if (!Native.FlushFileBuffers(h))
                {
                    throw LastError("Could not flush the build disk");
                }
            }
        }

        public static bool IsDirty(string volume)
        {
            using (SafeFileHandle h = OpenVolume(volume))
            {
                byte[] output = new byte[4];
                Ioctl(h, FsctlIsVolumeDirty, null, output, "Could not ask whether the build disk is dirty");
                return (BitConverter.ToUInt32(output, 0) & VolumeIsDirty) != 0;
            }
        }

        private static byte[] Slice(byte[] bytes, int offset, int count)
        {
            byte[] part = new byte[count];
            Array.Copy(bytes, offset, part, 0, count);
            return part;
        }
    }
}
