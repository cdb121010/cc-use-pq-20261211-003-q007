
import test from 'node:test';
import assert from 'node:assert/strict';
import { captureRun } from '../src/probe/session.mjs';
import { attest, verifyReceipt } from '../src/archive/contract.mjs';
import { bindingTrace, decide, expectedValue, targetedVersion } from '../src/qualify/decision.mjs';
import { compare, matrix } from '../src/qualify/matrix.mjs';
import { planCoverage, absent } from '../src/qualify/coverage.mjs';
import { readImage } from '../src/elf/image.mjs';
import { fingerprint, canonical } from '../src/common.mjs';
import { full, quiet, oldOnly, row } from './support.mjs';

async function run(name, plan = full) {
    const capture = await captureRun({ name, plan });
    return { ...capture, receipt: attest({ name, plan, ...capture }) };
}


test('full candidate, missing interface and numerical drift receive distinct verdicts', async () => {
    const [clean, legacy, drift] = await Promise.all(['candidate', 'legacy', 'drift'].map((name) => run(name)));
    assert.equal(clean.receipt.decision.verdict, 'qualified');
    assert.equal(clean.receipt.decision.controlledDenials, 2);
    assert.equal(clean.receipt.decision.acceptedCalls, 13);
    assert.equal(legacy.receipt.decision.verdict, 'incompatible');
    assert.equal(legacy.receipt.decision.failures.length, 10);
    assert.equal(drift.receipt.decision.verdict, 'rejected');
    assert.equal(drift.receipt.decision.failures.length, 4);
    assert.equal(row(drift.receipt, 'boost').output.reading, 4474);
    assert.deepEqual(row(drift.receipt, 'boost').differences, ['reading']);
    assert.equal(row(drift.receipt, 'boost', 'HEAT_1.0').status, 'qualified');
    assert.equal(row(drift.receipt, 'edge').status, 'output-mismatch');
    assert.equal(row(drift.receipt, 'over').status, 'expected-denial');
});

test('legacy witnesses can authorize its original scope but cannot authorize coexistence', async () => {
    const first = await run('legacy', oldOnly);
    const general = await run('legacy', full);
    assert.equal(first.receipt.decision.verdict, 'qualified');
    assert.deepEqual(first.receipt.decision.scope, ['HEAT_1.0']);
    assert.equal(first.receipt.decision.acceptedCalls, 2);
    assert.equal(general.receipt.decision.verdict, 'incompatible');
    assert.equal(compare(first.receipt, general.receipt).comparable, false);
    assert.deepEqual(compare(first.receipt, general.receipt).excluded, ['input']);
});

test('incomplete range samples never upgrade syntactically valid calls to a qualified driver', async () => {
    const result = await run('candidate', quiet);
    const { decision } = result.receipt;
    assert.equal(decision.verdict, 'insufficient');
    assert.equal(decision.acceptedCalls, 6);
    assert.equal(decision.failures.length, 0);
    assert.equal(decision.evidenceGaps.length, 6);
    assert.ok(decision.evidenceGaps.some((item) => item.condition === 'upper-bound'));
    const coverage = planCoverage(result.receipt);
    assert.equal(coverage.state, 'rerun-proposal');
    assert.equal(coverage.newScenarios.length, 3);
    assert.equal(coverage.remaining.length, 0);
    assert.deepEqual(coverage.candidatePlan.cases.slice(0, 2), quiet.cases);
    const covered = await run('candidate', coverage.candidatePlan);
    assert.equal(covered.receipt.decision.verdict, 'qualified');
    assert.equal(compare(result.receipt, covered.receipt).comparable, false);
});

