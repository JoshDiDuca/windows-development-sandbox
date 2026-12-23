// ptyhost: runs one console program inside a Windows pseudo console (ConPTY) and shares it with any number of TCP
// clients (the terminal tab inside the sandbox and `--terminal` on the host). Compiled inside the sandbox with the
// .NET Framework csc.exe, so this is C# 5 (no string interpolation, no ?., no expression-bodied members).
//
// Usage: ptyhost.exe <port> <token> <cols> <rows> <logFile> <commandLine> [<restartCommandLine>]
//        ptyhost.exe <port> <token> <cols> <rows> <logFile>
//                                              the two command lines come on stdin, UTF-8, each ended by a zero
//                                              character. The daemon uses this: as arguments they would be quoted
//                                              again, and ptyhost's own command line longer than the program's
//        ptyhost.exe --end-tree <recordFile>   ends what a ptyhost that was itself ended (Task Manager, a crash) left
//                                              running, from the process tree it recorded (PTYHOST_TREE_FILE)
//
// PTYHOST_TREE_FILE: where the program's process tree (ProcessTree: what it started, by id and start time) is kept
// while it runs; deleted when ptyhost ends it itself. A file left behind means ptyhost did not get to: the session
// daemon then runs --end-tree on it.
// PTYHOST_SESSION_ID / PTYHOST_SESSION_KIND ("agent" or "shell") / PTYHOST_END_PROCESSES ("0" = off) / PTYHOST_JOBS_DIR:
// each program run gets a job object of its own (SessionJob) that ends everything in it when ptyhost closes it after the
// program exited (or when ptyhost itself dies): what the program started and left running ends with it.
// Wire format, both directions: [type:1][length:4, little endian][payload]
//   client -> host  1 HELLO   [cols:2][rows:2][flags:1][token utf8]   flags bit 0 = control-only (no output, no sizing),
//                                                                    bit 1 = status query (answered with STATUS, then closed)
//                   2 INPUT   bytes for the program
//                   3 RESIZE  [cols:2][rows:2]
//                   4 RESTART restart the program with <restartCommandLine> (e.g. after switching accounts)
//                   5 PING    "still here": viewers send it every few seconds, so a closed terminal stops counting
//                   6 CLOSE   end the program (and everything it started) and with it the session
//   host -> client 16 OUTPUT  VT output
//                  17 EXIT    [exitCode:4]
//                  18 ERROR   utf8 message
//                  19 RESTARTING
//                  20 STATUS  [viewers:2][remoteViewers:2]  viewers heard from recently (remote = not loopback, i.e. the PC)
//                  21 CONSOLE utf8 "conpty.dll" or "windows", sent after HELLO. With conpty.dll the output is passed
//                             through (real scrollback, no repaint on resize): a viewer that joins later is sent the
//                             terminal modes in force (mouse tracking ...) and the output since the last screen clear
//                             instead, and must not clear its screen on a resize.
//                  22 REPLAYED (no payload) the replay after CONSOLE is complete; live output follows. Old viewers ignore it.
//                  23 SIZE [cols:2][rows:2] inside the replay only: the output up to the next SIZE (or REPLAYED) was
//                             written at this console size (conpty.dll). Old viewers ignore it.
//                  Consecutive OUTPUT frames waiting in a viewer's queue are written as one OUTPUT frame.
using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using Microsoft.Win32.SafeHandles;

static class PtyHost
{
    static int Main(string[] args)
    {
        if (args.Length == 2 && args[0] == "--end-tree")
        {
            return ProcessTree.EndRecorded(args[1]);
        }
        if (args.Length < 5)
        {
            Console.Error.WriteLine("usage: ptyhost <port> <token> <cols> <rows> <logFile> [<commandLine> [<restartCommandLine>]]");
            return 2;
        }
        Log log = new Log(args[4]);
        // A thread that throws ends the process on .NET 4: at least say why.
        AppDomain.CurrentDomain.UnhandledException += delegate(object sender, UnhandledExceptionEventArgs e)
        {
            log.Write("FATAL (thread) " + e.ExceptionObject);
        };
        try
        {
            string command;
            string restart;
            if (args.Length == 5)
            {
                string[] lines = ReadCommandLines(Console.OpenStandardInput());
                if (lines == null)
                {
                    log.Write("FATAL the command lines did not arrive complete on stdin");
                    return 2;
                }
                command = lines[0];
                restart = lines[1];
            }
            else
            {
                command = args[5];
                restart = args.Length > 6 ? args[6] : "";
            }
            ClientHub hub = new ClientHub(Encoding.UTF8.GetBytes(args[1]), short.Parse(args[2]), short.Parse(args[3]), log);
            SessionHost host = new SessionHost(hub, log, command, restart.Length > 0 ? restart : command);
            new Listener(int.Parse(args[0]), hub, host, log).Start();
            NoticeWatch notices = new NoticeWatch(hub);
            return host.Run();
        }
        catch (Exception e)
        {
            log.Write("FATAL " + e);
            return 1;
        }
    }

    /// <summary>The command line and the restart one, each ended by a zero character; null when the text was cut off.</summary>
    static string[] ReadCommandLines(Stream input)
    {
        using (StreamReader reader = new StreamReader(input, new UTF8Encoding(false)))
        {
            string[] parts = reader.ReadToEnd().Split('\0');
            return parts.Length == 3 && parts[0].Length > 0 && parts[2].Length == 0 ? parts : null;
        }
    }
}

/// <summary>
/// PTYHOST_NOTICE_FILE: one line from the sandbox's memory governor ("memory is low, building is paused"). When the file
/// changes the line is printed in the terminal (to every viewer, and into the replay). The program itself is not told.
/// </summary>
sealed class NoticeWatch
{
    private const int EveryMs = 2000;
    private const int MaxChars = 300;
    private readonly ClientHub hub;
    private readonly string file;
    private DateTime seen;
    private Timer timer;

    public NoticeWatch(ClientHub hub)
    {
        this.hub = hub;
        string name = Environment.GetEnvironmentVariable("PTYHOST_NOTICE_FILE");
        if (string.IsNullOrEmpty(name))
        {
            return;
        }
        file = name;
        seen = LastWrite();
        timer = new Timer(Check, null, EveryMs, EveryMs);
    }

    private DateTime LastWrite()
    {
        try
        {
            return File.Exists(file) ? File.GetLastWriteTimeUtc(file) : DateTime.MinValue;
        }
        catch (IOException)
        {
            return DateTime.MinValue;
        }
    }

    private void Check(object unused)
    {
        try
        {
            DateTime now = LastWrite();
            if (now <= seen)
            {
                return;
            }
            seen = now;
            string text = File.ReadAllText(file, Encoding.UTF8);
            text = Regex.Replace(text, "[\\x00-\\x1f\\x7f]", " ").Trim();
            if (text.Length == 0)
            {
                return;
            }
            if (text.Length > MaxChars)
            {
                text = text.Substring(0, MaxChars);
            }
            hub.Broadcast(Encoding.UTF8.GetBytes("\r\n\x1b[33m[sandbox] " + text + "\x1b[0m\r\n"));
        }
        catch (Exception)
        {
            // A notice that cannot be read or shown is skipped; the memory log has the same line.
        }
    }
}

/// <summary>Runs the program (and restarts it on request) until it exits on its own.</summary>
sealed class SessionHost
{
    private readonly ClientHub hub;
    private readonly Log log;
    private readonly string restartCommand;
    private string command;
    private volatile bool restartRequested;
    private volatile bool closeRequested;

    public SessionHost(ClientHub hub, Log log, string command, string restartCommand)
    {
        this.hub = hub;
        this.log = log;
        this.command = command;
        this.restartCommand = restartCommand;
    }

    public int Run()
    {
        log.Write("starting: " + command);
        while (true)
        {
            using (PseudoConsole console = PseudoConsole.Start(command, hub.Cols, hub.Rows, hub.Broadcast, hub.Attach, log))
            {
                log.Write("pseudo console: " + Native.ConsoleKind);
                int exitCode = console.WaitForExit();
                if (!restartRequested)
                {
                    log.Write("program exited with code " + exitCode + ". Last output:" + Environment.NewLine + hub.TailText());
                    hub.Exit(exitCode);
                    return exitCode;
                }
            }
            restartRequested = false;
            command = restartCommand;
            log.Write("restarting: " + command);
        }
    }

    public void Restart()
    {
        if (closeRequested)
        {
            return;
        }
        restartRequested = true;
        hub.ResetReplay();
        hub.Notify(Frame.Restarting);
        hub.KillProgram();
    }

    /// <summary>Ends the program for good (CLOSE): the session exits the way it does when the program exits.</summary>
    public void Close()
    {
        closeRequested = true;
        restartRequested = false;
        log.Write("closing the session on request");
        hub.KillProgram();
    }
}

/// <summary>Accepts TCP clients and turns their frames into actions.</summary>
/// <summary>
/// Who connects to the session, leaves and resizes: the kind only, never a token or an address. Written by a thread of
/// its own, first to PTYHOST_VIEWER_LOG on the sandbox's own disk (the flight recorder reads it), then to the session's
/// log, so a folder that stops answering never holds up a viewer.
/// </summary>
sealed class ViewerNotes
{
    private const long MaxFileBytes = 64 * 1024;
    // Dragging a window's edge sends a size for every step.
    private const int ResizeEveryMs = 2000;

    private readonly BlockingCollection<string> queue = new BlockingCollection<string>(200);
    private readonly Dictionary<Client, int> resized = new Dictionary<Client, int>();
    private readonly string file = Environment.GetEnvironmentVariable("PTYHOST_VIEWER_LOG");
    private readonly string session = Environment.GetEnvironmentVariable("PTYHOST_SESSION_ID");

    public ViewerNotes(Log log)
    {
        Thread thread = new Thread(() => Write(log));
        thread.IsBackground = true;
        thread.Start();
    }

    public void Joined(Client client)
    {
        Note(client, "connected" + (client.ControlOnly ? "" : " at " + client.Cols + "x" + client.Rows));
    }

    public void Left(Client client)
    {
        lock (resized)
        {
            resized.Remove(client);
        }
        Note(client, "left");
    }

    public void Resized(Client client, short cols, short rows)
    {
        if (client.ControlOnly || client.Watch || (client.Cols == cols && client.Rows == rows))
        {
            return;
        }
        lock (resized)
        {
            int last;
            if (resized.TryGetValue(client, out last) && Environment.TickCount - last < ResizeEveryMs)
            {
                return;
            }
            resized[client] = Environment.TickCount;
        }
        Note(client, "resized to " + cols + "x" + rows);
    }

    private void Note(Client client, string what)
    {
        string kind = client.ControlOnly ? "control connection" : client.Watch ? "watching viewer" : "terminal";
        queue.TryAdd("viewer: " + (client.Remote ? "PC " : "sandbox ") + kind + " of session " + session + " " + what);
    }

    private void Write(Log log)
    {
        foreach (string line in queue.GetConsumingEnumerable())
        {
            try
            {
                if (!string.IsNullOrEmpty(file))
                {
                    Directory.CreateDirectory(Path.GetDirectoryName(file));
                    if (File.Exists(file) && new FileInfo(file).Length > MaxFileBytes)
                    {
                        File.Delete(file);
                    }
                    File.AppendAllText(file, line + "\n");
                }
            }
            catch (Exception)
            {
                // Another session's ptyhost holds it for a moment: the session log below still has the line.
            }
            log.Write(line);
        }
    }
}

sealed class Listener
{
    private const int MaxConnections = 32;
    private const int HandshakeTimeoutMs = 10000;
    private const int KeepAliveIdleMs = 10000;
    private const int KeepAliveIntervalMs = 3000;
    private const int AcceptRetryMs = 200;

    private readonly int port;
    private readonly ClientHub hub;
    private readonly SessionHost host;
    private readonly Log log;
    private readonly ViewerNotes viewers;
    private int connections;

