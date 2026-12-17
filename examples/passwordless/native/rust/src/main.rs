#[path = "vault_pb.rs"]
mod pb;
mod vault_grpc_dc;
use async_trait::async_trait;
use bytes::Bytes;
use futures_util::TryStreamExt;
use grpc_dc::Code;
use grpc_dc::{CallCtx, DcTransport, RequestStream, ResponseStream, Server, Status};
use jsonwebtoken::{decode, Algorithm, DecodingKey, Validation};
use serde::Deserialize;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use vault_grpc_dc::{vault_service, Vault};

struct StdioDc {
    tx: tokio::sync::Mutex<tokio::io::Stdout>,
    rx: tokio::sync::Mutex<tokio::io::Stdin>,
}

#[async_trait]
impl DcTransport for StdioDc {
    async fn send(&self, msg: Bytes) -> Result<(), Status> {
        let mut tx = self.tx.lock().await;
        tx.write_u32(msg.len() as u32)
            .await
            .map_err(|e| Status::unavailable(format!("stdio write: {e}")))?;
        tx.write_all(&msg)
            .await
            .map_err(|e| Status::unavailable(format!("stdio write: {e}")))?;
        tx.flush()
            .await
            .map_err(|e| Status::unavailable(format!("stdio write: {e}")))?;
        Ok(())
    }

    async fn next(&self) -> Option<Result<Bytes, Status>> {
        let mut rx = self.rx.lock().await;
        let len = match rx.read_u32().await {
            Ok(n) if n <= 16777216 => n as usize,
            Ok(_) => return None,
            Err(_) => return None,
        };
        let mut buf = vec![0u8; len];
        match rx.read_exact(&mut buf).await {
            Ok(_) => Some(Ok(Bytes::from(buf))),
            Err(e) => Some(Err(Status::unavailable(format!("stdio read: {e}")))),
        }
    }
}

impl grpc_dc::Message for crate::pb::Request {
    fn encode(&self) -> Vec<u8> {
        crate::pb::Request::encode(self)
    }

    fn decode(bytes: &[u8]) -> Result<Self, grpc_dc::Status> {
        crate::pb::Request::decode(bytes).map_err(grpc_dc::Status::invalid_argument)
    }
}

impl grpc_dc::Message for crate::pb::Reply {
    fn encode(&self) -> Vec<u8> {
        crate::pb::Reply::encode(self)
    }

    fn decode(bytes: &[u8]) -> Result<Self, grpc_dc::Status> {
        crate::pb::Reply::decode(bytes).map_err(grpc_dc::Status::invalid_argument)
    }
}

#[derive(Deserialize)]
struct Claims {
    sub: String,
    sid: String,
    jti: String,
    iat: u64,
    exp: u64,
    scope: String,
    #[serde(default)]
    roles: Vec<String>,
}

#[derive(Deserialize)]
struct Decision {
    iss: String,
    aud: String,
    sub: String,
    scopes: Vec<String>,
    roles: Vec<String>,
}

fn online(issuer: String) -> impl Fn(&CallCtx, &str, &str, &str) -> Result<(), Status> {
    let uri = issuer.parse::<ureq::http::Uri>().expect("issuer origin");
    assert!(
        uri.host().is_some()
            && !uri.authority().unwrap().as_str().contains('@')
            && uri.path() == "/"
            && uri.query().is_none()
            && (uri.scheme_str() == Some("https")
                || (uri.scheme_str() == Some("http") && uri.host() == Some("localhost")))
    );
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .max_redirects(0)
        .timeout_global(Some(std::time::Duration::from_secs(3)))
        .build()
        .into();
    move |ctx, provider, scope, role| {
        let invalid = || Status::new(Code::Unauthenticated, "Valid bearer token required");
        let value = ctx.metadata.get("authorization").ok_or_else(invalid)?;
        if provider != "passkey" || !value.starts_with("Bearer ") || value.len() > 8199 {
            return Err(invalid());
        }
        let decision: Decision = tokio::task::block_in_place(|| {
            let mut res = agent
                .post(format!("{issuer}/auth/inspect"))
                .header("Origin", &issuer)
                .header("Authorization", value)
                .header("Content-Type", "application/json")
                .send("{}")
                .map_err(|_| invalid())?;
            if res.status() != 200 {
                return Err(invalid());
            }
            res.body_mut()
                .with_config()
                .limit(16384)
                .read_json()
                .map_err(|_| invalid())
        })?;
        if decision.iss != issuer || decision.aud != "example.Vault" || decision.sub.is_empty() {
            return Err(invalid());
        }
        if (!role.is_empty() && !decision.roles.iter().any(|r| r == role))
            || !scope
                .split_whitespace()
                .all(|s| decision.scopes.iter().any(|v| v == s))
        {
            return Err(Status::new(
                Code::PermissionDenied,
                "Insufficient permissions",
            ));
        }
        Ok(())
    }
}

