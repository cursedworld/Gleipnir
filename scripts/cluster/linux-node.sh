# Fixed administrator actions, embedded in the desktop. Input validated by Rust.
umask 077
base="$HOME/.local/share/gleipnir-fleet"
units="$HOME/.config/systemd/user"
export GLEIPNIR_WORKER_HOME="$base/identity"
wu=gleipnir-fleet-worker.service
au=gleipnir-fleet-api.service
if [[ "$op" == diagnose ]]; then
  printf 'Linux %s · %s logical CPUs\n' "$(uname -m)" "$(nproc)"
  LC_ALL=C lscpu | grep -E '^(Model name|CPU\(s\)|Core|Socket|Thread|NUMA)' || true
  grep -E '^Cpus_allowed_list:' /proc/self/status || true
  grep -E '^(MemTotal|MemAvailable|SwapFree):' /proc/meminfo
  df -h "$HOME"
  cg=$(awk -F: '$1=="0"{print $3}' /proc/self/cgroup)
  if [[ -n "$cg" && "$cg" != *..* ]]; then
    for f in cpu.max memory.max memory.current; do
      file="/sys/fs/cgroup$cg/$f"
      if [[ -r "$file" ]]; then printf '%s %s\n' "$f" "$(cat "$file")"; fi
    done
  fi
  for f in /sys/devices/system/node/node*/meminfo; do
    if [[ -r "$f" ]]; then grep -E 'Mem(Total|Free)' "$f" || true; fi
  done
  for f in /sys/class/thermal/thermal_zone*/temp; do
    if [[ -r "$f" ]]; then printf 'thermal %s m°C\n' "$(cat "$f" 2>/dev/null || true)"; fi
  done
  cat /proc/loadavg
  for bin in node openssl python3 numactl systemctl podman; do command -v "$bin" || echo "$bin missing"; done
  if command -v ss >/dev/null; then
    for n in "$port" 8092 8093; do
      if [[ -n "$(ss -H -ltn "sport = :$n")" ]]; then echo "$n listening"; else echo "$n free"; fi
    done
  fi
  for u in "$wu" "$au"; do printf '%s ' "$u"; systemctl --user is-active "$u" || true; done
  if command -v loginctl >/dev/null; then loginctl show-user "$USER" -p Linger 2>/dev/null || true; fi
  exit 0
fi
if [[ "$op" == dependencies ]]; then
  if command -v apt-get >/dev/null; then
    DEBIAN_FRONTEND=noninteractive sudo -n apt-get update </dev/null
    DEBIAN_FRONTEND=noninteractive sudo -n apt-get install -y nodejs openssl python3 curl ca-certificates numactl libgomp1 git cmake build-essential iproute2 </dev/null
  elif command -v pacman >/dev/null; then
    if [[ ! -d /var/lib/pacman/sync ]] || [[ -z "$(ls -A /var/lib/pacman/sync 2>/dev/null)" ]]; then
      sudo -n pacman -Sy --noconfirm </dev/null
    fi
    sudo -n pacman -S --needed --noconfirm nodejs openssl python curl ca-certificates numactl gcc-libs git cmake base-devel iproute2 </dev/null
  else echo "Install dependencies manually" >&2; exit 1; fi
  exit 0