    public Listener(int port, ClientHub hub, SessionHost host, Log log)
    {
        this.port = port;
        this.hub = hub;
        this.host = host;
        this.log = log;
        viewers = new ViewerNotes(log);
    }

    public void Start()
    {
        // Reachable from the host only when attach is enabled; otherwise just from inside the sandbox.
        bool remote = Environment.GetEnvironmentVariable("PTYHOST_BIND") == "any";
        TcpListener listener = new TcpListener(remote ? IPAddress.Any : IPAddress.Loopback, port);
        listener.Start();
        log.Write("listening on " + (remote ? "all addresses" : "loopback") + ", port " + port);
        Background(delegate
        {
            while (true)
            {
                try
                {
                    TcpClient tcp = listener.AcceptTcpClient();
                    if (Interlocked.Increment(ref connections) > MaxConnections)
                    {
                        Interlocked.Decrement(ref connections);
                        tcp.Close();
                        continue;
                    }
                    tcp.NoDelay = true;
                    KeepAlive(tcp.Client);
                    Background(delegate
                    {
                        try
                        {
                            Serve(tcp);
                        }
                        finally
                        {
                            Interlocked.Decrement(ref connections);
                        }
                    });
                }
                catch (SocketException e)
                {
                    log.Write("accept: " + e.Message);
                    Thread.Sleep(AcceptRetryMs);
                }
                catch (ObjectDisposedException)
                {
                    return;
                }
            }
        });
    }

    private void Serve(TcpClient tcp)
    {
        Client client = new Client(tcp);
        bool joined = false;
        try
        {
            byte type;
            byte[] payload;
            // The handshake must arrive quickly; idle unauthenticated connections are not kept.
            tcp.ReceiveTimeout = HandshakeTimeoutMs;
            if (!Frame.Read(client.Stream, out type, out payload) || type != Frame.Hello || payload.Length < 5)
            {
                return;
            }
            if (!hub.Admit(client, payload))
            {
                return;
            }
            if (client.Query)
            {
                hub.SendStatus(client);
                return;
            }
            tcp.ReceiveTimeout = 0;
            viewers.Joined(client);
            joined = true;
            while (Frame.Read(client.Stream, out type, out payload))
            {
                client.Seen();
                if (type == Frame.Input)
                {
                    hub.Input(client, payload);
                }
                else if (type == Frame.Resize && payload.Length >= 4)
                {
                    short cols = BitConverter.ToInt16(payload, 0);
                    short rows = BitConverter.ToInt16(payload, 2);
                    viewers.Resized(client, cols, rows);
                    hub.Resize(client, cols, rows);
                }
                else if (type == Frame.Restart)
                {
                    host.Restart();
                }
                else if (type == Frame.Close)
                {
                    host.Close();
                }
            }
        }
        catch (IOException)
        {
            // The connection dropped.
        }
        catch (ObjectDisposedException)
        {
            // Closed while reading.
        }
        catch (Exception e)
        {
            log.Write("connection: " + e);
        }
        finally
        {
            hub.Kill(client);
            if (joined)
            {
                viewers.Left(client);
            }
        }
    }

    private static void Background(ThreadStart work)
    {
        Thread thread = new Thread(work);
        thread.IsBackground = true;
        thread.Start();
    }

    /// <summary>TCP keepalive after 10 s idle, probing every 3 s: a peer that vanished (PC asleep, network gone) is dropped.</summary>
    private static void KeepAlive(Socket socket)
    {
        try
        {
            byte[] values = new byte[12];
            BitConverter.GetBytes(1).CopyTo(values, 0);
            BitConverter.GetBytes(KeepAliveIdleMs).CopyTo(values, 4);
            BitConverter.GetBytes(KeepAliveIntervalMs).CopyTo(values, 8);
            socket.IOControl(IOControlCode.KeepAliveValues, values, null);
        }
        catch (SocketException)
        {
            // Keepalive is a convenience.
        }
    }
}

/// <summary>One connection. Frames go through a bounded outbox written by its own thread, so a slow viewer never blocks the agent.</summary>
sealed class Client
{
    private const int OutboxFrames = 4096;
    private const int ActiveSeconds = 15;
    /// <summary>The writer takes frames that are already queued until it holds this much, then writes them at once.</summary>
    private const int MergeBytes = 64 << 10;
    /// <summary>A write this soon after the previous one, of a frame under StreamingBytes, means output is streaming.</summary>
    private const int StreamingGapMs = 2;
    private const int StreamingBytes = 4 << 10;
    /// <summary>A viewer with more than this queued (bytes, not only frames) has stopped reading and is dropped.</summary>
    public const long MaxQueuedBytes = 8L << 20;

    /// <summary>Bytes in Outbox (maintained with Interlocked by Send and the writer).</summary>
    public long Queued;
    public readonly TcpClient Tcp;
    public readonly NetworkStream Stream;
    public readonly BlockingCollection<byte[]> Outbox = new BlockingCollection<byte[]>(OutboxFrames);
    public readonly bool Remote;
    /// <summary>Set by the writer thread once everything queued has been written and the connection is closed.</summary>
    public readonly ManualResetEvent Finished = new ManualResetEvent(false);
    public bool ControlOnly;
    public bool Query;
    /// <summary>A viewer that never sets the size and never types (HELLO flag 4).</summary>
    public bool Watch;
    public short Cols;
    public short Rows;
    private long lastSeen = DateTime.UtcNow.Ticks;

    public Client(TcpClient tcp)
    {
        Tcp = tcp;
        Stream = tcp.GetStream();
        IPEndPoint endpoint = tcp.Client.RemoteEndPoint as IPEndPoint;
        Remote = endpoint != null && !IPAddress.IsLoopback(endpoint.Address);
        Thread writer = new Thread(Write);
        writer.IsBackground = true;
        writer.Start();
    }

    /// <summary>Writes the merged OUTPUT payload as one frame and empties it.</summary>
    private static void FlushMerged(MemoryStream wire, MemoryStream merged)
    {
        if (merged.Length == 0)
        {
            return;
        }
        wire.WriteByte(Frame.Output);
        wire.Write(BitConverter.GetBytes((int)merged.Length), 0, 4);
        wire.Write(merged.GetBuffer(), 0, (int)merged.Length);
        merged.SetLength(0);
    }

    public void Seen()
    {
        Interlocked.Exchange(ref lastSeen, DateTime.UtcNow.Ticks);
    }

    /// <summary>Heard from in the last 15 s. Viewers ping every 5 s, so anything quieter is a terminal that went away.</summary>
    public bool Active
    {
        get { return DateTime.UtcNow.Ticks - Interlocked.Read(ref lastSeen) < TimeSpan.FromSeconds(ActiveSeconds).Ticks; }
    }

    private void Write()
    {
        try
        {
            List<byte[]> batch = new List<byte[]>();
            System.Diagnostics.Stopwatch clock = System.Diagnostics.Stopwatch.StartNew();
            long lastWriteMs = -1000;
            MemoryStream wire = new MemoryStream();
            MemoryStream merged = new MemoryStream();
            foreach (byte[] first in Outbox.GetConsumingEnumerable())
            {
                // Everything already queued (up to MergeBytes) goes out in one write, and consecutive OUTPUT frames
                // become one: a program printing line by line no longer costs a write and a frame per line.
                batch.Clear();
                batch.Add(first);
                int total = first.Length;
                byte[] next;
                if (total < StreamingBytes && clock.ElapsedMilliseconds - lastWriteMs < StreamingGapMs)
                {
                    // Output is streaming (the last write ended a moment ago and this frame is small): wait a tick so
                    // the frames behind it join this write. One wake-up and one socket write per line cost far more CPU
                    // than the lines. An idle viewer never waits: its first frame goes out at once. The sleep lasts up to
                    // one timer tick (about 15.6 ms at Windows' default resolution), only while output streams.
                    Thread.Sleep(1);
                }
                while (total < MergeBytes && Outbox.TryTake(out next))
                {
                    batch.Add(next);
                    total += next.Length;
                }
                Interlocked.Add(ref Queued, -total);
                if (batch.Count == 1)
                {
                    Stream.Write(first, 0, first.Length);
                    lastWriteMs = clock.ElapsedMilliseconds;
                    continue;
                }
                wire.SetLength(0);
                merged.SetLength(0);
                foreach (byte[] frame in batch)
                {
                    if (frame[0] == Frame.Output)
                    {
                        int length = frame.Length - Frame.HeaderBytes;
                        if (merged.Length > 0 && merged.Length + length > Frame.MaxPayload)
                        {
                            FlushMerged(wire, merged);
                        }
                        merged.Write(frame, Frame.HeaderBytes, length);
                    }
                    else
                    {
                        FlushMerged(wire, merged);
                        wire.Write(frame, 0, frame.Length);
                    }
                }
                FlushMerged(wire, merged);
                Stream.Write(wire.GetBuffer(), 0, (int)wire.Length);
                lastWriteMs = clock.ElapsedMilliseconds;
            }
        }
        catch (Exception)
        {
            // The peer went away: stop writing.
        }
        finally
        {
            try
            {
                Tcp.Close();
            }
            catch (Exception)
            {
                // Already closed.
            }
            Finished.Set();
        }
    }
}

/// <summary>
/// Everyone connected to the session. Output goes to all of them; the most recent client to connect, type or resize
/// decides the size (like tmux "latest"), and every size change forces a full repaint so no viewer is left with a
/// half-drawn screen. When the owner leaves, the most recently active viewer left takes over at its own size.
/// </summary>
sealed class ClientHub
{
    private const int MaxReplay = 4 << 20;
    private const int MaxMarks = 1024;
    /// <summary>How long after a resize the mark waits for the program's next redraw to start.</summary>
    private const int MarkWaitMs = 250;
    private const int TailBytes = 8192;
    private const int MaxModeParams = 64;
    private const int ExitDeliveryMs = 1000;
    private const int KillWaitMs = 3000;

    /// <summary>
    /// Terminal modes the program (or conpty.dll) turned on that a late viewer's terminal must have too, or its clicks and
    /// wheel never reach the program: mouse tracking (1000, 1002, 1003, 1005, 1006, 1015), focus events (1004), bracketed
    /// paste (2004), win32 input (9001), application cursor keys (1), cursor visibility (25), the alternate screen (1049).
    /// The replay is cut at the last screen clear, which may come after the program turned them on.
    /// </summary>
    private static readonly int[] ReplayedModes = { 1, 25, 1000, 1002, 1003, 1004, 1005, 1006, 1015, 1049, 2004, 9001 };

    private readonly object gate = new object();
    private readonly List<Client> clients = new List<Client>();
    private readonly byte[] token;
    private readonly byte[] tail = new byte[TailBytes];
    private readonly object replayGate = new object();
    private readonly MemoryStream replay = new MemoryStream();
    /// <summary>Where in the replay the console size changed (guarded by replayGate): the replay is cut here, so a viewer can write
    /// each part at the width it was written at. Always starts with offset 0.</summary>
    private readonly List<SizeMark> marks = new List<SizeMark>();
    /// <summary>A resize whose mark has no place yet (guarded by replayGate): see AddMark.</summary>
    private SizeMark pendingMark;
    private int pendingAt;
    private bool hasPending;
    private readonly Dictionary<int, bool> modes = new Dictionary<int, bool>();
    private readonly StringBuilder modeParams = new StringBuilder();
    private int tailLength;
    private PseudoConsole console;
    private Client sizeOwner;
    private short cols;
    private short rows;
    /// <summary>DECSET / DECRST parser, kept across chunks: 0 text, 1 after ESC, 2 after ESC[, 3 in ESC[? parameters.</summary>
    private int modeState;
    private readonly Log log;

