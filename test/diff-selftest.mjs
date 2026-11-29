/*
 * Tests for the semantic INI diff that powers changes-only export.
 * Run with: node test/diff-selftest.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(testDir, '..');

for (const file of ['lib/gowenc.js', 'lib/ini.js', 'assets/diff.js']) {
    const fullPath = path.join(root, file);
    vm.runInThisContext(fs.readFileSync(fullPath, 'utf8'), { filename: fullPath });
}

const diff = globalThis.CoalescedApp.diff;

let passed = 0;
function test(name, fn) {
    fn();
    passed++;
    console.log('ok ' + passed + ' - ' + name);
}

function lower(value) {
    return String(value).toLowerCase();
}

function canonicalFromSections(sections) {
    const out = new Map();
    for (const section of sections) {
        const keys = new Map();
        for (const entry of section.keys) {
            const key = lower(entry.name);
            if (!keys.has(key)) keys.set(key, []);
            if (entry.value !== '') keys.get(key).push(entry.value);
        }
        if (keys.size) out.set(lower(section.name), keys);
    }
    return out;
}

function canonicalFromText(text) {
    const model = diff.buildModel(text);
    return canonicalFromSections(model.sections.map((section) => ({
        name: section.name,
        keys: section.keys.flatMap((key) => key.values.length
            ? key.values.map((value) => ({ name: key.name, value }))
            : [{ name: key.name, value: '' }])
    })));
}

/*
 * A small mirror of COGBox's modcore::Apply for one file. It is intentionally
 * independent of the diff implementation so the tests can catch operation
 * mistakes.
 */
function applyFragment(baseText, lines) {
    const model = diff.buildModel(baseText);
    const sections = model.sections.map((section) => ({
        name: section.name,
        keys: section.keys.flatMap((key) => key.values.length
            ? key.values.map((value) => ({ name: key.name, value }))
            : [{ name: key.name, value: '' }])
    }));
    const byName = new Map(sections.map((section) => [lower(section.name), section]));

    let section = null;
    const replaced = new Set();

    for (const raw of lines) {
        const line = String(raw).trim();
        if (!line) continue;
        if (line.startsWith('#####')) continue;
        if (line[0] === ';' || (line[0] === '#' && !line.startsWith('#####'))) continue;

        if (line[0] === '[' && line[line.length - 1] === ']') {
            const name = line.slice(1, -1);
            section = byName.get(lower(name));
            if (!section) {
                section = { name, keys: [] };
                sections.push(section);
                byName.set(lower(name), section);
            }
            replaced.clear();
            continue;
        }

        assert.ok(section, 'fragment line before a section: ' + line);
        const eq = line.indexOf('=');
        assert.notEqual(eq, -1, 'fragment key line without =: ' + line);

        const op = (line[0] === '+' || line[0] === '-' || line[0] === '*') ? line[0] : '';
        const key = line.slice(op ? 1 : 0, eq).trim();
        // The real parser does line = Trim(line), then takes everything after =.
        const value = line.slice(eq + 1).replace(/\s+$/, '');
        const lowKey = lower(key);
        const same = (entry) => lower(entry.name) === lowKey;

        if (op === '+') {
            if (!section.keys.some((entry) => same(entry) && entry.value === value)) {
                section.keys.push({ name: key, value });
            }
        } else if (op === '-') {
            section.keys = section.keys.filter((entry) => !(same(entry) && entry.value === value));
        } else if (op === '*') {
            const first = (v) => v.split(',')[0];
            const found = section.keys.find((entry) => same(entry) && first(entry.value) === first(value));
            if (found) found.value = value;
            else section.keys.push({ name: key, value });
        } else {
            if (!replaced.has(lowKey)) {
                section.keys = section.keys.filter((entry) => !same(entry));
                replaced.add(lowKey);
            }
            section.keys.push({ name: key, value });
        }
    }

    return canonicalFromSections(sections);
}

function assertDiff(original, current, expectedLines, message) {
    const result = diff.ini(original, current);
    assert.deepEqual(result.lines, expectedLines, message || 'diff lines');
    assert.deepEqual(result.problems, [], message || 'no diff problems');
    const applied = applyFragment(original, result.lines);
    assert.deepEqual(
        Array.from(applied.entries()).sort(),
        Array.from(canonicalFromText(current).entries()).sort(),
        (message || 'diff') + ' applied to the original'
    );
    return result;
}

test('changed single value', () => {
    assertDiff(
        '[S]\nA=1\nB=2\n',
        '[S]\nA=3\nB=2\n',
        ['[S]', 'A=3'],
        'single value'
    );
});

