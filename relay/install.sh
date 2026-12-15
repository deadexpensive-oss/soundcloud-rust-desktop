#!/bin/bash
# Ubuntu 24.04, run with sudo. Only this service's two files are managed.
set -euo pipefail
export LC_ALL=C
umask 022
cd -- "$(dirname -- "$0")"
service=soundwave-relay.service
where=/etc/soundwave-relay
unit=/etc/systemd/system/$service
cfg=$where/haproxy.cfg
die() { printf '%s\n' "$*" >&2; exit 1; }
[[ $EUID -eq 0 ]] || die 'Run with sudo.'
[[ -d /run/systemd/system ]] || die 'A systemd host is required.'
[[ -s $service && -s haproxy.cfg ]] || die 'The relay files must be in the same folder.'
[[ ! -L $where && ! -L $unit && ! -L $cfg ]] || die 'Unexpected symlink.'
if [[ -f $unit ]] && ! grep -Fxq 'Description=soundwave SoundCloud catalog TLS relay' "$unit"; then
    die 'Unrecognized service already present.'
fi
if [[ -e $cfg && ! -f $unit ]]; then die 'Existing configuration is unmanaged.'; fi
if ! systemctl is-active --quiet "$service"; then
    if ! command -v ss >/dev/null; then die 'iproute2 is required to verify port 443.'; fi
    [[ -z $(ss -H -ltn 'sport = :443') ]] || die 'Port 443 already in use. No services were changed.'
fi
probe() {
    curl -q --noproxy '*' --proto '=https' -4 -sS -o /dev/null --connect-timeout 5 --max-time 10 \
        -w '%{http_code}' "$@" https://api.soundcloud.com/me
}
# No token needed. 429 is inconclusive, 401 is the normal anonymous response.
check_status() {
    case "$1" in
        401) echo 'SoundCloud TLS verified, API requests authentication.' ;;
        429) echo 'SoundCloud TLS verified, anonymous checks are rate limited.' ;;
        *) echo "Unexpected API response: $1" >&2; return 1 ;;
    esac
}
export DEBIAN_FRONTEND=noninteractive
index_ready=no
install_packages() {
    if [[ $index_ready == no ]]; then
        apt-get -o Acquire::Retries=2 update
        index_ready=yes
    fi
    apt-get -y --no-install-recommends install "$@"
}
if ! command -v curl >/dev/null || [[ ! -f /etc/ssl/certs/ca-certificates.crt ]]; then
    install_packages ca-certificates curl
fi
check_status "$(probe)" || die 'Upstream unavailable from this host. Installation stopped.'
if [[ ! -x /usr/sbin/haproxy ]]; then
    [[ ! -e /etc/haproxy/haproxy.cfg && ! -e /etc/systemd/system/haproxy.service ]] ||
        die 'Existing HAProxy configuration found. Install the package separately.'
    install_packages haproxy
    # Ubuntu starts an empty default instance for a newly installed package.
    # We run an isolated unprivileged unit and leave pre-existing instances alone.
    systemctl disable --now haproxy.service
fi
/usr/sbin/haproxy -c -f haproxy.cfg
if cmp -s "$cfg" haproxy.cfg && cmp -s "$unit" "$service" &&
   systemctl is-active --quiet "$service" && systemctl is-enabled --quiet "$service"; then
    check_status "$(probe --resolve api.soundcloud.com:443:127.0.0.1)"
    echo 'Already installed.'
    exit 0
fi
backup=$(mktemp -d)
previously_active=no
previously_enabled=no
if systemctl is-active --quiet "$service"; then previously_active=yes; fi
if systemctl is-enabled --quiet "$service" 2>/dev/null; then previously_enabled=yes; fi
if [[ -f $cfg ]]; then cp -p "$cfg" "$backup/config"; fi
if [[ -f $unit ]]; then cp -p "$unit" "$backup/unit"; fi
finish() {
    local rc=$?
    set +e
    if (( rc != 0 )); then
        echo 'Deployment did not pass. Restoring previous service.' >&2
        if [[ $previously_enabled == no ]]; then systemctl disable "$service" >/dev/null 2>&1; fi
        if [[ $previously_active == no ]]; then systemctl stop "$service" >/dev/null 2>&1; fi
        if [[ -f $backup/config ]]; then cp -p "$backup/config" "$cfg"; else rm -f -- "$cfg"; fi
        if [[ -f $backup/unit ]]; then cp -p "$backup/unit" "$unit"; else rm -f -- "$unit"; fi
        systemctl daemon-reload
        if [[ $previously_active == yes ]]; then systemctl restart "$service"; fi
    fi
    rm -f -- "$backup/config" "$backup/unit"
    rmdir -- "$backup"
    exit "$rc"
}
trap finish EXIT
install -d -m 0755 "$where"
install -m 0644 haproxy.cfg "$cfg"
install -m 0644 "$service" "$unit"
systemctl daemon-reload
systemctl restart "$service"
systemctl is-active --quiet "$service"
# Type=exec can report readiness before bind(). Wait for the socket rather
# than retry an HTTP 429 or send the API several requests during startup.
for _ in {1..20}; do
    [[ -n $(ss -H -ltn 'sport = :443') ]] && break
    sleep 0.25
done
systemctl is-active --quiet "$service"
result=$(probe --resolve api.soundcloud.com:443:127.0.0.1)
check_status "$result"
systemctl enable "$service"
echo 'soundwave-relay is ready.'