    public ClientHub(byte[] token, short cols, short rows, Log log)
    {
        this.log = log;
        this.token = token;
        this.cols = cols;
        this.rows = rows;
        marks.Add(new SizeMark(0, cols, rows));
    }

    public short Cols
    {
        get
        {
            lock (gate)
            {
                return cols;
            }
        }
    }

    public short Rows
    {
        get
        {
            lock (gate)
            {
                return rows;
            }
        }
    }

    public void Attach(PseudoConsole next)
    {
        lock (gate)
        {
            console = next;
        }
    }

    public bool Admit(Client client, byte[] hello)
    {
        byte[] offered = new byte[hello.Length - 5];
        Buffer.BlockCopy(hello, 5, offered, 0, offered.Length);
        if (!TokenMatches(offered))
        {
            Send(client, Frame.Error, Encoding.UTF8.GetBytes("access denied"));
            Retire(client);
            return false;
        }
        client.Cols = BitConverter.ToInt16(hello, 0);
        client.Rows = BitConverter.ToInt16(hello, 2);
        client.ControlOnly = (hello[4] & 3) != 0;
        client.Query = (hello[4] & 2) != 0;
        client.Watch = (hello[4] & 4) != 0;
        if (client.Query)
        {
            return true;
        }
        if (client.ControlOnly)
        {
            lock (gate)
            {
                clients.Add(client);
            }
            return true;
        }
        bool passthrough = Native.ConsoleKind.StartsWith("conpty");
        Send(client, Frame.Console, Encoding.UTF8.GetBytes(passthrough ? "conpty.dll" : "windows"));
        // Taken and queued under the replay lock, so no output falls between the replay and the live stream.
        lock (replayGate)
        {
            if (passthrough)
            {
                byte[] prefix = ModePrefix();
                // With a replay the prefix follows the first SIZE frame (a viewer sizes its terminal before it writes anything).
                bool prefixSent = false;
                if (prefix.Length > 0 && replay.Length == 0)
                {
                    Send(client, Frame.Output, prefix);
                    prefixSent = true;
                }
                if (replay.Length > 0)
                {
                    byte[] all = replay.ToArray();
                    List<SizeMark> parts = MarksNow();
                    // Each part between two size marks goes out after a SIZE frame (old viewers ignore it).
                    for (int m = 0; m < parts.Count; m++)
                    {
                        int start = parts[m].Offset;
                        int end = m + 1 < parts.Count ? parts[m + 1].Offset : all.Length;
                        if (end <= start)
                        {
                            continue;
                        }
                        byte[] size = new byte[4];
                        BitConverter.GetBytes(parts[m].Cols).CopyTo(size, 0);
                        BitConverter.GetBytes(parts[m].Rows).CopyTo(size, 2);
                        Send(client, Frame.Size, size);
                        if (!prefixSent && prefix.Length > 0)
                        {
                            Send(client, Frame.Output, prefix);
                        }
                        prefixSent = true;
                        for (int at = start; at < end; at += Frame.ReplayChunk)
                        {
                            int length = Math.Min(Frame.ReplayChunk, end - at);
                            byte[] part = new byte[length];
                            Buffer.BlockCopy(all, at, part, 0, length);
                            Send(client, Frame.Output, part);
                        }
                    }
                }
                // The replay is complete: the viewer can show the screen it has built (live output follows).
                Send(client, Frame.Replayed, new byte[0]);
            }
            lock (gate)
            {
                clients.Add(client);
            }
        }
        // Passed through, a size change makes the program redraw for everyone (a second copy of the screen in some),
        // so a viewer that only looks leaves the size to the one in use; it takes over when it types or is resized.
        bool owned;
        lock (gate)
        {
            owned = sizeOwner != null;
        }
        if (!client.Watch && (!passthrough || !owned))
        {
            TakeOwnership(client);
        }
        return true;
    }

    public void Input(Client client, byte[] data)
    {
        if (client.ControlOnly || client.Watch)
        {
            return;
        }
        if (sizeOwner != client)
        {
            TakeOwnership(client);
        }
        PseudoConsole current;
        lock (gate)
        {
            current = console;
        }
        if (current != null)
        {
            current.Write(data);
        }
    }

    /// <summary>A viewer being resized is the one being looked at, so it takes over the size.</summary>
    public void Resize(Client client, short width, short height)
    {
        if (client.ControlOnly || client.Watch)
        {
            return;
        }
        bool unchanged;
        lock (gate)
        {
            unchanged = sizeOwner == client && client.Cols == width && client.Rows == height;
        }
        if (unchanged)
        {
            // Already the owner at this size: Windows' ConPTY would repaint the whole screen twice for nothing.
            return;
        }
        client.Cols = width;
        client.Rows = height;
        TakeOwnership(client);
    }

    public void SendStatus(Client client)
    {
        int viewers = 0;
        int remote = 0;
        foreach (Client c in Snapshot())
        {
            if (!c.ControlOnly && c.Active)
            {
                viewers++;
                if (c.Remote)
                {
                    remote++;
                }
            }
        }
        byte[] payload = new byte[4];
        BitConverter.GetBytes((short)viewers).CopyTo(payload, 0);
        BitConverter.GetBytes((short)remote).CopyTo(payload, 2);
        Send(client, Frame.Status, payload);
        Retire(client);
    }

    public void Broadcast(byte[] output)
    {
        Remember(output);
        lock (replayGate)
        {
            Record(output);
            foreach (Client c in Snapshot())
            {
                if (!c.ControlOnly)
                {
                    Send(c, Frame.Output, output);
                }
            }
        }
    }

    /// <summary>The program's last output as plain text (escape sequences removed), for the log when it exits.</summary>
    public string TailText()
    {
        string text;
        lock (tail)
        {
            text = Encoding.UTF8.GetString(tail, 0, tailLength);
        }
        text = Regex.Replace(text, "\x1b(\\[[0-9;?]*[ -/]*[@-~]|\\][^\x07\x1b]*(\x07|\x1b\\\\)|[@-Z\\\\-_])", "");
        return Regex.Replace(text, "[\\x00-\\x08\\x0b-\\x1f]", "").Trim();
    }

    /// <summary>A restarted program starts on a clean screen (viewers clear theirs on RESTARTING).</summary>
    public void ResetReplay()
    {
        lock (replayGate)
        {
            replay.SetLength(0);
            ResetMarks();
            modes.Clear();
            modeState = 0;
        }
    }

    public void Notify(byte type)
    {
        foreach (Client c in Snapshot())
        {
            if (!c.ControlOnly)
            {
                Send(c, type, new byte[0]);
            }
        }
    }

    public void KillProgram()
    {
        PseudoConsole current;
        lock (gate)
        {
            current = console;
        }
        if (current != null)
        {
            current.Kill();
        }
    }

    public void Exit(int exitCode)
    {
        byte[] code = BitConverter.GetBytes(exitCode);
        List<Client> everyone = Snapshot();
        foreach (Client c in everyone)
        {
            Send(c, Frame.Exit, code);
            Retire(c);
        }
        // Give the writer threads a moment to deliver the EXIT frame before the process ends.
        foreach (Client c in everyone)
        {
            c.Finished.WaitOne(ExitDeliveryMs);
        }
    }

    /// <summary>Stops sending to a client after what is already queued (its writer closes the connection when done).</summary>
    public void Retire(Client client)
    {
        Client next = null;
        lock (gate)
        {
            clients.Remove(client);
            if (sizeOwner == client)
            {
                sizeOwner = null;
                for (int i = clients.Count - 1; i >= 0 && next == null; i--)
                {
                    if (!clients[i].ControlOnly && !clients[i].Watch)
                    {
                        next = clients[i];
                    }
                }
            }
        }
        try
        {
            client.Outbox.CompleteAdding();
        }
        catch (ObjectDisposedException)
        {
            // Already retired.
        }
        if (next != null)
        {
            TakeOwnership(next);
        }
    }

    /// <summary>
    /// Disconnects a client. Frames already queued (e.g. "access denied", STATUS) are written first: the client's writer
    /// thread closes the connection when it is done, so wait for that rather than for an empty queue (the writer takes a
    /// frame off the queue before it has written it, so an empty queue does not mean "sent"), and only force the close
    /// if the peer is not reading.
    /// </summary>
    public void Kill(Client client)
    {
        Retire(client);
        client.Finished.WaitOne(KillWaitMs);
        try
        {
            client.Tcp.Close();
        }
        catch (Exception)
        {
            // Already closed.
        }
    }

    /// <summary>
    /// The output a viewer joining now needs to see the screen (conpty.dll does not repaint for it): everything since the
    /// last "clear screen", capped. Cut at a line start when capped, so the replay never begins inside an escape sequence.
    /// </summary>
    private void Record(byte[] output)
    {
        if (!Native.ConsoleKind.StartsWith("conpty"))
        {
            return;
        }
        TrackModes(output);
        int clear = LastClear(output);
        int before = (int)replay.Length;
        bool late = hasPending && unchecked(Environment.TickCount - pendingAt) > MarkWaitMs;
        if (clear >= 0)
        {
            replay.SetLength(0);
            ResetMarks();
            replay.Write(output, clear, output.Length - clear);
        }
        else
        {
            replay.Write(output, 0, output.Length);
            if (hasPending)
            {
                // The resize's mark goes at the first redraw that starts after it (or here when none came in time).
                int sync = late ? -1 : FindSyncStart(output);
                if (late || sync >= 0)
                {
                    PutMark(before + Math.Max(sync, 0), pendingMark.Cols, pendingMark.Rows);
                }
            }
        }
        if (replay.Length <= MaxReplay)
        {
            return;
        }
        byte[] all = replay.ToArray();
        int from = all.Length - MaxReplay / 2;
        while (from < all.Length && all[from] != (byte)'\n')
        {
            from++;
        }
        replay.SetLength(0);
        int cut = Math.Min(from + 1, all.Length);
        if (cut < all.Length)
        {
            replay.Write(all, cut, all.Length - cut);
        }
        TrimMarks(cut);
    }

    /// <summary>The replay was emptied: it now starts at the size in force.</summary>
    private void ResetMarks()
    {
        marks.Clear();
        hasPending = false;
        lock (gate)
        {
            marks.Add(new SizeMark(0, cols, rows));
        }
    }

    /// <summary>The first `cut` bytes of the replay were dropped: the part now first keeps the size that was in force at the cut.</summary>
    private void TrimMarks(int cut)
    {
        SizeMark inForce = marks[0];
        int next = marks.Count;
        for (int i = 0; i < marks.Count; i++)
        {
            if (marks[i].Offset <= cut)
            {
                inForce = marks[i];
            }
            else
            {
                next = i;
                break;
            }
        }
        List<SizeMark> kept = new List<SizeMark>();
        kept.Add(new SizeMark(0, inForce.Cols, inForce.Rows));
        for (int i = next; i < marks.Count; i++)
        {
            kept.Add(new SizeMark(marks[i].Offset - cut, marks[i].Cols, marks[i].Rows));
        }
        marks.Clear();
        marks.AddRange(kept);
    }

    /// <summary>
    /// The console is being resized: output from now on is for the new size. Called without holding replayGate. Output the
    /// program wrote at the old width can still be on its way, so the mark waits (MarkWaitMs) for the first
    /// "synchronized output on" (ESC [ ? 2026 h), where Claude Code and Ink begin each redraw, and goes there.
    /// </summary>
    private void AddMark(short width, short height)
    {
        lock (replayGate)
        {
            if (hasPending)
            {
                PutMark((int)replay.Length, pendingMark.Cols, pendingMark.Rows);
            }
            pendingMark = new SizeMark(0, width, height);
            pendingAt = Environment.TickCount;
            hasPending = true;
        }
    }

