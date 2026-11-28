import { posix } from 'node:path';
import { listFiles } from '../adapters/files.js';
import { checkOptions, describeScope, makeRule } from './context.js';
import { globToRegExp } from './glob.js';
import { isJsLike, marked, markedToRegExp, shown, unreadLoads, urlPaths } from './loads.js';
import { lineOf } from './parse.js';
/**
 * The files code loads with no import line the base scan reads, the way
 * Vite and esbuild bundle them:
 *  - `import.meta.glob('./icons/*.vue')`: every file the pattern names.
 *    Patterns are relative, start at the Vite root (`/src/…`), or use an
 *    alias the project declares (`@/…`). One that starts with `**` matches
 *    anywhere in the project. With `{ base: '../icons' }`, relative ones
 *    start in that folder.
 *  - an `import()` or `require()` whose path holds a variable
 *    (`` import(`./pages/${name}.vue`) ``): every file it can name.
 *  - an `import()` or `require()` whose string is wrapped:
 *    `import('./a' as string)`, `require(ok ? './a' : './b')`.
 *  - `new URL('./worker.ts', import.meta.url)`: the file it names.
 *  - in a `.vue` template: an `import()`, and a file a tag names (`<img src>`).
 */
export const globImports = (options = {}) => {
    checkOptions('globImports', options, ['in']);
    const summary = `files loaded with no import line in ${describeScope(options.in)}: import.meta.glob, import() with a variable, new URL`;
    return makeRule('globImports', options, summary, [], (ctx) => {
        let onDisk = null;
        for (const file of ctx.files(options.in)) {
            if (!isJsLike(file.id))
                continue;
            const loads = ctx.loads(file.id);
            if (loads.failed)
                ctx.addGap(unreadLoads(file.id, loads.failed));
            const line = (index) => lineOf(ctx.read(file.id), index);
            /** A `glob` link to every mapped file the pattern names, or a note when it names none. */
            const link = (index, label, names, exclude = []) => {
                let found = 0;
                for (const id of ctx.ids) {
                    if (id === file.id || !names.test(id) || exclude.some((ex) => ex.test(id)))
                        continue;
                    ctx.addLink(file, { target: id, kind: 'glob', label });
                    found++;
                }
                if (found > 0)
                    return;
                onDisk ??= listFiles(ctx.input.root);
                const there = onDisk.filter((id) => names.test(id) && !exclude.some((ex) => ex.test(id))).length;
                ctx.addGap({
                    kind: 'unmatched-glob',
                    level: there > 0 ? 'info' : 'warning',
                    file: file.id,
                    detail: there > 0 ? `${label}: ${there} files, none of them on the map (not code)` : `${label} (line ${line(index)}): matches no file`,
                });
            };
            // What the base scan doesn't read: a `.vue` file's template, a string inside a cast or a choice.
            for (const { spec, hidden, from } of loads.specs) {
                const target = hidden ? ctx.resolve(from ?? file.id, spec) : null;
                if (target)
                    ctx.addImport(file, target);
            }
            for (const call of loads.computed) {
                // A path that starts with the variable names no folder: no bundler takes it either.
                if (call.parts[0] === null) {
                    ctx.addGap({
                        kind: 'computed-import',
                        level: 'info',
                        file: file.id,
                        detail: `${call.call}(${call.written}) (line ${line(call.index)}): the whole path is computed, so the map can't follow it`,
                    });
                    continue;
                }
                const start = call.from ?? file.id;
                const path = ctx.pathOf(start, marked(call.parts));
                if (path === null)
                    continue; // a package: `import(`dayjs/locale/${lang}.js`)`
                // Every piece fixed (`import('./a' + '.ts')`): the bundlers fold it into a plain import.
                const whole = call.parts.includes(null) ? null : ctx.resolve(start, call.parts.join(''));
                if (whole)
                    ctx.addImport(file, whole);
                else
                    link(call.index, shown(call.parts), markedToRegExp(path, true));
            }
            for (const call of loads.globs) {
                const include = [];
                const exclude = [];
                // `{ base: '../icons' }`: relative patterns start in that folder, itself beside the file or from the Vite root.
                const folder = call.base ? ctx.pathOf(file.id, call.base.startsWith('/') ? call.base : `./${call.base}`) : undefined;
                if (call.base === null || folder === null) {
                    ctx.addGap({ kind: 'unmatched-glob', level: 'warning', file: file.id, detail: `${call.patterns.join(', ')} (line ${line(call.index)}): its base isn't a folder the map can find` });
                    continue;
                }
                const start = folder === undefined ? file.id : posix.join(folder, 'x');
                for (const written of call.patterns) {
                    const negated = written.startsWith('!');
                    const pattern = negated ? written.slice(1) : written;
                    // `**/x` matches anywhere in the project, as Vite takes it: from its root, not from the file.
                    const path = pattern.startsWith('**') ? ctx.pathOf(file.id, `/${pattern}`) : ctx.pathOf(pattern.startsWith('.') ? start : file.id, pattern);
                    if (path === null) {
                        ctx.addGap({ kind: 'unmatched-glob', level: 'warning', file: file.id, detail: `${written} (line ${line(call.index)}): not a path the project resolves` });
                        continue;
                    }
                    if (negated)
                        exclude.push(globToRegExp(path));
                    else
                        include.push({ pattern: written, names: globToRegExp(path) });
                }
                for (const { pattern, names } of include)
                    link(call.index, pattern, names, exclude);
            }
            // No note when a URL names nothing on the map: URLs point at folders and files of every kind.
            for (const url of loads.urls) {
                if (url.parts[0] === null)
                    continue;
                for (const path of urlPaths(file.id, url.parts, ctx.pathOf)) {
                    if (!url.parts.includes(null)) {
                        if (ctx.ids.has(path))
                            ctx.addImport(file, path);
                        continue;
                    }
                    // Vite turns a URL with a variable into a glob, which stops at the folder.
                    const names = markedToRegExp(path, false);
                    for (const id of ctx.ids) {
                        if (id !== file.id && names.test(id) && !file.imports.includes(id))
                            ctx.addLink(file, { target: id, kind: 'glob', label: shown(url.parts) });
                    }
                }
            }
        }
    });
};
