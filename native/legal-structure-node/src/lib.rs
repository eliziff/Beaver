//! Legal structure and PDF operations for Authorities and Beaver.
//! `engine` holds every operation and `dispatch` names them (the local A2AJ store is legal_structure_features'
//! a2aj_store); `node` binds that one call for Node-API and `wasi` for the browser's WebAssembly runtime.

// The citation engine's data (legal-citations-data): this program runs the citation engine, whose data the program supplies.
use legal_citations_data as _;
use legal_citations as _;
#[cfg(feature = "legalpdf")]
pub mod assembly;
#[cfg(feature = "binding-types")]
pub mod bindings;
mod dispatch;
pub mod engine;
#[cfg(not(target_arch = "wasm32"))]
mod node;
pub mod source;
#[cfg(target_arch = "wasm32")]
mod wasi;
