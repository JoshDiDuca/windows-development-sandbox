// When a state that is looked at every second is worth a line: when it changes, and as a rare sign of life while it does
// not. A folder that hangs for hours is one fact, not thousands of lines. The PC's side has the same rule in pace.ts. C# 5.
sealed class Pace
{
    private const long OftenMs = 60 * 1000;
    private const long OftenForMs = 10 * OftenMs;
    private const long RareMs = 10 * 60 * 1000;

    private string state;
    private long since;
    private long told;

    /// <summary>Whether to write now. state: what matters of it, without numbers that only count up.</summary>
    public bool Due(string now, long clock)
    {
        if (now != state)
        {
            state = now;
            since = clock;
        }
        else if (clock - told < (clock - since < OftenForMs ? OftenMs : RareMs))
        {
            return false;
        }
        told = clock;
        return true;
    }

    /// <summary>It is over: the next one is new, also when it looks the same.</summary>
    public void Reset()
    {
        state = null;
    }
}
