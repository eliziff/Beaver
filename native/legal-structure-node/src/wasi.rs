//! WebAssembly (WASI) binding over `dispatch` for the browser runtime.
//!
//! One C-ABI entry point takes a dispatch request and returns its reply behind a
//! `[u32 length]` prefix, which says how much to free.

use crate::dispatch;
use std::alloc::{GlobalAlloc, Layout, System};

/// The system allocator, kept ahead of what it is asked. It grows linear memory by the 64 KiB it lacks, some thousands
/// of times in a parse, and a growth costs the browser in proportion to the memory's size (0.4 ms at 150 MB, 1 ms at
/// 600 MB): so after each growth it is asked for a sixteenth of the memory's size and given it back, which it then
/// holds free. Linear memory never shrinks, so what an allocator takes beyond what the engine holds is the page's for
/// good: mimalloc (the addon's, node.rs) takes it by 32 MiB arenas and by a page per size class, and an engine holding
/// 146 MB had grown to 248 MB with it, where it grows to 202 MB with this (2026-11-17, a warm-up and a 67-page
/// judgment; the page then held 420 MB where it had held 460 MB, and a cold import took 2.15 s where it took 2.09 s).
struct Ahead;

impl Ahead {
    /// # Safety
    /// As [`GlobalAlloc::alloc`]: `take` is one of the system allocator's calls.
    unsafe fn taking(take: impl FnOnce() -> *mut u8) -> *mut u8 {
        let before = core::arch::wasm32::memory_size(0);
        let taken = take();
        let pages = core::arch::wasm32::memory_size(0);
        if pages != before {
            let chunk = Layout::from_size_align_unchecked((pages << 12).max(4 << 20), 16);
            let held = System.alloc(chunk);
            if !held.is_null() { System.dealloc(held, chunk); }
        }
        taken
    }
}

// SAFETY: every call is the system allocator's own, with the layout it was given.
unsafe impl GlobalAlloc for Ahead {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 { Self::taking(|| System.alloc(layout)) }
    unsafe fn alloc_zeroed(&self, layout: Layout) -> *mut u8 { Self::taking(|| System.alloc_zeroed(layout)) }
    unsafe fn dealloc(&self, pointer: *mut u8, layout: Layout) { System.dealloc(pointer, layout) }
    unsafe fn realloc(&self, pointer: *mut u8, layout: Layout, size: usize) -> *mut u8 {
        Self::taking(|| System.realloc(pointer, layout, size))
    }
}

#[global_allocator]
static ALLOCATOR: Ahead = Ahead;

extern "C" {
    fn __wasm_call_ctors();
}

/// The engine's constructors, run once by its host (wasi.mjs's `initialize`). Naming them here keeps the linker from
/// wrapping every export in a run of the constructors and the exit handlers, which an engine called many times runs
/// once.
///
/// # Safety
/// Called once, before any other export.
#[no_mangle]
pub unsafe extern "C" fn _initialize() {
    __wasm_call_ctors();
}

#[no_mangle]
pub extern "C" fn authorities_alloc(length: usize) -> *mut u8 {
    let mut buffer = vec![0u8; length].into_boxed_slice();
    let pointer = buffer.as_mut_ptr();
    std::mem::forget(buffer);
    pointer
}

/// # Safety
/// `pointer` and `length` must come from `authorities_alloc` or a returned frame
/// (whose length is its four-byte prefix plus four).
#[no_mangle]
pub unsafe extern "C" fn authorities_free(pointer: *mut u8, length: usize) {
    drop(Box::from_raw(std::ptr::slice_from_raw_parts_mut(pointer, length)));
}

/// # Safety
/// `pointer` must address `length` initialized bytes from `authorities_alloc`.
#[no_mangle]
pub unsafe extern "C" fn authorities_call(pointer: *const u8, length: usize) -> *mut u8 {
    let reply = dispatch::call(std::slice::from_raw_parts(pointer, length), None);
    let mut out = Vec::with_capacity(4 + reply.len());
    out.extend_from_slice(&(reply.len() as u32).to_le_bytes());
    out.extend_from_slice(&reply);
    let mut out = out.into_boxed_slice();
    let pointer = out.as_mut_ptr();
    std::mem::forget(out);
    pointer
}
