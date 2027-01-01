#!/bin/bash
# setup.sh - turns a fresh Ubuntu into the closed-off work machine. Runs as root inside it, sent over
# stdin by agents-linux.js. Running it again changes nothing that is already right.
#
# Packages come from Ubuntu's own archive, Node.js from nodejs.org with its published checksum.
set -euo pipefail

NODE_VERSION="${1:?node version, for example 24.22.3}"
TOTAL_MEM="${2:?memory for all jobs together, for example 14G}"
TOTAL_CPU="${3:?processor share for all jobs together, for example 1200%}"
WORK_UID=4242   # its own number: the network is shared with the other Linux systems on the PC

# All Linux systems under Windows share one kernel, and with it the list of program formats. systemd clears
# that list when a system stops, and a package install reloads it. Either one takes away the line that lets
# the OTHER systems start Windows programs. [measured 2027-01-01] it did, until this unit hid the list here.
# It has to come before any package is installed.
systemctl mask systemd-binfmt.service 2>/dev/null
systemctl mask proc-sys-fs-binfmt_misc.automount proc-sys-fs-binfmt_misc.mount 2>/dev/null
cat > /etc/systemd/system/agents-leave-shared-list.service <<'U'
[Unit]
Description=Hide the kernel list of program formats, shared with the other Linux systems
DefaultDependencies=no
After=local-fs-pre.target
Before=sysinit.target
[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/bin/sh -c 'while grep -q " /proc/sys/fs/binfmt_misc " /proc/mounts; do umount -l /proc/sys/fs/binfmt_misc || exit 1; done'
[Install]
WantedBy=sysinit.target
U
systemctl daemon-reload; systemctl enable --now agents-leave-shared-list.service 2>&1 | tail -1

# No Windows drives, no Windows programs, no Windows paths, no windows on the desktop.
cat > /etc/wsl.conf <<'EOF'
[boot]
systemd=true
[automount]
enabled=false
mountFsTab=false
[interop]
enabled=false
appendWindowsPath=false
[general]
guiApplications=false
[user]
default=agent
[network]
hostname=agents
EOF

# The user that does the work. No password and no sudo, so a job cannot undo the lines above.
id agent >/dev/null 2>&1 || useradd --create-home --home-dir /srv/agent --uid "$WORK_UID" --shell /bin/bash agent
install -d -o agent -g agent /srv/agent/repos /srv/agent/work
chmod 700 /srv/agent

# Temporary files on the disk, not in memory: a large build may not eat the memory of the others.
systemctl mask tmp.mount >/dev/null 2>&1

# No session manager for the work user: what it starts would stand outside the roof below, where neither
# the pause nor the memory cap reaches.
systemctl mask "user@$WORK_UID.service" >/dev/null 2>&1
systemctl stop "user@$WORK_UID.service" >/dev/null 2>&1 || true

export DEBIAN_FRONTEND=noninteractive
need=()
for p in git ca-certificates curl xz-utils build-essential python3 ripgrep fd-find jq unzip zip time; do
  dpkg -s "$p" >/dev/null 2>&1 || need+=("$p")
done
if [ "${#need[@]}" -gt 0 ]; then
  apt-get update -qq
  apt-get install -y -qq --no-install-recommends "${need[@]}" >/dev/null
  apt-get clean
fi

if [ "$(/usr/local/bin/node -v 2>/dev/null || true)" != "v$NODE_VERSION" ]; then
  d=$(mktemp -d)
  f="node-v$NODE_VERSION-linux-x64.tar.xz"
  curl -fsS --proto '=https' -o "$d/$f" "https://nodejs.org/dist/v$NODE_VERSION/$f"
  curl -fsS --proto '=https' -o "$d/sums" "https://nodejs.org/dist/v$NODE_VERSION/SHASUMS256.txt"
  (cd "$d" && grep " $f\$" sums | sha256sum --check --strict --quiet)
  tar -xJf "$d/$f" -C /usr/local --strip-components=1 --no-same-owner
  rm -rf "$d"
fi

# One roof over all jobs. Pausing this slice pauses everything in it.
cat > /etc/systemd/system/agents.slice <<EOF
[Slice]
MemoryMax=$TOTAL_MEM
MemorySwapMax=2G
CPUQuota=$TOTAL_CPU
CPUWeight=20
IOWeight=20
EOF

# systemd calls this as root when a job ended, and says how. systemd-run cannot be asked: it returns 0 for a
# job that a stop signal ended.
cat > /usr/local/sbin/agents-end <<'EOF'
#!/bin/sh
echo "${EXIT_CODE:-unknown} ${EXIT_STATUS:-unknown}" > "/run/agents-end-$1"
EOF

# agents-run KIND FOLDER COMMAND: one job as the plain user, under its own memory cap. When the command
# ends, everything it started ends with it, so a forgotten hidden browser cannot stay behind.
cat > /usr/local/sbin/agents-run <<'EOF'
#!/bin/bash
set -euo pipefail
kind="$1"; dir="$2"; shift 2
case "$kind" in
  test)    mem=10G; max=3600 ;;   # seconds of work, a pause does not count
  thread)  mem=4G;  max=0 ;;
  browser) mem=2G;  max=900 ;;
  *) echo "agents-run: unknown kind $kind" >&2; exit 64 ;;
