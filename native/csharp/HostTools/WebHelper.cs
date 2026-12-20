// Which Windows account is at the other end of a loopback connection, for the web UI (docs/design/remote-access.md). C# 5.
//   web-helper --server-pid N   long-running, for the owner's web server. Requests on stdin, one per line, tab-separated:
//         peer <id> <local address> <local port> <remote address> <remote port>
//             the Windows user of the process at the other end of that loopback TCP connection (our server's end is
//             local): "peer\t<id>\tok\t<sid>\t<DOMAIN\user>" or "peer\t<id>\tnone\t<reason>"
//       Ends when stdin closes.
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Net;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;

namespace AgentSandbox
{
    public static class WebHelper
    {
        private const int AfInet = 2;
        private const int TcpTableOwnerPidConnections = 4;
        private const int ErrorInsufficientBuffer = 122;
        private const int StateEstablished = 5;
        private const int WtsUserName = 5;
        private const int WtsDomainName = 7;
        private const int MaxLine = 512;

        private static readonly object StdoutLock = new object();

        private static class NativeMethods
        {
            [DllImport("iphlpapi.dll", SetLastError = true)]
            public static extern int GetExtendedTcpTable(IntPtr table, ref int size, bool order, int family, int tableClass, int reserved);

            [DllImport("kernel32.dll", SetLastError = true)]
            public static extern bool ProcessIdToSessionId(uint processId, out uint sessionId);