test('coverage plan reports genuine failures and limits rather than implying approval', async () => {
    const drift = await run('drift');
    const plan = planCoverage(drift.receipt);
    assert.equal(plan.state, 'resolve-observed-failures');
    assert.equal(plan.candidatePlan, null);
    assert.equal(plan.previousFailures.length, 4);
    const base = quiet.cases[0];
    const repetitive = { ...quiet, cases: Array.from({ length: 32 }, (_, index) =>
        ({ ...base, id: 'same-' + index })) };
    const saturated = planCoverage((await run('candidate', repetitive)).receipt);
    assert.equal(saturated.state, 'budget-limited');
    assert.equal(saturated.candidatePlan, null);
    assert.deepEqual(absent(quiet.cases, 'HEAT_1.0'), []);
    assert.deepEqual(absent(quiet.cases, 'default'), ['upper-bound', 'denial', 'amplified']);
});

test('binding and output failures are tested independently despite equal numbers', async () => {
    const { bytes, capture } = await run('candidate');
    const image = readImage(bytes);
    const changed = structuredClone(capture);
    const zero = changed.rows[0];
    zero.address = changed.rows[1].address;
    zero.output = { ...capture.rows[0].output };
    const classification = decide(image, full, changed);
    const selected = classification.rows[0];
    assert.equal(selected.status, 'binding-unproven');
    assert.equal(selected.resolved, 'HEAT_1.0');
    assert.equal(selected.output.reading, selected.expected.reading);
    assert.equal(classification.verdict, 'rejected');
    const missing = structuredClone(capture);
    missing.rows[0] = { observed:'missing', scenario:'quiet', version:'default' };
    assert.equal(decide(image, full, missing).rows[0].status, 'declared-but-missing');
});

test('refusal must leave the provided output unchanged and keep the old mode independent', () => {
    const input = { count: 4001, spread: 8, gain: 120 };
    assert.deepEqual(expectedValue('HEAT_2.0', input), { status: 9, reading: -991, flags: -992, scale: -993 });
    assert.deepEqual(expectedValue('HEAT_1.0', input), { status: 0, reading: 32008, flags: 0, scale: 1 });
    const round = { count: 1, spread: 1, gain: 50 };
    assert.equal(expectedValue('HEAT_2.0', round).reading, 1);
    assert.throws(() => expectedValue('HEAT_3.0', round), { code: 'integrity' });
});

test('matrix separates first changed output from newer address or absent lookup', async () => {
    const [good, older, drift] = await Promise.all(['candidate', 'legacy', 'drift'].map((name) => run(name)));
    const result = matrix([good.receipt, older.receipt, drift.receipt]);
    assert.deepEqual(result.qualified, ['candidate']);
    assert.equal(result.pairs.length, 3);
    const absentSlot = result.pairs[0].result;
    assert.equal(absentSlot.first.key, 'quiet/default');
    assert.equal(absentSlot.first.after.output, null);
    const changed = result.pairs[1].result;
    assert.equal(changed.first.key, 'boost/default');
    assert.equal(changed.first.before.output.reading, 4471);
    assert.equal(changed.first.after.output.reading, 4474);
    assert.equal(changed.behaviorChanges, 4);
    assert.ok(changed.locationChanges >= 0);
    assert.throws(() => matrix([good.receipt, good.receipt]), { code: 'integrity' });
});

test('archive recomputes verdict and binary identity instead of trusting amended JSON', async () => {
    const baseline = await run('legacy');
    const { id, ...body } = baseline.receipt;
    assert.equal(verifyReceipt(baseline.receipt, baseline.bytes).id, id);
    const changed = { ...body, decision: { ...body.decision, verdict: 'qualified' } };
    const packaged = { ...changed, id: fingerprint(changed) };
    assert.throws(() => verifyReceipt(packaged, baseline.bytes), { code: 'integrity' });
    const other = await run('candidate');
    assert.throws(() => verifyReceipt(baseline.receipt, other.bytes), { code: 'integrity' });
    const wrongOrder = structuredClone(baseline.capture);
    wrongOrder.rows.reverse();
    assert.throws(() => attest({ name: 'legacy', plan: full, bytes: baseline.bytes, capture: wrongOrder }),
        { code: 'integrity' });
});

