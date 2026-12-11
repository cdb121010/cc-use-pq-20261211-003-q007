
import assert from 'node:assert/strict';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { performance } from 'node:perf_hooks';
import { cli } from './support.mjs';

const scenarios = {
    current: ['candidate','full','qualified'],
    old: ['legacy','full','incompatible'],
    legacy: ['legacy','legacy','qualified'],
    drift: ['drift','full','rejected'],
    partial: ['candidate','quiet','insufficient'],
    folded: ['folded','full','rejected'],
    solo: ['solo','full','incompatible'],
};

// Where the two address-sharing builds must be looked up for the sample that
// tells their obligations apart: the folded build's old request collides at
// the boundary, while the single-version build's old request is simply absent.
const addressSample = { folded: ['over', 'HEAT_1.0'], solo: ['edge', 'default'] };

function must(...argv) {
    const call = cli(...argv);
    assert.equal(call.code, 0, JSON.stringify(call.error));
    return call.result;
}

async function observe(dir, label) {
    const [candidate, plan, expect] = scenarios[label];
    const started = performance.now();
    const data = must('run', candidate, '--store', dir, '--plan', 'fixtures/' + plan + '.json');
    const timeMs = Math.ceil(performance.now() - started);
    assert.equal(data.verdict, expect);
    assert.ok(timeMs < 2500, '单次 CLI 超过验收时限');
    const checked = must('verify', data.id, '--store', dir);
    const sample = plan === 'legacy' ? ['morning', 'HEAT_1.0'] :
        plan === 'quiet' ? ['morning', 'default'] :
        addressSample[label] ?? ['boost', 'default'];
    const code = must('code', data.id, '--store', dir, '--scenario', sample[0], '--request', sample[1]);
    const receiptBytes = (await stat(join(dir, 'handoff-1', data.id + '.json'))).size;
    assert.ok(receiptBytes < 32 * 1024, '单次验收回执超过 32 KiB');
    assert.equal(checked.verified, true);
    assert.equal(checked.verdict, expect);
    // The binding trace must locate the same declaration and code body that
    // the request named, independently of the stored verdict.
    const named = sample[1] === 'default' ? 'HEAT_2.0' : sample[1];
    if (code.binding.requested !== null) {
        assert.equal(code.binding.requested.version, named);
        assert.equal(code.binding.requested.fileOffset, code.program.fileOffset);
        assert.ok(code.program.bytes.length > 0);
    } else {
        // A request with no declaration to name must not borrow the version
        // another lookup found at the same address.
        assert.equal(code.row.status === 'not-provided' || sample[1] === 'default', true);
        assert.equal(code.binding.result, 'absent');
        assert.equal(code.program, null);
    }
    const summary = {
        choice: label, id: data.id, verdict: data.verdict, sha256: data.image,
        first: data.failures[0] ?? null, missing: data.missingEvidence.length,
        qualifiedCalls: data.acceptedCalls, denials: data.controlledDenials,
        actual: code.row.output?.reading ?? null, expected: code.row.expected.reading,
        version: code.row.resolved, offset: code.program?.fileOffset ?? null,
        binding: code.binding.result, shared: code.binding.shared,
        sharedAddresses: data.sharedAddresses, unprovided: data.unprovided,
        receiptBytes, timeMs,
    };
    console.log('OBSERVED ' + JSON.stringify(summary));
    return data;
}

