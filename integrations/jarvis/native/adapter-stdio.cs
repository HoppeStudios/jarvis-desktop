// Bounded transport only. No speech, devices, policy, or persistent state.
using System;
using System.Collections.Concurrent;
using System.IO;
using System.Text;
using System.Text.Json;
using System.Threading;

public sealed class JarvisAdapterStdio : IDisposable {
    public const int MaxCommandBytes = 32768;
    public const int MaxEventBytes = 4096;
    readonly BlockingCollection<string> input = new BlockingCollection<string>(16);
    readonly BlockingCollection<string> output = new BlockingCollection<string>(16);
    readonly Thread reader, writer;
    volatile bool eof;
    volatile string failure;
    public bool Eof { get { return eof && failure == null; } }
    public string Failure { get { return failure; } }

    public JarvisAdapterStdio() {
        reader = new Thread(Read) { IsBackground = true };
        writer = new Thread(Write) { IsBackground = true };
        reader.Start(); writer.Start();
    }
    void Read() {
        try {
            var stream = Console.OpenStandardInput();
            var bytes = new byte[MaxCommandBytes];
            int length = 0;
            while (true) {
                int b = stream.ReadByte();
                if (b == -1) {
                    // A partial final frame is not a command.
                    if (length != 0) failure = "invalid-command";
                    eof = true; return;
                }
                if (b == 10) {
                    int count = length;
                    if (count > 0 && bytes[count - 1] == 13) count--;
                    string line = new UTF8Encoding(false, true).GetString(bytes, 0, count);
                    if (!input.TryAdd(line)) { failure = "input-overflow"; return; }
                    length = 0;
                } else {
                    if (length == bytes.Length) { failure = "command-too-large"; return; }
                    bytes[length++] = (byte)b;
                }
            }
        } catch { failure = "invalid-command"; }
    }
    void Write() {
        try {
            var stream = Console.OpenStandardOutput();
            foreach (var line in output.GetConsumingEnumerable()) {
                var bytes = Encoding.UTF8.GetBytes(line + "\n");
                stream.Write(bytes, 0, bytes.Length);
                stream.Flush();
            }
        } catch { failure = "output-unavailable"; }
    }
    public string Take() { string line; return input.TryTake(out line) ? line : null; }
    public void Emit(string line) {
        if (Encoding.UTF8.GetByteCount(line) > MaxEventBytes || line.IndexOfAny(new[] {'\r', '\n'}) >= 0)
            throw new InvalidOperationException();
        if (!output.TryAdd(line)) throw new InvalidOperationException();
    }
    public static void ValidateJson(string line) {
        using (var document = JsonDocument.Parse(line, new JsonDocumentOptions { MaxDepth = 8 })) {
            if (document.RootElement.ValueKind != JsonValueKind.Object) throw new FormatException();
            ValidateObject(document.RootElement);
        }
    }
    static void ValidateObject(JsonElement value) {
        if (value.ValueKind == JsonValueKind.Object) {
            var names = new System.Collections.Generic.HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (var property in value.EnumerateObject()) {
                if (!names.Add(property.Name)) throw new FormatException();
                ValidateObject(property.Value);
            }
        } else if (value.ValueKind == JsonValueKind.Array) {
            foreach (var item in value.EnumerateArray()) ValidateObject(item);
        }
    }
    public void Dispose() {
        output.CompleteAdding();
        // A dead or non-reading parent cannot block microphone cleanup/exit.
        writer.Join(1000);
        // The stdin reader is a background thread; never join a blocked pipe.
    }
}
