//! Bytes in the engine's calls (native/legal-structure-node's dispatch): a request's bytes travel after its JSON, each
//! Uint8Array its arguments hold written as `{"$bytes": [offset, length]}` (shared/structure-engine.mjs), and a reply's
//! the same way after its own. What reads or writes bytes in a call's types names these, wherever it lives.

use serde::de::Error as _;
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use std::cell::{Cell, RefCell};

thread_local! {
    /// The bytes after a request's JSON while its call runs, and those its reply carries after its own.
    static REQUEST_BYTES: Cell<&'static [u8]> = const { Cell::new(&[]) };
    static REPLY_BYTES: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
}

/// Bytes a request holds: each Uint8Array its arguments hold, which structure-engine.mjs writes as
/// `{"$bytes": [offset, length]}` and puts after the JSON.
#[derive(Clone)]
pub struct Bytes(pub Vec<u8>);

/// Bytes a reply holds, put after its JSON the same way, which structure-engine.mjs revives as the host's buffer.
pub struct Buffer(pub Vec<u8>);

impl std::ops::Deref for Bytes {
    type Target = [u8];
    fn deref(&self) -> &[u8] {
        &self.0
    }
}

#[derive(serde::Deserialize, Serialize)]
struct BytesAt {
    #[serde(rename = "$bytes")]
    at: (usize, usize),
}

impl<'de> Deserialize<'de> for Bytes {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let BytesAt { at: (start, length) } = BytesAt::deserialize(deserializer)?;
        let bytes = REQUEST_BYTES.with(|bytes| bytes.get().get(start..start.saturating_add(length)).map(<[u8]>::to_vec));
        bytes.map(Bytes).ok_or_else(|| D::Error::custom("bytes past the request's end"))
    }
}

impl Serialize for Buffer {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let start = REPLY_BYTES.with_borrow_mut(|reply| {
            reply.extend_from_slice(&self.0);
            reply.len() - self.0.len()
        });
        BytesAt { at: (start, self.0.len()) }.serialize(serializer)
    }
}

/// What TypeScript is told of bytes: any Uint8Array in a request, Node's buffer in a reply.
#[cfg(feature = "binding-types")]
macro_rules! bytes_ts {
    ($($type:ty => $name:literal),*) => {$(
        impl ts_rs::TS for $type {
            type WithoutGenerics = Self;
            type OptionInnerType = Self;
            fn name(_: &ts_rs::Config) -> String {
                $name.to_owned()
            }
            fn inline(config: &ts_rs::Config) -> String {
                Self::name(config)
            }
        }
    )*};
}
#[cfg(feature = "binding-types")]
bytes_ts!(Bytes => "Uint8Array", Buffer => "Buffer");

/// Runs `call` with a request's bytes as the ones its `Bytes` read, forgotten once it returns or unwinds.
pub fn with_request_bytes<R>(bytes: &[u8], call: impl FnOnce() -> R) -> R {
    struct Forget;
    impl Drop for Forget {
        fn drop(&mut self) {
            REQUEST_BYTES.set(&[]);
        }
    }
    // SAFETY: the request outlives the call, and its bytes are forgotten (`Forget`) before the call returns.
    REQUEST_BYTES.set(unsafe { std::mem::transmute::<&[u8], &'static [u8]>(bytes) });
    let _forget = Forget;
    call()
}

/// The bytes the reply just written holds after its JSON, taken.
pub fn take_reply_bytes() -> Vec<u8> {
    REPLY_BYTES.take()
}
