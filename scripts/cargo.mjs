// Cargo for this workspace, as every build of it runs: node scripts/cargo.mjs <cargo arguments>. The builds share one
// target folder, and Cargo names a crate's build without its compiler flags, so a build with other flags (a plain
// `cargo build` beside the addon's) replaces every shared crate's build and the next one rebuilds them all.
import "./background-work.mjs";
import { spawn } from "node:child_process";
import { constants, homedir, setPriority } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const checkout = path.resolve(import.meta.dirname, "..");

/** The environment every build of the workspace (this checkout's, or `root`'s) runs in: four jobs (crates and a crate's
 * codegen units in parallel; one job compiled the whole stack on one core, and the job count is no part of a crate's
 * build identity, so it rebuilds nothing), no flags of the caller's, paths remapped. */
export function cargoEnv(root = checkout, target) {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
        !key.startsWith("CARGO_PROFILE_") && !(key.startsWith("CARGO_TARGET_") && /_(RUSTFLAGS|LINKER)$/.test(key)) &&
        !["RUSTFLAGS", "CARGO_ENCODED_RUSTFLAGS",
            "CARGO_INCREMENTAL", "CARGO_BUILD_RUSTFLAGS", "CARGO_BUILD_TARGET",
            "RUSTC_WRAPPER", "RUSTC_WORKSPACE_WRAPPER"].includes(key)));
    env.CARGO_TARGET_DIR = path.join(root, "native/legal-structure-node/target");
    env.CARGO_BUILD_JOBS = "4";
    env.CARGO_ENCODED_RUSTFLAGS = [[homedir(), "/home"],
        [process.env.RUSTUP_HOME ?? path.join(homedir(), ".rustup"), "/rustup"],
        [process.env.CARGO_HOME ?? path.join(homedir(), ".cargo"), "/cargo"], [root, "/workspace"]]
        .map(([from, to]) => `--remap-path-prefix=${from}=${to}`).join("\x1f");
    // The browser build uses SIMD for memchr and the regex prefilters.
    if (target === "wasm32-wasip1") env.CARGO_ENCODED_RUSTFLAGS += "\x1f-Ctarget-feature=+simd128";
    // An x86-64 build targets x86-64-v2 (SSE4.2, POPCNT), which every machine Windows 11 runs on has: rounding is an
    // instruction, not a call into the C runtime.
    if (target ? target.startsWith("x86_64") : process.arch === "x64") env.CARGO_ENCODED_RUSTFLAGS += "\x1f-Ctarget-cpu=x86-64-v2";
    return env;
}

/** Cargo with these arguments, from the workspace root, yielding to interactive work; its exit code becomes ours. */
export function cargo(args) {
    const targetAt = args.indexOf("--target");
    const target = targetAt >= 0 ? args[targetAt + 1] : args.find(arg => arg.startsWith("--target="))?.slice(9);
    const child = spawn("cargo", args, { cwd: checkout, env: cargoEnv(checkout, target), stdio: "inherit" });
    child.once("spawn", () => setPriority(child.pid, constants.priority.PRIORITY_BELOW_NORMAL));
    child.once("error", error => { console.error(error.message); process.exitCode = 1; });
    child.once("exit", code => { process.exitCode = code ?? 1; });
    return child;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) cargo(process.argv.slice(2));
