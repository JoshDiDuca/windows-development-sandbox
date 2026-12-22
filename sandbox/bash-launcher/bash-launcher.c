// bash.exe / sh.exe in front of Git Bash: Git Bash never gets a long command line.
//
// Why: a bash started by a Windows program with about 26,600 characters hangs as soon as it starts a child (MSYS
// starts every fork with the whole command line again), and in the sandbox every mapped folder then stops. A native
// program takes such a line without trouble, so this one takes it.
//
// Short lines (up to `border`): the target is started with the caller's own line, untouched.
// Long lines: the arguments go into a file and bash gets `@"<file>"`, which the MSYS runtime replaces with the file's
// text while it builds argv (dcrt0.cc, insert_file). GetCommandLineW() stays short, for bash and all its forks, and the
// same parser reads the same characters, so bash still runs a real `bash -c <text> <args>`.
// One case needs more: the runtime passes a word with quotes through glob(), which cuts it at 8,192 characters. A line
// with such a word is parsed here by the runtime's rules and written again in the quoting it reads with MSYS=noglob.
//
// The file: on the sandbox's own disk, only this user may open it, and Windows deletes it when this program's handle
// closes, however this program ends.
//
// Settings are read from <this exe without .exe>.launch, UTF-8, one per line: the target, the folder for the files, the
// border, the longest word in bytes that glob() may get, and `wrapper` (the target is Git's own launcher, bin\bash.exe)
// or the folder on PATH this program was put in (the target is bash itself).
//
// No C runtime (starts in the time of a bare process). Built by scripts/build-bash-launcher.mjs.
#define WIN32_LEAN_AND_MEAN
#define UNICODE
#include <windows.h>

#ifndef SOURCE_HASH
#define SOURCE_HASH "unknown"
#endif
// The self-test compares it with this file, so a shipped program is never older than its source.
__attribute__((used)) static const char source_hash[] = "bash-launcher source " SOURCE_HASH;

#define NOT_RUN 126

typedef struct {
    WCHAR *text;
    size_t length;
} Slice;

typedef struct {
    WCHAR *target;
    WCHAR *folder;
    size_t border;
    size_t word_limit;
    BOOL wrapper;
    WCHAR *path_folder;
} Settings;

// ---- What the C runtime would have given ----

void *memset(void *to, int value, size_t count)
{
    volatile unsigned char *p = to;
    while (count--) *p++ = (unsigned char)value;
    return to;
}

void *memcpy(void *to, const void *from, size_t count)
{
    volatile unsigned char *p = to;
    const unsigned char *q = from;
    while (count--) *p++ = *q++;
    return to;
}

static size_t length_of(const WCHAR *s)
{
    size_t n = 0;
    while (s[n]) n++;
    return n;
}

static WCHAR *append(WCHAR *to, const WCHAR *text, size_t count)
{
    memcpy(to, text, count * sizeof(WCHAR));
    to[count] = 0;
    return to + count;
}

static WCHAR *append_text(WCHAR *to, const WCHAR *text)
{
    return append(to, text, length_of(text));
}

static WCHAR *append_number(WCHAR *to, ULONGLONG value)
{
    WCHAR digits[24];
    int i = 24;
    do digits[--i] = (WCHAR)(L'0' + value % 10);
    while (value /= 10);
    return append(to, digits + i, 24 - i);
}

static BOOL starts_with(const WCHAR *s, const WCHAR *prefix)
{
    while (*prefix)
        if (*s++ != *prefix++) return FALSE;
    return TRUE;
}

static BOOL equal(const WCHAR *a, const WCHAR *b)
{
    return starts_with(a, b) && !a[length_of(b)];
}

/** Ends without running anything: the long line is never the fallback. */
static __attribute__((noreturn)) void fail(const WCHAR *step)
{
    DWORD error = GetLastError(), written;
    WCHAR text[600], *end = append_text(text, L"bash: the command was not run: ");
    char bytes[1800];
    end = append_text(end, step);
    end = append_text(end, L" (Windows error ");
    end = append_number(end, error);
    append_text(end, L")\n");
    int count = WideCharToMultiByte(CP_UTF8, 0, text, -1, bytes, sizeof bytes, NULL, NULL);
    WriteFile(GetStdHandle(STD_ERROR_HANDLE), bytes, count > 0 ? count - 1 : 0, &written, NULL);
    ExitProcess(NOT_RUN);
}

