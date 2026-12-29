import assert from "node:assert";

export const alias = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
export function remoteMux(preference?: string) {
  if (
    preference === undefined ||
    preference === "auto" ||
    preference === "tmux"
  )
    return "tmux";
  assert(preference === "zellij", "SSH requires tmux or zellij");
  return preference;
}

// Keep the existing tmux wire identity. Bind the backend to the .ssh marker
// so recovery never selects a mux from the current host environment.
export function remoteTarget(pane: string) {
  const [, host, tag, extra] = pane.split(":");
  const mux = extra === undefined ? "tmux" : "zellij";
  const id = extra ?? tag;
  assert(alias.test(host) && /^[a-f0-9]{16}$/.test(id));
  assert(pane === remotePane(host, id, mux));
  const name = "pi-" + id;
  const command =
    mux === "tmux"
      ? `tmux -L ${name} attach -t ${name}`
      : `zellij attach ${name}`;
  return { host, mux, command: `ssh -t -- ${host} ${command}` } as const;
}
export function remotePane(
  host: string,
  id: string,
  mux: ReturnType<typeof remoteMux>,
) {
  return mux === "tmux" ? `ssh:${host}:${id}` : `ssh:${host}:zellij:${id}`;
}

// Fixed Node source, executed on the remote host. No host or task data is
// interpolated. Each backend targets the original pane, never the focused one.
export const remoteDrivers = {
  tmux: String.raw`
const tm=(...a)=>run("tmux",["-L",name,...a],{encoding:"utf8",timeout:5000}).trim()
const preflight=()=>run("sh",["-c","command -v pi && command -v tmux"])
const paneVariable="$TMUX_PANE", identity=/^%[0-9]+ [0-9]+$/
const launchPane=p=>tm("new-session","-d","-s",name,"-c",dir,"bash",p)
const live=()=>tm("display-message","-p","-t",pane,"#{pane_id} #{pane_pid}")===started
const probe=()=>{try{return live()}catch(e){check(e.status===1);return false}}
const closePane=()=>tm("kill-pane","-t",pane)
const sendText=text=>{tm("send-keys","-t",pane,"-l","--",text);tm("send-keys","-t",pane,"Enter")}
`,
  zellij: String.raw`
// Noninteractive SSH normally omits TERM. Zellij still starts a terminal.
const env={...process.env,TERM:process.env.TERM||"xterm-256color"}
const z=(...a)=>run("zellij",a,{encoding:"utf8",timeout:5000,env}).trim()
const action=(...a)=>z("-s",name,"action",...a)
const preflight=()=>{
  run("sh",["-c","command -v pi && command -v zellij"])
  check(z("attach","--help").includes("--close-on-exit"))
}
const paneVariable="$ZELLIJ_PANE_ID", identity=/^[0-9]+ [0-9]+$/
const launchPane=p=>{
  put(".zellij-launch",p)
  z("attach","--create-background","--close-on-exit",name,"--","bash",dir+"/"+p)
}
const live=()=>{
  if(gone(pid))return false
  const rows=JSON.parse(action("list-panes","--json"))
  const row=rows.find(r=>r.is_plugin===false&&String(r.id)===pane)
  check(row&&row.exited===false&&row.terminal_command==="bash "+dir+"/"+read(".zellij-launch"))
  return true
}
const probe=live
const closePane=()=>action("close-pane","--pane-id",pane)
const sendText=text=>{
  action("write-chars","--pane-id",pane,"--",text)
  action("write","--pane-id",pane,"--","13")
}
`,
};
