//! One-way binary filter for native endpoints using stdio transports.
//! Length prefixes apply only to the pipes. A DataChannel carries the inner
//! message unchanged. Use one encoder and one decoder per endpoint.
use dc_connect::adapter::{Adapter, FRAME_HEADER_BYTES, MAX_PAYLOAD};
use std::io::{self, Read, Write};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<_> = std::env::args().skip(1).collect();
    let [file, role, operation] = args.as_slice() else {
        return Err("usage: dc-connect-adapt FILE.connect.json client|server encode|decode".into());
    };
    let client = match role.as_str() {
        "client" => true,
        "server" => false,
        _ => return Err("expected client or server".into()),
    };
    let encode = match operation.as_str() {
        "encode" => true,
        "decode" => false,
        _ => return Err("expected encode or decode".into()),
    };
    let adapter = Adapter::new(&std::fs::read(file)?)?;
    let mut input = io::stdin().lock();
    let mut output = io::stdout().lock();
    let mut prefix = [0; 4];
    let mut bytes = Vec::new();
    while input.read(&mut prefix[..1])? != 0 {
        input.read_exact(&mut prefix[1..])?;
        let size = u32::from_be_bytes(prefix) as usize;
        if !(FRAME_HEADER_BYTES..=MAX_PAYLOAD + FRAME_HEADER_BYTES).contains(&size) {
            return Err("invalid frame size".into());
        }
        bytes.resize(size, 0);
        input.read_exact(&mut bytes)?;
        let frame = if encode {
            adapter.to_connect(client, &bytes)?
        } else {
            adapter.to_grpc(!client, &bytes)?
        };
        output.write_all(&(frame.len() as u32).to_be_bytes())?;
        output.write_all(&frame)?;
        output.flush()?;
    }
    Ok(())
}
