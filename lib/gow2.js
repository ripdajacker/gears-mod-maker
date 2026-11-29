/*
 * gow2 - reading and writing Unreal Engine 3 Coalesced INI containers.
 *
 * JavaScript port of coalesced-inifier/gow2 (the read package plus the
 * Pack/Unpack logic). Everything is in memory: unpack() returns the INI files,
 * pack() accepts them, and no filesystem or network access is involved.
 */
(function (global) {
    'use strict';

    var Coalesced = (global.Coalesced = global.Coalesced || {});
    var gowenc = Coalesced.gowenc;
    var ini = Coalesced.ini;

    function ensureCount(reader, count, minBytes, what) {
        if (count * minBytes > reader.remaining) {
            throw new Error(
                'Invalid ' + what + ' count ' + count + ' at offset ' + reader.pos +
                ': the file is too short to contain that many entries'
            );
        }
    }

    /*
     * Parse the binary container. Mirrors read.ReadCoalescedIniFiles.
     *
     * Returns { files: [{ name, sections: [{ name, values: [{ key, value }] }] }] }.
     */
    function readCoalescedIniFiles(input) {
        var reader = input instanceof gowenc.ByteReader ? input : new gowenc.ByteReader(input);

        var fileCount = reader.uint32();
        ensureCount(reader, fileCount, 8, 'file');

        var files = [];
        for (var f = 0; f < fileCount; f++) {
            var fileName = reader.string();
            var sectionCount = reader.uint32();
            ensureCount(reader, sectionCount, 8, 'section');

            var sections = [];
            for (var s = 0; s < sectionCount; s++) {
                var sectionName = reader.string();
                var valueCount = reader.uint32();
                ensureCount(reader, valueCount, 8, 'value');

                var values = [];
                for (var v = 0; v < valueCount; v++) {
                    var key = reader.string();

                    // Comment lines are stored as keys in the binary format.
                    // Rename them so they survive the INI round trip.
                    if (key.charAt(0) === ';') {
                        key = ini.IGNORED_SECTION_COMMENT + key.slice(1);
                    } else if (key.charAt(0) === '#') {
                        key = ini.IGNORED_HASH_COMMENT + key.slice(1);
                    }

                    // Note: the original read path wraps a value consisting of
                    // exactly four backslashes in backticks. That workaround is
                    // lossy on the way back (the backticks end up in the
                    // value), so we leave the value untouched. The INI writer
                    // quotes trailing backslashes properly instead.
                    values.push({ key: key, value: reader.string() });
                }

                sections.push({ name: sectionName, values: values });
            }

            files.push({ name: fileName, sections: sections });
        }

        return { files: files };
    }

    /*
     * Serialize a container structure. Mirrors the binary writing half of
     * gow2.Pack, without parsing any INI files.
     */
    function writeCoalescedIniFiles(files) {
        var writer = new gowenc.ByteWriter();
        writer.uint32(files.length);

        for (var f = 0; f < files.length; f++) {
            var file = files[f];
            writer.string(file.name);
            writer.uint32(file.sections.length);

            for (var s = 0; s < file.sections.length; s++) {
                var section = file.sections[s];
                writer.string(section.name);
                writer.uint32(section.values.length);

                for (var v = 0; v < section.values.length; v++) {
                    writer.string(toBinaryKeyName(section.values[v].key));
                    writer.string(section.values[v].value);
                }
            }
        }

        return writer.toUint8Array();
    }

    /*
     * Turn the INI-safe comment key names back into the original binary form.
     */
    function toBinaryKeyName(keyName) {
        if (keyName.indexOf(ini.IGNORED_SECTION_COMMENT) === 0) {
            return ';' + keyName.slice(ini.IGNORED_SECTION_COMMENT.length);
        }
        if (keyName.indexOf(ini.IGNORED_HASH_COMMENT) === 0) {
            return '#' + keyName.slice(ini.IGNORED_HASH_COMMENT.length);
        }
        return keyName;
    }

    /*
     * Determine the common path prefix (e.g. "..\\" or "..\\..\\") shared by
     * every file name in the container. Mirrors gow2.detectPrefix.
     */
    function detectPrefix(files) {
        var prefixes = new Set();

        for (var f = 0; f < files.length; f++) {
            var name = files[f].name;
            var splitAt = -1;
            for (var i = 0; i < name.length; i++) {
                var c = name.charAt(i);
                if (c !== '\\' && c !== '.') {
                    splitAt = i;
                    break;
                }
            }
            prefixes.add(splitAt < 0 ? name.slice(0, -1) : name.slice(0, splitAt));
        }

        if (prefixes.size !== 1) {
            throw new Error(
                'Expected exactly one path prefix in the Coalesced file, found ' +
                prefixes.size + (prefixes.size > 0 ? ': ' + Array.from(prefixes).join(', ') : '')
            );
        }

        return prefixes.values().next().value;
    }

    /*
     * Convert one binary file entry to the INI data model. Duplicate keys are
     * deduplicated by value, matching ini.NewKey with AllowShadows enabled.
     */
    function fileToIni(file) {
        var result = ini.createFile();

        for (var s = 0; s < file.sections.length; s++) {
            var binarySection = file.sections[s];
            var section = ini.getOrCreateSection(result, binarySection.name);

            for (var v = 0; v < binarySection.values.length; v++) {
                var value = binarySection.values[v];
                ini.addValue(section, value.key, value.value, true);
            }
        }

        return result;
    }

    function normalizePath(name) {
        var parts = name.replace(/\\/g, '/').split('/');
        var normalized = [];

        for (var i = 0; i < parts.length; i++) {
            var part = parts[i];
            if (part === '' || part === '.') {
                continue;
            }
            if (part === '..') {
                throw new Error('Unsafe path "' + name + '" (contains "..")');
            }
            if (normalized.length === 0 && part.indexOf(':') !== -1) {
                throw new Error('Unsafe absolute path "' + name + '"');
            }
            normalized.push(part);
        }

        if (normalized.length === 0) {
            throw new Error('Empty file path "' + name + '"');
        }

        return normalized.join('/');
    }

    function toRelativePath(containerName, prefix) {
        var index = containerName.indexOf(prefix);
        var realName = index === -1
            ? containerName
            : containerName.slice(0, index) + containerName.slice(index + prefix.length);
        return normalizePath(realName);
    }

    /*
     * Decode a Coalesced_int.bin into INI text files.
     *
     * Returns { prefix, files: [{ path, ini }] }. The path is relative and
     * uses forward slashes, like "GearGame/Config/GearAI.ini".
     */
    function unpack(input) {
        var coalesced = readCoalescedIniFiles(input);
        var prefix = detectPrefix(coalesced.files);
        var byPath = new Map();

        for (var i = 0; i < coalesced.files.length; i++) {
            var file = coalesced.files[i];
            var filePath = toRelativePath(file.name, prefix);
            byPath.set(filePath, {
                path: filePath,
                ini: ini.serialize(fileToIni(file))
            });
        }

        return { prefix: prefix, files: Array.from(byPath.values()) };
    }

    function isIniOrInt(name) {
        var lower = name.toLowerCase();
        return lower.endsWith('.int') || lower.endsWith('.ini');
    }

    function walkDirectory(directory, result) {
        var items = [];

        directory.dirs.forEach(function (child, name) {
            items.push({ name: name, directory: child });
        });
        for (var f = 0; f < directory.files.length; f++) {
            items.push({ name: directory.files[f].name, file: directory.files[f] });
        }

        // os.ReadDir returns entries sorted by name; recurse depth-first at the
        // position where the directory appears in that sorted list.
        items.sort(function (a, b) {
            return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
        });

        for (var i = 0; i < items.length; i++) {
            var item = items[i];
            if (item.directory) {
                walkDirectory(item.directory, result);
            } else if (isIniOrInt(item.file.name)) {
                result.push(item.file);
            }
        }
    }

    function orderEntries(entries) {
        // A real folder can only hold one file per path; last write wins.
        var byPath = new Map();
        for (var i = 0; i < entries.length; i++) {
            var filePath = normalizePath(entries[i].path);
            byPath.set(filePath, {
                path: filePath,
                ini: entries[i].ini
            });
        }

        var root = { dirs: new Map(), files: [] };
        byPath.forEach(function (entry) {
            var parts = entry.path.split('/');
            var directory = root;

            for (var j = 0; j < parts.length - 1; j++) {
                var child = directory.dirs.get(parts[j]);
                if (!child) {
                    child = { dirs: new Map(), files: [] };
                    directory.dirs.set(parts[j], child);
                }
                directory = child;
            }

            directory.files.push({
                name: parts[parts.length - 1],
                path: entry.path,
                ini: entry.ini
            });
        });

        var result = [];
        walkDirectory(root, result);
        return result;
    }

    function appendIni(writer, entry, prefix) {
        var parsed;
        try {
            parsed = ini.parse(entry.ini);
        } catch (error) {
            throw new Error(entry.path + ': ' + error.message);
        }

        var coalescedName = prefix + entry.path.replace(/\//g, '\\');
        writer.string(coalescedName);

        var sections = parsed.sections.filter(function (section) {
            return section.name !== ini.DEFAULT_SECTION;
        });

        writer.uint32(sections.length);

        for (var s = 0; s < sections.length; s++) {
            var section = sections[s];
            writer.string(section.name);

            var keyCount = 0;
            for (var k = 0; k < section.keys.length; k++) {
                keyCount += section.keys[k].values.length === 0
                    ? 1
                    : section.keys[k].values.length;
            }
            writer.uint32(keyCount);

            for (var i = 0; i < section.keys.length; i++) {
                var key = section.keys[i];
                var keyName = toBinaryKeyName(key.name);

                if (key.values.length === 0) {
                    writer.string(keyName);
                    writer.uint32(0);
                } else {
                    for (var v = 0; v < key.values.length; v++) {
                        writer.string(keyName);
                        writer.string(key.values[v]);
                    }
                }
            }
        }
    }

    /*
     * Encode INI text files into a Coalesced_int.bin.
     *
     * entries: [{ path, ini }] where path is relative to the game root, for
     * example "GearGame/Config/GearAI.ini". Files are ordered exactly like the
     * original recursive directory walk.
     */
    function pack(entries, prefix) {
        var ordered = orderEntries(entries);
        var writer = new gowenc.ByteWriter();

        writer.uint32(ordered.length);
        for (var i = 0; i < ordered.length; i++) {
            appendIni(writer, ordered[i], prefix);
        }

        return writer.toUint8Array();
    }

    Coalesced.gow2 = {
        readCoalescedIniFiles: readCoalescedIniFiles,
        writeCoalescedIniFiles: writeCoalescedIniFiles,
        detectPrefix: detectPrefix,
        fileToIni: fileToIni,
        toBinaryKeyName: toBinaryKeyName,
        unpack: unpack,
        pack: pack
    };
})(typeof globalThis !== 'undefined' ? globalThis : this);
