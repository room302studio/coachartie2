#!/bin/bash
# The sandbox may reach the public internet and nothing else: not this host, its other
# containers, Tailscale machines, or the cloud metadata address (169.254.169.254).
#
# In raw PREROUTING because it runs before everything: Tailscale's own FORWARD rule accepts
# container traffic to the tailnet before Docker's DOCKER-USER chain is ever consulted.
# Run at boot by artie-sandbox-firewall.service. Safe to run again.
set -euo pipefail

BRIDGE=br-artiebox
CHAIN=ARTIE_SANDBOX

iptables -w -t raw -N "$CHAIN" 2>/dev/null || true
iptables -w -t raw -F "$CHAIN"
iptables -w -t raw -A "$CHAIN" -m addrtype --dst-type LOCAL -j DROP
for net in 0.0.0.0/8 10.0.0.0/8 100.64.0.0/10 127.0.0.0/8 169.254.0.0/16 172.16.0.0/12 192.168.0.0/16 224.0.0.0/3; do
  iptables -w -t raw -A "$CHAIN" -d "$net" -j DROP
done
iptables -w -t raw -C PREROUTING -i "$BRIDGE" -j "$CHAIN" 2>/dev/null ||
  iptables -w -t raw -I PREROUTING -i "$BRIDGE" -j "$CHAIN"

# The sandbox network has no IPv6; drop any that turns up.
ip6tables -w -t raw -C PREROUTING -i "$BRIDGE" -j DROP 2>/dev/null ||
  ip6tables -w -t raw -I PREROUTING -i "$BRIDGE" -j DROP
