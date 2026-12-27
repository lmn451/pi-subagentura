import assert from "node:assert";
import * as fs from "node:fs";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { parseJsonRecord } from "./json-input";
import * as art from "./artifact";
import { resolveLiveSessionScope } from "./session-scope";
import { retireLineageBootstraps } from "./spawn-tree-context";
import { shellEscape, type PaneLiveness } from "./multiplexer-contracts";
import type { InteractiveSubagentState as State } from "./interactive-tmux";
import type { LineageManifest } from "./interactive-lineage";
import { TmuxMultiplexer } from "./multiplexer-tmux";

const alias = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
export function validate(
  host: string,
  p: {
    cwd: string;
    parentCwd?: string;
    muxPreference?: string;
    spawnTreeContext?: { role: string };
  },
) {
  assert(typeof host === "string" && alias.test(host), "Invalid SSH host");
  // An ancestor cannot stop a lineage-only SSH pane through a local mux.
  assert(
    p.spawnTreeContext?.role !== "descendant",
    "SSH requires a root parent",
  );
  assert(p.cwd.startsWith("/") && p.parentCwd, "Remote cwd required");
  assert([undefined, "auto", "tmux"].includes(p.muxPreference), "Need tmux");
}
export const remote = (s: { paneId: string }) => s.paneId?.startsWith("ssh:");
export function stage(host: string, id: string) {
  const paneId = `ssh:${host}:${id}`;
  const adapter = Object.assign(new TmuxMultiplexer(), {
    createPane: () => ({ paneId, windowName: id }),
    buildAttachCommands: () => attach(paneId),
  });
  return { adapter, context: { kind: "detached", mux: "tmux" } as const };
}
export function attach(pane: string) {
  const [, host, id] = pane.split(":");
  assert(alias.test(host) && /^[a-f0-9]{16}$/.test(id));
  assert(pane === `ssh:${host}:${id}`);
  const cmd = `ssh -t -- ${host} tmux -L pi-${id} attach -t pi-${id}`;
  return { attachCommand: cmd, focusCommand: cmd };
}

export class LaunchRejected extends Error {}

