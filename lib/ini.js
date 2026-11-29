/*
 * A small, dependency-free INI reader/writer compatible with the subset of
 * gopkg.in/ini.v1 that coalesced-inifier uses.
 *
 * The important behaviours mirrored from the Go library:
 *   - sections and keys keep insertion order
 *   - duplicate keys become "shadow" values (kept in order)
 *   - values containing "#", ";", backticks, newlines, surrounding quotes or
 *     leading/trailing whitespace are quoted so they survive a round trip
 *   - empty values are represented as `key =` and dropped from the value list,
 *     which is what ini.ValueWithShadows() does
 *
 * Keys are stored as { name, values: string[] }. Only non-empty values are
 * kept; a key with no values still exists and is written as `key =`.
 */
(function (global) {
    'use strict';

    var Coalesced = (global.Coalesced = global.Coalesced || {});

    var DEFAULT_SECTION = 'DEFAULT';
    var KEY_DELIMITERS = '=:';
    var IGNORED_SECTION_COMMENT = 'IGNORED_SC_';
    var IGNORED_HASH_COMMENT = 'IGNORED_SH_';
    var utf8Encoder = new TextEncoder();

    function createFile() {
        return {
            sections: [],
            sectionMap: new Map()
        };
    }

    function getOrCreateSection(file, name) {
        var section = file.sectionMap.get(name);
        if (!section) {
            section = {
                name: name,
                keys: [],
                keyMap: new Map()
            };
            file.sections.push(section);
            file.sectionMap.set(name, section);
        }
        return section;
    }

    function addValue(section, keyName, value, dedupe) {
        if (keyName.length === 0) {
            throw new Error('Cannot create a key with an empty name');
        }

        var key = section.keyMap.get(keyName);
        if (!key) {
            key = { name: keyName, values: [] };
            section.keys.push(key);
            section.keyMap.set(keyName, key);
        }

        if (value !== '' && (!dedupe || key.values.indexOf(value) === -1)) {
            key.values.push(value);
        }

        return key;
    }

    function findDelimiter(line, from) {
        for (var i = from; i < line.length; i++) {
            if (KEY_DELIMITERS.indexOf(line.charAt(i)) !== -1) {
                return i;
            }
        }
        return -1;
    }

    function readKeyName(line) {
        var quote = '';

        if (line.slice(0, 3) === '"""') {
            quote = '"""';
        } else if (line.charAt(0) === '"') {
            quote = '"';
        } else if (line.charAt(0) === '`') {
            quote = '`';
        }

        if (quote !== '') {
            var close = line.indexOf(quote, quote.length);
            if (close === -1) {
                throw new Error('Missing closing key quote: ' + line);
            }
            var quotedDelimiter = findDelimiter(line, close + quote.length);
            if (quotedDelimiter === -1) {
                throw new Error('Key-value delimiter not found: ' + line);
            }
            return {
                name: line.slice(quote.length, close).trim(),
                valueStart: quotedDelimiter + 1
            };
        }

        var delimiter = findDelimiter(line, 0);
        if (delimiter === -1) {
            throw new Error('Key-value delimiter not found: ' + line);
        }
        if (delimiter === 0) {
            throw new Error('Empty key name: ' + line);
        }

        return {
            name: line.slice(0, delimiter).trim(),
            valueStart: delimiter + 1
        };
    }

    function readMultilineValue(initial, quote, lines, nextIndex) {
        // The first line's newline belongs to the value.
        var value = initial + '\n';

        while (nextIndex < lines.length) {
            var next = lines[nextIndex++];
            var pos = next.lastIndexOf(quote);
            if (pos !== -1) {
                value += next.slice(0, pos);
                return { value: value, nextIndex: nextIndex };
            }
            value += next + '\n';
        }

        throw new Error('Missing closing ' + quote + ' in value');
    }

    function isSurroundedQuote(value, quote) {
        return value.length >= 2 &&
            value.charAt(0) === quote &&
            value.charAt(value.length - 1) === quote &&
            value.indexOf(quote, 1) === value.length - 1;
    }

    function readValue(rest, lines, nextIndex) {
        var line = rest.replace(/^\s+/, '');
        if (line === '') {
            return { value: '', nextIndex: nextIndex };
        }

        var quote = '';
        if (line.length > 3 && line.slice(0, 3) === '"""') {
            quote = '"""';
        } else if (line.charAt(0) === '`') {
            quote = '`';
        } else if (line.charAt(0) === '"') {
            quote = '"';
        }

        if (quote !== '') {
            var start = quote.length;
            var pos = line.lastIndexOf(quote);
            if (pos >= start) {
                var quoted = line.slice(start, pos);
                if (quote === '"') {
                    quoted = quoted.replace(/\\"/g, '"');
                }
                return { value: quoted, nextIndex: nextIndex };
            }
            return readMultilineValue(line.slice(start), quote, lines, nextIndex);
        }

        // Raw value: trim, handle continuation lines, strip inline comments,
        // then remove a pair of surrounding single/double quotes.
        var value = line.trim();

        if (value.charAt(value.length - 1) === '\\') {
            value = value.slice(0, -1);
            while (nextIndex < lines.length) {
                var next = lines[nextIndex++].trim();
                if (next === '') {
                    break;
                }
                value += next;
                if (value.charAt(value.length - 1) !== '\\') {
                    break;
                }
                value = value.slice(0, -1);
            }
            return { value: value, nextIndex: nextIndex };
        }

        var commentIndex = -1;
        for (var i = 0; i < value.length; i++) {
            var c = value.charAt(i);
            if (c === '#' || c === ';') {
                commentIndex = i;
                break;
            }
        }
        if (commentIndex !== -1) {
            value = value.slice(0, commentIndex).trim();
        }

        if (isSurroundedQuote(value, "'") || isSurroundedQuote(value, '"')) {
            value = value.slice(1, -1);
        }

        return { value: value, nextIndex: nextIndex };
    }

    function parse(text) {
        if (text.length > 0 && text.charCodeAt(0) === 0xFEFF) {
            text = text.slice(1);
        }
        text = text.replace(/\r\n?/g, '\n');

        var lines = text.split('\n');
        var file = createFile();
        var currentSection = null;
        var autoCount = 1;
        var lastValueEmpty = false;

        for (var index = 0; index < lines.length; index++) {
            var raw = lines[index];

            // AWS-style nested values are parsed but ignored by the packer.
            if (lastValueEmpty && raw.length > 0 && (raw.charAt(0) === ' ' || raw.charAt(0) === '\t')) {
                continue;
            }

            var line = raw.replace(/^\s+/, '');
            if (line === '') {
                continue;
            }

            if (line.charAt(0) === '#' || line.charAt(0) === ';') {
                continue;
            }

            if (line.charAt(0) === '[') {
                var close = line.lastIndexOf(']');
                if (close === -1) {
                    throw new Error('Line ' + (index + 1) + ': unclosed section: ' + line);
                }
                currentSection = getOrCreateSection(file, line.slice(1, close));
                autoCount = 1;
                lastValueEmpty = false;
                continue;
            }

            var key;
            var value;
            try {
                key = readKeyName(line);
                var parsed = readValue(line.slice(key.valueStart), lines, index + 1);
                value = parsed.value;
                index = parsed.nextIndex - 1;
            } catch (error) {
                throw new Error('Line ' + (index + 1) + ': ' + error.message);
            }

            var keyName = key.name;
            if (keyName === '-') {
                keyName = '#' + autoCount;
                autoCount++;
            }

            if (currentSection === null) {
                currentSection = getOrCreateSection(file, DEFAULT_SECTION);
            }

            addValue(currentSection, keyName, value, false);
            lastValueEmpty = value === '';
        }

        return file;
    }

    function formatKeyName(name) {
        if (name.indexOf('"') !== -1 || name.indexOf('=') !== -1 || name.indexOf(':') !== -1) {
            return '`' + name + '`';
        }
        if (name.indexOf('`') !== -1) {
            return '"""' + name + '"""';
        }
        return name;
    }

    function formatValue(value) {
        if (value.indexOf('\n') !== -1 || value.indexOf('`') !== -1) {
            return '"""' + value + '"""';
        }

        if (value.indexOf('#') !== -1 || value.indexOf(';') !== -1 ||
            isSurroundedQuote(value, '"') || isSurroundedQuote(value, "'")) {
            return '`' + value + '`';
        }

        // A leading double quote would be read as a quoted value, and a
        // trailing backslash as a line continuation. Leading/trailing spaces
        // also need to be preserved explicitly.
        if (value.charAt(0) === '"' ||
            value.charAt(value.length - 1) === '\\' ||
            value.trim() !== value) {
            return '"' + value.replace(/"/g, '\\"') + '"';
        }

        return value;
    }

    function serialize(file) {
        var blocks = [];

        for (var s = 0; s < file.sections.length; s++) {
            var section = file.sections[s];
            if (section.name === DEFAULT_SECTION && section.keys.length === 0) {
                continue;
            }

            var lines = [];
            if (section.name !== DEFAULT_SECTION) {
                lines.push('[' + section.name + ']');
            }

            var formattedNames = section.keys.map(function (key) {
                return formatKeyName(key.name);
            });

            // The Go writer aligns by UTF-8 byte length, not character count.
            var alignLength = 0;
            var nameLengths = [];
            for (var i = 0; i < formattedNames.length; i++) {
                var byteLength = utf8Encoder.encode(formattedNames[i]).length;
                nameLengths.push(byteLength);
                if (byteLength > alignLength) {
                    alignLength = byteLength;
                }
            }

            for (var k = 0; k < section.keys.length; k++) {
                var key = section.keys[k];
                var keyName = formattedNames[k];
                var padding = ' '.repeat(alignLength - nameLengths[k]);
                var values = key.values.length > 0 ? key.values : [''];

                for (var v = 0; v < values.length; v++) {
                    lines.push(keyName + padding + ' = ' + formatValue(values[v]));
                }
            }

            blocks.push(lines.join('\n'));
        }

        return blocks.length > 0 ? blocks.join('\n\n') + '\n' : '';
    }

    Coalesced.ini = {
        DEFAULT_SECTION: DEFAULT_SECTION,
        IGNORED_SECTION_COMMENT: IGNORED_SECTION_COMMENT,
        IGNORED_HASH_COMMENT: IGNORED_HASH_COMMENT,
        createFile: createFile,
        getOrCreateSection: getOrCreateSection,
        addValue: addValue,
        parse: parse,
        serialize: serialize,
        formatKeyName: formatKeyName,
        formatValue: formatValue
    };
})(typeof globalThis !== 'undefined' ? globalThis : this);
