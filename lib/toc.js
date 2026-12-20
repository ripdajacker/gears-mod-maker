/*
 * toc - Xbox360TOC.txt handling.
 *
 * The games' table of contents (e.g. GearGame\Xbox360TOC.txt) lists every file
 * with its size and MD5, and the start-up check compares both against the
 * files it reads. Gears 2 and 3 (from their disc files) list entries as:
 *
 *   Gears 3: <size> <uncompressed size> <path> <md5>
 *            2671818 0 ..\GearGame\CookedXbox360\Coalesced_INT.bin e227ee0a...
 *   Gears 2: <size> <uncompressed size> <sector> <path> <md5>
 *   Gears 1: <size> <uncompressed size> <sector> <path> <md5>
 *
 * A mod that replaces the Coalesced container must update its line with the
 * new size and hash (the other fields stay as the game shipped them). Both
 * layouts are handled by finding the entry's path token and rewriting the
 * first (size) and last (MD5) fields, whatever sits between them.
 */
(function (global) {
    'use strict';

    var Coalesced = (global.Coalesced = global.Coalesced || {});

    function leafName(path) {
        var cut = Math.max(path.lastIndexOf('\\'), path.lastIndexOf('/'));
        return cut === -1 ? path : path.slice(cut + 1);
    }

    /*
     * Find the path token of a TOC line: the first token containing a path
     * separator. Returns its index, or -1.
     */
    function pathTokenIndex(tokens) {
        for (var i = 0; i < tokens.length; i++) {
            if (tokens[i].indexOf('\\') !== -1 || tokens[i].indexOf('/') !== -1) {
                return i;
            }
        }
        return -1;
    }

    function isEntryLine(tokens) {
        // <size> <uncompressed size> [sector] <path> <md5> - at least the two
        // sizes, the path and the hash.
        return tokens.length >= 4 && pathTokenIndex(tokens) >= 1;
    }

    function entryMatches(tokens, fileName) {
        var pathIndex = pathTokenIndex(tokens);
        if (pathIndex < 0) {
            return false;
        }
        return leafName(tokens[pathIndex]).toLowerCase() === String(fileName).toLowerCase();
    }

    /*
     * Split TOC text into lines without dropping the original endings
     * (CRLF, LF, or a missing final newline).
     */
    function splitLines(text) {
        var lines = [];
        var pos = 0;
        while (pos < text.length) {
            var nl = text.indexOf('\n', pos);
            var end = nl === -1 ? text.length : nl + 1;
            lines.push(text.slice(pos, end));
            pos = end;
        }
        return lines;
    }

    /*
     * Rewrite the size and MD5 of every entry whose path ends with
     * "\<fileName>" (case-insensitive, matching how the games key entries).
     * Everything else - other fields, other lines, blank lines and the exact
     * line endings - is kept as it was.
     *
     * Returns { text, changed }.
     */
    function updateEntry(text, fileName, size, md5Hex) {
        if (typeof text !== 'string') {
            throw new Error('TOC text must be a string');
        }
        if (!fileName) {
            throw new Error('A file name is required');
        }
        if (md5Hex && !/^[0-9a-fA-F]{32}$/.test(md5Hex)) {
            throw new Error('"' + md5Hex + '" is not an MD5 hash');
        }

        var hash = md5Hex ? md5Hex.toLowerCase() : md5Hex;
        var out = '';
        var changed = 0;
        var lines = splitLines(text);

        for (var i = 0; i < lines.length; i++) {
            var line = lines[i];
            var body = line.replace(/\r?\n$/, '');
            var tokens = body.split(/\s+/).filter(function (token) {
                return token.length > 0;
            });

            if (isEntryLine(tokens) && entryMatches(tokens, fileName)) {
                tokens[0] = String(size);
                tokens[tokens.length - 1] = hash;
                out += tokens.join(' ');
                out += line.slice(body.length);
                changed++;
            } else {
                out += line;
            }
        }

        return { text: out, changed: changed };
    }

    /*
     * Build one TOC line for a file the game's table does not have yet.
     * `withSector` adds the third field (0) that the 2006-era games
     * (Gears 1 and 2) carry between the sizes and the path.
     */
    function entryLine(path, size, md5Hex, withSector) {
        if (!path) {
            throw new Error('A file path is required');
        }
        if (md5Hex && !/^[0-9a-fA-F]{32}$/.test(md5Hex)) {
            throw new Error('"' + md5Hex + '" is not an MD5 hash');
        }
        var hash = md5Hex ? md5Hex.toLowerCase() : md5Hex;
        return String(size) + ' 0' + (withSector ? ' 0' : '') + ' ' + path + ' ' + hash;
    }

    Coalesced.toc = {
        splitLines: splitLines,
        updateEntry: updateEntry,
        entryLine: entryLine
    };
})(typeof globalThis !== 'undefined' ? globalThis : this);
