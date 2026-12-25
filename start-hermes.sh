#!/bin/bash
# =============================================================================
# Hermes boot (CMD child of the /sandbox ENTRYPOINT).
#
# Boot gate: Hermes must never start on a tree the Worker hasn't finished
# hydrating. The Worker restores the latest snapshot, applies config and secrets,
# then creates READY_FILE. Starting earlier is what used to leave Hermes running
# on an empty home while a restore landed underneath it.
#
# Persistence is owned by the Worker. This script takes no snapshots.
# =============================================================================
set -u

READY_FILE=/run/agent-flare/ready

mkdir -p /run/agent-flare
chmod 700 /run/agent-flare

echo "[agent-flare] waiting for hydration"
while [ ! -f "$READY_FILE" ]; do
    sleep 0.25
done

# Trust Cloudflare's ephemeral outbound-HTTPS interception CA if mounted.
if [ -s /etc/cloudflare/certs/cloudflare-containers-ca.crt ]; then
    cp /etc/cloudflare/certs/cloudflare-containers-ca.crt /usr/local/share/ca-certificates/cloudflare-container.crt
    update-ca-certificates >/dev/null 2>&1 || true
    export NODE_EXTRA_CA_CERTS=/etc/cloudflare/certs/cloudflare-containers-ca.crt
    export SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt
    export REQUESTS_CA_BUNDLE=/etc/ssl/certs/ca-certificates.crt
fi

# Export CF_DEV_SANDBOX_URL globally so all Hermes profiles (including ones created mid-session) inherit it.
if [ -f /home/hermes/.hermes/.env ]; then
    cf_dev_url=$(grep -E '^CF_DEV_SANDBOX_URL=' /home/hermes/.hermes/.env | tail -n 1 | cut -d= -f2-)
    if [ -n "$cf_dev_url" ]; then
        export CF_DEV_SANDBOX_URL="$cf_dev_url"
    fi
fi

# Always run the default gateway in multiplex mode so profiles created from the UI are served immediately.
export GATEWAY_MULTIPLEX_PROFILES=1

# Hermes expects a supervisor: it exits to restart itself, and can crash. The webapp must come back
# without the container having to restart, or every request fails until someone stops it.
child=""
trap 'stop=1; [ -n "$child" ] && kill -TERM "$child" 2>/dev/null' TERM INT
stop=0
while [ "$stop" = 0 ]; do
    echo "[agent-flare] hydrated; starting gateway"
    hermes gateway run &
    child=$!
    wait "$child"
    code=$?
    [ "$stop" = 0 ] && echo "[agent-flare] gateway exited ($code); restarting" && sleep 2
done
