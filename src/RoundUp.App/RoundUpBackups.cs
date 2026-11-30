using System.IO.Compression;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Xml;

namespace RoundUp.App;

// Local snapshots and admin-only logical cloud exports. No credentials or tokens are exported.
// ZIPs are stored in the current Windows user's private data directory, never GitHub.
internal static class RoundUpBackups
{
    private static readonly object Gate=new();
    private static bool localBusy,cloudBusy;
    private static string localError="",cloudError="";
    private static readonly string[] Tables={"users","objects","object_access","visits","messages","activity","object_crm","planned_visits","object_responsible","import_receipts"};
    internal static string Root(string data)=>Path.Combine(data,"backups","roundup");
    private static string Stamp()=>DateTime.UtcNow.ToString("yyyyMMdd-HHmmss")+"-"+Guid.NewGuid().ToString("N")[..6];
    private static string? Latest(string root,string prefix)=>Directory.Exists(root)?Directory.GetFiles(root,prefix+"-*.zip").OrderByDescending(File.GetLastWriteTimeUtc).FirstOrDefault():null;
    private static bool Recent(string root,string prefix,TimeSpan age)=>Latest(root,prefix) is string file&&DateTime.UtcNow-File.GetLastWriteTimeUtc(file)<age;
    internal static object Status(string data)
    {
        lock(Gate)return new{localBusy,cloudBusy,localError,cloudError,
            local=Latest(Root(data),"local") is string l?File.GetLastWriteTimeUtc(l).ToString("O"):null,
            cloud=Latest(Root(data),"cloud") is string c?File.GetLastWriteTimeUtc(c).ToString("O"):null};
    }
    private static void Entry(ZipArchive zip,string name,string text)
    {using var writer=new StreamWriter(zip.CreateEntry(name,CompressionLevel.Fastest).Open(),new UTF8Encoding(false));writer.Write(text);}
    private static void Commit(string temp,string final,string prefix,int keep)
    {
        using(var archive=ZipFile.OpenRead(temp))
        {
            if(archive.GetEntry("manifest.json") is null)throw new InvalidDataException("Маніфест резервної копії відсутній.");
            // Read every ZIP entry before publishing it.
            foreach(var e in archive.Entries){using var input=e.Open();input.CopyTo(Stream.Null);}
        }
        File.Move(temp,final);
        foreach(var old in Directory.GetFiles(Path.GetDirectoryName(final)!,prefix+"-*.zip").OrderByDescending(File.GetLastWriteTimeUtc).Skip(keep))
            try{File.Delete(old);}catch{}
    }
    internal static void StartLocal(string data,bool force,Action<string> log)
    {
        var root=Root(data);
        lock(Gate){if(localBusy||(!force&&Recent(root,"local",TimeSpan.FromDays(7))))return;localBusy=true;localError="";}
        _=Task.Run(()=>{
            var final=Path.Combine(root,"local-"+Stamp()+".zip");var temp=final+".tmp";
            try
            {
                Directory.CreateDirectory(root);
                using(var zip=ZipFile.Open(temp,ZipArchiveMode.Create))
                {
                    var files=new List<object>();
                    var options=new EnumerationOptions{RecurseSubdirectories=true,IgnoreInaccessible=false,AttributesToSkip=FileAttributes.ReparsePoint};
                    foreach(var dir in new[]{"projects","photos","imports"})
                    {
                        var folder=Path.Combine(data,dir);if(!Directory.Exists(folder))continue;
                        foreach(var path in Directory.EnumerateFiles(folder,"*",options))
                        {
                            var name=Path.GetFileName(path);
                            if(name.EndsWith(".exe",StringComparison.OrdinalIgnoreCase)||name.EndsWith(".tmp",StringComparison.OrdinalIgnoreCase)||
                               name.EndsWith(".lock",StringComparison.OrdinalIgnoreCase)||name.Contains("token",StringComparison.OrdinalIgnoreCase))continue;
                            var before=new FileInfo(path);long length=before.Length;var modified=before.LastWriteTimeUtc;
                            var relative=Path.GetRelativePath(data,path).Replace('\\','/');
                            using(var src=new FileStream(path,FileMode.Open,FileAccess.Read,FileShare.ReadWrite|FileShare.Delete))
                            using(var output=zip.CreateEntry(relative,CompressionLevel.Fastest).Open())
                            using(var hash=IncrementalHash.CreateHash(HashAlgorithmName.SHA256))
                            {
                                byte[] buffer=new byte[128*1024];int count;long copied=0;
                                while((count=src.Read(buffer,0,buffer.Length))>0){output.Write(buffer,0,count);hash.AppendData(buffer,0,count);copied+=count;}
                                before.Refresh();
                                if(copied!=length||!before.Exists||before.Length!=length||before.LastWriteTimeUtc!=modified)
                                    throw new IOException("Файл змінився під час резервування. Повторіть пізніше.");
                                files.Add(new{path=relative,size=copied,sha256=Convert.ToHexString(hash.GetHashAndReset()).ToLowerInvariant()});
                            }
                        }
                    }
                    Entry(zip,"manifest.json",JsonSerializer.Serialize(new{format="roundup-local-v1",createdAt=DateTime.UtcNow,files}));
                }
                Commit(temp,final,"local",2);log("Local backup verified: "+Path.GetFileName(final));
            }
            catch(Exception e){lock(Gate)localError=e.Message;log("Local backup failed: "+e.GetType().Name);}
            finally{try{File.Delete(temp);}catch{}lock(Gate)localBusy=false;}
        });
    }
    internal static void StartCloud(string data,string actor,bool force,Func<string,Task<JsonElement>> fetch,Action<string> log)
    {
        if(!Guid.TryParseExact(actor,"D",out _))return;
        var root=Root(data);var prefix="cloud-"+actor;
        lock(Gate){if(cloudBusy||(!force&&Recent(root,prefix,TimeSpan.FromHours(24))))return;cloudBusy=true;cloudError="";}
        _=Task.Run(async()=>{
            var final=Path.Combine(root,prefix+"-"+Stamp()+".zip");var temp=final+".tmp";var started=DateTime.UtcNow;
            try
            {
                Directory.CreateDirectory(root);
                using(var zip=ZipFile.Open(temp,ZipArchiveMode.Create))
                {
                    var counts=new Dictionary<string,int>();
                    foreach(var table in Tables)
                    {
                        using var writer=new StreamWriter(zip.CreateEntry("cloud/"+table+".jsonl",CompressionLevel.Fastest).Open(),new UTF8Encoding(false));
                        string cursor="0";int count=0,pages=0;
                        while(true)
                        {
                            if(++pages>10000)throw new InvalidDataException("Занадто багато сторінок резервної копії.");
                            var page=await fetch("/v1/backup?table="+table+"&after="+Uri.EscapeDataString(cursor));
                            if(page.GetProperty("table").GetString()!=table)throw new InvalidDataException("Помилка таблиці резервування.");
                            foreach(var row in page.GetProperty("rows").EnumerateArray()){await writer.WriteLineAsync(row.GetRawText());count++;}
                            var next=page.GetProperty("nextAfter");
                            if(next.ValueKind==JsonValueKind.Null)break;
                            var value=next.GetString()??"";
                            if(!long.TryParse(value,out var n)||!long.TryParse(cursor,out var old)||n<=old)throw new InvalidDataException("Некоректний курсор резервування.");
                            cursor=value;
                        }
                        counts[table]=count;
                    }
                    Entry(zip,"manifest.json",JsonSerializer.Serialize(new{format="roundup-cloud-v1",startedAt=started,finishedAt=DateTime.UtcNow,counts,scope="CRM logical export, not transactional; no passwords, tokens, or R2 photo bytes"}));
                }
                Commit(temp,final,prefix,7);log("Cloud logical backup verified");
            }
            catch(Exception e){lock(Gate)cloudError=e.Message;log("Cloud backup failed: "+e.GetType().Name);}
            finally{try{File.Delete(temp);}catch{}lock(Gate)cloudBusy=false;}
        });
    }
    internal static void WriteExcel(string path,JsonElement rows)
    {
        var temp=path+"."+Guid.NewGuid().ToString("N")+".tmp";
        try{
            using(var zip=ZipFile.Open(temp,ZipArchiveMode.Create)){
                Entry(zip,"[Content_Types].xml","<Types xmlns=\"http://schemas.openxmlformats.org/package/2006/content-types\"><Default Extension=\"rels\" ContentType=\"application/vnd.openxmlformats-package.relationships+xml\"/><Default Extension=\"xml\" ContentType=\"application/xml\"/><Override PartName=\"/xl/workbook.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml\"/><Override PartName=\"/xl/worksheets/sheet1.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml\"/></Types>");
                Entry(zip,"_rels/.rels","<Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\"><Relationship Id=\"rId1\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument\" Target=\"xl/workbook.xml\"/></Relationships>");
                Entry(zip,"xl/workbook.xml","<workbook xmlns=\"http://schemas.openxmlformats.org/spreadsheetml/2006/main\" xmlns:r=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships\"><sheets><sheet name=\"RoundUp\" sheetId=\"1\" r:id=\"rId1\"/></sheets></workbook>");
                Entry(zip,"xl/_rels/workbook.xml.rels","<Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\"><Relationship Id=\"rId1\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet\" Target=\"worksheets/sheet1.xml\"/></Relationships>");
                using var stream=zip.CreateEntry("xl/worksheets/sheet1.xml").Open();
                using var xml=XmlWriter.Create(stream,new XmlWriterSettings{Encoding=new UTF8Encoding(false)});
                const string ns="http://schemas.openxmlformats.org/spreadsheetml/2006/main";
                xml.WriteStartElement("worksheet",ns);xml.WriteStartElement("sheetData",ns);
                foreach(var row in rows.EnumerateArray()){
                    if(row.ValueKind!=JsonValueKind.Array||row.GetArrayLength()>30)throw new InvalidDataException("Некоректний рядок Excel.");
                    xml.WriteStartElement("row",ns);
                    foreach(var cell in row.EnumerateArray()){
                        xml.WriteStartElement("c",ns);
                        if(cell.ValueKind==JsonValueKind.Number){xml.WriteElementString("v",ns,cell.GetRawText());}
                        else{
                            var value=cell.ValueKind==JsonValueKind.String?cell.GetString()??"":cell.ValueKind==JsonValueKind.Null?"":cell.GetRawText();
                            if(value.Length>32767)value=value[..32767];
                            value=new string(value.Where(ch=>XmlConvert.IsXmlChar(ch)).ToArray());
                            xml.WriteAttributeString("t","inlineStr");xml.WriteStartElement("is",ns);xml.WriteStartElement("t",ns);
                            xml.WriteAttributeString("xml","space","http://www.w3.org/XML/1998/namespace","preserve");xml.WriteString(value);xml.WriteEndElement();xml.WriteEndElement();
                        }
                        xml.WriteEndElement();
                    }
                    xml.WriteEndElement();
                }
                xml.WriteEndElement();xml.WriteEndElement();
            }
            File.Move(temp,path,true);
        }finally{try{File.Delete(temp);}catch{}}
    }
}
