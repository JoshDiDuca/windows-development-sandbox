// A stand-in for an editor an agent opened (live-terminal): a program with a real top-level window and one child
// process. JobRun must see the window as visible, titled and without an owner, but nobody at this desktop may notice it:
// it is off screen, fully transparent, never takes the focus and has no taskbar button.
// Usage: WindowProbe <child program>. It ends by itself after 2 minutes, in case the test could not end it. C# 5.
using System;
using System.Diagnostics;
using System.Drawing;
using System.Windows.Forms;

internal sealed class WindowProbe : Form
{
    private const int ToolWindow = 0x00000080; // WS_EX_TOOLWINDOW: no taskbar button, and no hidden owner window
    private const int NoActivate = 0x08000000; // WS_EX_NOACTIVATE
    private const int LifeMs = 120000;

    private readonly Timer life = new Timer();

    private WindowProbe()
    {
        Text = "window-probe";
        FormBorderStyle = FormBorderStyle.None;
        StartPosition = FormStartPosition.Manual;
        Location = new Point(-32000, -32000);
        Size = new Size(1, 1);
        Opacity = 0;
        life.Interval = LifeMs;
        life.Tick += delegate { Close(); };
        life.Start();
    }

    protected override bool ShowWithoutActivation
    {
        get { return true; }
    }

    protected override CreateParams CreateParams
    {
        get
        {
            CreateParams p = base.CreateParams;
            p.ExStyle |= ToolWindow | NoActivate;
            return p;
        }
    }

    private static void Main(string[] args)
    {
        ProcessStartInfo child = new ProcessStartInfo(args[0], "-n 600 127.0.0.1");
        child.CreateNoWindow = true;
        child.UseShellExecute = false;
        Process.Start(child);
        Application.Run(new WindowProbe());
    }
}
