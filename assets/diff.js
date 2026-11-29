/*
 * Semantic INI diff for COGBox config fragments.
 *
 * COGBox merges config fragments with these operations:
 *
 *   Key=v     first occurrence in a section replaces every value of Key;
 *             later occurrences append v
 *   +Key=v    append v unless the exact value is already there
 *   -Key=v    remove v
 *   *Key=v    replace the entry with the same first comma-separated field
 *
 * This module compares two INI texts semantically (sections and keys are
 * case-insensitive, comments/whitespace/order changes are ignored) and emits
 * the smallest fragment that turns the original into the current file.
 *
 * Values are written raw: the COGBox fragment parser does not unquote INI
 * values, and it trims each line. Values that cannot be represented (newline,
 * trailing whitespace) are reported instead of being silently corrupted.
 */
(function (global) {
    'use strict';

    var App = (global.CoalescedApp = global.CoalescedApp || {});
    var Coalesced = global.Coalesced;
    if (!Coalesced || !Coalesced.ini) {
        return;
    }

    var ini = Coalesced.ini;

    function lower(value) {
        return String(value == null ? '' : value).toLowerCase();
    }

    function arraysEqual(a, b) {
        if (a.length !== b.length) {
            return false;
        }
        for (var i = 0; i < a.length; i++) {
            if (a[i] !== b[i]) {
                return false;
            }
        }
        return true;
    }

    /*
     * Normalised view: sections and keys are matched case-insensitively,
     * duplicate sections/keys are merged, and VALUES are kept in order.
     * The synthetic DEFAULT section is ignored because the packer drops it.
     */
    function buildModel(text) {
        var parsed = ini.parse(text || '');
        var sections = [];
        var byName = new Map();

        for (var s = 0; s < parsed.sections.length; s++) {
            var source = parsed.sections[s];
            if (source.name === ini.DEFAULT_SECTION) {
                continue;
            }

            var sectionKey = lower(source.name);
            var section = byName.get(sectionKey);
            if (!section) {
                section = { name: source.name, keys: [], byKey: new Map() };
                sections.push(section);
                byName.set(sectionKey, section);
            }

            for (var k = 0; k < source.keys.length; k++) {
                var sourceKey = source.keys[k];
                var keyName = lower(sourceKey.name);
                var key = section.byKey.get(keyName);
                if (!key) {
                    key = { name: sourceKey.name, values: [] };
                    section.keys.push(key);
                    section.byKey.set(keyName, key);
                }
                for (var v = 0; v < sourceKey.values.length; v++) {
                    key.values.push(sourceKey.values[v]);
                }
            }
        }

        return { sections: sections, byName: byName };
    }

    function sectionProblem(name) {
        if (typeof name !== 'string') {
            return 'invalid section name';
        }
        if (/[\r\n]/.test(name)) {
            return 'section name contains a newline';
        }
        return null;
    }

    function keyProblem(name) {
        if (!name) {
            return 'empty key name';
        }
        if (/[\r\n]/.test(name)) {
            return 'key name contains a newline';
        }
        if (name.indexOf('=') !== -1) {
            return 'key name contains "=" (not representable in a config fragment)';
        }
        if (name.indexOf('#####') === 0) {
            return 'key name starts with ##### (would be read as a file header)';
        }
        if (name.charAt(0) === '[') {
            return 'key name starts with "[" (could be read as a section header)';
        }
        if (/^[+\-*]/.test(name)) {
            return 'key name starts with +, - or * (would be read as an operation)';
        }
        if (/^[;#]/.test(name)) {
            return 'key name starts with a comment marker';
        }
        return null;
    }

    function valueProblem(value) {
        if (typeof value !== 'string') {
            return 'invalid value';
        }
        if (/[\r\n]/.test(value)) {
            return 'value contains a newline (config fragments are line-based)';
        }
        if (/[ \t]$/.test(value)) {
            return 'value ends with whitespace (config fragment lines are trimmed)';
        }
        return null;
    }

    function pushKeyLine(out, op, keyName, value, sectionName, problems) {
        var problem = sectionProblem(sectionName) ||
            keyProblem(keyName) ||
            valueProblem(value);
        if (problem) {
            problems.push({
                section: sectionName,
                key: keyName,
                value: value,
                message: problem
            });
            return;
        }
        out.push(op + keyName + '=' + value);
    }

    function emitSection(sectionName, sectionLines, lines, problems) {
        if (!sectionLines.length) {
            return;
        }
        var problem = sectionProblem(sectionName);
        if (problem) {
            problems.push({ section: sectionName, key: '', value: '', message: problem });
            return;
        }
        lines.push('[' + sectionName + ']');
        for (var i = 0; i < sectionLines.length; i++) {
            lines.push(sectionLines[i]);
        }
    }

    /*
     * diffIni(originalText, currentText) -> {
     *   changed, lines, problems, error?
     * }
     *
     * `lines` already includes [Section] headers and ##### file headers are
     * added by the caller (it knows the project path).
     */
    function diffIni(originalText, currentText) {
        var before;
        var after;
        try {
            before = buildModel(originalText);
        } catch (error) {
            return {
                changed: true,
                lines: [],
                problems: [{ section: '', key: '', value: '', message: 'Original baseline: ' + error.message }],
                removedSections: [],
                error: 'Original baseline: ' + error.message
            };
        }
        try {
            after = buildModel(currentText);
        } catch (error) {
            return {
                changed: true,
                lines: [],
                problems: [{ section: '', key: '', value: '', message: 'Current file: ' + error.message }],
                removedSections: [],
                error: 'Current file: ' + error.message
            };
        }

        var lines = [];
        var problems = [];
        var removedSections = [];

        for (var s = 0; s < after.sections.length; s++) {
            var afterSection = after.sections[s];
            var beforeSection = before.byName.get(lower(afterSection.name));
            var sectionLines = [];

            for (var k = 0; k < afterSection.keys.length; k++) {
                var afterKey = afterSection.keys[k];
                var beforeKey = beforeSection ? beforeSection.byKey.get(lower(afterKey.name)) : null;

                if (!beforeKey) {
                    if (afterKey.values.length === 0) {
                        pushKeyLine(sectionLines, '+', afterKey.name, '', afterSection.name, problems);
                    } else {
                        for (var nv = 0; nv < afterKey.values.length; nv++) {
                            pushKeyLine(sectionLines, '+', afterKey.name, afterKey.values[nv], afterSection.name, problems);
                        }
                    }
                } else if (!arraysEqual(beforeKey.values, afterKey.values)) {
                    if (afterKey.values.length === 0) {
                        pushKeyLine(sectionLines, '', afterKey.name, '', afterSection.name, problems);
                    } else {
                        for (var cv = 0; cv < afterKey.values.length; cv++) {
                            pushKeyLine(sectionLines, '', afterKey.name, afterKey.values[cv], afterSection.name, problems);
                        }
                    }
                }
            }

            if (beforeSection) {
                for (var rk = 0; rk < beforeSection.keys.length; rk++) {
                    var removedKey = beforeSection.keys[rk];
                    if (afterSection.byKey.has(lower(removedKey.name))) {
                        continue;
                    }
                    if (removedKey.values.length === 0) {
                        pushKeyLine(sectionLines, '-', removedKey.name, '', afterSection.name, problems);
                    } else {
                        for (var rv = 0; rv < removedKey.values.length; rv++) {
                            pushKeyLine(sectionLines, '-', removedKey.name, removedKey.values[rv], afterSection.name, problems);
                        }
                    }
                }
            }

            emitSection(afterSection.name, sectionLines, lines, problems);
        }

        for (var bs = 0; bs < before.sections.length; bs++) {
            var oldSection = before.sections[bs];
            if (after.byName.has(lower(oldSection.name))) {
                continue;
            }
            var oldLines = [];
            var oldKeyCount = 0;
            for (var ok = 0; ok < oldSection.keys.length; ok++) {
                var oldKey = oldSection.keys[ok];
                oldKeyCount += Math.max(1, oldKey.values.length);
                if (oldKey.values.length === 0) {
                    pushKeyLine(oldLines, '-', oldKey.name, '', oldSection.name, problems);
                } else {
                    for (var ov = 0; ov < oldKey.values.length; ov++) {
                        pushKeyLine(oldLines, '-', oldKey.name, oldKey.values[ov], oldSection.name, problems);
                    }
                }
            }
            if (oldKeyCount > 0) {
                removedSections.push({ name: oldSection.name, keyCount: oldKeyCount });
            }
            emitSection(oldSection.name, oldLines, lines, problems);
        }

        return {
            changed: lines.length > 0 || problems.length > 0,
            lines: lines,
            problems: problems,
            removedSections: removedSections,
            error: null
        };
    }

    App.diff = {
        ini: diffIni,
        buildModel: buildModel,
        keyProblem: keyProblem,
        valueProblem: valueProblem,
        sectionProblem: sectionProblem
    };
})(typeof globalThis !== 'undefined' ? globalThis : this);
