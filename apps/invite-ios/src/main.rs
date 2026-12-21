// Local CI driver. Keep invitation and return codes out of command arguments.
use std::io::{self, BufRead, Write};
fn main() {
    for line in io::stdin().lock().lines().map_while(Result::ok) {
        let Some((code, servers)) = line.split_once(' ') else {
            break;
        };
        let servers = if servers == "-" { "" } else { servers };
        let method = std::env::var("RPC_METHOD").unwrap_or_default();
        let body = std::env::var("RPC_BODY").unwrap_or_default();
        let turn = std::env::var("RPC_TURN").unwrap_or_default();
        let result = invite_ios::invoke(code, servers, "", &method, &body, &turn, |s| {
            println!("reply {s}");
            let _ = io::stdout().flush();
        });
        match result {
            Ok(_) if method.is_empty() => println!("ok"),
            Ok(out) => print!("{out}"),
            Err(message) => println!("failed {message}"),
        }
        let _ = io::stdout().flush();
    }
}
