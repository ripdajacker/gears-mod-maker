/*
 * Self-tests for the browser library. Run with:
 *
 *   node vanilla-js/test/selftest.mjs
 *
 * Uses only Node built-ins; the library itself has no dependencies.
 */
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const libraryRoot = path.resolve(testDir, '..');
const repoRoot = path.resolve(libraryRoot, '..');
const fixtureRoot = path.join(testDir, 'fixtures');

for (const file of ['lib/gowenc.js', 'lib/ini.js', 'lib/gow2.js', 'lib/md5.js', 'lib/toc.js']) {
    const fullPath = path.join(libraryRoot, file);
    vm.runInThisContext(fs.readFileSync(fullPath, 'utf8'), { filename: fullPath });
}

const { gowenc, ini, gow2, md5, toc } = globalThis.Coalesced;

let passed = 0;

function test(name, fn) {
    fn();
    passed++;
    console.log('ok ' + passed + ' - ' + name);
}

function bytes(value) {
    return value instanceof Uint8Array ? value : new Uint8Array(value);
}

function assertBytesEqual(actual, expected, message) {
    actual = bytes(actual);
    expected = bytes(expected);
    if (actual.length !== expected.length) {
        throw new Error(
            (message || 'byte arrays differ') +
            ': length ' + actual.length + ' !== ' + expected.length
        );
    }
    for (let i = 0; i < actual.length; i++) {
        if (actual[i] !== expected[i]) {
            throw new Error(
                (message || 'byte arrays differ') +
                ': first difference at offset ' + i +
                ' (0x' + actual[i].toString(16) + ' !== 0x' + expected[i].toString(16) + ')'
            );
        }
    }
}

function walkFiles(directory, base = directory) {
    const result = [];
    for (const name of fs.readdirSync(directory).sort()) {
        const fullPath = path.join(directory, name);
        const stat = fs.statSync(fullPath);
        if (stat.isDirectory()) {
            result.push(...walkFiles(fullPath, base));
        } else {
            result.push(path.relative(base, fullPath).split(path.sep).join('/'));
        }
    }
    return result.sort();
}

function fixtureBytes(name) {
    return new Uint8Array(fs.readFileSync(path.join(fixtureRoot, name)));
}

function fixtureText(name) {
    return fs.readFileSync(path.join(fixtureRoot, name), 'utf8');
}

function readEntries(directory) {
    return walkFiles(directory).map((relative) => ({
        path: relative,
        ini: fs.readFileSync(path.join(directory, relative), 'utf8')
    }));
}

/* ------------------------------------------------------------------ */
/* gowenc                                                              */
/* ------------------------------------------------------------------ */

for (const name of ['utf16_ascii_string.bin', 'utf16_copyright_message.bin']) {
    const fixturePath = path.join(repoRoot, 'testdata', name);
    if (!fs.existsSync(fixturePath)) {
        console.log('skip - UTF-16 fixture not present: ' + fixturePath);
        continue;
    }
    test('UTF-16 inverse-length string round trip: ' + name, () => {
        const original = new Uint8Array(fs.readFileSync(fixturePath));
        const reader = new gowenc.ByteReader(original);
        const decoded = gowenc.readUtf16InvLen(reader);

        const writer = new gowenc.ByteWriter();
        gowenc.writeUtf16InvLen(writer, decoded);

        assert.equal(reader.remaining, 0);
        assertBytesEqual(writer.toUint8Array(), original);
    });
}

test('uint32 big-endian round trip', () => {
    const writer = new gowenc.ByteWriter();
    gowenc.writeUint32BE(writer, 0xDEADBEEF);
    const encoded = writer.toUint8Array();
    assertBytesEqual(encoded, [0xDE, 0xAD, 0xBE, 0xEF]);

    const reader = new gowenc.ByteReader(encoded);
    assert.equal(gowenc.readUint32BE(reader), 0xDEADBEEF);
});

test('empty strings use the uint32 zero marker', () => {
    const writer = new gowenc.ByteWriter();
    gowenc.writeUtf16InvLen(writer, '');
    assertBytesEqual(writer.toUint8Array(), [0, 0, 0, 0]);

    const reader = new gowenc.ByteReader(writer.toUint8Array());
    assert.equal(gowenc.readUtf16InvLen(reader), '');
    assert.equal(reader.remaining, 0);
});

