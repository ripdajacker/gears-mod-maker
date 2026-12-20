/*
 * md5 - RFC 1321 message digest over a Uint8Array.
 *
 * The Xbox 360 table of contents (Xbox360TOC.txt) lists the MD5 of every game
 * file, so a packed Coalesced container needs its hash for the TOC line. This
 * is a small dependency-free implementation; it accepts a Uint8Array (or
 * anything a Uint8Array can be constructed from) and returns lowercase hex.
 */
(function (global) {
    'use strict';

    var Coalesced = (global.Coalesced = global.Coalesced || {});

    // Per-round constants (RFC 1321, section 3.4) and shift amounts.
    var K = [
        0xd76aa478, 0xe8c7b756, 0x242070db, 0xc1bdceee,
        0xf57c0faf, 0x4787c62a, 0xa8304613, 0xfd469501,
        0x698098d8, 0x8b44f7af, 0xffff5bb1, 0x895cd7be,
        0x6b901122, 0xfd987193, 0xa679438e, 0x49b40821,
        0xf61e2562, 0xc040b340, 0x265e5a51, 0xe9b6c7aa,
        0xd62f105d, 0x02441453, 0xd8a1e681, 0xe7d3fbc8,
        0x21e1cde6, 0xc33707d6, 0xf4d50d87, 0x455a14ed,
        0xa9e3e905, 0xfcefa3f8, 0x676f02d9, 0x8d2a4c8a,
        0xfffa3942, 0x8771f681, 0x6d9d6122, 0xfde5380c,
        0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70,
        0x289b7ec6, 0xeaa127fa, 0xd4ef3085, 0x04881d05,
        0xd9d4d039, 0xe6db99e5, 0x1fa27cf8, 0xc4ac5665,
        0xf4292244, 0x432aff97, 0xab9423a7, 0xfc93a039,
        0x655b59c3, 0x8f0ccc92, 0xffeff47d, 0x85845dd1,
        0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1,
        0xf7537e82, 0xbd3af235, 0x2ad7d2bb, 0xeb86d391
    ];

    var S = [
        7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
        5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
        4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
        6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21
    ];

    function rotl(x, c) {
        return ((x << c) | (x >>> (32 - c))) >>> 0;
    }

    function toHexLE(value) {
        // The digest is the registers' bytes in little-endian order.
        var out = '';
        for (var i = 0; i < 4; i++) {
            var hex = ((value >>> (i * 8)) & 0xff).toString(16);
            out += hex.length < 2 ? '0' + hex : hex;
        }
        return out;
    }

    /*
     * Hash bytes. Returns the digest as lowercase hex, matching the form the
     * games' Xbox360TOC.txt entries hold (and what the Go tool printed).
     */
    function md5Hex(input) {
        var bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
        var length = bytes.length;

        // Message plus padding: 0x80, zeros, then the bit length (little
        // endian) in the final 8 bytes.
        var paddedLength = (((length + 8) >>> 6) + 1) << 6;
        var words = new Uint32Array(paddedLength >>> 2);

        for (var i = 0; i < length; i++) {
            words[i >> 2] |= bytes[i] << ((i & 3) << 3);
        }
        words[length >> 2] |= 0x80 << ((length & 3) << 3);

        var bitLength = length * 8; // safe: containers are far below 512 MB
        words[(paddedLength >> 2) - 2] = bitLength >>> 0;
        words[(paddedLength >> 2) - 1] = Math.floor(bitLength / 4294967296);

        var a0 = 0x67452301;
        var b0 = 0xefcdab89;
        var c0 = 0x98badcfe;
        var d0 = 0x10325476;

        for (var block = 0; block < words.length; block += 16) {
            var a = a0;
            var b = b0;
            var c = c0;
            var d = d0;

            for (var j = 0; j < 64; j++) {
                var f;
                var g;
                if (j < 16) {
                    f = (b & c) | (~b & d);
                    g = j;
                } else if (j < 32) {
                    f = (d & b) | (~d & c);
                    g = (5 * j + 1) % 16;
                } else if (j < 48) {
                    f = b ^ c ^ d;
                    g = (3 * j + 5) % 16;
                } else {
                    f = c ^ (b | ~d);
                    g = (7 * j) % 16;
                }

                var temp = d;
                d = c;
                c = b;
                var sum = (a + f + K[j] + words[block + g]) & 0xFFFFFFFF;
                b = (b + rotl(sum, S[j])) & 0xFFFFFFFF;
                a = temp;
            }

            a0 = (a0 + a) & 0xFFFFFFFF;
            b0 = (b0 + b) & 0xFFFFFFFF;
            c0 = (c0 + c) & 0xFFFFFFFF;
            d0 = (d0 + d) & 0xFFFFFFFF;
        }

        return toHexLE(a0) + toHexLE(b0) + toHexLE(c0) + toHexLE(d0);
    }

    Coalesced.md5 = md5Hex;
})(typeof globalThis !== 'undefined' ? globalThis : this);
