use dc_webrtc::{
    proto_gen::{stun_attr as a, stun_msg as m},
    relay::{issue, Limits, Relay},
    stun::Message,
    turn::{self, TurnClient, TurnServerConfig},
};
use std::{
    io,
    net::{SocketAddr, UdpSocket},
    thread,
    time::Duration,
};

const SECRET: &[u8] = b"test-service-secret-32-bytes-long";
const WAIT: Duration = Duration::from_secs(1);

fn allocate(addr: SocketAddr, pair: (String, String)) -> io::Result<(UdpSocket, TurnClient)> {
    let socket = UdpSocket::bind("127.0.0.1:0")?;
    let cfg = TurnServerConfig::new(&addr.to_string(), &pair.0, &pair.1);
    let client = turn::allocate_turn(&socket, &cfg, WAIT)?;
    turn::create_permissions(&socket, &client, &[addr], WAIT);
    socket.set_read_timeout(Some(Duration::from_millis(120)))?;
    Ok((socket, client))
}
fn send(from: &(UdpSocket, TurnClient), to: &TurnClient, payload: &[u8]) {
    let mut msg = Message::new(m::SEND_INDICATION);
    msg.attrs.push((
        a::XOR_PEER_ADDRESS,
        turn::xor_address_value(&to.relayed.unwrap(), &msg.transaction_id),
    ));
    msg.attrs.push((a::DATA, payload.to_vec()));
    from.0.send_to(&msg.encode(None), from.1.server).unwrap();
}
#[test]
fn scoped_routes_and_limits() {
    let mut r = Relay::bind(
        "127.0.0.1:0".parse().unwrap(),
        SECRET.to_vec(),
        Limits {
            allocations: 4,
            bytes_per_second: 4,
            lifetime: 30,
        },
    )
    .unwrap();
    let addr = r.address();
    let (tx, rx) = std::sync::mpsc::channel();
    let job = thread::spawn(move || {
        while matches!(rx.try_recv(), Err(std::sync::mpsc::TryRecvError::Empty)) {
            r.poll().unwrap()
        }
        r.usage()
    });
    let pair = |s, b| issue(SECRET, s, b, 60).unwrap();
    let mut bad = pair("one", true);
    bad.1.push('x');
    assert!(allocate(addr, bad).is_err());
    let expired = issue(SECRET, "one", false, 1).unwrap();
    thread::sleep(Duration::from_millis(1100));
    assert!(allocate(addr, expired).is_err());
    let listener = allocate(addr, pair("one", true)).unwrap();
    let dial = allocate(addr, pair("one", false)).unwrap();
    let other = allocate(addr, pair("two", false)).unwrap();
    let same = allocate(addr, pair("one", true)).unwrap();
    assert!(allocate(addr, pair("two", true))
        .err()
        .unwrap()
        .to_string()
        .contains("486"));
    send(&other, &listener.1, b"bad");
    send(&same, &listener.1, b"bad");
    send(&dial, &listener.1, b"large");
    send(&dial, &listener.1, b"ok");
    let mut buf = [0; 512];
    let (n, src) = listener.0.recv_from(&mut buf).unwrap();
    assert_eq!(
        turn::unwrap_incoming(Some(&listener.1), &buf[..n], src).unwrap(),
        (b"ok".to_vec(), dial.1.relayed.unwrap())
    );
    tx.send(()).unwrap();
    let stats = job.join().unwrap();
    assert_eq!((stats.allocations, stats.bytes, stats.denied), (4, 2, 4));
}

#[test]
fn denied_permission_releases_allocation() {
    let server = UdpSocket::bind("127.0.0.1:0").unwrap();
    let addr = server.local_addr().unwrap();
    server.set_read_timeout(Some(WAIT)).unwrap();
    let worker = thread::spawn(move || {
        let key = dc_webrtc::crypto::md5(b"user:realm:password");
        let mut buf = [0; 1024];
        for (request, response) in [
            (m::ALLOCATE_REQUEST, m::ALLOCATE_ERROR),
            (m::ALLOCATE_REQUEST, m::ALLOCATE_SUCCESS),
            (m::CREATE_PERMISSION_REQUEST, m::CREATE_PERMISSION_ERROR),
            (m::REFRESH_REQUEST, m::REFRESH_SUCCESS),
        ] {
            let (n, client) = server.recv_from(&mut buf).expect("missing TURN request");
            let req = Message::decode(&buf[..n]).unwrap();
            assert_eq!(req.msg_type, request);
            let mut msg = Message::new(response);
            msg.transaction_id = req.transaction_id;
            match response {
                m::ALLOCATE_ERROR => {
                    msg.attrs = vec![
                        (a::ERROR_CODE, vec![0, 0, 4, 1]),
                        (a::REALM, b"realm".to_vec()),
                        (a::NONCE, b"nonce".to_vec()),
                    ]
                }
                m::ALLOCATE_SUCCESS => msg.attrs.push((
                    a::XOR_RELAYED_ADDRESS,
                    turn::xor_address_value(&addr, &msg.transaction_id),
                )),
                m::REFRESH_SUCCESS => {
                    assert!(req.check_integrity(&buf[..n], &key));
                    assert_eq!(req.attr(a::LIFETIME), Some([0u8; 4].as_slice()));
                    return;
                }
                _ => msg.attrs.push((a::ERROR_CODE, vec![0, 0, 4, 3])),
            }
            server
                .send_to(
                    &msg.encode(if response == m::ALLOCATE_ERROR {
                        None
                    } else {
                        Some(&key)
                    }),
                    client,
                )
                .unwrap();
        }
    });
    assert!(dc_webrtc::relay::Exposure::open(addr, "user", "password", addr).is_err());
    worker.join().unwrap();
}

#[test]
fn service_admission_and_credential_quota() {
    let mut relay = Relay::bind(
        "127.0.0.1:0".parse().unwrap(),
        SECRET.to_vec(),
        Limits::default(),
    )
    .unwrap();
    assert!(relay.admission(vec!["".into()], 1).is_err());
    assert!(relay.admission(vec![], 0).is_err());
    relay.admission(vec!["echo".into()], 1).unwrap();
    let addr = relay.address();
    let (tx, rx) = std::sync::mpsc::channel();
    let job = thread::spawn(move || {
        while rx.try_recv().is_err() {
            relay.poll().unwrap()
        }
        relay.current_usage()
    });
    let user = issue(SECRET, "echo", true, 60).unwrap();
    let _first = allocate(addr, user.clone()).unwrap();
    let duplicate = allocate(addr, user);
    let denied = allocate(addr, issue(SECRET, "other", false, 60).unwrap());
    tx.send(()).unwrap();
    let stats = job.join().unwrap();
    assert!(duplicate.is_err() && denied.is_err());
    assert_eq!((stats.allocations, stats.denied), (1, 2));
}
