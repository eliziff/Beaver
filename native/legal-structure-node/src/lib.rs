//! Legal structure and PDF operations for Authorities and Beaver.
//! `engine` holds core document operations, domain `*_ops` modules expose RPC operations over `rpc`,
//! `node` binds `rpc::call` for Node-API and `wasi` binds it for the browser WebAssembly runtime.

// The citation engine's data (legal-citations-data): this program runs the citation engine, whose data the program supplies.
use legal_citations as _;
use legal_citations_data as _;

#[cfg(feature = "alr")]
mod alr_ops;
#[cfg(feature = "binding-types")]
pub mod bindings;
mod citation_ops;
mod document_ops;
#[cfg(feature = "docx")]
mod docx_ops;
pub mod engine;
#[cfg(not(target_arch = "wasm32"))]
mod node;
#[cfg(feature = "legalpdf")]
mod pdf_ops;
#[cfg(feature = "beaver")]
mod research_ops;
pub mod rpc;
pub mod source;
mod store_ops;
#[cfg(target_arch = "wasm32")]
mod wasi;
