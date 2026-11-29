/*
 * CodeMirror 5 INI mode.
 *
 * Reuses CodeMirror's properties mode (sections, key/value, comments) and
 * adds the line-comment marker used by the Coalesced INI dialect. That marker
 * is what the comment addon uses for Ctrl-/. The mode transition is otherwise
 * unchanged.
 */
(function (global) {
    'use strict';

    var CodeMirror = global.CodeMirror;
    if (!CodeMirror || !CodeMirror.modes || !CodeMirror.modes.properties) {
        return;
    }
    if (CodeMirror.modes.gowini) {
        return;
    }

    CodeMirror.defineMode('gowini', function (config) {
        var base = CodeMirror.getMode(config, 'properties');
        return {
            token: base.token,
            startState: base.startState,
            copyState: base.copyState,
            indent: base.indent,
            electricChars: base.electricChars,
            lineComment: ';'
        };
    });
})(typeof globalThis !== 'undefined' ? globalThis : this);
