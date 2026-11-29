/*
 * Tests for the browser UI helpers (zip + compressed localStorage).
 * Run with: node test/ui-selftest.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(testDir, '..');

for (const file of ['lib/gowenc.js', 'lib/ini.js', 'lib/gow2.js', 'assets/zip.js', 'assets/store.js']) {
    const fullPath = path.join(root, file);
    vm.runInThisContext(fs.readFileSync(fullPath, 'utf8'), { filename: fullPath });
}

const { gow2 } = globalThis.Coalesced;
const { zip, store } = globalThis.CoalescedApp;

/* A tiny localStorage replacement. */
const memory = new Map();
globalThis.localStorage = {
    get length() { return memory.size; },
    key(index) { return Array.from(memory.keys())[index] ?? null; },
    getItem(key) { return memory.has(key) ? memory.get(key) : null; },
    setItem(key, value) { memory.set(key, String(value)); },
    removeItem(key) { memory.delete(key); },
    clear() { memory.clear(); }
};

let passed = 0;
async function test(name, fn) {
    await fn();
    passed++;
    console.log('ok ' + passed + ' - ' + name);
}

function bytes(value) {
    return value instanceof Uint8Array ? value : new Uint8Array(value);
}

function text(value) {
    return new TextDecoder().decode(value);
}

await test('zip round trip keeps text and binary entries', async () => {
    const bin = new Uint8Array([0, 1, 2, 3, 250, 251, 252, 253, 254, 255]);
    const archive = await zip.create([
        { name: 'MyMod/mod.ini', data: '[Mod]\nName = Test\n' },
        { name: 'MyMod/GearGame/CookedXbox360/Coalesced_INT.bin', data: bin }
    ]);

    assert.ok(archive.length > 0);
    assert.equal(archive[0], 0x50);
    assert.equal(archive[1], 0x4B);

    const entries = await zip.read(archive);
    assert.equal(entries.length, 2);
    assert.equal(entries[0].name, 'MyMod/mod.ini');
    assert.equal(text(entries[0].data), '[Mod]\nName = Test\n');
    assert.deepEqual(Array.from(entries[1].data), Array.from(bin));
});

await test('zip writer falls back to stored data (already compressed input)', async () => {
    // The writer stores an entry when deflating makes it no smaller; a tiny
    // incompressible payload exercises that path consistently.
    const payload = new Uint8Array(16);
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 37 + 11) & 0xFF;
    const archive = await zip.create([{ name: 'x.bin', data: payload }]);
    const entries = await zip.read(archive);
    assert.deepEqual(Array.from(entries[0].data), Array.from(payload));
});

await test('zip reader accepts zips made by Python (deflate and store)', async () => {
    const target = path.join('/tmp/opencode', 'gimm-python.zip');
    fs.mkdirSync('/tmp/opencode', { recursive: true });
    execFileSync('python3', ['-c', `
import zipfile
with zipfile.ZipFile(${JSON.stringify(target)}, "w") as z:
    z.writestr("a/plain.txt", "hello from python\\n", zipfile.ZIP_STORED)
    z.writestr("a/deflated.txt", "hello " * 200, zipfile.ZIP_DEFLATED)
    z.writestr("a/binary.bin", bytes(range(256)), zipfile.ZIP_DEFLATED)
`]);

    const entries = await zip.read(new Uint8Array(fs.readFileSync(target)));
    const byName = new Map(entries.map((entry) => [entry.name, entry.data]));
    assert.equal(text(byName.get('a/plain.txt')), 'hello from python\n');
    assert.equal(text(byName.get('a/deflated.txt')), 'hello '.repeat(200));
    assert.deepEqual(Array.from(byName.get('a/binary.bin')), Array.from({ length: 256 }, (_, i) => i));
});

await test('compressed project storage round trips', async () => {
    const snapshot = {
        v: 1,
        m: { name: 'Storage Test', version: '1.0' },
        p: '..\\',
        c: 'Coalesced_INT.bin',
        e: 'coalesced',
        s: 'GearGame/Config/A.ini',
        o: ['GearGame/Config/A.ini'],
        f: [
            ['GearGame/Config/A.ini', '[Section]\nKey = value\n'.repeat(400)],
            ['GearGame/Config/B.ini', '[Other]\nAnother = ' + 'x'.repeat(2000) + '\n']
        ]
    };

    const info = await store.save(snapshot);
    assert.equal(info.compressed, true);
    assert.ok(info.compressedBytes < info.rawBytes, 'gzip should reduce repetitive INI text');
    assert.ok(memory.size > 0);

    const loaded = await store.load();
    assert.deepEqual(loaded, snapshot);
    assert.ok(store.usage() > 0);

    store.clear();
    assert.equal(await store.load(), null);
});

await test('legacy project storage migrates to the new key', async () => {
    const snapshot = {
        v: 1,
        m: { name: 'Legacy Test', version: '1.0' },
        f: [['GearGame/Config/A.ini', '[Section]\nKey = value\n']]
    };

    await store.save(snapshot);
    const serialized = memory.get(store.KEY);
    assert.ok(serialized);

    memory.set(store.LEGACY_KEY, serialized);
    memory.delete(store.KEY);

    const loaded = await store.load();
    assert.deepEqual(loaded, snapshot);
    assert.ok(memory.has(store.KEY), 'new key should exist after migration');
    assert.ok(!memory.has(store.LEGACY_KEY), 'legacy key should be removed after migration');

    store.clear();
    assert.equal(await store.load(), null);
});

await test('fixture bin survives unpack -> zip -> read -> pack', async () => {
    const fixture = new Uint8Array(fs.readFileSync(path.join(testDir, 'fixtures', 'fixture.bin')));
    const unpacked = gow2.unpack(fixture);

    const archive = await zip.create([
        { name: 'MyMod/mod.ini', data: '[Mod]\nName = Fixture\nGame = gears3\n' },
        { name: 'MyMod/GearGame/CookedXbox360/Coalesced_INT.bin', data: fixture }
    ]);

    const entries = await zip.read(archive);
    const binEntry = entries.find((entry) => entry.name.endsWith('Coalesced_INT.bin'));
    assert.ok(binEntry);

    const fromZip = gow2.unpack(binEntry.data);
    assert.equal(fromZip.prefix, unpacked.prefix);
    assert.deepEqual(
        fromZip.files.map((file) => file.path).sort(),
        unpacked.files.map((file) => file.path).sort()
    );

    const repacked = gow2.pack(fromZip.files, fromZip.prefix);
    const roundtrip = new Uint8Array(fs.readFileSync(path.join(testDir, 'fixtures', 'roundtrip.bin')));
    assert.deepEqual(Array.from(repacked), Array.from(roundtrip));
});

console.log('\nAll ' + passed + ' UI tests passed.');