    /// <summary>Puts a size mark at an offset of the replay (guarded by replayGate).</summary>
    private void PutMark(int at, short width, short height)
    {
        hasPending = false;
        if (marks[marks.Count - 1].Offset == at)
        {
            marks[marks.Count - 1] = new SizeMark(at, width, height);
            return;
        }
        if (marks.Count >= MaxMarks)
        {
            // The oldest history replays at the wrong width from here: graceful.
            marks.RemoveAt(1);
            marks[0] = new SizeMark(0, marks[0].Cols, marks[0].Rows);
        }
        marks.Add(new SizeMark(at, width, height));
    }

    /// <summary>The marks as a viewer joining now sees them: a resize still waiting for its place goes at the end.</summary>
    private List<SizeMark> MarksNow()
    {
        List<SizeMark> now = new List<SizeMark>(marks);
        if (hasPending)
        {
            int at = (int)replay.Length;
            if (now[now.Count - 1].Offset == at)
            {
                now[now.Count - 1] = new SizeMark(at, pendingMark.Cols, pendingMark.Rows);
            }
            else
            {
                now.Add(new SizeMark(at, pendingMark.Cols, pendingMark.Rows));
            }
        }
        return now;
    }

    /// <summary>Where the first "synchronized output on" (ESC [ ? 2 0 2 6 h) starts in the output, or -1.</summary>
    private static int FindSyncStart(byte[] output)
    {
        for (int i = 0; i + 8 <= output.Length; i++)
        {
            if (output[i] == 0x1b && output[i + 1] == (byte)'[' && output[i + 2] == (byte)'?' && output[i + 3] == (byte)'2'
                && output[i + 4] == (byte)'0' && output[i + 5] == (byte)'2' && output[i + 6] == (byte)'6'
                && output[i + 7] == (byte)'h')
            {
                return i;
            }
        }
        return -1;
    }

    private void TrackModes(byte[] output)
    {
        foreach (byte b in output)
        {
            if (b == 0x1b)
            {
                modeState = 1;
                continue;
            }
            switch (modeState)
            {
                case 1:
                    modeState = b == (byte)'[' ? 2 : 0;
                    break;
                case 2:
                    modeState = b == (byte)'?' ? 3 : 0;
                    modeParams.Length = 0;
                    break;
                case 3:
                    if ((b >= (byte)'0' && b <= (byte)'9') || b == (byte)';')
                    {
                        if (modeParams.Length < MaxModeParams)
                        {
                            modeParams.Append((char)b);
                        }
                    }
                    else
                    {
                        if (b == (byte)'h' || b == (byte)'l')
                        {
                            SetModes(b == (byte)'h');
                        }
                        modeState = 0;
                    }
                    break;
            }
        }
    }

    private void SetModes(bool on)
    {
        foreach (string p in modeParams.ToString().Split(';'))
        {
            int mode;
            if (int.TryParse(p, out mode) && Array.IndexOf(ReplayedModes, mode) >= 0)
            {
                modes[mode] = on;
            }
        }
    }

    /// <summary>The modes to set before the replay, e.g. ESC[?1000h ESC[?1006h.</summary>
    private byte[] ModePrefix()
    {
        StringBuilder text = new StringBuilder();
        foreach (int mode in ReplayedModes)
        {
            bool on;
            if (modes.TryGetValue(mode, out on))
            {
                text.Append("\x1b[?" + mode + (on ? "h" : "l"));
            }
        }
        return Encoding.ASCII.GetBytes(text.ToString());
    }

    /// <summary>Where the last ESC[2J (clear screen) or ESC c (reset) starts in `data`, or -1.</summary>
    private static int LastClear(byte[] data)
    {
        for (int i = data.Length - 2; i >= 0; i--)
        {
            if (data[i] != 0x1b)
            {
                continue;
            }
            if (data[i + 1] == (byte)'c')
            {
                return i;
            }
            if (i + 3 < data.Length && data[i + 1] == (byte)'[' && data[i + 2] == (byte)'2' && data[i + 3] == (byte)'J')
            {
                return i;
            }
        }
        return -1;
    }

    private void Remember(byte[] output)
    {
        lock (tail)
        {
            int keep = Math.Min(tailLength, tail.Length - Math.Min(output.Length, tail.Length));
            Buffer.BlockCopy(tail, tailLength - keep, tail, 0, keep);
            int add = Math.Min(output.Length, tail.Length);
            Buffer.BlockCopy(output, output.Length - add, tail, keep, add);
            tailLength = keep + add;
        }
    }

    private void TakeOwnership(Client client)
    {
        lock (gate)
        {
            // Kept in order of activity, so a departing owner hands over to whoever was active most recently.
            if (clients.Remove(client))
            {
                clients.Add(client);
            }
            sizeOwner = client;
        }
        Apply(client.Cols, client.Rows);
    }

    private void Apply(short width, short height)
    {
        if (width < 2 || height < 2)
        {
            return;
        }
        PseudoConsole current;
        bool same;
        lock (gate)
        {
            current = console;
            same = cols == width && rows == height;
            cols = width;
            rows = height;
        }
        if (current == null)
        {
            return;
        }
        if (Native.ConsoleKind.StartsWith("conpty"))
        {
            // Passed through: nothing repaints, the program redraws itself on every resize. Programs like Claude Code
            // leave a second copy of their screen behind when they do, so resize only when the size really changes.
            if (!same)
            {
                // The mark goes in before the resize and without holding replayGate across it (the pump may be waiting for
                // the gate while the console waits for the pump): a few bytes of old-size output can land after the mark.
                AddMark(width, height);
                current.Resize(width, height);
            }
            return;
        }
        // Windows' own ConPTY repaints everything on a size change; resizing by one row first forces that even for the
        // same size.
        current.Resize(width, (short)(height - 1));
        current.Resize(width, height);
    }

    private bool TokenMatches(byte[] offered)
    {
        int diff = offered.Length ^ token.Length;
        for (int i = 0; i < offered.Length && i < token.Length; i++)
        {
            diff |= offered[i] ^ token[i];
        }
        return diff == 0;
    }

    private List<Client> Snapshot()
    {
        lock (gate)
        {
            return new List<Client>(clients);
        }
    }

    /// <summary>Queues a frame; a client whose outbox is full has stopped reading and is dropped (see Drop).</summary>
    private void Send(Client client, byte type, byte[] payload)
    {
        bool queued;
        byte[] frame = Frame.Encode(type, payload);
        long queuedBytes = Interlocked.Add(ref client.Queued, frame.Length);
        try
        {
            queued = queuedBytes <= Client.MaxQueuedBytes && client.Outbox.TryAdd(frame);
        }
        catch (InvalidOperationException)
        {
            Interlocked.Add(ref client.Queued, -frame.Length);
            return;
        }
        if (!queued)
        {
            Interlocked.Add(ref client.Queued, -frame.Length);
            Drop(client);
        }
    }

    /// <summary>
    /// Disconnects a client that has stopped reading, from code that holds replayGate: the client leaves the lists at
    /// once, and the wait for its writer (Kill) happens on a pool thread, so one stuck viewer never delays the others.
    /// </summary>
    private void Drop(Client client)
    {
        Retire(client);
        ThreadPool.QueueUserWorkItem(delegate
        {
            // An exception on a pool thread ends the whole process on .NET 4.
            try
            {
                Kill(client);
            }
            catch (Exception e)
            {
                log.Write("drop: " + e);
            }
        });
    }
}

/// <summary>
/// Everything a session's program started, followed while it runs (every few seconds, so a process whose parent has
/// already exited is still known) and ended when the program exits: nothing an agent starts outlives its session.
/// A process is recognised by its id and start time, so an id Windows has given to another process is never touched.
/// Shared services an agent may start for every session (databases, the compile cache) are left running.
/// </summary>
sealed class ProcessTree
{
    private const uint SnapProcess = 0x00000002;
    private const uint ProcessTerminate = 0x0001;
    private const uint ProcessQueryLimited = 0x1000;
    private const uint Synchronize = 0x00100000;
    private const uint WaitTimeout = 0x102;
    private const int FollowMs = 3000;
    private const int MaxPath = 260;
    private const uint MoveReplaceExisting = 0x1;
    private const uint MoveWriteThrough = 0x8;
    /// <summary>A record larger than this is not one ptyhost wrote (thousands of processes).</summary>
    private const int MaxRecordBytes = 1 << 20;
    /// <summary>--end-tree exit codes: the ptyhost that wrote the record still runs; no readable record.</summary>
    private const int StillRunning = 3;
    private const int Unreadable = 4;
    private static readonly IntPtr InvalidHandle = new IntPtr(-1);
    private static readonly Regex RecordEntry = new Regex("\\{\"pid\":(\\d{1,10}),\"start\":\"(\\d{1,20})\"\\}");
    /// <summary>The pseudo console's own process (Windows' or conpty.dll's), started by ptyhost itself.</summary>
    private static readonly HashSet<string> ConsoleHosts = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
    {
        "conhost.exe", "OpenConsole.exe",
    };
    private static readonly HashSet<string> Shared = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
    {
        "postgres.exe", "pg_ctl.exe", "mysqld.exe", "mariadbd.exe", "redis-server.exe", "mongod.exe", "sccache.exe",
        "sbx-netproxy.exe",
    };

