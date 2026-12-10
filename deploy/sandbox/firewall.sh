#!/bin/bash
# The sandbox may reach the public internet and nothing else: not this host, its other
# containers, Tailscale machines, or the cloud metadata address (169.254.169.254).
#
# In raw PREROUTING because it runs before everything: Tailscale's own FORWARD rule accepts
# container traffic to the tailnet before Docker's DOCKER-USER chain is ever consulted. The
# mangle FORWARD rule is the backstop: whatever the address, it leaves by the public
# interface or not at all.
#
# Run by artie-sandbox.service before the container starts. Safe to run again: iptables-restore
# swaps each chain in one step, so a running sandbox is never briefly uncovered.
set -euo pipefail

BRIDGE=br-artiebox
CHAIN=ARTIE_SANDBOX
PUBLIC_IF=$(ip -4 route show default | awk '{ for (i = 1; i < NF; i++) if ($i == "dev") { print $(i + 1); exit } }')
[[ -n $PUBLIC_IF ]] || { echo 'no default route: refusing to guess the public interface' >&2; exit 1; }

iptables-restore -w --noflush <<EOF
*raw
:$CHAIN - [0:0]
-A $CHAIN -m addrtype --dst-type LOCAL -j DROP
-A $CHAIN -d 0.0.0.0/8 -j DROP
-A $CHAIN -d 10.0.0.0/8 -j DROP
-A $CHAIN -d 100.64.0.0/10 -j DROP
-A $CHAIN -d 127.0.0.0/8 -j DROP
-A $CHAIN -d 169.254.0.0/16 -j DROP
-A $CHAIN -d 172.16.0.0/12 -j DROP
-A $CHAIN -d 192.168.0.0/16 -j DROP
-A $CHAIN -d 224.0.0.0/3 -j DROP
COMMIT
*mangle
:$CHAIN - [0:0]
-A $CHAIN ! -o $PUBLIC_IF -j DROP
COMMIT
EOF

iptables -w -t raw -C PREROUTING -i "$BRIDGE" -j "$CHAIN" 2>/dev/null ||
  iptables -w -t raw -I PREROUTING -i "$BRIDGE" -j "$CHAIN"
iptables -w -t mangle -C FORWARD -i "$BRIDGE" -j "$CHAIN" 2>/dev/null ||
  iptables -w -t mangle -I FORWARD -i "$BRIDGE" -j "$CHAIN"

# The sandbox network has no IPv6; drop any that turns up.
ip6tables -w -t raw -C PREROUTING -i "$BRIDGE" -j DROP 2>/dev/null ||
  ip6tables -w -t raw -I PREROUTING -i "$BRIDGE" -j DROP
