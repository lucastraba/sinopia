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
/** The expression inside brackets and type-only wrappers: `(x as string)!` is `x`. */
const bare = (tsc, node) => {
    let inner = node;
    while (tsc.isParenthesizedExpression(inner) ||
        tsc.isAsExpression(inner) ||
        tsc.isNonNullExpression(inner) ||
        tsc.isSatisfiesExpression(inner) ||
        tsc.isTypeAssertionExpression(inner)) {
        inner = inner.expression;
    }
    return inner;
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
/**
 * Walks one parsed text into `out`. `offset` is where the text starts in the
 * file. With `first`, only an `import()` that starts the text counts: the
 * text is a piece of markup cut at that call.
 */
const collect = (tsc, source, offset, first, out) => {
    const at = (node) => offset + node.getStart(source);
    const literal = (node) => (node && tsc.isStringLiteralLike(node) ? node.text : null);
    const spec = (node, value) => {
        if (value !== null)
            out.specs.push({ index: at(node), spec: value, markup: first });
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
                const path = bare(tsc, argument);
                const whole = literal(path);
                if (whole !== null)
                    spec(node, whole);
                else {
                    out.computed.push({
                        index: at(node),
                        call: imports ? 'import' : 'require',
                        written: argument.getText(source).replace(/\s+/g, ' ').slice(0, 60),
                        parts: tidy(partsOf(tsc, path)),
                    });
                }
            }
            else if (tsc.isPropertyAccessExpression(callee) && isImportMeta(tsc, callee.expression) && /^glob(Eager)?$/.test(callee.name.text)) {
                const list = bare(tsc, argument);
                const written = tsc.isArrayLiteralExpression(list) ? list.elements.map((element) => literal(bare(tsc, element))) : [literal(list)];
                const patterns = written.filter((pattern) => pattern !== null);
                if (patterns.length > 0)
                    out.globs.push({ index: at(node), patterns });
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
            const from = bare(tsc, base);
            if (tsc.isPropertyAccessExpression(from) && from.name.text === 'url' && isImportMeta(tsc, from.expression)) {
                out.urls.push({ index: at(node), parts: tidy(partsOf(tsc, path)) });
            }
        }
    }
};
const blank = (text) => text.replace(/[^\n]/g, ' ');
/** `import()` calls read in the markup of one file, and how much text is parsed from each. */
const MARKUP_CALLS = 200;
const MARKUP_CALL_LENGTH = 2000;
/** The attributes Vue compiles into an import when their value is a path, by tag. */
const ASSET_ATTRIBUTES = {
    img: ['src', 'srcset'],
    source: ['src', 'srcset'],
    video: ['src', 'poster'],
    image: ['href', 'xlink:href'],
    use: ['href', 'xlink:href'],
};
/** Tags read for them in one file, and how far into each tag. */
const ASSET_TAGS = 1000;
const ASSET_TAG_LENGTH = 2000;
/**
 * The files the tags of a Vue template name: `<img src="./logo.png">`,
 * `<video poster="@/assets/still.jpg">`. Only a plain attribute counts, not
 * a bound one (`:src="logo"`), and only a path: relative, from the root, or
 * through an alias.
 */