fi
if [[ "$op" == index || "$op" == build || "$op" == test ]]; then
  src="$HOME/GleipnirProjects/$project"
  [[ -d "$src" && ! -L "$src" && $EUID != 0 ]] || { echo "Need non-root account and $src" >&2; exit 1; }
  case "$op" in
    index)
      indexer=$(cat <<'JS'
const fs=require("node:fs"),path=require("node:path");
let count=0,bytes=0,chars=0;
function walk(dir){
  for(const e of fs.readdirSync(dir,{withFileTypes:true})){
    if(count>=5000||bytes>=64*1024*1024||chars>28000)return;
    if(e.name.startsWith(".")||["node_modules","target","dist","build","vendor"].includes(e.name))continue;
    const p=path.join(dir,e.name);
    if(e.isDirectory()){walk(p);continue}
    if(!e.isFile()||!/\.(?:[cm]?[tj]sx?|py|rs|go|c|cpp|hpp|cs|java|php|rb|h)$/i.test(p))continue;
    const size=fs.statSync(p).size;
    if(size>196608)continue;
    count++;bytes+=size;
    const symbols=[];
    for(const [i,line] of fs.readFileSync(p,"utf8").split("\n").entries()){
      const m=line.match(/^\s*(?:(?:export|default|public|private|async|pub|static)\s+)*(?:class|interface|struct|function|def|fn|func|enum|type|trait|module)\s+([a-zA-Z_$][\w$]*)/);
      if(m)symbols.push(m[1]+"@"+(i+1));
      if(symbols.length>=60)break;
    }
    const row=JSON.stringify([p,symbols]);chars+=Buffer.byteLength(row);console.log(row);
  }
}
walk(".");
console.log({count,bytes,limited:count>=5000||bytes>=64*1024*1024||chars>28000});
JS
)
      action="node -e '$indexer'" ;;
    build) action='npm run build' ;;
    test) action='npm test' ;;
  esac
  timeout 1510 podman run --timeout=1500 --rm --pull=never --network=none --read-only --cap-drop=ALL \
    --security-opt=no-new-privileges --pids-limit=256 --memory=2g --cpus=2 \
    --tmpfs /work:rw,exec,size=1g --tmpfs /tmp:rw,exec,size=256m \
    -v "$src:/source:ro" -e HOME=/tmp -w /work localhost/gleipnir-jobs:1 sh -ec \
    "cp -a /source/. /work/; $action" </dev/null
  exit 0
fi
unpack(){ printf '%s' "$1" | base64 -d > "$3"; echo "$2  $3" | sha256sum -c -; }
ensure_api_key(){
  mkdir -p "$base/identity"
  if [[ ! -s "$base/identity/api.env" ]]; then
    local k
    k=$(openssl rand -hex 32)
    printf 'LLAMA_API_KEY=%s\nGLEIPNIR_WORKER_API_KEY=%s\n' "$k" "$k" > "$base/identity/api.env"
    chmod 600 "$base/identity/api.env"
  fi
}
if [[ "$op" == install ]]; then
  mkdir -p "$base" "$units"
  cd "$base"
  ensure_api_key
  stage=$(mktemp -d "$base/install.XXXXXXXX")
  trap 'rm -f "$stage/worker.mjs"; rmdir "$stage" || true' EXIT
  unpack "$worker" "$worker_hash" "$stage/worker.mjs"
  node "$stage/worker.mjs" doctor
  if [[ ! -f identity/worker.json ]]; then
    node "$stage/worker.mjs" init 127.0.0.1 "$port" http://127.0.0.1:8092/v1
  fi
  node -e 'const c=require("./identity/worker.json"); if(c.port!==Number(process.argv[1])||c.host!=="127.0.0.1")process.exit(1)' "$port"
  if [[ -f worker.mjs ]]; then cp -p worker.mjs previous.mjs; fi
  mv "$stage/worker.mjs" worker.mjs
  cat > "$units/$wu" <<'UNIT'
[Unit]
Description=Gleipnir Supercluster Worker
[Service]
Environment="GLEIPNIR_WORKER_HOME=%h/.local/share/gleipnir-fleet/identity"
EnvironmentFile=-%h/.local/share/gleipnir-fleet/identity/api.env
ExecStart=/usr/bin/env node "%h/.local/share/gleipnir-fleet/worker.mjs" serve
Restart=on-failure
RestartSec=5
UMask=0077
NoNewPrivileges=yes
[Install]
WantedBy=default.target
UNIT
  systemctl --user daemon-reload
  if systemctl --user is-active --quiet "$wu"; then systemctl --user restart "$wu"; fi
  echo "Worker installed on 127.0.0.1:$port"
  exit 0
