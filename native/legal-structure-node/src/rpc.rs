//! RPC framing, document handles, and domain-split operation registration.
//!
//! Request frame: `[u32 json length][json {op, args}][bytes]`.
//! Reply frame: `[u8 ok][u32 json length][json][bytes]`.

use crate::engine::{Failure, NativeDocument};
use serde::de::{DeserializeOwned, Error as _};
use serde::ser::SerializeMap;
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use serde_json::value::RawValue;
use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};

pub use engine_bytes::{Buffer, Bytes};

/// Reports OCR progress, `(recognized, total)` pages.
#[cfg(feature = "legalpdf")]
pub use legalpdf::RecognitionProgress as Progress;
/// An engine without the parser recognizes nothing.
#[cfg(not(feature = "legalpdf"))]
pub type Progress<'a> = Option<&'a (dyn Fn(usize, usize) + Sync)>;

static DOCUMENTS: Mutex<(u32, BTreeMap<u32, Arc<NativeDocument>>)> = Mutex::new((0, BTreeMap::new()));

fn documents() -> std::sync::MutexGuard<'static, (u32, BTreeMap<u32, Arc<NativeDocument>>)> {
    DOCUMENTS.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// An opaque handle to a `NativeDocument` held by JavaScript as `{"$document": id}`.
pub struct Handle(pub Arc<NativeDocument>);

impl Handle {
    pub fn new(document: NativeDocument) -> Self {
        Self(Arc::new(document))
    }
}

impl std::ops::Deref for Handle {
    type Target = NativeDocument;
    fn deref(&self) -> &NativeDocument {
        &self.0
    }
}

#[cfg(feature = "binding-types")]
impl ts_rs::TS for Handle {
    type WithoutGenerics = Self;
    type OptionInnerType = Self;
    fn ident(_: &ts_rs::Config) -> String { "NativeDocument".to_owned() }
    fn name(config: &ts_rs::Config) -> String { Self::ident(config) }
    fn inline(_: &ts_rs::Config) -> String { "{ readonly $nativeDocument: never }".to_owned() }
    fn decl(config: &ts_rs::Config) -> String { format!("type NativeDocument = {};", Self::inline(config)) }
    fn output_path() -> Option<std::path::PathBuf> { Some("NativeDocument.ts".into()) }
}

impl<'de> Deserialize<'de> for Handle {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let handle = u32::deserialize(deserializer)?;
        documents().1.get(&handle).cloned().map(Handle).ok_or_else(|| D::Error::custom("document handle was released"))
    }
}

impl Serialize for Handle {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let handle = {
            let mut documents = documents();
            documents.0 += 1;
            let handle = documents.0;
            documents.1.insert(handle, Arc::clone(&self.0));
            handle
        };
        let mut map = serializer.serialize_map(Some(1))?;
        map.serialize_entry("$document", &handle)?;
        map.end()
    }
}

/// Emits `unknown` in `ts-rs` while still serializing/deserializing `T`.
pub struct Untyped<T>(pub T);

impl<'de, T: Deserialize<'de>> Deserialize<'de> for Untyped<T> {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> { T::deserialize(deserializer).map(Untyped) }
}
impl<T: Serialize> Serialize for Untyped<T> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> { self.0.serialize(serializer) }
}
#[cfg(feature = "binding-types")]
impl<T> ts_rs::TS for Untyped<T> {
    type WithoutGenerics = Self;
    type OptionInnerType = Self;
    fn name(_: &ts_rs::Config) -> String { "unknown".to_owned() }
    fn inline(config: &ts_rs::Config) -> String { Self::name(config) }
}

/// Emits `Partial<T>` in `ts-rs` so optional serde fields need not be passed by callers.
pub struct Defaulted<T>(pub T);

impl<'de, T: Deserialize<'de>> Deserialize<'de> for Defaulted<T> {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> { T::deserialize(deserializer).map(Defaulted) }
}
#[cfg(feature = "binding-types")]
impl<T: ts_rs::TS> ts_rs::TS for Defaulted<T> {
    type WithoutGenerics = Defaulted<ts_rs::Dummy>;
    type OptionInnerType = Self;
    fn name(config: &ts_rs::Config) -> String { format!("Partial<{}>", T::name(config)) }
    fn inline(config: &ts_rs::Config) -> String { format!("Partial<{}>", T::inline(config)) }
    fn visit_dependencies(visitor: &mut impl ts_rs::TypeVisitor) where Self: 'static { T::visit_dependencies(visitor); }
    fn visit_generics(visitor: &mut impl ts_rs::TypeVisitor) where Self: 'static { T::visit_generics(visitor); visitor.visit::<T>(); }
}

pub(crate) fn camel(name: &str) -> String {
    let mut parts = name.split('_');
    let first = parts.next().unwrap_or_default().to_owned();
    parts.fold(first, |name, part| {
        let mut chars = part.chars();
        name + &chars.next().map(|first| first.to_uppercase().chain(chars).collect::<String>()).unwrap_or_default()
    })
}

pub(crate) fn parse_arg<T: DeserializeOwned>(name: &str, raw: Option<&RawValue>) -> Result<T, Failure> {
    let json = raw.map_or("null", RawValue::get);
    serde_json::from_str(json).map_err(|error| format!("invalid argument {}: {error}", camel(name)).into())
}