    // PROCESSENTRY32W.
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct ProcessEntry
    {
        public uint Size;
        public uint Usage;
        public uint ProcessId;
        public IntPtr DefaultHeapId;
        public uint ModuleId;
        public uint Threads;
        public uint ParentProcessId;
        public int PriorityBase;
        public uint Flags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = MaxPath)]
        public string ExeFile;
    }

    private static class NativeMethods
    {
        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint processId);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern bool Process32FirstW(IntPtr snapshot, ref ProcessEntry entry);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern bool Process32NextW(IntPtr snapshot, ref ProcessEntry entry);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern IntPtr OpenProcess(uint access, bool inherit, int pid);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool GetProcessTimes(IntPtr process, out long creation, out long exit, out long kernel, out long user);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool TerminateProcess(IntPtr process, uint exitCode);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern int GetProcessId(IntPtr process);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool CloseHandle(IntPtr handle);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern bool MoveFileExW(string existing, string replacement, uint flags);

        [DllImport("kernel32.dll")]
        public static extern int GetCurrentProcessId();

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
    }

    private readonly object gate = new object();
    /// <summary>The program and what it started: process id -> start time.</summary>
    private readonly Dictionary<int, long> known = new Dictionary<int, long>();
    /// <summary>The program (closing the console ends it), spared by EndAll (0 in --end-tree: none).</summary>
    private readonly int root;
    private readonly Timer timer;
    /// <summary>Where a failure of the background follow is written (null in --end-tree).</summary>
    private readonly Log log;
    /// <summary>Where the tree is recorded (PTYHOST_TREE_FILE), or null.</summary>
    private readonly string recordFile;
    private int recorded = -1;
    /// <summary>The last process snapshot Refresh took (Record reuses it), or null.</summary>
    private List<ProcessEntry> lastSnapshot;
    private bool ended;

    public ProcessTree(IntPtr rootProcess, Log log)
    {
        this.log = log;
        root = NativeMethods.GetProcessId(rootProcess);
        long start = StartTime(root);
        if (root != 0 && start != 0)
        {
            known[root] = start;
        }
        string file = Environment.GetEnvironmentVariable("PTYHOST_TREE_FILE");
        recordFile = string.IsNullOrEmpty(file) ? null : file;
        lock (gate)
        {
            Record();
        }
        timer = new Timer(Follow, null, FollowMs, FollowMs);
    }

    /// <summary>--end-tree: the processes of a record that still run as the same process (id and start time).</summary>
    private ProcessTree(Dictionary<int, long> alive)
    {
        foreach (KeyValuePair<int, long> p in alive)
        {
            known[p.Key] = p.Value;
        }
    }

    private void Follow(object unused)
    {
        try
        {
            lock (gate)
            {
                if (!ended)
                {
                    Refresh();
                    Record();
                }
            }
        }
        catch (Exception e)
        {
            log.Write("process tree: " + e);
        }
    }

    /// <summary>
    /// Writes the tree to the record file when it grew: {"ptyhost":{"pid":1,"start":"2"},"processes":[{...}]}, start
    /// times as FILETIME strings (too large for a JSON number). Written aside and moved over the old one, so a ptyhost
    /// ended at any moment leaves a whole record.
    /// </summary>
    private void Record()
    {
        if (recordFile == null)
        {
            return;
        }
        // The pseudo console's process too: one whose ptyhost was ended does not always go away by itself.
        int self = NativeMethods.GetCurrentProcessId();
        long selfStart = StartTime(self);
        Dictionary<int, long> all = new Dictionary<int, long>(known);
        foreach (ProcessEntry p in lastSnapshot ?? Snapshot())
        {
            int pid = (int)p.ProcessId;
            if ((int)p.ParentProcessId != self || !ConsoleHosts.Contains(p.ExeFile) || all.ContainsKey(pid))
            {
                continue;
            }
            long start = StartTime(pid);
            if (start != 0 && start >= selfStart)
            {
                all[pid] = start;
            }
        }
        if (all.Count == recorded)
        {
            return;
        }
        StringBuilder json = new StringBuilder();
        json.Append("{\"ptyhost\":").Append(Entry(self, selfStart)).Append(",\"processes\":[");
        bool first = true;
        foreach (KeyValuePair<int, long> p in all)
        {
            json.Append(first ? "" : ",").Append(Entry(p.Key, p.Value));
            first = false;
        }
        json.Append("]}");
        string temp = recordFile + ".tmp";
        try
        {
            File.WriteAllText(temp, json.ToString());
            if (NativeMethods.MoveFileExW(temp, recordFile, MoveReplaceExisting | MoveWriteThrough))
            {
                recorded = all.Count;
            }
        }
        catch (IOException)
        {
            // Tried again on the next round (every FollowMs).
        }
        catch (UnauthorizedAccessException)
        {
            // Same.
        }
    }

    private static string Entry(int pid, long start)
    {
        return "{\"pid\":" + pid + ",\"start\":\"" + start + "\"}";
    }

    /// <summary>The tree ended with ptyhost's own help: nothing is left for the daemon to end.</summary>
    private void Unrecord()
    {
        if (recordFile == null)
        {
            return;
        }
        try
        {
            File.Delete(recordFile);
        }
        catch (IOException)
        {
            // The daemon finds the processes gone (their ids and start times no longer match).
        }
        catch (UnauthorizedAccessException)
        {
            // Same.
        }
    }

    /// <summary>
    /// --end-tree: ends what a ptyhost recorded, unless that ptyhost still runs. Only processes that still run as the
    /// recorded process (same id and start time) count, and the processes they started since; the Shared ones
    /// (databases, sccache ...) are spared as always. Prints how many were ended. 0 = done, 3 = the ptyhost still
    /// runs, 4 = no readable record.
    /// </summary>
    public static int EndRecorded(string file)
    {
        string text;
        try
        {
            FileInfo info = new FileInfo(file);
            if (!info.Exists || info.Length > MaxRecordBytes)
            {
                return Unreadable;
            }
            text = File.ReadAllText(file);
        }
        catch (IOException)
        {
            return Unreadable;
        }
        catch (UnauthorizedAccessException)
        {
            return Unreadable;
        }
        if (!text.StartsWith("{\"ptyhost\":"))
        {
            return Unreadable;
        }
        MatchCollection entries = RecordEntry.Matches(text);
        if (entries.Count == 0)
        {
            return Unreadable;
        }
        Dictionary<int, long> alive = new Dictionary<int, long>();
        for (int i = 0; i < entries.Count; i++)
        {
            int pid;
            long start;
            if (!int.TryParse(entries[i].Groups[1].Value, out pid) ||
                !long.TryParse(entries[i].Groups[2].Value, out start))
            {
                return Unreadable;
            }
            bool same = pid != 0 && start != 0 && Running(pid, start);
            if (i == 0)
            {
                if (same)
                {
                    return StillRunning;
                }
            }
            else if (same)
            {
                alive[pid] = start;
            }
        }
        int ended = new ProcessTree(alive).EndAll();
        Console.Out.WriteLine("ended " + ended + " process(es)");
        return 0;
    }

    /// <summary>Adds every process whose parent is known (and that started after it), until nothing new is found.</summary>
    private void Refresh()
    {
        if (known.Count == 0)
        {
            return;
        }
        List<ProcessEntry> all = Snapshot();
        lastSnapshot = all;
        bool added = true;
        while (added)
        {
            added = false;
            foreach (ProcessEntry p in all)
            {
                int pid = (int)p.ProcessId;
                int parent = (int)p.ParentProcessId;
                long parentStart;
                if (known.ContainsKey(pid) || !known.TryGetValue(parent, out parentStart) || Shared.Contains(p.ExeFile))
                {
                    continue;
                }
                long start = StartTime(pid);
                // A child starts after its parent: an older process that names a reused id as its parent is not ours.
                if (start == 0 || start < parentStart)
                {
                    continue;
                }
                known[pid] = start;
                added = true;
            }
        }
    }

    /// <summary>Stops following and ends what the program started that still runs; returns how many were ended.</summary>
    public int EndAll()
    {
        lock (gate)
        {
            if (ended)
            {
                return 0;
            }
            Refresh();
            ended = true;
            if (timer != null)
            {
                timer.Dispose();
            }
            int count = 0;
            // A program with a visible window (an editor opened for the owner) is left to the session job's wait.
            HashSet<int> windowed = root == 0 || Environment.GetEnvironmentVariable("PTYHOST_END_PROCESSES") == "0"
                ? new HashSet<int>()
                : WithDescendants(SessionJob.WindowOwners(new List<int>(known.Keys)));
            foreach (KeyValuePair<int, long> p in known)
            {
                if (p.Key != root && !windowed.Contains(p.Key) && StartTime(p.Key) == p.Value && Terminate(p.Key))
                {
                    count++;
                }
            }
            Unrecord();
            return count;
        }
    }

    private static List<ProcessEntry> Snapshot()
    {
        List<ProcessEntry> all = new List<ProcessEntry>();
        IntPtr snapshot = NativeMethods.CreateToolhelp32Snapshot(SnapProcess, 0);
        if (snapshot == InvalidHandle || snapshot == IntPtr.Zero)
        {
            return all;
        }
        try
        {
            ProcessEntry entry = new ProcessEntry();
            entry.Size = (uint)Marshal.SizeOf(typeof(ProcessEntry));
            bool more = NativeMethods.Process32FirstW(snapshot, ref entry);
            while (more)
            {
                all.Add(entry);
                more = NativeMethods.Process32NextW(snapshot, ref entry);
            }
        }
        finally
        {
            NativeMethods.CloseHandle(snapshot);
        }
        return all;
    }

    /// <summary>
    /// The owners and everything they started that still runs, however deep (one process snapshot). A child counts only
    /// when it started after its parent, so a reused process id is never taken for one.
    /// </summary>
    public static HashSet<int> WithDescendants(ICollection<int> owners)
    {
        HashSet<int> all = new HashSet<int>(owners);
        if (all.Count == 0)
        {
            return all;
        }
        List<ProcessEntry> snapshot = Snapshot();
        Dictionary<int, long> started = new Dictionary<int, long>();
        bool grew = true;
        while (grew)
        {
            grew = false;
            foreach (ProcessEntry entry in snapshot)
            {
                int pid = (int)entry.ProcessId;
                int parent = (int)entry.ParentProcessId;
                if (all.Contains(pid) || !all.Contains(parent))
                {
                    continue;
                }
                long childStart = StartOf(started, pid);
                if (childStart != 0 && childStart >= StartOf(started, parent))
                {
                    all.Add(pid);
                    grew = true;
                }
            }
        }
        return all;
    }

    private static long StartOf(Dictionary<int, long> cache, int pid)
    {
        long value;
        if (!cache.TryGetValue(pid, out value))
        {
            value = StartTime(pid);
            cache[pid] = value;
        }
        return value;
    }

    /// <summary>When the process started (FILETIME), or 0 when it is gone or cannot be read.</summary>
    private static long StartTime(int pid)
    {
        IntPtr process = NativeMethods.OpenProcess(ProcessQueryLimited, false, pid);
        if (process == IntPtr.Zero)
        {
            return 0;
        }
        try
        {
            long creation;
            long exit;
            long kernel;
            long user;
            return NativeMethods.GetProcessTimes(process, out creation, out exit, out kernel, out user) ? creation : 0;
        }
        finally
        {
            NativeMethods.CloseHandle(process);
        }
    }

    /// <summary>
    /// True while process pid is the one that started at `start` and has not ended (an ended process someone still
    /// holds a handle to keeps its id and start time).
    /// </summary>
    private static bool Running(int pid, long start)
    {
        IntPtr process = NativeMethods.OpenProcess(ProcessQueryLimited | Synchronize, false, pid);
        if (process == IntPtr.Zero)
        {
            return false;
        }
        try
        {
            long creation;
            long exit;
            long kernel;
            long user;
            return NativeMethods.GetProcessTimes(process, out creation, out exit, out kernel, out user) &&
                creation == start && NativeMethods.WaitForSingleObject(process, 0) == WaitTimeout;
        }
        finally
        {
            NativeMethods.CloseHandle(process);
        }
    }

    private static bool Terminate(int pid)
    {
        IntPtr process = NativeMethods.OpenProcess(ProcessTerminate, false, pid);
        if (process == IntPtr.Zero)
        {
            return false;
        }
        try
        {
            return NativeMethods.TerminateProcess(process, 1);
        }
        finally
        {
            NativeMethods.CloseHandle(process);
        }
    }
}
/// <summary>One program running inside a pseudo console, with a thread pumping its output to `onOutput`.</summary>
sealed class PseudoConsole : IDisposable
{
    private const int PumpBufferBytes = 16384;
    private const uint Infinite = 0xFFFFFFFF;
    private const int PumpJoinMs = 5000;

    private readonly IntPtr handle;
    private readonly IntPtr process;
    private readonly FileStream input;
    private readonly Thread pump;
    private readonly ProcessTree tree;
    private readonly SessionJob session;
    private readonly Log log;
    private readonly object gate = new object();
    private bool closed;
    private bool disposed;

    private PseudoConsole(IntPtr handle, IntPtr process, SessionJob session, FileStream input, Thread pump, Log log)
    {
        this.handle = handle;
        this.process = process;
        this.session = session;
        this.input = input;
        this.pump = pump;
        this.log = log;
        tree = new ProcessTree(process, log);
    }

    /// <summary>
    /// attach gets the console before any of its output is passed on: a viewer may answer the first screen at once, and
    /// what it types has to reach this program, not the one before a restart.
    /// </summary>
    public static PseudoConsole Start(
        string commandLine, short cols, short rows, Action<byte[]> onOutput, Action<PseudoConsole> attach, Log log)
    {
        SafeFileHandle inRead;
        SafeFileHandle inWrite;
        SafeFileHandle outRead;
        SafeFileHandle outWrite;
        Native.Check(Native.CreatePipe(out inRead, out inWrite), "CreatePipe");
        Native.Check(Native.CreatePipe(out outRead, out outWrite), "CreatePipe");
        IntPtr handle;
        int hr = Native.CreatePseudoConsole(Native.Size(cols, rows), inRead, outWrite, 0, out handle);
        if (hr != 0)
        {
            throw new IOException("CreatePseudoConsole failed: 0x" + hr.ToString("X8"));
        }
        inRead.Dispose();
        outWrite.Dispose();
        SessionJob session;
        IntPtr process = Native.Spawn(commandLine, handle, log, out session);
        FileStream output = new FileStream(outRead, FileAccess.Read);
        Thread pump = new Thread(() => Pump(output, onOutput, log));
        pump.IsBackground = true;
        PseudoConsole console = new PseudoConsole(handle, process, session, new FileStream(inWrite, FileAccess.Write), pump, log);
        attach(console);
        pump.Start();
        return console;
    }