            [DllImport("wtsapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
            public static extern bool WTSQuerySessionInformation(IntPtr server, uint sessionId, int infoClass, out IntPtr buffer, out int bytes);

            [DllImport("wtsapi32.dll")]
            public static extern void WTSFreeMemory(IntPtr memory);
        }

        private static void Emit(string line)
        {
            lock (StdoutLock)
            {
                Console.Out.WriteLine(line);
                Console.Out.Flush();
            }
        }

        private static string Clean(string text)
        {
            StringBuilder b = new StringBuilder();
            foreach (char c in text ?? "")
            {
                if (c >= ' ' && c != '\t' && c != '\u007f')
                {
                    b.Append(c);
                }
            }
            return b.ToString();
        }

        /// <summary>Answers peer requests until stdin closes.</summary>
        public static int Serve(int serverPid)
        {
            string line;
            while ((line = Console.In.ReadLine()) != null)
            {
                if (line.Length > MaxLine)
                {
                    continue;
                }
                string[] f = line.Split('\t');
                try
                {
                    if (f[0] == "peer" && f.Length == 6)
                    {
                        Emit(Peer(f[1], f[2], f[3], f[4], f[5], serverPid));
                    }
                }
                catch (Exception e)
                {
                    Emit("error\t" + Clean(f.Length > 1 ? f[1] : "") + "\t" + Clean(e.Message));
                }
            }
            return 0;
        }

        private struct Row
        {
            public int State;
            public uint LocalAddr;
            public int LocalPort;
            public uint RemoteAddr;
            public int RemotePort;
            public uint Pid;
        }

        private static Row[] TcpTable()
        {
            int size = 0;
            NativeMethods.GetExtendedTcpTable(IntPtr.Zero, ref size, false, AfInet, TcpTableOwnerPidConnections, 0);
            for (int attempt = 0; attempt < 5; attempt++)
            {
                IntPtr buffer = Marshal.AllocHGlobal(size);
                try
                {
                    int result = NativeMethods.GetExtendedTcpTable(buffer, ref size, false, AfInet, TcpTableOwnerPidConnections, 0);
                    if (result == ErrorInsufficientBuffer)
                    {
                        continue;
                    }
                    if (result != 0)
                    {
                        throw new Win32Exception(result);
                    }
                    int count = Marshal.ReadInt32(buffer);
                    Row[] rows = new Row[count];
                    for (int i = 0; i < count; i++)
                    {
                        IntPtr at = buffer + 4 + i * 24;
                        rows[i].State = Marshal.ReadInt32(at);
                        rows[i].LocalAddr = (uint)Marshal.ReadInt32(at + 4);
                        rows[i].LocalPort = Port(Marshal.ReadInt32(at + 8));
                        rows[i].RemoteAddr = (uint)Marshal.ReadInt32(at + 12);
                        rows[i].RemotePort = Port(Marshal.ReadInt32(at + 16));
                        rows[i].Pid = (uint)Marshal.ReadInt32(at + 20);
                    }
                    return rows;
                }
                finally
                {
                    Marshal.FreeHGlobal(buffer);
                }
            }
            throw new InvalidOperationException("The TCP table kept growing.");
        }

        private static int Port(int raw)
        {
            return ((raw & 0xff) << 8) | ((raw >> 8) & 0xff);
        }

        private static uint Address(string text)
        {
            IPAddress ip = IPAddress.Parse(text);
            byte[] b = ip.GetAddressBytes();
            if (b.Length != 4)
            {
                throw new ArgumentException("IPv4 only.");
            }
            return BitConverter.ToUInt32(b, 0);
        }

        /// <summary>The process at the client end, read twice around the session lookup (same pid, still established).</summary>
        private static string Peer(string id, string localAddr, string localPort, string remoteAddr, string remotePort, int serverPid)
        {
            uint la = Address(localAddr);
            uint ra = Address(remoteAddr);
            int lp = int.Parse(localPort);
            int rp = int.Parse(remotePort);
            uint pid;
            string why = ClientPid(la, lp, ra, rp, serverPid, out pid);
            if (why != null)
            {
                return "peer\t" + id + "\tnone\t" + why;
            }
            uint session;
            if (!NativeMethods.ProcessIdToSessionId(pid, out session))
            {
                return "peer\t" + id + "\tnone\tno session";
            }
            if (session == 0)
            {
                return "peer\t" + id + "\tnone\tservice session";
            }
            string account = SessionUser(session);
            uint again;
            if (account == null || ClientPid(la, lp, ra, rp, serverPid, out again) != null || again != pid)
            {
                return "peer\t" + id + "\tnone\tchanged while checking";
            }
            string sid = SidOf(account);
            return sid == null ? "peer\t" + id + "\tnone\tunknown user" : "peer\t" + id + "\tok\t" + sid + "\t" + Clean(account);
        }

        private static string ClientPid(uint la, int lp, uint ra, int rp, int serverPid, out uint pid)
        {
            pid = 0;
            bool ours = false;
            foreach (Row r in TcpTable())
            {
                if (r.LocalAddr == la && r.LocalPort == lp && r.RemoteAddr == ra && r.RemotePort == rp)
                {
                    ours = r.Pid == (uint)serverPid && r.State == StateEstablished;
                }
                if (r.LocalAddr == ra && r.LocalPort == rp && r.RemoteAddr == la && r.RemotePort == lp && r.State == StateEstablished)
                {
                    pid = r.Pid;
                }
            }
            if (!ours)
            {
                return "not our connection";
            }
            return pid == 0 ? "no such connection" : null;
        }

        private static string SessionUser(uint session)
        {
            string user = SessionText(session, WtsUserName);
            string domain = SessionText(session, WtsDomainName);
            if (string.IsNullOrEmpty(user))
            {
                return null;
            }
            return string.IsNullOrEmpty(domain) ? user : domain + "\\" + user;
        }

        private static string SessionText(uint session, int infoClass)
        {
            IntPtr buffer;
            int bytes;
            if (!NativeMethods.WTSQuerySessionInformation(IntPtr.Zero, session, infoClass, out buffer, out bytes))
            {
                return null;
            }
            try
            {
                return Marshal.PtrToStringUni(buffer);
            }
            finally
            {
                NativeMethods.WTSFreeMemory(buffer);
            }
        }

        private static string SidOf(string account)
        {
            try
            {
                return ((SecurityIdentifier)new NTAccount(account).Translate(typeof(SecurityIdentifier))).Value;
            }
            catch (IdentityNotMappedException)
            {
                return null;
            }
        }
    }
}