const directory = await mkdtemp(join(tmpdir(), 'heat-accept-'));
try {
    const selected = process.argv[2];
    if (selected && Object.hasOwn(scenarios, selected)) await observe(directory, selected);
    else {
        assert.ok(selected === undefined || selected === 'handoff' || selected === 'edge'
            || selected === 'address', '未知场景');
        if (selected === 'address') {
            const folded = await observe(directory, 'folded');
            const solo = await observe(directory, 'solo');
            const old = must('code', folded.id, '--store', directory, '--scenario', 'over', '--request', 'HEAT_1.0');
            const newer = must('code', folded.id, '--store', directory, '--scenario', 'over', '--request', 'HEAT_2.0');
            assert.equal(old.row.status, 'output-mismatch');
            assert.equal(newer.row.status, 'expected-denial');
            assert.equal(old.binding.shared, true);
            assert.equal(old.binding.atAddress.length, 2);
            assert.equal(solo.unprovided.includes('HEAT_1.0'), true);
            const absent = must('code', solo.id, '--store', directory, '--scenario', 'edge', '--request', 'HEAT_1.0');
            assert.equal(absent.row.status, 'not-provided');
            assert.equal(absent.program, null);
            console.log('OBSERVED ' + JSON.stringify({ choice: 'address',
                folded: folded.sharedAddresses, oldStatus: old.row.status,
                newStatus: newer.row.status, solo: solo.sharedAddresses,
                absent: absent.binding.result, stored: absent.row.output }));
        } else if (selected === 'edge') {
            const current = await observe(directory, 'current');
            const normal = must('code', current.id, '--store', directory, '--scenario', 'edge', '--request', 'default');
            const refused = must('code', current.id, '--store', directory, '--scenario', 'over', '--request', 'default');
            assert.equal(normal.row.status, 'qualified');
            assert.equal(refused.row.status, 'expected-denial');
            assert.equal(refused.row.output.reading, -991);
            console.log('OBSERVED ' + JSON.stringify({ choice: 'edge',
                allowed: normal.row.output.reading, denied: refused.row.output.status,
                stored: refused.row.output.reading, site: refused.program.fileOffset }));
        } else {
            const current = await observe(directory, 'current');
            const legacy = await observe(directory, 'old');
            const changed = await observe(directory, 'drift');
            await observe(directory, 'legacy');
            const uncertain = await observe(directory, 'partial');
            const plan = must('coverage', uncertain.id, '--store', directory);
            assert.equal(plan.state, 'rerun-proposal');
            assert.equal(plan.newScenarios.length, 3);
            const sameScope = must('matrix', 'candidate', 'legacy', 'drift',
                '--plan', 'fixtures/full.json', '--store', directory);
            assert.deepEqual(sameScope.qualified, ['candidate']);
            const delta = must('locate', current.id, changed.id, '--store', directory);
            assert.equal(delta.inspection.key, 'boost/default');
            assert.equal(delta.inspection.code.sameBody, false);
            const missing = must('locate', current.id, legacy.id, '--store', directory);
            assert.deepEqual(missing.inspection.code.missing, ['right']);
            const bundle = join(directory, 'handoff.json');
            const packed = must('export', current.id, changed.id, '--store', directory, '--packet', bundle);
            const newDirectory = join(directory, 'copy');
            const imported = must('import', '--store', newDirectory, '--packet', bundle);
            assert.equal(packed.id, imported.id);
            assert.equal(must('verify', changed.id, '--store', newDirectory).verdict, 'rejected');
            assert.equal(must('replay', current.id, '--store', newDirectory).exact, true);
            const normal = must('code', current.id, '--store', directory, '--scenario', 'edge', '--request', 'default');
            const denied = must('code', current.id, '--store', directory, '--scenario', 'over', '--request', 'default');
            assert.equal(normal.row.status, 'qualified');
            assert.equal(denied.row.status, 'expected-denial');
            assert.equal(denied.row.output.reading, -991);
            console.log('OBSERVED ' + JSON.stringify({ choice: 'edge',
                allowed: normal.row.output.reading, denied: denied.row.output.status,
                stored: denied.row.output.reading, site: denied.program.fileOffset }));
            console.log('OBSERVED ' + JSON.stringify({ choice: 'handoff',
                changed: delta.inspection.key, denied: missing.inspection.code.missing,
                thresholdCases: plan.newScenarios.length, imported: imported.registered.length, bytes: packed.bytes }));
        }
    }
} finally {
    await rm(directory, { recursive: true, force: true });
}