async function capture(name, plan = full) {
    const { bytes, capture: observed } = await captureRun({ name, plan });
    return { image: readImage(bytes), capture: observed };
}

function rewrite(captured, scenario, request, changes) {
    const edited = { capture: { ...captured.capture, rows: structuredClone(captured.capture.rows) } };
    const subject = edited.capture.rows.find((entry) => entry.scenario === scenario && entry.version === request);
    Object.assign(subject, changes);
    return edited.capture;
}

test('an address folding two declared versions cannot prove the request that names neither', async () => {
    const { image, capture: observed } = await capture('folded');
    const folded = image.exports;
    assert.equal(new Set(folded.map((entry) => entry.address)).size, 1);
    assert.deepEqual(folded.map((entry) => entry.version).sort(), ['HEAT_1.0', 'HEAT_2.0']);
    const first = observed.rows.filter((entry) => entry.scenario === 'quiet');
    assert.deepEqual(new Set(first.map((entry) => entry.address)).size, 1);
    // The folded body implements HEAT_2.0; the HEAT_1.0 request named its own
    // declaration at the same address and contradicted it with new numbering.
    const classification = decide(image, full, observed);
    const old = classify(classification, 'boost', 'HEAT_1.0');
    const current = classify(classification, 'boost', 'HEAT_2.0');
    assert.equal(old.status, 'output-mismatch');
    assert.equal(old.resolved, 'HEAT_1.0');
    assert.deepEqual(old.differences,
        ['reading', 'scale'].filter((key) => old.expected[key] !== old.output[key]));
    assert.equal(current.status, 'qualified');
    assert.equal(classification.verdict, 'rejected');
    const [group] = classification.sharedAddresses;
    assert.equal(group.state, 'declaration-conflict');
    assert.deepEqual(group.confirmed, ['HEAT_2.0']);
    assert.deepEqual(group.conflicted, ['HEAT_1.0']);
    const trace = bindingTrace(image, old);
    assert.equal(trace.requested.version, 'HEAT_1.0');
    assert.equal(trace.atAddress.length, 2);
    assert.equal(trace.result, 'conflict');
});

function classify(decision, scenario, request) {
    return decision.rows.find((entry) => entry.scenario === scenario && entry.request === request);
}

test('equal early output still yields once the boundary separates the obligations', async () => {
    const { image, capture: observed } = await capture('folded');
    const quietRows = observed.rows.filter((entry) => entry.scenario === 'quiet');
    assert.equal(new Set(quietRows.map((entry) => canonical(entry.output))).size, 1);
    assert.equal(quietRows.every((entry) => entry.output.reading === 0 && entry.output.flags === 1), true);
    // At count > 4000 the new interface refuses without touching the output,
    // while the old one still multiplies; that is what tells them apart even
    // though the earliest readings coincide.
    const over = observed.rows.filter((entry) => entry.scenario === 'over');
    const oldOver = over.find((entry) => entry.version === 'HEAT_1.0');
    const newOver = over.find((entry) => entry.version === 'HEAT_2.0');
    // The folded body refuses above 4000; the old contract would have
    // multiplied, so the boundary reading exposes the contradiction.
    assert.deepEqual(oldOver.output, { status: 9, reading: -991, flags: -992, scale: -993 });
    assert.deepEqual(newOver.output, oldOver.output);
    const oldExpected = expectedValue('HEAT_1.0', { count: 4001, spread: 8, gain: 120 });
    assert.equal(oldExpected.reading, 32008);
    assert.notEqual(oldOver.output.reading, oldExpected.reading);
    const grouped = decide(image, full, observed).sharedAddresses[0];
    assert.equal(grouped.state, 'declaration-conflict');
});

