import assert from "node:assert";
import * as fs from "node:fs";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { parseJsonRecord } from "./json-input";
import * as art from "./artifact";
import { snapshotInteractiveContext } from "./cancellation-snapshots";
import { resolveLiveSessionScope } from "./session-scope";
import { retireLineageBootstraps } from "./spawn-tree-context";
import { shellEscape, type PaneLiveness } from "./multiplexer-contracts";
import type { InteractiveSubagentState as State } from "./interactive-tmux";
import type { LineageManifest } from "./interactive-lineage";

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
  // Reserve only an identity. The remote pane starts after local registration.
  return {
    kind: "ssh",
    name: "tmux",
    pane: { paneId: `ssh:${host}:${id}`, windowName: id },
    start,
    stop,
  } as const;
}

export function paneStatus(state: State) {
  return {
    getPaneLiveness: () => last.get(state) ?? "unknown",
    getPaneLivenessAsync: () => poll(state),
  };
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
check(f.realpathSync(dir)===f.realpathSync(require("path").dirname(dir))+"/"+id)
check(read(".parent-session-id")===owner&&read(".ssh")===paneId)
const started=read("started").trim(), pane=started.split(" ")[0]
check(/^%\d+ \d+$/.test(started))
const live=()=>tm("display-message","-p","-t",pane,"#{pane_id} #{pane_pid}")===started
const cli=(...a)=>run("node",["cli.mjs",...a],{env:{...process.env,ARTIFACT_DIR:dir}})
const probe=()=>{try{return live()}catch(e){check(e.status===1);return false}}
const gone=pid=>{
  check(Number.isSafeInteger(pid)&&pid>0)
  try{process.kill(pid,0);return false}catch(e){check(e.code==="ESRCH");return true}
}
const marker=".cancellation-write-pending", pendingFile=".pending-launch-stop"
const writerPath=n=>".ssh-stop-writer"+(n?"."+n:"")
const writers=()=>{
  let n=0
  while(f.existsSync(writerPath(n))){check(n<4096);n++}
  const last=n?JSON.parse(read(writerPath(n-1))):undefined
  if(last)check(last.claim===claim)
  return {last,n}
}
const acquireWriter=()=>{
  const {last,n}=writers()
  if(last)check(gone(last.pid))
  else check(!f.existsSync(marker)&&!f.existsSync(pendingFile))
  // Publish a complete, immutable generation. Concurrent retries contend
  // for the same unused name; a loser cannot remove the winner's lock.
  const tmp=writerPath(n)+"."+require("crypto").randomUUID()
  put(tmp,JSON.stringify({claim,pid:process.pid}))
  try{f.linkSync(tmp,writerPath(n))}finally{f.unlinkSync(tmp)}
  check(!f.existsSync("confirmed")&&live())
}
if(stop&&!f.existsSync("confirmed")&&probe()){
  check(claim)
  acquireWriter()
  if(f.existsSync(marker))check(read(marker)===claim)
  else put(marker,claim)
  if(!f.existsSync(pendingFile))cli("stop-begin",claim,origin,lifecycleReason||"")
  const pending=JSON.parse(read(pendingFile))
  check(pending.version===1&&pending.attemptId===claim&&pending.outcome==="pending"&&pending.nativeClaim===true)
  check(read(".parent-session-id")===owner&&read(".ssh")===paneId&&read(marker)===claim)
  check(writers().last.pid===process.pid&&!f.existsSync("confirmed")&&live())
  tm("kill-pane","-t",pane);put("confirmed",claim)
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
const confirmed=f.existsSync("confirmed")?read("confirmed"):undefined
const pid=Number(started.split(" ")[1])
// A successful kill acknowledges cancellation, not completion of the EXIT trap.
// Give a short-lived wrapper a chance to finish; never infer death from time.
if(stop&&confirmed)for(let i=0;i<20&&!gone(pid);i++)Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,20)
const alive=confirmed?!gone(pid):probe()
if(!alive)check(gone(pid))
let naturalExit,recovered
if(!alive&&!confirmed&&claim){
  const {last}=writers()
  if(!last&&!f.existsSync(pendingFile)&&!f.existsSync(marker))naturalExit=claim
  else if(last&&gone(last.pid)&&!f.existsSync("confirmed")){
    // A writer can die before its claim or stop-begin is durable. In that
    // case the CLI requires an existing terminal and ordinary exit fact.
    if(!f.existsSync(marker)&&!f.existsSync(pendingFile))put(marker,claim)
    check(read(marker)===claim)
    const receipt=JSON.parse(cli("stop-recover",claim))
    check(receipt.attemptId===claim&&receipt.outcome==="rejected")
    naturalExit=recovered=claim
  }
}
if(stop)check(claim&&(confirmed===claim||naturalExit===claim))
const root=f.realpathSync(dir)
const get=(p,o,limit=1048576)=>{
  check(f.realpathSync(p)===root+"/"+p)
  const fd=f.openSync(p,f.constants.O_RDONLY|f.constants.O_NOFOLLOW|f.constants.O_NONBLOCK)
  try{
    check(f.fstatSync(fd).isFile())
    const b=Buffer.alloc(limit+1)
    return b.subarray(0,f.readSync(fd,b,0,b.length,o))
  }finally{f.closeSync(fd)}
}
let data,raw="",more=false,atEnd=false,staging
if(offset!=null){
  const bytes=get("events.ndjson",offset)
  let end=0
  for(let n=0;n<256;n++){
    const next=bytes.indexOf(10,end)+1
    if(!next)break
    const e=JSON.parse(new TextDecoder("utf8",{fatal:true}).decode(bytes.subarray(end,next)))
    if(e.source==="parent")check(e.eventId===claim&&confirmed===claim)
    if(e.output){
      // Bound the reply to one immutable snapshot plus one event batch.
      if(data!==undefined)break
      const p="outputs/"+e.eventId+".md"
      check(!e.outputError&&/^[a-zA-Z0-9._:-]+$/.test(e.eventId))
      check((e.output.path===dir+"/"+p||e.output.path===root+"/"+p)&&f.realpathSync(e.output.path)===root+"/"+p)
      data=get(p,0).toString("base64")
    }
    end=next
  }
  raw=bytes.subarray(0,end).toString("base64")
  more=end>0&&(bytes.indexOf(10,end)!==-1||bytes.length>1048576)
  atEnd=offset+end===f.statSync("events.ndjson").size
  if(atEnd&&alive&&f.existsSync("active-turn.json")&&f.existsSync("output.md")){
    try{
      const active=get("active-turn.json",0,8192)
      check(active.length<=8192)
      const turn=JSON.parse(active), output=get("output.md",0)
      if(turn.started&&output.length<=1048576&&active.equals(get("active-turn.json",0,8192))&&offset+end===f.statSync("events.ndjson").size)
        staging={turnId:turn.turnId,data:output.toString("base64")}
    }catch{ /* A changing or unreadable draft cannot block immutable events. */ }
  }
}
process.stdout.write(JSON.stringify({id,owner,alive,raw,data,more,atEnd,staging,confirmed,naturalExit,recovered,sessionFile:dir+"/session.jsonl"}))`;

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
  // An interrupted publication has no group member. Preserve the exact stop
  // intent so a reconnect can finish it without resubmitting the launch.
  if (claim && "origin" in args && args.origin === "signal") {
    replaceFile(local + "/.ssh-abort", claim);
    s.completionPolicy = "each";
    delete s.completionGroupId;
    art.updateInteractiveState(s.cwd, id, (entry) => {
      assert(
        entry.paneId === paneId &&
          entry.artifactDir === local &&
          entry.parentSessionId === owner,
      );
      entry.completionPolicy = "each";
      delete entry.completionGroupId;
    });
  }
  const input = JSON.stringify({ id, owner, local, paneId, claim, ...args });
  assert(input.length <= 4 << 20, "SSH request too large");
  const host = paneId.split(":")[1];
  const raw = await new Promise<string>((resolve, reject) => {
    const ready = onDispatch ? "pi-ssh-reader-v1\n" : "";
    const source = ready
      ? 'require("fs").writeSync(1,"pi-ssh-reader-v1\\n");' + program
      : program;
    let sent = false;
    const fail = () => reject(Error(`SSH operation unconfirmed for ${id}`));
    const child = execFile(
      "ssh",
      ["-ToBatchMode=yes", "--", host, "node -e " + shellEscape(source)],
      { timeout: 15000, maxBuffer: 6 << 20 },
      (err, out) => (err || !sent ? fail() : resolve(out.slice(ready.length))),
    );
    const stdin = child.stdin!;
    stdin.on("error", fail);
    const send = () => {
      try {
        check();
        onDispatch?.();
        sent = true;
        stdin.end(input);
      } catch (error) {
        stdin.destroy();
        reject(error);
      }
    };
    if (!ready) return send();
    // A local ssh PID does not prove the remote command even started. Never
    // give a delayed reader the payload after cancellation or owner turnover.
    let prefix = "";
    child.stdout!.on("data", (chunk: string) => {
      if (sent || stdin.destroyed) return;
      prefix += chunk;
      if (!ready.startsWith(prefix)) {
        stdin.destroy();
        fail();
      } else if (prefix === ready) send();
    });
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
  if (!retiring && s.sessionFile !== sessionFile) {
    art.updateInteractiveState(s.cwd, id, (entry) => {
      assert(
        entry.paneId === paneId &&
          entry.parentSessionId === owner &&
          entry.artifactDir === local,
      );
      entry.sessionFile = sessionFile;
    });
    s.sessionFile = sessionFile;
  }
  if ("stop" in args) {
    assert(
      claim && (r.confirmed === claim || (!r.alive && r.naturalExit === claim)),
      "SSH stop not confirmed",
    );
  }
  if (claim && r.confirmed === claim) {
    replaceFile(local + "/.ssh-stop-confirmed", claim);
    s.status = "cancelled";
  }
  if (
    claim &&
    !r.alive &&
    r.recovered === claim &&
    r.naturalExit === claim &&
    !r.confirmed
  ) {
    // Recovery is not cancellation. Keep this exact claim until the final
    // ledger is mirrored and the delivery checkpoint retires the row.
    replaceFile(local + "/.ssh-stop-recovered", claim);
    s.status = "exited";
  } else if (
    !retiring &&
    !r.alive &&
    claim &&
    r.naturalExit === claim &&
    !r.confirmed
  ) {
    // No parent event will arrive. Let polling drain the natural exit.
    art.clearPendingCancellationWriteMarker(local, claim);
  }
  return r;
}
function matchesStopReceipt(s: State, name: string): boolean {
  if (!remote(s)) return false;
  const claim = art.readPendingCancellationWriteId(s.artifactDir);
  if (!claim) return false;
  try {
    return (
      text(s.artifactDir + "/" + name) === claim &&
      text(s.artifactDir + "/.ssh") === s.paneId &&
      text(s.artifactDir + "/.parent-session-id") === s.parentSessionId
    );
  } catch {
    // Intent without the matching remote receipt is not confirmation.
    return false;
  }
}

export function confirmedStop(s: State) {
  return matchesStopReceipt(s, ".ssh-stop-confirmed");
}
export function recoveredExit(s: State) {
  return matchesStopReceipt(s, ".ssh-stop-recovered");
}

// Registration initially writes "each". A transport acknowledgement alone
// cannot restore a group member that another stop just cancelled.
export function publishGroup(s: State) {
  if (s.completionPolicy !== "group") return;
  let published = false;
  art.updateInteractiveState(s.cwd, s.id, (entry) => {
    assert(
      entry.paneId === s.paneId &&
        entry.parentSessionId === s.parentSessionId &&
        entry.artifactDir === s.artifactDir,
    );
    assert(
      art.readPendingCancellationWriteId(s.artifactDir) === undefined &&
        s.status !== "cancelled",
    );
    entry.completionPolicy = "group";
    entry.completionGroupId = s.completionGroupId;
    published = true;
  });
  assert(published, "SSH launch is no longer registered");
}

export async function start(s: State, assertCurrent: () => void) {
  const d = s.artifactDir;
  let dispatched = false;
  starting.add(s);
  try {
    fs.writeFileSync(d + "/.ssh", s.paneId, { flag: "wx" });
    const files = fs.readdirSync(d).map((p) => [p, text(d + "/" + p)]);
    retireLineageBootstraps(d);
    await call(s, { files, cwd: s.workingCwd, session: s.sessionFile }, () => {
      assertCurrent();
      assert(
        art.readPendingCancellationWriteId(d) === undefined,
        "SSH stop requested before launch",
      );
      dispatched = true;
    });
  } catch (error) {
    // Only the remote reader acknowledgement permits the first payload byte.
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
  origin:
    | "signal"
    | "cancel_all"
    | "supervisor"
    | "cancel_interactive_subagent"
    | "session_start"
    | "session_shutdown" = "cancel_interactive_subagent",
  lifecycleReason?: art.ParentCancellationLifecycleReason,
) {
  if (recoveredExit(s)) {
    s.status = "exited";
    return s;
  }
  if (
    !lifecycleReason &&
    (drained.has(s) ||
      (s.status === "exited" &&
        last.get(s) === "dead" &&
        art.readPendingCancellationWriteId(s.artifactDir) === undefined))
  ) {
    if (s.status !== "cancelled") s.status = "exited";
    return s;
  }
  if (origin !== "cancel_all" || !s.cancellationSnapshot) {
    s.cancellationSnapshot = snapshotInteractiveContext({
      kind: "interactive",
      id: s.id,
      parentSessionId: s.parentSessionId,
      cwd: s.cwd,
      sessionFile: s.sessionFile,
      remoteSession: true,
      artifactDir: s.artifactDir,
      startedAt: s.startedAt,
      source:
        origin === "session_start"
          ? "session_shutdown"
          : origin === "supervisor"
            ? "cancel_interactive_subagent"
            : origin,
      cancellationOrigin: origin,
      cancellationLifecycleReason: lifecycleReason,
    });
  }
  // Reuse the durable identity after a lost request or reply. The remote
  // checks the same claim and pane before acting, or replays its receipt.
  const request = {
    stop: true,
    origin,
    ...(lifecycleReason ? { lifecycleReason } : {}),
  };
  const result = lifecycleReason
    ? await syncBatch(s, request)
    : await call(s, request);
  s.status = result.naturalExit ? "exited" : "cancelled";
  last.set(s, result.alive ? "alive" : "dead");
  if (origin === "signal" && !result.alive) await poll(s);
  return s;
}
// Only complete, validated records are published. The transport checkpoint
// is separate from the poller's durable delivery cursor.
function appendMirror(path: string, size: number, bytes: Buffer) {
  const existing = fs.existsSync(path) ? fs.statSync(path).size - size : -size;
  assert(existing >= 0);
  if (existing) {
    const overlap = Buffer.alloc(Math.min(existing, bytes.length));
    const fd = fs.openSync(path, "r");
    try {
      assert(
        fs.readSync(fd, overlap, 0, overlap.length, size) === overlap.length,
      );
      assert(
        overlap.equals(bytes.subarray(0, overlap.length)),
        "SSH event replay mismatch",
      );
    } finally {
      fs.closeSync(fd);
    }
  }
  if (existing < bytes.length)
    fs.appendFileSync(path, bytes.subarray(existing), {
      flush: true,
      mode: 0o600,
    });
}

function mirrorSnapshot(d: string, event: art.SubagentEvent, data: unknown) {
  assert(
    event.type === "completion" && event.output && typeof data === "string",
  );
  const bytes = Buffer.from(data, "base64");
  assert(
    bytes.length <= art.MAX_OUTPUT_SNAPSHOT_BYTES &&
      bytes.length === event.output.bytes,
  );
  assert(
    createHash("sha256").update(bytes).digest("hex") === event.output.sha256,
  );
  const dir = d + "/outputs";
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = (event.output.path = dir + "/" + event.eventId + ".md");
  if (!fs.existsSync(path))
    fs.writeFileSync(path, bytes, { flag: "wx", mode: 0o600, flush: true });
  else assert(fs.readFileSync(path).equals(bytes));
}

function replaceFile(path: string, data: string | Buffer) {
  const tmp = path + "." + randomUUID();
  try {
    fs.writeFileSync(tmp, data, { flag: "wx", mode: 0o600, flush: true });
    fs.renameSync(tmp, path);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

async function syncBatch(
  s: State,
  teardown?: { stop: boolean; origin: string; lifecycleReason?: string },
) {
  const d = s.artifactDir,
    cursor = d + "/.ssh-offset";
  const position = () => (fs.existsSync(cursor) ? text(cursor) : "0 0");
  const before = position();
  const [remotePos, localPos, turnId] = before.split(" ");
  const offset = Number(remotePos),
    size = Number(localPos);
  assert([offset, size].every((n) => Number.isSafeInteger(n) && n >= 0));
  const claim = art.readPendingCancellationWriteId(d);
  const abort =
    claim &&
    fs.existsSync(d + "/.ssh-abort") &&
    text(d + "/.ssh-abort") === claim &&
    !confirmedStop(s) &&
    !recoveredExit(s);
  const { raw, data, alive, more, atEnd, staging, naturalExit, confirmed } =
    await call(s, {
      offset,
      ...(teardown ?? (abort ? { stop: true, origin: "signal" } : {})),
    });
  assert(
    typeof raw === "string" &&
      typeof more === "boolean" &&
      typeof atEnd === "boolean",
  );
  assert(
    position() === before &&
      (teardown ||
        resolveLiveSessionScope(s.sessionOwner)?.interactiveStates.get(s.id) ===
          s),
  );
  const bytes = Buffer.from(raw, "base64");
  assert(bytes.length <= art.MAX_EVENT_RECORD_BYTES + 1);
  const content = new TextDecoder("utf8", { fatal: true }).decode(bytes);
  assert(!content || content.endsWith("\n"));
  const records = content.split("\n").slice(0, -1);
  assert(records.length <= 256 && (!more || records.length));
  let active: string | undefined = turnId ?? s.lifecycle?.currentTurnId;
  let parentEvent = s.lifecycle?.parentCancellationEventId;
  const lines = records.map((line) => {
    const input = parseJsonRecord(line),
      event = art.parseArtifactEventLine(line);
    assert(input && event && input.status === event.status);
    if ("output" in input) mirrorSnapshot(d, event, data);
    if ("outputError" in input)
      assert(event.type === "completion" && event.outputError);
    if (event.type === "turn_started") active = event.turnId;
    if (event.type === "completion" && event.source === "parent")
      parentEvent = event.eventId;
    if (
      event.type === "process_exited" ||
      (event.type === "completion" && active === event.turnId)
    )
      active = undefined;
    return JSON.stringify(event) + "\n";
  });
  // Remove the old turn's draft before making a new turn visible.
  const draft = d + "/output.md";
  if (records.length || !staging) fs.rmSync(draft, { force: true });
  if (lines.length) {
    const local = Buffer.from(lines.join(""));
    appendMirror(d + "/events.ndjson", size, local);
    replaceFile(
      cursor,
      `${offset + bytes.length} ${size + local.length} ${active ?? ""}`,
    );
  }
  if (
    active &&
    staging &&
    typeof staging === "object" &&
    "turnId" in staging &&
    staging.turnId === active &&
    "data" in staging &&
    typeof staging.data === "string"
  ) {
    const value = Buffer.from(staging.data, "base64");
    assert(value.length <= art.MAX_OUTPUT_SNAPSHOT_BYTES);
    replaceFile(draft, value);
  }
  const currentClaim = art.readPendingCancellationWriteId(d);
  const complete =
    atEnd &&
    !alive &&
    (currentClaim === undefined ||
      (!!currentClaim &&
        (currentClaim === parentEvent || currentClaim === naturalExit)));
  if (complete) {
    replaceFile(d + "/.ssh-exited", s.paneId);
    if (teardown && !recoveredExit(s)) {
      assert(
        currentClaim &&
          (currentClaim === confirmed || currentClaim === naturalExit),
      );
      const removed = art.removeInteractiveState(
        s.cwd,
        s.id,
        (entry) =>
          entry.parentSessionId === s.parentSessionId &&
          entry.paneId === s.paneId &&
          entry.artifactDir === d &&
          art.readPendingCancellationWriteId(d) === currentClaim,
      );
      assert(removed, "SSH recovery row changed during teardown");
      art.clearPendingCancellationWriteMarker(d, currentClaim);
    }
  }
  return { alive, more, complete, naturalExit };
}

const flights = new WeakMap<State, Promise<PaneLiveness>>();
const retry = new WeakMap<State, { delay: number; after: number }>();
const pending = new WeakSet<State>();
const drained = new WeakSet<State>();
export function mirrorDrained(s: State) {
  return drained.has(s);
}
function shouldPoll(s: State) {
  return (
    !starting.has(s) &&
    !drained.has(s) &&
    Date.now() >= (retry.get(s)?.after ?? 0)
  );
}

async function sync(s: State): Promise<PaneLiveness> {
  pending.delete(s);
  try {
    if (
      last.get(s) === "dead" &&
      !art.loadInteractiveStates(s.cwd)?.states[s.id]
    )
      return "dead";
    const { alive, more, complete } = await syncBatch(s);
    if (more) pending.add(s);
    if (complete) drained.add(s);
    else drained.delete(s);
    retry.delete(s);
    return alive ? "alive" : "dead";
  } catch {
    const delay = Math.min(60_000, (retry.get(s)?.delay ?? 250) * 2);
    retry.set(s, { delay, after: Date.now() + delay });
    return "unknown";
  }
}

export function poll(s: State): Promise<PaneLiveness> {
  if (starting.has(s)) return Promise.resolve("unknown");
  if (drained.has(s)) return Promise.resolve("dead");
  const current = flights.get(s);
  if (current) return current;
  const flight = sync(s).then((result) => {
    flights.delete(s);
    last.set(s, result);
    return result;
  });
  flights.set(s, flight);
  return flight;
}

// FIFO across owners, with one background slot per destination. A busy
// backlog goes back to the tail after each bounded batch.
const queued = new Map<State, () => void>();
const busyHosts = new Set<string>();
const scheduled = new WeakSet<State>();
const MAX_CONCURRENT_POLLS = 4;

export function schedule(s: State, refresh: () => void) {
  if (scheduled.has(s) || !shouldPoll(s)) return;
  scheduled.add(s);
  queued.set(s, refresh);
  pump();
}

function pump() {
  for (const [s, refresh] of queued) {
    if (busyHosts.size >= MAX_CONCURRENT_POLLS) break;
    const host = s.paneId.split(":")[1];
    if (busyHosts.has(host)) continue;
    queued.delete(s);
    const current = () =>
      resolveLiveSessionScope(s.sessionOwner)?.interactiveStates.get(s.id) ===
      s;
    if (!current() || !shouldPoll(s)) {
      scheduled.delete(s);
      continue;
    }
    busyHosts.add(host);
    void poll(s).then(() => {
      busyHosts.delete(host);
      scheduled.delete(s);
      if (current()) {
        refresh();
        if (pending.has(s)) {
          scheduled.add(s);
          queued.set(s, refresh);
        }
      }
      pump();
    });
  }
}