    public int WaitForExit()
    {
        Native.WaitForSingleObject(process, Infinite);
        uint code;
        Native.GetExitCodeProcess(process, out code);
        Close();
        pump.Join(PumpJoinMs);
        // Closing the console asked what was attached to it to end; whatever the program started that is still
        // running now (a server in the background, a build that lost its parent) ends with it.
        int ended = tree.EndAll();
        if (ended > 0)
        {
            log.Write("ended " + ended + " process(es) the program left running");
        }
        CloseSessionJob();
        return (int)code;
    }

    /// <summary>Closes the session's job: the kernel ends everything of the program that is still running.</summary>
    private void CloseSessionJob()
    {
        if (session != null && session.Close())
        {
            log.Write("session job closed");
        }
    }

    public void Write(byte[] data)
    {
        try
        {
            lock (input)
            {
                input.Write(data, 0, data.Length);
                input.Flush();
            }
        }
        catch (IOException)
        {
            // The program has ended.
        }
        catch (ObjectDisposedException)
        {
            // Same.
        }
    }

    public void Resize(short cols, short rows)
    {
        lock (gate)
        {
            if (!closed)
            {
                Native.ResizePseudoConsole(handle, Native.Size(cols, rows));
            }
        }
    }

    /// <summary>Closing the pseudo console ends every process attached to it (the agent and anything it started).</summary>
    public void Kill()
    {
        lock (gate)
        {
            if (disposed)
            {
                return;
            }
            Native.TerminateProcess(process, 1);
        }
        Close();
    }

    public void Dispose()
    {
        Close();
        CloseSessionJob();
        lock (gate)
        {
            if (disposed)
            {
                return;
            }
            disposed = true;
            Native.CloseHandle(process);
        }
    }

    private static void Pump(FileStream output, Action<byte[]> onOutput, Log log)
    {
        byte[] buffer = new byte[PumpBufferBytes];
        try
        {
            int n;
            while ((n = output.Read(buffer, 0, buffer.Length)) > 0)
            {
                byte[] chunk = new byte[n];
                Buffer.BlockCopy(buffer, 0, chunk, 0, n);
                try
                {
                    onOutput(chunk);
                }
                catch (Exception e)
                {
                    // A failing viewer must not end the pump.
                    log.Write("output: " + e);
                }
            }
        }
        catch (IOException)
        {
            // The pseudo console was closed.
        }
        finally
        {
            output.Dispose();
        }
    }

    private void Close()
    {
        lock (gate)
        {
            if (closed)
            {
                return;
            }
            closed = true;
            try
            {
                input.Dispose();
            }
            catch (IOException)
            {
                // The pipe is broken already.
            }
            Native.ClosePseudoConsole(handle);
        }
    }
}

/// <summary>The console size from this offset of the replay on.</summary>
struct SizeMark
{
    public readonly int Offset;
    public readonly short Cols;
    public readonly short Rows;

    public SizeMark(int offset, short cols, short rows)
    {
        Offset = offset;
        Cols = cols;
        Rows = rows;
    }
}

/// <summary>The wire format (see the top of this file).</summary>
static class Frame
{
    public const byte Hello = 1;
    public const byte Input = 2;
    public const byte Resize = 3;
    public const byte Restart = 4;
    public const byte Ping = 5;
    public const byte Close = 6;
    public const byte Output = 16;
    public const byte Exit = 17;
    public const byte Error = 18;
    public const byte Restarting = 19;
    public const byte Status = 20;
    public const byte Console = 21;
    public const byte Replayed = 22;
    public const byte Size = 23;
    public const int HeaderBytes = 5;
    /// <summary>The longest frame any reader accepts. src/shared/pty/protocol.ts MAX_FRAME_BYTES must equal it.</summary>
    public const int MaxPayload = 1 << 20;
    /// <summary>A replay goes out in frames of this size, far under MaxPayload.</summary>
    public const int ReplayChunk = 64 << 10;

    public static bool Read(Stream stream, out byte type, out byte[] payload)
    {
        type = 0;
        payload = null;
        byte[] header = new byte[HeaderBytes];
        if (!ReadExactly(stream, header))
        {
            return false;
        }
        int length = BitConverter.ToInt32(header, 1);
        if (length < 0 || length > MaxPayload)
        {
            return false;
        }
        type = header[0];
        payload = new byte[length];
        return ReadExactly(stream, payload);
    }

    public static byte[] Encode(byte type, byte[] payload)
    {
        byte[] frame = new byte[HeaderBytes + payload.Length];
        frame[0] = type;
        BitConverter.GetBytes(payload.Length).CopyTo(frame, 1);
        Buffer.BlockCopy(payload, 0, frame, HeaderBytes, payload.Length);
        return frame;
    }

    private static bool ReadExactly(Stream stream, byte[] buffer)
    {
        int offset = 0;
        while (offset < buffer.Length)
        {
            int n = stream.Read(buffer, offset, buffer.Length - offset);
            if (n <= 0)
            {
                return false;
            }
            offset += n;
        }
        return true;
    }
}

sealed class Log
{
    private readonly string file;

    public Log(string file)
    {
        this.file = file;
    }

    public void Write(string message)
    {
        try
        {
            File.AppendAllText(file, DateTime.Now.ToString("s") + " " + message + Environment.NewLine);
        }
        catch (Exception)
        {
            // Logging never stops the session.
        }
    }
}

/// <summary>
/// One program run's job object (PTYHOST_END_PROCESSES not "0"): the program joins it while suspended, and when ptyhost
/// closes the last handle (after the program exited, or because ptyhost itself died) the kernel ends every process
/// still in it: orphans, detached processes, whatever the program started. Nested inside the agents' job. The handle
/// is never given to the program. A marker file lists the job for whoever looks after the session's processes.
/// </summary>
sealed class SessionJob
{
    private const int ExtendedLimitInformation = 9;
    private const uint LimitKillOnJobClose = 0x00002000;
    private const uint MoveReplaceExisting = 0x1;
    private const uint MoveWriteThrough = 0x8;
    private const string JobPrefix = "Local\\AgentSandboxSession-";
    private const string AgentJobTestPrefix = "Local\\AgentSandboxAgentsJobTest";
    private static readonly Regex SafeId = new Regex("^[A-Za-z0-9_-]{1,64}$");

    private static class NativeMethods
    {
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern IntPtr CreateJobObjectW(IntPtr attributes, string name);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool SetInformationJobObject(IntPtr job, int infoClass, ref Native.JobExtendedLimit info, int length);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool GetProcessTimes(IntPtr process, out long creation, out long exit, out long kernel, out long user);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern bool MoveFileExW(string existing, string replacement, uint flags);

        [DllImport("kernel32.dll")]
        public static extern int GetCurrentProcessId();

        [DllImport("kernel32.dll")]
        public static extern IntPtr GetCurrentProcess();

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool CloseHandle(IntPtr handle);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool QueryInformationJobObject(IntPtr job, int infoClass, IntPtr info, int length, out int returned);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern IntPtr OpenProcess(uint access, bool inherit, int pid);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern bool QueryFullProcessImageNameW(IntPtr process, uint flags, StringBuilder name, ref int size);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool TerminateProcess(IntPtr process, uint exitCode);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool EnumWindows(EnumWindowsProc callback, IntPtr param);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern uint GetWindowThreadProcessId(IntPtr window, out int processId);

        [DllImport("user32.dll")]
        public static extern bool IsWindowVisible(IntPtr window);

        [DllImport("user32.dll")]
        public static extern IntPtr GetWindow(IntPtr window, uint command);

        [DllImport("user32.dll")]
        public static extern int GetWindowTextLengthW(IntPtr window);
    }

    private delegate bool EnumWindowsProc(IntPtr window, IntPtr param);

    private const int BasicProcessIdList = 3;
    private const uint GwOwner = 4;
    private const uint ProcessQueryLimited = 0x1000;
    private const uint ProcessTerminate = 0x0001;
    private const int MaxJobProcesses = 4096;
    private const int ErrorAlreadyExists = 183;
    /// <summary>Counts the runs of this ptyhost: every run gets a job name of its own (a name can be reused while the old job lingers).</summary>
    private static int runs;
    /// <summary>
    /// Servers that are meant to be shared by every session (started outside every job by the boot or sbx-db): one that
    /// was started inside a session ends with it, and the log says so by name.
    /// </summary>
    private static readonly HashSet<string> SharedServers = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
    {
        "postgres.exe", "pg_ctl.exe", "mysqld.exe", "mariadbd.exe", "redis-server.exe", "mongod.exe", "sccache.exe",
        "sbx-netproxy.exe",
    };

    private readonly string name;
    private readonly string id;
    private readonly string markerFile;
    private IntPtr handle;
    private Log log;

    private SessionJob(IntPtr handle, string name, string id, string markerFile)
    {
        this.handle = handle;
        this.name = name;
        this.id = id;
        this.markerFile = markerFile;
    }