test('new and removed keys', () => {
    assertDiff(
        '[S]\nA=1\nB=2\n',
        '[S]\nA=1\nC=hello\n',
        ['[S]', '+C=hello', '-B=2'],
        'new/removed'
    );
});

test('multi-value replacement keeps order', () => {
    assertDiff(
        '[S]\nA=1\nA=2\n',
        '[S]\nA=2\nA=3\nA=4\n',
        ['[S]', 'A=2', 'A=3', 'A=4'],
        'multi value'
    );
});

test('key changed to an empty value', () => {
    assertDiff(
        '[S]\nA=1\n',
        '[S]\nA=\n',
        ['[S]', 'A='],
        'empty value'
    );
});

test('new key with an empty value', () => {
    assertDiff(
        '[S]\nA=1\n',
        '[S]\nA=1\nB=\n',
        ['[S]', '+B='],
        'new empty key'
    );
});

test('new section with multiple values', () => {
    assertDiff(
        '[A]\nX=1\n',
        '[A]\nX=1\n\n[B]\nY=2\nY=3\n',
        ['[B]', '+Y=2', '+Y=3'],
        'new section'
    );
});

test('removed section removes its keys', () => {
    assertDiff(
        '[A]\nX=1\n[B]\nY=2\nY=3\n',
        '[A]\nX=1\n',
        ['[B]', '-Y=2', '-Y=3'],
        'removed section'
    );
});

test('section rename removes old keys and adds new ones', () => {
    assertDiff(
        '[Old]\nA=1\n',
        '[New]\nA=1\n',
        ['[New]', '+A=1', '[Old]', '-A=1'],
        'section rename'
    );
});

test('case-only changes are not exported', () => {
    assertDiff(
        '[SECTION]\nKey=Value\n',
        '[section]\nkey=Value\n',
        [],
        'case-only'
    );
});

test('unchanged triple-quoted multiline values are ignored', () => {
    const original = '[S]\nText = """\nline one\nline two\n"""\nA=1\n';
    const current = '[S]\nText = """\nline one\nline two\n"""\nA=2\n';
    assertDiff(original, current, ['[S]', 'A=2'], 'multiline unchanged');
});

test('comments and whitespace are not exported', () => {
    assertDiff(
        '[S]\n; comment\nA = 1\n',
        '[S]\n\n# other comment\nA=1\n',
        [],
        'comments/whitespace'
    );
});

test('combined changes round-trip', () => {
    const original = [
        '[SystemSettings]',
        'MotionBlur=True',
        'Suppress=Init',
        'Suppress=Dev',
        'Entries=(Identifier=X,Name=X)',
        '',
        '[Other]',
        'Keep=1',
        'Remove=old',
        ''
    ].join('\n');
    const current = [
        '[SystemSettings]',
        'MotionBlur=False',
        'Suppress=Init',
        'Suppress=Dev',
        'AddedKey=hello',
        'Entries=(Identifier=X,Name=Y)',
        '',
        '[Other]',
        'Keep=1',
        '',
        '[NewSection]',
        'A=1',
        'B=',
        ''
    ].join('\n');

    assertDiff(original, current, [
        '[SystemSettings]',
        'MotionBlur=False',
        '+AddedKey=hello',
        'Entries=(Identifier=X,Name=Y)',
        '[Other]',
        '-Remove=old',
        '[NewSection]',
        '+A=1',
        '+B='
    ], 'combined');
});

test('values with newlines are reported, not emitted', () => {
    const result = diff.ini('[S]\nA=1\n', '[S]\nA="line one\nline two"\n');
    assert.ok(result.problems.length > 0);
    assert.match(result.problems[0].message, /newline/);
});

test('values with trailing whitespace are reported', () => {
    const result = diff.ini('[S]\nA=1\n', '[S]\nA=`value with space `\n');
    // The INI parser strips surrounding backticks, leaving a trailing space.
    assert.ok(result.problems.length > 0);
    assert.match(result.problems[0].message, /trailing|whitespace/);
});

test('keys containing = are reported', () => {
    const result = diff.ini('[S]\nA=1\n', '[S]\n`A=B`=2\n');
    assert.ok(result.problems.length > 0);
    assert.match(result.problems[0].message, /contains "="/);
});

test('invalid original baseline is reported', () => {
    const result = diff.ini('[Broken\nA=1\n', '[S]\nA=1\n');
    assert.ok(result.error);
    assert.ok(result.problems.length > 0);
});

console.log('\nAll ' + passed + ' diff tests passed.');
