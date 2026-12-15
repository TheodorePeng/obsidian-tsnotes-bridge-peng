import test from "node:test";
import assert from "node:assert/strict";
import {build} from "esbuild";
import {createRequire} from "node:module";
import {mkdtemp,rm,readdir} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createHash} from "node:crypto";
const digest=s=>createHash("sha256").update(s).digest("hex"),real=createRequire(import.meta.url);
class TFile {constructor(path){this.path=path;this.extension=path.split(".").at(-1);}}
class TFolder {constructor(path){this.path=path;}}
class MarkdownView {}
const mocks={TFile,TFolder,MarkdownView,parseYaml:JSON.parse,stringifyYaml:p=>JSON.stringify(p)+"\n"};
async function moduleAt(path){const b=await build({entryPoints:[path],bundle:true,platform:"node",format:"cjs",write:false,external:["obsidian"]});const mod={exports:{}};new Function("require","module","exports",b.outputFiles[0].text)(name=>name==="obsidian"?mocks:real(name),mod,mod.exports);return mod.exports;}
const {ResourceService,splitResource}=await moduleAt("src/resources.ts"),{ResourceIndex}=await moduleAt("src/resource-index.ts");
const id=n=>`00000000-0000-4000-8000-${String(n).padStart(12,"0")}`,client="a".repeat(32);
const encode=(props,body="")=>"---\n"+JSON.stringify(props)+"\n---\n"+body;
async function fixture(t){
  const local=await mkdtemp(join(tmpdir(),"tsnotes-resource-unit-"));t.after(()=>rm(local,{recursive:true,force:true}));
  const binaries=new Map(),files=new Map(),raw=new Map(),parent={path:"Moved/Video.md",props:{TSNotesID:id(1),"Record Type":"video",Title:"Video"}};
  files.set(parent.path,new TFile(parent.path));raw.set(parent.path,encode(parent.props,"我的个人笔记\n"));let failLink=false,findParent=false,ensures=0;
  const app={workspace:{iterateAllLeaves(){}},vault:{getAbstractFileByPath:path=>files.get(path),read:async file=>raw.get(file.path),createFolder:async path=>files.set(path,new TFolder(path)),readBinary:async file=>binaries.get(file.path),createBinary:async(path,value)=>{files.set(path,new TFile(path));binaries.set(path,value);},create:async(path,value)=>{assert(!files.has(path));files.set(path,new TFile(path));raw.set(path,value);},process:async(file,fn)=>raw.set(file.path,fn(raw.get(file.path)))},fileManager:{processFrontMatter:async(file,fn)=>{if(failLink&&file.path===parent.path)throw Error("simulated_link_failure");const p=splitResource(raw.get(file.path));fn(p.props);raw.set(file.path,encode(p.props,p.body));}}};
  const service=new ResourceService(app,{maintenanceActive:false,find:async()=>findParent?parent:null,ensure:async()=>{ensures++;findParent=true;return {documentId:id(1)};},index:{byId:key=>key===id(1)?parent:null}},()=>({root:"TSNotes"}),id(9),local);
  const call=(action,p={})=>service.handle("resource-"+action,{importClientId:client,...p});
  const upload=async(body,extra={})=>{const started=await call("begin",{documentId:id(1),kind:"subtitle",language:"zh-CN",title:"标题",bodyHash:digest(body),bodySize:Buffer.byteLength(body),assets:[],...extra});if(started.uploadId)await call("chunk",{uploadId:started.uploadId,part:"body",offset:0,data:Buffer.from(body).toString("base64")});return started;};
  return {call,upload,service,files,raw,parent,local,app,ensures:()=>ensures,failLinks:()=>{failLink=true;},fixLinks:()=>{failLink=false;}};
}
test("create/skip/retry preserves personal body and independent resource identity",async t=>{
  const f=await fixture(t),u=await f.upload("[00:35](https://www.youtube.com/watch?v=x&t=35s&type=TSNotes) 字幕\n");
  const result=await f.call("commit",{uploadId:u.uploadId});assert.equal(result.linked,true);assert.equal(splitResource(f.raw.get(f.parent.path)).body,"我的个人笔记\n");
  const parsed=splitResource(f.raw.get(result.path));assert.notEqual(parsed.props.ResourceID,id(1));assert.equal(parsed.props.TSNotesID,undefined);assert.equal(parsed.props.Language,"zh-cn");
  assert.equal((await f.call("query",{documentId:id(1),kind:"subtitle",language:"zh-CN"})).exists,true);
  const before=f.raw.get(result.path);assert.equal((await f.upload("different")).skipped,true);assert.equal(f.raw.get(result.path),before);
  assert.equal((await f.call("commit",{uploadId:u.uploadId})).resourceId,result.resourceId);
});
test("update requires preview confirmation, preserves UUID and unknown fields, and backs up",async t=>{
  const f=await fixture(t),a=await f.upload("first\n"),created=await f.call("commit",{uploadId:a.uploadId});
  const p=splitResource(f.raw.get(created.path));p.props.Personal="keep";f.raw.set(created.path,encode(p.props,p.body));
  const b=await f.upload("second\n",{update:true});await assert.rejects(()=>f.call("commit",{uploadId:b.uploadId}),/confirmation_required/);
  const preview=await f.call("preview",{uploadId:b.uploadId});assert.equal(preview.before,"first\n");assert.equal(preview.after,"second\n");
  const result=await f.call("commit",{uploadId:b.uploadId,expectedHash:preview.expectedHash});assert.equal(result.resourceId,created.resourceId);assert.equal(splitResource(f.raw.get(result.path)).props.Personal,"keep");assert.equal((await readdir(join(f.local,"backups"))).length,1);
  f.raw.set(created.path,f.raw.get(created.path)+"my edits\n");await assert.rejects(()=>f.upload("third",{update:true}),/locally_modified/);
});
test("concurrent creation, bad chunks, wrong owners, cancellation and incomplete uploads fail closed",async t=>{
  const f=await fixture(t),a=await f.upload("a"),b=await f.upload("b");
  await assert.rejects(()=>f.service.handle("resource-status",{uploadId:a.uploadId,importClientId:"b".repeat(32)}),/expired/);
  await assert.rejects(()=>f.call("chunk",{uploadId:a.uploadId,part:"../outside",offset:0,data:"YQ=="}),/invalid/);
  await f.call("commit",{uploadId:a.uploadId});assert.equal((await f.call("commit",{uploadId:b.uploadId})).skipped,true);
  const c=await f.upload("c",{kind:"ai-notes"});await f.call("cancel",{uploadId:c.uploadId});await assert.rejects(()=>f.call("commit",{uploadId:c.uploadId}));
});
test("written resource survives failed link and retry repairs instead of duplicating",async t=>{
  const f=await fixture(t),u=await f.upload("body");f.failLinks();const a=await f.call("commit",{uploadId:u.uploadId});assert.equal(a.written,true);assert.equal(a.linked,false);f.fixLinks();const b=await f.call("commit",{uploadId:u.uploadId});assert.equal(a.path,b.path);assert.equal(f.service.index.entries.size,1);assert.equal(splitResource(f.raw.get(f.parent.path)).props.Subtitles.length,1);
});
test("native shortened wikilinks resolve to one managed resource link",async t=>{
  const f=await fixture(t),u=await f.upload("body"),r=await f.call("commit",{uploadId:u.uploadId});
  const parent=splitResource(f.raw.get(f.parent.path));parent.props.Subtitles=["[[short renamed]]","[[Personal unrelated]]"];f.raw.set(f.parent.path,encode(parent.props,parent.body));
  f.app.metadataCache={getFirstLinkpathDest:path=>path==="short renamed"?f.files.get(r.path):null};await f.call("begin",{documentId:id(1),kind:"subtitle",language:"zh-cn"});
  assert.deepEqual(splitResource(f.raw.get(f.parent.path)).props.Subtitles,["[[short renamed]]","[[Personal unrelated]]"]);
});
test("resource index handles moves, ordinary-note transitions and copied UUID conflicts",()=>{
  const index=new ResourceIndex(),props={ResourceID:id(2),"TSNotes Parent ID":id(1),"Resource Type":"subtitle",Language:"EN"};index.set({path:"a.md",props});props.Language="zh";assert.equal(index.find(id(1),"subtitle","en").path,"a.md");index.remove("a.md");index.set({path:"moved.md",props:{...props,Language:"en"}});index.set({path:"copy.md",props:{...props,Language:"en"}});assert.throws(()=>index.byId(id(2)),/duplicate_resource/);index.remove("copy.md");index.set({path:"moved.md",props:{}});assert.equal(index.find(id(1),"subtitle","en"),null);
});


