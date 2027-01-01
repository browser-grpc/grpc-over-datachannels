//! Optional mux payload conversion. Keep the backend on standard Connect and
//! leave status details, deadlines and duplicate application metadata intact.
use dc_connect::status::code;

#[cfg(feature = "dcs1")]
use grpc_dc::{dcs1::Dcs1Schema, MethodKind};

#[derive(Clone, Default)]
pub struct Codecs {
    #[cfg(feature = "dcs1")]
    schema: Option<Dcs1Schema>,
}

#[derive(Clone, Default)]
pub enum Payloads {
    #[default]
    Passthrough,
    #[cfg(feature = "dcs1")]
    Dcs1 { schema: Dcs1Schema, path: String },
}

type Failure = (u8, String);
#[cfg(feature = "dcs1")]
fn status(e: grpc_dc::Status) -> Failure {
    (e.code as u8, e.message)
}

impl Codecs {
    pub fn load(file: &str) -> Result<Self, String> {
        #[cfg(feature = "dcs1")]
        {
            let bytes = std::fs::read(file).map_err(|e| e.to_string())?;
            let schema = Dcs1Schema::from_binding(&bytes).map_err(|e| e.message)?;
            Ok(Self {
                schema: Some(schema),
            })
        }
        #[cfg(not(feature = "dcs1"))]
        {
            let _ = file;
            Err("rebuild connect_gateway with --features dcs1".into())
        }
    }

    pub fn select(
        &self,
        path: &str,
        unary: bool,
        metadata: &mut Vec<(String, String)>,
    ) -> Result<Payloads, Failure> {
        let mut markers = metadata
            .iter()
            .filter(|(k, _)| k.eq_ignore_ascii_case("dc-codec"));
        let first = markers.next();
        if markers.next().is_some()
            || metadata
                .iter()
                .any(|(k, _)| k.eq_ignore_ascii_case("dc-struct-schema"))
        {
            return Err((code::INVALID_ARGUMENT, "ambiguous payload codec".into()));
        }
        let Some((_, marker)) = first else {
            return Ok(Payloads::Passthrough);
        };
        let disabled = || (code::UNIMPLEMENTED, "DCS1 disabled".into());
        #[cfg(not(feature = "dcs1"))]
        {
            let _ = (path, unary, marker);
            Err(disabled())
        }
        #[cfg(feature = "dcs1")]
        {
            let schema = self.schema.as_ref().ok_or_else(disabled)?;
            schema.check_marker(path, marker).map_err(status)?;
            if unary != matches!(schema.kind(path).map_err(status)?, MethodKind::Unary) {
                return Err((code::INVALID_ARGUMENT, "DCS1 method kind mismatch".into()));
            }
            for (key, value) in metadata.iter() {
                match key.to_ascii_lowercase().as_str() {
                    "content-type"
                        if !matches!(
                            value.as_str(),
                            "application/proto" | "application/connect+proto"
                        ) =>
                    {
                        return Err((
                            code::INVALID_ARGUMENT,
                            "conflicting DCS1 content type".into(),
                        ))
                    }
                    "content-encoding" | "connect-content-encoding" if value != "identity" => {
                        return Err((
                            code::UNIMPLEMENTED,
                            "DCS1 mux requires identity compression".into(),
                        ))
                    }
                    _ => {}
                }
            }
            metadata.retain(|(k, _)| {
                !matches!(
                    k.to_ascii_lowercase().as_str(),
                    "dc-codec" | "accept-encoding" | "connect-accept-encoding"
                )
            });
            Ok(Payloads::Dcs1 {
                schema: schema.clone(),
                path: path.to_owned(),
            })
        }
    }
}

impl Payloads {
    pub fn convert(
        &self,
        request: bool,
        compressed: bool,
        bytes: Vec<u8>,
    ) -> Result<Vec<u8>, Failure> {
        match self {
            Self::Passthrough => {
                let _ = (request, compressed);
                Ok(bytes)
            }
            #[cfg(feature = "dcs1")]
            Self::Dcs1 { schema, path } => {
                if compressed {
                    return Err((
                        code::UNIMPLEMENTED,
                        "DCS1 mux requires identity compression".into(),
                    ));
                }
                if request {
                    schema.to_protobuf(path, true, &bytes).map_err(status)
                } else {
                    schema.to_struct(path, false, &bytes).map_err(status)
                }
            }
        }
    }
}