    /// <summary>The job, or null when this is switched off or it cannot be made (logged; the process tree still works).</summary>
    public static SessionJob Create(Log log)
    {
        if (Environment.GetEnvironmentVariable("PTYHOST_END_PROCESSES") == "0")
        {
            return null;
        }
        string id = Environment.GetEnvironmentVariable("PTYHOST_SESSION_ID");
        if (string.IsNullOrEmpty(id) || !SafeId.IsMatch(id))
        {
            id = Guid.NewGuid().ToString("N").Substring(0, 12);
        }
        string test = Environment.GetEnvironmentVariable("PTYHOST_JOB_NAME");
        // One name per run (<session id>-<run number>): a restart (account switch) never lands in a job of the run
        // before that is still being torn down, and its marker (named the same) is never taken for the new run's.
        string run = id + "-" + Interlocked.Increment(ref runs);
        string prefix = !string.IsNullOrEmpty(test) && test.StartsWith(AgentJobTestPrefix, StringComparison.Ordinal)
            ? test + "-Session-"
            : JobPrefix;
        int created;
        IntPtr job = NewJob(prefix + run, out created);
        if (job == IntPtr.Zero && created == ErrorAlreadyExists)
        {
            run = id + "-" + Guid.NewGuid().ToString("N").Substring(0, 8);
            job = NewJob(prefix + run, out created);
        }
        string name = prefix + run;
        if (job == IntPtr.Zero)
        {
            Failed(log, "CreateJobObject", created);
            return null;
        }
        Native.JobExtendedLimit info = new Native.JobExtendedLimit();
        info.BasicLimitInformation.LimitFlags = LimitKillOnJobClose;
        if (!NativeMethods.SetInformationJobObject(job, ExtendedLimitInformation, ref info, Marshal.SizeOf(typeof(Native.JobExtendedLimit))))
        {
            Failed(log, "SetInformationJobObject", Marshal.GetLastWin32Error());
            NativeMethods.CloseHandle(job);
            return null;
        }
        string dir = Environment.GetEnvironmentVariable("PTYHOST_JOBS_DIR");
        if (string.IsNullOrEmpty(dir))
        {
            dir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData), "AgentSandboxDaemon", "jobs");
        }
        SessionJob made = new SessionJob(job, name, id, Path.Combine(dir, run + ".json"));
        made.log = log;
        return made;
    }

    /// <summary>A job that did not exist yet: zero (and the error; 183 = the name is taken) otherwise.</summary>
    private static IntPtr NewJob(string name, out int error)
    {
        IntPtr job = NativeMethods.CreateJobObjectW(IntPtr.Zero, name);
        error = Marshal.GetLastWin32Error();
        if (job != IntPtr.Zero && error == ErrorAlreadyExists)
        {
            // CreateJobObject hands back the job that already has this name: never use that one.
            NativeMethods.CloseHandle(job);
            return IntPtr.Zero;
        }
        return job;
    }

    private static void Failed(Log log, string step, int error)
    {
        log.Write("session job: " + step + " failed (" + error + "); what the program starts is ended by the process tree instead");
    }

    /// <summary>Puts the (suspended) program in the job; false (job closed) when that fails.</summary>
    public bool Assign(IntPtr process, Log log)
    {
        if (NativeMethods.AssignProcessToJobObject(handle, process))
        {
            return true;
        }
        Failed(log, "AssignProcessToJobObject", Marshal.GetLastWin32Error());
        NativeMethods.CloseHandle(handle);
        handle = IntPtr.Zero;
        return false;
    }

    private static long StartTime(IntPtr process)
    {
        long creation;
        long exit;
        long kernel;
        long user;
        return NativeMethods.GetProcessTimes(process, out creation, out exit, out kernel, out user) ? creation : 0;
    }

    /// <summary>
    /// Lists the job: {"job":..,"kind":"agent|shell","session":..,"owner":{"pid","start"},"root":{"pid","start"}}, start
    /// times as FILETIME strings. Written aside and moved over, like the process tree's record.
    /// </summary>
    public void WriteMarker(IntPtr program, int programId, Log log)
    {
        string kind = Environment.GetEnvironmentVariable("PTYHOST_SESSION_KIND") == "shell" ? "shell" : "agent";
        string json = "{\"job\":\"" + name.Replace("\\", "\\\\") + "\",\"kind\":\"" + kind + "\",\"session\":\"" + id + "\",\"owner\":{\"pid\":" +
            NativeMethods.GetCurrentProcessId() + ",\"start\":\"" + StartTime(NativeMethods.GetCurrentProcess()) +
            "\"},\"root\":{\"pid\":" + programId + ",\"start\":\"" + StartTime(program) + "\"}}";
        try
        {
            Directory.CreateDirectory(Path.GetDirectoryName(markerFile));
            string temp = markerFile + ".tmp";
            File.WriteAllText(temp, json);
            NativeMethods.MoveFileExW(temp, markerFile, MoveReplaceExisting | MoveWriteThrough);
        }
        catch (IOException e)
        {
            log.Write("session job: the marker could not be written (" + e.Message + ")");
        }
        catch (UnauthorizedAccessException e)
        {
            log.Write("session job: the marker could not be written (" + e.Message + ")");
        }
    }

    /// <summary>The processes in the job now (empty when it cannot be read).</summary>
    private List<int> Members(IntPtr job)
    {
        List<int> ids = new List<int>();
        int size = 8 + IntPtr.Size * MaxJobProcesses;
        IntPtr buffer = Marshal.AllocHGlobal(size);
        try
        {
            int returned;
            if (NativeMethods.QueryInformationJobObject(job, BasicProcessIdList, buffer, size, out returned))
            {
                int count = Marshal.ReadInt32(buffer, 4);
                for (int i = 0; i < count && i < MaxJobProcesses; i++)
                {
                    ids.Add((int)Marshal.ReadIntPtr(buffer, 8 + i * IntPtr.Size).ToInt64());
                }
            }
        }
        finally
        {
            Marshal.FreeHGlobal(buffer);
        }
        return ids;
    }

    /// <summary>The ones of `ids` that own a visible top-level window (an editor, a game: something the owner uses).</summary>
    public static List<int> WindowOwners(ICollection<int> ids)
    {
        List<int> owners = new List<int>();
        if (ids.Count == 0)
        {
            return owners;
        }
        NativeMethods.EnumWindows(delegate(IntPtr window, IntPtr param)
        {
            int pid;
            NativeMethods.GetWindowThreadProcessId(window, out pid);
            if (ids.Contains(pid) && !owners.Contains(pid) && NativeMethods.IsWindowVisible(window) &&
                NativeMethods.GetWindow(window, GwOwner) == IntPtr.Zero && NativeMethods.GetWindowTextLengthW(window) > 0)
            {
                owners.Add(pid);
            }
            return true;
        }, IntPtr.Zero);
        return owners;
    }

    public static string ImageName(int pid)
    {
        IntPtr process = NativeMethods.OpenProcess(ProcessQueryLimited, false, pid);
        if (process == IntPtr.Zero)
        {
            return "process " + pid;
        }
        try
        {
            StringBuilder name = new StringBuilder(520);
            int size = name.Capacity;
            return NativeMethods.QueryFullProcessImageNameW(process, 0, name, ref size) ? Path.GetFileName(name.ToString()) : "process " + pid;
        }
        finally
        {
            NativeMethods.CloseHandle(process);
        }
    }

    private void DeleteMarker()
    {
        try
        {
            File.Delete(markerFile);
        }
        catch (IOException)
        {
            // A stale marker is removed by whoever scans the folder (its job no longer exists).
        }
        catch (UnauthorizedAccessException)
        {
            // Same.
        }
    }

    private void Notice(string text)
    {
        if (log != null)
        {
            log.Write(text);
        }
        string file = Environment.GetEnvironmentVariable("PTYHOST_NOTICE_FILE");
        if (string.IsNullOrEmpty(file))
        {
            return;
        }
        try
        {
            File.WriteAllText(file, text, Encoding.UTF8);
        }
        catch (IOException)
        {
            // The log has the same line.
        }
        catch (UnauthorizedAccessException)
        {
            // Same.
        }
    }

    /// <summary>
    /// Ends the job at once: the marker goes, then everything in it ends (the kernel ends what is left when the handle
    /// closes). A program that owns a visible window (an editor the agent opened for the owner) is spared with its whole
    /// process tree (VS Code's renderer, extension host and language servers hold the unsaved work); nothing waits for
    /// it. False when already closed.
    /// </summary>
    public bool Close()
    {
        lock (this)
        {
            if (handle == IntPtr.Zero)
            {
                return false;
            }
            IntPtr job = handle;
            handle = IntPtr.Zero;
            List<int> members = Members(job);
            foreach (int pid in members)
            {
                string image = ImageName(pid);
                if (SharedServers.Contains(image))
                {
                    Notice("session job: ended " + image + " (pid " + pid + ") with the session; shared servers are started outside it (sbx-db, or at boot)");
                }
            }
            List<int> windowed = WindowOwners(members);
            DeleteMarker();
            if (windowed.Count > 0)
            {
                Notice("session job: " + ImageName(windowed[0]) + " (pid " + windowed[0] + ") has a window open; it and what it started keep running, the rest of the session ended");
                // No kill-on-close any more: end every member outside the window trees now, then let the handle go.
                Native.JobExtendedLimit info = new Native.JobExtendedLimit();
                NativeMethods.SetInformationJobObject(job, ExtendedLimitInformation, ref info, Marshal.SizeOf(typeof(Native.JobExtendedLimit)));
                HashSet<int> spared = ProcessTree.WithDescendants(windowed);
                foreach (int pid in members)
                {
                    if (!spared.Contains(pid))
                    {
                        IntPtr process = NativeMethods.OpenProcess(ProcessTerminate, false, pid);
                        if (process != IntPtr.Zero)
                        {
                            NativeMethods.TerminateProcess(process, 1);
                            NativeMethods.CloseHandle(process);
                        }
                    }
                }
            }
            NativeMethods.CloseHandle(job);
            return true;
        }
    }
}

/// <summary>
/// The pseudo console: the newer conpty.dll (+ OpenConsole.exe next to it) when PTYHOST_CONPTY names one, else the one
/// built into Windows. Windows 10/11 before 24H2 ship a ConPTY that re-renders the screen instead of passing the
/// program's output through, which garbles wide characters after a resize and loses mouse input and scrollback.
/// </summary>
static class Native
{
    private const uint ExtendedStartupInfoPresent = 0x00080000;
    private const uint CreateSuspended = 0x00000004;
    // The shared job of everything the agents start (the memory governor in the daemon opens it by this name).
    private const string AgentJobName = "Local\\AgentSandboxAgentsJob";
    private const int JobObjectExtendedLimitInformation = 9;
    private const uint JobObjectLimitJobMemory = 0x00000200;
    private const int ErrorAlreadyExists = 183;
    /// <summary>The backstop's headroom for "auto": this much of the commit limit, at least MinHeadroomMb.</summary>
    private const int HeadroomPercent = 3;
    private const long MinHeadroomMb = 1536;
    private const long BytesPerMb = 1024L * 1024L;
    private const int UseStdHandles = 0x00000100;
    private static readonly IntPtr PseudoConsoleAttribute = (IntPtr)0x00020016;