test('non-BMP characters survive the UTF-16 round trip', () => {
    const value = 'a😀b';
    const writer = new gowenc.ByteWriter();
    gowenc.writeUtf16InvLen(writer, value);

    const reader = new gowenc.ByteReader(writer.toUint8Array());
    assert.equal(gowenc.readUtf16InvLen(reader), value);
});

/* ------------------------------------------------------------------ */
/* INI parser and writer                                               */
/* ------------------------------------------------------------------ */

test('INI writer matches the Go implementation byte for byte', () => {
    const unpacked = gow2.unpack(fixtureBytes('fixture.bin'));
    const expectedFiles = walkFiles(path.join(fixtureRoot, 'expected'));

    assert.equal(unpacked.prefix, '..\\');
    assert.deepEqual(unpacked.files.map((file) => file.path).sort(), expectedFiles);

    for (const file of unpacked.files) {
        assert.equal(
            file.ini,
            fixtureText(path.join('expected', file.path)),
            'serialized INI differs for ' + file.path
        );
    }
});

test('packing the unpacked fixture matches the Go round trip', () => {
    // Unpacking deduplicates identical repeated values (the Go tool does the
    // same), so this is intentionally not byte-identical to fixture.bin.
    const unpacked = gow2.unpack(fixtureBytes('fixture.bin'));
    const repacked = gow2.pack(unpacked.files, unpacked.prefix);
    assertBytesEqual(repacked, fixtureBytes('roundtrip.bin'));
});

test('packing the source INI folder reproduces the original binary', () => {
    const original = fixtureBytes('fixture.bin');
    const entries = readEntries(path.join(fixtureRoot, 'input'));
    assertBytesEqual(gow2.pack(entries, '..\\'), original);
});

test('low-level container read/write round trip', () => {
    const original = fixtureBytes('fixture.bin');
    const structure = gow2.readCoalescedIniFiles(original);
    const rewritten = gow2.writeCoalescedIniFiles(structure.files);

    assertBytesEqual(rewritten, original);
    assert.deepEqual(gow2.readCoalescedIniFiles(rewritten), structure);
});

test('INI comments, inline comments and continuation lines', () => {
    const parsed = ini.parse([
        '; leading comment',
        '# another comment',
        '[Section]',
        'Plain = value',
        'Inline = value ; ignored',
        'Hash = value # ignored',
        'Continued = first\\',
        '  second\\',
        '  third',
        '',
        'Quoted = "  keep me  "',
        'Surrounded = `a#b`',
        'Empty =',
        '- = auto one',
        '- = auto two'
    ].join('\n'));

    assert.equal(parsed.sections.length, 1);
    const section = parsed.sections[0];
    assert.deepEqual(section.keys.map((key) => key.name), [
        'Plain', 'Inline', 'Hash', 'Continued', 'Quoted', 'Surrounded',
        'Empty', '#1', '#2'
    ]);

    const values = new Map(section.keys.map((key) => [key.name, key.values]));
    assert.deepEqual(values.get('Plain'), ['value']);
    assert.deepEqual(values.get('Inline'), ['value']);
    assert.deepEqual(values.get('Hash'), ['value']);
    assert.deepEqual(values.get('Continued'), ['firstsecondthird']);
    assert.deepEqual(values.get('Quoted'), ['  keep me  ']);
    assert.deepEqual(values.get('Surrounded'), ['a#b']);
    assert.deepEqual(values.get('Empty'), []);
});

test('duplicate keys become ordered shadow values', () => {
    const parsed = ini.parse('[S]\nA=1\nB=2\nA=3\nA=1\n');
    assert.deepEqual(parsed.sections[0].keys.map((key) => key.name), ['A', 'B']);
    assert.deepEqual(parsed.sections[0].keys[0].values, ['1', '3', '1']);
    assert.deepEqual(parsed.sections[0].keys[1].values, ['2']);
});

test('triple-quoted multiline values can open on their own line', () => {
    const text = '[S]\nKey = """\nline one\nline two\n"""\n';
    const parsed = ini.parse(text);

    assert.equal(parsed.sections.length, 1);
    assert.deepEqual(parsed.sections[0].keys[0].values, ['\nline one\nline two\n']);
    assert.equal(ini.serialize(parsed), text);
});

test('triple-quoted multiline values can open on the key line', () => {
    const parsed = ini.parse('[S]\nKey = """line one\nline two"""\n');
    assert.deepEqual(parsed.sections[0].keys[0].values, ['line one\nline two']);
});

