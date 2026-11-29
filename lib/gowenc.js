/*
 * gowenc - primitives for the Coalesced binary format.
 *
 * JavaScript port of coalesced-inifier/gowenc. The format stores strings as a
 * big-endian uint32 holding the inverted number of UTF-16 code units, followed
 * by that many little-endian UTF-16 code units and a two-byte NUL terminator.
 *
 * No dependencies; only standard browser APIs (TextDecoder) are used.
 */
(function (global) {
    'use strict';

    var Coalesced = (global.Coalesced = global.Coalesced || {});

    var utf16Decoder = new TextDecoder('utf-16le', { ignoreBOM: true });

    function ByteReader(input) {
        var bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
        this.bytes = bytes;
        this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        this.pos = 0;
    }

    Object.defineProperty(ByteReader.prototype, 'remaining', {
        get: function () {
            return this.bytes.length - this.pos;
        }
    });

    ByteReader.prototype.need = function (count) {
        if (count < 0 || this.pos + count > this.bytes.length) {
            throw new RangeError(
                'Unexpected end of file at offset ' + this.pos +
                ' (needed ' + count + ' more bytes, only ' + this.remaining + ' left)'
            );
        }
    };

    ByteReader.prototype.uint32 = function () {
        this.need(4);
        var value = this.view.getUint32(this.pos, false);
        this.pos += 4;
        return value;
    };

    ByteReader.prototype.string = function () {
        var rawLength = this.uint32();

        // 0 is the "missing value" marker; 0xFFFFFFFF is an inverted zero.
        // The original reader consumes no terminator for either of these.
        if (rawLength === 0 || rawLength === 0xFFFFFFFF) {
            return '';
        }

        var codeUnits = (~rawLength) >>> 0;
        var byteLength = codeUnits * 2;

        this.need(byteLength + 2);

        var start = this.pos;
        this.pos += byteLength + 2; // include the two-byte NUL terminator

        return utf16Decoder.decode(this.bytes.subarray(start, start + byteLength));
    };

    function ByteWriter(initialCapacity) {
        var capacity = initialCapacity || 1024;
        this.buffer = new Uint8Array(capacity);
        this.view = new DataView(this.buffer.buffer);
        this.length = 0;
    }

    ByteWriter.prototype.ensure = function (count) {
        var needed = this.length + count;
        if (needed <= this.buffer.length) {
            return;
        }
        var capacity = this.buffer.length || 1024;
        while (capacity < needed) {
            capacity *= 2;
        }
        var next = new Uint8Array(capacity);
        next.set(this.buffer.subarray(0, this.length));
        this.buffer = next;
        this.view = new DataView(next.buffer);
    };

    ByteWriter.prototype.uint32 = function (value) {
        this.ensure(4);
        this.view.setUint32(this.length, value >>> 0, false);
        this.length += 4;
    };

    ByteWriter.prototype.string = function (value) {
        // Empty strings are stored as a single uint32 0. This is the same
        // representation the original packer uses for empty values and keeps
        // the reader and writer symmetric.
        if (value === '') {
            this.uint32(0);
            return;
        }

        var codeUnits = value.length;
        this.uint32((~codeUnits) >>> 0);
        this.ensure(codeUnits * 2 + 2);

        var buffer = this.buffer;
        var offset = this.length;
        for (var i = 0; i < codeUnits; i++) {
            var code = value.charCodeAt(i);
            buffer[offset++] = code & 0xFF;
            buffer[offset++] = (code >>> 8) & 0xFF;
        }
        buffer[offset++] = 0;
        buffer[offset++] = 0;
        this.length = offset;
    };

    ByteWriter.prototype.bytes = function (bytes) {
        this.ensure(bytes.length);
        this.buffer.set(bytes, this.length);
        this.length += bytes.length;
    };

    ByteWriter.prototype.toUint8Array = function () {
        return this.buffer.slice(0, this.length);
    };

    // Go-style free functions, for a one-to-one mapping with the original API.

    function readUint32BE(reader) {
        return reader.uint32();
    }

    function writeUint32BE(writer, value) {
        writer.uint32(value);
    }

    function readUtf16InvLen(reader) {
        return reader.string();
    }

    function writeUtf16InvLen(writer, value) {
        writer.string(value);
    }

    Coalesced.gowenc = {
        ByteReader: ByteReader,
        ByteWriter: ByteWriter,
        readUint32BE: readUint32BE,
        writeUint32BE: writeUint32BE,
        readUtf16InvLen: readUtf16InvLen,
        writeUtf16InvLen: writeUtf16InvLen
    };
})(typeof globalThis !== 'undefined' ? globalThis : this);