    [StructLayout(LayoutKind.Sequential)]
    public struct Coord
    {
        public short X;
        public short Y;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct StartupInfo
    {
        public int cb;
        public string lpReserved;
        public string lpDesktop;
        public string lpTitle;
        public int dwX;
        public int dwY;
        public int dwXSize;
        public int dwYSize;
        public int dwXCountChars;
        public int dwYCountChars;
        public int dwFillAttribute;
        public int dwFlags;
        public short wShowWindow;
        public short cbReserved2;
        public IntPtr lpReserved2;
        public IntPtr hStdInput;
        public IntPtr hStdOutput;
        public IntPtr hStdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct StartupInfoEx
    {
        public StartupInfo StartupInfo;
        public IntPtr lpAttributeList;
    }

    // JOBOBJECT_BASIC_LIMIT_INFORMATION, IO_COUNTERS and JOBOBJECT_EXTENDED_LIMIT_INFORMATION.
    [StructLayout(LayoutKind.Sequential)]
    public struct JobBasicLimit
    {
        public long PerProcessUserTimeLimit;
        public long PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize;
        public UIntPtr MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass;
        public uint SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct IoCounters
    {
        public ulong ReadOperationCount;
        public ulong WriteOperationCount;
        public ulong OtherOperationCount;
        public ulong ReadTransferCount;
        public ulong WriteTransferCount;
        public ulong OtherTransferCount;
    }

    // MEMORYSTATUSEX: ullTotalPageFile is the commit limit (RAM plus paging files).
    [StructLayout(LayoutKind.Sequential)]
    private struct MemoryStatus
    {
        public uint Length;
        public uint MemoryLoad;
        public ulong TotalPhys;
        public ulong AvailPhys;
        public ulong TotalPageFile;
        public ulong AvailPageFile;
        public ulong TotalVirtual;
        public ulong AvailVirtual;
        public ulong AvailExtendedVirtual;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct JobExtendedLimit
    {
        public JobBasicLimit BasicLimitInformation;
        public IoCounters IoInfo;
        public UIntPtr ProcessMemoryLimit;
        public UIntPtr JobMemoryLimit;
        public UIntPtr PeakProcessMemoryUsed;
        public UIntPtr PeakJobMemoryUsed;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ProcessInformation
    {
        public IntPtr hProcess;
        public IntPtr hThread;
        public int dwProcessId;
        public int dwThreadId;
    }

    [UnmanagedFunctionPointer(CallingConvention.Winapi)]
    private delegate int CreateFn(Coord size, SafeFileHandle hInput, SafeFileHandle hOutput, uint dwFlags, out IntPtr phPC);

    [UnmanagedFunctionPointer(CallingConvention.Winapi)]
    private delegate int ResizeFn(IntPtr hPC, Coord size);

    [UnmanagedFunctionPointer(CallingConvention.Winapi)]
    private delegate void CloseFn(IntPtr hPC);

    private static CreateFn create;
    private static ResizeFn resize;
    private static CloseFn close;

    /// <summary>"conpty.dll" or "windows": which pseudo console is in use (logged, and told to viewers).</summary>
    public static string ConsoleKind = "windows";

    private static class NativeMethods
    {
        [DllImport("kernel32.dll", EntryPoint = "CreatePseudoConsole")]
        public static extern int CreatePseudoConsole(Coord size, SafeFileHandle hInput, SafeFileHandle hOutput, uint dwFlags, out IntPtr phPC);

        [DllImport("kernel32.dll", EntryPoint = "ResizePseudoConsole")]
        public static extern int ResizePseudoConsole(IntPtr hPC, Coord size);

        [DllImport("kernel32.dll", EntryPoint = "ClosePseudoConsole")]
        public static extern void ClosePseudoConsole(IntPtr hPC);

        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        public static extern IntPtr LoadLibraryW(string path);

        [DllImport("kernel32.dll", CharSet = CharSet.Ansi, BestFitMapping = false, SetLastError = true)]
        public static extern IntPtr GetProcAddress(IntPtr module, string name);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool CreatePipe(out SafeFileHandle hReadPipe, out SafeFileHandle hWritePipe, IntPtr lpPipeAttributes, int nSize);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool InitializeProcThreadAttributeList(IntPtr lpAttributeList, int dwAttributeCount, int dwFlags, ref IntPtr lpSize);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool UpdateProcThreadAttribute(IntPtr lpAttributeList, uint dwFlags, IntPtr attribute, IntPtr lpValue, IntPtr cbSize, IntPtr lpPreviousValue, IntPtr lpReturnSize);

        [DllImport("kernel32.dll")]
        public static extern void DeleteProcThreadAttributeList(IntPtr lpAttributeList);

        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        public static extern bool CreateProcessW(string lpApplicationName, StringBuilder lpCommandLine, IntPtr lpProcessAttributes, IntPtr lpThreadAttributes, bool bInheritHandles, uint dwCreationFlags, IntPtr lpEnvironment, string lpCurrentDirectory, ref StartupInfoEx lpStartupInfo, out ProcessInformation lpProcessInformation);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern IntPtr CreateJobObjectW(IntPtr attributes, string name);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool GlobalMemoryStatusEx(ref MemoryStatus status);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool SetInformationJobObject(IntPtr job, int infoClass, ref JobExtendedLimit info, int length);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern uint ResumeThread(IntPtr thread);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool TerminateProcess(IntPtr hProcess, uint uExitCode);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool CloseHandle(IntPtr hObject);
    }

    static Native()
    {
        string dll = Environment.GetEnvironmentVariable("PTYHOST_CONPTY");
        if (string.IsNullOrEmpty(dll) || !File.Exists(dll) || !File.Exists(Path.Combine(Path.GetDirectoryName(dll), "OpenConsole.exe")))
        {
            return;
        }
        IntPtr module = NativeMethods.LoadLibraryW(dll);
        if (module == IntPtr.Zero)
        {
            return;
        }
        IntPtr c = NativeMethods.GetProcAddress(module, "ConptyCreatePseudoConsole");
        IntPtr r = NativeMethods.GetProcAddress(module, "ConptyResizePseudoConsole");
        IntPtr x = NativeMethods.GetProcAddress(module, "ConptyClosePseudoConsole");
        if (c == IntPtr.Zero || r == IntPtr.Zero || x == IntPtr.Zero)
        {
            return;
        }
        create = (CreateFn)Marshal.GetDelegateForFunctionPointer(c, typeof(CreateFn));
        resize = (ResizeFn)Marshal.GetDelegateForFunctionPointer(r, typeof(ResizeFn));
        close = (CloseFn)Marshal.GetDelegateForFunctionPointer(x, typeof(CloseFn));
        ConsoleKind = "conpty.dll";
    }

    public static Coord Size(short cols, short rows)
    {
        Coord size = new Coord();
        size.X = cols;
        size.Y = rows;
        return size;
    }

    public static void Check(bool ok, string what)
    {
        if (!ok)
        {
            throw new IOException(what + " failed: " + Marshal.GetLastWin32Error());
        }
    }

    public static bool CreatePipe(out SafeFileHandle read, out SafeFileHandle write)
    {
        return NativeMethods.CreatePipe(out read, out write, IntPtr.Zero, 0);
    }

    private static IntPtr agentJob;
    private static bool agentJobTried;

    /// <summary>
    /// The shared job of everything the agents start (the governor reads it to slow builds down). Its only limit is a
    /// last-resort backstop: the sandbox's commit limit minus a small headroom (PTYHOST_BACKSTOP_MB: "auto", a number
    /// of MB, or "none"). The job's committed memory is part of the whole sandbox's, so it can reach the backstop only
    /// when Windows inside the sandbox is about to refuse memory to everyone; then a build is refused instead of
    /// Windows' own processes. Only the ptyhost that creates the job sets it: one that joins it never changes it.
    /// ptyhost itself is never in it; the handle stays open for ptyhost's whole life.
    /// </summary>
    private static IntPtr AgentJob(Log log)
    {
        if (agentJobTried)
        {
            return agentJob;
        }
        agentJobTried = true;
        string setting = Environment.GetEnvironmentVariable("PTYHOST_BACKSTOP_MB");
        if (string.IsNullOrEmpty(setting))
        {
            return IntPtr.Zero;
        }
        // The self-test uses a job of its own (a name in the same family), never the agents' real one.
        string name = Environment.GetEnvironmentVariable("PTYHOST_JOB_NAME");
        if (string.IsNullOrEmpty(name) || !name.StartsWith(AgentJobName + "Test", StringComparison.Ordinal))
        {
            name = AgentJobName;
        }
        IntPtr job = NativeMethods.CreateJobObjectW(IntPtr.Zero, name);
        int error = Marshal.GetLastWin32Error();
        if (job == IntPtr.Zero)
        {
            log.Write("agent job: CreateJobObject failed (" + error + "); agents run outside it");
            return IntPtr.Zero;
        }
        agentJob = job;
        if (error == ErrorAlreadyExists)
        {
            log.Write("agent job: joined the existing one (its backstop stays as it was set)");
            return job;
        }
        if (setting == "none")
        {
            log.Write("agent job: no backstop (sandbox.agentMemoryHeadroomMb is none)");
            return job;
        }
        long commitMb;
        long limitMb = BackstopMb(setting, out commitMb);
        if (limitMb <= 0)
        {
            log.Write("agent job: the commit limit cannot be read; no backstop");
            return job;
        }
        JobExtendedLimit info = new JobExtendedLimit();
        info.BasicLimitInformation.LimitFlags = JobObjectLimitJobMemory;
        info.JobMemoryLimit = new UIntPtr((ulong)(limitMb * BytesPerMb));
        if (!NativeMethods.SetInformationJobObject(job, JobObjectExtendedLimitInformation, ref info, Marshal.SizeOf(typeof(JobExtendedLimit))))
        {
            log.Write("agent job: setting the backstop failed (" + Marshal.GetLastWin32Error() + "); no backstop");
            return job;
        }
        log.Write("agent job: last-resort backstop at " + limitMb + " MB committed (the sandbox's commit limit is " + commitMb + " MB)");
        return job;
    }

    /// <summary>The commit limit minus the headroom ("auto" or MB), at least half of it; 0 when it cannot be read.</summary>
    private static long BackstopMb(string setting, out long commitMb)
    {
        commitMb = 0;
        MemoryStatus status = new MemoryStatus();
        status.Length = (uint)Marshal.SizeOf(typeof(MemoryStatus));
        if (!NativeMethods.GlobalMemoryStatusEx(ref status))
        {
            return 0;
        }
        commitMb = (long)(status.TotalPageFile / (ulong)BytesPerMb);
        long headroom;
        if (setting == "auto" || !long.TryParse(setting, out headroom) || headroom < 0)
        {
            headroom = Math.Max(MinHeadroomMb, commitMb * HeadroomPercent / 100);
        }
        return Math.Max(commitMb / 2, commitMb - headroom);
    }

    /// <summary>Starts `commandLine` attached to the pseudo console. Null std handles: never leak our own stdio into the child.</summary>
    public static IntPtr Spawn(string commandLine, IntPtr pseudoConsole, Log log, out SessionJob session)
    {
        session = null;
        IntPtr job = AgentJob(log);
        IntPtr size = IntPtr.Zero;
        NativeMethods.InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref size);
        IntPtr attributes = Marshal.AllocHGlobal(size);
        try
        {
            Check(NativeMethods.InitializeProcThreadAttributeList(attributes, 1, 0, ref size), "InitializeProcThreadAttributeList");
            Check(NativeMethods.UpdateProcThreadAttribute(attributes, 0, PseudoConsoleAttribute, pseudoConsole, (IntPtr)IntPtr.Size, IntPtr.Zero, IntPtr.Zero), "UpdateProcThreadAttribute");
            StartupInfoEx info = new StartupInfoEx();
            info.StartupInfo.cb = Marshal.SizeOf(typeof(StartupInfoEx));
            info.StartupInfo.dwFlags = UseStdHandles;
            info.lpAttributeList = attributes;
            ProcessInformation pi;
            if (!NativeMethods.CreateProcessW(null, new StringBuilder(commandLine), IntPtr.Zero, IntPtr.Zero, false, ExtendedStartupInfoPresent | CreateSuspended, IntPtr.Zero, null, ref info, out pi))
            {
                throw new IOException("CreateProcess failed (" + Marshal.GetLastWin32Error() + "): " + commandLine);
            }
            // Suspended until it is in its jobs, so nothing it starts can be outside them. The agents' job first: a
            // process cannot join a parent job once it is in a child, and the session's job nests inside it.
            if (job != IntPtr.Zero && !NativeMethods.AssignProcessToJobObject(job, pi.hProcess))
            {
                log.Write("agent job: could not add the agent (" + Marshal.GetLastWin32Error() + "); it runs without the memory limit");
            }
            try
            {
                session = SessionJob.Create(log);
                if (session != null && !session.Assign(pi.hProcess, log))
                {
                    session = null;
                }
            }
            finally
            {
                NativeMethods.ResumeThread(pi.hThread);
            }
            if (session != null)
            {
                session.WriteMarker(pi.hProcess, pi.dwProcessId, log);
            }
            NativeMethods.CloseHandle(pi.hThread);
            return pi.hProcess;
        }
        finally
        {
            NativeMethods.DeleteProcThreadAttributeList(attributes);
            Marshal.FreeHGlobal(attributes);
        }
    }

    /// <summary>conpty.dll first; if it cannot start one (OpenConsole.exe blocked or broken), the built-in one for good.</summary>
    public static int CreatePseudoConsole(Coord size, SafeFileHandle hInput, SafeFileHandle hOutput, uint dwFlags, out IntPtr phPC)
    {
        if (create != null)
        {
            int hr = create(size, hInput, hOutput, dwFlags, out phPC);
            if (hr == 0)
            {
                return 0;
            }
            create = null;
            resize = null;
            close = null;
            ConsoleKind = "windows (conpty.dll failed: 0x" + hr.ToString("X8") + ")";
        }
        return NativeMethods.CreatePseudoConsole(size, hInput, hOutput, dwFlags, out phPC);
    }

    public static int ResizePseudoConsole(IntPtr hPC, Coord size)
    {
        return resize != null ? resize(hPC, size) : NativeMethods.ResizePseudoConsole(hPC, size);
    }

    public static void ClosePseudoConsole(IntPtr hPC)
    {
        if (close != null)
        {
            close(hPC);
        }
        else
        {
            NativeMethods.ClosePseudoConsole(hPC);
        }
    }

    public static uint WaitForSingleObject(IntPtr handle, uint milliseconds)
    {
        return NativeMethods.WaitForSingleObject(handle, milliseconds);
    }

    public static bool GetExitCodeProcess(IntPtr process, out uint exitCode)
    {
        return NativeMethods.GetExitCodeProcess(process, out exitCode);
    }

    public static bool TerminateProcess(IntPtr process, uint exitCode)
    {
        return NativeMethods.TerminateProcess(process, exitCode);
    }

    public static bool CloseHandle(IntPtr handle)
    {
        return NativeMethods.CloseHandle(handle);
    }
}
