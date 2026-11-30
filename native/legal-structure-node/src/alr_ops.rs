//! ALR Quote Verifier stateful workbook runner operations.

use crate::rpc::{define_operations, Buffer, Handle};
use serde::Serialize;
use std::sync::{Arc, Mutex};

impl alr_verifier::Source for Handle {
    fn query(&self) -> &legal_structure::DocumentQuery { &self.0.query }
    fn structure(&self) -> &legal_structure::DocumentStructure { self.0.structure() }
    fn canlii(&self) -> Option<&str> { self.0.canlii.as_deref() }
    fn key(&self) -> usize { Arc::as_ptr(&self.0) as usize }
}

static RUNS: Mutex<(u32, Vec<(u32, alr_verifier::Run<Handle>)>)> = Mutex::new((0, Vec::new()));
const RUNS_KEPT: usize = 8;

#[derive(Serialize)]
#[cfg_attr(feature = "binding-types", derive(ts_rs::TS), ts(rename = "AlrStep"))]
#[serde(tag = "step", rename_all = "camelCase")]
pub(crate) enum AlrStep {
    Ask { run: u32, question: alr_verifier::Question },
    Done { name: String, workbook: Buffer, rows: Vec<alr_verifier::Row>, references: alr_verifier::References, signature: Option<String> },
}

fn alr_step(mut run: alr_verifier::Run<Handle>, answer: Option<alr_verifier::Answer<Handle>>, number: Option<u32>) -> Result<AlrStep, String> {
    Ok(match run.resume(answer)? {
        alr_verifier::Step::Done(written) => AlrStep::Done {
            name: written.name, workbook: Buffer(written.workbook), rows: written.rows,
            references: written.references, signature: written.signature,
        },
        alr_verifier::Step::Ask(question) => {
            let mut runs = RUNS.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            let number = number.unwrap_or_else(|| { runs.0 += 1; runs.0 });
            runs.1.push((number, run));
            let excess = runs.1.len().saturating_sub(RUNS_KEPT);
            runs.1.drain(..excess);
            AlrStep::Ask { run: number, question }
        }
    })
}

define_operations! { progress;
    off "alrWorkbook" (request: alr_verifier::Request) -> AlrStep { alr_step(alr_verifier::Run::start(request), None, None)? }
    off "alrAnswer" (run: u32, answer: alr_verifier::Answer<Handle>) -> AlrStep {
        let waiting = {
            let mut runs = RUNS.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            let at = runs.1.iter().position(|(number, _)| *number == run).ok_or_else(|| "This workbook's run is no longer waiting.".to_owned())?;
            runs.1.remove(at).1
        };
        alr_step(waiting, Some(answer), Some(run))?
    }
}