pub(crate) fn encode_ok(output: &impl Serialize) -> Result<Vec<u8>, Failure> {
    let mut frame = vec![1u8, 0, 0, 0, 0];
    serde_json::to_writer(&mut frame, output).map_err(|error| error.to_string())?;
    let json_len = (frame.len() - 5) as u32;
    frame[1..5].copy_from_slice(&json_len.to_le_bytes());
    let bytes = engine_bytes::take_reply_bytes();
    if !bytes.is_empty() {
        frame.extend_from_slice(&bytes);
    }
    Ok(frame)
}

fn encode_err(failure: &Failure) -> Vec<u8> {
    let mut frame = vec![0u8, 0, 0, 0, 0];
    let _ = serde_json::to_writer(&mut frame, failure);
    let json_len = (frame.len() - 5) as u32;
    frame[1..5].copy_from_slice(&json_len.to_le_bytes());
    frame
}

macro_rules! define_operations {
    ($progress:ident; $(
        $(#[doc = $doc:literal])*
        $(#[cfg($cfg:meta)])*
        $mode:ident $name:literal ($($arg:ident: $type:ty),* $(,)?) -> $reply:ty $body:block
    )*) => {
        #[allow(unused_variables)]
        pub(crate) fn dispatch(op: &str, args: &[&serde_json::value::RawValue], $progress: crate::rpc::Progress)
            -> Option<Result<Vec<u8>, crate::engine::Failure>>
        {
            match op {
                $($(#[cfg($cfg)])* $name => {
                    Some((|| -> Result<Vec<u8>, crate::engine::Failure> {
                        #[allow(unused_mut)]
                        let mut _args = args.iter();
                        $(let $arg: $type = $crate::rpc::parse_arg(stringify!($arg), _args.next().copied())?;)*
                        let reply: $reply = $body;
                        $crate::rpc::encode_ok(&reply)
                    })())
                })*
                _ => None,
            }
        }

        #[cfg(feature = "binding-types")]
        pub(crate) fn operations(table: &mut crate::bindings::Table) -> Result<(), ts_rs::ExportError> {
            $($(#[cfg($cfg)])* {
                table.operation($name, stringify!($mode), &[$($doc),*]);
                $(table.argument::<$type>(stringify!($arg))?;)*
                table.reply::<$reply>()?;
            })*
            Ok(())
        }
    };
}
pub(crate) use define_operations;

#[derive(Deserialize)]
struct RequestEnvelope<'a> {
    op: &'a str,
    #[serde(borrow, default)]
    args: Vec<&'a RawValue>,
}

fn dispatch_all(op: &str, args: &[&RawValue], progress: Progress) -> Result<Vec<u8>, Failure> {
    if let Some(res) = crate::document_ops::dispatch(op, args, progress) { return res; }
    #[cfg(feature = "docx")]
    if let Some(res) = crate::docx_ops::dispatch(op, args, progress) { return res; }
    #[cfg(feature = "legalpdf")]
    if let Some(res) = crate::pdf_ops::dispatch(op, args, progress) { return res; }
    if let Some(res) = crate::citation_ops::dispatch(op, args, progress) { return res; }
    if let Some(res) = crate::store_ops::dispatch(op, args, progress) { return res; }
    #[cfg(feature = "beaver")]
    if let Some(res) = crate::research_ops::dispatch(op, args, progress) { return res; }
    #[cfg(feature = "alr")]
    if let Some(res) = crate::alr_ops::dispatch(op, args, progress) { return res; }
    Err(format!("unknown engine operation {op}").into())
}

#[cfg(feature = "binding-types")]
pub(crate) fn operations(table: &mut crate::bindings::Table) -> Result<(), ts_rs::ExportError> {
    crate::document_ops::operations(table)?;
    #[cfg(feature = "docx")]
    crate::docx_ops::operations(table)?;
    #[cfg(feature = "legalpdf")]
    crate::pdf_ops::operations(table)?;
    crate::citation_ops::operations(table)?;
    crate::store_ops::operations(table)?;
    #[cfg(feature = "beaver")]
    crate::research_ops::operations(table)?;
    #[cfg(feature = "alr")]
    crate::alr_ops::operations(table)?;
    Ok(())
}

/// Runs one framed request and frames its reply. A panic is reported as the call's error.
pub fn call(request: &[u8], progress: Progress) -> Vec<u8> {
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| -> Result<Vec<u8>, Failure> {
        let header = request.get(..4).ok_or("truncated engine request")?;
        let json_length = u32::from_le_bytes(header.try_into().unwrap()) as usize;
        let json = request.get(4..4 + json_length).ok_or("truncated engine request")?;
        let envelope: RequestEnvelope<'_> = serde_json::from_slice(json).map_err(|error| error.to_string())?;
        if envelope.op == "releaseDocument" {
            let handle: u32 = parse_arg("document", envelope.args.first().copied())?;
            documents().1.remove(&handle);
            return encode_ok(&serde_json::Value::Null);
        }
        engine_bytes::with_request_bytes(&request[4 + json_length..], || dispatch_all(envelope.op, &envelope.args, progress))
    }));
    match result {
        Ok(Ok(frame)) => frame,
        Ok(Err(failure)) => { let _ = engine_bytes::take_reply_bytes(); encode_err(&failure) }
        Err(panic) => {
            let _ = engine_bytes::take_reply_bytes();
            let message = panic.downcast_ref::<&str>().map(|text| (*text).to_owned())
                .or_else(|| panic.downcast_ref::<String>().cloned())
                .unwrap_or_else(|| "engine panicked".to_owned());
            encode_err(&Failure::from(message))
        }
    }
}