// Only fixed code crosses the shell. Data uses stdin.
const program = String.raw`
const f=require("fs"), run=require("child_process").execFileSync, check=require("assert")
const {owner,id,files,cwd,session,local,offset,message,stop,paneId,claim,origin,lifecycleReason}=JSON.parse(f.readFileSync(0))
const name="pi-"+id, dir=require("os").homedir()+"/.pi/ssh/"+id
const tm=(...a)=>run("tmux",["-L",name,...a],{encoding:"utf8",timeout:5000}).trim()
const read=p=>f.readFileSync(p,"utf8"), put=(p,v)=>f.writeFileSync(p,v,{flag:"wx",mode:p==="cli.mjs"?0o700:0o600})
process.umask(0o077)
if(files){
  try {
    process.chdir(cwd)
    run("sh",["-c","command -v pi && command -v tmux"])
  } catch {
    process.stdout.write(JSON.stringify({id,owner,rejected:true}))
    process.exit(0)
  }
  f.mkdirSync(require("path").dirname(dir),{recursive:true}); f.mkdirSync(dir)
  process.chdir(dir)
  const esc=x=>x.replaceAll("'","'\\''")
  let launch
  for(let [p,v] of files){
    if(p.endsWith("-launch.sh")){
      launch=p
      v='set -e\n(set -C; echo "$TMUX_PANE $$" > started)\n'+v.replaceAll(esc(local),()=>esc(dir)).replaceAll(esc(session),()=>esc(dir)+"/session.jsonl")
    }else if(p.endsWith(".json")){
      const b=JSON.parse(v); (b.context||b).artifactDir=dir
      // A remote lineage store is not visible to the root's live-node cap.
      if(b.context){
        b.context.sessionRoot=dir
        b.context.maxDepth=b.context.depth
        delete b.context.splitMode
      }
      v=JSON.stringify(b)
    }else if(p.endsWith("-system.md")) v=v.replaceAll(local,()=>dir)
    put(p,v)
  }
  put("events.ndjson","")
  tm("new-session","-d","-s",name,"-c",dir,"bash",launch)
  for(let i=0;i<100&&!f.existsSync("started");i++)Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,20)
}
process.chdir(dir)
check(read(".parent-session-id")===owner&&read(".ssh")===paneId)
const started=read("started").trim(), pane=started.split(" ")[0]
check(/^%\d+ \d+$/.test(started))
const live=()=>tm("display-message","-p","-t",pane,"#{pane_id} #{pane_pid}")===started
const cli=(...a)=>run("node",["cli.mjs",...a],{env:{...process.env,ARTIFACT_DIR:dir}})
const probe=()=>{try{return live()}catch(e){check(e.status===1);return false}}
if(stop&&!f.existsSync("confirmed")&&probe()){
  check(claim)
  const marker=".cancellation-write-pending"
  if(f.existsSync(marker))check(read(marker)===claim)
  else put(marker,claim)
  if(f.existsSync(".pending-launch-stop")){
    const pending=JSON.parse(read(".pending-launch-stop"))
    check(pending.version===1&&pending.attemptId===claim&&pending.outcome==="pending"&&pending.nativeClaim===true)
  }else cli("stop-begin",claim,origin,lifecycleReason||"")
  check(live())
  tm("kill-pane","-t",pane); put("confirmed",claim)
}
if(f.existsSync("confirmed")){
  check(read("confirmed")===claim)
  cli("stop-settle",claim,"confirmed")
}
if(message){
  check(live()&&!claim)
  tm("send-keys","-t",pane,"-l","--",message)
  tm("send-keys","-t",pane,"Enter")
}
let alive=false
if(!f.existsSync("confirmed")){
  alive=probe()
  // A failed tmux query is not evidence of exit while the wrapper still runs.
  if(!alive){
    const pid=Number(started.split(" ")[1])
    check(Number.isSafeInteger(pid)&&pid>0)
    let gone=false
    try{process.kill(pid,0)}catch(e){gone=e.code==="ESRCH"}
    check(gone)
  }
}
// A normal exit before the first stop has no remote stop transaction.
// An unresolved transaction is not proof of either outcome.
const confirmed=f.existsSync("confirmed")?read("confirmed"):undefined
const naturalExit=!alive&&!confirmed&&!f.existsSync(".pending-launch-stop")&&!f.existsSync(".cancellation-write-pending")?claim:undefined
if(stop)check(claim&&(confirmed===claim||naturalExit===claim))
const get=(p,o)=>{
  check(f.realpathSync(p)===f.realpathSync(dir)+"/"+p)
  const fd=f.openSync(p,"r"), b=Buffer.alloc(1048577)
  check(f.fstatSync(fd).isFile())
  return b.subarray(0,f.readSync(fd,b,0,b.length,o))
}
let data,raw=""
if(offset!=null){
  const bytes=get("events.ndjson",offset), end=bytes.indexOf(10)+1
  raw=new TextDecoder("utf8",{fatal:true}).decode(bytes.subarray(0,end))
  if(raw){
    const e=JSON.parse(raw), p="outputs/"+e.eventId+".md"
    if(e.source==="parent")check(e.eventId===claim&&read("confirmed")===claim)
    if(e.output){
      check(!e.outputError&&/^[a-zA-Z0-9._:-]+$/.test(e.eventId)&&e.output.path===dir+"/"+p)
      data=get(p,0).toString("base64")
    }
  }
}
process.stdout.write(JSON.stringify({id,owner,alive,raw,data,confirmed,naturalExit,sessionFile:dir+"/session.jsonl"}))`;

export const last = new WeakMap<State, PaneLiveness>();
const text = (p: string) => fs.readFileSync(p, "utf8");
const starting = new WeakSet<State>();

