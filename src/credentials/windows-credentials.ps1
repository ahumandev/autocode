param([switch] $AutoCodeInternalTrace)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$traceStartTicks = 0L
if ($AutoCodeInternalTrace) { $traceStartTicks = [Diagnostics.Stopwatch]::GetTimestamp() }

try {
    & {
        $source = @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;
using System.Web.Script.Serialization;
using Microsoft.Win32.SafeHandles;

// Same-token processes and administrators remain trusted; these protections cannot isolate either.
public static class AutoCodeWindowsCredentials
{
    private const int ProtocolLimit = 8388608;
    private const int CredentialLimit = 2560;
    private const int FileLimit = 1048576;
    private const int PathLimit = 259;
    private const int TargetLimit = 32767;
    private const int BufferSize = 4096;
    private const string TempPrefix = ".autocode-";
    private const string TempSuffix = ".tmp";
    private const uint GenericCredential = 1;
    private const uint LocalMachinePersistence = 2;
    private const uint ReadControl = 0x00020000;
    private const uint ReadAttributes = 0x00000080;
    private const uint GenericRead = 0x80000000;
    private const uint DeleteAccess = 0x00010000;
    private const uint ShareRead = 0x00000001;
    private const uint CreateNew = 1;
    private const uint OpenExisting = 3;
    private const uint OpenReparsePoint = 0x00200000;
    private const uint BackupSemantics = 0x02000000;
    private const uint DeleteOnClose = 0x04000000;
    private const uint AttributeDirectory = 0x00000010;
    private const uint AttributeDevice = 0x00000040;
    private const uint AttributeReparsePoint = 0x00000400;
    private const uint DiskFile = 1;
    private const uint FileObject = 1;
    private const uint VolumeNameGuid = 1;
    private const uint OwnerAndDacl = 0x00000005;
    private const uint ReplaceExisting = 0x00000001;
    private const uint WriteThrough = 0x00000008;
    private const int ErrorFileNotFound = 2;
    private const int ErrorPathNotFound = 3;
    private const int ErrorFileExists = 80;
    private const int ErrorAlreadyExists = 183;
    private const int ErrorNoToken = 1008;
    private const int ErrorNotFound = 1168;
    private static readonly UTF8Encoding Utf8 = new UTF8Encoding(false, true);
    private static readonly UnicodeEncoding Utf16 = new UnicodeEncoding(false, false, true);
    private const string PairComment = "AutoCode credential pair v2";
    private static bool traceEnabled;
    private static long traceStartTicks;
    private static int traceInputBytes;
    private static int traceRecords;
    private static Dictionary<string, int> traceCounts;
    private static readonly Regex TargetPattern = new Regex(
        @"\AAutoCode/v1/(ssh|db|rest)/[A-Z0-9_]+\z", RegexOptions.CultureInvariant);

    [StructLayout(LayoutKind.Sequential)]
    private struct NativeCredential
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

    [StructLayout(LayoutKind.Sequential)]
    private struct Luid
    {
        public uint Low;
        public int High;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct TokenStatistics
    {
        public Luid TokenId;
        public Luid AuthenticationId;
        public long ExpirationTime;
        public int TokenType;
        public int ImpersonationLevel;
        public uint DynamicCharged;
        public uint DynamicAvailable;
        public uint GroupCount;
        public uint PrivilegeCount;
        public Luid ModifiedId;
    }

    private sealed class ProfilePin
    {
        public string Sid;
        public string AuthenticationId;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct HandleInformation
    {
        public uint FileAttributes;
        public uint CreationTimeLow;
        public uint CreationTimeHigh;
        public uint LastAccessTimeLow;
        public uint LastAccessTimeHigh;
        public uint LastWriteTimeLow;
        public uint LastWriteTimeHigh;
        public uint VolumeSerialNumber;
        public uint FileSizeHigh;
        public uint FileSizeLow;
        public uint NumberOfLinks;
        public uint FileIndexHigh;
        public uint FileIndexLow;

        public ulong Size
        {
            get { return ((ulong)FileSizeHigh << 32) | FileSizeLow; }
        }
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct SecurityAttributes
    {
        public int Length;
        public IntPtr SecurityDescriptor;
        [MarshalAs(UnmanagedType.Bool)]
        public bool InheritHandle;
    }

    [DllImport("advapi32.dll", EntryPoint = "CredReadW", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CredRead(string target, uint type, uint flags, out IntPtr credential);

    [DllImport("advapi32.dll", EntryPoint = "CredEnumerateW", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CredEnumerate(string filter, uint flags, out uint count, out IntPtr credentials);

    [DllImport("advapi32.dll", EntryPoint = "CredWriteW", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CredWrite(ref NativeCredential credential, uint flags);

    [DllImport("advapi32.dll", EntryPoint = "CredDeleteW", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CredDelete(string target, uint type, uint flags);

    [DllImport("advapi32.dll", ExactSpelling = true)]
    private static extern void CredFree(IntPtr credential);

    [DllImport("kernel32.dll", ExactSpelling = true)]
    private static extern IntPtr GetCurrentThread();

    [DllImport("kernel32.dll", ExactSpelling = true)]
    private static extern IntPtr GetCurrentProcess();

    [DllImport("kernel32.dll", ExactSpelling = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CloseHandle(IntPtr handle);

    [DllImport("advapi32.dll", ExactSpelling = true, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool OpenThreadToken(IntPtr thread, uint access, bool openAsSelf, out IntPtr token);

    [DllImport("advapi32.dll", ExactSpelling = true, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);

    [DllImport("advapi32.dll", ExactSpelling = true, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetTokenInformation(IntPtr token, int informationClass, out TokenStatistics information,
        int informationLength, out int returnLength);

    [DllImport("kernel32.dll", EntryPoint = "CreateFileW", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    private static extern SafeFileHandle CreateFile(string path, uint access, uint share, IntPtr security,
        uint disposition, uint flags, IntPtr template);

    [DllImport("kernel32.dll", ExactSpelling = true, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetFileInformationByHandle(SafeFileHandle handle, out HandleInformation information);

    [DllImport("kernel32.dll", ExactSpelling = true, SetLastError = true)]
    private static extern uint GetFileType(SafeFileHandle handle);

    [DllImport("kernel32.dll", EntryPoint = "GetDriveTypeW", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern uint GetDriveType(string root);

    [DllImport("kernel32.dll", EntryPoint = "GetFinalPathNameByHandleW", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    private static extern uint GetFinalPathNameByHandle(SafeFileHandle handle, StringBuilder path, uint capacity, uint flags);

    [DllImport("kernel32.dll", EntryPoint = "CreateDirectoryW", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CreateDirectory(string path, ref SecurityAttributes security);

    [DllImport("kernel32.dll", EntryPoint = "MoveFileExW", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool MoveFileEx(string source, string destination, uint flags);

    [DllImport("kernel32.dll", EntryPoint = "DeleteFileW", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool DeleteFile(string path);

    [DllImport("advapi32.dll", ExactSpelling = true)]
    private static extern uint GetSecurityInfo(SafeFileHandle handle, uint objectType, uint securityInformation,
        out IntPtr owner, out IntPtr group, out IntPtr dacl, out IntPtr sacl, out IntPtr securityDescriptor);

    [DllImport("advapi32.dll", ExactSpelling = true)]
    private static extern uint GetSecurityDescriptorLength(IntPtr securityDescriptor);

    [DllImport("kernel32.dll", ExactSpelling = true)]
    private static extern IntPtr LocalFree(IntPtr memory);

    private sealed class Failure : Exception
    {
        public readonly string Status;
        public readonly string Code;
        public readonly int? NativeCode;

        public Failure(string code) : base("Credential operation failed.")
        {
            Status = "error";
            Code = code;
        }

        public Failure(string status, string code, int? nativeCode) : base("Credential operation failed.")
        {
            Status = status;
            Code = code;
            NativeCode = nativeCode;
        }
    }

    private sealed class PathPlan
    {
        public string FullPath;
        public string Root;
        public string Parent;
        public string[] Components;
    }

    private sealed class PinnedDirectory : IDisposable
    {
        public readonly SafeFileHandle Handle;
        public readonly bool Strict;

        public PinnedDirectory(SafeFileHandle handle, bool strict)
        {
            Handle = handle;
            Strict = strict;
        }

        public void Dispose()
        {
            Handle.Dispose();
        }
    }

    private sealed class PinnedPath : IDisposable
    {
        public readonly List<PinnedDirectory> Directories = new List<PinnedDirectory>();

        public void Verify(SecurityIdentifier sid)
        {
            foreach (PinnedDirectory directory in Directories)
                VerifyDirectory(directory.Handle, directory.Strict, sid);
        }

        public void Dispose()
        {
            for (int i = Directories.Count - 1; i >= 0; i--)
                Directories[i].Dispose();
        }
    }

    private static void Trace(string stage)
    {
        if (!traceEnabled)
            return;
        try
        {
            int count;
            traceCounts.TryGetValue(stage, out count);
            // Repeated parent stages leave room for response and cleanup receipts within the 96-record cap.
            if (count >= 16 || traceRecords >= 96)
                return;
            traceCounts[stage] = count + 1;
            traceRecords++;
            long elapsed = (long)((Stopwatch.GetTimestamp() - traceStartTicks) * 1000.0 / Stopwatch.Frequency);
            Console.Error.Write("ACW_INTERNAL_STAGE_V1|" + stage + "|" + elapsed.ToString(CultureInfo.InvariantCulture) +
                "|" + traceInputBytes.ToString(CultureInfo.InvariantCulture) + "\n");
            Console.Error.Flush();
        }
        catch
        {
            traceEnabled = false;
        }
    }

    public static void Run(bool internalTrace, long startTicks)
    {
        traceEnabled = internalTrace;
        if (traceEnabled)
        {
            traceStartTicks = startTicks;
            traceRecords = 2;
            traceCounts = new Dictionary<string, int>(StringComparer.Ordinal);
        }
        Dictionary<string, object> response;
        bool fileOperation = false;
        bool profileOperation = false;
        try
        {
            string input = ReadFrame();
            Trace("parse-before");
            Dictionary<string, object> request = new RequestParser(input).Parse();
            string operation = ValidateRequest(request);
            Trace("parse-after");
            fileOperation = operation == "file-read" || operation == "file-write" || operation == "profile-file-read" || operation == "profile-config-read" || operation == "profile-file-write" || operation == "profile-config-write";
            profileOperation = operation == "profile-identity" || operation == "profile-enumerate" || operation == "profile-pair-enumerate" || operation == "profile-read" || operation == "profile-raw-read" || operation == "profile-write" || operation == "profile-delete" || operation == "profile-file-read" || operation == "profile-config-read" || operation == "profile-file-write" || operation == "profile-config-write" || operation == "profile-pair-read" || operation == "profile-pair-write" || operation == "profile-pair-delete";
            // GetCurrent uses the effective thread/process token, never the interactive desktop account.
            Trace("tokenSID-before");
            using (WindowsIdentity identity = WindowsIdentity.GetCurrent())
            {
                SecurityIdentifier sid = identity.User;
                if (sid == null)
                    throw new Failure("unavailable", null, null);
                AssertSid(request, sid);
                Trace("tokenSID-after");
                Trace("dispatch-before");
                response = Dispatch(request, operation, identity, sid);
                Trace("dispatch-after");
            }
        }
        catch (Failure failure)
        {
            response = FailureResponse(failure);
        }
        catch (DecoderFallbackException)
        {
            response = FailureResponse(new Failure("invalid"));
        }
        catch (EncoderFallbackException)
        {
            response = FailureResponse(new Failure("invalid"));
        }
        catch (Exception exception)
        {
            response = FailureResponse(profileOperation ? new Failure("failed") : NativeFailure(exception.HResult & 0xffff, fileOperation));
        }

        Trace("response-before");
        byte[] output;
        try
        {
            JavaScriptSerializer serializer = new JavaScriptSerializer();
            serializer.MaxJsonLength = ProtocolLimit;
            serializer.RecursionLimit = 8;
            string frame = serializer.Serialize(response) + "\n";
            if (Utf8.GetByteCount(frame) > ProtocolLimit)
                throw new Failure("too_large");
            output = Utf8.GetBytes(frame);
        }
        catch
        {
            output = Utf8.GetBytes("{\"version\":1,\"status\":\"error\",\"code\":\"failed\"}\n");
        }

        try
        {
            using (Stream stdout = Console.OpenStandardOutput())
            {
                stdout.Write(output, 0, output.Length);
                stdout.Flush();
            }
            Trace("response-after");
        }
        catch
        {
            // A broken output pipe must not append a second response or expose an exception.
        }
        finally
        {
            Trace("cleanup-before");
            Array.Clear(output, 0, output.Length);
            Trace("cleanup-after");
        }
    }

    private static string ReadFrame()
    {
        Trace("input-before");
        byte[] bytes = new byte[ProtocolLimit + 1];
        try
        {
            int length = 0;
            bool newlineSeen = false;
            bool eofAwaitTraced = false;
            using (Stream stdin = Console.OpenStandardInput())
            {
                while (length < bytes.Length)
                {
                    if (traceEnabled && newlineSeen && !eofAwaitTraced)
                    {
                        Trace("input-await-EOF");
                        eofAwaitTraced = true;
                    }
                    int count = stdin.Read(bytes, length, Math.Min(BufferSize, bytes.Length - length));
                    if (count == 0)
                        break;
                    if (traceEnabled)
                    {
                        traceInputBytes = length + count;
                        if (!newlineSeen)
                        {
                            for (int i = length; i < length + count; i++)
                            {
                                if (bytes[i] != 10)
                                    continue;
                                newlineSeen = true;
                                Trace("input-newline");
                                break;
                            }
                        }
                    }
                    length += count;
                }
            }
            if (length > ProtocolLimit)
                throw new Failure("too_large");
            if (length == 0)
                throw new Failure("invalid");
            string frame = Utf8.GetString(bytes, 0, length);
            if (frame.EndsWith("\n", StringComparison.Ordinal))
            {
                frame = frame.Substring(0, frame.Length - 1);
                if (frame.EndsWith("\r", StringComparison.Ordinal))
                    frame = frame.Substring(0, frame.Length - 1);
            }
            if (frame.IndexOf('\n') >= 0 || frame.IndexOf('\r') >= 0)
                throw new Failure("invalid");
            Trace("input-after");
            return frame;
        }
        finally
        {
            Array.Clear(bytes, 0, bytes.Length);
        }
    }

    private static string ValidateRequest(Dictionary<string, object> request)
    {
        object version;
        if (!request.TryGetValue("version", out version) || !(version is int) || (int)version != 1)
            throw new Failure("invalid");
        string operation = RequiredString(request, "operation");
        bool pair = operation == "profile-pair-read" || operation == "profile-pair-write" || operation == "profile-pair-delete";
        bool native = operation == "read" || operation == "write" || operation == "delete" || operation == "profile-read" || operation == "profile-raw-read" || operation == "profile-write" || operation == "profile-delete" || pair;
        bool enumerate = operation == "enumerate" || operation == "enumerate-strict" || operation == "profile-enumerate" || operation == "profile-pair-enumerate";
        bool profile = operation == "profile-read" || operation == "profile-raw-read" || operation == "profile-enumerate" || operation == "profile-pair-enumerate" || operation == "profile-write" || operation == "profile-delete" || operation == "profile-file-read" || operation == "profile-config-read" || operation == "profile-file-write" || operation == "profile-config-write" || pair;
        bool file = operation == "file-read" || operation == "file-write" || operation == "profile-file-read" || operation == "profile-config-read" || operation == "profile-file-write" || operation == "profile-config-write";
        if (!native && !enumerate && !file && operation != "identity" && operation != "profile-identity")
            throw new Failure("invalid");
        foreach (KeyValuePair<string, object> field in request)
        {
            bool allowed = field.Key == "version" || field.Key == "operation" || field.Key == "expectedSid" ||
                (native && field.Key == "target") ||
                (enumerate && field.Key == "kind") ||
                (profile && field.Key == "authenticationId") ||
                ((operation == "profile-write" || operation == "profile-delete" || operation == "profile-file-write" || operation == "profile-config-write" || operation == "profile-pair-write" || operation == "profile-pair-delete") && field.Key == "expectedStamp") ||
                (operation == "profile-pair-write" && (field.Key == "username" || field.Key == "password")) ||
                (file && field.Key == "path") ||
                ((operation == "file-read" || operation == "file-write") && field.Key == "maxBytes") ||
                ((operation == "write" || operation == "file-write" || operation == "profile-write" || operation == "profile-file-write" || operation == "profile-config-write") && field.Key == "payload");
            if (!allowed)
                throw new Failure("invalid");
            if (field.Key == "maxBytes")
            {
                if (!(field.Value is int) || (int)field.Value < 1 || (int)field.Value > FileLimit)
                    throw new Failure("invalid");
            }
            else if (field.Key != "version" && !(field.Value is string))
            {
                throw new Failure("invalid");
            }
        }
        if (native)
        {
            string target = RequiredString(request, "target");
            if (target.Length > TargetLimit || (pair
                ? !Regex.IsMatch(target, @"\AAutoCode/v2/(ssh|db|rest)/[A-Z0-9_]+\z", RegexOptions.CultureInvariant)
                : !TargetPattern.IsMatch(target)))
                throw new Failure("invalid");
        }
        if (enumerate)
        {
            string kind = RequiredString(request, "kind");
            if (kind != "ssh" && kind != "db" && kind != "rest")
                throw new Failure("invalid");
        }
        if (file)
            RequiredString(request, "path");
        if (operation == "write" || operation == "file-write" || operation == "profile-write" || operation == "profile-file-write" || operation == "profile-config-write")
            RequiredString(request, "payload");
        if (profile && (!request.ContainsKey("expectedSid") ||
            !Regex.IsMatch(RequiredString(request, "authenticationId"), @"\A[0-9A-F]{16}\z", RegexOptions.CultureInvariant)))
            throw new Failure("invalid");
        if (operation == "profile-pair-write")
        {
            if (!request.ContainsKey("username") && !request.ContainsKey("password")) throw new Failure("invalid");
            if (request.ContainsKey("username"))
            {
                string username = RequiredString(request, "username");
                if (username.Length > 513 || username.IndexOf('\0') >= 0) throw new Failure("invalid");
                Utf16.GetByteCount(username);
            }
            if (request.ContainsKey("password") && Utf16.GetByteCount(RequiredString(request, "password")) > CredentialLimit)
                throw new Failure("too_large");
        }
        if (operation == "profile-write" || operation == "profile-delete" || operation == "profile-file-write" || operation == "profile-config-write" || operation == "profile-pair-write" || operation == "profile-pair-delete")
        {
            string stamp = RequiredString(request, "expectedStamp");
            if (stamp != "missing" && !Regex.IsMatch(stamp, @"\A[0-9A-F]{64}\z", RegexOptions.CultureInvariant))
                throw new Failure("invalid");
            if ((operation == "profile-delete" || operation == "profile-pair-delete") && stamp == "missing")
                throw new Failure("invalid");
        }
        return operation;
    }

    private static string RequiredString(Dictionary<string, object> request, string name)
    {
        object value;
        if (!request.TryGetValue(name, out value) || !(value is string))
            throw new Failure("invalid");
        return (string)value;
    }

    private static void AssertSid(Dictionary<string, object> request, SecurityIdentifier current)
    {
        if (!request.ContainsKey("expectedSid"))
            return;
        SecurityIdentifier expected;
        try
        {
            expected = new SecurityIdentifier(RequiredString(request, "expectedSid"));
        }
        catch (ArgumentException)
        {
            throw new Failure("invalid");
        }
        // The optional assertion precedes every native/filesystem read, create, write, and delete.
        if (!current.Equals(expected))
            throw new Failure("denied");
    }

    private static Dictionary<string, object> Dispatch(Dictionary<string, object> request, string operation,
        WindowsIdentity identity, SecurityIdentifier sid)
    {
        if (operation == "profile-pair-read")
        {
            AssertProfilePin(request);
            string username;
            string password;
            byte[] hash = null;
            try
            {
                hash = ReadPair((string)request["target"], out username, out password);
                AssertProfilePin(request);
                Dictionary<string, object> result = Ok();
                if (username != null) result.Add("username", username);
                if (password != null) result.Add("password", password);
                result.Add("stamp", BitConverter.ToString(hash).Replace("-", ""));
                return result;
            }
            catch
            {
                AssertProfilePin(request);
                throw;
            }
            finally
            {
                if (hash != null) Array.Clear(hash, 0, hash.Length);
            }
        }
        if (operation == "profile-pair-write")
        {
            WriteGuardedPair(request);
            return Ok();
        }
        if (operation == "profile-pair-delete")
        {
            DeleteGuardedPair(request);
            return Ok();
        }
        if (operation == "profile-identity")
        {
            ProfilePin pin = CurrentProfilePin();
            if (!string.Equals(pin.Sid, sid.Value, StringComparison.Ordinal))
                throw new Failure("denied");
            Dictionary<string, object> result = Ok();
            result.Add("profileSid", pin.Sid);
            result.Add("authenticationId", pin.AuthenticationId);
            return result;
        }
        if (operation == "profile-enumerate" || operation == "profile-pair-enumerate")
        {
            AssertProfilePin(request);
            string[] ids;
            try
            {
                ids = operation == "profile-pair-enumerate"
                    ? EnumeratePairCredentialIds((string)request["kind"])
                    : EnumerateCredentialIds((string)request["kind"], true);
            }
            catch
            {
                AssertProfilePin(request);
                throw;
            }
            AssertProfilePin(request);
            return WithIds(ids);
        }
        if (operation == "profile-read")
        {
            AssertProfilePin(request);
            byte[] hash;
            string payload;
            try
            {
                payload = ReadStampedCredential((string)request["target"], out hash);
            }
            catch (Failure)
            {
                AssertProfilePin(request);
                throw;
            }
            catch
            {
                AssertProfilePin(request);
                throw new Failure("failed");
            }
            try
            {
                AssertProfilePin(request);
                Dictionary<string, object> result = WithPayload(payload);
                result.Add("stamp", BitConverter.ToString(hash).Replace("-", ""));
                return result;
            }
            finally
            {
                Array.Clear(hash, 0, hash.Length);
            }
        }
        if (operation == "profile-raw-read")
        {
            AssertProfilePin(request);
            byte[] bytes = null;
            try
            {
                bytes = ReadProfileBlob((string)request["target"]);
                string payload = Utf8.GetString(bytes);
                AssertProfilePin(request);
                return WithPayload(payload);
            }
            catch
            {
                AssertProfilePin(request);
                throw;
            }
            finally
            {
                if (bytes != null) Array.Clear(bytes, 0, bytes.Length);
            }
        }
        if (operation == "profile-write")
        {
            WriteGuardedCredential(request);
            return Ok();
        }
        if (operation == "profile-delete")
        {
            DeleteGuardedCredential(request);
            return Ok();
        }
        if (operation == "profile-file-write")
        {
            WriteGuardedProfileFile(request, sid, false);
            return Ok();
        }
        if (operation == "profile-config-write")
        {
            WriteGuardedProfileFile(request, sid, true);
            return Ok();
        }
        if (operation == "profile-file-read")
            return ReadStampedProfileFile(request, sid);
        if (operation == "profile-config-read")
        {
            PathPlan configPath = ValidatePath(RequiredString(request, "path"));
            if (!string.Equals(Path.GetFileName(configPath.FullPath), "autocode.jsonc", StringComparison.OrdinalIgnoreCase))
                throw new Failure("invalid");
            return ReadStampedFile(request, sid, configPath);
        }
        if (operation == "identity")
        {
            Dictionary<string, object> result = Ok();
            Dictionary<string, object> token = new Dictionary<string, object>();
            token.Add("sid", sid.Value);
            Trace("identityName-before");
            token.Add("account", identity.Name);
            Trace("identityName-after");
            result.Add("identity", token);
            return result;
        }
        if (operation == "read")
            return WithPayload(ReadCredential((string)request["target"]));
        if (operation == "write")
        {
            WriteCredential((string)request["target"], (string)request["payload"]);
            return Ok();
        }
        if (operation == "delete")
        {
            if (!CredDelete((string)request["target"], GenericCredential, 0))
                throw NativeFailure(Marshal.GetLastWin32Error(), false);
            return Ok();
        }
        if (operation == "enumerate" || operation == "enumerate-strict")
            return WithIds(EnumerateCredentialIds((string)request["kind"], operation == "enumerate-strict"));
        // Omitting maxBytes selects the hard file cap; supplying it can only lower that cap.
        int maxBytes = request.ContainsKey("maxBytes") ? (int)request["maxBytes"] : FileLimit;
        PathPlan path = ValidatePath((string)request["path"]);
        if (operation == "file-read")
            return WithPayload(ReadProtectedFile(path, maxBytes, sid));
        WriteProtectedFile(path, (string)request["payload"], maxBytes, sid);
        return Ok();
    }

    private enum CredentialExpectation { Missing = 1, Present = 2 }
    private enum CredentialObservation { NotFound = 1, Found = 2, Error = 3 }

    private static bool MayUseProcessToken(int threadError)
    {
        return threadError == ErrorNoToken;
    }

    private static bool IsAbsentCredentialRead(string status, int? nativeCode)
    {
        return status == "missing" && nativeCode == ErrorNotFound;
    }

    private static bool ProfilePinsMatch(string expectedSid, string expectedAuthenticationId,
        string actualSid, string actualAuthenticationId)
    {
        return expectedSid != null && expectedAuthenticationId != null &&
            Regex.IsMatch(expectedAuthenticationId, @"\A[0-9A-F]{16}\z", RegexOptions.CultureInvariant) &&
            string.Equals(expectedSid, actualSid, StringComparison.Ordinal) &&
            string.Equals(expectedAuthenticationId, actualAuthenticationId, StringComparison.Ordinal);
    }

    private static byte[] CredentialStamp(byte[] blob)
    {
        if (blob == null)
            throw new Failure("invalid");
        using (SHA256 sha256 = SHA256.Create())
            return sha256.ComputeHash(blob);
    }

    private static ProfilePin CurrentProfilePin()
    {
        const uint TokenQuery = 0x0008;
        const int TokenStatisticsClass = 10;
        IntPtr token = IntPtr.Zero;
        try
        {
            if (!OpenThreadToken(GetCurrentThread(), TokenQuery, true, out token))
            {
                int error = Marshal.GetLastWin32Error();
                if (!MayUseProcessToken(error))
                    throw new Failure("denied");
                if (!OpenProcessToken(GetCurrentProcess(), TokenQuery, out token))
                    throw new Failure("denied");
            }
            TokenStatistics statistics;
            int returned;
            int size = Marshal.SizeOf(typeof(TokenStatistics));
            if (!GetTokenInformation(token, TokenStatisticsClass, out statistics, size, out returned))
                throw new Failure("denied");
            if (returned != size)
                throw new Failure("invalid");
            using (WindowsIdentity identity = new WindowsIdentity(token))
            {
                if (identity.User == null)
                    throw new Failure("unavailable", null, null);
                return new ProfilePin {
                    Sid = identity.User.Value,
                    AuthenticationId = unchecked((uint)statistics.AuthenticationId.High).ToString("X8", CultureInfo.InvariantCulture) +
                        statistics.AuthenticationId.Low.ToString("X8", CultureInfo.InvariantCulture)
                };
            }
        }
        finally
        {
            if (token != IntPtr.Zero)
                CloseHandle(token);
        }
    }

    private static void AssertProfilePin(Dictionary<string, object> request)
    {
        ProfilePin actual;
        try
        {
            actual = CurrentProfilePin();
        }
        catch
        {
            throw new Failure("denied");
        }
        if (!ProfilePinsMatch(RequiredString(request, "expectedSid"), RequiredString(request, "authenticationId"),
            actual.Sid, actual.AuthenticationId))
            throw new Failure("denied");
    }

    // This preflight decision does not make a subsequent native write atomic.
    private static bool CanWriteCredential(CredentialExpectation expected, byte[] expectedHash,
        CredentialObservation actual, byte[] actualBlob, bool identityMatches)
    {
        if (!identityMatches)
            return false;
        if (expected == CredentialExpectation.Missing)
            return expectedHash == null && actual == CredentialObservation.NotFound && actualBlob == null;
        if (expected != CredentialExpectation.Present || expectedHash == null || expectedHash.Length != 32 ||
            actual != CredentialObservation.Found || actualBlob == null)
            return false;

        byte[] actualHash = null;
        try
        {
            actualHash = CredentialStamp(actualBlob);
            int difference = 0;
            for (int i = 0; i < 32; i++)
                difference |= expectedHash[i] ^ actualHash[i];
            return difference == 0;
        }
        catch (CryptographicException)
        {
            return false;
        }
        finally
        {
            if (actualHash != null)
                Array.Clear(actualHash, 0, actualHash.Length);
        }
    }

    private static byte[] PairStamp(string username, byte[] password, bool hasUsername, bool hasPassword)
    {
        byte[] name = Utf16.GetBytes(username);
        int prefix = hasUsername && hasPassword ? 0 : 5;
        byte[] data = new byte[prefix + 4 + name.Length + password.Length];
        try
        {
            // The legacy hash remains unchanged when both fields exist.
            if (prefix != 0)
            {
                for (int i = 0; i < 4; i++) data[i] = 255;
                data[4] = hasUsername ? (byte)1 : (byte)2;
            }
            int length = name.Length;
            data[prefix] = (byte)length;
            data[prefix + 1] = (byte)(length >> 8);
            data[prefix + 2] = (byte)(length >> 16);
            data[prefix + 3] = (byte)(length >> 24);
            Buffer.BlockCopy(name, 0, data, prefix + 4, name.Length);
            Buffer.BlockCopy(password, 0, data, prefix + 4 + name.Length, password.Length);
            return CredentialStamp(data);
        }
        finally
        {
            Array.Clear(name, 0, name.Length);
            Array.Clear(data, 0, data.Length);
        }
    }

    private static byte[] ReadPair(string target, out string username, out string password)
    {
        IntPtr pointer = IntPtr.Zero;
        byte[] bytes = null;
        try
        {
            if (!CredRead(target, GenericCredential, 0, out pointer))
                throw NativeFailure(Marshal.GetLastWin32Error(), false);
            if (pointer == IntPtr.Zero) throw new Failure("invalid");
            NativeCredential credential = (NativeCredential)Marshal.PtrToStructure(pointer, typeof(NativeCredential));
            if (credential.CredentialBlobSize > CredentialLimit) throw new Failure("too_large");
            if (credential.Type != GenericCredential || credential.TargetName == IntPtr.Zero ||
                !string.Equals(Marshal.PtrToStringUni(credential.TargetName), target, StringComparison.Ordinal) ||
                credential.Comment == IntPtr.Zero ||
                (credential.CredentialBlobSize % 2) != 0 ||
                (credential.CredentialBlobSize != 0 && credential.CredentialBlob == IntPtr.Zero))
                throw new Failure("invalid");
            string comment = Marshal.PtrToStringUni(credential.Comment);
            bool hasUsername = comment == PairComment || comment == PairComment + "/username";
            bool hasPassword = comment == PairComment || comment == PairComment + "/password";
            if (!hasUsername && !hasPassword) throw new Failure("invalid");
            string nativeUsername = credential.UserName == IntPtr.Zero ? "" : Marshal.PtrToStringUni(credential.UserName);
            if (nativeUsername == null || nativeUsername.Length > 513 || (!hasUsername && nativeUsername.Length != 0) ||
                (!hasPassword && credential.CredentialBlobSize != 0)) throw new Failure("invalid");
            Utf16.GetByteCount(nativeUsername);
            bytes = new byte[(int)credential.CredentialBlobSize];
            if (bytes.Length != 0) Marshal.Copy(credential.CredentialBlob, bytes, 0, bytes.Length);
            username = hasUsername ? nativeUsername : null;
            password = hasPassword ? Utf16.GetString(bytes) : null;
            return PairStamp(nativeUsername, bytes, hasUsername, hasPassword);
        }
        finally
        {
            if (bytes != null) Array.Clear(bytes, 0, bytes.Length);
            if (pointer != IntPtr.Zero) CredFree(pointer);
        }
    }

    private static bool EqualPairStamp(byte[] actual, byte[] expected)
    {
        if (actual == null || expected == null || actual.Length != 32 || expected.Length != 32) return false;
        int difference = 0;
        for (int i = 0; i < 32; i++) difference |= actual[i] ^ expected[i];
        return difference == 0;
    }

    private static void DeleteGuardedPair(Dictionary<string, object> request)
    {
        string target = RequiredString(request, "target");
        string stamp = RequiredString(request, "expectedStamp");
        byte[] expected = new byte[32];
        byte[] observed = null;
        try
        {
            for (int i = 0; i < expected.Length; i++)
                expected[i] = byte.Parse(stamp.Substring(i * 2, 2), NumberStyles.HexNumber, CultureInfo.InvariantCulture);
            AssertProfilePin(request);
            string username;
            string password;
            observed = ReadPair(target, out username, out password);
            if (!EqualPairStamp(observed, expected)) throw new Failure("denied");
            AssertProfilePin(request);
            if (!CredDelete(target, GenericCredential, 0)) throw NativeFailure(Marshal.GetLastWin32Error(), false);
            AssertProfilePin(request);
        }
        finally
        {
            Array.Clear(expected, 0, expected.Length);
            if (observed != null) Array.Clear(observed, 0, observed.Length);
        }
    }

    private static void WriteGuardedPair(Dictionary<string, object> request)
    {
        string target = RequiredString(request, "target");
        bool hasUsername = request.ContainsKey("username");
        bool hasPassword = request.ContainsKey("password");
        string username = hasUsername ? RequiredString(request, "username") : "";
        string stamp = RequiredString(request, "expectedStamp");
        byte[] bytes = Utf16.GetBytes(hasPassword ? RequiredString(request, "password") : "");
        byte[] expected = null;
        byte[] observed = null;
        byte[] written = null;
        IntPtr targetPointer = IntPtr.Zero;
        IntPtr usernamePointer = IntPtr.Zero;
        IntPtr commentPointer = IntPtr.Zero;
        IntPtr blob = IntPtr.Zero;
        try
        {
            if (stamp != "missing")
            {
                expected = new byte[32];
                for (int i = 0; i < expected.Length; i++)
                    expected[i] = byte.Parse(stamp.Substring(i * 2, 2), NumberStyles.HexNumber, CultureInfo.InvariantCulture);
            }
            written = PairStamp(username, bytes, hasUsername, hasPassword);
            targetPointer = Marshal.StringToHGlobalUni(target);
            if (hasUsername) usernamePointer = Marshal.StringToHGlobalUni(username);
            commentPointer = Marshal.StringToHGlobalUni(hasUsername && hasPassword ? PairComment :
                PairComment + (hasUsername ? "/username" : "/password"));
            if (bytes.Length != 0)
            {
                blob = Marshal.AllocHGlobal(bytes.Length);
                Marshal.Copy(bytes, 0, blob, bytes.Length);
            }
            NativeCredential credential = new NativeCredential();
            credential.Type = GenericCredential;
            credential.TargetName = targetPointer;
            credential.UserName = usernamePointer;
            credential.Comment = commentPointer;
            credential.CredentialBlobSize = (uint)bytes.Length;
            credential.CredentialBlob = blob;
            credential.Persist = LocalMachinePersistence;
            AssertProfilePin(request);
            string currentUsername;
            string currentPassword;
            try
            {
                observed = ReadPair(target, out currentUsername, out currentPassword);
            }
            catch (Failure failure)
            {
                if (!IsAbsentCredentialRead(failure.Status, failure.NativeCode)) throw;
            }
            if (expected == null ? observed != null : !EqualPairStamp(observed, expected))
                throw new Failure("denied");
            AssertProfilePin(request);
            // Credential Manager does not provide atomic compare-and-write.
            if (!CredWrite(ref credential, 0)) throw NativeFailure(Marshal.GetLastWin32Error(), false);
            AssertProfilePin(request);
            if (observed != null) Array.Clear(observed, 0, observed.Length);
            observed = ReadPair(target, out currentUsername, out currentPassword);
            AssertProfilePin(request);
            if (!EqualPairStamp(observed, written)) throw new Failure("denied");
        }
        finally
        {
            if (expected != null) Array.Clear(expected, 0, expected.Length);
            if (observed != null) Array.Clear(observed, 0, observed.Length);
            if (written != null) Array.Clear(written, 0, written.Length);
            if (blob != IntPtr.Zero)
            {
                for (int i = 0; i < bytes.Length; i++) Marshal.WriteByte(blob, i, 0);
                Marshal.FreeHGlobal(blob);
            }
            if (usernamePointer != IntPtr.Zero)
            {
                for (int i = 0; i < (username.Length + 1) * 2; i++) Marshal.WriteByte(usernamePointer, i, 0);
                Marshal.FreeHGlobal(usernamePointer);
            }
            if (commentPointer != IntPtr.Zero) Marshal.FreeHGlobal(commentPointer);
            if (targetPointer != IntPtr.Zero) Marshal.FreeHGlobal(targetPointer);
            Array.Clear(bytes, 0, bytes.Length);
        }
    }

    private static string ReadCredential(string target)
    {
        IntPtr pointer = IntPtr.Zero;
        byte[] bytes = null;
        try
        {
            if (!CredRead(target, GenericCredential, 0, out pointer))
                throw NativeFailure(Marshal.GetLastWin32Error(), false);
            if (pointer == IntPtr.Zero)
                throw new Failure("invalid");
            NativeCredential credential = (NativeCredential)Marshal.PtrToStructure(pointer, typeof(NativeCredential));
            if (credential.CredentialBlobSize > CredentialLimit)
                throw new Failure("too_large");
            if (credential.Type != GenericCredential ||
                (credential.CredentialBlobSize != 0 && credential.CredentialBlob == IntPtr.Zero))
                throw new Failure("invalid");
            bytes = new byte[(int)credential.CredentialBlobSize];
            if (bytes.Length != 0)
                Marshal.Copy(credential.CredentialBlob, bytes, 0, bytes.Length);
            return Utf8.GetString(bytes);
        }
        finally
        {
            if (bytes != null)
                Array.Clear(bytes, 0, bytes.Length);
            if (pointer != IntPtr.Zero)
                CredFree(pointer);
        }
    }

    private static string ReadStampedCredential(string target, out byte[] hash)
    {
        byte[] bytes = null;
        hash = null;
        try
        {
            bytes = ReadProfileBlob(target);
            string payload = Utf8.GetString(bytes);
            ValidateProfilePayload(target, payload);
            hash = CredentialStamp(bytes);
            return payload;
        }
        finally
        {
            if (bytes != null)
                Array.Clear(bytes, 0, bytes.Length);
        }
    }

    private static byte[] ReadProfileBlob(string target)
    {
        IntPtr pointer = IntPtr.Zero;
        try
        {
            if (!CredRead(target, GenericCredential, 0, out pointer))
                throw NativeFailure(Marshal.GetLastWin32Error(), false);
            if (pointer == IntPtr.Zero)
                throw new Failure("invalid");
            NativeCredential credential = (NativeCredential)Marshal.PtrToStructure(pointer, typeof(NativeCredential));
            if (credential.CredentialBlobSize > CredentialLimit)
                throw new Failure("too_large");
            if (credential.Type != GenericCredential || credential.TargetName == IntPtr.Zero ||
                !string.Equals(Marshal.PtrToStringUni(credential.TargetName), target, StringComparison.Ordinal) ||
                (credential.CredentialBlobSize != 0 && credential.CredentialBlob == IntPtr.Zero))
                throw new Failure("invalid");
            byte[] bytes = new byte[(int)credential.CredentialBlobSize];
            try
            {
                if (bytes.Length != 0)
                    Marshal.Copy(credential.CredentialBlob, bytes, 0, bytes.Length);
                return bytes;
            }
            catch
            {
                Array.Clear(bytes, 0, bytes.Length);
                throw;
            }
        }
        finally
        {
            if (pointer != IntPtr.Zero)
                CredFree(pointer);
        }
    }

    private static void ValidateProfilePayload(string target, string payload)
    {
        if (Utf8.GetByteCount(payload) > CredentialLimit)
            throw new Failure("too_large");
        new RequestParser(payload).ParseProfile(target.Split('/')[2]);
    }

    private static void DeleteGuardedCredential(Dictionary<string, object> request)
    {
        string target = RequiredString(request, "target");
        string stamp = RequiredString(request, "expectedStamp");
        byte[] expectedHash = new byte[32];
        byte[] observed = null;
        try
        {
            for (int i = 0; i < expectedHash.Length; i++)
                expectedHash[i] = byte.Parse(stamp.Substring(i * 2, 2), NumberStyles.HexNumber, CultureInfo.InvariantCulture);
            AssertProfilePin(request);
            observed = ReadProfileBlob(target);
            ValidateProfilePayload(target, Utf8.GetString(observed));
            if (!CanWriteCredential(CredentialExpectation.Present, expectedHash, CredentialObservation.Found, observed, true))
                throw new Failure("denied");
            AssertProfilePin(request);
            // Windows Credential Manager does not offer atomic compare-and-delete.
            if (!CredDelete(target, GenericCredential, 0))
                throw NativeFailure(Marshal.GetLastWin32Error(), false);
            AssertProfilePin(request);
        }
        finally
        {
            Array.Clear(expectedHash, 0, expectedHash.Length);
            if (observed != null) Array.Clear(observed, 0, observed.Length);
        }
    }

    private static void WriteGuardedCredential(Dictionary<string, object> request)
    {
        string target = RequiredString(request, "target");
        string payload = RequiredString(request, "payload");
        string stamp = RequiredString(request, "expectedStamp");
        ValidateProfilePayload(target, payload);
        byte[] bytes = Utf8.GetBytes(payload);
        byte[] expectedHash = null;
        byte[] writtenHash = null;
        byte[] observed = null;
        IntPtr targetPointer = IntPtr.Zero;
        IntPtr blob = IntPtr.Zero;
        try
        {
            CredentialExpectation expected = stamp == "missing" ? CredentialExpectation.Missing : CredentialExpectation.Present;
            if (expected == CredentialExpectation.Present)
            {
                expectedHash = new byte[32];
                for (int i = 0; i < expectedHash.Length; i++)
                    expectedHash[i] = byte.Parse(stamp.Substring(i * 2, 2), NumberStyles.HexNumber, CultureInfo.InvariantCulture);
            }
            writtenHash = CredentialStamp(bytes);
            targetPointer = Marshal.StringToHGlobalUni(target);
            if (bytes.Length != 0)
            {
                blob = Marshal.AllocHGlobal(bytes.Length);
                Marshal.Copy(bytes, 0, blob, bytes.Length);
            }
            NativeCredential credential = new NativeCredential();
            credential.Type = GenericCredential;
            credential.TargetName = targetPointer;
            credential.CredentialBlobSize = (uint)bytes.Length;
            credential.CredentialBlob = blob;
            credential.Persist = LocalMachinePersistence;
            AssertProfilePin(request);
            CredentialObservation observation;
            try
            {
                observed = ReadProfileBlob(target);
                ValidateProfilePayload(target, Utf8.GetString(observed));
                observation = CredentialObservation.Found;
            }
            catch (Failure failure)
            {
                if (!IsAbsentCredentialRead(failure.Status, failure.NativeCode))
                    throw;
                observation = CredentialObservation.NotFound;
            }
            if (!CanWriteCredential(expected, expectedHash, observation, observed, true))
                throw new Failure("denied");
            AssertProfilePin(request);
            // Native credential writes are upserts; another process can race this final check.
            if (!CredWrite(ref credential, 0))
                throw NativeFailure(Marshal.GetLastWin32Error(), false);
            AssertProfilePin(request);
            if (observed != null)
            {
                Array.Clear(observed, 0, observed.Length);
                observed = null;
            }
            observed = ReadProfileBlob(target);
            ValidateProfilePayload(target, Utf8.GetString(observed));
            AssertProfilePin(request);
            if (!CanWriteCredential(CredentialExpectation.Present, writtenHash, CredentialObservation.Found, observed, true))
                throw new Failure("denied");
        }
        finally
        {
            if (observed != null) Array.Clear(observed, 0, observed.Length);
            if (expectedHash != null) Array.Clear(expectedHash, 0, expectedHash.Length);
            if (writtenHash != null) Array.Clear(writtenHash, 0, writtenHash.Length);
            if (blob != IntPtr.Zero)
            {
                for (int i = 0; i < bytes.Length; i++) Marshal.WriteByte(blob, i, 0);
                Marshal.FreeHGlobal(blob);
            }
            if (targetPointer != IntPtr.Zero) Marshal.FreeHGlobal(targetPointer);
            Array.Clear(bytes, 0, bytes.Length);
        }
    }

    private static string[] EnumerateCredentialIds(string kind, bool strict)
    {
        string prefix = "AutoCode/v1/" + kind + "/";
        IntPtr credentials = IntPtr.Zero;
        uint count = 0;
        try
        {
            // Strict inventory must not rely on native prefix-filter case matching.
            bool success = CredEnumerate(strict ? null : prefix + "*", 0, out count, out credentials);
            int error = success ? 0 : Marshal.GetLastWin32Error();
            return ClassifyCredentialIds(kind, strict, success, error, count, credentials);
        }
        finally
        {
            if (credentials != IntPtr.Zero)
                CredFree(credentials);
        }
    }

    private static string[] ClassifyCredentialIds(string kind, bool strict, bool success, int error, uint count, IntPtr credentials)
    {
        return ClassifyCredentialIdsForVersion(kind, strict, success, error, count, credentials, "v1");
    }

    private static string[] EnumeratePairCredentialIds(string kind)
    {
        IntPtr credentials = IntPtr.Zero;
        uint count = 0;
        try
        {
            bool success = CredEnumerate(null, 0, out count, out credentials);
            int error = success ? 0 : Marshal.GetLastWin32Error();
            return ClassifyCredentialIdsForVersion(kind, true, success, error, count, credentials, "v2");
        }
        finally
        {
            if (credentials != IntPtr.Zero) CredFree(credentials);
        }
    }

    private static string[] ClassifyCredentialIdsForVersion(string kind, bool strict, bool success, int error, uint count, IntPtr credentials, string version)
    {
        const int MaximumCredentials = 4096;
        string prefix = "AutoCode/" + version + "/" + kind + "/";
        if (!success)
        {
            if (error == 1168)
                return new string[0];
            throw NativeFailure(error, false);
        }
        if (count > MaximumCredentials || (count != 0 && credentials == IntPtr.Zero))
            throw new Failure("too_large");
        if (count == 0)
            return new string[0];

        List<string> ids = new List<string>();
        HashSet<string> seen = new HashSet<string>(StringComparer.Ordinal);
        int totalBytes = 0;
        for (int index = 0; index < (int)count; index++)
        {
            IntPtr credentialPointer = Marshal.ReadIntPtr(credentials, index * IntPtr.Size);
            if (credentialPointer == IntPtr.Zero)
                throw new Failure("invalid");
            NativeCredential credential = (NativeCredential)Marshal.PtrToStructure(credentialPointer, typeof(NativeCredential));
            if (credential.TargetName == IntPtr.Zero)
            {
                if (strict)
                    throw new Failure("invalid");
                continue;
            }
            string target = Marshal.PtrToStringUni(credential.TargetName);
            if (strict)
            {
                if (target == null)
                    throw new Failure("invalid");
                if (!target.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
                    continue;
                if (credential.Type != GenericCredential || !target.StartsWith(prefix, StringComparison.Ordinal))
                    throw new Failure("invalid");
            }
            if (credential.Type != GenericCredential)
                continue;
            if (target == null || !target.StartsWith(prefix, StringComparison.Ordinal))
                continue;
            string id = target.Substring(prefix.Length);
            if (!Regex.IsMatch(id, @"\A[A-Z0-9_]+\z", RegexOptions.CultureInvariant) || !seen.Add(id))
            {
                if (strict)
                    throw new Failure("invalid");
                continue;
            }
            totalBytes += Utf8.GetByteCount(id) + 8;
            if (totalBytes > ProtocolLimit - 4096)
                throw new Failure("too_large");
            ids.Add(id);
        }
        return ids.ToArray();
    }

    private static void WriteCredential(string target, string payload)
    {
        if (Utf8.GetByteCount(payload) > CredentialLimit)
            throw new Failure("too_large");
        byte[] bytes = Utf8.GetBytes(payload);
        IntPtr targetPointer = IntPtr.Zero;
        IntPtr blob = IntPtr.Zero;
        try
        {
            targetPointer = Marshal.StringToHGlobalUni(target);
            if (bytes.Length != 0)
            {
                blob = Marshal.AllocHGlobal(bytes.Length);
                Marshal.Copy(bytes, 0, blob, bytes.Length);
            }
            NativeCredential credential = new NativeCredential();
            credential.Type = GenericCredential;
            credential.TargetName = targetPointer;
            credential.CredentialBlobSize = (uint)bytes.Length;
            credential.CredentialBlob = blob;
            // Persistence 2 survives logoff on this machine but remains scoped to the effective user's credential set.
            credential.Persist = LocalMachinePersistence;
            if (!CredWrite(ref credential, 0))
                throw NativeFailure(Marshal.GetLastWin32Error(), false);
        }
        finally
        {
            if (blob != IntPtr.Zero)
            {
                for (int i = 0; i < bytes.Length; i++)
                    Marshal.WriteByte(blob, i, 0);
                Marshal.FreeHGlobal(blob);
            }
            if (targetPointer != IntPtr.Zero)
                Marshal.FreeHGlobal(targetPointer);
            Array.Clear(bytes, 0, bytes.Length);
        }
    }

    private static PathPlan ValidatePath(string supplied)
    {
        // The trusted caller chooses the credential location; project files/configuration never choose it here.
        if (supplied.Length < 4 || supplied.Length > PathLimit ||
            !((supplied[0] >= 'A' && supplied[0] <= 'Z') || (supplied[0] >= 'a' && supplied[0] <= 'z')) ||
            supplied[1] != ':' || supplied[2] != '\\' || supplied.IndexOf('/') >= 0)
            throw new Failure("invalid");
        string[] components = supplied.Substring(3).Split('\\');
        if (components.Length < 2)
            throw new Failure("invalid");
        foreach (string component in components)
            ValidateComponent(component);
        string canonical;
        try
        {
            canonical = Path.GetFullPath(supplied);
        }
        catch (ArgumentException)
        {
            throw new Failure("invalid");
        }
        catch (NotSupportedException)
        {
            throw new Failure("invalid");
        }
        catch (PathTooLongException)
        {
            throw new Failure("invalid");
        }
        if (canonical.Length > PathLimit || !string.Equals(canonical, supplied, StringComparison.OrdinalIgnoreCase))
            throw new Failure("invalid");
        string root = canonical.Substring(0, 3);
        DriveType drive = (DriveType)GetDriveType(root);
        if (drive == DriveType.NoRootDirectory)
            throw new Failure("missing", null, null);
        if (drive != DriveType.Removable && drive != DriveType.Fixed && drive != DriveType.CDRom && drive != DriveType.Ram)
            throw new Failure("denied");
        PathPlan plan = new PathPlan();
        plan.FullPath = canonical;
        plan.Root = root;
        plan.Parent = Path.GetDirectoryName(canonical);
        plan.Components = canonical.Substring(3).Split('\\');
        return plan;
    }

    private static void ValidateComponent(string component)
    {
        if (component.Length == 0 || component.Length > 255 || component == "." || component == ".." ||
            component[component.Length - 1] == '.' || component[component.Length - 1] == ' ')
            throw new Failure("invalid");
        foreach (char character in component)
        {
            if (character < 32 || "<>:\"/\\|?*".IndexOf(character) >= 0)
                throw new Failure("invalid");
        }
        int dot = component.IndexOf('.');
        string stem = (dot < 0 ? component : component.Substring(0, dot)).TrimEnd(' ');
        stem = stem.ToUpperInvariant();
        if (stem == "CON" || stem == "PRN" || stem == "AUX" || stem == "NUL" ||
            stem == "CLOCK$" || stem == "CONIN$" || stem == "CONOUT$")
            throw new Failure("invalid");
        if (stem.Length == 4 && (stem.StartsWith("COM", StringComparison.Ordinal) || stem.StartsWith("LPT", StringComparison.Ordinal)))
        {
            char number = stem[3];
            if ((number >= '1' && number <= '9') || number == '\u00b9' || number == '\u00b2' || number == '\u00b3')
                throw new Failure("invalid");
        }
    }

    private static PinnedPath PinParents(PathPlan path, bool create, SecurityIdentifier sid)
    {
        PinnedPath pinned = new PinnedPath();
        try
        {
            AddDirectory(pinned, OpenPath(path.Root, ReadAttributes), false, sid);
            VerifyVolumeRoot(pinned.Directories[0].Handle);
            string current = path.Root;
            for (int i = 0; i < path.Components.Length - 1; i++)
            {
                current = Path.Combine(current, path.Components[i]);
                bool strict = i == path.Components.Length - 2;
                SafeFileHandle handle = null;
                try
                {
                    handle = OpenPath(current, ReadAttributes | (strict ? ReadControl : 0));
                }
                catch (Failure failure)
                {
                    if (!create || failure.Status != "missing")
                        throw;
                    pinned.Verify(sid);
                    CreateProtectedDirectory(current, sid);
                    strict = true;
                    handle = OpenPath(current, ReadAttributes | ReadControl);
                }
                AddDirectory(pinned, handle, strict, sid);
            }
            pinned.Verify(sid);
            return pinned;
        }
        catch
        {
            pinned.Dispose();
            throw;
        }
    }

    private static void AddDirectory(PinnedPath pinned, SafeFileHandle handle, bool strict, SecurityIdentifier sid)
    {
        try
        {
            VerifyDirectory(handle, strict, sid);
            pinned.Directories.Add(new PinnedDirectory(handle, strict));
        }
        catch
        {
            handle.Dispose();
            throw;
        }
    }

    private static SafeFileHandle OpenPath(string path, uint access, bool file = false)
    {
        Trace(file ? "file-open-before" : "parent-open-before");
        // Denying write/delete sharing pins names and blocks new reparse-point writers throughout handle lifetime.
        SafeFileHandle handle = CreateFile(path, access, ShareRead, IntPtr.Zero, OpenExisting,
            OpenReparsePoint | BackupSemantics, IntPtr.Zero);
        if (handle.IsInvalid)
        {
            int error = Marshal.GetLastWin32Error();
            handle.Dispose();
            throw NativeFailure(error, true);
        }
        Trace(file ? "file-open-after" : "parent-open-after");
        return handle;
    }

    private static void VerifyVolumeRoot(SafeFileHandle handle)
    {
        Trace("parent-verify-before");
        // A SUBST drive into a directory would otherwise hide unpinned ancestors behind its drive root.
        StringBuilder path = new StringBuilder(PathLimit + 1);
        uint length = GetFinalPathNameByHandle(handle, path, (uint)path.Capacity, VolumeNameGuid);
        if (length == 0)
            throw NativeFailure(Marshal.GetLastWin32Error(), true);
        if (length >= path.Capacity)
            throw new Failure("denied");
        string name = path.ToString();
        const string prefix = @"\\?\Volume{";
        const int guidLength = 36;
        Guid volume;
        if (name.Length != prefix.Length + guidLength + 2 ||
            !name.StartsWith(prefix, StringComparison.OrdinalIgnoreCase) ||
            !name.EndsWith(@"}\", StringComparison.Ordinal) ||
            !Guid.TryParse(name.Substring(prefix.Length, guidLength), out volume))
            throw new Failure("denied");
        Trace("parent-verify-after");
    }

    private static HandleInformation InspectHandle(SafeFileHandle handle, bool directory)
    {
        HandleInformation information;
        if (!GetFileInformationByHandle(handle, out information))
            throw NativeFailure(Marshal.GetLastWin32Error(), true);
        if ((information.FileAttributes & (AttributeReparsePoint | AttributeDevice)) != 0 ||
            ((information.FileAttributes & AttributeDirectory) != 0) != directory)
            throw new Failure("denied");
        uint type = GetFileType(handle);
        if (type == 0)
        {
            int error = Marshal.GetLastWin32Error();
            if (error != 0)
                throw NativeFailure(error, true);
        }
        if (type != DiskFile)
            throw new Failure("denied");
        return information;
    }

    private static void VerifyDirectory(SafeFileHandle handle, bool strict, SecurityIdentifier sid)
    {
        Trace("parent-verify-before");
        InspectHandle(handle, true);
        if (strict)
            VerifySecurity(handle, true, sid);
        Trace("parent-verify-after");
    }

    private static HandleInformation VerifyFile(SafeFileHandle handle, int maxBytes, SecurityIdentifier sid)
    {
        HandleInformation information = InspectHandle(handle, false);
        VerifySecurity(handle, false, sid);
        if (information.Size > (ulong)maxBytes)
            throw new Failure("too_large");
        return information;
    }

    private static void VerifySecurity(SafeFileHandle handle, bool directory, SecurityIdentifier sid)
    {
        IntPtr owner;
        IntPtr group;
        IntPtr dacl;
        IntPtr sacl;
        IntPtr descriptor = IntPtr.Zero;
        try
        {
            uint error = GetSecurityInfo(handle, FileObject, OwnerAndDacl, out owner, out group, out dacl, out sacl, out descriptor);
            if (error != 0)
                throw NativeFailure((int)error, true);
            if (descriptor == IntPtr.Zero || owner == IntPtr.Zero || dacl == IntPtr.Zero)
                throw new Failure("denied");
            uint length = GetSecurityDescriptorLength(descriptor);
            if (length < 20 || length > 65536)
                throw new Failure("denied");
            byte[] bytes = new byte[(int)length];
            Marshal.Copy(descriptor, bytes, 0, bytes.Length);
            RawSecurityDescriptor security;
            try
            {
                security = new RawSecurityDescriptor(bytes, 0);
            }
            catch (ArgumentException)
            {
                throw new Failure("denied");
            }
            ControlFlags required = ControlFlags.DiscretionaryAclPresent | ControlFlags.DiscretionaryAclProtected;
            if (security.Owner == null || !sid.Equals(security.Owner) ||
                (security.ControlFlags & required) != required ||
                security.DiscretionaryAcl == null || security.DiscretionaryAcl.Count != 1)
                throw new Failure("denied");
            CommonAce ace = security.DiscretionaryAcl[0] as CommonAce;
            if (ace == null || ace.AceType != AceType.AccessAllowed || ace.IsCallback || ace.OpaqueLength != 0 ||
                !sid.Equals(ace.SecurityIdentifier) || ace.AccessMask != (int)FileSystemRights.FullControl)
                throw new Failure("denied");
            AceFlags inheritance = AceFlags.ObjectInherit | AceFlags.ContainerInherit;
            if (ace.AceFlags != AceFlags.None && (!directory || ace.AceFlags != inheritance))
                throw new Failure("denied");
        }
        finally
        {
            if (descriptor != IntPtr.Zero)
                LocalFree(descriptor);
        }
    }

    private static DirectorySecurity OwnerDirectorySecurity(SecurityIdentifier sid)
    {
        DirectorySecurity security = new DirectorySecurity();
        security.SetOwner(sid);
        security.SetAccessRuleProtection(true, false);
        security.AddAccessRule(new FileSystemAccessRule(sid, FileSystemRights.FullControl,
            InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit, PropagationFlags.None, AccessControlType.Allow));
        return security;
    }

    private static FileSecurity OwnerFileSecurity(SecurityIdentifier sid)
    {
        FileSecurity security = new FileSecurity();
        security.SetOwner(sid);
        security.SetAccessRuleProtection(true, false);
        security.AddAccessRule(new FileSystemAccessRule(sid, FileSystemRights.FullControl, AccessControlType.Allow));
        return security;
    }

    private static void CreateProtectedDirectory(string path, SecurityIdentifier sid)
    {
        byte[] descriptor = OwnerDirectorySecurity(sid).GetSecurityDescriptorBinaryForm();
        IntPtr memory = Marshal.AllocHGlobal(descriptor.Length);
        try
        {
            Marshal.Copy(descriptor, 0, memory, descriptor.Length);
            SecurityAttributes attributes = new SecurityAttributes();
            attributes.Length = Marshal.SizeOf(typeof(SecurityAttributes));
            attributes.SecurityDescriptor = memory;
            if (!CreateDirectory(path, ref attributes))
            {
                int error = Marshal.GetLastWin32Error();
                if (error != ErrorAlreadyExists)
                    throw NativeFailure(error, true);
            }
        }
        finally
        {
            Marshal.FreeHGlobal(memory);
        }
    }

    private static string ReadProtectedFile(PathPlan path, int maxBytes, SecurityIdentifier sid)
    {
        using (PinnedPath pinned = PinParents(path, false, sid))
        using (SafeFileHandle handle = OpenPath(path.FullPath, GenericRead | ReadControl, true))
        {
            VerifyFile(handle, maxBytes, sid);
            pinned.Verify(sid);
            byte[] bytes = new byte[maxBytes + 1];
            try
            {
                int length = 0;
                Trace("file-read-before");
                // A one-byte stream buffer prevents read-ahead beyond the explicit maxBytes + 1 budget.
                using (FileStream stream = new FileStream(handle, FileAccess.Read, 1, false))
                {
                    while (length < bytes.Length)
                    {
                        int count = stream.Read(bytes, length, Math.Min(BufferSize, bytes.Length - length));
                        if (count == 0)
                            break;
                        length += count;
                    }
                    Trace("file-read-after");
                    if (length > maxBytes)
                        throw new Failure("too_large");
                    HandleInformation information = VerifyFile(handle, maxBytes, sid);
                    if (information.Size != (ulong)length)
                        throw new Failure("failed");
                    pinned.Verify(sid);
                    return Utf8.GetString(bytes, 0, length);
                }
            }
            finally
            {
                Array.Clear(bytes, 0, bytes.Length);
            }
        }
    }

    private static SafeFileHandle OpenDestination(PathPlan path, int maxBytes, SecurityIdentifier sid)
    {
        SafeFileHandle handle;
        try
        {
            handle = OpenPath(path.FullPath, ReadAttributes | ReadControl, true);
        }
        catch (Failure failure)
        {
            if (failure.Status == "missing")
                return null;
            throw;
        }
        try
        {
            VerifyFile(handle, maxBytes, sid);
            return handle;
        }
        catch
        {
            handle.Dispose();
            throw;
        }
    }

    private static bool IsAbsentProfileFileRead(string status, int? nativeCode)
    {
        return status == "missing" && nativeCode == ErrorFileNotFound;
    }

    private static SafeFileHandle AcquireProfileFileLock(PathPlan path, SecurityIdentifier sid, string name)
    {
        string lockPath = Path.Combine(path.Parent, name);
        if (lockPath.Length > PathLimit)
            throw new Failure("invalid");
        byte[] descriptor = OwnerFileSecurity(sid).GetSecurityDescriptorBinaryForm();
        IntPtr memory = Marshal.AllocHGlobal(descriptor.Length);
        IntPtr attributesPointer = IntPtr.Zero;
        try
        {
            Marshal.Copy(descriptor, 0, memory, descriptor.Length);
            SecurityAttributes attributes = new SecurityAttributes();
            attributes.Length = Marshal.SizeOf(typeof(SecurityAttributes));
            attributes.SecurityDescriptor = memory;
            attributes.InheritHandle = false;
            attributesPointer = Marshal.AllocHGlobal(attributes.Length);
            Marshal.StructureToPtr(attributes, attributesPointer, false);
            SafeFileHandle handle = CreateFile(lockPath, DeleteAccess | ReadControl | ReadAttributes, 0,
                attributesPointer, CreateNew, OpenReparsePoint | DeleteOnClose, IntPtr.Zero);
            if (handle.IsInvalid)
            {
                int error = Marshal.GetLastWin32Error();
                handle.Dispose();
                if (error == ErrorFileExists || error == ErrorAlreadyExists)
                    throw new Failure("locked");
                throw NativeFailure(error, true);
            }
            try
            {
                VerifyFile(handle, 0, sid);
                return handle;
            }
            catch
            {
                handle.Dispose();
                throw;
            }
        }
        finally
        {
            if (attributesPointer != IntPtr.Zero) Marshal.FreeHGlobal(attributesPointer);
            Marshal.FreeHGlobal(memory);
        }
    }

    private static byte[] ReadGuardedProfileFile(PathPlan path, PinnedPath pinned, SecurityIdentifier sid)
    {
        SafeFileHandle handle;
        try
        {
            handle = OpenPath(path.FullPath, GenericRead | ReadControl, true);
        }
        catch (Failure failure)
        {
            if (IsAbsentProfileFileRead(failure.Status, failure.NativeCode))
                return null;
            throw;
        }
        using (handle)
        {
            VerifyFile(handle, FileLimit, sid);
            pinned.Verify(sid);
            byte[] buffer = new byte[FileLimit + 1];
            try
            {
                int length = 0;
                using (FileStream stream = new FileStream(handle, FileAccess.Read, 1, false))
                {
                    while (length < buffer.Length)
                    {
                        int count = stream.Read(buffer, length, Math.Min(BufferSize, buffer.Length - length));
                        if (count == 0) break;
                        length += count;
                    }
                    if (length > FileLimit) throw new Failure("too_large");
                    if (VerifyFile(handle, FileLimit, sid).Size != (ulong)length) throw new Failure("failed");
                    pinned.Verify(sid);
                    byte[] result = new byte[length];
                    Buffer.BlockCopy(buffer, 0, result, 0, length);
                    return result;
                }
            }
            finally
            {
                Array.Clear(buffer, 0, buffer.Length);
            }
        }
    }

    private static void ExecuteProfileFileTransaction(Action verifyPin, Func<IDisposable> acquireLock,
        Func<byte[]> read, Action stage, Action commit, Action cleanup, CredentialExpectation expected, byte[] expectedHash)
    {
        verifyPin();
        using (IDisposable ownedLock = acquireLock())
        {
            if (ownedLock == null) throw new Failure("failed");
            byte[] current = null;
            try
            {
                verifyPin();
                current = read();
                CredentialObservation observation = current == null ? CredentialObservation.NotFound : CredentialObservation.Found;
                if (!CanWriteCredential(expected, expectedHash, observation, current, true))
                    throw new Failure("denied");
                stage();
                verifyPin();
                commit();
            }
            finally
            {
                if (current != null) Array.Clear(current, 0, current.Length);
                cleanup();
            }
        }
    }

    private static PathPlan ValidateProfileFilePath(Dictionary<string, object> request)
    {
        PathPlan path = ValidatePath(RequiredString(request, "path"));
        if (!string.Equals(Path.GetFileName(path.FullPath), "profiles.json", StringComparison.OrdinalIgnoreCase) ||
            !string.Equals(Path.GetFileName(path.Parent), "credentials", StringComparison.OrdinalIgnoreCase))
            throw new Failure("invalid");
        return path;
    }

    private static Dictionary<string, object> ReadStampedProfileFile(Dictionary<string, object> request, SecurityIdentifier sid)
    {
        return ReadStampedFile(request, sid, ValidateProfileFilePath(request));
    }

    private static Dictionary<string, object> ReadStampedFile(Dictionary<string, object> request, SecurityIdentifier sid, PathPlan path)
    {
        AssertProfilePin(request);
        byte[] bytes = null;
        byte[] hash = null;
        try
        {
            try
            {
                using (PinnedPath pinned = PinParents(path, false, sid))
                    bytes = ReadGuardedProfileFile(path, pinned, sid);
            }
            catch (Failure failure)
            {
                AssertProfilePin(request);
                if (!IsAbsentProfileFileRead(failure.Status, failure.NativeCode))
                    throw;
            }
            AssertProfilePin(request);
            if (bytes == null)
                return FailureResponse(new Failure("missing", null, ErrorFileNotFound));
            hash = CredentialStamp(bytes);
            AssertProfilePin(request);
            Dictionary<string, object> result = WithPayload(Convert.ToBase64String(bytes));
            result.Add("stamp", BitConverter.ToString(hash).Replace("-", ""));
            return result;
        }
        finally
        {
            if (bytes != null) Array.Clear(bytes, 0, bytes.Length);
            if (hash != null) Array.Clear(hash, 0, hash.Length);
        }
    }

    private static void WriteGuardedProfileFile(Dictionary<string, object> request, SecurityIdentifier sid, bool config)
    {
        AssertProfilePin(request);
        PathPlan path = config ? ValidatePath(RequiredString(request, "path")) : ValidateProfileFilePath(request);
        if (config && !string.Equals(Path.GetFileName(path.FullPath), "autocode.jsonc", StringComparison.OrdinalIgnoreCase))
            throw new Failure("invalid");
        string payload = RequiredString(request, "payload");
        byte[] bytes;
        try { bytes = Convert.FromBase64String(payload); }
        catch (FormatException) { throw new Failure("invalid"); }
        byte[] expectedHash = null;
        try
        {
            if (bytes.Length > FileLimit) throw new Failure("too_large");
            if (!string.Equals(Convert.ToBase64String(bytes), payload, StringComparison.Ordinal)) throw new Failure("invalid");
            string stamp = RequiredString(request, "expectedStamp");
            CredentialExpectation expected = stamp == "missing" ? CredentialExpectation.Missing : CredentialExpectation.Present;
            if (expected == CredentialExpectation.Present)
            {
                expectedHash = new byte[32];
                for (int i = 0; i < expectedHash.Length; i++)
                    expectedHash[i] = byte.Parse(stamp.Substring(i * 2, 2), NumberStyles.HexNumber, CultureInfo.InvariantCulture);
            }
            string temp = Path.Combine(path.Parent, TempPrefix + Guid.NewGuid().ToString("N") + TempSuffix);
            if (temp.Length > PathLimit || string.Equals(temp, path.FullPath, StringComparison.OrdinalIgnoreCase))
                throw new Failure("invalid");
            using (PinnedPath pinned = PinParents(path, true, sid))
            {
                SafeFileHandle destination = null;
                bool ownTemp = false;
                HandleInformation written = new HandleInformation();
                ExecuteProfileFileTransaction(
                    delegate { AssertProfilePin(request); },
                    delegate { pinned.Verify(sid); return AcquireProfileFileLock(path, sid, config ? ".autocode-config-profiles.lock" : ".profiles.lock"); },
                    delegate { return ReadGuardedProfileFile(path, pinned, sid); },
                    delegate {
                        destination = OpenDestination(path, FileLimit, sid);
                        pinned.Verify(sid);
                        using (FileStream stream = new FileStream(temp, FileMode.CreateNew, FileSystemRights.FullControl,
                            FileShare.None, BufferSize, FileOptions.WriteThrough, OwnerFileSecurity(sid)))
                        {
                            ownTemp = true;
                            VerifyFile(stream.SafeFileHandle, FileLimit, sid);
                            stream.Write(bytes, 0, bytes.Length);
                            stream.Flush(true);
                            written = VerifyFile(stream.SafeFileHandle, FileLimit, sid);
                            if (written.Size != (ulong)bytes.Length) throw new Failure("failed");
                        }
                        pinned.Verify(sid);
                        if (destination != null)
                        {
                            VerifyFile(destination, FileLimit, sid);
                            destination.Dispose();
                            destination = null;
                        }
                    },
                    delegate {
                        if (config)
                        {
                            byte[] latest = ReadGuardedProfileFile(path, pinned, sid);
                            try
                            {
                                CredentialObservation observed = latest == null ? CredentialObservation.NotFound : CredentialObservation.Found;
                                if (!CanWriteCredential(expected, expectedHash, observed, latest, true))
                                    throw new Failure("denied");
                            }
                            finally
                            {
                                if (latest != null) Array.Clear(latest, 0, latest.Length);
                            }
                        }
                        // Standalone writers do not honor this lock and can race this replacement.
                        if (!MoveFileEx(temp, path.FullPath, ReplaceExisting | WriteThrough))
                            throw NativeFailure(Marshal.GetLastWin32Error(), true);
                        ownTemp = false;
                        using (SafeFileHandle committed = OpenPath(path.FullPath, ReadAttributes | ReadControl, true))
                        {
                            HandleInformation current = VerifyFile(committed, FileLimit, sid);
                            if (current.VolumeSerialNumber != written.VolumeSerialNumber ||
                                current.FileIndexHigh != written.FileIndexHigh || current.FileIndexLow != written.FileIndexLow ||
                                current.Size != written.Size) throw new Failure("denied");
                            pinned.Verify(sid);
                        }
                        if (config)
                        {
                            byte[] actual = ReadGuardedProfileFile(path, pinned, sid);
                            byte[] writtenHash = null;
                            try
                            {
                                writtenHash = CredentialStamp(bytes);
                                if (!CanWriteCredential(CredentialExpectation.Present, writtenHash,
                                    actual == null ? CredentialObservation.NotFound : CredentialObservation.Found, actual, true))
                                    throw new Failure("failed");
                                AssertProfilePin(request);
                            }
                            finally
                            {
                                if (actual != null) Array.Clear(actual, 0, actual.Length);
                                if (writtenHash != null) Array.Clear(writtenHash, 0, writtenHash.Length);
                            }
                        }
                    },
                    delegate {
                        if (destination != null) destination.Dispose();
                        if (ownTemp) DeleteFile(temp);
                    }, expected, expectedHash);
            }
        }
        finally
        {
            if (expectedHash != null) Array.Clear(expectedHash, 0, expectedHash.Length);
            Array.Clear(bytes, 0, bytes.Length);
        }
    }

    private static void WriteProtectedFile(PathPlan path, string payload, int maxBytes, SecurityIdentifier sid)
    {
        int length = Utf8.GetByteCount(payload);
        if (length > maxBytes)
            throw new Failure("too_large");
        string temp = Path.Combine(path.Parent, TempPrefix + Guid.NewGuid().ToString("N") + TempSuffix);
        if (temp.Length > PathLimit || string.Equals(temp, path.FullPath, StringComparison.OrdinalIgnoreCase))
            throw new Failure("invalid");
        byte[] bytes = Utf8.GetBytes(payload);
        try
        {
            using (PinnedPath pinned = PinParents(path, true, sid))
            {
                SafeFileHandle destination = null;
                bool ownTemp = false;
                try
                {
                    destination = OpenDestination(path, maxBytes, sid);
                    pinned.Verify(sid);
                    HandleInformation written;
                    using (FileStream stream = new FileStream(temp, FileMode.CreateNew, FileSystemRights.FullControl,
                        FileShare.None, BufferSize, FileOptions.WriteThrough, OwnerFileSecurity(sid)))
                    {
                        ownTemp = true;
                        VerifyFile(stream.SafeFileHandle, maxBytes, sid);
                        stream.Write(bytes, 0, bytes.Length);
                        stream.Flush(true);
                        written = VerifyFile(stream.SafeFileHandle, maxBytes, sid);
                        if (written.Size != (ulong)bytes.Length)
                            throw new Failure("failed");
                    }
                    pinned.Verify(sid);
                    if (destination != null)
                    {
                        VerifyFile(destination, maxBytes, sid);
                        destination.Dispose();
                        destination = null;
                    }
                    // Exclusive handles must close for rename; owner-only parents exclude other-token swaps in this window.
                    if (!MoveFileEx(temp, path.FullPath, ReplaceExisting | WriteThrough))
                        throw NativeFailure(Marshal.GetLastWin32Error(), true);
                    ownTemp = false;
                    using (SafeFileHandle committed = OpenPath(path.FullPath, ReadAttributes | ReadControl, true))
                    {
                        HandleInformation current = VerifyFile(committed, maxBytes, sid);
                        if (current.VolumeSerialNumber != written.VolumeSerialNumber ||
                            current.FileIndexHigh != written.FileIndexHigh || current.FileIndexLow != written.FileIndexLow ||
                            current.Size != written.Size)
                            throw new Failure("denied");
                        pinned.Verify(sid);
                    }
                }
                finally
                {
                    if (destination != null)
                        destination.Dispose();
                    // Cleanup is limited to this invocation's successfully created random temp, never a destination or directory.
                    if (ownTemp)
                        DeleteFile(temp);
                }
            }
        }
        finally
        {
            Array.Clear(bytes, 0, bytes.Length);
        }
    }

    private static Failure NativeFailure(int nativeCode, bool fileOperation)
    {
        if (nativeCode == 1168 || (fileOperation && (nativeCode == ErrorFileNotFound || nativeCode == ErrorPathNotFound)))
            return new Failure("missing", null, nativeCode);
        if (nativeCode == 1312)
            return new Failure("unavailable", null, nativeCode);
        if (nativeCode == 5)
            return new Failure("error", "denied", nativeCode);
        if (nativeCode == 1909)
            return new Failure("error", "locked", nativeCode);
        if (nativeCode == 13)
            return new Failure("error", "invalid", nativeCode);
        return new Failure("error", "failed", nativeCode);
    }

    private static Dictionary<string, object> Ok()
    {
        Dictionary<string, object> response = new Dictionary<string, object>();
        response.Add("version", 1);
        response.Add("status", "ok");
        return response;
    }

    private static Dictionary<string, object> WithPayload(string payload)
    {
        Dictionary<string, object> response = Ok();
        response.Add("payload", payload);
        return response;
    }

    private static Dictionary<string, object> WithIds(string[] ids)
    {
        Dictionary<string, object> response = Ok();
        response.Add("ids", ids);
        return response;
    }

    private static Dictionary<string, object> FailureResponse(Failure failure)
    {
        Dictionary<string, object> response = new Dictionary<string, object>();
        response.Add("version", 1);
        response.Add("status", failure.Status);
        if (failure.Status == "error")
            response.Add("code", failure.Code);
        if (failure.NativeCode.HasValue)
            response.Add("nativeCode", failure.NativeCode.Value);
        return response;
    }

    // Request frames and profile envelopes reject duplicate fields instead of coercing JSON input.
    private sealed class RequestParser
    {
        private readonly string text;
        private int position;

        public RequestParser(string text)
        {
            this.text = text;
        }

        public Dictionary<string, object> Parse()
        {
            Dictionary<string, object> fields = new Dictionary<string, object>(StringComparer.Ordinal);
            Expect('{');
            SkipWhitespace();
            if (Take('}'))
                throw new Failure("invalid");
            while (true)
            {
                string key = ReadString();
                if (fields.ContainsKey(key) || fields.Count >= 8)
                    throw new Failure("invalid");
                Expect(':');
                SkipWhitespace();
                object value;
                if (position < text.Length && text[position] == '"')
                    value = ReadString();
                else
                    value = ReadInteger();
                fields.Add(key, value);
                SkipWhitespace();
                if (Take('}'))
                    break;
                Expect(',');
            }
            SkipWhitespace();
            if (position != text.Length)
                throw new Failure("invalid");
            return fields;
        }

        public void ParseProfile(string kind)
        {
            Dictionary<string, object> envelope = new Dictionary<string, object>(StringComparer.Ordinal);
            Expect('{');
            do
            {
                string key = ReadString();
                if (envelope.ContainsKey(key) || envelope.Count >= 3)
                    throw new Failure("invalid");
                Expect(':');
                SkipWhitespace();
                object value;
                if (key == "version")
                    value = ReadInteger();
                else if (key == "kind")
                    value = ReadString();
                else if (key == "fields")
                    value = ReadProfileFields();
                else
                    throw new Failure("invalid");
                envelope.Add(key, value);
                SkipWhitespace();
                if (Take('}'))
                    break;
                Expect(',');
            } while (true);
            SkipWhitespace();
            object version;
            object actualKind;
            object fieldValues;
            if (position != text.Length || envelope.Count != 3 ||
                !envelope.TryGetValue("version", out version) || !(version is int) || (int)version != 1 ||
                !envelope.TryGetValue("kind", out actualKind) || !(actualKind is string) || (string)actualKind != kind ||
                !envelope.TryGetValue("fields", out fieldValues))
                throw new Failure("invalid");
            Dictionary<string, string> fields = fieldValues as Dictionary<string, string>;
            if (fields == null)
                throw new Failure("invalid");
            string[] allowed = kind == "ssh" ? new string[] { "host", "username", "port", "keyfile", "agent", "password", "keypass" } :
                kind == "db" ? new string[] { "connection", "username", "password" } : new string[] { "authorization", "username", "password" };
            foreach (string key in fields.Keys)
                if (Array.IndexOf(allowed, key) < 0)
                    throw new Failure("invalid");
            string required;
            if (kind == "ssh" && (!fields.TryGetValue("host", out required) || required.Trim().Length == 0) ||
                kind == "db" && (!fields.TryGetValue("connection", out required) || required.Trim().Length == 0) ||
                kind == "rest" && !fields.ContainsKey("authorization") &&
                    (!fields.ContainsKey("username") || !fields.ContainsKey("password")))
                throw new Failure("invalid");
        }

        private Dictionary<string, string> ReadProfileFields()
        {
            Dictionary<string, string> fields = new Dictionary<string, string>(StringComparer.Ordinal);
            Expect('{');
            SkipWhitespace();
            if (Take('}'))
                return fields;
            do
            {
                string key = ReadString();
                if (fields.ContainsKey(key) || fields.Count >= 7)
                    throw new Failure("invalid");
                Expect(':');
                fields.Add(key, ReadString());
                SkipWhitespace();
                if (Take('}'))
                    return fields;
                Expect(',');
            } while (true);
        }

        private string ReadString()
        {
            Expect('"');
            StringBuilder value = new StringBuilder();
            while (position < text.Length)
            {
                char character = text[position++];
                if (character == '"')
                {
                    string result = value.ToString();
                    Utf8.GetByteCount(result);
                    return result;
                }
                if (character < 32)
                    throw new Failure("invalid");
                if (character != '\\')
                {
                    value.Append(character);
                    continue;
                }
                if (position == text.Length)
                    throw new Failure("invalid");
                char escape = text[position++];
                switch (escape)
                {
                    case '"': value.Append('"'); break;
                    case '\\': value.Append('\\'); break;
                    case '/': value.Append('/'); break;
                    case 'b': value.Append('\b'); break;
                    case 'f': value.Append('\f'); break;
                    case 'n': value.Append('\n'); break;
                    case 'r': value.Append('\r'); break;
                    case 't': value.Append('\t'); break;
                    case 'u': value.Append(ReadHexCharacter()); break;
                    default: throw new Failure("invalid");
                }
            }
            throw new Failure("invalid");
        }

        private char ReadHexCharacter()
        {
            if (text.Length - position < 4)
                throw new Failure("invalid");
            int value = 0;
            for (int i = 0; i < 4; i++)
            {
                char character = text[position++];
                int digit;
                if (character >= '0' && character <= '9')
                    digit = character - '0';
                else if (character >= 'a' && character <= 'f')
                    digit = character - 'a' + 10;
                else if (character >= 'A' && character <= 'F')
                    digit = character - 'A' + 10;
                else
                    throw new Failure("invalid");
                value = (value << 4) | digit;
            }
            return (char)value;
        }

        private int ReadInteger()
        {
            int start = position;
            if (position < text.Length && text[position] == '-')
                position++;
            if (position >= text.Length || text[position] < '0' || text[position] > '9')
                throw new Failure("invalid");
            if (text[position] == '0')
                position++;
            else
            {
                while (position < text.Length && text[position] >= '0' && text[position] <= '9')
                    position++;
            }
            int value;
            if (!int.TryParse(text.Substring(start, position - start), NumberStyles.AllowLeadingSign,
                CultureInfo.InvariantCulture, out value))
                throw new Failure("invalid");
            return value;
        }

        private void SkipWhitespace()
        {
            while (position < text.Length && (text[position] == ' ' || text[position] == '\t' ||
                text[position] == '\r' || text[position] == '\n'))
                position++;
        }

        private bool Take(char character)
        {
            if (position >= text.Length || text[position] != character)
                return false;
            position++;
            return true;
        }

        private void Expect(char character)
        {
            SkipWhitespace();
            if (!Take(character))
                throw new Failure("invalid");
        }
    }
}
'@
        if ($AutoCodeInternalTrace) {
            try {
                $elapsed = [long][Math]::Floor(([Diagnostics.Stopwatch]::GetTimestamp() - $traceStartTicks) * 1000.0 / [Diagnostics.Stopwatch]::Frequency)
                [Console]::Error.Write(('ACW_INTERNAL_STAGE_V1|nativecompile-before|{0}|0' -f $elapsed.ToString([Globalization.CultureInfo]::InvariantCulture)) + "`n")
                [Console]::Error.Flush()
            }
            catch { }
        }
        Add-Type -TypeDefinition $source -Language CSharp -ReferencedAssemblies 'System.dll', 'System.Core.dll', 'System.Web.Extensions.dll', 'System.Security.dll' -ErrorAction Stop | Out-Null
        if ($AutoCodeInternalTrace) {
            try {
                $elapsed = [long][Math]::Floor(([Diagnostics.Stopwatch]::GetTimestamp() - $traceStartTicks) * 1000.0 / [Diagnostics.Stopwatch]::Frequency)
                [Console]::Error.Write(('ACW_INTERNAL_STAGE_V1|nativecompile-after|{0}|0' -f $elapsed.ToString([Globalization.CultureInfo]::InvariantCulture)) + "`n")
                [Console]::Error.Flush()
            }
            catch { }
        }
        [AutoCodeWindowsCredentials]::Run([bool] $AutoCodeInternalTrace, $traceStartTicks)
    } *> $null
}
catch {
    try {
        $bytes = [System.Text.Encoding]::UTF8.GetBytes('{"version":1,"status":"error","code":"failed"}' + "`n")
        $stdout = [Console]::OpenStandardOutput()
        $stdout.Write($bytes, 0, $bytes.Length)
        $stdout.Flush()
        $stdout.Dispose()
    }
    catch {
    }
}