static void *allocate(size_t bytes)
{
    void *p = HeapAlloc(GetProcessHeap(), HEAP_ZERO_MEMORY, bytes);
    if (!p) fail(L"no memory");
    return p;
}

// ---- The runtime's parser (msys2-runtime 5a1665c8, winsup/cygwin/dcrt0.cc) ----

static BOOL is_separator(WCHAR c)
{
    return c == L' ' || c == L'\t' || c == L'\n' || c == L'\r';
}

static BOOL is_quote(WCHAR c)
{
    return c == L'"' || c == L'\'';
}

/** quoted(): from an opening quote to behind its closing one. Turns "" inside double quotes into \". */
static WCHAR *skip_quoted(WCHAR *cmd, BOOL *closed)
{
    WCHAR quote = *cmd;
    while (*cmd && *++cmd) {
        while (*cmd && *cmd != quote && !(quote == L'"' && *cmd == L'\\')) cmd++;
        if (!*cmd) break;
        if (*cmd == L'\\') {
            cmd++;
        } else if (quote == L'"' && cmd[1] == L'"') {
            *cmd++ = L'\\';
        } else {
            return cmd + 1;
        }
    }
    *closed = FALSE;
    return cmd;
}

/** The next word of a command line, as build_argv() cuts it; FALSE at the end. `closed` turns FALSE for an open quote. */
static BOOL next_word(WCHAR **cmd, Slice *word, BOOL *closed)
{
    WCHAR *p = *cmd;
    while (is_separator(*p)) p++;
    if (!*p) return FALSE;
    word->text = p;
    while (*p && !is_separator(*p)) p = is_quote(*p) ? skip_quoted(p, closed) : p + 1;
    word->length = p - word->text;
    *cmd = p;
    return TRUE;
}

static BOOL is_letter(WCHAR c)
{
    return (c >= L'a' && c <= L'z') || (c >= L'A' && c <= L'Z');
}

static BOOL is_dos_path(const WCHAR *s)
{
    if (is_letter(s[0]) && s[1] == L':') return TRUE;
    if (s[0] != L'\\' || s[1] != L'\\' || !is_letter(s[2])) return FALSE;
    for (s += 3; *s; s++)
        if (*s == L'\\') return TRUE;
    return FALSE;
}

/** globify() without the wildcards: the argument a word stands for. `s` ends with a zero; the result is no longer. */
static WCHAR *unquote(const WCHAR *s)
{
    WCHAR *out = allocate((length_of(s) + 1) * sizeof(WCHAR)), *p = out;
    BOOL special = *s == L'~';
    for (const WCHAR *q = s; *q && !special; q++)
        special = is_quote(*q) || *q == L'?' || *q == L'*' || *q == L'[' || *q == L'(' || *q == L')' || *q == L'{' ||
                  *q == L'}';
    if (!special) {
        append_text(out, s);
        return out;
    }
    BOOL dos = is_dos_path(s) || (is_quote(*s) && s[1] && s[2] && is_dos_path(s + 1));
    for (; *s; s++) {
        if (!is_quote(*s)) {
            // glob() takes a backslash outside quotes as "the next character as it is", but not in a DOS path.
            if (*s == L'\\' && !dos && s[1] && !is_quote(s[1])) s++;
            *p++ = *s;
            continue;
        }
        WCHAR quote = *s;
        while (*++s && *s != quote) {
            if (*s == L'\\' && (s[1] == quote || s[1] == L'\\')) s++;
            *p++ = *s;
        }
        if (!*s) break;
    }
    return out;
}

/** With noglob the runtime takes "..." and '...' literally, so any text is a row of the two. */
static WCHAR *quote_literally(WCHAR *to, const WCHAR *s)
{
    if (!*s) return append_text(to, L"\"\"");
    while (*s) {
        const WCHAR *end = s;
        BOOL single = *s == L'"';
        WCHAR quote = single ? L'\'' : L'"';
        while (*end && *end != quote) end++;
        *to++ = quote;
        to = append(to, s, end - s);
        *to++ = quote;
        s = end;
    }
    *to = 0;
    return to;
}