// The synchronous capacity check must not run SSH or infer death from an outage.
export function lineageLiveness(manifest: LineageManifest): PaneLiveness {
  const { artifactDir, agentId, ownerSessionId, pane } = manifest;
  if (!artifactDir || !pane.paneId.endsWith(":" + agentId)) return "unknown";
  try {
    attach(pane.paneId);
    if (
      text(artifactDir + "/.ssh-exited") === pane.paneId &&
      text(artifactDir + "/.ssh") === pane.paneId &&
      text(artifactDir + "/.parent-session-id") === ownerSessionId
    )
      return "dead";
  } catch {
    // A missing or unreadable proof does not free a slot.
  }
  return "unknown";
}
async function call(s: State, args: object, onDispatch?: () => void) {
  const { id, paneId, artifactDir: local, parentSessionId: owner } = s;
  attach(paneId);
  const retiring = "lifecycleReason" in args && "stop" in args;
  const check = (reply = false) => {
    const entry = art.loadInteractiveStates(s.cwd)?.states[id];
    // Teardown dispatches while the owner is live, then detaches the scope.
    // Its reply can only retire this exact persisted allocation and claim.
    if (!reply || !retiring) {
      const scope = resolveLiveSessionScope(s.sessionOwner);
      assert(scope?.interactiveStates.get(id) === s);
    }
    assert(entry?.paneId === paneId);
    assert(entry.artifactDir === local && paneId.endsWith(":" + id));
    assert(entry.parentSessionId === owner && text(local + "/.ssh") === paneId);
    assert(text(local + "/.parent-session-id") === owner);
  };
  check();
  if (
    "stop" in args &&
    art.readPendingCancellationWriteId(local) === undefined
  ) {
    fs.writeFileSync(
      local + "/" + art.PENDING_CANCELLATION_WRITE_FILE,
      randomUUID(),
      { flag: "wx", mode: 0o600 },
    );
  }
  const claim = art.readPendingCancellationWriteId(local);
  assert(claim !== null, "Invalid SSH cancellation marker");
  const input = JSON.stringify({ id, owner, local, paneId, claim, ...args });
  assert(input.length <= 4 << 20, "SSH request too large");
  const host = paneId.split(":")[1];
  const raw = await new Promise<string>((resolve, reject) => {
    const fail = () => reject(Error(`SSH operation unconfirmed for ${id}`));
    const child = execFile(
      "ssh",
      ["-ToBatchMode=yes", "--", host, "node -e " + shellEscape(program)],
      { timeout: 15000, maxBuffer: 6 << 20 },
      (err, out) => (err ? fail() : resolve(out)),
    );
    if (child.pid !== undefined) onDispatch?.();
    child.stdin!.on("error", fail).end(input);
  });
  check(true);
  if (retiring)
    assert(claim && art.readPendingCancellationWriteId(local) === claim);
  const r = parseJsonRecord(raw);
  assert(r && r.owner === owner && r.id === id);
  const launching = "files" in args;
  if (launching && r.rejected === true)
    throw new LaunchRejected("Remote cwd, Pi or tmux unavailable");
  const { sessionFile } = r;
  assert(typeof r.alive === "boolean");
  assert(
    typeof sessionFile === "string" &&
      sessionFile.startsWith("/") &&
      !/[\x00-\x1f\x7f]/.test(sessionFile) &&
      sessionFile.endsWith("/.pi/ssh/" + id + "/session.jsonl"),
  );
  if (!retiring && (s.sessionFile !== sessionFile || launching)) {
    art.updateInteractiveState(s.cwd, id, (entry) => {
      assert(
        entry.paneId === paneId &&
          entry.parentSessionId === owner &&
          entry.artifactDir === local,
      );
      entry.sessionFile = sessionFile;
      if (launching) {
        entry.completionPolicy = s.completionPolicy;
        entry.completionGroupId = s.completionGroupId;
      }
    });
    s.sessionFile = sessionFile;
  }
  if ("stop" in args) {
    assert(
      !r.alive && claim && (r.confirmed === claim || r.naturalExit === claim),
      "SSH stop not confirmed",
    );
  }
  if (!r.alive && !fs.existsSync(local + "/.ssh-exited"))
    fs.writeFileSync(local + "/.ssh-exited", paneId, {
      flag: "wx",
      mode: 0o600,
    });
  if (retiring) {
    const removed = art.removeInteractiveState(
      s.cwd,
      id,
      (entry) =>
        entry.parentSessionId === owner &&
        entry.paneId === paneId &&
        entry.artifactDir === local &&
        art.readPendingCancellationWriteId(local) === claim,
    );
    assert(removed && claim, "SSH recovery row changed during teardown");
    art.clearPendingCancellationWriteMarker(local, claim);
  } else if (!r.alive && claim && r.naturalExit === claim && !r.confirmed) {
    // No parent event will arrive. Let polling drain the natural exit.
    art.clearPendingCancellationWriteMarker(local, claim);
  }
  return r;
}
export async function start(s: State) {
  const d = s.artifactDir;
  let dispatched = false;
  starting.add(s);
  try {
    fs.writeFileSync(d + "/.ssh", s.paneId, { flag: "wx" });
    const files = fs.readdirSync(d).map((p) => [p, text(d + "/" + p)]);
    retireLineageBootstraps(d);
    await call(s, { files, cwd: s.workingCwd, session: s.sessionFile }, () => {
      dispatched = true;
    });
  } catch (error) {
    // No process means no dispatch. A nonzero exit or a lost reply does not.
    if (!dispatched)
      throw new LaunchRejected("Cannot start local SSH launch", {
        cause: error,
      });
    throw error;
  } finally {
    starting.delete(s);
  }
}
export async function send(s: State, message: string) {
  await call(s, { message });
}
export async function stop(
  s: State,
  origin: art.ParentCancellationOrigin = "cancel_interactive_subagent",
  lifecycleReason?: art.ParentCancellationLifecycleReason,
) {
  // Reuse the durable identity after a lost request or reply. The remote
  // checks the same claim and pane before acting, or replays its receipt.
  const result = await call(s, {
    stop: true,
    origin,
    ...(lifecycleReason ? { lifecycleReason } : {}),
  });
  s.status = result.naturalExit ? "exited" : "cancelled";
  last.set(s, "dead");
  return s;
}
export async function poll(s: State): Promise<PaneLiveness> {
  if (starting.has(s)) return "unknown";
  let result: PaneLiveness = "unknown";
  try {
    if (
      last.get(s) === "dead" &&
      !art.loadInteractiveStates(s.cwd)?.states[s.id]
    )
      return "dead";
    const d = s.artifactDir,
      cursor = d + "/.ssh-offset",
      a = art.artifactPath(d, "");
    const position = () => (fs.existsSync(cursor) ? text(cursor) : "0 0");
    const before = position(),
      [offset, size] = before.split(" ").map(Number);
    const { raw, data, alive } = await call(s, { offset });
    assert(typeof raw === "string" && position() === before);
    if (raw) {
      const input = parseJsonRecord(raw),
        e = art.parseArtifactEventLine(raw);
      assert(input && e && raw.endsWith("\n") && input.status === e.status);
      if ("output" in input) {
        assert(e.type === "completion" && e.output && typeof data === "string");
        const b = Buffer.from(data, "base64");
        assert(b.length <= art.MAX_OUTPUT_SNAPSHOT_BYTES);
        assert(b.length === e.output.bytes);
        const hash = createHash("sha256").update(b).digest("hex");
        assert(hash === e.output.sha256);
        fs.mkdirSync(d + "/outputs", { recursive: true });
        const p = (e.output.path = d + "/outputs/" + e.eventId + ".md");
        if (!fs.existsSync(p)) fs.writeFileSync(p, b, { flag: "wx" });
        else assert(fs.readFileSync(p).equals(b));
      }
      if ("outputError" in input)
        assert(e.type === "completion" && e.outputError);
      // Replay after append but before checkpoint.
      const line = JSON.stringify(e);
      if (art.eventLogEndOffset(a) === size)
        fs.appendFileSync(a.statusFile, line + "\n", { flush: true });
      else assert(art.readEventRecords(a, size)[0]?.raw === line);
      fs.writeFileSync(
        cursor + ".tmp",
        `${offset + Buffer.byteLength(raw)} ${size + Buffer.byteLength(line) + 1}`,
      );
      fs.renameSync(cursor + ".tmp", cursor);
    }
    result = alive ? "alive" : "dead";
  } catch {
    // Retry from the verified cursor.
  }
  last.set(s, result);
  return result;
}