const assetSpecs = (markup) => {
    const specs = [];
    let tags = 0;
    for (const m of markup.matchAll(/<(img|source|video|image|use)(?=[\s/>])/gi)) {
        if (++tags > ASSET_TAGS)
            return { specs, cut: true };
        const attributes = ASSET_ATTRIBUTES[m[1].toLowerCase()];
        // Up to the tag's end; a quoted value may hold a `>`.
        const tag = /^(?:"[^"]*"|'[^']*'|[^>"'])*/.exec(markup.slice(m.index + m[0].length, m.index + ASSET_TAG_LENGTH))?.[0] ?? '';
        for (const a of tag.matchAll(/(?<=\s)([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g)) {
            const name = a[1].toLowerCase();
            if (!attributes.includes(name))
                continue;
            const value = a[2] ?? a[3] ?? a[4] ?? '';
            // `srcset` lists files, each with a size after it.
            const written = name === 'srcset' ? value.split(',').map((candidate) => candidate.trim().split(/\s+/)[0] ?? '') : [value.trim()];
            for (const path of written) {
                // `~` is the old way to say "resolve this as a module": `~@/assets/logo.png`.
                const spec = path.replace(/^~\/?/, '').replace(/[?#].*$/, '');
                if (/^(\.{1,2}\/|\/(?!\/)|@)/.test(path.replace(/^~\/?/, '')) && spec !== '')
                    specs.push({ index: m.index, spec });
            }
        }
    }
    return { specs, cut: false };
};
/**
 * A `.vue` or `.svelte` file as two texts as long as the file: its script
 * blocks, and the markup around them with comments and styles blanked out.
 */
const splitMarkup = (text) => {
    let code = '';
    let markup = '';
    let last = 0;
    let jsx = false;
    const sources = [];
    for (const m of text.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)) {
        const open = m.index + m[0].indexOf('>') + 1;
        const close = open + m[2].length;
        code += blank(text.slice(last, open)) + text.slice(open, close);
        markup += text.slice(last, open) + blank(text.slice(open, close));
        last = close;
        const attributes = m[1];
        if (/\blang\s*=\s*["']?[jt]sx\b/.test(attributes))
            jsx = true;
        // `<script src="./logic.ts">`: the block is that file.
        const src = /\bsrc\s*=\s*["']([^"']+)["']/.exec(attributes);
        if (src)
            sources.push({ index: m.index, spec: src[1] });
    }
    code += blank(text.slice(last));
    markup += text.slice(last);
    markup = markup.replace(/<!--[\s\S]*?-->|<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, blank);
    return { code, markup, jsx, sources };
};
const EMPTY = { specs: [], computed: [], globs: [], urls: [], failed: null };
/**
 * What the file loads: see `Loads`. Other kinds of file, and text with
 * nothing to find, come back empty. In a `.vue` or `.svelte` file the script
 * blocks are read whole; in the markup, each `import()`, and in `.vue` the
 * files its image and media tags name. Style blocks aren't read.
 */
export const loadsOf = (id, text) => {
    // `\u`: an identifier can be written with escapes (`new \u0055RL(…)`).
    if (!isJsLike(id) || !/\bimport\b|\brequire\b|\bfrom\b|\bURL\b|\\u|<script\b|<(img|source|video|image|use)\b/i.test(text))
        return EMPTY;
    const out = { specs: [], computed: [], globs: [], urls: [], failed: null };
    try {
        const tsc = typescript();
        const parse = (name, code, kind) => tsc.createSourceFile(name, code, tsc.ScriptTarget.Latest, false, kind);
        if (/\.(vue|svelte)$/.test(id)) {
            const { code, markup, jsx, sources } = splitMarkup(text);
            collect(tsc, parse(jsx ? 'script.tsx' : 'script.ts', code, jsx ? tsc.ScriptKind.TSX : tsc.ScriptKind.TS), 0, false, out);
            for (const source of sources)
                out.specs.push({ ...source, markup: true });
            let calls = 0;
            for (const m of markup.matchAll(/(?<![.\w$@])import\s*\(/g)) {
                if (++calls > MARKUP_CALLS) {
                    out.failed = `more than ${MARKUP_CALLS} import() calls in its markup: the rest weren't read`;
                    break;
                }
                collect(tsc, parse('markup.ts', markup.slice(m.index, m.index + MARKUP_CALL_LENGTH), tsc.ScriptKind.TS), m.index, true, out);
            }
            if (id.endsWith('.vue')) {
                const assets = assetSpecs(markup);
                for (const asset of assets.specs)
                    out.specs.push({ ...asset, markup: true });
                if (assets.cut)
                    out.failed ??= `more than ${ASSET_TAGS} image and media tags in its markup: the rest weren't read`;
            }
        }
        else {
            // JS may hold JSX; in a .ts file `<T>x` is a cast, so JSX is read only where the extension says so.
            const kind = /\.[cm]?ts$/.test(id) ? tsc.ScriptKind.TS : /\.tsx$/.test(id) ? tsc.ScriptKind.TSX : tsc.ScriptKind.JSX;
            collect(tsc, parse(id, text, kind), 0, false, out);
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
