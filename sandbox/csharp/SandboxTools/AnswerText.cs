// The PC's answer as JSON text that always fits: the PC reads 1 MB at most. Each list has room of its own, and what
// matters most is put in first, so a list that is too long loses its least important items and nothing else. C# 5.
using System.Collections.Generic;
using System.Linq;
using System.Text;
using System.Web.Script.Serialization;

static class AnswerText
{
    // Together with the head (a few KB: counts and at most 8 heartbeats) under the PC's 1 MB (flight-watch.ts).
    private const int LinesBytes = 256 * 1024;
    private const int ChangesBytes = 256 * 1024;
    private const int SnapshotBytes = 384 * 1024;

    /// <param name="lines">By number, most important first; the same for changes.</param>
    /// <param name="snapshot">Its number, or null when none is offered; its lines in order.</param>
    public static string Json(Dictionary<string, object> head, IEnumerable<KeyValuePair<long, object>> lines, IEnumerable<KeyValuePair<long, object>> changes, int? snapshot, IEnumerable<string> snapshotLines)
    {
        JavaScriptSerializer json = new JavaScriptSerializer();
        StringBuilder text = new StringBuilder(json.Serialize(head));
        text.Length--;
        text.Append(",\"lines\":").Append(Fit(json, lines, LinesBytes));
        text.Append(",\"changes\":").Append(Fit(json, changes, ChangesBytes));
        if (snapshot != null)
        {
            // The PC goes on where it left off, by position: only the end may be missing.
            IEnumerable<KeyValuePair<long, object>> numbered = snapshotLines.Select((line, i) => new KeyValuePair<long, object>(i, line));
            text.Append(",\"snapshot\":{\"n\":").Append(snapshot.Value).Append(",\"lines\":").Append(Fit(json, numbered, SnapshotBytes)).Append('}');
        }
        return text.Append('}').ToString();
    }

    /// <summary>The first items that fit in this many bytes, as an array in the order of their numbers.</summary>
    private static string Fit(JavaScriptSerializer json, IEnumerable<KeyValuePair<long, object>> items, int room)
    {
        List<KeyValuePair<long, string>> kept = new List<KeyValuePair<long, string>>();
        int used = 2;
        foreach (KeyValuePair<long, object> item in items)
        {
            string one = json.Serialize(item.Value);
            used += Encoding.UTF8.GetByteCount(one) + 1;
            if (used > room)
            {
                break;
            }
            kept.Add(new KeyValuePair<long, string>(item.Key, one));
        }
        return "[" + string.Join(",", kept.OrderBy(k => k.Key).Select(k => k.Value)) + "]";
    }
}
