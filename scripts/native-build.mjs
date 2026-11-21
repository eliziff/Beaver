import { copyFileSync } from "node:fs";
import path from "node:path";
import { cargo } from "./cargo.mjs";

// --alr: the ALR Quote Verifier's engine, with only what it reads (PDFs, the stores, its workbook), kept beside
// Beaver's as legal_structure_node-alr.dll so neither overwrites the other.
const flags = process.argv.slice(2), release = flags.includes("--release"), alr = flags.includes("--alr");
if (flags.some(flag => flag !== "--release" && flag !== "--alr") || new Set(flags).size !== flags.length)
    throw new Error("Use native:build [--release] [--alr]; Cargo overrides are not accepted");
cargo(["rustc", "--lib", "--crate-type", "cdylib", "--locked", "--offline", "--profile", release ? "release" : "iterate",
    ...(alr ? ["--no-default-features", "--features", "legalpdf,alr"] : []),
    "--manifest-path", "native/legal-structure-node/Cargo.toml"]).once("exit", code => {
    if (code !== 0 || !alr) return;
    const built = path.join("native/legal-structure-node/target", release ? "release" : "iterate", "legal_structure_node.dll");
    copyFileSync(built, built.replace(/\.dll$/u, "-alr.dll"));
});
