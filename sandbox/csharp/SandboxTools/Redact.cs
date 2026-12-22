// Blanks credentials in a command line before the recorder keeps it. The same rules as the audit log's
// src/host/audit/redact.ts and src/host/profile/secret-patterns.ts (the flight-recorder suite compares them). C# 5.
using System.Text.RegularExpressions;

static class Redact
{
    private const string Hidden = "***";
    private const int MaxInput = 2048;

    private static readonly Regex[] Values =
    {
        Value(@"\b(AKIA|ASIA|AGPA|AIDA|AROA)[0-9A-Z]{16}\b"),
        Value(@"\bgh[pousr]_[A-Za-z0-9]{30,}"),
        Value(@"\bgithub_pat_[A-Za-z0-9_]{40,}"),
        Value(@"\bglpat-[A-Za-z0-9_-]{20,}"),
        Value(@"\bxox[abposr]-[A-Za-z0-9-]{10,}"),
        Value(@"\bsk-(ant-|proj-|live_|test_)?[A-Za-z0-9_-]{20,}"),
        Value(@"\b[rs]k_live_[A-Za-z0-9]{20,}"),
        Value(@"\bAIza[0-9A-Za-z_-]{35}\b"),
        Value(@"\bya29\.[0-9A-Za-z_-]{20,}"),
        Value(@"\bnpm_[A-Za-z0-9]{36}\b"),
        Value(@"\bhf_[A-Za-z0-9]{30,}"),
        Value(@"-----BEGIN [A-Z ]*PRIVATE KEY-----"),
        AnyCase(@"AccountKey=[A-Za-z0-9+/=]{20,}"),
        AnyCase(@"SharedAccessSignature=|[?&]sig=[A-Za-z0-9%+/=]{20,}"),
        AnyCase(@"\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:[^\s@/]+@"),
        AnyCase(@"\bBearer\s+\S{16,}"),
        AnyCase(@"\bBasic\s+[A-Za-z0-9+/=]{12,}"),
        AnyCase(@"[?&](api[_-]?key|apikey|access[_-]?token|token|key|secret|password|sig|signature|auth)=[^&\s]{8,}"),
        Value(@"\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}"),
    };

    private static readonly Regex Named = new Regex(
        "(?<=^|[\\s\"'`;&|(])(?<dashes>\\$env:)?(?<flag>--?|/)?(?<name>[A-Za-z][\\w.-]{1,63})(?<sep>\\s*[=:]\\s*|\\s+)(?=(?<value>\"[^\"]*\"|'[^']*'|[^\\s\"'`;&|)]+))");

    private static readonly Regex Headers = new Regex(
        "\\b(authorization|proxy-authorization|x-api-key|api-key|x-auth-token|cookie|private-token)(\\s*:\\s*)[^\"'\\r\\n]+",
        RegexOptions.IgnoreCase);

    private static readonly Regex Short = new Regex("(\\s-p)(?!\\s)([^\\s\"'`]+)|(\\s(?:-u|--user)(?:\\s+|=)?)([^\\s:\"'`]+):([^\\s\"'`]+)");

    private static readonly Regex UrlUser = new Regex("\\b([a-z][a-z0-9+.-]*://)[^\\s/@:\"'`]{8,}@", RegexOptions.IgnoreCase);

    private static readonly Regex[] After =
    {
        new Regex("(ConvertTo-SecureString\\s+(?:-String\\s+)?)(\"[^\"]*\"|'[^']*'|[^\\s\"'`)]+)", RegexOptions.IgnoreCase),
        new Regex("(\\blogin\\b[^&|;\\r\\n]{0,200}?\\s-p\\s+|\\bsshpass\\s+-p\\s+)(\"[^\"]*\"|'[^']*'|[^\\s\"'`]+)", RegexOptions.IgnoreCase),
    };

    private static readonly Regex SecretWords = new Regex(
        "(^|_)(PROD|PRODUCTION|LIVE|SECRETS?|TOKENS?|PASSWORDS?|PASSWD|PWD|PASS|API_?KEYS?|ACCESS_?KEYS?|PRIVATE_?KEYS?|SIGNING_?KEYS?|CREDENTIALS?|CREDS|AUTH|AUTHORIZATION|BEARER|COOKIES?|SESSION_?KEYS?|CONN(ECTION)?_?STR(ING)?|DSN|WEBHOOK(_URL)?|CLIENT_?SECRET|SAS|SALT|PAT)(_|$)");

    private static readonly Regex Anywhere = new Regex("PASSW(OR)?D|TOKEN|SECRET|APIKEY|API_KEY|ACCESS_?KEY|PRIVATE_?KEY|CREDENTIAL");

    private static Regex Value(string pattern)
    {
        return new Regex("(?:" + pattern + ")[^\\s\"'`]*");
    }

    private static Regex AnyCase(string pattern)
    {
        return new Regex("(?:" + pattern + ")[^\\s\"'`]*", RegexOptions.IgnoreCase);
    }

    public static string CommandLine(string text)
    {
        string result = text.Length > MaxInput ? text.Substring(0, MaxInput) : text;
        foreach (Regex value in Values)
        {
            result = value.Replace(result, Hidden);
        }
        result = Headers.Replace(result, "$1$2" + Hidden);
        result = UrlUser.Replace(result, "$1" + Hidden + "@");
        foreach (Regex r in After)
        {
            result = r.Replace(result, "$1" + Hidden);
        }
        result = BlankNamed(result);
        return Short.Replace(result, m => m.Groups[1].Success
            ? m.Groups[1].Value + Hidden
            : m.Groups[3].Value + m.Groups[4].Value + ":" + Hidden);
    }

    private static bool SecretName(string name)
    {
        string upper = Regex.Replace(name, "([a-z0-9])([A-Z])", "$1_$2").ToUpperInvariant().Replace('-', '_').Replace('.', '_');
        return SecretWords.IsMatch(upper) || Anywhere.IsMatch(upper);
    }

    /// <summary>The value after a flag or variable whose name says it holds a secret.</summary>
    private static string BlankNamed(string text)
    {
        System.Text.StringBuilder result = new System.Text.StringBuilder();
        int from = 0;
        foreach (Match m in Named.Matches(text))
        {
            Group value = m.Groups["value"];
            bool marked = m.Groups["flag"].Success || m.Groups["sep"].Value.Trim().Length > 0;
            if (!marked || !SecretName(m.Groups["name"].Value) || value.Value == Hidden || value.Value.StartsWith("-") || value.Index < from)
            {
                continue;
            }
            result.Append(text, from, value.Index - from).Append(Hidden);
            from = value.Index + value.Length;
        }
        return result.Append(text, from, text.Length - from).ToString();
    }
}