fi
mkdir -p "$base" "$units"
cd "$base"
case "$op" in
  start) systemctl --user start "$wu" ;;
  stop) systemctl --user stop "$wu" ;;
  rollback)
    test -f previous.mjs
    node previous.mjs doctor
    mv previous.mjs worker.mjs
    if systemctl --user is-active --quiet "$wu"; then systemctl --user restart "$wu"; fi ;;
  rollbackEngine)
    test -x previous-cpu/llama-server
    mv -Tf previous-cpu cpu ;;
  rollbackModel)
    test -f previous.gguf
    mv -Tf previous.gguf selected.gguf ;;
  invite) node worker.mjs invite ;;
  engine)
    ensure_api_key
    stage=$(mktemp -d "$base/cpu.XXXXXXXX")
    trap 'rm -rf "$stage"' EXIT
    cd "$stage"
    mkdir -p scripts/linux
    unpack "$packer" "$packer_hash" scripts/pack_cpu.py
    unpack "$native" "$native_hash" scripts/linux/native_cpu.sh
    unpack "$check" "$check_hash" scripts/linux/check_arch.py
    python3 scripts/pack_cpu.py
    set -- src-tauri/target/cpu-package*
    [[ $# == 1 && -x "$1/llama-server" ]]
    rel=$(mktemp -d "$base/cpu-release.XXXXXXXX")
    cp -a "$1/." "$rel/"
    ln -s "$rel" "$stage/new"
    if [[ -L "$base/cpu" ]]; then cp -P --remove-destination "$base/cpu" "$base/previous-cpu"; fi
    mv -Tf "$stage/new" "$base/cpu"
    keep_cur=$(readlink -f "$base/cpu" 2>/dev/null || true)
    keep_prev=$(readlink -f "$base/previous-cpu" 2>/dev/null || true)
    for old in "$base"/cpu-release.*; do
      [[ -d "$old" && "$old" != "$keep_cur" && "$old" != "$keep_prev" ]] && rm -rf "$old"
    done
    cat > "$stage/check-ram.sh" <<'RAM'
set -eu
cd "$HOME/.local/share/gleipnir-fleet"
    available=$(awk '/^MemAvailable:/{print $2}' /proc/meminfo)
    cg=$(awk -F: '$1=="0"{print $3}' /proc/self/cgroup)
    if [[ "$cg" == /* && "$cg" != *..* ]]; then
      cgdir="/sys/fs/cgroup$cg"
      while [[ "$cgdir" == /sys/fs/cgroup/* || "$cgdir" == /sys/fs/cgroup ]]; do
        limit=$(cat "$cgdir/memory.max" 2>/dev/null || true)
        used=$(cat "$cgdir/memory.current" 2>/dev/null || true)
        if [[ $limit =~ ^[0-9]+$ && $used =~ ^[0-9]+$ ]]; then
          inactive=$(awk '$1=="inactive_file"{print $2}' "$cgdir/memory.stat" 2>/dev/null || echo 0)
          [[ $inactive =~ ^[0-9]+$ ]] || inactive=0
          eff=$(( used > inactive ? used - inactive : 0 ))
          cap_kib=$(( limit > eff ? (limit - eff)/1024 : 0 ))
          if (( cap_kib < available )); then available=$cap_kib; fi
        fi
        cgdir=$(dirname "$cgdir")
      done
    fi
    required=$(( $(stat -Lc %s selected.gguf)/1024 + 3*1024*1024 ))
    if (( available < required )); then echo "Insufficient RAM: $available / $required KiB" >&2; exit 1; fi
RAM
    mv -f "$stage/check-ram.sh" "$base/check-ram.sh"
    cat > "$units/$au" <<'UNIT'
[Unit]
Description=Gleipnir loopback CPU API
[Service]
WorkingDirectory=%h/.local/share/gleipnir-fleet/cpu
Environment="LD_LIBRARY_PATH=%h/.local/share/gleipnir-fleet/cpu"
EnvironmentFile=-%h/.local/share/gleipnir-fleet/identity/api.env
ExecStartPre=/bin/bash "%h/.local/share/gleipnir-fleet/check-ram.sh"
ExecStart="%h/.local/share/gleipnir-fleet/cpu/llama-server" --model "%h/.local/share/gleipnir-fleet/selected.gguf" --host 127.0.0.1 --port 8092 --alias gleipnir-cpu --n-gpu-layers 0 --ctx-size 8192 --parallel 1 --no-webui --no-warmup --jinja
NoNewPrivileges=yes
StandardOutput=null
StandardError=null
UMask=0077
[Install]
WantedBy=default.target
UNIT
    systemctl --user daemon-reload
    echo 'CPU engine installed. API remains unchanged.' ;;
  modelStart|autostart)
    test -x cpu/llama-server
    test -f selected.gguf
    if [[ "$op" == modelStart ]]; then
      if systemctl --user is-active --quiet "$au"; then echo "Stop the active API before changing models" >&2; exit 1; fi
      bash "$base/check-ram.sh"
      systemctl --user start "$au"
    else systemctl --user enable "$au" "$wu"; fi ;;
  modelStop) systemctl --user stop "$au" ;;
  disableAuto) systemctl --user disable "$au" "$wu" ;;
  *) exit 2 ;;
esac
echo "$op OK"