fn verifier(
    issuer: String,
    jwk: String,
) -> impl Fn(&CallCtx, &str, &str, &str) -> Result<(), Status> {
    assert!(!issuer.is_empty());
    let jwk: serde_json::Value = serde_json::from_str(&jwk).expect("public JWK");
    assert_eq!(jwk["kty"], "EC");
    assert_eq!(jwk["crv"], "P-256");
    let key =
        DecodingKey::from_ec_components(jwk["x"].as_str().unwrap(), jwk["y"].as_str().unwrap())
            .unwrap();
    let mut policy = Validation::new(Algorithm::ES256);
    policy.leeway = 0;
    policy.validate_nbf = true;
    policy.set_issuer(&[issuer]);
    policy.set_audience(&["example.Vault"]);
    policy.set_required_spec_claims(&["iss", "aud", "exp", "sub"]);
    move |ctx, provider, scope, role| {
        let invalid = || Status::new(Code::Unauthenticated, "Valid bearer token required");
        let raw = ctx
            .metadata
            .get("authorization")
            .and_then(|s| s.strip_prefix("Bearer "))
            .ok_or_else(invalid)?;
        if provider != "passkey" || raw.len() > 8192 {
            return Err(invalid());
        }
        let jwt = decode::<Claims>(raw, &key, &policy).map_err(|_| invalid())?;
        let c = jwt.claims;
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|_| invalid())?
            .as_secs();
        if jwt.header.typ.as_deref() != Some("at+jwt")
            || c.sub.is_empty()
            || c.sid.is_empty()
            || c.jti.is_empty()
            || c.iat > now
            || c.exp <= now
        {
            return Err(invalid());
        }
        if (!role.is_empty() && !c.roles.iter().any(|r| r == role))
            || !scope
                .split_whitespace()
                .all(|s| c.scope.split(' ').any(|v| v == s))
        {
            return Err(Status::new(
                Code::PermissionDenied,
                "Insufficient permissions",
            ));
        }
        Ok(())
    }
}

type Verifier = dyn Fn(&CallCtx, &str, &str, &str) -> Result<(), Status> + Send + Sync;
struct Service(Option<Arc<Verifier>>);
async fn receive(
    input: &mut RequestStream<pb::Request>,
    ctx: &CallCtx,
    check: &Option<Arc<Verifier>>,
) -> Result<Option<pb::Request>, Status> {
    let Some(check) = check else {
        return input.try_next().await;
    };
    let read = input.try_next();
    tokio::pin!(read);
    loop {
        tokio::select! {
            result=&mut read=> {check(ctx,"passkey","","")?;return result;}
            _=tokio::time::sleep(std::time::Duration::from_secs(1))=>check(ctx,"passkey","","")?,
        }
    }
}
fn reply(message: String) -> pb::Reply {
    pb::Reply {
        message,
        ..Default::default()
    }
}
#[async_trait]
impl Vault for Service {
    async fn read(&self, _: pb::Request, _: CallCtx) -> Result<pb::Reply, Status> {
        Ok(reply("read".into()))
    }
    async fn write(&self, _: pb::Request, _: CallCtx) -> Result<pb::Reply, Status> {
        Ok(reply("write".into()))
    }
    async fn watch(&self, r: pb::Request, _: CallCtx) -> Result<ResponseStream<pb::Reply>, Status> {
        Ok(Box::pin(futures_util::stream::once(async move {
            Ok(reply(r.message))
        })))
    }
    async fn collect(
        &self,
        mut input: RequestStream<pb::Request>,
        ctx: CallCtx,
    ) -> Result<pb::Reply, Status> {
        while receive(&mut input, &ctx, &self.0).await?.is_some() {}
        Ok(reply("collected".into()))
    }
    async fn chat(
        &self,
        input: RequestStream<pb::Request>,
        ctx: CallCtx,
    ) -> Result<ResponseStream<pb::Reply>, Status> {
        let state = (input, ctx, self.0.clone());
        Ok(Box::pin(futures_util::stream::try_unfold(
            state,
            |(mut input, ctx, check)| async move {
                Ok(receive(&mut input, &ctx, &check)
                    .await?
                    .map(|r| (reply(r.message), (input, ctx, check))))
            },
        )))
    }
}
#[tokio::main]
async fn main() {
    let transport: Arc<dyn DcTransport> = Arc::new(StdioDc {
        tx: tokio::sync::Mutex::new(tokio::io::stdout()),
        rx: tokio::sync::Mutex::new(tokio::io::stdin()),
    });
    let issuer = std::env::var("VAULT_ISSUER").unwrap();
    let service = if std::env::var("VAULT_ONLINE").as_deref() == Ok("1") {
        let check = Arc::new(online(issuer));
        vault_service(Arc::new(Service(Some(check.clone()))), check)
    } else {
        vault_service(
            Arc::new(Service(None)),
            Arc::new(verifier(issuer, std::env::var("VAULT_JWK").unwrap())),
        )
    };
    Server::serve(transport, vec![service]).await;
}
