// The clipboard helpers' direct connection: one TCP connection that carries short text lines between HostTools (this PC, always the side that connects) and ClipboardBridge (the sandbox, which listens). Also the queue both helpers read their lines from. Every line is bounded, nothing is logged, and a peer that does not read or sends too much loses the connection instead of holding a helper up. C# 5.
using System;
using System.Collections.Generic;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Threading;

/// <summary>Lines from all sources for the window's thread. Put blocks while the queue is full (the sender waits).</summary>
public sealed class SbxLineQueue
{
    private const int Capacity = 32;
    private readonly Queue<KeyValuePair<object, string>> items = new Queue<KeyValuePair<object, string>>();
    private readonly Action wake;

    public SbxLineQueue(Action wake)
    {
        this.wake = wake;
    }

    public void Put(object source, string line)
    {
        lock (items)
        {
            while (items.Count >= Capacity)
            {
                Monitor.Wait(items);
            }
            items.Enqueue(new KeyValuePair<object, string>(source, line));
        }
        wake();
    }

    public bool TryTake(out object source, out string line)
    {
        lock (items)
        {
            if (items.Count == 0)
            {
                source = null;
                line = null;
                return false;
            }
            KeyValuePair<object, string> item = items.Dequeue();
            source = item.Key;
            line = item.Value;
            Monitor.PulseAll(items);
            return true;
        }
    }
}

public sealed class SbxLineLink
{
    /// <summary>1 MiB of text as base64, a verb and a number.</summary>
    public const int MaxLine = 1500000;
    private const int MaxQueued = 16;
    private const int MaxFirstLine = 200;
    private const int FirstLineMs = 5000;
    private const int ConnectMs = 3000;
    private const int KeepAliveIdleMs = 10000;
    private const int KeepAliveEveryMs = 1000;
    private const int MaxWaitingClients = 4;
    /// <summary>The number is the version of the lines: helpers of different versions refuse each other here.</summary>
    private const string Auth = "clipboard-1 ";
    private const string Welcome = "welcome";

    private readonly TcpClient client;
    private readonly NetworkStream stream;
    private readonly byte[] chunk = new byte[65536];
    private readonly Queue<string> outgoing = new Queue<string>();
    private int chunkAt;
    private int chunkLength;
    private bool closed;

    private SbxLineLink(TcpClient client)
    {
        this.client = client;
        client.NoDelay = true;
        byte[] keepAlive = new byte[12];
        BitConverter.GetBytes((uint)1).CopyTo(keepAlive, 0);
        BitConverter.GetBytes((uint)KeepAliveIdleMs).CopyTo(keepAlive, 4);
        BitConverter.GetBytes((uint)KeepAliveEveryMs).CopyTo(keepAlive, 8);
        // A sandbox or PC helper that vanished never closes the connection: keepalive notices it.
        client.Client.IOControl(IOControlCode.KeepAliveValues, keepAlive, null);
        stream = client.GetStream();
    }

    private static Thread Background(ThreadStart work)
    {
        Thread thread = new Thread(work);
        thread.IsBackground = true;
        thread.Start();
        return thread;
    }

    /// <summary>One line without its newline; null at the end, on an error or when it is longer than max.</summary>
    private string ReadLine(int max)
    {
        StringBuilder line = new StringBuilder();
        try
        {
            for (;;)
            {
                if (chunkAt == chunkLength)
                {
                    chunkLength = stream.Read(chunk, 0, chunk.Length);
                    chunkAt = 0;
                    if (chunkLength <= 0)
                    {
                        chunkLength = 0;
                        return null;
                    }
                }
                int end = Array.IndexOf(chunk, (byte)'\n', chunkAt, chunkLength - chunkAt);
                int stop = end < 0 ? chunkLength : end;
                line.Append(Encoding.ASCII.GetString(chunk, chunkAt, stop - chunkAt));
                chunkAt = end < 0 ? stop : stop + 1;
                if (line.Length > max)
                {
                    return null;
                }
                if (end >= 0)
                {
                    return line.ToString();
                }
            }
        }
        catch (IOException)
        {
            return null;
        }
        catch (ObjectDisposedException)
        {
            return null;
        }
    }

    private bool WriteLine(string line)
    {
        try
        {
            byte[] bytes = Encoding.ASCII.GetBytes(line + "\n");
            stream.Write(bytes, 0, bytes.Length);
            return true;
        }
        catch (IOException)
        {
            return false;
        }
        catch (ObjectDisposedException)
        {
            return false;
        }
    }

