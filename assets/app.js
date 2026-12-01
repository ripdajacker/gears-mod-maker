/*
 * Gears of War Mod Maker - UI controller.
 *
 * The project is a list of INI/INT files plus mod metadata. Files are packed
 * with lib/gow2.js and written into a COGBox-style zip:
 *
 *   MyMod/mod.ini
 *   MyMod/GearGame/CookedXbox360/Coalesced_INT.bin
 *   MyMod/GearGame/Xbox360TOC.txt        (the packed bin's size + MD5 entry)
 *
 * The whole project is auto-saved to localStorage (gzip + base64).
 */
(function (global) {
    'use strict';

    var App = (global.CoalescedApp = global.CoalescedApp || {});
    var Coalesced = global.Coalesced;

    var STORAGE_BUDGET = 5000000; // conservative localStorage character budget
    var INI_EXTENSION = /\.(ini|int)$/i;
    var COALESCED_DIR = 'GearGame/CookedXbox360/';
    var nextFileId = 1;

    var state = {
        files: [],
        selectedId: null,
        openIds: [],
        meta: defaultMeta(),
        prefix: '..\\',
        coalescedName: 'Coalesced_INT.bin',
        exportMode: 'fragments',
        tocOriginal: null,
        search: '',
        fileInfo: new Map(),
        revision: 0,
        savedRevision: 0,
        lastPackSize: 0
    };

    var renderedFileId = null;
    var codeMirror = null;
    var suppressEditorChange = false;
    var saveTimer = null;
    var saveInFlight = false;
    var saveQueued = false;
    var validateTimer = null;
    var pendingValidation = new Set();
    var lastStorageInfo = null;
    var lastSaveError = null;
    var dragDepth = 0;
    var searchTimer = null;
    var searchIndex = new Map();
    var lastSearchSignature = '';
    var SEARCH_RESULT_LIMIT = 500;
    var changesCache = null;

    var el = {};

    /* ------------------------------------------------------------------ */
    /* Small helpers                                                      */
    /* ------------------------------------------------------------------ */

    function defaultMeta() {
        return {
            name: '',
            version: '1.0',
            author: '',
            description: '',
            game: 'gears3',
            side: 'everyone',
            requires: '',
            api: ''
        };
    }

    function byId(id) {
        return document.getElementById(id);
    }

    function escapeHtml(value) {
        return String(value == null ? '' : value)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function escapeAttr(value) {
        return escapeHtml(value);
    }

    function formatBytes(bytes) {
        var n = Number(bytes) || 0;
        if (n < 1024) {
            return n + ' B';
        }
        if (n < 1024 * 1024) {
            return (n / 1024).toFixed(n < 10240 ? 1 : 0) + ' KB';
        }
        if (n < 1024 * 1024 * 1024) {
            return (n / (1024 * 1024)).toFixed(1) + ' MB';
        }
        return (n / (1024 * 1024 * 1024)).toFixed(2) + ' GB';
    }

    function normalizePath(value) {
        var path = String(value == null ? '' : value).trim().replace(/\\/g, '/');
        path = path.replace(/^\/+/, '').replace(/\/{2,}/g, '/');

        var parts = path.split('/');
        var clean = [];
        for (var i = 0; i < parts.length; i++) {
            var part = parts[i];
            if (part === '' || part === '.') {
                continue;
            }
            if (part === '..') {
                return null;
            }
            clean.push(part);
        }
        return clean.join('/');
    }

    function baseName(path) {
        var index = path.lastIndexOf('/');
        return index === -1 ? path : path.slice(index + 1);
    }

    function dirName(path) {
        var index = path.lastIndexOf('/');
        return index === -1 ? '' : path.slice(0, index);
    }

    function shortDir(path) {
        var parts = path.split('/').filter(Boolean);
        if (parts.length <= 2) {
            return parts.join('/');
        }
        return '\u2026/' + parts.slice(-2).join('/');
    }

    function pathKey(path) {
        return path.toLowerCase();
    }

    function findFileByPath(path) {
        var key = pathKey(path);
        for (var i = 0; i < state.files.length; i++) {
            if (pathKey(state.files[i].path) === key) {
                return state.files[i];
            }
        }
        return null;
    }

    function findFileByOriginalPath(path) {
        var key = pathKey(path);
        for (var i = 0; i < state.files.length; i++) {
            var original = state.files[i].originalPath;
            if (original && pathKey(original) === key) {
                return state.files[i];
            }
        }
        return null;
    }

    function fileById(id) {
        for (var i = 0; i < state.files.length; i++) {
            if (state.files[i].id === id) {
                return state.files[i];
            }
        }
        return null;
    }

    function currentFile() {
        return state.selectedId ? fileById(state.selectedId) : null;
    }

    function totalChars() {
        var total = 0;
        for (var i = 0; i < state.files.length; i++) {
            total += state.files[i].text.length;
        }
        return total;
    }

    function sanitizeGame(value) {
        var allowed = ['gears1', 'gears2', 'gears3', 'judgment'];
        return allowed.indexOf(value) === -1 ? 'gears3' : value;
    }

    function sanitizeSide(value) {
        var allowed = ['everyone', 'host', 'client'];
        return allowed.indexOf(value) === -1 ? 'everyone' : value;
    }

    function normalizeText(value) {
        return String(value == null ? '' : value).replace(/\r\n?/g, '\n');
    }

    function decodeTextBytes(bytes) {
        if (bytes.length >= 2) {
            if (bytes[0] === 0xFF && bytes[1] === 0xFE) {
                return new TextDecoder('utf-16le').decode(bytes.subarray(2));
            }
            if (bytes[0] === 0xFE && bytes[1] === 0xFF) {
                return new TextDecoder('utf-16be').decode(bytes.subarray(2));
            }
        }
        try {
            return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        } catch (error) {
            try {
                return new TextDecoder('windows-1252').decode(bytes);
            } catch (fallbackError) {
                return new TextDecoder('utf-8').decode(bytes);
            }
        }
    }

    async function readTextFile(file) {
        return normalizeText(decodeTextBytes(new Uint8Array(await file.arrayBuffer())));
    }

    /* ------------------------------------------------------------------ */
    /* Validation                                                         */
    /* ------------------------------------------------------------------ */

    function validateText(text, keepParsed) {
        try {
            var parsed = Coalesced.ini.parse(text);
            var sections = 0;
            var keys = 0;
            var defaultKeys = 0;

            for (var s = 0; s < parsed.sections.length; s++) {
                var section = parsed.sections[s];
                if (section.name === Coalesced.ini.DEFAULT_SECTION && section.keys.length === 0) {
                    continue;
                }
                sections++;
                for (var k = 0; k < section.keys.length; k++) {
                    var valueCount = Math.max(1, section.keys[k].values.length);
                    keys += valueCount;
                    if (section.name === Coalesced.ini.DEFAULT_SECTION) {
                        defaultKeys += valueCount;
                    }
                }
            }

            return {
                ok: true,
                sections: sections,
                keys: keys,
                defaultKeys: defaultKeys,
                error: null,
                parsed: keepParsed ? parsed : null
            };
        } catch (error) {
            return {
                ok: false,
                sections: 0,
                keys: 0,
                defaultKeys: 0,
                error: error && error.message ? error.message : String(error),
                parsed: null
            };
        }
    }

    function ensureParsed(file) {
        var info = state.fileInfo.get(file.id);
        if (!info || !info.parsed) {
            var fresh = validateText(file.text, true);
            state.fileInfo.set(file.id, fresh);
            return fresh;
        }
        return info;
    }

    function validateAllFiles() {
        for (var i = 0; i < state.files.length; i++) {
            var file = state.files[i];
            var info = validateText(file.text, file.id === state.selectedId);
            state.fileInfo.set(file.id, info);
        }
        renderProblems();
        renderTabs();
        renderFileList();
        renderOutline();
        updateEditorStats();
    }

    function scheduleValidation() {
        var file = currentFile();
        if (!file) {
            return;
        }
        pendingValidation.add(file.id);
        clearTimeout(validateTimer);
        validateTimer = setTimeout(flushValidation, 280);
    }

    function flushValidation() {
        if (pendingValidation.size === 0) {
            return;
        }

        var ids = Array.from(pendingValidation);
        pendingValidation.clear();
        var statusChanged = false;

        for (var i = 0; i < ids.length; i++) {
            var file = fileById(ids[i]);
            if (!file) {
                continue;
            }
            var previous = state.fileInfo.get(ids[i]);
            var info = validateText(file.text, ids[i] === state.selectedId);
            state.fileInfo.set(ids[i], info);

            var wasDirty = file.dirty;
            file.dirty = file.text !== (file.original === null ? null : file.original);
            if (wasDirty !== file.dirty) {
                statusChanged = true;
            }

            if (!previous || previous.ok !== info.ok) {
                statusChanged = true;
            }
        }

        if (statusChanged) {
            renderFileList();
            renderProjectCard();
        }

        renderTabs();
        renderProblems();
        renderOutline();
        updateEditorStats();

        var current = currentFile();
        var currentInfo = current ? state.fileInfo.get(current.id) : null;
        if (currentInfo && !currentInfo.ok) {
            setStatus(currentInfo.error, 'error');
        } else {
            setStatus('Valid INI', 'ok');
        }
    }

    /* ------------------------------------------------------------------ */
    /* Rendering                                                          */
    /* ------------------------------------------------------------------ */

    function projectTitle() {
        return state.meta.name.trim() || 'Untitled mod';
    }

    function renderAll() {
        renderProjectCard();
        renderFileList();
        renderTabs();
        renderEditor();
        renderProblems();
        renderOutline();
        updateInspector();
        updateSaveState();
        if (el.propertySearch && el.propertySearch.value.trim()) {
            schedulePropertySearch();
        }
    }

    function renderProjectCard() {
        el.projectName.textContent = projectTitle();
        el.projectName.title = projectTitle();

        var count = state.files.length;
        var meta = count === 1 ? '1 file' : count + ' files';
        if (count > 0) {
            meta += ' \u00b7 ' + formatBytes(totalChars());
            var changes = countFileChanges();
            if (changes.changed > 0) {
                meta += ' \u00b7 ' + changes.changed + ' changed';
            }
            if (changes.unknown > 0) {
                meta += ' \u00b7 ' + changes.unknown + ' no baseline';
            }
        }
        el.projectMeta.textContent = count === 0 ? 'No files yet' : meta;
    }

    function renderStorage(info) {
        lastStorageInfo = info || lastStorageInfo;
        var chars = App.store.usage();
        var percent = Math.min(100, (chars / STORAGE_BUDGET) * 100);

        el.storageBar.style.width = (chars > 0 ? Math.max(1.5, percent) : 0) + '%';
        el.storageProgress.setAttribute('aria-valuenow', Math.round(percent));
        el.storageProgress.classList.toggle('is-high', percent >= 70 && percent < 92);
        el.storageProgress.classList.toggle('is-full', percent >= 92);

        if (!chars) {
            el.storageLabel.textContent = 'Local storage \u00b7 not saved yet';
            return;
        }

        var parts = [formatBytes(chars) + ' stored'];
        if (lastStorageInfo && lastStorageInfo.compressed) {
            parts.push(formatBytes(lastStorageInfo.rawChars) + ' source, gzip');
        } else if (lastStorageInfo && !lastStorageInfo.compressed) {
            parts.push('not compressed');
        } else {
            parts.push(Math.round(percent) + '% of budget');
        }
        el.storageLabel.textContent = parts.join(' \u00b7 ');
    }

    function renderFileList() {
        var scrollTop = el.fileList.scrollTop;
        var query = state.search.trim().toLowerCase();
        var files = state.files.slice().sort(function (a, b) {
            return a.path.toLowerCase() < b.path.toLowerCase() ? -1 :
                a.path.toLowerCase() > b.path.toLowerCase() ? 1 : 0;
        });

        if (query) {
            files = files.filter(function (file) {
                return file.path.toLowerCase().indexOf(query) !== -1;
            });
        }

        if (state.files.length === 0) {
            el.fileList.innerHTML = '<div class="file-list-empty"><i class="bi bi-inbox d-block fs-5 mb-2"></i>No files yet.<br>Import a .bin or add a file.</div>';
            el.fileList.scrollTop = scrollTop;
            return;
        }

        if (files.length === 0) {
            el.fileList.innerHTML = '<div class="file-list-empty"><i class="bi bi-search d-block fs-5 mb-2"></i>No files match \u201c' + escapeHtml(state.search) + '\u201d.</div>';
            el.fileList.scrollTop = scrollTop;
            return;
        }

        var html = '';
        for (var i = 0; i < files.length; i++) {
            var file = files[i];
            var info = state.fileInfo.get(file.id);
            var ext = file.path.toLowerCase().endsWith('.int') ? 'int' : 'ini';
            var classes = 'file-item';
            if (file.id === state.selectedId) {
                classes += ' active';
            }
            if (info && !info.ok) {
                classes += ' has-error';
            }

            var badge = '';
            if (info && !info.ok) {
                badge = ' <i class="bi bi-exclamation-circle-fill" title="Parse error" style="color:var(--app-red);font-size:.66rem"></i>';
            } else if (file.original === null) {
                badge = ' <i class="bi bi-question-circle-fill" title="No original baseline" style="color:var(--app-yellow);font-size:.66rem"></i>';
            } else if (file.original === '' && file.text !== '') {
                badge = ' <i class="bi bi-plus-circle-fill" title="New file" style="color:var(--app-green);font-size:.66rem"></i>';
            } else if (file.dirty) {
                badge = ' <i class="bi bi-pencil-fill" title="Changed from the original" style="color:#8fb7ff;font-size:.6rem"></i>';
            }

            html += '<button type="button" class="' + classes + '" data-id="' + file.id + '" data-ext="' + ext + '" role="option" aria-selected="' + (file.id === state.selectedId) + '" title="' + escapeAttr(file.path) + '">' +
                '<i class="bi bi-file-earmark-code file-icon"></i>' +
                '<span class="file-item-main">' +
                '<span class="file-item-name">' + escapeHtml(baseName(file.path)) + badge + '</span>' +
                '<span class="file-item-dir">' + escapeHtml(shortDir(dirName(file.path)) || 'game root') + '</span>' +
                '</span>' +
                '<span class="file-item-size">' + formatBytes(file.text.length) + '</span>' +
                '</button>';
        }

        el.fileList.innerHTML = html;
        el.fileList.scrollTop = scrollTop;
    }

    function renderTabs() {
        var open = [];
        for (var i = 0; i < state.openIds.length; i++) {
            var file = fileById(state.openIds[i]);
            if (file) {
                open.push(file);
            }
        }
        state.openIds = open.map(function (file) { return file.id; });

        if (open.length === 0) {
            el.editorTabs.innerHTML = '';
            return;
        }

        var html = '';
        for (var j = 0; j < open.length; j++) {
            var item = open[j];
            var info = state.fileInfo.get(item.id);
            html += '<div class="editor-tab' + (item.id === state.selectedId ? ' active' : '') + '" role="tab" tabindex="0" aria-selected="' + (item.id === state.selectedId) + '" data-id="' + item.id + '" title="' + escapeAttr(item.path) + '">' +
                '<span class="tab-name">' + escapeHtml(baseName(item.path)) + '</span>' +
                (info && !info.ok ? '<span class="tab-error-dot" title="Parse error"></span>' : '') +
                '<button type="button" class="tab-close" data-id="' + item.id + '" title="Close tab" aria-label="Close tab"><i class="bi bi-x-lg"></i></button>' +
                '</div>';
        }
        el.editorTabs.innerHTML = html;

        var active = el.editorTabs.querySelector('.editor-tab.active');
        if (active && active.scrollIntoView) {
            active.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        }
    }

    function initCodeMirror() {
        if (!el.editorMount) {
            return;
        }
        if (typeof global.CodeMirror === 'undefined') {
            el.editorMount.innerHTML = '<div class="editor-load-error">' +
                '<i class="bi bi-exclamation-triangle me-1"></i>' +
                'The CodeMirror editor failed to load. Check the vendor/codemirror files.</div>';
            toast('The editor failed to load. Check vendor/codemirror.', 'error', 9000);
            return;
        }

        codeMirror = global.CodeMirror(el.editorMount, {
            value: '',
            mode: (global.CodeMirror.modes && global.CodeMirror.modes.gowini)
                ? 'gowini'
                : ((global.CodeMirror.modes && global.CodeMirror.modes.properties) ? 'properties' : null),
            theme: 'gow-ini',
            lineNumbers: true,
            lineWrapping: false,
            indentUnit: 4,
            tabSize: 4,
            indentWithTabs: false,
            styleActiveLine: true,
            matchBrackets: true,
            spellcheck: false,
            viewportMargin: 20,
            screenReaderLabel: 'INI source editor',
            extraKeys: {
                'Tab': function (cm) {
                    cm.replaceSelection('    ', 'end');
                },
                'Shift-Tab': function (cm) {
                    cm.execCommand('indentLess');
                },
                'Ctrl-S': saveFromEditor,
                'Cmd-S': saveFromEditor,
                'Ctrl-E': function () {
                    openSettingsModal();
                },
                'Cmd-E': function () {
                    openSettingsModal();
                },
                'Ctrl-/': function (cm) {
                    cm.execCommand('toggleComment');
                },
                'Cmd-/': function (cm) {
                    cm.execCommand('toggleComment');
                },
                'Shift-Ctrl-F': function () {
                    openPropertySearch();
                },
                'Shift-Cmd-F': function () {
                    openPropertySearch();
                }
            }
        });

        codeMirror.on('change', function (cm) {
            if (suppressEditorChange) {
                return;
            }
            editCurrentFile(cm.getValue());
        });

        codeMirror.on('cursorActivity', updateCursor);
        codeMirror.setSize('100%', '100%');
    }

    function saveFromEditor() {
        saveNow().then(function () {
            if (state.revision === state.savedRevision) {
                toast('Saved to this browser.', 'success', 2200);
            }
        });
    }

    function setEditorValue(text, reset) {
        if (!codeMirror) {
            return;
        }
        if (reset || codeMirror.getValue() !== text) {
            suppressEditorChange = true;
            codeMirror.setValue(text);
            suppressEditorChange = false;
        }
        if (reset) {
            codeMirror.clearHistory();
            codeMirror.setCursor({ line: 0, ch: 0 });
            codeMirror.scrollTo(0, 0);
        }
    }

    function renderEditor() {
        var file = currentFile();

        if (!file) {
            renderedFileId = null;
            el.editorEmpty.classList.remove('d-none');
            el.editorEmpty.classList.add('d-flex');
            el.editorWrap.classList.add('d-none');
            el.editorPath.textContent = 'No file selected';
            el.editorStats.textContent = '';
            el.statusCursor.textContent = 'Ln 1, Col 1';
            el.statusLines.textContent = '0 lines';
            el.btnRenameFile.disabled = true;
            el.btnValidate.disabled = true;
            el.btnDeleteFile.disabled = true;
            setEditorValue('', true);
            setStatus('Ready', '');
            return;
        }

        el.editorEmpty.classList.add('d-none');
        el.editorEmpty.classList.remove('d-flex');
        el.editorWrap.classList.remove('d-none');
        el.editorPath.textContent = file.path;
        el.editorPath.title = file.path;
        el.btnRenameFile.disabled = false;
        el.btnValidate.disabled = false;
        el.btnDeleteFile.disabled = false;

        if (renderedFileId !== file.id) {
            setEditorValue(file.text, true);
            renderedFileId = file.id;
        } else if (!codeMirror || codeMirror.getValue() !== file.text) {
            setEditorValue(file.text, true);
        }

        if (codeMirror) {
            global.setTimeout(function () {
                if (codeMirror) {
                    codeMirror.refresh();
                }
            }, 0);
        }

        ensureParsed(file);
        updateCursor();
        updateEditorStats();

        var info = state.fileInfo.get(file.id);
        if (info && !info.ok) {
            setStatus(info.error, 'error');
        } else {
            setStatus('Ready', '');
        }
    }

    function updateCursor() {
        if (!codeMirror || !currentFile()) {
            el.statusCursor.textContent = 'Ln 1, Col 1';
            el.statusLines.textContent = '0 lines';
            return;
        }
        var cursor = codeMirror.getCursor();
        var lineCount = codeMirror.lineCount();
        el.statusCursor.textContent = 'Ln ' + (cursor.line + 1) + ', Col ' + (cursor.ch + 1);
        el.statusLines.textContent = lineCount + (lineCount === 1 ? ' line' : ' lines');
    }

    function updateEditorStats() {
        var file = currentFile();
        if (!file) {
            return;
        }
        var info = state.fileInfo.get(file.id);
        var bits = [formatBytes(file.text.length)];
        if (info && info.ok) {
            bits.push(info.sections + (info.sections === 1 ? ' section' : ' sections'));
            bits.push(info.keys + (info.keys === 1 ? ' key' : ' keys'));
        } else if (info) {
            bits.push('parse error');
        }
        el.editorStats.textContent = bits.join(' \u00b7 ');
    }

    function renderOutline() {
        var file = currentFile();
        if (!file) {
            el.outlineList.innerHTML = '<div class="outline-empty"><i class="bi bi-list-nested d-block fs-5 mb-2"></i>Open a file to see its sections.</div>';
            return;
        }

        var info = state.fileInfo.get(file.id);
        if (!info || !info.ok || !info.parsed) {
            el.outlineList.innerHTML = '<div class="outline-empty"><i class="bi bi-exclamation-triangle d-block fs-5 mb-2" style="color:var(--app-yellow)"></i>This file has a parse error, so there is no outline.</div>';
            return;
        }

        var sections = info.parsed.sections.filter(function (section) {
            return !(section.name === Coalesced.ini.DEFAULT_SECTION && section.keys.length === 0);
        });

        if (sections.length === 0) {
            el.outlineList.innerHTML = '<div class="outline-empty"><i class="bi bi-braces d-block fs-5 mb-2"></i>No sections yet.<br>Add <code>[Section]</code> and keys.</div>';
            return;
        }

        var html = '<div class="outline-summary">' +
            '<span>' + info.sections + ' section' + (info.sections === 1 ? '' : 's') + '</span>' +
            '<span>' + info.keys + ' key' + (info.keys === 1 ? '' : 's') + '</span>' +
            '</div>';

        if (info.defaultKeys > 0) {
            html += '<div class="outline-warning"><i class="bi bi-exclamation-triangle me-1"></i>' +
                info.defaultKeys + ' key' + (info.defaultKeys === 1 ? '' : 's') +
                ' before the first section will be dropped when packing.</div>';
        }

        for (var i = 0; i < sections.length; i++) {
            var section = sections[i];
            var count = 0;
            for (var k = 0; k < section.keys.length; k++) {
                count += Math.max(1, section.keys[k].values.length);
            }
            html += '<div class="outline-section">' +
                '<button type="button" data-section="' + escapeAttr(section.name) + '" title="Jump to [' + escapeAttr(section.name) + ']">' +
                '<i class="bi bi-braces-asterisk text-secondary"></i>' +
                '<span class="section-name">[' + escapeHtml(section.name) + ']</span>' +
                '<span class="section-count">' + count + '</span>' +
                '</button></div>';
        }

        el.outlineList.innerHTML = html;
    }

    function renderProblems() {
        var problems = [];
        var warnings = [];
        for (var i = 0; i < state.files.length; i++) {
            var file = state.files[i];
            var info = state.fileInfo.get(file.id);
            if (info && !info.ok) {
                problems.push({ file: file, error: info.error });
            } else if (info && info.defaultKeys > 0) {
                warnings.push({ file: file, count: info.defaultKeys });
            }
        }

        var total = problems.length + warnings.length;
        el.problemCount.textContent = total;
        el.problemCount.classList.toggle('has-problems', total > 0);

        if (total === 0) {
            el.problemList.innerHTML = '<div class="problems-empty"><i class="bi bi-check2-circle d-block fs-4 mb-2" style="color:var(--app-green)"></i>No problems found.<br>All files parse cleanly.</div>';
            return;
        }

        var html = '';
        for (var j = 0; j < problems.length; j++) {
            var item = problems[j];
            var line = extractErrorLine(item.error);
            html += '<div class="problem-item">' +
                '<div class="problem-file" title="' + escapeAttr(item.file.path) + '">' + escapeHtml(item.file.path) + '</div>' +
                '<div class="problem-text">' + escapeHtml(item.error) + '</div>' +
                '<button type="button" class="btn btn-sm btn-outline-danger" data-id="' + item.file.id + '" data-line="' + (line == null ? '' : line) + '">Open</button>' +
                '</div>';
        }

        for (var w = 0; w < warnings.length; w++) {
            var warning = warnings[w];
            html += '<div class="problem-item is-warning">' +
                '<div class="problem-file" title="' + escapeAttr(warning.file.path) + '">' + escapeHtml(warning.file.path) + '</div>' +
                '<div class="problem-text">' + warning.count + ' key' + (warning.count === 1 ? '' : 's') +
                ' before the first [Section]. UE3 drops these when packing; move them under a section.</div>' +
                '<button type="button" class="btn btn-sm btn-outline-warning" data-id="' + warning.file.id + '" data-line="0">Open</button>' +
                '</div>';
        }
        el.problemList.innerHTML = html;
    }

    /* ------------------------------------------------------------------ */
    /* Property search                                                    */
    /* ------------------------------------------------------------------ */

    function findPropertyDelimiter(line) {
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
                return -1;
            }
            for (var i = close + quote.length; i < line.length; i++) {
                var c = line.charAt(i);
                if (c === '=' || c === ':') {
                    return i;
                }
            }
            return -1;
        }

        for (var j = 0; j < line.length; j++) {
            var ch = line.charAt(j);
            if (ch === '=' || ch === ':') {
                return j;
            }
        }
        return -1;
    }

    function startsMultilineValue(value) {
        if (value.slice(0, 3) === '"""') {
            return value.indexOf('"""', 3) === -1;
        }
        if (value.charAt(0) === '"') {
            return value.lastIndexOf('"') === 0;
        }
        return false;
    }

    /*
     * A line-based index. It intentionally does not use the parsed data model,
     * because the parser does not expose line numbers and search results need
     * to jump back to the exact line. It is close enough to the real INI
     * grammar for searching: sections, key lines, continuation lines and
     * multi-line quoted values are all recorded.
     */
    function buildSearchEntries(text) {
        var lines = text.split('\n');
        var entries = [];
        var section = '';
        var currentKey = '';
        var multilineQuote = '';
        var continuation = false;

        for (var i = 0; i < lines.length; i++) {
            var raw = lines[i];
            var trimmed = raw.trim();
            if (trimmed === '') {
                continuation = false;
                continue;
            }

            if (multilineQuote) {
                if (currentKey) {
                    entries.push({
                        kind: 'value',
                        section: section,
                        key: currentKey,
                        value: trimmed,
                        line: i
                    });
                }
                if (trimmed.lastIndexOf(multilineQuote) !== -1) {
                    multilineQuote = '';
                }
                continue;
            }

            if (continuation) {
                if (currentKey) {
                    entries.push({
                        kind: 'value',
                        section: section,
                        key: currentKey,
                        value: trimmed,
                        line: i
                    });
                }
                continuation = trimmed.charAt(trimmed.length - 1) === '\\';
                continue;
            }

            if (trimmed.charAt(0) === '#' || trimmed.charAt(0) === ';') {
                continue;
            }

            if (trimmed.charAt(0) === '[') {
                var close = trimmed.lastIndexOf(']');
                if (close > 0) {
                    section = trimmed.slice(1, close);
                    currentKey = '';
                    continuation = false;
                    entries.push({
                        kind: 'section',
                        section: section,
                        key: '',
                        value: '',
                        line: i
                    });
                    continue;
                }
            }

            var delimiter = findPropertyDelimiter(trimmed);
            if (delimiter !== -1) {
                var key = trimmed.slice(0, delimiter).trim();
                var value = trimmed.slice(delimiter + 1).trim();
                if (key) {
                    currentKey = key;
                    continuation = value.charAt(value.length - 1) === '\\';
                    entries.push({
                        kind: 'key',
                        section: section,
                        key: key,
                        value: value,
                        line: i
                    });
                    if (startsMultilineValue(value)) {
                        multilineQuote = value.slice(0, 3) === '"""' ? '"""' : '"';
                        continuation = false;
                    }
                    continue;
                }
            }

            if (currentKey) {
                entries.push({
                    kind: 'value',
                    section: section,
                    key: currentKey,
                    value: trimmed,
                    line: i
                });
            }
        }

        return entries;
    }

    function getSearchEntries(file) {
        var cached = searchIndex.get(file.id);
        if (cached && cached.text === file.text) {
            return cached.entries;
        }
        var entries = buildSearchEntries(file.text);
        searchIndex.set(file.id, { text: file.text, entries: entries });
        return entries;
    }

    function containsQuery(text, needle, needleLower, caseSensitive) {
        if (caseSensitive) {
            return text.indexOf(needle) !== -1;
        }
        return text.toLowerCase().indexOf(needleLower) !== -1;
    }

    function cleanSearchValue(value) {
        if (value.length >= 6 && value.slice(0, 3) === '"""' && value.slice(-3) === '"""') {
            return value.slice(3, -3);
        }
        if (value.length >= 2) {
            var first = value.charAt(0);
            var last = value.charAt(value.length - 1);
            if ((first === '`' && last === '`') ||
                (first === '"' && last === '"') ||
                (first === "'" && last === "'")) {
                return value.slice(1, -1);
            }
        }
        return value;
    }

    function highlightSearchHtml(text, query, caseSensitive) {
        if (!text) {
            return '';
        }
        if (!query) {
            return escapeHtml(text);
        }

        var haystack = caseSensitive ? text : text.toLowerCase();
        var needle = caseSensitive ? query : query.toLowerCase();
        if (!needle) {
            return escapeHtml(text);
        }

        var html = '';
        var position = 0;

        while (position <= text.length) {
            var index = haystack.indexOf(needle, position);
            if (index === -1) {
                break;
            }
            html += escapeHtml(text.slice(position, index));
            html += '<mark>' + escapeHtml(text.slice(index, index + needle.length)) + '</mark>';
            position = index + needle.length;
        }

        html += escapeHtml(text.slice(position));
        return html;
    }

    function searchValueSnippet(value, query, caseSensitive) {
        var limit = 90;
        if (value.length <= limit) {
            return value;
        }

        var haystack = caseSensitive ? value : value.toLowerCase();
        var needle = caseSensitive ? query : query.toLowerCase();
        var index = needle ? haystack.indexOf(needle) : -1;
        var start = index === -1 ? 0 : Math.max(0, index - 36);
        var end = Math.min(value.length, start + limit);

        return (start > 0 ? '\u2026' : '') +
            value.slice(start, end) +
            (end < value.length ? '\u2026' : '');
    }

    function renderSearchHit(file, hit, query, caseSensitive) {
        var entry = hit.entry;
        var attributes = 'type="button" class="search-hit' +
            (entry.kind === 'section' ? ' is-section' : '') + '"' +
            ' data-file="' + escapeAttr(file.id) + '"' +
            ' data-line="' + entry.line + '"';

        if (entry.kind === 'section') {
            return '<button ' + attributes + ' title="[' + escapeAttr(entry.section) + ']">' +
                '<span class="hit-key">[' + highlightSearchHtml(entry.section, query, caseSensitive) + ']</span>' +
                '</button>';
        }

        var section = entry.section
            ? '<span class="hit-section">[' + highlightSearchHtml(entry.section, query, caseSensitive) + ']</span>'
            : '';
        var key = '<span class="hit-key">' + highlightSearchHtml(entry.key, query, caseSensitive) + '</span>';
        var displayValue = cleanSearchValue(entry.value);
        var value = '';

        if (displayValue) {
            var snippet = searchValueSnippet(displayValue, query, caseSensitive);
            value = '<span class="hit-value">' + highlightSearchHtml(snippet, query, caseSensitive) + '</span>';
        }

        var title = entry.key + (displayValue ? ' = ' + displayValue : '');
        return '<button ' + attributes + ' title="' + escapeAttr(title) + '">' +
            section + key + value +
            '</button>';
    }

    function runPropertySearch() {
        if (!el.propertySearch) {
            return;
        }

        var query = el.propertySearch.value.trim();
        var scope = el.propertySearchScope.value;
        var caseSensitive = el.propertySearchCase.checked;
        var needle = query;
        var needleLower = query.toLowerCase();
        var signature = scope + '|' + (caseSensitive ? '1' : '0') + '|' + query;
        var preserveScroll = signature === lastSearchSignature;
        var previousScroll = preserveScroll ? el.propertySearchResults.scrollTop : 0;
        lastSearchSignature = signature;

        if (query === '') {
            el.searchCount.textContent = '0';
            el.searchCount.classList.remove('has-results');
            el.propertySearchSummary.textContent = state.files.length
                ? 'Search keys, values and sections across ' + state.files.length +
                    ' file' + (state.files.length === 1 ? '' : 's') + '.'
                : 'Import or add files to search.';
            el.propertySearchResults.innerHTML = '<div class="search-empty"><i class="bi bi-search d-block fs-5 mb-2"></i>Type to search every file in the project.</div>';
            return;
        }

        var files = state.files.slice().sort(function (a, b) {
            var al = a.path.toLowerCase();
            var bl = b.path.toLowerCase();
            return al < bl ? -1 : al > bl ? 1 : 0;
        });

        var groups = [];
        var total = 0;
        var shown = 0;

        for (var f = 0; f < files.length; f++) {
            var file = files[f];
            var entries = getSearchEntries(file);
            var hits = [];

            for (var e = 0; e < entries.length; e++) {
                var entry = entries[e];
                var sectionMatch = false;
                var keyMatch = false;
                var valueMatch = false;

                if (entry.kind === 'section') {
                    if (scope === 'all') {
                        sectionMatch = containsQuery(entry.section, needle, needleLower, caseSensitive);
                    }
                } else {
                    if (scope !== 'values') {
                        keyMatch = containsQuery(entry.key, needle, needleLower, caseSensitive);
                    }
                    if (scope !== 'keys' && entry.value) {
                        valueMatch = containsQuery(entry.value, needle, needleLower, caseSensitive) ||
                            containsQuery(cleanSearchValue(entry.value), needle, needleLower, caseSensitive);
                    }
                }

                if (!sectionMatch && !keyMatch && !valueMatch) {
                    continue;
                }

                total++;
                if (shown < SEARCH_RESULT_LIMIT) {
                    hits.push({
                        entry: entry,
                        sectionMatch: sectionMatch,
                        keyMatch: keyMatch,
                        valueMatch: valueMatch
                    });
                    shown++;
                }
            }

            if (hits.length) {
                groups.push({ file: file, hits: hits });
            }
        }

        el.searchCount.textContent = total > 999 ? '999+' : String(total);
        el.searchCount.classList.toggle('has-results', total > 0);

        if (total === 0) {
            el.propertySearchSummary.textContent = '0 matches';
            el.propertySearchResults.innerHTML = '<div class="search-empty"><i class="bi bi-search d-block fs-5 mb-2"></i>No properties match \u201c' +
                escapeHtml(query) + '\u201d.</div>';
            return;
        }

        var summary = total + ' match' + (total === 1 ? '' : 'es') +
            ' in ' + groups.length + ' file' + (groups.length === 1 ? '' : 's');
        if (total > shown) {
            summary += ' \u00b7 showing first ' + shown;
        }
        el.propertySearchSummary.textContent = summary;

        var html = '';
        for (var g = 0; g < groups.length; g++) {
            var group = groups[g];
            html += '<div class="search-file">' +
                '<div class="search-file-head">' +
                '<span class="search-file-path" title="' + escapeAttr(group.file.path) + '">' + escapeHtml(group.file.path) + '</span>' +
                '<span class="search-file-count">' + group.hits.length + '</span>' +
                '</div>';

            for (var h = 0; h < group.hits.length; h++) {
                html += renderSearchHit(group.file, group.hits[h], needle, caseSensitive);
            }
            html += '</div>';
        }

        el.propertySearchResults.innerHTML = html;
        el.propertySearchResults.scrollTop = previousScroll;
    }

    function schedulePropertySearch() {
        clearTimeout(searchTimer);
        searchTimer = setTimeout(runPropertySearch, 220);
    }

    function openPropertySearch() {
        if (el.inspector) {
            el.inspector.classList.add('open');
        }
        if (global.bootstrap && global.bootstrap.Tab) {
            global.bootstrap.Tab.getOrCreateInstance(el.searchTab).show();
        }
        runPropertySearch();
        setTimeout(function () {
            el.propertySearch.focus();
            el.propertySearch.select();
        }, 80);
    }

    function updateInspector() {
        el.inspectorMode.textContent = state.exportMode === 'fragments' ? 'Changes only' : 'Full container';
        el.inspectorFile.textContent = state.exportMode === 'fragments' ? 'config/changes.ini' : state.coalescedName;
        el.inspectorFile.title = el.inspectorFile.textContent;
        el.inspectorPrefix.textContent = state.exportMode === 'fragments'
            ? 'not used'
            : (state.prefix || '(empty)');
        el.inspectorPackSize.textContent = state.lastPackSize ? formatBytes(state.lastPackSize) : '\u2014';
    }

    function setStatus(message, kind) {
        el.statusMessage.textContent = message || '';
        el.statusMessage.classList.toggle('is-error', kind === 'error');
        el.statusMessage.classList.toggle('is-ok', kind === 'ok');
    }

    /* ------------------------------------------------------------------ */
    /* Selection and editing                                              */
    /* ------------------------------------------------------------------ */

    function selectFile(id, options) {
        var file = fileById(id);
        if (!file) {
            return;
        }
        state.selectedId = id;
        if (state.openIds.indexOf(id) === -1) {
            state.openIds.push(id);
        }

        renderFileList();
        renderTabs();
        renderEditor();
        renderOutline();
        renderProblems();

        if (!options || options.focus !== false) {
            if (codeMirror) {
                codeMirror.focus();
            }
        }
        scheduleSaveSoon();
    }

    function closeTab(id) {
        var index = state.openIds.indexOf(id);
        if (index === -1) {
            return;
        }
        state.openIds.splice(index, 1);

        if (state.selectedId === id) {
            var nextId = state.openIds[index] || state.openIds[index - 1] || null;
            if (nextId) {
                state.selectedId = nextId;
            } else {
                state.selectedId = state.files.length ? state.files[0].id : null;
                if (state.selectedId && state.openIds.indexOf(state.selectedId) === -1) {
                    state.openIds.push(state.selectedId);
                }
            }
        }

        renderFileList();
        renderTabs();
        renderEditor();
        renderOutline();
        renderProblems();
        scheduleSaveSoon();
    }

    function editCurrentFile(value) {
        var file = currentFile();
        if (!file) {
            return;
        }
        file.text = value;
        file.dirty = true;

        var cached = state.fileInfo.get(file.id);
        if (cached) {
            cached.parsed = null;
        }

        updateCursor();
        updateEditorStats();
        setStatus('Editing\u2026', '');
        scheduleValidation();
        markChanged();
    }

    function markChanged() {
        state.revision++;
        renderProjectCard();
        scheduleSave();
        if (el.propertySearch && el.propertySearch.value.trim()) {
            schedulePropertySearch();
        }
    }

    function scheduleSaveSoon() {
        if (state.revision !== state.savedRevision) {
            scheduleSave();
        }
    }

    /* ------------------------------------------------------------------ */
    /* Persistence                                                        */
    /* ------------------------------------------------------------------ */

    function setSaveState(kind, text) {
        el.saveState.dataset.state = kind;
        el.saveText.textContent = text;
    }

    function updateSaveState() {
        if (state.revision === state.savedRevision) {
            setSaveState(state.savedRevision > 0 ? 'saved' : 'ready', state.savedRevision > 0 ? 'Saved' : 'Ready');
        } else {
            setSaveState('unsaved', 'Unsaved');
        }
    }

    function snapshot() {
        var file = currentFile();
        var openPaths = [];
        for (var i = 0; i < state.openIds.length; i++) {
            var item = fileById(state.openIds[i]);
            if (item) {
                openPaths.push(item.path);
            }
        }

        return {
            v: 1,
            m: state.meta,
            p: state.prefix,
            c: state.coalescedName,
            e: state.exportMode,
            t: state.tocOriginal || null,
            s: file ? file.path : null,
            o: openPaths,
            f: state.files.map(function (entry) {
                return [entry.path, entry.text, entry.original, entry.originalPath];
            })
        };
    }

    function scheduleSave() {
        clearTimeout(saveTimer);
        setSaveState('unsaved', 'Unsaved');
        saveTimer = setTimeout(function () {
            saveNow();
        }, 650);
    }

    async function saveNow() {
        clearTimeout(saveTimer);

        if (saveInFlight) {
            saveQueued = true;
            return;
        }

        saveInFlight = true;
        var revisionAtStart = state.revision;
        setSaveState('saving', 'Saving\u2026');

        try {
            var info = await App.store.save(snapshot());
            state.savedRevision = revisionAtStart;
            lastStorageInfo = info;
            lastSaveError = null;
            renderStorage(info);

            if (state.revision === revisionAtStart) {
                setSaveState('saved', 'Saved');
            } else {
                setSaveState('unsaved', 'Unsaved');
            }
        } catch (error) {
            setSaveState('error', 'Not saved');
            var message = error.message || 'Could not save the project.';
            if (message !== lastSaveError) {
                lastSaveError = message;
                toast(message, 'error', 10000);
            }
        } finally {
            saveInFlight = false;
            if (saveQueued) {
                saveQueued = false;
                saveNow();
            }
        }
    }

    function applySnapshot(snapshot) {
        if (!snapshot || typeof snapshot !== 'object') {
            return;
        }

        pendingValidation.clear();
        clearTimeout(validateTimer);
        searchIndex.clear();
        lastSearchSignature = '';
        changesCache = null;
        state.files = [];
        state.openIds = [];
        state.fileInfo.clear();

        var files = Array.isArray(snapshot.f) ? snapshot.f : [];
        for (var i = 0; i < files.length; i++) {
            var entry = files[i];
            if (!Array.isArray(entry) || entry.length < 2) {
                continue;
            }
            var path = normalizePath(entry[0]);
            if (!path || !INI_EXTENSION.test(path)) {
                continue;
            }
            if (findFileByPath(path)) {
                continue;
            }
            var loadedText = normalizeText(entry[1]);
            var loadedOriginal = typeof entry[2] === 'string' ? normalizeText(entry[2]) : null;
            var loadedOriginalPath = typeof entry[3] === 'string'
                ? (normalizePath(entry[3]) || path)
                : path;
            state.files.push({
                id: 'f' + (nextFileId++),
                path: path,
                originalPath: loadedOriginalPath,
                text: loadedText,
                original: loadedOriginal,
                dirty: loadedText !== loadedOriginal
            });
        }

        var meta = snapshot.m || {};
        state.meta = {
            name: String(meta.name || ''),
            version: String(meta.version || '1.0'),
            author: String(meta.author || ''),
            description: String(meta.description || ''),
            game: sanitizeGame(meta.game),
            side: sanitizeSide(meta.side),
            requires: String(meta.requires || ''),
            api: meta.api == null ? '' : String(meta.api)
        };
        state.prefix = typeof snapshot.p === 'string' ? snapshot.p : '..\\';
        state.coalescedName = typeof snapshot.c === 'string' && snapshot.c ? snapshot.c : 'Coalesced_INT.bin';
        state.tocOriginal = typeof snapshot.t === 'string' && snapshot.t ? snapshot.t : null;
        state.exportMode = 'fragments';

        var selected = null;
        if (snapshot.s) {
            selected = findFileByPath(normalizePath(snapshot.s) || '');
        }

        var opened = Array.isArray(snapshot.o) ? snapshot.o : [];
        for (var j = 0; j < opened.length; j++) {
            var openPath = normalizePath(opened[j]);
            var openFile = openPath ? findFileByPath(openPath) : null;
            if (openFile && state.openIds.indexOf(openFile.id) === -1) {
                state.openIds.push(openFile.id);
            }
        }

        state.selectedId = selected ? selected.id : (state.files[0] ? state.files[0].id : null);
        if (state.selectedId && state.openIds.indexOf(state.selectedId) === -1) {
            state.openIds.push(state.selectedId);
        }

        state.revision = 1;
        state.savedRevision = 1;
    }

    async function loadProject() {
        try {
            var snapshot = await App.store.load();
            if (snapshot) {
                applySnapshot(snapshot);
                lastStorageInfo = null;
            }
        } catch (error) {
            toast(error.message || 'Could not load the saved project.', 'error', 8000);
        }
    }

    function startNewProject() {
        if (state.files.length > 0 &&
            !global.confirm('Clear this project and start empty? The saved project in this browser will be deleted.')) {
            return;
        }

        state.files = [];
        state.selectedId = null;
        state.openIds = [];
        pendingValidation.clear();
        clearTimeout(validateTimer);
        state.meta = defaultMeta();
        state.prefix = '..\\';
        state.coalescedName = 'Coalesced_INT.bin';
        state.exportMode = 'fragments';
        state.tocOriginal = null;
        state.search = '';
        state.fileInfo.clear();
        searchIndex.clear();
        lastSearchSignature = '';
        changesCache = null;
        state.lastPackSize = 0;
        state.revision++;
        renderedFileId = null;
        el.fileSearch.value = '';
        if (el.propertySearch) {
            el.propertySearch.value = '';
        }
        App.store.clear();
        renderAll();
        runPropertySearch();
        renderStorage();
        saveNow();
        toast('Started a new project.', 'info');
    }

    /* ------------------------------------------------------------------ */
    /* Files                                                              */
    /* ------------------------------------------------------------------ */

    function addFile(path, text, options) {
        var clean = normalizePath(path);
        if (!clean) {
            throw new Error('The path is not valid.');
        }
        if (!INI_EXTENSION.test(clean)) {
            throw new Error('The path must end in .ini or .int.');
        }
        if (findFileByPath(clean)) {
            throw new Error('A file with that path already exists.');
        }

        var file = {
            id: 'f' + (nextFileId++),
            path: clean,
            originalPath: (options && options.originalPath)
                ? (normalizePath(options.originalPath) || clean)
                : clean,
            text: normalizeText(text),
            original: (options && Object.prototype.hasOwnProperty.call(options, 'original'))
                ? (options.original === null ? null : normalizeText(options.original))
                : normalizeText(text)
        };
        file.dirty = file.text !== file.original;
        changesCache = null;
        state.files.push(file);

        if (!options || options.select !== false) {
            state.selectedId = file.id;
            if (state.openIds.indexOf(file.id) === -1) {
                state.openIds.push(file.id);
            }
        }

        state.fileInfo.set(file.id, validateText(file.text, file.id === state.selectedId));
        return file;
    }

    function replaceOrAddFile(path, text, original) {
        var clean = normalizePath(path);
        if (!clean || !INI_EXTENSION.test(clean)) {
            return null;
        }
        var hasOriginal = arguments.length >= 3;
        var normalized = normalizeText(text);
        var existing = findFileByPath(clean);
        if (existing) {
            existing.text = normalized;
            if (hasOriginal) {
                existing.original = original === null ? null : normalizeText(original);
                existing.originalPath = clean;
            }
            existing.dirty = existing.text !== existing.original;
            changesCache = null;
            state.fileInfo.set(existing.id, validateText(existing.text, existing.id === state.selectedId));
            return existing;
        }
        return addFile(clean, normalized, {
            select: false,
            original: hasOriginal ? original : normalized,
            originalPath: clean
        });
    }

    function openAddFileModal() {
        el.addFileForm.reset();
        el.newFilePath.value = 'GearGame/Config/NewFile.ini';
        el.newFileTemplate.value = 'section';
        clearInvalid(el.newFilePath, el.newFilePathError);
        bootstrapModal('addFileModal').show();
    }

    function handleAddFile(event) {
        event.preventDefault();
        var path = el.newFilePath.value;
        var template = el.newFileTemplate.value;
        var text = '';

        if (template === 'section') {
            text = '[Section]\nKey = value\n';
        } else if (template === 'sample') {
            text = '[SystemSettings]\nExample = true\nAnotherKey = 1\n';
        }

        try {
            var clean = normalizePath(path);
            if (!clean || !INI_EXTENSION.test(clean)) {
                throw new Error('Enter a path ending in .ini or .int.');
            }
            if (findFileByPath(clean)) {
                throw new Error('A file with that path already exists.');
            }
            var file = addFile(clean, text, { original: '' });
            state.revision++;
            changesCache = null;
            bootstrapModal('addFileModal').hide();
            renderAll();
            scheduleSave();
            toast('Created ' + file.path, 'success');
        } catch (error) {
            markInvalid(el.newFilePath, el.newFilePathError, error.message);
        }
    }

    function handleRenameFile(event) {
        event.preventDefault();
        var file = currentFile();
        if (!file) {
            return;
        }
        var clean = normalizePath(el.renameFilePath.value);
        var existing = clean ? findFileByPath(clean) : null;

        if (!clean || !INI_EXTENSION.test(clean) || (existing && existing.id !== file.id)) {
            markInvalid(el.renameFilePath, el.renameFilePathError, 'Enter a unique path ending in .ini or .int.');
            return;
        }

        file.path = clean;
        bootstrapModal('renameModal').hide();
        state.revision++;
        renderAll();
        scheduleSave();
        toast('Renamed to ' + clean, 'success');
    }

    function openRenameModal() {
        var file = currentFile();
        if (!file) {
            return;
        }
        el.renameFilePath.value = file.path;
        clearInvalid(el.renameFilePath, el.renameFilePathError);
        bootstrapModal('renameModal').show();
        setTimeout(function () {
            el.renameFilePath.focus();
            el.renameFilePath.select();
        }, 200);
    }

    function deleteCurrentFile() {
        var file = currentFile();
        if (!file) {
            return;
        }
        var message = 'Delete "' + file.path + '" from this project?';
        if (file.original !== null) {
            message += '\n\nThis does not remove the file from the game; it only leaves it out of this project.';
        }
        message += '\n\nThis cannot be undone.';
        if (!global.confirm(message)) {
            return;
        }

        var index = state.files.indexOf(file);
        state.files.splice(index, 1);
        state.fileInfo.delete(file.id);
        searchIndex.delete(file.id);
        changesCache = null;
        state.openIds = state.openIds.filter(function (id) { return id !== file.id; });
        state.selectedId = state.openIds[0] || (state.files[0] ? state.files[0].id : null);
        if (state.selectedId && state.openIds.indexOf(state.selectedId) === -1) {
            state.openIds.push(state.selectedId);
        }
        renderedFileId = null;
        state.revision++;
        renderAll();
        renderStorage();
        scheduleSave();
        toast('Deleted ' + file.path, 'info');
    }

    /* ------------------------------------------------------------------ */
    /* Imports                                                            */
    /* ------------------------------------------------------------------ */

    function cleanImportedPath(value) {
        var path = String(value || '').replace(/\\/g, '/').replace(/^\/+/, '');
        var parts = path.split('/').filter(Boolean);
        var gameIndex = -1;
        for (var i = 0; i < parts.length; i++) {
            if (parts[i].toLowerCase() === 'geargame') {
                gameIndex = i;
                break;
            }
        }
        if (gameIndex > 0) {
            parts = parts.slice(gameIndex);
        }

        var clean = normalizePath(parts.join('/'));
        return clean || null;
    }

    function commitImport(entries, sourceLabel, options) {
        var incoming = [];
        var collisions = [];

        for (var i = 0; i < entries.length; i++) {
            var entry = entries[i];
            var path = cleanImportedPath(entry.path);
            if (!path || !INI_EXTENSION.test(path)) {
                continue;
            }
            if (findFileByPath(path)) {
                collisions.push(path);
            }
            incoming.push({ path: path, text: normalizeText(entry.text) });
        }

        if (incoming.length === 0) {
            toast('No .ini or .int files were found in ' + sourceLabel + '.', 'warning');
            return 0;
        }

        var countBefore = state.files.length;
        if (collisions.length > 0 && !(options && options.silent)) {
            var proceed = global.confirm(
                incoming.length + ' file' + (incoming.length === 1 ? '' : 's') + ' will be imported. ' +
                collisions.length + ' path' + (collisions.length === 1 ? '' : 's') + ' already exist and will be replaced.\n\nContinue?'
            );
            if (!proceed) {
                return 0;
            }
        }

        var first = null;
        for (var j = 0; j < incoming.length; j++) {
            var added = replaceOrAddFile(incoming[j].path, incoming[j].text, incoming[j].text);
            if (added && !first) {
                first = added;
            }
        }

        if (first) {
            state.selectedId = first.id;
            if (state.openIds.indexOf(first.id) === -1) {
                state.openIds.push(first.id);
            }
        }

        state.revision++;
        renderedFileId = null;
        validateAllFiles();
        renderAll();
        renderStorage();
        scheduleSave();

        var imported = state.files.length - countBefore;
        if (imported < 0) {
            imported = incoming.length;
        }
        toast('Imported ' + incoming.length + ' file' + (incoming.length === 1 ? '' : 's') + ' from ' + sourceLabel + '.', 'success');
        return incoming.length;
    }

    async function importBinBuffer(buffer, sourceName) {
        var unpacked;
        try {
            unpacked = Coalesced.gow2.unpack(new Uint8Array(buffer));
        } catch (error) {
            throw new Error(sourceName + ': ' + (error.message || 'not a valid Coalesced container.'));
        }

        if (!unpacked.files || unpacked.files.length === 0) {
            throw new Error(sourceName + ' contains no INI files.');
        }

        var entries = unpacked.files.map(function (file) {
            return { path: file.path, text: file.ini };
        });

        if (state.files.length > 0) {
            var proceed = global.confirm(
                'Import ' + entries.length + ' file' + (entries.length === 1 ? '' : 's') + ' from ' + sourceName + '?\n\n' +
                'Files with the same path will be replaced. To update the baseline without losing edits, ' +
                'use Import > Set original baseline instead.'
            );
            if (!proceed) {
                return 0;
            }
        }

        var count = commitImport(entries, sourceName, { silent: true });
        if (count > 0) {
            state.prefix = typeof unpacked.prefix === 'string' ? unpacked.prefix : state.prefix;
            state.coalescedName = baseName(sourceName).toLowerCase().endsWith('.bin')
                ? baseName(sourceName)
                : state.coalescedName;
            state.lastPackSize = state.exportMode === 'coalesced' ? buffer.byteLength : 0;
            updateInspector();
            renderAll();
            scheduleSave();
        }
        return count;
    }

    async function importBinFiles(files) {
        for (var i = 0; i < files.length; i++) {
            var file = files[i];
            try {
                var buffer = await file.arrayBuffer();
                await importBinBuffer(buffer, file.name);
            } catch (error) {
                toast(error.message || ('Could not read ' + file.name + '.'), 'error', 8000);
            }
        }
    }

    async function importBaselineBuffer(buffer, sourceName) {
        var unpacked;
        try {
            unpacked = Coalesced.gow2.unpack(new Uint8Array(buffer));
        } catch (error) {
            throw new Error(sourceName + ': ' + (error.message || 'not a valid Coalesced container.'));
        }

        if (!unpacked.files || unpacked.files.length === 0) {
            throw new Error(sourceName + ' contains no INI files.');
        }

        var added = 0;
        var updated = 0;

        for (var i = 0; i < unpacked.files.length; i++) {
            var entry = unpacked.files[i];
            var path = normalizePath(entry.path);
            if (!path || !INI_EXTENSION.test(path)) {
                continue;
            }
            var existing = findFileByPath(path) || findFileByOriginalPath(path);
            if (existing) {
                existing.original = normalizeText(entry.ini);
                existing.originalPath = path;
                existing.dirty = existing.text !== existing.original;
                updated++;
            } else {
                addFile(path, entry.ini, { original: entry.ini, originalPath: path, select: false });
                added++;
            }
        }

        state.prefix = typeof unpacked.prefix === 'string' ? unpacked.prefix : state.prefix;
        state.coalescedName = baseName(sourceName).toLowerCase().endsWith('.bin')
            ? baseName(sourceName)
            : state.coalescedName;
        state.lastPackSize = state.exportMode === 'coalesced' ? buffer.byteLength : 0;
        state.revision++;
        changesCache = null;
        renderedFileId = null;
        searchIndex.clear();
        lastSearchSignature = '';
        validateAllFiles();
        renderAll();
        renderStorage();
        scheduleSave();
        updateInspector();

        toast('Baseline set from ' + sourceName + ': ' + updated + ' matched, ' + added + ' added. Existing edits were kept.', 'success', 7000);
    }

    async function importBaselineFiles(files) {
        for (var i = 0; i < files.length; i++) {
            var file = files[i];
            try {
                await importBaselineBuffer(await file.arrayBuffer(), file.name);
            } catch (error) {
                toast(error.message || ('Could not read ' + file.name + '.'), 'error', 8000);
            }
        }
    }

    /*
     * Validate loose TOC text: a table of contents is a list of entries of
     * the form "<size> <uncompressed size> [sector] <path> <md5>".
     */
    function countTocEntries(text) {
        var lines = Coalesced.toc.splitLines(text);
        var entries = 0;
        for (var i = 0; i < lines.length; i++) {
            var tokens = lines[i].replace(/\r?\n$/, '').split(/\s+/).filter(function (token) {
                return token.length > 0;
            });
            if (tokens.length >= 4 && /^[0-9]+$/.test(tokens[0]) &&
                tokens.slice(1, -1).some(function (token) {
                    return token.indexOf('\\') !== -1 || token.indexOf('/') !== -1;
                })) {
                entries++;
            }
        }
        return entries;
    }

    function setTocOriginal(text, sourceName) {
        var entries = countTocEntries(text);
        if (entries === 0) {
            throw new Error(sourceName + ' does not look like an Xbox360TOC.txt (no "size ... path md5" lines).');
        }

        state.tocOriginal = text;
        state.revision++;
        updateExportSummary();
        scheduleSave();

        toast('Original TOC set from ' + sourceName + ' (' + entries + ' entr' +
            (entries === 1 ? 'y' : 'ies') + '). Full container exports will include it updated.', 'success', 7000);
    }

    async function importTocFiles(files) {
        for (var i = 0; i < files.length; i++) {
            var file = files[i];
            try {
                await setTocOriginal(await readTextFile(file), file.name);
            } catch (error) {
                toast(error.message || ('Could not read ' + file.name + '.'), 'error', 8000);
            }
        }
    }

    async function importTextFiles(items) {
        var entries = [];
        var skipped = 0;

        for (var i = 0; i < items.length; i++) {
            var item = items[i];
            var file = item.file;
            var path = item.path || file.webkitRelativePath || file.name;
            if (!INI_EXTENSION.test(path)) {
                skipped++;
                continue;
            }
            try {
                entries.push({ path: path, text: await readTextFile(file) });
            } catch (error) {
                skipped++;
            }
        }

        if (entries.length === 0) {
            toast('Drop or choose .ini or .int files to import.', 'warning');
            return;
        }

        commitImport(entries, 'the selected files', { silent: false });
        if (skipped > 0) {
            toast(skipped + ' file' + (skipped === 1 ? ' was' : 's were') + ' skipped (not .ini/.int).', 'info');
        }
    }

    function readModIniMeta(text) {
        var parsed;
        try {
            parsed = Coalesced.ini.parse(text);
        } catch (error) {
            return null;
        }

        var section = null;
        for (var i = 0; i < parsed.sections.length; i++) {
            if (parsed.sections[i].name.toLowerCase() === 'mod') {
                section = parsed.sections[i];
                break;
            }
        }
        if (!section) {
            return null;
        }

        var values = {};
        for (var k = 0; k < section.keys.length; k++) {
            var key = section.keys[k];
            values[key.name.toLowerCase()] = key.values.length ? key.values[0] : '';
        }

        var meta = {};
        if (values.name) { meta.name = values.name; }
        if (values.version) { meta.version = values.version; }
        if (values.author) { meta.author = values.author; }
        if (values.description) { meta.description = values.description; }
        if (values.game) { meta.game = sanitizeGame(values.game.trim().toLowerCase()); }
        if (values.side) { meta.side = sanitizeSide(values.side.trim().toLowerCase()); }
        if (values.requires) { meta.requires = values.requires; }
        if (values.api) { meta.api = values.api; }
        return meta;
    }

    function applyMetaFromModIni(text) {
        var meta = readModIniMeta(text);
        if (!meta) {
            return false;
        }
        if (meta.name) { state.meta.name = meta.name; }
        if (meta.version) { state.meta.version = meta.version; }
        if (meta.author) { state.meta.author = meta.author; }
        if (meta.description) { state.meta.description = meta.description; }
        if (meta.game) { state.meta.game = meta.game; }
        if (meta.side) { state.meta.side = meta.side; }
        if (meta.requires) { state.meta.requires = meta.requires; }
        if (meta.api) { state.meta.api = meta.api; }
        renderProjectCard();
        updateInspector();
        return true;
    }

    async function importZipFile(file) {
        var entries;
        try {
            entries = await App.zip.read(new Uint8Array(await file.arrayBuffer()));
        } catch (error) {
            throw new Error(file.name + ': ' + (error.message || 'could not be read as a zip.'));
        }

        var bins = entries.filter(function (entry) {
            return /(^|\/)Coalesced_[^/]*\.bin$/i.test(entry.name);
        });
        var bin = null;
        for (var b = 0; b < bins.length; b++) {
            if (/_INT\.bin$/i.test(bins[b].name)) {
                bin = bins[b];
                break;
            }
        }
        if (!bin && bins.length) {
            bin = bins[0];
        }

        var modIni = null;
        for (var m = 0; m < entries.length; m++) {
            if (/(^|\/)mod\.ini$/i.test(entries[m].name) && entries[m].name.split('/').length <= 2) {
                modIni = entries[m];
                break;
            }
        }

        // A mod zip that replaces a container may carry its game's table of
        // contents; keep it as the original so exports can update it.
        var tocEntry = null;
        for (var t = 0; t < entries.length; t++) {
            var entryName = entries[t].name;
            if (/(^|\/)[^/]*toc[^/]*\.txt$/i.test(entryName) &&
                (!tocEntry || entryName.split('/').length < tocEntry.name.split('/').length)) {
                tocEntry = entries[t];
            }
        }

        var imported = 0;

        if (bin) {
            imported = await importBinBuffer(bin.data.buffer.slice(bin.data.byteOffset, bin.data.byteOffset + bin.data.byteLength), baseName(bin.name));
            state.coalescedName = baseName(bin.name);
            if (bins.length > 1) {
                toast('The zip has ' + bins.length + ' Coalesced bins; imported ' + baseName(bin.name) + '.', 'info', 6000);
            }
        } else {
            var iniEntries = entries.filter(function (entry) {
                return INI_EXTENSION.test(entry.name) &&
                    !/(^|\/)mod\.ini$/i.test(entry.name) &&
                    !/(^|\/)config\//i.test(entry.name);
            });
            if (iniEntries.length) {
                var items = iniEntries.map(function (entry) {
                    return { path: entry.name, text: normalizeText(decodeTextBytes(entry.data)) };
                });
                imported = commitImport(items, file.name, { silent: false });
            }
        }

        if (modIni) {
            applyMetaFromModIni(decodeTextBytes(modIni.data));
        }

        if (tocEntry) {
            try {
                setTocOriginal(decodeTextBytes(tocEntry.data), baseName(tocEntry.name));
            } catch (error) {
                toast(error.message, 'warning', 6000);
            }
        }

        if (imported === 0 && !modIni) {
            throw new Error('No Coalesced .bin, .ini/.int files, or mod.ini were found in ' + file.name + '.');
        }
        if (!bin && !imported) {
            toast('This zip looks like a config-fragment mod. Import its .ini/.int files or the packed .bin instead.', 'warning', 8000);
        }

        renderAll();
        renderStorage();
        scheduleSave();
    }

    /* ------------------------------------------------------------------ */
    /* Settings and export                                                */
    /* ------------------------------------------------------------------ */

    function bootstrapModal(id) {
        return global.bootstrap.Modal.getOrCreateInstance(byId(id));
    }

    function clearInvalid(input, feedback) {
        input.classList.remove('is-invalid');
        if (feedback) {
            feedback.style.display = 'none';
        }
    }

    function markInvalid(input, feedback, message) {
        input.classList.add('is-invalid');
        if (feedback) {
            if (message) {
                feedback.textContent = message;
            }
            feedback.style.display = 'block';
        }
        input.focus();
    }

    function syncPrefixPreset() {
        var value = el.outputPrefix.value;
        var preset = el.prefixPreset;
        var found = false;
        for (var i = 0; i < preset.options.length; i++) {
            if (preset.options[i].value === value) {
                preset.value = value;
                found = true;
                break;
            }
        }
        if (!found) {
            preset.value = 'custom';
        }
    }

    function syncExportModeUI() {
        var fragments = el.modeFragments.checked;
        el.outputName.disabled = fragments;
        el.outputPrefix.disabled = fragments;
        el.prefixPreset.disabled = fragments;
        el.coalescedNameGroup.classList.toggle('d-none', fragments);
        el.prefixGroup.classList.toggle('d-none', fragments);
    }

    function openSettingsModal() {
        validateAllFiles();

        el.metaName.value = state.meta.name;
        el.metaVersion.value = state.meta.version;
        el.metaAuthor.value = state.meta.author;
        el.metaDescription.value = state.meta.description;
        el.metaGame.value = state.meta.game;
        el.metaSide.value = state.meta.side;
        el.metaRequires.value = state.meta.requires;
        el.metaApi.value = state.meta.api;
        el.outputName.value = state.coalescedName;
        el.outputPrefix.value = state.prefix;
        el.prefixPreset.value = state.prefix;
        syncPrefixPreset();
        (state.exportMode === 'fragments' ? el.modeFragments : el.modeCoalesced).checked = true;
        syncExportModeUI();

        clearInvalid(el.metaName);
        clearInvalid(el.outputName);
        clearInvalid(el.outputPrefix);
        updateExportSummary();
        bootstrapModal('settingsModal').show();
    }

    function readSettingsForm() {
        state.meta.name = el.metaName.value.trim();
        state.meta.version = el.metaVersion.value.trim() || '1.0';
        state.meta.author = el.metaAuthor.value.trim();
        state.meta.description = el.metaDescription.value.trim();
        state.meta.game = sanitizeGame(el.metaGame.value);
        state.meta.side = sanitizeSide(el.metaSide.value);
        state.meta.requires = el.metaRequires.value.trim();
        state.meta.api = el.metaApi.value.trim();

        state.exportMode = el.modeFragments.checked ? 'fragments' : 'coalesced';
        state.prefix = el.outputPrefix.value.replace(/\//g, '\\');
        var outputName = el.outputName.value.trim();
        state.coalescedName = outputName || 'Coalesced_INT.bin';

        updateInspector();
        renderProjectCard();
    }

    function validateSettings(requireName) {
        var valid = true;

        if (requireName && !el.metaName.value.trim()) {
            markInvalid(el.metaName, null, 'Give the mod a name.');
            valid = false;
        } else {
            clearInvalid(el.metaName);
        }

        var prefix = el.outputPrefix.value.replace(/\//g, '\\');
        if (state.exportMode !== 'fragments') {
            if (prefix !== '' && !/^(\.\.\\)+$/.test(prefix)) {
                markInvalid(el.outputPrefix, null, 'Use a prefix such as ..\\ or ..\\..\\');
                valid = false;
            } else {
                clearInvalid(el.outputPrefix);
            }

            var outputName = el.outputName.value.trim();
            if (!outputName || /[\\/]/.test(outputName)) {
                markInvalid(el.outputName, null, 'Use a plain file name, such as Coalesced_INT.bin.');
                valid = false;
            } else if (!/\.bin$/i.test(outputName)) {
                markInvalid(el.outputName, null, 'The container name must end in .bin.');
                valid = false;
            } else {
                clearInvalid(el.outputName);
            }
        } else {
            clearInvalid(el.outputPrefix);
            clearInvalid(el.outputName);
        }

        return valid;
    }

    function hasKnownBaseline(file) {
        return typeof file.original === 'string' && file.original !== '';
    }

    function fragmentHeader(file) {
        if (hasKnownBaseline(file)) {
            var target = (typeof file.originalPath === 'string' && file.originalPath)
                ? file.originalPath
                : file.path;
            return target.replace(/\//g, '\\');
        }
        return baseName(file.path);
    }

    function countFileChanges() {
        var changed = 0;
        var unknown = 0;
        for (var i = 0; i < state.files.length; i++) {
            if (state.files[i].original === null) {
                unknown++;
            } else if (state.files[i].dirty) {
                changed++;
            }
        }
        return { changed: changed, unknown: unknown };
    }

    /*
     * Build the COGBox config fragment that contains only the semantic
     * differences from each file's original baseline.
     */
    function buildChangesExport() {
        if (changesCache && changesCache.revision === state.revision) {
            return changesCache.result;
        }

        var files = state.files.slice().sort(function (a, b) {
            var al = a.path.toLowerCase();
            var bl = b.path.toLowerCase();
            return al < bl ? -1 : al > bl ? 1 : 0;
        });

        var blocks = [];
        var problems = [];
        var changedFiles = 0;
        var unchangedFiles = 0;
        var newFiles = 0;
        var unknownBaseline = 0;
        var removedSections = [];
        var headers = new Map();
        var baselineBasenames = new Map();

        for (var b = 0; b < files.length; b++) {
            if (hasKnownBaseline(files[b])) {
                baselineBasenames.set(baseName(files[b].path).toLowerCase(), files[b].path);
            }
        }

        for (var i = 0; i < files.length; i++) {
            var file = files[i];
            var unknown = file.original === null;
            var original = unknown ? '' : file.original;

            if (unknown) {
                unknownBaseline++;
            }
            if (!unknown && file.original === '' && file.text !== '') {
                newFiles++;
            }

            var diff;
            try {
                diff = App.diff.ini(original, file.text);
            } catch (error) {
                problems.push({ file: file.path, message: error.message || String(error) });
                changedFiles++;
                continue;
            }

            if (diff.problems.length > 0) {
                for (var p = 0; p < diff.problems.length; p++) {
                    var detail = diff.problems[p];
                    var where = detail.section ? '[' + detail.section + ']' : '';
                    if (detail.key) {
                        where += (where ? ' ' : '') + detail.key;
                    }
                    problems.push({
                        file: file.path,
                        message: detail.message + (where ? ' (' + where + ')' : '')
                    });
                }
                changedFiles++;
                continue;
            }

            if (diff.lines.length === 0) {
                unchangedFiles++;
                continue;
            }

            var header = fragmentHeader(file);
            var headerKey = header.toLowerCase();
            if (/[\r\n]/.test(header)) {
                problems.push({
                    file: file.path,
                    message: 'The fragment file header contains a newline.'
                });
            }
            if (headers.has(headerKey)) {
                problems.push({
                    file: file.path,
                    message: 'Another changed file uses the same fragment header "' + header + '".'
                });
            }
            headers.set(headerKey, file.path);

            if (!hasKnownBaseline(file)) {
                var basename = baseName(file.path);
                var existing = baselineBasenames.get(basename.toLowerCase());
                if (existing) {
                    problems.push({
                        file: file.path,
                        message: 'New file "' + basename + '" has the same basename as the game file "' + existing + '".'
                    });
                }
            }

            for (var r = 0; r < diff.removedSections.length; r++) {
                removedSections.push({
                    file: file.path,
                    name: diff.removedSections[r].name,
                    keyCount: diff.removedSections[r].keyCount
                });
            }

            blocks.push('##### ' + header + '\n' + diff.lines.join('\n'));
            changedFiles++;
        }

        var text = blocks.length
            ? '; Gears of War Mod Maker - changes only\n\n' + blocks.join('\n\n') + '\n'
            : '';
        var lineCount = text ? text.split('\n').length : 0;
        var byteLength = text ? new TextEncoder().encode(text).length : 0;

        if (byteLength > 256 * 1024) {
            problems.push({
                file: '',
                message: 'The changes fragment is larger than COGBox\'s 256 KB limit.'
            });
        }
        if (lineCount > 4000) {
            problems.push({
                file: '',
                message: 'The changes fragment has more than 4,000 lines (COGBox\'s limit).'
            });
        }

        var result = {
            text: text,
            changedFiles: changedFiles,
            unchangedFiles: unchangedFiles,
            newFiles: newFiles,
            unknownBaseline: unknownBaseline,
            removedSections: removedSections,
            problems: problems,
            size: byteLength,
            lineCount: lineCount
        };

        changesCache = { revision: state.revision, result: result };
        return result;
    }

    function updateExportSummary() {
        var parseErrors = 0;
        var defaultWarnings = 0;
        for (var i = 0; i < state.files.length; i++) {
            var info = state.fileInfo.get(state.files[i].id);
            if (info && !info.ok) {
                parseErrors++;
            } else if (info && info.defaultKeys > 0) {
                defaultWarnings++;
            }
        }

        var mode = el.modeFragments.checked ? 'fragments' : 'coalesced';
        var name = el.metaName.value.trim() || 'Untitled mod';
        var version = el.metaVersion.value.trim() || '1.0';
        var folder = safeFilePart(name);
        var archive = folder + '-' + safeFilePart(version) + '.zip';
        var output = mode === 'fragments'
            ? folder + '/config/changes.ini'
            : folder + '/' + COALESCED_DIR + (el.outputName.value.trim() || 'Coalesced_INT.bin');

        var rows = '';
        rows += '<div class="summary-row"><span>Files</span><span>' + state.files.length + '</span></div>';
        rows += '<div class="summary-row"><span>Source size</span><span>' + formatBytes(totalChars()) + '</span></div>';
        rows += '<div class="summary-row"><span>Output</span><span>' + escapeHtml(output) + '</span></div>';
        rows += '<div class="summary-row"><span>Zip name</span><span>' + escapeHtml(archive) + '</span></div>';

        if (mode === 'fragments') {
            var changes = buildChangesExport();

            rows += '<div class="summary-row"><span>Changed files</span><span>' + changes.changedFiles + '</span></div>';
            rows += '<div class="summary-row"><span>Unchanged (omitted)</span><span>' + changes.unchangedFiles + '</span></div>';

            if (changes.newFiles > 0) {
                rows += '<div class="summary-row"><span>New files</span><span>' + changes.newFiles + '</span></div>';
            }
            if (changes.text) {
                rows += '<div class="summary-row"><span>Fragment size</span><span>' +
                    formatBytes(changes.size) + ' \u00b7 ' + changes.lineCount + ' lines</span></div>';
            }

            if (changes.changedFiles === 0 && changes.problems.length === 0) {
                rows += '<div class="summary-warning"><i class="bi bi-info-circle me-1"></i>' +
                    'No semantic changes to export. Edit a file or choose the full container.</div>';
            }

            if (changes.unknownBaseline > 0) {
                rows += '<div class="summary-warning"><i class="bi bi-question-circle me-1"></i>' +
                    changes.unknownBaseline + ' file' + (changes.unknownBaseline === 1 ? ' has' : 's have') +
                    ' no original baseline. Changes-only export is blocked until you set one: use ' +
                    '<strong>Import &rarr; Set original baseline</strong>, or choose the full container.</div>';
            }

            if (changes.removedSections.length > 0) {
                rows += '<div class="summary-warning"><i class="bi bi-exclamation-triangle me-1"></i>' +
                    changes.removedSections.length + ' removed section' +
                    (changes.removedSections.length === 1 ? '' : 's') +
                    ' can only have ' + (changes.removedSections.length === 1 ? 'its' : 'their') +
                    ' keys removed; COGBox config fragments cannot delete section headers.</div>';
            }

            if (changes.problems.length > 0) {
                var shown = changes.problems.slice(0, 4);
                var list = [];
                for (var p = 0; p < shown.length; p++) {
                    list.push(escapeHtml((shown[p].file ? shown[p].file + ': ' : '') + shown[p].message));
                }
                rows += '<div class="summary-warning"><i class="bi bi-exclamation-octagon me-1"></i>' +
                    'Cannot export these changes:<br>' + list.join('<br>') +
                    (changes.problems.length > shown.length
                        ? '<br>\u2026and ' + (changes.problems.length - shown.length) + ' more'
                        : '') + '</div>';
            }

            if (changes.newFiles > 0) {
                rows += '<div class="summary-warning"><i class="bi bi-info-circle me-1"></i>' +
                    changes.newFiles + ' new file' + (changes.newFiles === 1 ? ' will' : 's will') +
                    ' be created by COGBox under its default config folder.</div>';
            }
        } else {
            rows += '<div class="summary-row"><span>Xbox360TOC.txt</span><span>' +
                (state.tocOriginal
                    ? 'your TOC, Coalesced entry updated'
                    : 'Coalesced entry only (no original TOC set)') + '</span></div>';

            if (!state.tocOriginal) {
                rows += '<div class="summary-warning"><i class="bi bi-info-circle me-1"></i>' +
                    'The zip will contain only this mod\u2019s TOC entry. Use <strong>Import &rarr; Set original TOC</strong> ' +
                    'to export the game\u2019s complete table with the entry updated.</div>';
            }

            rows += '<div class="summary-warning"><i class="bi bi-exclamation-triangle me-1"></i>' +
                'Full container mode includes every file, not just the changes. Use it only when the ' +
                'diff cannot represent something.</div>';
        }

        if (parseErrors > 0) {
            rows += '<div class="summary-warning"><i class="bi bi-exclamation-triangle me-1"></i>' +
                parseErrors + ' file' + (parseErrors === 1 ? ' has' : 's have') + ' a parse error. Fix them before exporting.</div>';
        }

        if (defaultWarnings > 0) {
            rows += '<div class="summary-warning"><i class="bi bi-exclamation-triangle me-1"></i>' +
                defaultWarnings + ' file' + (defaultWarnings === 1 ? ' has' : 's have') +
                ' keys before the first section; UE3 will drop those keys.</div>';
        }

        el.exportSummary.innerHTML = rows;
        el.exportHint.innerHTML = mode === 'fragments'
            ? 'The zip contains one mod folder with <code>mod.ini</code> and <code>config/changes.ini</code> (only changed keys).'
            : 'The zip contains one mod folder with <code>mod.ini</code>, the packed container, and its <code>Xbox360TOC.txt</code> entry.';
    }

    /*
     * Which TOC line layout the selected game uses. Gears 3 and Judgment
     * list "<size> <uncompressed size> <path> <md5>"; the 2006-era games
     * (Gears 1 and 2) carry a sector field between the sizes and the path.
     */
    function tocHasSectorField() {
        return state.meta.game === 'gears1' || state.meta.game === 'gears2';
    }

    function safeFilePart(value) {
        var part = String(value || '')
            .replace(/[<>:"/\\|?*\u0000-\u001F]/g, '_')
            .replace(/\s+/g, ' ')
            .trim()
            .replace(/[. ]+$/g, '') || 'Mod';

        // Windows refuses these as file or folder names, even with a suffix.
        if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(part)) {
            part = '_' + part;
        }
        return part;
    }

    function iniValue(value) {
        var text = String(value == null ? '' : value).replace(/\r?\n/g, ' ').trim();
        if (text === '') {
            return '';
        }
        if (text.indexOf('`') !== -1) {
            return '"""' + text + '"""';
        }
        if (text.indexOf('#') !== -1 || text.indexOf(';') !== -1 ||
            (text.length >= 2 && ((text.charAt(0) === '"' && text.charAt(text.length - 1) === '"') ||
                (text.charAt(0) === "'" && text.charAt(text.length - 1) === "'")))) {
            return '`' + text + '`';
        }
        return text;
    }

    function buildModIni() {
        var lines = ['[Mod]'];
        lines.push('Name = ' + iniValue(state.meta.name));
        if (state.meta.version) { lines.push('Version = ' + iniValue(state.meta.version)); }
        if (state.meta.author) { lines.push('Author = ' + iniValue(state.meta.author)); }
        if (state.meta.description) { lines.push('Description = ' + iniValue(state.meta.description)); }
        lines.push('Game = ' + iniValue(state.meta.game));
        lines.push('Side = ' + iniValue(state.meta.side));
        if (state.meta.requires) { lines.push('Requires = ' + iniValue(state.meta.requires)); }
        if (state.meta.api) { lines.push('Api = ' + iniValue(state.meta.api)); }
        return lines.join('\n') + '\n';
    }

    function downloadBlob(bytes, filename) {
        var blob = new global.Blob([bytes], { type: 'application/zip' });
        var url = global.URL.createObjectURL(blob);
        var link = document.createElement('a');
        link.href = url;
        link.download = filename;
        document.body.appendChild(link);
        link.click();
        link.remove();
        setTimeout(function () {
            global.URL.revokeObjectURL(url);
        }, 10000);
    }

    async function downloadZip() {
        if (!state.files.length) {
            toast('Add at least one .ini or .int file before exporting.', 'warning');
            return;
        }

        if (!readSettingsFormSafe()) {
            return;
        }

        validateAllFiles();
        var problems = 0;
        for (var i = 0; i < state.files.length; i++) {
            var info = state.fileInfo.get(state.files[i].id);
            if (info && !info.ok) {
                problems++;
            }
        }
        if (problems > 0) {
            updateExportSummary();
            switchToProblems();
            toast(problems + ' file' + (problems === 1 ? ' has' : 's have') + ' a parse error. Fix them before exporting.', 'error', 8000);
            return;
        }

        var changes = null;
        if (state.exportMode === 'fragments') {
            changes = buildChangesExport();
            if (changes.problems.length > 0) {
                updateExportSummary();
                toast('Cannot export changes: ' + changes.problems[0].message, 'error', 9000);
                return;
            }
            if (changes.unknownBaseline > 0) {
                updateExportSummary();
                toast('Set the original baseline (Import > Set original baseline) before exporting changes.', 'error', 9000);
                return;
            }
            if (changes.changedFiles === 0 || !changes.text) {
                updateExportSummary();
                toast('No semantic changes to export. Edit a file or choose the full container.', 'warning', 6000);
                return;
            }
        }

        var folder = safeFilePart(state.meta.name);
        var version = state.meta.version || '1.0';
        var zipName = folder + '-' + safeFilePart(version) + '.zip';
        var button = el.btnDownloadZip;
        var original = button.innerHTML;

        button.disabled = true;
        button.innerHTML = '<span class="spinner-border spinner-border-sm me-1" aria-hidden="true"></span>Packing\u2026';

        try {
            // Let the button repaint before the synchronous container pack.
            await new Promise(function (resolve) { setTimeout(resolve, 30); });

            var entries = [{
                name: folder + '/mod.ini',
                data: buildModIni()
            }];

            if (state.exportMode === 'fragments') {
                state.lastPackSize = changes.size;
                updateInspector();
                entries.push({
                    name: folder + '/config/changes.ini',
                    data: changes.text
                });
            } else {
                var packEntries = state.files
                    .filter(function (file) { return INI_EXTENSION.test(file.path); })
                    .map(function (file) { return { path: file.path, ini: file.text }; });

                if (!packEntries.length) {
                    throw new Error('No .ini or .int files to pack.');
                }

                var packed = Coalesced.gow2.pack(packEntries, state.prefix);
                state.lastPackSize = packed.length;

                // The games' start-up check compares every file's size and
                // MD5 against the Xbox360TOC.txt table, so the mod ships the
                // table with the packed container's entry rewritten.
                var packedMd5 = Coalesced.md5(packed);
                var tocGamePath = (state.prefix || '') + COALESCED_DIR.replace(/\//g, '\\') + state.coalescedName;
                var tocText;
                var tocUpdated = false;

                if (state.tocOriginal) {
                    var updatedToc = Coalesced.toc.updateEntry(
                        state.tocOriginal, state.coalescedName, packed.length, packedMd5
                    );
                    tocUpdated = updatedToc.changed > 0;
                    tocText = updatedToc.text;
                    if (!tocUpdated) {
                        // The table has no line for this container name; add one.
                        if (!/(\r\n|\n|\r)$/.test(tocText)) {
                            tocText += '\r\n';
                        }
                        tocText += Coalesced.toc.entryLine(
                            tocGamePath, packed.length, packedMd5, tocHasSectorField()
                        ) + '\r\n';
                    }
                } else {
                    tocText = Coalesced.toc.entryLine(
                        tocGamePath, packed.length, packedMd5, tocHasSectorField()
                    ) + '\r\n';
                }

                updateInspector();
                entries.push({
                    name: folder + '/' + COALESCED_DIR + state.coalescedName,
                    data: packed
                });
                entries.push({
                    name: folder + '/GearGame/Xbox360TOC.txt',
                    data: tocText
                });
            }

            var zipBytes = await App.zip.create(entries);
            downloadBlob(zipBytes, zipName);

            state.revision++;
            await saveNow();

            var toastText = 'Exported ' + zipName + ' (' + formatBytes(zipBytes.length) + ')';
            if (state.exportMode === 'coalesced') {
                toastText += state.tocOriginal
                    ? (tocUpdated ? ' \u00b7 Xbox360TOC.txt updated.' : ' \u00b7 Xbox360TOC.txt: entry appended.')
                    : ' \u00b7 Xbox360TOC.txt entry only (no original TOC set).';
            }
            toast(toastText, 'success', 7000);
            bootstrapModal('settingsModal').hide();
        } catch (error) {
            toast(error.message || 'Could not build the zip.', 'error', 9000);
        } finally {
            button.disabled = false;
            button.innerHTML = original;
        }
    }

    function readSettingsFormSafe() {
        readSettingsForm();
        if (!validateSettings(true)) {
            toast('Check the mod settings before exporting.', 'warning');
            return false;
        }
        return true;
    }

    function handleSaveSettings(event) {
        event.preventDefault();
        readSettingsForm();
        if (!validateSettings(false)) {
            toast('Check the highlighted settings.', 'warning');
            return;
        }
        updateExportSummary();
        state.revision++;
        scheduleSave();
        bootstrapModal('settingsModal').hide();
        renderProjectCard();
        updateInspector();
        toast('Mod settings saved.', 'success');
    }

    /* ------------------------------------------------------------------ */
    /* Jumping around                                                     */
    /* ------------------------------------------------------------------ */

    function extractErrorLine(message) {
        var match = /Line (\d+):/.exec(message || '');
        return match ? Math.max(0, parseInt(match[1], 10) - 1) : null;
    }

    function focusLine(file, lineIndex) {
        state.selectedId = file.id;
        if (state.openIds.indexOf(file.id) === -1) {
            state.openIds.push(file.id);
        }
        renderFileList();
        renderTabs();
        renderEditor();

        if (!codeMirror) {
            return;
        }

        var line = (lineIndex == null || lineIndex < 0 || lineIndex >= codeMirror.lineCount()) ? 0 : lineIndex;
        var lineText = codeMirror.getLine(line) || '';
        codeMirror.focus();
        codeMirror.setSelection({ line: line, ch: 0 }, { line: line, ch: lineText.length });
        codeMirror.scrollIntoView({ line: line, ch: 0 }, 80);
        updateCursor();
        scheduleSaveSoon();
    }

    function findSectionLine(text, name) {
        if (name === Coalesced.ini.DEFAULT_SECTION) {
            return 0;
        }
        var lines = text.split('\n');
        var target = '[' + name + ']';
        for (var i = 0; i < lines.length; i++) {
            if (lines[i].trim() === target) {
                return i;
            }
        }
        for (var j = 0; j < lines.length; j++) {
            if (lines[j].trim().indexOf(target) === 0) {
                return j;
            }
        }
        return 0;
    }

    function switchToProblems() {
        if (el.inspector) {
            el.inspector.classList.add('open');
        }
        if (global.bootstrap && global.bootstrap.Tab) {
            global.bootstrap.Tab.getOrCreateInstance(el.problemsTab).show();
        }
    }

    /* ------------------------------------------------------------------ */
    /* Toasts                                                             */
    /* ------------------------------------------------------------------ */

    function toast(message, kind, delay) {
        var variants = { success: 'toast-success', error: 'toast-error', warning: 'toast-warning', info: 'toast-info' };
        var icons = {
            success: 'bi-check-circle-fill',
            error: 'bi-x-octagon-fill',
            warning: 'bi-exclamation-triangle-fill',
            info: 'bi-info-circle-fill'
        };
        kind = variants[kind] ? kind : 'info';

        var wrapper = document.createElement('div');
        wrapper.className = 'toast app-toast ' + variants[kind];
        wrapper.setAttribute('role', 'status');
        wrapper.setAttribute('aria-live', 'polite');
        wrapper.setAttribute('aria-atomic', 'true');
        wrapper.innerHTML = '<div class="toast-body">' +
            '<i class="bi ' + icons[kind] + ' toast-icon"></i>' +
            '<div class="flex-grow-1">' + escapeHtml(message) + '</div>' +
            '<button type="button" class="btn-close btn-close-white ms-1" style="font-size:.6rem" data-bs-dismiss="toast" aria-label="Close"></button>' +
            '</div>';

        el.toasts.appendChild(wrapper);

        var instance = new global.bootstrap.Toast(wrapper, { delay: delay || 4500 });
        wrapper.addEventListener('hidden.bs.toast', function () {
            wrapper.remove();
        });
        instance.show();
    }

    /* ------------------------------------------------------------------ */
    /* Drag and drop                                                      */
    /* ------------------------------------------------------------------ */

    function dragHasFiles(event) {
        if (!event.dataTransfer || !event.dataTransfer.types) {
            return false;
        }
        var types = event.dataTransfer.types;
        for (var i = 0; i < types.length; i++) {
            if (types[i] === 'Files') {
                return true;
            }
        }
        return false;
    }

    function readEntry(entry, prefix, output) {
        return new Promise(function (resolve) {
            if (entry.isFile) {
                entry.file(function (file) {
                    output.push({ file: file, path: prefix + file.name });
                    resolve();
                }, function () {
                    resolve();
                });
            } else if (entry.isDirectory) {
                var reader = entry.createReader();
                var all = [];

                function readBatch() {
                    reader.readEntries(function (batch) {
                        if (!batch.length) {
                            var sequence = Promise.resolve();
                            all.forEach(function (child) {
                                sequence = sequence.then(function () {
                                    return readEntry(child, prefix + entry.name + '/', output);
                                });
                            });
                            sequence.then(resolve);
                            return;
                        }
                        all = all.concat(Array.prototype.slice.call(batch));
                        readBatch();
                    }, function () {
                        resolve();
                    });
                }

                readBatch();
            } else {
                resolve();
            }
        });
    }

    async function collectDroppedItems(dataTransfer) {
        var items = [];
        var fileList = [];

        if (dataTransfer.items && dataTransfer.items.length) {
            var entries = [];
            for (var i = 0; i < dataTransfer.items.length; i++) {
                var item = dataTransfer.items[i];
                if (item.kind !== 'file') {
                    continue;
                }
                var entry = item.webkitGetAsEntry ? item.webkitGetAsEntry() : null;
                if (entry) {
                    entries.push(readEntry(entry, '', items));
                } else {
                    var file = item.getAsFile();
                    if (file) {
                        items.push({ file: file, path: file.name });
                    }
                }
            }
            await Promise.all(entries);
        } else if (dataTransfer.files) {
            for (var j = 0; j < dataTransfer.files.length; j++) {
                fileList.push(dataTransfer.files[j]);
            }
        }

        for (var k = 0; k < fileList.length; k++) {
            items.push({ file: fileList[k], path: fileList[k].name });
        }
        return items;
    }

    async function handleDrop(dataTransfer) {
        var items = await collectDroppedItems(dataTransfer);
        if (!items.length) {
            return;
        }

        var bins = items.filter(function (item) { return /\.bin$/i.test(item.file.name); });
        var zips = items.filter(function (item) { return /\.zip$/i.test(item.file.name); });
        var texts = items.filter(function (item) { return INI_EXTENSION.test(item.file.name); });

        if (bins.length) {
            await importBinFiles(bins.map(function (item) { return item.file; }));
        }
        if (zips.length) {
            for (var z = 0; z < zips.length; z++) {
                try {
                    await importZipFile(zips[z].file);
                } catch (error) {
                    toast(error.message || 'Could not import the zip.', 'error', 8000);
                }
            }
        }
        if (texts.length) {
            await importTextFiles(texts);
        }
        if (!bins.length && !zips.length && !texts.length) {
            toast('Only Coalesced .bin, .zip, .ini and .int files can be imported.', 'warning');
        }
    }

    /* ------------------------------------------------------------------ */
    /* Event wiring                                                       */
    /* ------------------------------------------------------------------ */

    function cacheElements() {
        el.saveState = byId('saveState');
        el.saveText = byId('saveText');
        el.projectName = byId('projectName');
        el.projectMeta = byId('projectMeta');
        el.storageBar = byId('storageBar');
        el.storageProgress = byId('storageProgress');
        el.storageLabel = byId('storageLabel');
        el.fileSearch = byId('fileSearch');
        el.fileList = byId('fileList');
        el.editorTabs = byId('editorTabs');
        el.editorMount = byId('editor');
        el.editorEmpty = byId('editorEmpty');
        el.editorWrap = byId('editorWrap');
        el.editorPath = byId('editorPath');
        el.editorStats = byId('editorStats');
        el.editorBody = byId('editorBody');
        el.statusMessage = byId('statusMessage');
        el.statusCursor = byId('statusCursor');
        el.statusLines = byId('statusLines');
        el.outlineList = byId('outlineList');
        el.problemList = byId('problemList');
        el.problemCount = byId('problemCount');
        el.problemsTab = byId('problemsTab');
        el.searchTab = byId('searchTab');
        el.searchPane = byId('searchPane');
        el.searchCount = byId('searchCount');
        el.propertySearch = byId('propertySearch');
        el.propertySearchScope = byId('propertySearchScope');
        el.propertySearchCase = byId('propertySearchCase');
        el.propertySearchSummary = byId('propertySearchSummary');
        el.propertySearchResults = byId('propertySearchResults');
        el.btnClearPropertySearch = byId('btnClearPropertySearch');
        el.btnSearchProperties = byId('btnSearchProperties');
        el.inspector = byId('inspector');
        el.inspectorMode = byId('inspectorMode');
        el.inspectorFile = byId('inspectorFile');
        el.inspectorPrefix = byId('inspectorPrefix');
        el.inspectorPackSize = byId('inspectorPackSize');
        el.btnSettings = byId('btnSettings');
        el.btnEditProject = byId('btnEditProject');
        el.btnExport = byId('btnExport');
        el.btnAddFile = byId('btnAddFile');
        el.btnImportFolder = byId('btnImportFolder');
        el.btnRenameFile = byId('btnRenameFile');
        el.btnDeleteFile = byId('btnDeleteFile');
        el.btnValidate = byId('btnValidate');
        el.btnInspector = byId('btnInspector');
        el.btnClearSearch = byId('btnClearSearch');
        el.binInput = byId('binInput');
        el.iniInput = byId('iniInput');
        el.folderInput = byId('folderInput');
        el.zipInput = byId('zipInput');
        el.baselineInput = byId('baselineInput');
        el.tocInput = byId('tocInput');
        el.addFileForm = byId('addFileForm');
        el.newFilePath = byId('newFilePath');
        el.newFileTemplate = byId('newFileTemplate');
        el.newFilePathError = byId('newFilePathError');
        el.renameForm = byId('renameForm');
        el.renameFilePath = byId('renameFilePath');
        el.renameFilePathError = byId('renameFilePathError');
        el.settingsForm = byId('settingsForm');
        el.metaName = byId('metaName');
        el.metaVersion = byId('metaVersion');
        el.metaAuthor = byId('metaAuthor');
        el.metaDescription = byId('metaDescription');
        el.metaGame = byId('metaGame');
        el.metaSide = byId('metaSide');
        el.metaRequires = byId('metaRequires');
        el.metaApi = byId('metaApi');
        el.modeCoalesced = byId('modeCoalesced');
        el.modeFragments = byId('modeFragments');
        el.coalescedNameGroup = byId('coalescedNameGroup');
        el.prefixGroup = byId('prefixGroup');
        el.outputName = byId('outputName');
        el.outputPrefix = byId('outputPrefix');
        el.prefixPreset = byId('prefixPreset');
        el.exportSummary = byId('exportSummary');
        el.exportHint = byId('exportHint');
        el.btnDownloadZip = byId('btnDownloadZip');
        el.dropOverlay = byId('dropOverlay');
        el.toasts = byId('toasts');
    }

    function wireEvents() {
        byId('brandLink').addEventListener('click', function (event) {
            event.preventDefault();
        });

        el.btnSettings.addEventListener('click', openSettingsModal);
        el.btnEditProject.addEventListener('click', openSettingsModal);
        el.btnExport.addEventListener('click', openSettingsModal);
        el.btnAddFile.addEventListener('click', openAddFileModal);
        byId('emptyAddFile').addEventListener('click', openAddFileModal);
        byId('emptyImportBin').addEventListener('click', function () { el.binInput.click(); });
        el.btnImportFolder.addEventListener('click', function () { el.folderInput.click(); });

        byId('menuImportBin').addEventListener('click', function () { el.binInput.click(); });
        byId('menuImportIni').addEventListener('click', function () { el.iniInput.click(); });
        byId('menuImportFolder').addEventListener('click', function () { el.folderInput.click(); });
        byId('menuImportZip').addEventListener('click', function () { el.zipInput.click(); });
        byId('menuImportBaseline').addEventListener('click', function () { el.baselineInput.click(); });
        byId('menuImportToc').addEventListener('click', function () { el.tocInput.click(); });
        byId('menuNewProject').addEventListener('click', startNewProject);

        el.binInput.addEventListener('change', function () {
            importBinFiles(Array.prototype.slice.call(el.binInput.files));
            el.binInput.value = '';
        });

        el.iniInput.addEventListener('change', function () {
            var items = Array.prototype.slice.call(el.iniInput.files).map(function (file) {
                return { file: file, path: file.name };
            });
            importTextFiles(items);
            el.iniInput.value = '';
        });

        el.folderInput.addEventListener('change', function () {
            var items = Array.prototype.slice.call(el.folderInput.files).map(function (file) {
                return { file: file, path: file.webkitRelativePath || file.name };
            });
            importTextFiles(items);
            el.folderInput.value = '';
        });

        el.zipInput.addEventListener('change', function () {
            var files = Array.prototype.slice.call(el.zipInput.files);
            files.reduce(function (sequence, file) {
                return sequence.then(function () {
                    return importZipFile(file).catch(function (error) {
                        toast(error.message || 'Could not import the zip.', 'error', 8000);
                    });
                });
            }, Promise.resolve());
            el.zipInput.value = '';
        });

        el.baselineInput.addEventListener('change', function () {
            importBaselineFiles(Array.prototype.slice.call(el.baselineInput.files));
            el.baselineInput.value = '';
        });

        el.tocInput.addEventListener('change', function () {
            importTocFiles(Array.prototype.slice.call(el.tocInput.files));
            el.tocInput.value = '';
        });

        el.fileSearch.addEventListener('input', function () {
            state.search = el.fileSearch.value;
            renderFileList();
        });
        el.btnClearSearch.addEventListener('click', function () {
            el.fileSearch.value = '';
            state.search = '';
            renderFileList();
            el.fileSearch.focus();
        });

        el.btnSearchProperties.addEventListener('click', openPropertySearch);
        el.searchTab.addEventListener('shown.bs.tab', function () {
            el.propertySearch.focus();
            runPropertySearch();
        });
        el.propertySearch.addEventListener('input', schedulePropertySearch);
        el.propertySearch.addEventListener('keydown', function (event) {
            if (event.key === 'Escape') {
                el.propertySearch.value = '';
                runPropertySearch();
                if (codeMirror) {
                    codeMirror.focus();
                }
            }
        });
        el.btnClearPropertySearch.addEventListener('click', function () {
            el.propertySearch.value = '';
            runPropertySearch();
            el.propertySearch.focus();
        });
        el.propertySearchScope.addEventListener('change', runPropertySearch);
        el.propertySearchCase.addEventListener('change', runPropertySearch);
        el.propertySearchResults.addEventListener('click', function (event) {
            var hit = event.target.closest('.search-hit');
            if (!hit) {
                return;
            }
            var file = fileById(hit.dataset.file);
            if (!file) {
                runPropertySearch();
                return;
            }
            var line = parseInt(hit.dataset.line, 10);
            focusLine(file, isNaN(line) ? null : line);
            el.inspector.classList.remove('open');
        });

        el.fileList.addEventListener('click', function (event) {
            var item = event.target.closest('.file-item');
            if (item) {
                selectFile(item.dataset.id);
            }
        });

        el.editorTabs.addEventListener('click', function (event) {
            var close = event.target.closest('.tab-close');
            if (close) {
                event.stopPropagation();
                closeTab(close.dataset.id);
                return;
            }
            var tab = event.target.closest('.editor-tab');
            if (tab) {
                selectFile(tab.dataset.id);
            }
        });

        el.editorTabs.addEventListener('keydown', function (event) {
            var tab = event.target.closest('.editor-tab');
            if (!tab) {
                return;
            }
            if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                selectFile(tab.dataset.id);
            } else if (event.key === 'Delete' || event.key === 'Backspace') {
                event.preventDefault();
                closeTab(tab.dataset.id);
            }
        });

        el.btnRenameFile.addEventListener('click', openRenameModal);
        el.btnDeleteFile.addEventListener('click', deleteCurrentFile);
        el.btnValidate.addEventListener('click', function () {
            var file = currentFile();
            if (!file) {
                return;
            }
            var info = validateText(file.text, true);
            state.fileInfo.set(file.id, info);
            renderTabs();
            renderOutline();
            renderProblems();
            updateEditorStats();
            if (info.ok) {
                setStatus('Valid INI \u00b7 ' + info.sections + ' sections, ' + info.keys + ' keys', 'ok');
                toast('No parse problems in ' + file.path + '.', 'success', 2500);
            } else {
                setStatus(info.error, 'error');
                toast(info.error, 'error', 6000);
            }
        });

        el.btnInspector.addEventListener('click', function () {
            el.inspector.classList.toggle('open');
        });

        el.addFileForm.addEventListener('submit', handleAddFile);
        el.renameForm.addEventListener('submit', handleRenameFile);
        el.settingsForm.addEventListener('submit', handleSaveSettings);

        el.newFilePath.addEventListener('input', function () {
            clearInvalid(el.newFilePath, el.newFilePathError);
        });
        el.renameFilePath.addEventListener('input', function () {
            clearInvalid(el.renameFilePath, el.renameFilePathError);
        });

        el.settingsForm.addEventListener('input', updateExportSummary);
        el.settingsForm.addEventListener('change', function () {
            syncExportModeUI();
            updateExportSummary();
        });

        el.prefixPreset.addEventListener('change', function () {
            if (el.prefixPreset.value !== 'custom') {
                el.outputPrefix.value = el.prefixPreset.value;
                clearInvalid(el.outputPrefix);
            } else {
                el.outputPrefix.focus();
            }
            updateExportSummary();
        });
        el.outputPrefix.addEventListener('input', function () {
            syncPrefixPreset();
            clearInvalid(el.outputPrefix);
        });

        el.btnDownloadZip.addEventListener('click', downloadZip);

        el.outlineList.addEventListener('click', function (event) {
            var button = event.target.closest('[data-section]');
            if (!button) {
                return;
            }
            var file = currentFile();
            if (!file) {
                return;
            }
            var lineIndex = findSectionLine(file.text, button.dataset.section);
            focusLine(file, lineIndex);
        });

        el.problemList.addEventListener('click', function (event) {
            var button = event.target.closest('button[data-id]');
            if (!button) {
                return;
            }
            var file = fileById(button.dataset.id);
            if (!file) {
                return;
            }
            var line = button.dataset.line === '' ? null : parseInt(button.dataset.line, 10);
            focusLine(file, line);
            el.inspector.classList.remove('open');
        });

        document.addEventListener('dragenter', function (event) {
            if (!dragHasFiles(event)) {
                return;
            }
            event.preventDefault();
            dragDepth++;
            el.dropOverlay.classList.add('visible');
        });
        document.addEventListener('dragover', function (event) {
            if (!dragHasFiles(event)) {
                return;
            }
            event.preventDefault();
        });
        document.addEventListener('dragleave', function (event) {
            if (!dragHasFiles(event)) {
                return;
            }
            event.preventDefault();
            dragDepth = Math.max(0, dragDepth - 1);
            if (dragDepth === 0) {
                el.dropOverlay.classList.remove('visible');
            }
        });
        document.addEventListener('drop', function (event) {
            if (!dragHasFiles(event)) {
                return;
            }
            event.preventDefault();
            dragDepth = 0;
            el.dropOverlay.classList.remove('visible');
            handleDrop(event.dataTransfer).catch(function (error) {
                toast(error.message || 'Could not import the dropped files.', 'error', 8000);
            });
        });

        document.addEventListener('keydown', function (event) {
            if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key.toLowerCase() === 'f') {
                if (document.querySelector('.modal.show')) {
                    return;
                }
                event.preventDefault();
                openPropertySearch();
            }
        });

        var resizeTimer = null;
        window.addEventListener('resize', function () {
            clearTimeout(resizeTimer);
            resizeTimer = setTimeout(function () {
                if (codeMirror) {
                    codeMirror.refresh();
                }
            }, 100);
        });

        window.addEventListener('beforeunload', function (event) {
            if (state.revision !== state.savedRevision) {
                event.preventDefault();
                event.returnValue = '';
            }
        });

        document.addEventListener('visibilitychange', function () {
            if (document.visibilityState === 'hidden' && state.revision !== state.savedRevision) {
                saveNow();
            }
        });
    }

    /* ------------------------------------------------------------------ */
    /* Boot                                                               */
    /* ------------------------------------------------------------------ */

    async function init() {
        cacheElements();
        initCodeMirror();
        wireEvents();
        await loadProject();
        renderAll();
        renderStorage();
        updateSaveState();
        runPropertySearch();
        el.editorBody.classList.add('ready');

        if (state.files.length > 0) {
            setTimeout(validateAllFiles, 0);
        }

        if (!App.store.canCompress()) {
            toast('This browser cannot gzip saved projects. Storage may fill faster.', 'warning', 7000);
        }
    }

    App.start = init;
    App.state = state;
    App.debug = {
        addFile: addFile,
        selectFile: selectFile,
        snapshot: snapshot,
        buildModIni: buildModIni,
        buildChangesExport: buildChangesExport,
        validateAllFiles: validateAllFiles,
        validateSettings: validateSettings,
        readSettingsForm: readSettingsForm,
        openSettingsModal: openSettingsModal,
        saveNow: saveNow,
        importBinBuffer: importBinBuffer,
        importBaselineBuffer: importBaselineBuffer,
        importZipFile: importZipFile,
        getEditor: function () { return codeMirror; }
    };

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})(typeof globalThis !== 'undefined' ? globalThis : this);