/** The bytes the runtime makes of the command line: UTF-8, a lone surrogate as three bytes. */
static size_t to_bytes(const WCHAR *s, size_t count, char *out)
{
    size_t n = 0;
#define PUT(b) (out ? (void)(out[n] = (char)(b)) : (void)0, n++)
    for (size_t i = 0; i < count; i++) {
        unsigned c = s[i];
        if (c >= 0xd800 && c <= 0xdbff && i + 1 < count && s[i + 1] >= 0xdc00 && s[i + 1] <= 0xdfff) {
            c = 0x10000 + ((c & 0x3ff) << 10) + (s[++i] & 0x3ff);
            PUT(0xf0 | c >> 18);
            PUT(0x80 | (c >> 12 & 0x3f));
            PUT(0x80 | (c >> 6 & 0x3f));
            PUT(0x80 | (c & 0x3f));
        } else if (c >= 0x800) {
            PUT(0xe0 | c >> 12);
            PUT(0x80 | (c >> 6 & 0x3f));
            PUT(0x80 | (c & 0x3f));
        } else if (c >= 0x80) {
            PUT(0xc0 | c >> 6);
            PUT(0x80 | (c & 0x3f));
        } else {
            PUT(c);
        }
    }
#undef PUT
    return n;
}

// ---- Bash's options, only to find the text behind -c ----

/** Bash also takes its long options with one dash; these are the ones whose letters would read as others. */
static BOOL is_long_option(const WCHAR *name)
{
    static const WCHAR *const names[] = {L"debug",       L"debugger", L"dump-po-strings", L"dump-strings", L"help",
                                         L"login",       L"noediting", L"noprofile",      L"norc",         L"posix",
                                         L"pretty-print", L"protected", L"restricted",    L"verbose",      L"version",
                                         L"wordexp"};
    for (size_t i = 0; i < sizeof names / sizeof *names; i++)
        if (equal(name, names[i])) return TRUE;
    return FALSE;
}

/** The index of the text in `bash [options] -c <text>`, or `count` when there is none. */
static size_t command_text(WCHAR **args, size_t count)
{
    BOOL command = FALSE;
    size_t i = 0;
    while (i < count && (args[i][0] == L'-' || args[i][0] == L'+')) {
        const WCHAR *arg = args[i++];
        if (arg[0] == L'-') {
            const WCHAR *name = arg + (arg[1] == L'-' ? 2 : 1);
            if (!*name) break; // "-" or "--"
            if (equal(name, L"rcfile") || equal(name, L"init-file")) {
                i++;
                continue;
            }
            if (arg[1] == L'-' || is_long_option(name)) continue;
        }
        for (const WCHAR *c = arg + 1; *c; c++) {
            if (*c == L'c') command = TRUE;
            if (*c == L'o' || *c == L'O') i++;
        }
    }
    return command && i < count ? i : count;
}

// ---- The long route ----

/** Adds `noglob` to MSYS. Returns the commands that take it away again, for the start of the text (on its line). */
static const WCHAR *add_noglob(void)
{
    SetLastError(ERROR_SUCCESS);
    DWORD size = GetEnvironmentVariableW(L"MSYS", NULL, 0);
    BOOL was_set = GetLastError() != ERROR_ENVVAR_NOT_FOUND;
    WCHAR *value = allocate((size + 10) * sizeof(WCHAR)), *end = value;
    if (size) end += GetEnvironmentVariableW(L"MSYS", value, size);
    if (end != value) *end++ = L' ';
    append_text(end, L"noglob");
    if (!SetEnvironmentVariableW(L"MSYS", value)) fail(L"the MSYS variable could not be set");
    return was_set ? L"MSYS=${MSYS%noglob};MSYS=${MSYS% };" : L"unset MSYS;";
}

/** The arguments again, quoted so that no word goes through glob(). */
static WCHAR *without_glob(WCHAR *arguments)
{
    size_t size = length_of(arguments), count = 0;
    WCHAR **args = allocate((size / 2 + 2) * sizeof(WCHAR *));
    BOOL *raw = allocate((size / 2 + 2) * sizeof(BOOL));
    WCHAR *rest = arguments;
    Slice word;
    BOOL closed = TRUE;
    while (next_word(&rest, &word, &closed)) {
        WCHAR *copy = allocate((word.length + 1) * sizeof(WCHAR));
        append(copy, word.text, word.length);
        // An @word stays as it is: it names a file of arguments, which the runtime reads in this mode too.
        raw[count] = *copy == L'@';
        args[count] = raw[count] ? copy : unquote(copy);
        count++;
    }
    size_t text = command_text(args, count);
    const WCHAR *restore = add_noglob();
    // At worst every character gets its own pair of quotes.
    WCHAR *out = allocate((size * 3 + count * 3 + 400) * sizeof(WCHAR)), *end = out;
    for (size_t i = 0; i < count; i++) {
        if (i == text) end = quote_literally(end, restore);
        if (raw[i]) end = append_text(end, args[i]);
        else if (i != text || *args[i]) end = quote_literally(end, args[i]);
        *end++ = L' ';
    }
    *end = 0;
    return out;
}

