import { expect, test } from "bun:test"
import { Buffer } from "node:buffer"
import { spawn } from "node:child_process"
import { readFile } from "node:fs/promises"
import { readWindowsCredentialFailureDiagnostics, runBoundedCredentialChild } from "./windows-process"

const COMPILER_CODES = [
    "CS0012", "CS0101", "CS0103", "CS0117", "CS0246", "CS1002", "CS1003",
    "CS1010", "CS1022", "CS1056", "CS1513", "CS1514", "CS1525", "CS1607",
    "CS1701", "CS1702", "CS2001", "CS2008", "CS8025",
] as const

const CLIXML_STREAMS = ["error", "warning", "progress", "verbose", "debug", "information", "output"] as const

function compilerCode(text: string): string {
    return COMPILER_CODES.find((code: string): boolean => text.includes(code)) ?? "NONE"
}

function stderrCategory(text: string): string {
    if (!text) return "empty"
    if (text.includes("PSSecurityException")) return "security"
    if (text.includes("UnauthorizedAccessException")) return "access_denied"
    if (text.includes("ParserError")) return "parser"
    if (text.includes("AddTypeException") || text.includes("AddTypeCompilerError")) return "compile"
    if (text.includes("MethodInvocationException")) return "invocation"
    if (text.includes("CLIXML")) return "clixml"
    return "other"
}