test('keys before any section land in DEFAULT and are skipped by pack', () => {
    const parsed = ini.parse('Loose = value\n[Real]\nKey = value\n');
    assert.equal(parsed.sections[0].name, 'DEFAULT');
    assert.equal(ini.serialize(parsed), 'Loose = value\n\n[Real]\nKey = value\n');

    const encoded = gow2.pack([{ path: 'x.ini', ini: ini.serialize(parsed) }], '..\\');
    const decoded = gow2.readCoalescedIniFiles(encoded);
    assert.equal(decoded.files[0].sections.length, 1);
    assert.equal(decoded.files[0].sections[0].name, 'Real');
});

/* ------------------------------------------------------------------ */
/* Coalesced edge cases                                                */
/* ------------------------------------------------------------------ */

test('unusual values survive an INI round trip through the binary', () => {
    const values = [
        '',
        '  padded  ',
        'abc#def',
        'abc;def',
        'abc`def',
        'line one\nline two',
        'trailing backslash\\',
        '"quoted"',
        "'single quoted'",
        '"leading quote',
        'café',
        'a😀b'
    ];

    const structure = [{
        name: '..\\Test\\Edge.ini',
        sections: [{
            name: 'Edge',
            values: values.map((value, index) => ({ key: 'Key' + index, value }))
        }]
    }];

    const encoded = gow2.writeCoalescedIniFiles(structure);
    const unpacked = gow2.unpack(encoded);
    const repacked = gow2.pack(unpacked.files, unpacked.prefix);
    const decoded = gow2.readCoalescedIniFiles(repacked);

    assert.equal(decoded.files[0].sections[0].values.length, values.length);
    for (let i = 0; i < values.length; i++) {
        assert.equal(
            decoded.files[0].sections[0].values[i].value,
            values[i],
            'value ' + JSON.stringify(values[i]) + ' did not survive'
        );
    }
});

test('comment keys are renamed on read and restored on write', () => {
    const structure = [{
        name: '..\\Test\\Comments.ini',
        sections: [{
            name: 'S',
            values: [
                { key: ';section comment', value: 'one' },
                { key: '#hash comment', value: 'two' }
            ]
        }]
    }];

    const unpacked = gow2.unpack(gow2.writeCoalescedIniFiles(structure));
    assert.match(unpacked.files[0].ini, /IGNORED_SC_section comment/);
    assert.match(unpacked.files[0].ini, /IGNORED_SH_hash comment/);

    const decoded = gow2.readCoalescedIniFiles(gow2.pack(unpacked.files, '..\\'));
    assert.deepEqual(
        decoded.files[0].sections[0].values.map((value) => value.key),
        ['IGNORED_SC_section comment', 'IGNORED_SH_hash comment']
    );

    // The low-level writer reverses the rename, so both spellings encode the
    // same bytes and read/write is symmetric.
    const withIgnoredNames = gow2.writeCoalescedIniFiles([{
        name: '..\\x.ini',
        sections: [{ name: 'S', values: [{ key: 'IGNORED_SC_a', value: 'v' }] }]
    }]);
    const withCommentNames = gow2.writeCoalescedIniFiles([{
        name: '..\\x.ini',
        sections: [{ name: 'S', values: [{ key: ';a', value: 'v' }] }]
    }]);
    assertBytesEqual(withIgnoredNames, withCommentNames);
});

test('duplicate identical values are deduplicated when unpacking', () => {
    const structure = [{
        name: '..\\Test\\Dup.ini',
        sections: [{
            name: 'S',
            values: [
                { key: 'A', value: 'one' },
                { key: 'A', value: 'two' },
                { key: 'A', value: 'one' }
            ]
        }]
    }];

    const unpacked = gow2.unpack(gow2.writeCoalescedIniFiles(structure));
    const parsed = ini.parse(unpacked.files[0].ini);
    assert.deepEqual(parsed.sections[0].keys[0].values, ['one', 'two']);
});