/** Security for a file that only the user of this process may open. */
static SECURITY_ATTRIBUTES *only_this_user(void)
{
    // In kernelbase.dll, which every process has: advapi32.dll would have to be loaded for them.
    HMODULE base = GetModuleHandleW(L"kernelbase.dll");
#define FROM_BASE(name) __typeof__(&name) p##name = (__typeof__(&name))(void *)GetProcAddress(base, #name)
    FROM_BASE(OpenProcessToken);
    FROM_BASE(GetTokenInformation);
    FROM_BASE(GetLengthSid);
    FROM_BASE(InitializeAcl);
    FROM_BASE(AddAccessAllowedAce);
    FROM_BASE(InitializeSecurityDescriptor);
    FROM_BASE(SetSecurityDescriptorDacl);
    FROM_BASE(SetSecurityDescriptorControl);
#undef FROM_BASE
    HANDLE token;
    DWORD size = 0;
    if (!pOpenProcessToken || !pGetTokenInformation || !pGetLengthSid || !pInitializeAcl || !pAddAccessAllowedAce ||
        !pInitializeSecurityDescriptor || !pSetSecurityDescriptorDacl || !pSetSecurityDescriptorControl)
        fail(L"Windows' security functions were not found");
    if (!pOpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token)) fail(L"this user could not be read");
    pGetTokenInformation(token, TokenUser, NULL, 0, &size);
    TOKEN_USER *user = allocate(size + 1);
    if (!pGetTokenInformation(token, TokenUser, user, size, &size)) fail(L"this user could not be read");
    CloseHandle(token);
    DWORD acl_size = sizeof(ACL) + sizeof(ACCESS_ALLOWED_ACE) + pGetLengthSid(user->User.Sid);
    ACL *acl = allocate(acl_size);
    SECURITY_DESCRIPTOR *descriptor = allocate(sizeof *descriptor);
    SECURITY_ATTRIBUTES *attributes = allocate(sizeof *attributes);
    if (!pInitializeAcl(acl, acl_size, ACL_REVISION) ||
        !pAddAccessAllowedAce(acl, ACL_REVISION, FILE_ALL_ACCESS, user->User.Sid) ||
        !pInitializeSecurityDescriptor(descriptor, SECURITY_DESCRIPTOR_REVISION) ||
        !pSetSecurityDescriptorDacl(descriptor, TRUE, acl, FALSE) ||
        !pSetSecurityDescriptorControl(descriptor, SE_DACL_PROTECTED, SE_DACL_PROTECTED))
        fail(L"the rights of the command's file could not be made");
    attributes->nLength = sizeof *attributes;
    attributes->lpSecurityDescriptor = descriptor;
    return attributes;
}

/** Writes the arguments to a new file and returns its path. The open handle is kept on purpose: it deletes the file. */
static WCHAR *write_arguments(const Settings *settings, const WCHAR *arguments)
{
    size_t count = length_of(arguments), size = to_bytes(arguments, count, NULL);
    char *bytes = allocate(size + 1);
    WCHAR *path = allocate((length_of(settings->folder) + 64) * sizeof(WCHAR)), *end;
    LARGE_INTEGER ticks;
    DWORD written;
    to_bytes(arguments, count, bytes);
    QueryPerformanceCounter(&ticks);
    end = append_text(append_text(path, settings->folder), L"\\");
    end = append_text(append_number(end, GetCurrentProcessId()), L"-");
    append_text(append_number(end, ticks.QuadPart), L".args");
    HANDLE file = CreateFileW(path, GENERIC_WRITE | DELETE, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                              only_this_user(), CREATE_NEW, FILE_ATTRIBUTE_TEMPORARY | FILE_FLAG_DELETE_ON_CLOSE, NULL);
    if (file == INVALID_HANDLE_VALUE) fail(L"it is long, and the file that hands it to Git Bash could not be made");
    if (!WriteFile(file, bytes, (DWORD)size, &written, NULL) || written != size)
        fail(L"it is long, and the file that hands it to Git Bash could not be written");
    return path;
}

