// What this sandbox's recorder probes and offers, from session.json (read once, at start). C# 5.
using System;
using System.Collections;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Web.Script.Serialization;

static class RecorderSession
{
    private const string DataRoot = @"C:\AgentData";
    private const int MaxProjectFolders = 3;

    public static RecorderSetup Read(string sessionFile, string dataLogs)
    {
        RecorderSetup setup = new RecorderSetup();
        setup.LocalFolder = Path.Combine(Path.GetTempPath(), "agent-sandbox", "flight");
        setup.DataFolder = dataLogs;
        setup.ViewerFile = Path.Combine(setup.LocalFolder, "viewers.log");
        setup.BootOverFile = Path.Combine(setup.LocalFolder, "boot-over");
        Directory.CreateDirectory(setup.LocalFolder);
        setup.Beats.Add(Pair("local disk", Beat.File(setup.LocalFolder)));
        setup.Beats.Add(Pair("data folder", Beat.File(dataLogs)));
        try
        {
            IDictionary session = (IDictionary)new JavaScriptSerializer().DeserializeObject(File.ReadAllText(sessionFile));
            setup.LaunchId = (string)session["launchId"];
            setup.PublishFile = Path.Combine(DataRoot, "run", "recorder.json");
            setup.AddFirewallRule = true;
            if (!(bool)((IDictionary)session["attach"])["enabled"])
            {
                setup.OffReason = "attach is off (attach.enabled)";
            }
            else if (!(bool)session["networking"])
            {
                setup.OffReason = "networking is off (sandbox.networking)";
            }
            string workspace = (string)session["workspace"];
            IEnumerable<string> folders = ((IEnumerable)session["mappedFolders"]).Cast<IDictionary>()
                .Where(m => !(bool)m["readOnly"])
                .Select(m => (string)m["guest"])
                .Where(f => !Within(f, DataRoot))
                .OrderByDescending(f => Within(workspace, f))
                .Take(MaxProjectFolders);
            foreach (string folder in folders)
            {
                // In a repo the probe goes into .git, where it never shows as a change.
                string git = Path.Combine(folder, ".git");
                string name = "folder " + Path.GetFileName(folder.TrimEnd('\\'));
                setup.Beats.Add(Pair(name, Beat.File(Directory.Exists(git) ? git : folder)));
            }
        }
        catch (Exception e)
        {
            setup.OffReason = "session.json could not be read (" + e.Message + ")";
            setup.PublishFile = null;
        }
        setup.Beats.Add(Pair("new process", Beat.NewProcess()));
        setup.Beats.Add(Pair("Windows files", Beat.SystemFile()));
        return setup;
    }

    private static bool Within(string folder, string root)
    {
        return (folder.TrimEnd('\\') + "\\").StartsWith(root.TrimEnd('\\') + "\\", StringComparison.OrdinalIgnoreCase);
    }

    private static KeyValuePair<string, Action<Action<string>>> Pair(string name, Action<Action<string>> work)
    {
        return new KeyValuePair<string, Action<Action<string>>>(name, work);
    }
}
