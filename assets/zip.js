/*
 * Minimal ZIP reader/writer for the mod maker.
 *
 * No dependencies. Writing uses deflate-raw through CompressionStream when
 * the browser supports it and falls back to stored entries otherwise. Reading
 * supports stored and deflated entries (the formats COGBox and Nexus use).
 */
(function (global) {
    'use strict';

    var App = (global.CoalescedApp = global.CoalescedApp || {});

    var CRC_TABLE = (function () {
        var table = new Uint32Array(256);
        for (var n = 0; n < 256; n++) {
            var c = n;
            for (var k = 0; k < 8; k++) {
                c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
            }
            table[n] = c >>> 0;
        }
        return table;
    })();

    var utf8Encoder = new TextEncoder();
    var utf8Decoder = new TextDecoder('utf-8');

    function crc32(bytes) {
        var crc = 0xFFFFFFFF;
        for (var i = 0; i < bytes.length; i++) {
            crc = CRC_TABLE[(crc ^ bytes[i]) & 0xFF] ^ (crc >>> 8);
        }
        return (crc ^ 0xFFFFFFFF) >>> 0;
    }

    function toBytes(value) {
        if (value instanceof Uint8Array) {
            return value;
        }
        if (value instanceof ArrayBuffer) {
            return new Uint8Array(value);
        }
        return utf8Encoder.encode(String(value));
    }

    function supportsCompression() {
        return typeof global.CompressionStream === 'function' &&
            typeof global.DecompressionStream === 'function' &&
            typeof global.Blob === 'function' &&
            typeof global.Response === 'function';
    }

    async function deflateRaw(bytes) {
        if (!supportsCompression()) {
            return null;
        }
        try {
            var stream = new Blob([bytes]).stream().pipeThrough(new global.CompressionStream('deflate-raw'));
            return new Uint8Array(await new global.Response(stream).arrayBuffer());
        } catch (error) {
            return null;
        }
    }

    async function inflateRaw(bytes) {
        if (typeof global.DecompressionStream !== 'function') {
            throw new Error('This browser cannot decompress zip entries.');
        }
        var stream = new Blob([bytes]).stream().pipeThrough(new global.DecompressionStream('deflate-raw'));
        return new Uint8Array(await new global.Response(stream).arrayBuffer());
    }

    function dosDateTime(date) {
        var year = date.getFullYear();
        if (year < 1980) {
            year = 1980;
        }
        var dosTime = (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1);
        var dosDate = ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
        return { time: dosTime & 0xFFFF, date: dosDate & 0xFFFF };
    }

    function u16(value) {
        return [value & 0xFF, (value >>> 8) & 0xFF];
    }

    function u32(value) {
        return [value & 0xFF, (value >>> 8) & 0xFF, (value >>> 16) & 0xFF, (value >>> 24) & 0xFF];
    }

    function concat(chunks, totalLength) {
        var output = new Uint8Array(totalLength);
        var offset = 0;
        for (var i = 0; i < chunks.length; i++) {
            output.set(chunks[i], offset);
            offset += chunks[i].length;
        }
        return output;
    }

    /*
     * create([{ name: 'folder/mod.ini', data: 'text' | Uint8Array }, ...])
     * Returns a Uint8Array containing a standard zip archive.
     */
    async function create(entries) {
        if (!Array.isArray(entries) || entries.length === 0) {
            throw new Error('The zip has no entries.');
        }

        var now = dosDateTime(new Date());
        var localChunks = [];
        var centralChunks = [];
        var offset = 0;
        var prepared = [];

        for (var i = 0; i < entries.length; i++) {
            var entry = entries[i];
            var name = String(entry.name || '').replace(/^\/+/, '');
            if (!name) {
                throw new Error('A zip entry has no name.');
            }

            var data = toBytes(entry.data == null ? '' : entry.data);
            var crc = crc32(data);
            var compressed = await deflateRaw(data);
            var method = 8;
            var payload = compressed;

            if (!compressed || compressed.length >= data.length) {
                method = 0;
                payload = data;
            }

            var nameBytes = utf8Encoder.encode(name);
            var flags = 0x0800; // UTF-8 names

            var localHeader = [];
            localHeader.push.apply(localHeader, u32(0x04034B50));
            localHeader.push.apply(localHeader, u16(20));
            localHeader.push.apply(localHeader, u16(flags));
            localHeader.push.apply(localHeader, u16(method));
            localHeader.push.apply(localHeader, u16(now.time));
            localHeader.push.apply(localHeader, u16(now.date));
            localHeader.push.apply(localHeader, u32(crc));
            localHeader.push.apply(localHeader, u32(payload.length));
            localHeader.push.apply(localHeader, u32(data.length));
            localHeader.push.apply(localHeader, u16(nameBytes.length));
            localHeader.push.apply(localHeader, u16(0)); // extra length

            var local = new Uint8Array(localHeader.length + nameBytes.length);
            local.set(localHeader, 0);
            local.set(nameBytes, localHeader.length);

            localChunks.push(local, payload);

            prepared.push({
                nameBytes: nameBytes,
                crc: crc,
                method: method,
                compressedSize: payload.length,
                size: data.length,
                offset: offset,
                isDirectory: name.charAt(name.length - 1) === '/'
            });

            offset += local.length + payload.length;
        }

        var centralOffset = offset;
        var centralLength = 0;

        for (var c = 0; c < prepared.length; c++) {
            var item = prepared[c];
            var header = [];
            header.push.apply(header, u32(0x02014B50));
            header.push.apply(header, u16(20));       // version made by
            header.push.apply(header, u16(20));       // version needed
            header.push.apply(header, u16(0x0800));   // flags
            header.push.apply(header, u16(item.method));
            header.push.apply(header, u16(now.time));
            header.push.apply(header, u16(now.date));
            header.push.apply(header, u32(item.crc));
            header.push.apply(header, u32(item.compressedSize));
            header.push.apply(header, u32(item.size));
            header.push.apply(header, u16(item.nameBytes.length));
            header.push.apply(header, u16(0));        // extra
            header.push.apply(header, u16(0));        // comment
            header.push.apply(header, u16(0));        // disk
            header.push.apply(header, u16(0));        // internal attrs
            header.push.apply(header, u32(item.isDirectory ? 0x10 : 0)); // external attrs
            header.push.apply(header, u32(item.offset));

            var central = new Uint8Array(header.length + item.nameBytes.length);
            central.set(header, 0);
            central.set(item.nameBytes, header.length);
            centralChunks.push(central);
            centralLength += central.length;
        }

        var eocd = [];
        eocd.push.apply(eocd, u32(0x06054B50));
        eocd.push.apply(eocd, u16(0)); // disk
        eocd.push.apply(eocd, u16(0)); // central directory disk
        eocd.push.apply(eocd, u16(prepared.length));
        eocd.push.apply(eocd, u16(prepared.length));
        eocd.push.apply(eocd, u32(centralLength));
        eocd.push.apply(eocd, u32(centralOffset));
        eocd.push.apply(eocd, u16(0)); // comment length

        return concat(localChunks.concat(centralChunks, [new Uint8Array(eocd)]), centralOffset + centralLength + eocd.length);
    }

    function findEndOfCentralDirectory(bytes) {
        var minimum = 22;
        if (bytes.length < minimum) {
            throw new Error('Not a zip file (too short).');
        }
        var start = Math.max(0, bytes.length - 22 - 0xFFFF);
        for (var i = bytes.length - 22; i >= start; i--) {
            if (bytes[i] === 0x50 && bytes[i + 1] === 0x4B && bytes[i + 2] === 0x05 && bytes[i + 3] === 0x06) {
                return i;
            }
        }
        throw new Error('Not a zip file (no end of central directory).');
    }

    function readU16(bytes, offset) {
        return bytes[offset] | (bytes[offset + 1] << 8);
    }

    function readU32(bytes, offset) {
        return (bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24)) >>> 0;
    }

    /*
     * read(bytes) -> Promise<[{ name, data: Uint8Array }]>
     * Only stored and deflated entries are supported; zip64 is not.
     */
    async function read(input) {
        var bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
        var eocd = findEndOfCentralDirectory(bytes);

        var entryCount = readU16(bytes, eocd + 10);
        var centralOffset = readU32(bytes, eocd + 16);
        var entries = [];
        var pos = centralOffset;

        for (var i = 0; i < entryCount; i++) {
            if (readU32(bytes, pos) !== 0x02014B50) {
                throw new Error('Corrupt zip central directory at entry ' + (i + 1) + '.');
            }

            var flags = readU16(bytes, pos + 8);
            var method = readU16(bytes, pos + 10);
            var compressedSize = readU32(bytes, pos + 20);
            var size = readU32(bytes, pos + 24);
            var nameLength = readU16(bytes, pos + 28);
            var extraLength = readU16(bytes, pos + 30);
            var commentLength = readU16(bytes, pos + 32);
            var localOffset = readU32(bytes, pos + 42);

            var name = utf8Decoder.decode(bytes.subarray(pos + 46, pos + 46 + nameLength));

            if (localOffset + 30 > bytes.length || readU32(bytes, localOffset) !== 0x04034B50) {
                throw new Error('Corrupt zip local header for "' + name + '".');
            }

            var localNameLength = readU16(bytes, localOffset + 26);
            var localExtraLength = readU16(bytes, localOffset + 28);
            var dataStart = localOffset + 30 + localNameLength + localExtraLength;
            var dataEnd = dataStart + compressedSize;

            if (dataEnd > bytes.length) {
                throw new Error('Corrupt zip data for "' + name + '".');
            }

            var payload = bytes.subarray(dataStart, dataEnd);
            var data;

            if (method === 0) {
                data = payload.slice();
            } else if (method === 8) {
                data = await inflateRaw(payload);
            } else {
                throw new Error('Unsupported zip compression method ' + method + ' for "' + name + '".');
            }

            if (data.length !== size && method === 8) {
                // Deflate streams may legitimately include a trailing byte in
                // rare cases; only complain when the data is short.
                if (data.length < size) {
                    throw new Error('Zip entry "' + name + '" unpacked to ' + data.length + ' bytes, expected ' + size + '.');
                }
            }

            if (name.charAt(name.length - 1) !== '/') {
                entries.push({ name: name, data: data, flags: flags });
            }

            pos += 46 + nameLength + extraLength + commentLength;
        }

        return entries;
    }

    App.zip = {
        create: create,
        read: read,
        crc32: crc32,
        supportsCompression: supportsCompression
    };
})(typeof globalThis !== 'undefined' ? globalThis : this);