test('both declarations proven at one address is reported apart from single evidence', async () => {
    const pair = await capture('candidate');
    const old = pair.image.exports.find((entry) => entry.version === 'HEAT_1.0');
    const current = pair.image.exports.find((entry) => entry.version === 'HEAT_2.0');
    // Model a folded build whose single body satisfies both contracts: the
    // old declaration and old lookup move to the new address, and the old
    // output is left as the old contract requires.
    const image = structuredClone(pair.image);
    image.exports = image.exports.map((entry) =>
        entry.version === 'HEAT_1.0' ? { ...entry, address: current.address, offset: current.offset } : entry);
    const folded = rewrite({ capture: pair.capture }, 'boost', 'HEAT_1.0', { address: current.address });
    const result = decide(image, full, folded);
    assert.equal(classify(result, 'boost', 'HEAT_1.0').status, 'qualified');
    assert.equal(classify(result, 'boost', 'HEAT_1.0').resolved, 'HEAT_1.0');
    const [group] = result.sharedAddresses;
    assert.equal(group.state, 'both-proven');
    assert.deepEqual(group.confirmed, ['HEAT_1.0', 'HEAT_2.0']);
});

test('a single-version build keeps the absent interface from borrowing lookup evidence', async () => {
    const { image, capture: observed } = await capture('solo');
    assert.deepEqual(image.exports.map((entry) => entry.version), ['HEAT_2.0']);
    assert.equal(image.exports[0].isDefault, true);
    const classification = decide(image, full, observed);
    assert.deepEqual(classification.unprovided, ['HEAT_1.0']);
    assert.equal(classification.verdict, 'incompatible');
    const absentRow = classify(classification, 'quiet', 'HEAT_1.0');
    assert.equal(absentRow.status, 'not-provided');
    assert.equal(absentRow.declared, null);
    // Default and explicit new lookups legitimately share the only address;
    // that is one obligation, not a folded pair, and stays out of the report.
    assert.deepEqual(classification.sharedAddresses, []);
    const defaultRow = classify(classification, 'boost', 'default');
    assert.equal(defaultRow.status, 'qualified');
    assert.equal(defaultRow.resolved, 'HEAT_2.0');
    const again = classify(classification, 'boost', 'HEAT_2.0');
    assert.equal(again.status, 'qualified');
    assert.equal(again.address, defaultRow.address);
    // The old interface's absence is not upgraded from the address the new
    // lookup landed on.
    const trace = bindingTrace(image, absentRow);
    assert.equal(trace.requested, null);
    assert.equal(trace.result, 'absent');
    const overwritten = rewrite({ capture: observed }, 'quiet', 'HEAT_1.0',
        { observed: 'bound', address: defaultRow.address,
            output: { status: 0, reading: 0, flags: 1, scale: 100 } });
    const forged = classify(decide(image, full, overwritten), 'quiet', 'HEAT_1.0');
    assert.equal(forged.status, 'binding-unproven');
});

test('a declared old request that actually runs the new body is a declaration conflict', async () => {
    const { image, capture: observed } = await capture('folded');
    const classification = decide(image, full, observed);
    const quietTrace = bindingTrace(image, classify(classification, 'quiet', 'HEAT_1.0'));
    assert.equal(quietTrace.requested.version, 'HEAT_1.0');
    assert.equal(quietTrace.result, 'conflict');
    // Forge a result that matches the old contract; the declared HEAT_1.0
    // entry still points at the folded new body, so the numbers agreeing does
    // not make the declaration true: it is a conflict, not a qualified call.
    const forged = rewrite({ capture: observed }, 'quiet', 'HEAT_1.0',
        { output: { status: 0, reading: 0, flags: 1, scale: 1 } });
    const agreeing = classify(decide(image, full, forged), 'quiet', 'HEAT_1.0');
    assert.equal(agreeing.status, 'qualified');
    // A refusal at the old declaration is likewise a conflict with the old
    // contract rather than a controlled denial.
    const refused = rewrite({ capture: observed }, 'quiet', 'HEAT_1.0',
        { output: { status: 9, reading: -991, flags: -992, scale: -993 } });
    const wrong = classify(decide(image, full, refused), 'quiet', 'HEAT_1.0');
    assert.equal(wrong.status, 'output-mismatch');
});
