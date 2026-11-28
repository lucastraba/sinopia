import { createRequire } from 'node:module';
import { posix } from 'node:path';
const JS_LIKE = /\.(m|c)?[jt]sx?$|\.vue$|\.svelte$/;
/** Files `loadsOf` reads: JS and TS in every spelling, `.vue`, `.svelte`. */
export const isJsLike = (id) => JS_LIKE.test(id);
/** Stands where a variable does, in a path on its way through the resolver. */
const MARK = '\uE000';
/** The path as one string, the mark where a variable stands. `?raw` and `#hash` go; a leading `#` is an alias. */
export const marked = (parts) => parts.map((part) => part ?? MARK).join('').replace(/(?!^)[?#].*$/, '');
/** The path as a person reads it: `./pages/*.vue`. */
export const shown = (parts) => marked(parts).replaceAll(MARK, '*');
/**
 * Matches the files a marked, resolved path can name. A variable stands for
 * anything but a slash. With `deep`, one right after a slash stands for
 * folders too: esbuild bundles `` import(`./tools/${name}.mjs`) `` as
 * `./tools/**\/*.mjs`, while Vite stops at the folder.
 */
export const markedToRegExp = (path, deep) => {
    const pieces = path.split(MARK);
    let source = '';
    pieces.forEach((piece, i) => {
        source += piece.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
        if (i === pieces.length - 1)
            return;
        source += deep && (piece.endsWith('/') || (i === 0 && piece === '')) ? '(?:[^/]*/)*[^/]*' : '[^/]*';
    });
    return new RegExp(`^${source}$`);
};
/**
 * A URL path as Node reads it from disk: `item%20list.yaml` is the file
 * `item list.yaml`. Null when nothing changes, or when Node refuses the path
 * (an encoded slash, a broken escape).
 */
const decoded = (path) => {
    if (!path.includes('%') || /%2f|%5c/i.test(path))
        return null;
    try {
        const plain = decodeURIComponent(path);
        return plain === path ? null : plain;
    }
    catch {
        return null;
    }
};
/**
 * The repo paths `new URL(path, import.meta.url)` can name from the file
 * `from`, best first, marked where a variable stands. Node reads the path
 * beside the file, with `%20` as a space. Vite takes the path as written,
 * beside the file, then through the project's aliases
 * (`'@content/items.yaml'`) and from its root (`'/content/items.yaml'`).
 */
export const urlPaths = (from, parts, pathOf) => {
    const spec = marked(parts);
    const out = [];
    const beside = posix.normalize(posix.join(posix.dirname(from), spec));
    // With a variable, Vite turns the path into a glob, and a glob can't be bare.
    if (!spec.startsWith('/') && !beside.startsWith('../') && (spec.startsWith('.') || !parts.includes(null)))
        out.push(beside);
    if (!spec.startsWith('.')) {
        const through = pathOf(from, spec);
        if (through !== null && !out.includes(through))
            out.push(through);
    }
    for (const path of [...out]) {
        const plain = decoded(path);
        if (plain !== null && !out.includes(plain))
            out.push(plain);
    }
    return out;
};
let compiler = null;
/** TypeScript, loaded when the first file needs it: the base scan has it in memory by then. */
const typescript = () => (compiler ??= createRequire(import.meta.url)('typescript'));
/**
 * The expression inside brackets and type-only wrappers: `(x as string)!` is
 * `x`. Of `(a, b)` it is `b`, the value the whole has: Vite reads through it.
 */
const bare = (tsc, node) => {
    let inner = node;
    for (;;) {
        if (tsc.isParenthesizedExpression(inner) ||
            tsc.isAsExpression(inner) ||
            tsc.isNonNullExpression(inner) ||
            tsc.isSatisfiesExpression(inner) ||
            tsc.isTypeAssertionExpression(inner)) {
            inner = inner.expression;
        }
        else if (tsc.isBinaryExpression(inner) && inner.operatorToken.kind === tsc.SyntaxKind.CommaToken)
            inner = inner.right;
        else
            return inner;
    }
};
/** Paths one call takes at most from `a ? b : c`; past that the rest counts as a variable. */
const BRANCHES = 64;
/**
 * The paths a call can take: one, or each end of `ok ? './a' : './b'`. Vite
 * and esbuild bundle both ends, as two calls.
 */
const branches = (tsc, expression) => {
    const out = [];
    const todo = [expression];
    while (todo.length > 0) {
        const node = bare(tsc, todo.pop());
        if (tsc.isConditionalExpression(node) && out.length + todo.length < BRANCHES)
            todo.push(node.whenFalse, node.whenTrue);
        else
            out.push(node);
    }
    return out;
};
/** Neighbouring pieces joined and empty ones dropped: `['./a/', '', null, null, '.ts']` is `['./a/', null, '.ts']`. */
const tidy = (parts) => {
    const out = [];
    for (const part of parts) {
        if (part === '')
            continue;
        const last = out.at(-1);
        if (part === null) {
            if (out.length === 0 || last !== null)
                out.push(null);
        }
        else if (typeof last === 'string')
            out[out.length - 1] = last + part;
        else
            out.push(part);
    }
    return out;
};
/** A path expression as pieces: strings, templates and `+` are read, anything else is a variable. */
const partsOf = (tsc, expression) => {
    const node = bare(tsc, expression);
    if (tsc.isStringLiteralLike(node))
        return [node.text];
    if (tsc.isTemplateExpression(node))
        return [node.head.text, ...node.templateSpans.flatMap((span) => [null, span.literal.text])];
    if (tsc.isBinaryExpression(node) && node.operatorToken.kind === tsc.SyntaxKind.PlusToken)
        return [...partsOf(tsc, node.left), ...partsOf(tsc, node.right)];
    return [null];
};
const isImportMeta = (tsc, node) => tsc.isMetaProperty(node) && node.keywordToken === tsc.SyntaxKind.ImportKeyword && node.name.text === 'meta';
/** Walks one parsed text into `out`. */
const collect = (tsc, source, where, out) => {
    const first = where.first === true;
    const markup = first || where.hidden === true;
    const from = where.from === undefined ? {} : { from: where.from };
    const at = (node) => where.index ?? where.offset + node.getStart(source);
    const literal = (node) => (node && tsc.isStringLiteralLike(node) ? node.text : null);
    const spec = (node, value, hidden = markup) => {
        if (value !== null)
            out.specs.push({ index: at(node), spec: value, hidden, ...from });
    };
    // A list instead of recursion: a file can nest deeper than the call stack.
    const todo = [source];
    while (todo.length > 0) {
        const node = todo.pop();
        tsc.forEachChild(node, (child) => {
            todo.push(child);
        });
        if (tsc.isCallExpression(node)) {
            const callee = node.expression;
            const argument = node.arguments[0];
            if (!argument)
                continue;
            const imports = callee.kind === tsc.SyntaxKind.ImportKeyword;
            if (first && !(imports && node.getStart(source) === 0))
                continue;
            if (imports || (tsc.isIdentifier(callee) && callee.text === 'require')) {
                for (const path of branches(tsc, argument)) {
                    const whole = literal(path);
                    // The base scan reads a string that stands alone, not one inside brackets, a cast or a choice.
                    if (whole !== null)
                        spec(node, whole, markup || path !== argument);
                    else {
                        out.computed.push({
                            index: at(node),
                            call: imports ? 'import' : 'require',
                            written: path.getText(source).replace(/\s+/g, ' ').slice(0, 60),
                            parts: tidy(partsOf(tsc, path)),
                            ...from,
                        });
                    }
                }
            }
            else if (tsc.isPropertyAccessExpression(callee) && isImportMeta(tsc, callee.expression) && /^glob(Eager)?$/.test(callee.name.text)) {
                const list = bare(tsc, argument);
                const written = tsc.isArrayLiteralExpression(list) ? list.elements.map((element) => literal(bare(tsc, element))) : [literal(list)];
                const patterns = written.filter((pattern) => pattern !== null);
                if (patterns.length === 0)
                    continue;
                // `{ base: '../content' }`: the folder relative patterns start from.
                const options = node.arguments[1] ? bare(tsc, node.arguments[1]) : null;
                let base;
                for (const property of options && tsc.isObjectLiteralExpression(options) ? options.properties : []) {
                    const name = property.name && (tsc.isIdentifier(property.name) || tsc.isStringLiteralLike(property.name)) ? property.name.text : null;
                    if (name === 'base')
                        base = tsc.isPropertyAssignment(property) ? literal(bare(tsc, property.initializer)) : null;
                }
                out.globs.push(base === undefined || base === '' ? { index: at(node), patterns } : { index: at(node), patterns, base });
            }
        }
        else if (first)
            continue;
        else if (tsc.isImportDeclaration(node) || tsc.isExportDeclaration(node))
            spec(node, literal(node.moduleSpecifier));
        else if (tsc.isImportEqualsDeclaration(node))
            spec(node, tsc.isExternalModuleReference(node.moduleReference) ? literal(node.moduleReference.expression) : null);
        else if (tsc.isImportTypeNode(node))
            spec(node, tsc.isLiteralTypeNode(node.argument) ? literal(node.argument.literal) : null);
        else if (tsc.isNewExpression(node) && tsc.isIdentifier(node.expression) && node.expression.text === 'URL') {
            const [path, base] = node.arguments ?? [];
            if (!path || !base)
                continue;
            const start = bare(tsc, base);
            if (tsc.isPropertyAccessExpression(start) && start.name.text === 'url' && isImportMeta(tsc, start.expression)) {
                out.urls.push({ index: at(node), parts: tidy(partsOf(tsc, path)) });
            }
        }
    }
};
const blank = (text) => text.replace(/[^\n]/g, ' ');
/** `import()` calls read in the markup of one `.svelte` file, and how much text is parsed from each. */
const MARKUP_CALLS = 200;
const MARKUP_CALL_LENGTH = 2000;
/**
 * A `.svelte` file as two texts as long as the file: its script blocks, and
 * the markup around them with comments and styles blanked out.
 */
const splitMarkup = (text) => {
    let code = '';
    let markup = '';
    let last = 0;
    let jsx = false;
    for (const m of text.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)) {
        const open = m.index + m[0].indexOf('>') + 1;
        const close = open + m[2].length;
        code += blank(text.slice(last, open)) + text.slice(open, close);
        markup += text.slice(last, open) + blank(text.slice(open, close));
        last = close;
        if (/\blang\s*=\s*["']?[jt]sx\b/.test(m[1]))
            jsx = true;
    }
    code += blank(text.slice(last));
    markup += text.slice(last);
    markup = markup.replace(/<!--[\s\S]*?-->|<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, blank);
    return { code, markup, jsx };
};
let vue = null;
/** Vue's own compiler, loaded for the first `.vue` file: it reads a file the way the build does. */
const vueCompiler = () => (vue ??= createRequire(import.meta.url)('@vue/compiler-sfc'));
const ELEMENT = 1;
const INTERPOLATION = 5;
const ATTRIBUTE = 6;
const DIRECTIVE = 7;
/** The attributes Vue compiles into an import, by tag. The tag is taken as written: `<Image>` is a component, not `<image>`. */
const ASSET_ATTRIBUTES = new Map([
    ['img', ['src', 'srcset']],
    ['source', ['src', 'srcset']],
    ['video', ['src', 'poster']],
    ['image', ['href', 'xlink:href']],
    ['use', ['href', 'xlink:href']],
]);
/**
 * The path Vue imports for what such an attribute says, or null: a web
 * address, a data URL and `#id` stay as they are. Any other value is
 * imported in a build: beside the file, from the root, through an alias.
 */
const assetPath = (value) => {
    if (/^(https?:)?\/\//.test(value) || /^\s*data:/i.test(value) || value.startsWith('#'))
        return null;
    // `~` is the old way to say "resolve this as a module": `~@/assets/logo.png`.
    const path = (value.startsWith('~') ? value.slice(value[1] === '/' ? 2 : 1) : value).replace(/[?#].*$/, '');
    return path === '' ? null : path;
};
/**
 * What a Vue template loads: the code in it (`:is="() => import('./Lazy.vue')"`,
 * `{{ … }}`) and the files its image and media tags name. Read from Vue's own
 * tree, so `&#46;/logo.png` is `./logo.png` and a comment is no tag.
 */
const readTemplate = (tsc, root, where, out) => {
    const from = where.from === undefined ? {} : { from: where.from };
    const code = (piece) => {
        if (typeof piece !== 'object' || !piece.content || !/\bimport\b/.test(piece.content))
            return;
        const source = tsc.createSourceFile('template.ts', piece.content, tsc.ScriptTarget.Latest, false, tsc.ScriptKind.TS);
        collect(tsc, source, { offset: piece.loc.start.offset, hidden: true, ...where }, out);
    };
    // A list instead of recursion, last child first so the tree is read top to bottom.
    const todo = [];
    const queue = (nodes) => {
        for (let i = (nodes?.length ?? 0) - 1; i >= 0; i--)
            todo.push(nodes[i]);
    };
    queue(root.children);
    while (todo.length > 0) {
        const node = todo.pop();
        if (node.type === INTERPOLATION)
            code(node.content);
        if (node.type !== ELEMENT)
            continue;
        queue(node.children);
        const attributes = ASSET_ATTRIBUTES.get(node.tag ?? '');
        for (const prop of node.props ?? []) {
            if (prop.type === DIRECTIVE)
                code(prop.exp);
            if (prop.type !== ATTRIBUTE || !prop.value || !attributes?.includes(prop.name))
                continue;
            // `srcset` lists files, each with a size after it.
            const written = prop.name === 'srcset' ? prop.value.content.split(',').map((candidate) => candidate.trim().split(/\s+/)[0] ?? '') : [prop.value.content.trim()];
            for (const value of written) {
                const spec = assetPath(value);
                if (spec !== null)
                    out.specs.push({ index: where.index ?? node.loc.start.offset, spec, hidden: true, ...from });
            }
        }
    }
};
/** A `.vue` file, block by block, as Vue's compiler splits it. */
const readVue = (tsc, id, text, other, out) => {
    const compiler = vueCompiler();
    const { descriptor, errors } = compiler.parse(text, { filename: id, sourceMap: false });
    // A mistake in the markup (a tag left open) has a number; what Vue 3 no longer takes (`<template functional>`) has none.
    const broken = errors.find((error) => typeof error.code === 'number');
    if (broken)
        out.failed = `its markup doesn't parse: ${broken.message}`;
    for (const block of [descriptor.script, descriptor.scriptSetup]) {
        if (!block)
            continue;
        // `<script src="./logic.ts">`: the block is that file.
        if (typeof block.src === 'string')
            out.specs.push({ index: block.loc.start.offset, spec: block.src, hidden: true });
        const jsx = /^[jt]sx$/.test(block.lang ?? '');
        collect(tsc, tsc.createSourceFile(jsx ? 'script.tsx' : 'script.ts', block.content, tsc.ScriptTarget.Latest, false, jsx ? tsc.ScriptKind.TSX : tsc.ScriptKind.TS), { offset: block.loc.start.offset }, out);
    }
    // `<i18n src="./en.yaml">`: a block of the project's own, kept in another file.
    for (const block of descriptor.customBlocks) {
        if (typeof block.src === 'string')
            out.specs.push({ index: block.loc.start.offset, spec: block.src, hidden: true });
    }
    const template = descriptor.template;
    if (!template)
        return;
    const index = template.loc.start.offset;
    const plain = !template.lang || template.lang === 'html';
    if (!plain)
        out.failed ??= `its template is written in ${template.lang}, which the map doesn't read`;
    if (typeof template.src !== 'string') {
        if (plain && template.ast)
            readTemplate(tsc, template.ast, {}, out);
        return;
    }
    // `<template src="./page.html">`: the template is that file, and its paths start there.
    out.specs.push({ index, spec: template.src, hidden: true });
    if (!plain)
        return;
    const file = other?.(template.src) ?? null;
    if (file === null) {
        out.failed ??= `its template is in ${template.src}, which couldn't be read`;
        return;
    }
    const kept = compiler.parse(`<template>${file.text}</template>`, { filename: file.id, sourceMap: false }).descriptor.template;
    if (kept?.ast)
        readTemplate(tsc, kept.ast, { from: file.id, index }, out);
};
const EMPTY = { specs: [], computed: [], globs: [], urls: [], failed: null };
/**
 * What the file loads: see `Loads`. Other kinds of file, and text with
 * nothing to find, come back empty. A `.vue` file is read with Vue's own
 * compiler: its script blocks whole, the code and the image and media tags
 * of its template, and the template it keeps in another file, which `other`
 * reads. In a `.svelte` file, the script blocks and each `import()` in the
 * markup. Style blocks aren't read.
 */
export const loadsOf = (id, text, other) => {
    if (!isJsLike(id))
        return EMPTY;
    const isVue = id.endsWith('.vue');
    // `\u`: an identifier can be written with escapes (`new \u0055RL(…)`). In a `.vue` file a path can be spelled with entities.
    if (!isVue && !/\bimport\b|\brequire\b|\bfrom\b|\bURL\b|\\u/.test(text))
        return EMPTY;
    const out = { specs: [], computed: [], globs: [], urls: [], failed: null };
    try {
        const tsc = typescript();
        const parse = (name, code, kind) => tsc.createSourceFile(name, code, tsc.ScriptTarget.Latest, false, kind);
        if (isVue)
            readVue(tsc, id, text, other, out);
        else if (id.endsWith('.svelte')) {
            const { code, markup, jsx } = splitMarkup(text);
            collect(tsc, parse(jsx ? 'script.tsx' : 'script.ts', code, jsx ? tsc.ScriptKind.TSX : tsc.ScriptKind.TS), { offset: 0 }, out);
            let calls = 0;
            for (const m of markup.matchAll(/(?<![.\w$@])import\s*\(/g)) {
                if (++calls > MARKUP_CALLS) {
                    out.failed = `more than ${MARKUP_CALLS} import() calls in its markup: the rest weren't read`;
                    break;
                }
                collect(tsc, parse('markup.ts', markup.slice(m.index, m.index + MARKUP_CALL_LENGTH), tsc.ScriptKind.TS), { offset: m.index, first: true }, out);
            }
        }
        else {
            // JS may hold JSX; in a .ts file `<T>x` is a cast, so JSX is read only where the extension says so.
            const kind = /\.[cm]?ts$/.test(id) ? tsc.ScriptKind.TS : /\.tsx$/.test(id) ? tsc.ScriptKind.TSX : tsc.ScriptKind.JSX;
            collect(tsc, parse(id, text, kind), { offset: 0 }, out);
        }
    }
    catch (error) {
        // The parser recurses: code nested thousands deep runs it out of stack.
        out.failed = error instanceof RangeError ? 'nested too deep to parse' : String(error).slice(0, 200);
    }
    const byIndex = (a, b) => a.index - b.index;
    out.specs.sort(byIndex);
    out.computed.sort(byIndex);
    out.globs.sort(byIndex);
    out.urls.sort(byIndex);
    return out;
};
/** The gap for a file whose code `loadsOf` couldn't read. */
export const unreadLoads = (id, failed) => ({
    kind: 'unreadable-file',
    level: 'warning',
    file: id,
    detail: `its code wasn't read for import(), import.meta.glob and new URL: ${failed}`,
});
