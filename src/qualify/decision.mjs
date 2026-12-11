
import { abiNames, declared, declarations, defaultVersion } from '../elf/image.mjs';
import { validateObserved } from '../probe/transcript.mjs';
import { need } from '../common.mjs';
import { absent } from './coverage.mjs';

const untouched = { status: 9, reading: -991, flags: -992, scale: -993 };

export function expectedValue(version, input) {
    const { count, spread, gain } = input;
    const base = count * spread;
    if (version === 'HEAT_1.0') return { status: 0, reading: base, flags: Number(base === 0), scale: 1 };
    need(version === 'HEAT_2.0', 'integrity', '未知运行档位。');
    if (count > 4000) return { ...untouched };
    const reading = Math.floor((base * gain + 50) / 100);
    return { status: 0, reading, flags: Number(reading === 0), scale: 100 };
}

export function targetedVersion(request) {
    return request === 'default' ? defaultVersion : request;
}

function evidenceStatus(row, image, input) {
    // A request is only attributed to an interface when its own declaration
    // exists at the address the lookup actually returned.  A second version
    // sharing that address is irrelevant to this request.
    const claim = declared(image, row.version);
    const desired = targetedVersion(row.version);
    const atAddress = declarations(image, row.address);
    const result = {
        scenario: row.scenario,
        request: row.version,
        obligation: desired,
        declared: claim?.version ?? null,
        resolved: null,
        fileOffset: null,
        expected: expectedValue(desired, input),
        output: row.output ?? null,
        address: row.address ?? null,
        shared: atAddress.length > 1,
    };
    if (row.observed === 'missing') {
        return { ...result, status: claim ? 'declared-but-missing' : 'not-provided', differences: [] };
    }
    if (!claim || claim.address !== row.address) {
        return {
            ...result,
            resolved: atAddress.length === 1 ? atAddress[0].version : null,
            status: 'binding-unproven',
            differences: [],
        };
    }
    const differences = Object.keys(result.expected).filter((key) => result.expected[key] !== row.output[key]);
    // The declaration names the obligation; when it names a version other
    // than the promised one (a default lookup selecting the old interface)
    // the call contradicts the declaration regardless of the numbers.
    const status = claim.version !== desired ? 'wrong-abi' :
        differences.length ? 'output-mismatch' : row.output.status === 9 ? 'expected-denial' : 'qualified';
    return {
        ...result,
        status,
        differences,
        resolved: claim.version,
        fileOffset: claim.offset,
        sizeInFile: claim.length,
    };
}

function requiredBy(name) {
    return name === 'coexist' ? ['default', 'HEAT_1.0', 'HEAT_2.0'] : ['HEAT_1.0'];
}

// Recompute, from the archived image alone, which declaration a request
// named and which declarations sit at the address that actually answered.
// This is what lets a reader audit a receipt without trusting its verdict.
export function bindingTrace(image, row) {
    const requested = declared(image, row.request);
    const atAddress = row.address === null ? [] : declarations(image, row.address);
    return {
        request: row.request,
        obligation: row.obligation,
        requested: requested && {
            version: requested.version,
            fileOffset: requested.offset,
            sizeInFile: requested.length,
            isDefault: requested.isDefault,
        },
        atAddress: atAddress.map((entry) => ({
            version: entry.version,
            fileOffset: entry.offset,
            sizeInFile: entry.length,
            isDefault: entry.isDefault,
        })),
        address: row.address,
        shared: atAddress.length > 1,
        status: row.status,
        result: row.status === 'qualified' || row.status === 'expected-denial' ? 'confirmed'
            : row.status === 'output-mismatch' || row.status === 'wrong-abi' ? 'conflict'
            : row.status === 'not-provided' ? 'absent'
            : row.status === 'declared-but-missing' ? 'declared-not-found'
            : 'unproven',
    };
}

function passed(item) {
    return item.status === 'qualified' || item.status === 'expected-denial';
}

// Summarise every address that served requests naming more than one printed
// version.  Because the address cannot name the interface, group by the
// obligation each request aimed at, and never let one request's result stand
// as evidence for another.
function sharedAddresses(rows) {
    const byAddress = new Map();
    for (const row of rows) {
        if (row.address === null) continue;
        if (!byAddress.has(row.address)) byAddress.set(row.address, []);
        byAddress.get(row.address).push(row);
    }
    const shared = [];
    for (const [address, group] of byAddress) {
        const obligations = [...new Set(group.map((row) => row.obligation))].sort();
        // Several request names reaching the same single obligation (default
        // and an explicit new-version lookup) are not an ambiguous address.
        if (obligations.length < 2) continue;
        const declaredVersions = new Set();
        const confirmed = new Set();
        const conflicted = new Set();
        const confirmedRequests = new Set();
        const unprovenRequests = new Set();
        for (const row of group) {
            if (row.resolved !== null) declaredVersions.add(row.resolved);
            if (passed(row)) {
                confirmed.add(row.obligation);
                confirmedRequests.add(row.request);
            } else if (row.status === 'output-mismatch' || row.status === 'wrong-abi') {
                conflicted.add(row.obligation);
            } else if (row.status === 'binding-unproven') {
                unprovenRequests.add(row.request);
            }
        }
        const confirmedVersions = [...confirmed].sort();
        const conflictedVersions = [...conflicted].sort();
        // A request whose declared version points here but whose behaviour
        // contradicts its obligation is a declaration conflict, not merely a
        // missing witness.  Only one obligation confirmed, with the other
        // merely landed here, is single-source evidence.
        const state = conflictedVersions.length > 0 ? 'declaration-conflict' :
            confirmedVersions.length >= 2 ? 'both-proven' :
            confirmedVersions.length === 1 ? 'single-evidence' : 'no-evidence';
        shared.push({
            address,
            declared: [...declaredVersions].sort(),
            obligations,
            confirmed: confirmedVersions,
            conflicted: conflictedVersions,
            confirmedRequests: [...confirmedRequests].sort(),
            unprovenRequests: [...unprovenRequests].sort(),
            state,
        });
    }
    return shared;
}

export function decide(image, plan, capture) {
    validateObserved(capture, plan);
    need(image.sha256 === capture.image, 'integrity', '装载物身份与本次执行不符。');
    const scenarios = new Map(plan.cases.map((item) => [item.id, item]));
    const rows = capture.rows.map((row) => evidenceStatus(row, image, scenarios.get(row.scenario)));
    const scope = requiredBy(plan.target);
    const required = rows.filter((item) => scope.includes(item.request));
    const failures = required.filter((item) => !passed(item)).map(({ scenario, request, status }) =>
        ({ scenario, request, status }));
    const evidenceGaps = scope.flatMap((request) => absent(plan.cases, request)
        .map((condition) => ({ request, condition })));
    let verdict = 'qualified';
    if (failures.some((item) => item.status !== 'not-provided')) verdict = 'rejected';
    else if (failures.length > 0) verdict = 'incompatible';
    else if (evidenceGaps.length > 0) verdict = 'insufficient';
    return {
        verdict,
        scope,
        failures,
        evidenceGaps,
        rows,
        sharedAddresses: sharedAddresses(rows),
        // Versions the image does not declare at all: their absence is never
        // filled in from another version found at the same address.
        unprovided: abiNames.filter((version) => declared(image, version) === null),
        acceptedCalls: required.filter((item) => item.status === 'qualified').length,
        controlledDenials: required.filter((item) => item.status === 'expected-denial').length,
        matrixComplete: evidenceGaps.length === 0,
    };
}
