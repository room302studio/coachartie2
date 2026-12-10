#!/bin/bash
# Runs inside the sandbox container. Installs the tools the sandbox capability promises (once:
# a restart finds them and goes straight to ready), then waits for `docker exec`.
set -euo pipefail

rm -f /tmp/sandbox-ready
if [[ ! -f /opt/sandbox-tools-installed ]]; then
  apt-get update -qq
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends \
    ca-certificates curl wget git gh jq python3 python3-pip python3-venv sqlite3 tmux \
    ripgrep fd-find diffutils procps iproute2 iputils-ping lsof dnsutils file unzip
  # Debian names the binary fdfind; the sandbox capability calls it fd.
  ln -sf /usr/bin/fdfind /usr/local/bin/fd
  rm -rf /var/lib/apt/lists/*
  touch /opt/sandbox-tools-installed
fi

touch /tmp/sandbox-ready
echo 'sandbox ready'
exec sleep infinity
