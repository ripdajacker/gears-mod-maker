/*
 * Compressed project persistence in localStorage.
 *
 * The whole project is serialised to JSON, gzipped with CompressionStream,
 * and stored as base64. That keeps a multi-megabyte Coalesced project within
 * the usual 5 MB localStorage budget. If gzip is unavailable the JSON is
 * stored as-is (still functional, just larger).
 */
(function (global) {
    'use strict';

    var App = (global.CoalescedApp = global.CoalescedApp || {});

    // The key was renamed with the app. Projects saved under the old key are
    // migrated on load and removed after a successful save.
    var KEY = 'gears-of-war-mod-maker.v1';
    var KEY_PREFIX = 'gears-of-war-mod-maker.';
    var LEGACY_KEY = 'coalesced-mod-maker.v1';
    var LEGACY_KEY_PREFIX = 'coalesced-mod-maker.';
    var utf8Encoder = new TextEncoder();
    var utf8Decoder = new TextDecoder('utf-8');

    function toBase64(bytes) {
        var binary = '';
        var chunk = 0x8000;
        for (var i = 0; i < bytes.length; i += chunk) {
            binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
        }
        return global.btoa(binary);
    }

    function fromBase64(value) {
        var binary = global.atob(value);
        var bytes = new Uint8Array(binary.length);
        for (var i = 0; i < binary.length; i++) {
            bytes[i] = binary.charCodeAt(i);
        }
        return bytes;
    }

    async function gzip(bytes) {
        var stream = new global.Blob([bytes]).stream().pipeThrough(new global.CompressionStream('gzip'));
        return new Uint8Array(await new global.Response(stream).arrayBuffer());
    }

    async function gunzip(bytes) {
        var stream = new global.Blob([bytes]).stream().pipeThrough(new global.DecompressionStream('gzip'));
        return new Uint8Array(await new global.Response(stream).arrayBuffer());
    }

    function canCompress() {
        return typeof global.CompressionStream === 'function' &&
            typeof global.DecompressionStream === 'function' &&
            typeof global.Blob === 'function' &&
            typeof global.Response === 'function';
    }

    function isQuotaError(error) {
        if (!error) {
            return false;
        }
        return error.name === 'QuotaExceededError' ||
            error.name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
            error.code === 22 ||
            error.code === 1014;
    }

    async function save(project) {
        var json = JSON.stringify(project);
        var rawBytes = utf8Encoder.encode(json);
        var payload;

        if (canCompress()) {
            var compressed = await gzip(rawBytes);
            payload = { v: 1, z: 1, d: toBase64(compressed) };
        } else {
            payload = { v: 1, z: 0, d: json };
        }

        var serialized = JSON.stringify(payload);

        try {
            global.localStorage.setItem(KEY, serialized);
        } catch (error) {
            if (isQuotaError(error)) {
                throw new Error(
                    'Browser storage is full. Export the mod zip to keep your work, then delete files ' +
                    'or start a new project. Large containers can exceed the ~5 MB localStorage budget.'
                );
            }
            throw error;
        }

        try {
            global.localStorage.removeItem(LEGACY_KEY);
        } catch (error) {
            // The new copy is already saved; the stale legacy key is harmless.
        }

        return {
            storedChars: serialized.length,
            rawChars: json.length,
            compressed: payload.z === 1,
            compressedBytes: payload.z === 1 ? Math.floor((payload.d.length * 3) / 4) : rawBytes.length,
            rawBytes: rawBytes.length
        };
    }

    async function load() {
        var serialized;
        var fromLegacy = false;
        try {
            serialized = global.localStorage.getItem(KEY);
            if (!serialized) {
                serialized = global.localStorage.getItem(LEGACY_KEY);
                fromLegacy = !!serialized;
            }
        } catch (error) {
            return null;
        }
        if (!serialized) {
            return null;
        }

        var payload;
        try {
            payload = JSON.parse(serialized);
        } catch (error) {
            throw new Error('The saved project is corrupted and could not be read.');
        }

        if (!payload || payload.v !== 1) {
            throw new Error('The saved project uses an unknown format.');
        }

        var json;
        if (payload.z === 1) {
            json = utf8Decoder.decode(await gunzip(fromBase64(payload.d)));
        } else {
            json = payload.d;
        }

        var project = JSON.parse(json);

        // Migrate the old key only after the payload was read successfully.
        // If writing the new key fails, keep the old copy so nothing is lost.
        try {
            if (fromLegacy) {
                global.localStorage.setItem(KEY, serialized);
                global.localStorage.removeItem(LEGACY_KEY);
            } else {
                global.localStorage.removeItem(LEGACY_KEY);
            }
        } catch (error) {
            // Keep the legacy copy if migration could not be written.
        }

        return project;
    }

    function clear() {
        try {
            global.localStorage.removeItem(KEY);
            global.localStorage.removeItem(LEGACY_KEY);
        } catch (error) {
            // Nothing else to clear.
        }
    }

    function usage() {
        var chars = 0;
        try {
            for (var i = 0; i < global.localStorage.length; i++) {
                var name = global.localStorage.key(i);
                if (name && (name.indexOf(KEY_PREFIX) === 0 || name.indexOf(LEGACY_KEY_PREFIX) === 0)) {
                    chars += (global.localStorage.getItem(name) || '').length + name.length;
                }
            }
        } catch (error) {
            return 0;
        }
        return chars;
    }

    App.store = {
        KEY: KEY,
        LEGACY_KEY: LEGACY_KEY,
        save: save,
        load: load,
        clear: clear,
        usage: usage,
        canCompress: canCompress
    };
})(typeof globalThis !== 'undefined' ? globalThis : this);