test('file ordering matches the original sorted depth-first walk', () => {
    const entries = [
        { path: 'b/x.ini', ini: '[S]\nK=bx\n' },
        { path: 'a.ini', ini: '[S]\nK=a\n' },
        { path: 'a/y.ini', ini: '[S]\nK=ay\n' },
        { path: 'c/z.int', ini: '[S]\nK=cz\n' },
        { path: 'b.ini', ini: '[S]\nK=b\n' },
        { path: 'ignored.txt', ini: '[S]\nK=ignored\n' }
    ];

    const decoded = gow2.readCoalescedIniFiles(gow2.pack(entries, '..\\'));
    assert.deepEqual(decoded.files.map((file) => file.name), [
        '..\\a\\y.ini',
        '..\\a.ini',
        '..\\b\\x.ini',
        '..\\b.ini',
        '..\\c\\z.int'
    ]);
});

test('exactly one prefix is required', () => {
    assert.equal(
        gow2.detectPrefix([{ name: '..\\A\\x.ini' }, { name: '..\\B\\y.ini' }]),
        '..\\'
    );
    assert.throws(
        () => gow2.detectPrefix([{ name: '..\\A\\x.ini' }, { name: '..\\..\\B\\y.ini' }]),
        /exactly one path prefix/
    );
});

/* ------------------------------------------------------------------ */
/* Error handling                                                      */
/* ------------------------------------------------------------------ */

test('truncated input is rejected with a clear error', () => {
    assert.throws(
        () => gow2.readCoalescedIniFiles(new Uint8Array([0, 0, 0, 1])),
        /too short/
    );
});

test('malformed INI is rejected with a line number', () => {
    assert.throws(
        () => ini.parse('[S]\nnot a key value pair\n'),
        /Line 2: Key-value delimiter not found/
    );
    assert.throws(
        () => ini.parse('[Unclosed\nKey=value\n'),
        /Line 1: unclosed section/
    );
});

test('unsafe paths are rejected', () => {
    assert.throws(
        () => gow2.pack([{ path: '../evil.ini', ini: '[S]\nK=v\n' }], '..\\'),
        /Unsafe path/
    );
    assert.throws(
        () => gow2.pack([{ path: 'C:\\evil.ini', ini: '[S]\nK=v\n' }], '..\\'),
        /Unsafe absolute path/
    );
});

test('toc.updateEntry rewrites size and MD5 of a Gears 3 style line', () => {
    const original =
        '2671818 0 ..\\GearGame\\CookedXbox360\\Coalesced_INT.bin e227ee0a5b7f2ab7ab8b0b0d5db8f01a\r\n' +
        '100 0 ..\\GearGame\\CookedXbox360\\Other.xxx 00000000000000000000000000000000\r\n';

    const result = toc.updateEntry(original, 'Coalesced_INT.bin', 1305998, '3CAB0A4F2237B00875AB02061BDD46A6');
    assert.equal(result.changed, 1);
    assert.equal(
        result.text,
        '1305998 0 ..\\GearGame\\CookedXbox360\\Coalesced_INT.bin 3cab0a4f2237b00875ab02061bdd46a6\r\n' +
        '100 0 ..\\GearGame\\CookedXbox360\\Other.xxx 00000000000000000000000000000000\r\n'
    );
});