/** Options for Git's launcher itself (git-wrapper.c, configure_via_resource), which must stay on the line. */
static BOOL is_wrapper_option(const WCHAR *word)
{
    static const WCHAR *const names[] = {L"--no-cd",           L"--cd-to-home",
                                         L"--cd=",             L"--minimal-search-path",
                                         L"--no-minimal-search-path", L"--needs-console",
                                         L"--no-needs-console", L"--hide",
                                         L"--no-hide",         L"--append-quote",
                                         L"--no-append-quote", L"--command=",
                                         L"--app-id="};
    if (*word == L'"') word++;
    for (size_t i = 0; i < sizeof names / sizeof *names; i++)
        if (starts_with(word, names[i])) return TRUE;
    return FALSE;
}

/** The short line that stands for a long one. `arguments` is where the line's arguments start. */
static WCHAR *shorten(const Settings *settings, const WCHAR *line, const WCHAR *arguments)
{
    size_t size = length_of(arguments), kept = arguments - line;
    // The parser marks "" in place, so it reads copies: the file gets the caller's characters.
    WCHAR *copy = allocate((size + 1) * sizeof(WCHAR)), *rest = copy;
    Slice word;
    BOOL options = settings->wrapper, glob = TRUE, closed = TRUE;
    append_text(copy, arguments);
    while (next_word(&rest, &word, &closed)) {
        options = options && is_wrapper_option(word.text);
        if (options)
            kept = (arguments - line) + (rest - copy);
        else if (to_bytes(word.text, word.length, NULL) > settings->word_limit)
            glob = FALSE;
    }
    // The runtime puts a space behind the file's text, which an open quote would take in.
    if (!closed) glob = FALSE;
    if (kept > settings->border) fail(L"the program's name and the options for Git's launcher are too long");
    WCHAR *moved = allocate((length_of(line + kept) + 1) * sizeof(WCHAR));
    append_text(moved, line + kept);
    WCHAR *path = write_arguments(settings, glob ? moved : without_glob(moved));
    WCHAR *out = allocate((kept + length_of(path) + 8) * sizeof(WCHAR));
    WCHAR *end = append_text(append(out, line, kept), L" @\"");
    append_text(append_text(end, path), L"\"");
    return out;
}

// ---- Start ----

/** Where the arguments start: behind the program's name, as Windows and Git's launcher read it. */
static const WCHAR *behind_program(const WCHAR *line)
{
    BOOL quoted = FALSE;
    while (*line && (quoted || !is_separator(*line)))
        if (*line++ == L'"') quoted = !quoted;
    return line;
}

static size_t number(const WCHAR *s)
{
    size_t value = 0;
    while (*s >= L'0' && *s <= L'9') value = value * 10 + (*s++ - L'0');
    return value;
}

static void read_settings(Settings *settings)
{
    WCHAR *path = allocate(32768 * sizeof(WCHAR)), *text = allocate(8192 * sizeof(WCHAR)), *lines[5];
    char *bytes = allocate(8192);
    DWORD size = GetModuleFileNameW(NULL, path, 32700), read = 0;
    append_text(path + size - 4, L".launch");
    HANDLE file = CreateFileW(path, GENERIC_READ, FILE_SHARE_READ, NULL, OPEN_EXISTING, 0, NULL);
    if (file == INVALID_HANDLE_VALUE || !ReadFile(file, bytes, 8191, &read, NULL))
        fail(L"the settings beside this bash.exe could not be read");
    CloseHandle(file);
    MultiByteToWideChar(CP_UTF8, 0, bytes, read, text, 8191);
    for (int i = 0; i < 5; i++) {
        lines[i] = text;
        while (*text && *text != L'\n') text++;
        if (*text) *text++ = 0;
    }
    settings->target = lines[0];
    settings->folder = lines[1];
    settings->border = number(lines[2]);
    settings->word_limit = number(lines[3]);
    settings->wrapper = equal(lines[4], L"wrapper");
    settings->path_folder = lines[4];
    if (!*lines[4] || !settings->border || !settings->word_limit) {
        SetLastError(ERROR_INVALID_DATA);
        fail(L"the settings beside this bash.exe are not complete");
    }
}

/**
 * Takes this program's folder out of the PATH that bash gets: there `bash` and `sh` must be the MSYS ones, as they are
 * without this program (MSYS programs convert paths in the arguments of a native one).
 */