test("missing video stays unwritten at begin and preview and is created only on a valid commit",async t=>{
  const f=await fixture(t),videoRecord={site:"youtube",mode:"normal_video",record:{dedupeKey:"yt:abc",fields:{title:"Video",videoId:"abc"}}};
  const next=await f.upload("body",{documentId:undefined,videoRecord,update:true});
  assert.equal((await f.call("preview",{uploadId:next.uploadId})).createsVideo,true);
  await assert.rejects(()=>f.call("commit",{uploadId:next.uploadId}),/confirmation_required/);
  assert.equal(f.ensures(),0);
  await f.call("cancel",{uploadId:next.uploadId});
  assert.equal(f.ensures(),0);
  const upload=await f.upload("body",{documentId:undefined,videoRecord,update:true});
  const result=await f.call("commit",{uploadId:upload.uploadId,expectedHash:null});
  assert.equal(result.documentId,id(1));
  assert.equal(f.ensures(),1);
});


test("AI note embeds use their resource folder and missing images are reported without writes",async t=>{
  const f=await fixture(t),bytes=Buffer.from("image"),sha256=digest(bytes),name=sha256+".png";
  const upload=await f.upload(`![](assets/${name})\n`,{kind:"ai-notes",assets:[{name,sha256,size:bytes.length,mime:"image/png"}]});
  await f.call("chunk",{uploadId:upload.uploadId,part:name,offset:0,data:bytes.toString("base64")});
  const result=await f.call("commit",{uploadId:upload.uploadId});
  const query={documentId:id(1),kind:"ai-notes"};
  const initial=await f.call("query",query);
  assert.equal(initial.complete,true);
  assert.equal(splitResource(f.raw.get(result.path)).body,`![](assets/${name})\n`);
  f.files.delete(`${initial.folder}/assets/${name}`);
  const filesBefore=new Map(f.raw);
  const damaged=await f.call("query",query);
  assert.equal(damaged.complete,false);
  assert.deepEqual(damaged.missingAssets,[name]);
  assert.deepEqual(f.raw,filesBefore);
});
