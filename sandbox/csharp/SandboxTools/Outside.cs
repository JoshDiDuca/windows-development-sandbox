// The record's way out of the sandbox when no mapped folder answers: the PC's watcher connects, sends the token and
// gets the fixed status text, all from memory. One connection at a time, no commands. Only when attach is on, and
// only from the sandbox's own subnet (firewall rule AgentSandbox-Recorder). C# 5.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;

sealed class Outside
{
    public const string RuleName = "AgentSandbox-Recorder";
    private const int MaxRequest = 128;
    private const int RequestMs = 2000;
    private const int SendMs = 5000;

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetLongPathName(string shortPath, StringBuilder longPath, int size);

    private readonly string token;
    private readonly string launchId;
    private readonly Func<object> status;
    private volatile int port;

    public Outside(IPAddress bind, bool addRule, string launchId, Func<object> status, Action<string> say)
    {
        this.launchId = launchId;
        this.status = status;
        byte[] random = new byte[24];
        using (RandomNumberGenerator generator = RandomNumberGenerator.Create())
        {
            generator.GetBytes(random);
        }
        token = Convert.ToBase64String(random).Replace('+', '-').Replace('/', '_');
        Thread thread = new Thread(() => Run(bind, addRule, say));
        thread.IsBackground = true;
        thread.Start();
    }

    /// <summary>What the PC needs to connect, or null while not listening.</summary>
    public string Published()
    {
        if (port == 0)
        {
            return null;
        }
        Dictionary<string, object> file = new Dictionary<string, object>();
        file["launchId"] = launchId;
        file["port"] = port;
        file["token"] = token;
        file["addresses"] = Addresses();
        return new JavaScriptSerializer().Serialize(file);
    }

    public static string Off(string launchId, string why)
    {
        Dictionary<string, object> file = new Dictionary<string, object>();
        file["launchId"] = launchId;
        file["off"] = why;
        return new JavaScriptSerializer().Serialize(file);
    }

    private static string[] Addresses()
    {
        return NetworkInterface.GetAllNetworkInterfaces()
            .Where(n => n.OperationalStatus == OperationalStatus.Up && n.NetworkInterfaceType != NetworkInterfaceType.Loopback)
            .SelectMany(n => n.GetIPProperties().UnicastAddresses)
            .Where(a => a.Address.AddressFamily == AddressFamily.InterNetwork)
            .Select(a => a.Address.ToString())
            .Take(8)
            .ToArray();
    }

    private static int Netsh(string arguments)
    {
        ProcessStartInfo start = new ProcessStartInfo(Path.Combine(Environment.SystemDirectory, "netsh.exe"), arguments);
        start.UseShellExecute = false;
        start.CreateNoWindow = true;
        using (Process netsh = Process.Start(start))
        {
            netsh.WaitForExit();
            return netsh.ExitCode;
        }
    }

    private void Run(IPAddress bind, bool addRule, Action<string> say)
    {
        try
        {
            if (addRule)
            {
                string exe = Process.GetCurrentProcess().MainModule.FileName;
                StringBuilder full = new StringBuilder(1024);
                if (GetLongPathName(exe, full, full.Capacity) > 0)
                {
                    exe = full.ToString();
                }
                Netsh("advfirewall firewall delete rule name=" + RuleName);
                // Without the rule, listening could make Windows ask on screen: the view stays off instead.
                int code = Netsh("advfirewall firewall add rule name=" + RuleName + " dir=in action=allow enable=yes profile=any protocol=tcp remoteip=LocalSubnet \"program=" + exe + "\"");
                if (code != 0)
                {
                    say("the view from the PC is off: the firewall rule could not be added (netsh exit " + code + ")");
                    return;
                }
            }
            TcpListener listener = new TcpListener(bind, 0);
            listener.Start(8);
            int listening = ((IPEndPoint)listener.LocalEndpoint).Port;
            Rehearse(listener, listening);
            say(Resident.Hold());
            port = listening;
            say("the PC can ask for this record on port " + port);
            while (true)
            {
                try
                {
                    using (TcpClient client = listener.AcceptTcpClient())
                    {
                        Answer(client);
                    }
                }
                catch (IOException)
                {
                    // The other end went away.
                }
                catch (SocketException)
                {
                    Thread.Sleep(200);
                }
            }
        }
        catch (Exception e)
        {
            say("the view from the PC stopped: " + e.Message);
        }
    }

    /// <summary>Asks itself once, so everything an answer needs is loaded and compiled before the PC is told the port.</summary>
    private void Rehearse(TcpListener listener, int listening)
    {
        Thread asker = new Thread(() =>
        {
            try
            {
                using (TcpClient client = new TcpClient())
                {
                    client.Connect(IPAddress.Loopback, listening);
                    NetworkStream stream = client.GetStream();
                    byte[] ask = Encoding.ASCII.GetBytes(token + "\n");
                    stream.Write(ask, 0, ask.Length);
                    byte[] buffer = new byte[4096];
                    while (stream.Read(buffer, 0, buffer.Length) > 0)
                    {
                    }
                }
            }
            catch (Exception)
            {
                // Only a rehearsal: the PC's own asks show whether it answers.
            }
        });
        asker.IsBackground = true;
        asker.Start();
        using (TcpClient client = listener.AcceptTcpClient())
        {
            Answer(client);
        }
        asker.Join(SendMs);
    }

    private void Answer(TcpClient client)
    {
        client.SendTimeout = SendMs;
        NetworkStream stream = client.GetStream();
        byte[] request = new byte[MaxRequest];
        int length = 0;
        Stopwatch timer = Stopwatch.StartNew();
        while (length < MaxRequest && Array.IndexOf(request, (byte)'\n', 0, length) < 0)
        {
            int left = RequestMs - (int)timer.ElapsedMilliseconds;
            if (left <= 0)
            {
                return;
            }
            client.ReceiveTimeout = left;
            int read = stream.Read(request, length, MaxRequest - length);
            if (read == 0)
            {
                return;
            }
            length += read;
        }
        if (!Matches(request, Array.IndexOf(request, (byte)'\n', 0, length)))
        {
            return;
        }
        JavaScriptSerializer json = new JavaScriptSerializer();
        json.MaxJsonLength = 1 << 20;
        byte[] answer = Encoding.UTF8.GetBytes(json.Serialize(status()));
        stream.Write(answer, 0, answer.Length);
    }

    /// <summary>Takes the same time whatever the offered bytes are.</summary>
    private bool Matches(byte[] offered, int length)
    {
        int difference = length ^ token.Length;
        for (int i = 0; i < token.Length; i++)
        {
            difference |= offered[i] ^ (byte)token[i];
        }
        return difference == 0;
    }
}