static void leave_path(const WCHAR *folder)
{
    DWORD size = GetEnvironmentVariableW(L"PATH", NULL, 0);
    if (!size) return;
    WCHAR *path = allocate(size * sizeof(WCHAR)), *out = allocate(size * sizeof(WCHAR)), *end = out;
    int count = (int)length_of(folder);
    BOOL found = FALSE;
    GetEnvironmentVariableW(L"PATH", path, size);
    for (WCHAR *entry = path, *next; entry; entry = next) {
        WCHAR *stop = entry;
        while (*stop && *stop != L';') stop++;
        next = *stop ? stop + 1 : NULL;
        if (CompareStringOrdinal(entry, (int)(stop - entry), folder, count, TRUE) == CSTR_EQUAL) {
            found = TRUE;
            continue;
        }
        end = append(end, entry, (next ? next : stop) - entry);
    }
    if (found) SetEnvironmentVariableW(L"PATH", out);
}

/**
 * A caller that ends the program it started must end bash, not only this stand-in. The job holds bash alone (its
 * children leave it silently, as they outlive a killed bash today) and ends it when this program's handle closes.
 */
static HANDLE tie(HANDLE process)
{
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits;
    HANDLE job = CreateJobObjectW(NULL, NULL);
    memset(&limits, 0, sizeof limits);
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK;
    if (!job || !SetInformationJobObject(job, JobObjectExtendedLimitInformation, &limits, sizeof limits) ||
        !AssignProcessToJobObject(job, process))
        return NULL; // bash runs all the same
    return job;
}

/** The line with the target as the program's name when the caller named this program by a path ($0 and $BASH show it). */
static WCHAR *name_target(const Settings *settings, WCHAR *line)
{
    const WCHAR *end = behind_program(line), *c = line;
    while (c < end && *c != L'\\' && *c != L'/' && *c != L':') c++;
    if (c == end) return line;
    WCHAR *out = allocate((length_of(settings->target) + length_of(end) + 3) * sizeof(WCHAR));
    append_text(append_text(append_text(append_text(out, L"\""), settings->target), L"\""), end);
    return out;
}

/** As Git's launcher starts bash: same console or none, the standard handles, and Ctrl+C left to bash. */
static DWORD start(const Settings *settings, WCHAR *line)
{
    STARTUPINFOW startup;
    PROCESS_INFORMATION process;
    DWORD flags = CREATE_UNICODE_ENVIRONMENT, code = 1;
    memset(&startup, 0, sizeof startup);
    startup.cb = sizeof startup;
    HANDLE console = CreateFileW(L"CONOUT$", GENERIC_WRITE, FILE_SHARE_WRITE, NULL, OPEN_EXISTING, 0, NULL);
    if (console != INVALID_HANDLE_VALUE) {
        CloseHandle(console);
    } else {
        HANDLE in = GetStdHandle(STD_INPUT_HANDLE), out = GetStdHandle(STD_OUTPUT_HANDLE);
        HANDLE error = GetStdHandle(STD_ERROR_HANDLE);
        startup.hStdInput = in ? in : INVALID_HANDLE_VALUE;
        startup.hStdOutput = out ? out : INVALID_HANDLE_VALUE;
        startup.hStdError = error ? error : INVALID_HANDLE_VALUE;
        startup.dwFlags = STARTF_USESTDHANDLES;
        flags |= CREATE_NO_WINDOW;
    }
    if (!settings->wrapper) flags |= CREATE_SUSPENDED;
    if (!CreateProcessW(settings->target, line, NULL, NULL, TRUE, flags, NULL, NULL, &startup, &process))
        fail(L"Git Bash could not be started");
    if (!settings->wrapper) {
        tie(process.hProcess);
        ResumeThread(process.hThread);
    }
    CloseHandle(process.hThread);
    SetConsoleCtrlHandler(NULL, TRUE);
    WaitForSingleObject(process.hProcess, INFINITE);
    if (!GetExitCodeProcess(process.hProcess, &code)) fail(L"Git Bash ran, but its exit code could not be read");
    return code;
}

void entry(void)
{
    Settings settings;
    const WCHAR *line = GetCommandLineW();
    size_t length = length_of(line);
    WCHAR *own;
    read_settings(&settings);
    if (length > settings.border) {
        own = shorten(&settings, line, behind_program(line));
    } else {
        own = allocate((length + 1) * sizeof(WCHAR));
        append(own, line, length);
    }
    if (!settings.wrapper) {
        own = name_target(&settings, own);
        leave_path(settings.path_folder);
    }
    ExitProcess(start(&settings, own));
}