esac
max="${AGENTS_LIMIT_S:-$max}"
[ -e /run/agents-on ] || { echo "agents-run: the machine is off or paused" >&2; exit 75; }
unit="agents-$kind-$$"
pauses() { cat /run/agents-pauses 2>/dev/null || echo 0; }
before=$(pauses)
end="/run/agents-end-$unit"
rm -f "$end" "$end.limit"
if [ "$max" -gt 0 ]; then
  ( t=0
    while sleep 5; do
      [ ! -e /run/agents-on ] || t=$((t+5))
      [ "$t" -lt "$max" ] || { echo "agents-run: stopped after $max seconds of work" >&2; touch "$end.limit"; systemctl stop "$unit"; exit; }
    done ) </dev/null >/dev/null &
  limit=$!
  trap 'kill $limit 2>/dev/null || true' EXIT
fi
systemd-run --quiet --wait --pipe --collect --unit="$unit" --slice=agents.slice --uid=agent --gid=agent \
  --working-directory="$dir" --property=MemoryMax="$mem" --property=MemorySwapMax=1G --property=OOMPolicy=kill \
  --property=KillMode=control-group --property=TimeoutStopSec=10 --property=NoNewPrivileges=yes \
  --property=ReadOnlyPaths=-/mnt/wsl --property=ExecStopPost="+/usr/local/sbin/agents-end $unit" \
  --setenv=HOME=/srv/agent --setenv=CI=1 \
  /bin/bash -c "$1" || true
# Only a job that ended by itself has an exit code of its own. Anything else is red.
how=; what=
[ ! -e "$end" ] || read -r how what < "$end" || true
if [ -e "$end.limit" ]; then code=124
elif [ "$how" = exited ] && [[ "$what" =~ ^[0-9]+$ ]]; then code=$what
else echo "agents-run: the job did not end by itself (${how:-no answer} $what)" >&2; code=137; fi
rm -f "$end" "$end.limit"
# A test that was frozen can fail on its own time limits. That red says nothing about the code.
if [ "$code" -ne 0 ] && [ "$(pauses)" != "$before" ]; then
  echo "agents-run: exit $code, but the job was paused on the way, so this is no result. Run it again." >&2
  code=75
fi
exit "$code"
EOF

# agents-guard: reads one word every few seconds from the watcher on Windows. "pause" freezes every job
# where it stands, "run" lets them go on. Silence for 30 seconds or a closed line also freezes: a dead
# watcher must never mean that nobody looks whether a game is running.
cat > /usr/local/sbin/agents-guard <<'EOF'
#!/bin/bash
set -u
systemctl start agents.slice
roof=/sys/fs/cgroup/agents.slice
frozen() { grep -qx 'frozen 1' $roof/cgroup.events 2>/dev/null; }
# Called for every "pause", not only the first: systemd can refuse once, or say yes without doing it.
freeze() {
  if [ -e /run/agents-on ]; then
    rm -f /run/agents-on
    echo $(( $(cat /run/agents-pauses 2>/dev/null || echo 0) + 1 )) > /run/agents-pauses
  fi
  frozen && return 0
  systemctl freeze agents.slice 2>/dev/null
  frozen || echo 1 2>/dev/null > $roof/cgroup.freeze
}
thaw() {
  touch /run/agents-on
  systemctl thaw agents.slice 2>/dev/null
  [ "$(cat $roof/cgroup.freeze 2>/dev/null)" != 1 ] || echo 0 > $roof/cgroup.freeze
}
trap freeze EXIT
last=
while IFS= read -r -t 30 word; do
  word="${word%$'\r'}"
  [ "$word" = "$last" ] && [ "$word" != pause ] && continue
  case "$word" in
    run)   thaw ;;
    pause) freeze ;;
    stop)  break ;;
    *) continue ;;
  esac
  last="$word"
done
EOF
chmod 755 /usr/local/sbin/agents-run /usr/local/sbin/agents-end /usr/local/sbin/agents-guard
systemctl daemon-reload
rmdir /mnt/c /mnt/d /mnt/e /mnt/f 2>/dev/null || true
echo "setup done: node $(/usr/local/bin/node -v), npm $(/usr/local/bin/npm -v), git $(git --version | cut -d' ' -f3)"
