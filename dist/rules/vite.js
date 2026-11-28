import { posix } from 'node:path';
import { listFiles } from '../adapters/files.js';
import { checkOptions, describeScope, makeRule } from './context.js';
import { globToRegExp } from './glob.js';
import { lineOf, skipString } from './parse.js';
const isQuote = (c) => c === "'" || c === '"' || c === '`';
/** The text inside the string literal at `i`, and the index past it. Null when it never closes. */
const stringAt = (text, i) => {
    const end = skipString(text, i);
    return end - i >= 2 && text[end - 1] === text[i] ? { value: text.slice(i + 1, end - 1), end } : null;
};
/** The patterns of each `import.meta.glob(…)` call: one string or a list, `!` for the ones left out. */
export const globCalls = (text) => {
    const out = [];
    for (const m of text.matchAll(/\bimport\.meta\.glob(?:Eager)?\s*(?:<[^>()]*>)?\s*\(\s*/g)) {
        const written = [];
        let i = m.index + m[0].length;
        if (isQuote(text[i])) {
            const one = stringAt(text, i);
            if (one)
                written.push(one.value);
        }
        else if (text[i] === '[') {
            // String by string, so a `]` inside a pattern (`'./[ab]*.ts'`) doesn't end the list.
            let depth = 0;
            while (i < text.length) {
                const c = text[i];
                if (isQuote(c)) {
                    const one = stringAt(text, i);
                    if (!one)
                        break;
                    written.push(one.value);
                    i = one.end;
                    continue;
                }
                if (c === '[')
                    depth++;
                else if (c === ']' && --depth === 0)
                    break;
                i++;
            }
        }
        const patterns = written.filter((p) => !/\$\{|\\|\n/.test(p));
        if (patterns.length > 0)
            out.push({ index: m.index, patterns });
    }
    return out;
};
/** A template literal's text with each `${…}` turned into `*`. */
const templateToGlob = (body) => {
    let out = '';
    let i = 0;
    while (i < body.length) {
        if (body[i] === '$' && body[i + 1] === '{') {
            let depth = 1;
            i += 2;
            while (i < body.length && depth > 0) {
                const c = body[i];
                if (isQuote(c)) {
                    i = skipString(body, i);
                    continue;
                }
                if (c === '{')
                    depth++;
                else if (c === '}')
                    depth--;
                i++;
            }
            out += '*';
        }
        else {
            out += body[i];
            i++;
        }
    }
    return out;
};
/** The parts of an expression joined by `+` at the top level, strings and brackets kept whole. */
const splitOnPlus = (text) => {
    const parts = [];
    let depth = 0;
    let from = 0;
    let i = 0;
    while (i < text.length) {
        const c = text[i];
        if (isQuote(c)) {
            i = skipString(text, i);
            continue;
        }
        if ('([{'.includes(c))
            depth++;
        else if (')]}'.includes(c))
            depth--;
        else if (c === '+' && depth === 0) {
            parts.push(text.slice(from, i));
            from = i + 1;
        }
        i++;
    }
    parts.push(text.slice(from));
    return parts.map((part) => part.trim());
};
/**
 * Each `import()` whose path is put together at run time, as the pattern Vite
 * bundles for it: `` import(`./pages/${name}.vue`) `` and
 * `import('./pages/' + name + '.vue')` are both `./pages/*.vue`. An import of
 * a plain string isn't here: the base scan reads those.
 */
export const computedImports = (text) => {
    const out = [];
    for (const m of text.matchAll(/(?<![.\w$])import\s*\(\s*/g)) {
        const start = m.index + m[0].length;
        // The first argument: up to the comma or bracket that closes it.
        let i = start;
        let depth = 0;
        while (i < text.length) {
            const c = text[i];
            if (isQuote(c)) {
                i = skipString(text, i);
                continue;
            }
            if ('([{'.includes(c))
                depth++;
            else if (')]}'.includes(c)) {
                if (depth === 0)
                    break;
                depth--;
            }
            else if (c === ',' && depth === 0)
                break;
            i++;
        }
        const written = text.slice(start, i).trim();
        if (!written || written.includes('\n'))
            continue;
        let computed = false;
        let pattern = '';
        for (const part of splitOnPlus(written)) {
            const literal = isQuote(part[0]) ? stringAt(part, 0) : null;
            if (!literal || literal.end !== part.length) {
                computed = true;
                pattern += '*';
            }
            else if (part[0] === '`' && literal.value.includes('${')) {
                computed = true;
                pattern += templateToGlob(literal.value);
            }
            else
                pattern += literal.value;
        }
        if (computed)
            out.push({ index: m.index, written, pattern: pattern.replace(/\?.*$/, '').replace(/\*{2,}/g, '*') });
    }
    return out;
};
/**
 * The imports Vite turns into a set of files: `import.meta.glob('./icons/*.vue')`,
 * and an `import()` whose path holds a variable (`` import(`./pages/${name}.vue`) ``).
 * The file that asks is linked to every file on the map the pattern names.
 * Patterns are relative, start at the Vite root (`/src/…`), or use an alias the
 * project declares (`@/…`).
 */
export const globImports = (options = {}) => {
    checkOptions('globImports', options, ['in']);
    return makeRule('globImports', options, `import.meta.glob and import() with a variable in ${describeScope(options.in)}`, [], (ctx) => {
        let onDisk = null;
        for (const file of ctx.files(options.in)) {
            if (!/\.(m|c)?[jt]sx?$|\.vue$|\.svelte$/.test(file.id))
                continue;
            const text = ctx.code(file.id);
            const calls = text.includes('import.meta.glob') ? globCalls(text) : [];
            if (/(?<![.\w$])import\s*\(/.test(text)) {
                for (const call of computedImports(text)) {
                    // A path that starts with the variable names no folder: Vite doesn't bundle it either.
                    if (call.pattern.startsWith('*')) {
                        ctx.addGap({
                            kind: 'computed-import',
                            level: 'info',
                            file: file.id,
                            detail: `import(${call.written.slice(0, 60)}) (line ${lineOf(text, call.index)}): the whole path is computed, so the map can't follow it`,
                        });
                    }
                    else if (ctx.pathOf(file.id, call.pattern) !== null)
                        calls.push({ index: call.index, patterns: [call.pattern] });
                }
            }
            for (const call of calls) {
                const include = [];
                const exclude = [];
                for (const written of call.patterns) {
                    const negated = written.startsWith('!');
                    const pattern = negated ? written.slice(1) : written;
                    // `**/x` matches anywhere below the file, as Vite takes it.
                    const path = pattern.startsWith('**') ? `${posix.dirname(file.id)}/${pattern}`.replace(/^\.\//, '') : ctx.pathOf(file.id, pattern);
                    if (path === null) {
                        ctx.addGap({ kind: 'unmatched-glob', level: 'warning', file: file.id, detail: `${written} (line ${lineOf(text, call.index)}): not a path the project resolves` });
                        continue;
                    }
                    if (negated)
                        exclude.push(globToRegExp(path));
                    else
                        include.push({ pattern: written, re: globToRegExp(path) });
                }
                for (const { pattern, re } of include) {
                    let found = 0;
                    for (const id of ctx.ids) {
                        if (id === file.id || !re.test(id) || exclude.some((ex) => ex.test(id)))
                            continue;
                        ctx.addLink(file, { target: id, kind: 'glob', label: pattern });
                        found++;
                    }
                    if (found > 0)
                        continue;
                    onDisk ??= listFiles(ctx.input.root);
                    const there = onDisk.filter((id) => re.test(id) && !exclude.some((ex) => ex.test(id))).length;
                    ctx.addGap({
                        kind: 'unmatched-glob',
                        level: there > 0 ? 'info' : 'warning',
                        file: file.id,
                        detail: there > 0 ? `${pattern}: ${there} files, none of them on the map (not code)` : `${pattern} (line ${lineOf(text, call.index)}): matches no file`,
                    });
                }
            }
        }
    });
};
