// External one-shot coordinator; never quits, kills, or adopts application owners.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Management;
using System.Runtime.Serialization;
using System.Runtime.Serialization.Json;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;

[DataContract] public sealed class Job {
    [DataMember(IsRequired=true)] public int version;
    [DataMember(IsRequired=true)] public long expiresNs;
    [DataMember(IsRequired=true)] public Dictionary<string,string> pins;
    [DataMember(IsRequired=true)] public Step[] steps;
}
[DataContract] public sealed class Step {
    [DataMember(IsRequired=true)] public string[] argv;
    [DataMember(IsRequired=true)] public bool closed;
}
[DataContract] public sealed class Receipt {
    [DataMember] public int version=1;
    [DataMember] public string jobSha256;
    [DataMember] public string phase;
    [DataMember] public int step;
    [DataMember] public int pid=Process.GetCurrentProcess().Id;
    [DataMember] public long updatedNs;
}
public static class ReviewedDeployment {
    static readonly long Epoch=new DateTime(1970,1,1,0,0,0,DateTimeKind.Utc).Ticks;
    static long Now() { return checked((DateTime.UtcNow.Ticks-Epoch)*100); }
    static string Safe(string path) {
        if (!Path.IsPathRooted(path)) throw new IOException("Absolute path required");
        string full=Path.GetFullPath(path);
        for(string item=full; !String.IsNullOrEmpty(item); item=Path.GetDirectoryName(item)) {
            if ((File.Exists(item)||Directory.Exists(item)) && (File.GetAttributes(item)&FileAttributes.ReparsePoint)!=0)
                throw new IOException("Reparse point refused");
        }
        return full;
    }
    static string Hash(string path) {
        using(var stream=File.OpenRead(Safe(path))) using(var sha=SHA256.Create())
            return BitConverter.ToString(sha.ComputeHash(stream)).Replace("-","").ToLowerInvariant();
    }
    static T Read<T>(string path) {
        if(new FileInfo(Safe(path)).Length>16*1024*1024) throw new IOException("Metadata bound");
        var serializer=new DataContractJsonSerializer(typeof(T),new DataContractJsonSerializerSettings{UseSimpleDictionaryFormat=true});
        using(var stream=File.OpenRead(path)) return (T)serializer.ReadObject(stream);
    }
    static void Pins(Job job) {
        foreach(var pin in job.pins)
            if(!Regex.IsMatch(pin.Value ?? "", "^[a-f0-9]{64}$") || Hash(pin.Key)!=pin.Value)
                throw new IOException("Reviewed input differs");
    }
    static Job Load(string path,string reviewed) {
        if(!Regex.IsMatch(reviewed,"^[a-f0-9]{64}$") || Hash(path)!=reviewed) throw new IOException("Job review differs");
        Job job=Read<Job>(path);
        long remaining=job.expiresNs-Now();
        if(job.version!=1 || remaining<=0 || remaining>86400L*1000000000 || job.pins==null || job.pins.Count==0 ||
           job.steps==null || job.steps.Length<1 || job.steps.Length>16) throw new IOException("Invalid bounded job");
        foreach(Step step in job.steps) {
            if(step==null || step.argv==null || step.argv.Length<1 || step.argv.Any(a=>a==null||a.Contains('\0')) ||
               !job.pins.ContainsKey(step.argv[0])) throw new IOException("Unreviewed command");
            Safe(step.argv[0]);
        }
        Pins(job); return job;
    }
    static bool Closed() {
        // This observation is not a maintenance lease. Each mutation stage keeps
        // its own stronger repeated observations and file/registration guards.
        using(var search=new ManagementObjectSearcher("SELECT Name,CommandLine,ExecutablePath FROM Win32_Process"))
        using(var rows=search.Get()) foreach(ManagementObject row in rows) using(row) {
            string name=((string)row["Name"] ?? "").ToLowerInvariant();
            if(name.Length==0) return false;
            if(name.StartsWith("python") || name=="node.exe" || name=="desktop.exe" ||
               new[]{"pi-desktop","pi desktop","host-core","host_core","jarvis","electron","codex"}.Any(name.Contains)) return false;
            if(name=="powershell.exe" || name=="pwsh.exe") {
                string command=(string)row["CommandLine"];
                if(String.IsNullOrEmpty(command) || Regex.IsMatch(command,@"jarvis_phone|jarviswake|speech-adapter\.ps1|system\.speech|host-core|pi-desktop",RegexOptions.IgnoreCase)) return false;
            }
        }
        return true;
    }
    static void Record(string status,string reviewed,string phase,int index) {
        // A crash before rename leaves a temp receipt; do not replay that job.
        string temp=Safe(status+".write.tmp");
        var value=new Receipt{jobSha256=reviewed,phase=phase,step=index,updatedNs=Now()};
        using(var stream=new FileStream(temp,FileMode.CreateNew,FileAccess.Write,FileShare.None)) {
            new DataContractJsonSerializer(typeof(Receipt)).WriteObject(stream,value); stream.Flush(true);
        }
        if(File.Exists(status)) File.Replace(temp,status,null); else File.Move(temp,status);
    }
    static string Quote(string arg) {
        // CommandLineToArgvW escaping, without invoking cmd or PowerShell.
        var output=new StringBuilder("\""); int slashes=0;
        foreach(char c in arg) {
            if(c=='\\') { slashes++; continue; }
            if(c=='"') { output.Append('\\',slashes*2+1); output.Append(c); }
            else { output.Append('\\',slashes); output.Append(c); }
            slashes=0;
        }
        output.Append('\\',slashes*2); output.Append('"'); return output.ToString();
    }
    static int Execute(string[] argv) {
        var start=new ProcessStartInfo(argv[0],String.Join(" ",argv.Skip(1).Select(Quote))) {
            UseShellExecute=false,CreateNoWindow=true,RedirectStandardInput=true,RedirectStandardOutput=true,RedirectStandardError=true
        };
        using(var process=new Process{StartInfo=start}) {
            // Drain, but never persist potentially private stage stdout/stderr.
            process.OutputDataReceived+=(s,e)=>{}; process.ErrorDataReceived+=(s,e)=>{};
            if(!process.Start()) throw new IOException("Stage start failed");
            process.StandardInput.Close(); process.BeginOutputReadLine(); process.BeginErrorReadLine();
            process.WaitForExit(); return process.ExitCode;
        }
    }
    public static int Main(string[] args) {
        if(args.Length!=2) return 3;
        string status=null; bool owned=false, started=false;
        try {
            string path=Safe(args[0]); string reviewed=args[1]; Job job=Load(path,reviewed);
            status=Path.ChangeExtension(path,".status.json"); string cancel=Path.ChangeExtension(path,".cancel");
            string lockPath=Path.ChangeExtension(path,".runner.lock");
            using(var lease=new FileStream(Safe(lockPath),FileMode.CreateNew,FileAccess.Write,FileShare.None)) {
                owned=true;
                try {
                    if(File.Exists(status)||File.Exists(status+".write.tmp")) return 2;
                    started=true;
                    for(int index=0;index<job.steps.Length;index++) {
                        Record(status,reviewed,"waiting",index);
                        while(true) {
                            if(File.Exists(Safe(cancel))) { Record(status,reviewed,"cancelled",index); return 2; }
                            if(Now()>=job.expiresNs) { Record(status,reviewed,"expired",index); return 2; }
                            Pins(job);
                            if(!job.steps[index].closed || Closed()) break;
                            Thread.Sleep(2000);
                        }
                        if(File.Exists(Safe(cancel))) { Record(status,reviewed,"cancelled",index); return 2; }
                        if(Now()>=job.expiresNs) { Record(status,reviewed,"expired",index); return 2; }
                        Pins(job); Record(status,reviewed,"running",index);
                        if(Execute(job.steps[index].argv)!=0) { Record(status,reviewed,"failed",index); return 2; }
                    }
                    Record(status,reviewed,"completed",job.steps.Length); return 0;
                } finally { /* Dispose the lock before deleting only our own lock path. */ }
            }
        } catch(Exception) {
            // Never include arbitrary exception text, endpoint tokens or stage output.
            if(started && status!=null && !File.Exists(status+".write.tmp")) {
                try { Record(status,args[1],"deferred",-1); } catch { }
            }
            return 3;
        } finally {
            if(owned && status!=null) {
                try { File.Delete(Path.ChangeExtension(Safe(args[0]),".runner.lock")); } catch { }
            }
        }
    }
}