test('toc.updateEntry keeps the sector field of Gears 1/2 style lines', () => {
    const original =
        '474110 0 1727648 ..\\WarGame\\Config\\Xenon\\Cooked\\Coalesced.ini dcea2fa62810a22988798c77846bc2da\r\n';

    const result = toc.updateEntry(original, 'coalesced.ini', 474200, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
    assert.equal(result.changed, 1);
    assert.equal(
        result.text,
        '474200 0 1727648 ..\\WarGame\\Config\\Xenon\\Cooked\\Coalesced.ini aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\r\n'
    );
});

test('toc.updateEntry leaves other lines and endings untouched', () => {
    const original =
        '1 0 ..\\GearGame\\A.xxx 11111111111111111111111111111111\r\n' +
        '\r\n' +
        '2 0 ..\\GearGame\\CookedXbox360\\Coalesced_INT.bin 22222222222222222222222222222222\r\n' +
        'trailing line without newline';

    const result = toc.updateEntry(original, 'Coalesced_INT.bin', 9, '33333333333333333333333333333333');
    assert.equal(result.changed, 1);
    assert.ok(result.text.startsWith('1 0 ..\\GearGame\\A.xxx 11111111111111111111111111111111\r\n\r\n'));
    assert.ok(result.text.endsWith('trailing line without newline'));
    assert.ok(result.text.includes('9 0 ..\\GearGame\\CookedXbox360\\Coalesced_INT.bin 33333333333333333333333333333333\r\n'));
});

test('toc.updateEntry reports zero changes for an absent file', () => {
    const original = '1 0 ..\\GearGame\\A.xxx 11111111111111111111111111111111\r\n';
    const result = toc.updateEntry(original, 'Coalesced_INT.bin', 9, '33333333333333333333333333333333');
    assert.equal(result.changed, 0);
    assert.equal(result.text, original);
});

test('toc.updateEntry validates its arguments', () => {
    assert.throws(() => toc.updateEntry('x', '', 1, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'), /file name/);
    assert.throws(() => toc.updateEntry('x', 'A.bin', 1, 'nothex'), /MD5/);
});

test('toc.entryLine builds 4-field and 5-field lines', () => {
    assert.equal(
        toc.entryLine('..\\GearGame\\CookedXbox360\\Coalesced_INT.bin', 1305998, '3CAB0A4F2237B00875AB02061BDD46A6', false),
        '1305998 0 ..\\GearGame\\CookedXbox360\\Coalesced_INT.bin 3cab0a4f2237b00875ab02061bdd46a6'
    );
    assert.equal(
        toc.entryLine('..\\GearGame\\CookedXbox360\\Coalesced_INT.bin', 1305998, '3CAB0A4F2237B00875AB02061BDD46A6', true),
        '1305998 0 0 ..\\GearGame\\CookedXbox360\\Coalesced_INT.bin 3cab0a4f2237b00875ab02061bdd46a6'
    );
    assert.throws(() => toc.entryLine('', 1, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', false), /path/);
});

test('a packed container round-trips with its TOC entry updated', () => {
    // Pack the fixture the way the exporter does, then make sure the TOC
    // update receives the exact bytes that would ship in the zip.
    const packed = gow2.pack(readEntries(path.join(fixtureRoot, 'input')), '..\\');
    const hash = md5(packed);
    assert.match(hash, /^[0-9a-f]{32}$/);

    // Packing is deterministic, so the TOC hash always describes the same
    // bytes the zip carries.
    assert.equal(md5(gow2.pack(readEntries(path.join(fixtureRoot, 'input')), '..\\')), hash);

    const gameToc =
        '2671818 0 ..\\GearGame\\CookedXbox360\\Coalesced_INT.bin e227ee0a5b7f2ab7ab8b0b0d5db8f01a\r\n';
    const result = toc.updateEntry(gameToc, 'Coalesced_INT.bin', packed.length, hash);
    assert.equal(result.changed, 1);
    assert.ok(result.text.startsWith(packed.length + ' 0 ..\\GearGame\\CookedXbox360\\Coalesced_INT.bin ' + hash));
});

const MD5_VECTORS = [
    ['', 'd41d8cd98f00b204e9800998ecf8427e'],
    ['a', '0cc175b9c0f1b6a831c399e269772661'],
    ['abc', '900150983cd24fb0d6963f7d28e17f72'],
    ['message digest', 'f96b697d7cb7938d525a2f31aaf161d0'],
    ['abcdefghijklmnopqrstuvwxyz', 'c3fcd3d76192e4007dfb496cca67e13b'],
    ['ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789', 'd174ab98d277d9f5a5611c2c9f419d9f'],
    ['1234567890'.repeat(8), '57edf4a22be3c955ac49da2e2107b67a']
];

test('md5 matches the RFC 1321 test vectors', () => {
    const encoder = new TextEncoder();
    for (const [input, want] of MD5_VECTORS) {
        assert.equal(md5(encoder.encode(input)), want, 'md5 of ' + JSON.stringify(input.slice(0, 16)));
    }
});

test('md5 agrees with node:crypto on larger buffers', () => {
    for (const size of [0, 1, 55, 56, 63, 64, 65, 4096, 100000]) {
        const buffer = crypto.randomBytes(size);
        assert.equal(
            md5(buffer),
            crypto.createHash('md5').update(buffer).digest('hex'),
            'md5 of ' + size + ' random bytes'
        );
    }
});

test('md5 rejects nothing and accepts array-like input', () => {
    // Plain arrays and ArrayBuffer-backed views are accepted too.
    assert.equal(md5([104, 101, 108, 108, 111]), '5d41402abc4b2a76b9719d911017c592');
});

console.log('\nAll ' + passed + ' tests passed.');
