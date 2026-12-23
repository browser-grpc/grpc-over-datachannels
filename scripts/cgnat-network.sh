# Shared by the isolated network tests. Source inside --network none only.
[[ -f /.dockerenv && -z "$(ip -o link show | grep -v ' lo:' || true)" ]] ||
  { echo "Run with Docker networking disabled" >&2; exit 1; }
# subscriber -- home NAT -- shared address -- carrier NAT -- WAN -- reader
for ns in subscriber home carrier wan reader; do
  ip netns add "$ns"
  ip -n "$ns" link set lo up
done
link() {
  ip link add left type veth peer name right
  ip link set left netns "$1"
  ip link set right netns "$3"
  ip -n "$1" addr add "$2/24" dev left
  ip -n "$3" addr add "$4/24" dev right
  ip -n "$1" link set left up
  ip -n "$3" link set right up
}
link subscriber 192.168.42.2 home 192.168.42.1
link home 100.64.0.2 carrier 100.64.0.1
link carrier 11.20.0.2 wan 11.20.0.1
link wan 11.20.1.1 reader 11.20.1.2
ip -n subscriber route add default via 192.168.42.1
ip -n home route add default via 100.64.0.1
ip -n carrier route add default via 11.20.0.1
ip -n reader route add default via 11.20.1.1
for ns in home carrier wan; do
  [[ $(ip netns exec "$ns" cat /proc/sys/net/ipv4/ip_forward) == 1 ]]
done
ip netns exec home iptables -t nat -A POSTROUTING -o left -j MASQUERADE
carrier() { ip netns exec carrier "$@"; }
# Only outbound flows and their replies. Unsolicited TCP and UDP disappear.
carrier iptables -A INPUT -i left -m conntrack --ctstate NEW -j DROP
carrier iptables -A FORWARD -i left -m conntrack --ctstate NEW -j DROP
carrier iptables -t nat -A POSTROUTING -o left -p udp --dport 3479:3480 -j MASQUERADE --to-ports 41000
carrier iptables -t nat -A POSTROUTING -o left -j MASQUERADE