    /// <summary>Queues a line (a thread of its own writes it); false when the link is closed or its peer does not read.</summary>
    public bool Send(string line)
    {
        lock (outgoing)
        {
            if (closed)
            {
                return false;
            }
            if (outgoing.Count < MaxQueued)
            {
                outgoing.Enqueue(line);
                Monitor.Pulse(outgoing);
                return true;
            }
        }
        Close();
        return false;
    }

    public void Close()
    {
        lock (outgoing)
        {
            closed = true;
            Monitor.PulseAll(outgoing);
        }
        client.Close();
    }

    private void WriteQueued()
    {
        for (;;)
        {
            string line;
            lock (outgoing)
            {
                while (outgoing.Count == 0 && !closed)
                {
                    Monitor.Wait(outgoing);
                }
                if (closed)
                {
                    return;
                }
                line = outgoing.Dequeue();
            }
            if (!WriteLine(line))
            {
                Close();
                return;
            }
        }
    }

    /// <summary>Calls onLine for every line until the connection ends; returns then. Runs on the calling thread.</summary>
    public void Pump(Action<string> onLine)
    {
        Background(WriteQueued);
        string line;
        while ((line = ReadLine(MaxLine)) != null)
        {
            onLine(line);
        }
        Close();
    }

    private static bool SameToken(string given, string expected)
    {
        int difference = given.Length ^ expected.Length;
        for (int i = 0; i < given.Length; i++)
        {
            difference |= given[i] ^ expected[i % expected.Length];
        }
        return difference == 0;
    }

    /// <summary>The PC's side: connects and shows the token. Null when that did not work; refused = something answered, but not a helper of this version that knows the token.</summary>
    public static SbxLineLink Connect(IPAddress address, int port, string token, out bool refused)
    {
        refused = false;
        TcpClient client = new TcpClient(AddressFamily.InterNetwork);
        try
        {
            IAsyncResult pending = client.BeginConnect(address, port, null, null);
            if (!pending.AsyncWaitHandle.WaitOne(ConnectMs))
            {
                client.Close();
                return null;
            }
            client.EndConnect(pending);
            SbxLineLink link = new SbxLineLink(client);
            client.ReceiveTimeout = FirstLineMs;
            if (link.WriteLine(Auth + token) && link.ReadLine(MaxFirstLine) == Welcome)
            {
                client.ReceiveTimeout = 0;
                return link;
            }
            refused = true;
            link.Close();
            return null;
        }
        catch (SocketException)
        {
            client.Close();
            return null;
        }
        catch (InvalidOperationException)
        {
            client.Close();
            return null;
        }
    }

    /// <summary>The sandbox's side: listens and calls onLink (on a thread of its own) for every peer that knows the token. Throws SocketException when the port is taken.</summary>
    public static void Listen(bool anyAddress, int port, string token, Action<SbxLineLink> onLink)
    {
        TcpListener listener = new TcpListener(anyAddress ? IPAddress.Any : IPAddress.Loopback, port);
        listener.Start();
        int waiting = 0;
        Background(delegate
        {
            for (;;)
            {
                TcpClient client;
                try
                {
                    client = listener.AcceptTcpClient();
                }
                catch (SocketException)
                {
                    // That one connection failed before it was accepted.
                    continue;
                }
                if (Interlocked.Increment(ref waiting) > MaxWaitingClients)
                {
                    Interlocked.Decrement(ref waiting);
                    client.Close();
                    continue;
                }
                Background(delegate
                {
                    SbxLineLink link = null;
                    try
                    {
                        link = new SbxLineLink(client);
                        client.ReceiveTimeout = FirstLineMs;
                        string first = link.ReadLine(MaxFirstLine);
                        bool known = first != null && first.StartsWith(Auth, StringComparison.Ordinal)
                            && SameToken(first.Substring(Auth.Length), token);
                        if (!known || !link.WriteLine(Welcome))
                        {
                            link.Close();
                            link = null;
                        }
                        else
                        {
                            client.ReceiveTimeout = 0;
                        }
                    }
                    catch (SocketException)
                    {
                        client.Close();
                        link = null;
                    }
                    catch (InvalidOperationException)
                    {
                        client.Close();
                        link = null;
                    }
                    finally
                    {
                        Interlocked.Decrement(ref waiting);
                    }
                    if (link != null)
                    {
                        onLink(link);
                    }
                });
            }
        });
    }
}