function clixmlStreams(text: string): string {
    if (!text.includes("CLIXML")) return "not_clixml"
    const observed = new Set<string>()
    for (const match of text.matchAll(/<(?:Obj|S)\b[^<>]*?\sS=(["'])([^"']{1,64})\1/gi)) {
        const stream = match[2].toLowerCase()
        observed.add(CLIXML_STREAMS.some((candidate: string): boolean => candidate === stream) ? stream : "unknown")
    }
    const streams = [...CLIXML_STREAMS, "unknown"].filter((stream: string): boolean => observed.has(stream))
    return streams.length === 0 ? "none" : streams.join("+")
}

function classifierResultError(result: {
    code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string
}): string | undefined {
    const frame = /^AC_CLASSIFIER_V1\|(ok|compile|fixture)\|(NONE|CS[0-9]{4})\r?\n$/.exec(result.stdout)
    const phase = frame?.[1] ?? "unknown"
    const code = frame?.[2] !== undefined && COMPILER_CODES.some((candidate: string): boolean => candidate === frame[2])
        ? frame[2] : "NONE"
    const exit = result.signal !== null ? "signal" : result.code === 0 ? "0" : result.code === 1 ? "1" : "other"
    const stderr = stderrCategory(result.stderr)
    const stderrCode = compilerCode(result.stderr)
    const streams = clixmlStreams(result.stderr)
    if (phase === "ok" && frame?.[2] === "NONE" && exit === "0" && stderr === "empty") return undefined
    return `classifier result: phase=${phase} code=${code} exit=${exit} stderr=${stderr} stderr_code=${stderrCode} clixml_streams=${streams}`
}

test("classifier diagnostics expose only allowlisted metadata", (): void => {
    const result = classifierResultError({
        code: 1, signal: null, stdout: "AC_CLASSIFIER_V1|compile|CS1002\n",
        stderr: "AddTypeException CS1002 private-fixture-canary",
    })
    expect(result).toBe("classifier result: phase=compile code=CS1002 exit=1 stderr=compile stderr_code=CS1002 clixml_streams=not_clixml")
    expect(classifierResultError({
        code: 0, signal: null, stdout: "private-fixture-canary", stderr: "private-fixture-canary CS9999",
    })).toBe("classifier result: phase=unknown code=NONE exit=0 stderr=other stderr_code=NONE clixml_streams=not_clixml")
    expect(classifierResultError({
        code: 0, signal: null, stdout: "AC_CLASSIFIER_V1|ok|NONE\n",
        stderr: '#< CLIXML\n<Objs><Obj S="progress"><S N="Activity">private-fixture-canary</S></Obj><S S="Error">private-fixture-canary</S><Obj S="private-fixture-canary" /></Objs>',
    })).toBe("classifier result: phase=ok code=NONE exit=0 stderr=clixml stderr_code=NONE clixml_streams=error+progress+unknown")
    expect(classifierResultError({
        code: 0, signal: null, stdout: "AC_CLASSIFIER_V1|ok|NONE\n", stderr: "#< CLIXML\nprivate-fixture-canary",
    })).toBe("classifier result: phase=ok code=NONE exit=0 stderr=clixml stderr_code=NONE clixml_streams=none")
    expect(classifierResultError({
        code: 0, signal: null, stdout: "AC_CLASSIFIER_V1|ok|NONE\n",
        stderr: "#< CLIXML\n<S S='Information'/><S S='Warning'/><S S='Verbose'/><S S='Debug'/><Obj S='Output'/>",
    })).toBe("classifier result: phase=ok code=NONE exit=0 stderr=clixml stderr_code=NONE clixml_streams=warning+verbose+debug+information+output")
    expect(classifierResultError({
        code: 0, signal: null, stdout: "AC_CLASSIFIER_V1|ok|NONE\n", stderr: "",
    })).toBeUndefined()
})

const harness = `
public static class SyntheticCredentialClassifierFixtures
{
    [System.Runtime.InteropServices.StructLayout(System.Runtime.InteropServices.LayoutKind.Sequential)]
    private struct Credential
    {
        public uint Flags;
        public uint Type;
        public IntPtr TargetName;
        public IntPtr Comment;
        public uint LastWrittenLow;
        public uint LastWrittenHigh;
        public uint CredentialBlobSize;
        public IntPtr CredentialBlob;
        public uint Persist;
        public uint AttributeCount;
        public IntPtr Attributes;
        public IntPtr TargetAlias;
        public IntPtr UserName;
    }

    private static readonly System.Reflection.MethodInfo Classifier = typeof(AutoCodeWindowsCredentials).GetMethod(
        "ClassifyCredentialIds", System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Static);
    private static readonly System.Reflection.MethodInfo Guard = typeof(AutoCodeWindowsCredentials).GetMethod(
        "CanWriteCredential", System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Static);
    private static readonly System.Reflection.MethodInfo PinMatch = typeof(AutoCodeWindowsCredentials).GetMethod(
        "ProfilePinsMatch", System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Static);
    private static readonly System.Reflection.MethodInfo ProcessFallback = typeof(AutoCodeWindowsCredentials).GetMethod(
        "MayUseProcessToken", System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Static);
    private static readonly System.Reflection.MethodInfo Stamp = typeof(AutoCodeWindowsCredentials).GetMethod(
        "CredentialStamp", System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Static);
    private static readonly System.Reflection.MethodInfo ProfilePayload = typeof(AutoCodeWindowsCredentials).GetMethod(
        "ValidateProfilePayload", System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Static);
    private static readonly System.Reflection.MethodInfo AbsentRead = typeof(AutoCodeWindowsCredentials).GetMethod(
        "IsAbsentCredentialRead", System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Static);
    private static readonly System.Reflection.MethodInfo FileAbsentRead = typeof(AutoCodeWindowsCredentials).GetMethod(
        "IsAbsentProfileFileRead", System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Static);
    private static readonly System.Reflection.MethodInfo FileTransaction = typeof(AutoCodeWindowsCredentials).GetMethod(
        "ExecuteProfileFileTransaction", System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Static);

    private static string[] Invoke(bool strict, bool success, int error, uint count, IntPtr entries)
    {
        try
        {
            return (string[])Classifier.Invoke(null, new object[] { "rest", strict, success, error, count, entries });
        }
        catch (System.Reflection.TargetInvocationException exception)
        {
            throw exception.InnerException;
        }
    }

    private static void ExpectFailure(string name, string status, string code, Action action)
    {
        try
        {
            action();
        }
        catch (Exception exception)
        {
            Type type = exception.GetType();
            System.Reflection.FieldInfo statusField = type.GetField("Status");
            System.Reflection.FieldInfo codeField = type.GetField("Code");
            if (statusField != null && codeField != null &&
                (string)statusField.GetValue(exception) == status && (string)codeField.GetValue(exception) == code)
                return;
            throw new Exception(name + ": unexpected failure");
        }
        throw new Exception(name + ": expected failure");
    }

    private static void ExpectIds(string name, string[] actual, params string[] expected)
    {
        if (actual.Length != expected.Length)
            throw new Exception(name + ": unexpected count");
        for (int index = 0; index < expected.Length; index++)
            if (actual[index] != expected[index])
                throw new Exception(name + ": unexpected ID");
    }

    private static void WithEntries(string[] targets, uint[] types, Action<IntPtr> action)
    {
        IntPtr array = IntPtr.Zero;
        List<IntPtr> allocations = new List<IntPtr>();
        try
        {
            array = System.Runtime.InteropServices.Marshal.AllocHGlobal(targets.Length * IntPtr.Size);
            for (int index = 0; index < targets.Length; index++)
            {
                if (types[index] == 0)
                {
                    System.Runtime.InteropServices.Marshal.WriteIntPtr(array, index * IntPtr.Size, IntPtr.Zero);
                    continue;
                }
                IntPtr name = targets[index] == null ? IntPtr.Zero :
                    System.Runtime.InteropServices.Marshal.StringToHGlobalUni(targets[index]);
                if (name != IntPtr.Zero) allocations.Add(name);
                Credential credential = new Credential();
                credential.Type = types[index];
                credential.TargetName = name;
                IntPtr pointer = System.Runtime.InteropServices.Marshal.AllocHGlobal(
                    System.Runtime.InteropServices.Marshal.SizeOf(typeof(Credential)));
                allocations.Add(pointer);
                System.Runtime.InteropServices.Marshal.StructureToPtr(credential, pointer, false);
                System.Runtime.InteropServices.Marshal.WriteIntPtr(array, index * IntPtr.Size, pointer);
            }
            action(array);
        }
        finally
        {
            foreach (IntPtr pointer in allocations) System.Runtime.InteropServices.Marshal.FreeHGlobal(pointer);
            if (array != IntPtr.Zero) System.Runtime.InteropServices.Marshal.FreeHGlobal(array);
        }
    }

    private static void CheckEntry(string name, string target, uint type)
    {
        WithEntries(new string[] { target }, new uint[] { type }, delegate(IntPtr entries) {
            ExpectFailure(name, "error", "invalid", delegate { Invoke(true, true, 0, 1, entries); });
            ExpectIds(name + " legacy", Invoke(false, true, 0, 1, entries));
        });
    }

    private static void ExpectGuard(string name, bool permitted, int expected, byte[] hash,
        int actual, byte[] blob, bool identityMatches)
    {
        System.Reflection.ParameterInfo[] parameters = Guard.GetParameters();
        object expectation = Enum.ToObject(parameters[0].ParameterType, expected);
        object observation = Enum.ToObject(parameters[2].ParameterType, actual);
        bool result = (bool)Guard.Invoke(null, new object[] { expectation, hash, observation, blob, identityMatches });
        if (result != permitted)
            throw new Exception(name + ": unexpected guard decision");
    }

    private static void CheckGuard()
    {
        if (Guard == null) throw new Exception("production guard missing");
        byte[] blob = new byte[] { 0, 255, 128, 1 };
        byte[] changed = new byte[] { 0, 255, 128, 2 };
        byte[] empty = new byte[0];
        byte[] hash;
        byte[] emptyHash;
        using (System.Security.Cryptography.SHA256 sha256 = System.Security.Cryptography.SHA256.Create())
        {
            hash = sha256.ComputeHash(blob);
            emptyHash = sha256.ComputeHash(empty);
        }
        try
        {
            ExpectGuard("missing match", true, 1, null, 1, null, true);
            ExpectGuard("missing found", false, 1, null, 2, blob, true);
            ExpectGuard("missing error", false, 1, null, 3, null, true);
            ExpectGuard("missing identity", false, 1, null, 1, null, false);
            ExpectGuard("missing unexpected hash", false, 1, hash, 1, null, true);
            ExpectGuard("missing unexpected blob", false, 1, null, 1, blob, true);
            ExpectGuard("present match", true, 2, hash, 2, blob, true);
            ExpectGuard("present changed", false, 2, hash, 2, changed, true);
            ExpectGuard("present not found", false, 2, hash, 1, null, true);
            ExpectGuard("present error", false, 2, hash, 3, null, true);
            ExpectGuard("present identity", false, 2, hash, 2, blob, false);
            ExpectGuard("present null hash", false, 2, null, 2, blob, true);
            ExpectGuard("present short hash", false, 2, new byte[31], 2, blob, true);
            ExpectGuard("present long hash", false, 2, new byte[33], 2, blob, true);
            ExpectGuard("present null blob", false, 2, hash, 2, null, true);
            ExpectGuard("empty blob", true, 2, emptyHash, 2, empty, true);
            ExpectGuard("empty differs", false, 2, emptyHash, 2, blob, true);
            ExpectGuard("unknown expectation", false, 0, hash, 2, blob, true);
            ExpectGuard("unknown observation", false, 2, hash, 0, blob, true);
        }
        finally
        {
            Array.Clear(blob, 0, blob.Length);
            Array.Clear(changed, 0, changed.Length);
            Array.Clear(hash, 0, hash.Length);
            Array.Clear(emptyHash, 0, emptyHash.Length);
        }
    }

    private static void CheckProfilePinAndStamp()
    {
        if (PinMatch == null || ProcessFallback == null || Stamp == null || AbsentRead == null) throw new Exception("profile primitives missing");
        if (!(bool)ProcessFallback.Invoke(null, new object[] { 1008 }) ||
            (bool)ProcessFallback.Invoke(null, new object[] { 5 }) ||
            (bool)ProcessFallback.Invoke(null, new object[] { 0 }))
            throw new Exception("token fallback");
        if (!(bool)AbsentRead.Invoke(null, new object[] { "missing", 1168 }) ||
            (bool)AbsentRead.Invoke(null, new object[] { "missing", 2 }) ||
            (bool)AbsentRead.Invoke(null, new object[] { "missing", null }) ||
            (bool)AbsentRead.Invoke(null, new object[] { "error", 1168 }))
            throw new Exception("credential absence");
        string sid = "S-1-5-21-123";
        string auth = "0123456789ABCDEF";
        if (!(bool)PinMatch.Invoke(null, new object[] { sid, auth, sid, auth }) ||
            (bool)PinMatch.Invoke(null, new object[] { sid, auth, sid, "0123456789ABCDE0" }) ||
            (bool)PinMatch.Invoke(null, new object[] { sid, auth, "S-1-5-21-456", auth }) ||
            (bool)PinMatch.Invoke(null, new object[] { sid, null, sid, auth }) ||
            (bool)PinMatch.Invoke(null, new object[] { sid, "0123456789abcdef", sid, "0123456789abcdef" }) ||
            (bool)PinMatch.Invoke(null, new object[] { sid, "0", sid, "0" }))
            throw new Exception("profile pin");
        byte[] blob = new byte[] { 0, 255, 128, 1 };
        byte[] expected;
        using (System.Security.Cryptography.SHA256 sha256 = System.Security.Cryptography.SHA256.Create())
            expected = sha256.ComputeHash(blob);
        byte[] actual = (byte[])Stamp.Invoke(null, new object[] { blob });
        try
        {
            if (actual.Length != expected.Length) throw new Exception("stamp length");
            for (int i = 0; i < actual.Length; i++)
                if (actual[i] != expected[i]) throw new Exception("stamp bytes");
            try
            {
                Stamp.Invoke(null, new object[] { null });
                throw new Exception("null stamp accepted");
            }
            catch (System.Reflection.TargetInvocationException exception)
            {
                if (exception.InnerException == null) throw;
            }
        }
        finally
        {
            Array.Clear(blob, 0, blob.Length);
            Array.Clear(expected, 0, expected.Length);
            Array.Clear(actual, 0, actual.Length);
        }
    }

    private static void CheckProfilePayload()
    {
        if (ProfilePayload == null) throw new Exception("profile payload validator missing");
        string target = "AutoCode/v1/rest/API";
        string first = @"{""version"":1,""kind"":""rest"",""fields"":{""authorization"":""synthetic""}}";
        string second = @"{ ""version"": 1, ""kind"": ""rest"", ""fields"": { ""authorization"": ""synthetic"" } }";
        ProfilePayload.Invoke(null, new object[] { target, first });
        ProfilePayload.Invoke(null, new object[] { target, second });
        byte[] firstBytes = System.Text.Encoding.UTF8.GetBytes(first);
        byte[] secondBytes = System.Text.Encoding.UTF8.GetBytes(second);
        byte[] hash = (byte[])Stamp.Invoke(null, new object[] { firstBytes });
        try
        {
            ExpectGuard("same fields different bytes", false, 2, hash, 2, secondBytes, true);
        }
        finally
        {
            Array.Clear(firstBytes, 0, firstBytes.Length);
            Array.Clear(secondBytes, 0, secondBytes.Length);
            Array.Clear(hash, 0, hash.Length);
        }
        string[] invalid = new string[] {
            @"{""version"":1,""kind"":""rest"",""fields"":{""authorization"":""x"",""authorization"":""y""}}",
            @"{""version"":1,""kind"":""rest"",""fields"":{""authorization"":3}}",
            @"{""version"":1,""kind"":""rest"",""fields"":{""authorization"":""x"",""username|password"":""y""}}",
            @"{""version"":1,""kind"":""ssh"",""fields"":{""authorization"":""x""}}",
            @"{""version"":1,""kind"":""rest"",""fields"":{}}",
            @"{""version"":1,""kind"":""rest"",""fields"":{""authorization"":""x""},""version"":1}"
        };
        foreach (string payload in invalid)
        {
            try
            {
                ProfilePayload.Invoke(null, new object[] { target, payload });
                throw new Exception("malformed profile accepted");
            }
            catch (System.Reflection.TargetInvocationException exception)
            {
                if (exception.InnerException == null) throw;
            }
        }
    }

    private sealed class SyntheticLock : IDisposable
    {
        private readonly Action release;
        public SyntheticLock(Action release) { this.release = release; }
        public void Dispose() { release(); }
    }

    private static void InvokeFileTransaction(Action pin, Func<IDisposable> acquire, Func<byte[]> read,
        Action stage, Action commit, Action cleanup, int expected, byte[] hash)
    {
        object expectation = Enum.ToObject(FileTransaction.GetParameters()[6].ParameterType, expected);
        try
        {
            FileTransaction.Invoke(null, new object[] { pin, acquire, read, stage, commit, cleanup, expectation, hash });
        }
        catch (System.Reflection.TargetInvocationException exception)
        {
            throw exception.InnerException;
        }
    }

    private static void CheckFileTransaction()
    {
        if (FileTransaction == null || FileAbsentRead == null) throw new Exception("file transaction seam missing");
        if (!(bool)FileAbsentRead.Invoke(null, new object[] { "missing", 2 }) ||
            (bool)FileAbsentRead.Invoke(null, new object[] { "missing", 3 }) ||
            (bool)FileAbsentRead.Invoke(null, new object[] { "error", 2 }) ||
            (bool)FileAbsentRead.Invoke(null, new object[] { "missing", null }))
            throw new Exception("file absence");
        byte[] original = new byte[] { 0, 255, 128, 1 };
        byte[] hash;
        using (System.Security.Cryptography.SHA256 sha256 = System.Security.Cryptography.SHA256.Create())
            hash = sha256.ComputeHash(original);
        bool locked = false;
        int commits = 0;
        int cleanups = 0;
        int pins = 0;
        Func<IDisposable> acquire = delegate {
            if (locked) throw new InvalidOperationException("synthetic contention");
            locked = true;
            return new SyntheticLock(delegate { locked = false; });
        };
        Action pin = delegate { pins++; };
        Action cleanup = delegate { cleanups++; };
        Action commit = delegate { commits++; };
        Action noStage = delegate { };
        try
        {
            InvokeFileTransaction(pin, acquire, delegate { return null; }, noStage, commit, cleanup, 1, null);
            if (commits != 1 || pins != 3 || cleanups != 1 || locked) throw new Exception("missing transaction");
            InvokeFileTransaction(pin, acquire, delegate { return (byte[])original.Clone(); }, noStage, commit, cleanup, 2, hash);
            if (commits != 2 || locked) throw new Exception("present transaction");
            ExpectFailure("file missing drift", "error", "denied", delegate {
                InvokeFileTransaction(pin, acquire, delegate { return (byte[])original.Clone(); }, noStage, commit, cleanup, 1, null);
            });
            ExpectFailure("file present missing", "error", "denied", delegate {
                InvokeFileTransaction(pin, acquire, delegate { return null; }, noStage, commit, cleanup, 2, hash);
            });
            ExpectFailure("file hash drift", "error", "denied", delegate {
                InvokeFileTransaction(pin, acquire, delegate { return new byte[] { 0, 255, 128, 2 }; }, noStage, commit, cleanup, 2, hash);
            });
            int before = commits;
            try
            {
                InvokeFileTransaction(pin, acquire, delegate { throw new InvalidOperationException(); }, noStage, commit, cleanup, 1, null);
                throw new Exception("read error accepted");
            }
            catch (InvalidOperationException) { }
            try
            {
                InvokeFileTransaction(pin, acquire, delegate { return null; },
                    delegate { throw new InvalidOperationException(); }, commit, cleanup, 1, null);
                throw new Exception("stage error accepted");
            }
            catch (InvalidOperationException) { }
            int pinChecks = 0;
            try
            {
                InvokeFileTransaction(delegate { if (++pinChecks == 3) throw new InvalidOperationException(); },
                    acquire, delegate { return null; }, noStage, commit, cleanup, 1, null);
                throw new Exception("pin drift accepted");
            }
            catch (InvalidOperationException) { }
            try
            {
                InvokeFileTransaction(delegate { throw new InvalidOperationException(); }, acquire,
                    delegate { return null; }, noStage, commit, cleanup, 1, null);
                throw new Exception("initial pin drift accepted");
            }
            catch (InvalidOperationException) { }
            bool contended = false;
            InvokeFileTransaction(pin, acquire, delegate { return null; }, delegate {
                try
                {
                    InvokeFileTransaction(pin, acquire, delegate { return null; }, noStage, commit, cleanup, 1, null);
                }
                catch (InvalidOperationException) { contended = true; }
            }, commit, cleanup, 1, null);
            if (!contended || commits != before + 1 || locked) throw new Exception("independent writer contention");
            locked = true;
            try
            {
                InvokeFileTransaction(pin, acquire, delegate { return null; }, noStage, commit, cleanup, 1, null);
                throw new Exception("lock timeout accepted");
            }
            catch (InvalidOperationException) { }
            if (commits != before + 1 || !locked) throw new Exception("foreign lock changed");
            locked = false;
        }
        finally
        {
            Array.Clear(original, 0, original.Length);
            Array.Clear(hash, 0, hash.Length);
        }
    }

    public static void Run()
    {
        if (Classifier == null) throw new Exception("production classifier missing");
        CheckGuard();
        CheckProfilePinAndStamp();
        CheckProfilePayload();
        CheckFileTransaction();
        ExpectIds("empty", Invoke(true, true, 0, 0, IntPtr.Zero));
        ExpectIds("not found", Invoke(true, false, 1168, 0, IntPtr.Zero));
        ExpectIds("not found legacy", Invoke(false, false, 1168, 0, IntPtr.Zero));
        ExpectFailure("no session", "unavailable", null, delegate { Invoke(true, false, 1312, 0, IntPtr.Zero); });
        ExpectFailure("no session legacy", "unavailable", null, delegate { Invoke(false, false, 1312, 0, IntPtr.Zero); });
        ExpectFailure("count", "error", "too_large", delegate { Invoke(true, true, 0, 4097, IntPtr.Zero); });
        ExpectFailure("null array", "error", "too_large", delegate { Invoke(true, true, 0, 1, IntPtr.Zero); });
        WithEntries(new string[] { null }, new uint[] { 0 }, delegate(IntPtr entries) {
            ExpectFailure("null entry", "error", "invalid", delegate { Invoke(true, true, 0, 1, entries); });
            ExpectFailure("null legacy entry", "error", "invalid", delegate { Invoke(false, true, 0, 1, entries); });
        });
        CheckEntry("null target", null, 1);
        CheckEntry("prefix case", "autocode/v1/rest/API", 1);
        CheckEntry("kind case", "AutoCode/v1/REST/API", 1);
        CheckEntry("ID case", "AutoCode/v1/rest/api", 1);
        CheckEntry("empty ID", "AutoCode/v1/rest/", 1);
        CheckEntry("malformed ID", "AutoCode/v1/rest/A-B", 1);
        CheckEntry("wrong type", "AutoCode/v1/rest/API", 2);
        WithEntries(new string[] { "AutoCode/v1/rest/API", "AutoCode/v1/rest/API" }, new uint[] { 1, 1 },
            delegate(IntPtr entries) {
                ExpectFailure("duplicate", "error", "invalid", delegate { Invoke(true, true, 0, 2, entries); });
                ExpectIds("duplicate legacy", Invoke(false, true, 0, 2, entries), "API");
            });
        WithEntries(new string[] { "unrelated", "AutoCode/v1/rest/API" }, new uint[] { 1, 1 },
            delegate(IntPtr entries) { ExpectIds("valid", Invoke(true, true, 0, 2, entries), "API"); });
        string[] maxTargets = new string[4096];
        uint[] maxTypes = new uint[maxTargets.Length];
        for (int index = 0; index < maxTargets.Length; index++)
        {
            maxTargets[index] = "AutoCode/v1/rest/ID" + index.ToString("D4", CultureInfo.InvariantCulture);
            maxTypes[index] = 1;
        }
        WithEntries(maxTargets, maxTypes, delegate(IntPtr entries) {
            string[] ids = Invoke(true, true, 0, 4096, entries);
            if (ids.Length != 4096 || ids[0] != "ID0000" || ids[4095] != "ID4095")
                throw new Exception("count boundary: unexpected IDs");
        });
        // These ID lengths total exactly ProtocolLimit - 4096 including per-ID overhead.
        string[] longTargets = new string[256];
        uint[] longTypes = new uint[longTargets.Length];
        for (int index = 0; index < longTargets.Length; index++)
        {
            int padding = index == 255 ? 31210 : 32746;
            longTargets[index] = "AutoCode/v1/rest/" + new string('A', padding)
                + index.ToString("D4", CultureInfo.InvariantCulture);
            longTypes[index] = 1;
        }
        WithEntries(longTargets, longTypes, delegate(IntPtr entries) {
            if (Invoke(true, true, 0, 256, entries).Length != 256)
                throw new Exception("byte boundary: unexpected count");
        });
        longTargets[255] += "A";
        WithEntries(longTargets, longTypes, delegate(IntPtr entries) {
            ExpectFailure("bytes over boundary", "error", "too_large", delegate { Invoke(true, true, 0, 256, entries); });
        });
    }
}
`

test.skipIf(process.platform !== "win32")("production Windows inventory classifier handles synthetic native boundaries", async (): Promise<void> => {
    let helper: string
    try {
        helper = await readFile(new URL("./windows-credentials.ps1", import.meta.url), "utf8")
    } catch {
        throw new Error("classifier setup: helper_unreadable")
    }
    const match = /\$source = @'\r?\n([\s\S]*?)\r?\n'@/.exec(helper)
    expect(match).not.toBeNull()
    if (match === null) throw new Error("Helper source not found")
    const codes = COMPILER_CODES.map((code: string): string => `'${code}'`).join(",")
    const script = "$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'; $source=[Console]::In.ReadToEnd(); $phase='compile'; "
        + "try { Add-Type -TypeDefinition $source -Language CSharp -ReferencedAssemblies 'System.dll','System.Core.dll','System.Web.Extensions.dll','System.Security.dll' -ErrorAction Stop | Out-Null; "
        + "$phase='fixture'; [SyntheticCredentialClassifierFixtures]::Run(); [Console]::Out.WriteLine('AC_CLASSIFIER_V1|ok|NONE') } "
        + "catch { $code='NONE'; if ($phase -eq 'compile') { $record=$_.ToString(); "
        + `foreach ($candidate in @(${codes})) { if ($record.Contains($candidate)) { $code=$candidate; break } } }; `
        + "[Console]::Out.WriteLine(('AC_CLASSIFIER_V1|{0}|{1}' -f $phase,$code)); exit 1 }"
    const encoded = Buffer.from(script, "utf16le").toString("base64")
    const stdout = Buffer.alloc(16_384)
    const stderr = Buffer.alloc(16_384)
    let stdoutBytes = 0
    let stderrBytes = 0
    let result: { code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }
    try {
        result = await runBoundedCredentialChild(
            () => spawn("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
                ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], {
                    stdio: ["pipe", "pipe", "pipe"], windowsHide: true, shell: false,
                }),
            Buffer.from(`${match[1]}\n${harness}`, "utf8"),
            55_000,
            {
                stdout(chunk: Buffer): void {
                    if (stdoutBytes + chunk.length > stdout.length) throw new Error("stdout limit exceeded")
                    chunk.copy(stdout, stdoutBytes)
                    stdoutBytes += chunk.length
                },
                stderr(chunk: Buffer): void {
                    if (stderrBytes + chunk.length > stderr.length) throw new Error("stderr limit exceeded")
                    chunk.copy(stderr, stderrBytes)
                    stderrBytes += chunk.length
                },
                complete(code: number | null, signal: NodeJS.Signals | null): { code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string } {
                    return { code, signal, stdout: stdout.toString("utf8", 0, stdoutBytes), stderr: stderr.toString("utf8", 0, stderrBytes) }
                },
                clear(): void {
                    stdout.fill(0)
                    stderr.fill(0)
                    stdoutBytes = 0
                    stderrBytes = 0
                },
            },
        )
    } catch (error: unknown) {
        const diagnostics = readWindowsCredentialFailureDiagnostics(error)
        const reason = diagnostics?.reason ?? "unknown"
        const cleanup = diagnostics?.cleanupUnconfirmed === true ? "unconfirmed" : "not_reported"
        throw new Error(`classifier child: reason=${reason} cleanup=${cleanup}`)
    }
    const diagnostic = classifierResultError(result)
    if (diagnostic !== undefined) throw new Error(diagnostic)
}, 65_000)
