//! Two isolated smoltcp stacks over OS loopback with ephemeral ports.
use std::net::UdpSocket;
use tcp_sidecar::Stack;

pub const SERVER: [u8; 4] = [10, 0, 0, 2];

pub fn pair() -> (Stack, Stack) {
    let a = UdpSocket::bind("127.0.0.1:0").unwrap();
    let b = UdpSocket::bind("127.0.0.1:0").unwrap();
    let a_addr = a.local_addr().unwrap();
    let b_addr = b.local_addr().unwrap();
    let server = Stack::udp_from_socket(b, a_addr, SERVER, [0x02, 0, 0, 0, 0, 2]).unwrap();
    let client = Stack::udp_from_socket(a, b_addr, [10, 0, 0, 1], [0x02, 0, 0, 0, 0, 1]).unwrap();
    (client, server)
}
