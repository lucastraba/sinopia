import { createRequire } from 'node:module';
import { posix } from 'node:path';
import type * as VueCompiler from '@vue/compiler-sfc';
import type ts from 'typescript';

// What a JS/TS file loads, read from its syntax tree with TypeScript's parser
// (sinopia has it for the base scan). A search of the text gets these wrong:
// an import written inside a string, a path split over lines, `\x72` for an `r`.

/** A path put together in code: its fixed pieces, `null` where a variable stands. `` `./pages/${name}.vue` `` is `['./pages/', null, '.vue']`. */
export type PathParts = (string | null)[];

export interface Loads {
  /**
   * Specifiers written whole: `import … from 'x'`, `export … from 'x'`,
   * `import('x')`, `require('x')`, `import('x').Type`. `hidden`: one the base
   * scan doesn't read. It sits in the markup of a `.vue` or `.svelte` file
   * (an `import()`, `<script src>`, and in `.vue` a file a tag names, which
   * Vue compiles into an import: `<img src="./logo.png">`), or its string is
   * wrapped: `import('./a' as string)`, `require(ok ? './a' : './b')`.
   * `from`: the file the path starts from when that isn't this one, which is
   * the template a `.vue` file keeps in another file (`<template src>`).
   */
  specs: { index: number; spec: string; hidden: boolean; from?: string }[];
  /** `import()` and `require()` whose path is put together: `` import(`./pages/${name}.vue`) ``, `require('./plugins/' + name)`. */
  computed: { index: number; call: 'import' | 'require'; written: string; parts: PathParts; from?: string }[];
  /**
   * `import.meta.glob(…)`: the patterns of each call, `!` on the ones left
   * out. `base`: the folder its `base` option names, which relative patterns
   * start from; null when the option isn't a plain string.
   */
  globs: { index: number; patterns: string[]; base?: string | null }[];
  /** `new URL(path, import.meta.url)`: the file Vite bundles for it, and a Node script reads. */
  urls: { index: number; parts: PathParts }[];
  /** Why the code couldn't be read, when it couldn't. */
  failed: string | null;
}

/** Another file of the repo, named from the one being read: its id and text, or null when it can't be read. */
export type ReadOther = (spec: string) => { id: string; text: string } | null;

const JS_LIKE = /\.(m|c)?[jt]sx?$|\.vue$|\.svelte$/;

/** Files `loadsOf` reads: JS and TS in every spelling, `.vue`, `.svelte`. */
export const isJsLike = (id: string): boolean => JS_LIKE.test(id);

/** Stands where a variable does, in a path on its way through the resolver. */
const MARK = '\uE000';

/** The path as one string, the mark where a variable stands. `?raw` and `#hash` go; a leading `#` is an alias. */
export const marked = (parts: PathParts): string => parts.map((part) => part ?? MARK).join('').replace(/(?!^)[?#].*$/, '');

/** The path as a person reads it: `./pages/*.vue`. */
export const shown = (parts: PathParts): string => marked(parts).replaceAll(MARK, '*');

/**
 * Matches the files a marked, resolved path can name. A variable stands for
 * anything but a slash. With `deep`, one right after a slash stands for
 * folders too: esbuild bundles `` import(`./tools/${name}.mjs`) `` as
 * `./tools/**\/*.mjs`, while Vite stops at the folder.
 */
export const markedToRegExp = (path: string, deep: boolean): RegExp => {
  const pieces = path.split(MARK);
  let source = '';
  pieces.forEach((piece, i) => {
    source += piece.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
    if (i === pieces.length - 1) return;
    source += deep && (piece.endsWith('/') || (i === 0 && piece === '')) ? '(?:[^/]*/)*[^/]*' : '[^/]*';
  });
  return new RegExp(`^${source}$`);
};

/**
 * A URL path as Node reads it from disk: `item%20list.yaml` is the file
 * `item list.yaml`. Null when nothing changes, or when Node refuses the path
 * (an encoded slash, a broken escape).
 */
const decoded = (path: string): string | null => {
  if (!path.includes('%') || /%2f|%5c/i.test(path)) return null;
  try {
    const plain = decodeURIComponent(path);
    return plain === path ? null : plain;
  } catch {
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
export const urlPaths = (from: string, parts: PathParts, pathOf: (from: string, spec: string) => string | null): string[] => {
  const spec = marked(parts);
  const out: string[] = [];
  const beside = posix.normalize(posix.join(posix.dirname(from), spec));
  // With a variable, Vite turns the path into a glob, and a glob can't be bare.
  if (!spec.startsWith('/') && !beside.startsWith('../') && (spec.startsWith('.') || !parts.includes(null))) out.push(beside);
  if (!spec.startsWith('.')) {
    const through = pathOf(from, spec);
    if (through !== null && !out.includes(through)) out.push(through);
  }
  for (const path of [...out]) {
    const plain = decoded(path);
    if (plain !== null && !out.includes(plain)) out.push(plain);
  }
  return out;
};

let compiler: typeof ts | null = null;
/** TypeScript, loaded when the first file needs it: the base scan has it in memory by then. */
const typescript = (): typeof ts => (compiler ??= createRequire(import.meta.url)('typescript') as typeof ts);

/**
 * The expression inside brackets and type-only wrappers: `(x as string)!` is
 * `x`. Of `(a, b)` it is `b`, the value the whole has: Vite reads through it.
 */
const bare = (tsc: typeof ts, node: ts.Node): ts.Node => {
  let inner = node;
  for (;;) {
    if (
      tsc.isParenthesizedExpression(inner) ||
      tsc.isAsExpression(inner) ||
      tsc.isNonNullExpression(inner) ||
      tsc.isSatisfiesExpression(inner) ||
      tsc.isTypeAssertionExpression(inner)
    ) {
      inner = inner.expression;
    } else if (tsc.isBinaryExpression(inner) && inner.operatorToken.kind === tsc.SyntaxKind.CommaToken) inner = inner.right;
    else return inner;
  }
};

/** Paths one call takes at most from `a ? b : c`; past that the rest counts as a variable. */
const BRANCHES = 64;

/**
 * The paths a call can take: one, or each end of `ok ? './a' : './b'`. Vite
 * and esbuild bundle both ends, as two calls.
 */
const branches = (tsc: typeof ts, expression: ts.Node): ts.Node[] => {
  const out: ts.Node[] = [];
  const todo = [expression];
  while (todo.length > 0) {
    const node = bare(tsc, todo.pop() as ts.Node);
    if (tsc.isConditionalExpression(node) && out.length + todo.length < BRANCHES) todo.push(node.whenFalse, node.whenTrue);
    else out.push(node);
  }
  return out;
};

/** Neighbouring pieces joined and empty ones dropped: `['./a/', '', null, null, '.ts']` is `['./a/', null, '.ts']`. */
const tidy = (parts: PathParts): PathParts => {
  const out: PathParts = [];
  for (const part of parts) {
    if (part === '') continue;
    const last = out.at(-1);
    if (part === null) {
      if (out.length === 0 || last !== null) out.push(null);
    } else if (typeof last === 'string') out[out.length - 1] = last + part;
    else out.push(part);
  }
  return out;
};

/** A path expression as pieces: strings, templates and `+` are read, anything else is a variable. */
const partsOf = (tsc: typeof ts, expression: ts.Node): PathParts => {
  const node = bare(tsc, expression);
  if (tsc.isStringLiteralLike(node)) return [node.text];
  if (tsc.isTemplateExpression(node)) return [node.head.text, ...node.templateSpans.flatMap((span) => [null, span.literal.text])];
  if (tsc.isBinaryExpression(node) && node.operatorToken.kind === tsc.SyntaxKind.PlusToken) return [...partsOf(tsc, node.left), ...partsOf(tsc, node.right)];
  return [null];
};

const isImportMeta = (tsc: typeof ts, node: ts.Node): boolean =>
  tsc.isMetaProperty(node) && node.keywordToken === tsc.SyntaxKind.ImportKeyword && node.name.text === 'meta';

/** Where a parsed text sits, and how what it loads is recorded. */
interface Where {
  /** Where the text starts in the file. */
  offset: number;
  /** Only an `import()` that starts the text counts: the text is a piece of markup cut at that call. */
  first?: boolean;
  /** The text is markup, which the base scan doesn't read. */
  hidden?: boolean;
  /** The file paths start from, when the text comes from another file. */
  from?: string;
  /** The place to report for everything found, when the text comes from another file. */
  index?: number;
}

/** Walks one parsed text into `out`. */
const collect = (tsc: typeof ts, source: ts.SourceFile, where: Where, out: Loads): void => {
  const first = where.first === true;
  const markup = first || where.hidden === true;
  const from = where.from === undefined ? {} : { from: where.from };
  const at = (node: ts.Node) => where.index ?? where.offset + node.getStart(source);
  const literal = (node: ts.Node | undefined): string | null => (node && tsc.isStringLiteralLike(node) ? node.text : null);
  const spec = (node: ts.Node, value: string | null, hidden = markup) => {
    if (value !== null) out.specs.push({ index: at(node), spec: value, hidden, ...from });
  };
  // A list instead of recursion: a file can nest deeper than the call stack.
  const todo: ts.Node[] = [source];
  while (todo.length > 0) {
    const node = todo.pop() as ts.Node;
    tsc.forEachChild(node, (child) => {
      todo.push(child);
    });
    if (tsc.isCallExpression(node)) {
      const callee = node.expression;
      const argument = node.arguments[0];
      if (!argument) continue;
      const imports = callee.kind === tsc.SyntaxKind.ImportKeyword;
      if (first && !(imports && node.getStart(source) === 0)) continue;
      if (imports || (tsc.isIdentifier(callee) && callee.text === 'require')) {
        for (const path of branches(tsc, argument)) {
          const whole = literal(path);
          // The base scan reads a string that stands alone, not one inside brackets, a cast or a choice.
          if (whole !== null) spec(node, whole, markup || path !== argument);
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
      } else if (tsc.isPropertyAccessExpression(callee) && isImportMeta(tsc, callee.expression) && /^glob(Eager)?$/.test(callee.name.text)) {
        const list = bare(tsc, argument);
        const written = tsc.isArrayLiteralExpression(list) ? list.elements.map((element) => literal(bare(tsc, element))) : [literal(list)];
        const patterns = written.filter((pattern): pattern is string => pattern !== null);
        if (patterns.length === 0) continue;
        // `{ base: '../content' }`: the folder relative patterns start from.
        const options = node.arguments[1] ? bare(tsc, node.arguments[1]) : null;
        let base: string | null | undefined;
        for (const property of options && tsc.isObjectLiteralExpression(options) ? options.properties : []) {
          const name = property.name && (tsc.isIdentifier(property.name) || tsc.isStringLiteralLike(property.name)) ? property.name.text : null;
          if (name === 'base') base = tsc.isPropertyAssignment(property) ? literal(bare(tsc, property.initializer)) : null;
        }
        out.globs.push(base === undefined || base === '' ? { index: at(node), patterns } : { index: at(node), patterns, base });
      }
    } else if (first) continue;
    else if (tsc.isImportDeclaration(node) || tsc.isExportDeclaration(node)) spec(node, literal(node.moduleSpecifier));
    else if (tsc.isImportEqualsDeclaration(node)) spec(node, tsc.isExternalModuleReference(node.moduleReference) ? literal(node.moduleReference.expression) : null);
    else if (tsc.isImportTypeNode(node)) spec(node, tsc.isLiteralTypeNode(node.argument) ? literal(node.argument.literal) : null);
    else if (tsc.isNewExpression(node) && tsc.isIdentifier(node.expression) && node.expression.text === 'URL') {
      const [path, base] = node.arguments ?? [];
      if (!path || !base) continue;
      const start = bare(tsc, base);
      if (tsc.isPropertyAccessExpression(start) && start.name.text === 'url' && isImportMeta(tsc, start.expression)) {
        out.urls.push({ index: at(node), parts: tidy(partsOf(tsc, path)) });
      }
    }
  }
};

const blank = (text: string): string => text.replace(/[^\n]/g, ' ');

/** `import()` calls read in the markup of one `.svelte` file, and how much text is parsed from each. */
const MARKUP_CALLS = 200;
const MARKUP_CALL_LENGTH = 2000;

/**
 * A `.svelte` file as two texts as long as the file: its script blocks, and
 * the markup around them with comments and styles blanked out.
 */
const splitMarkup = (text: string): { code: string; markup: string; jsx: boolean } => {
  let code = '';
  let markup = '';
  let last = 0;
  let jsx = false;
  for (const m of text.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)) {
    const open = m.index + m[0].indexOf('>') + 1;
    const close = open + (m[2] as string).length;
    code += blank(text.slice(last, open)) + text.slice(open, close);
    markup += text.slice(last, open) + blank(text.slice(open, close));
    last = close;
    if (/\blang\s*=\s*["']?[jt]sx\b/.test(m[1] as string)) jsx = true;
  }
  code += blank(text.slice(last));
  markup += text.slice(last);
  markup = markup.replace(/<!--[\s\S]*?-->|<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, blank);
  return { code, markup, jsx };
};

let vue: typeof VueCompiler | null = null;
/** Vue's own compiler, loaded for the first `.vue` file: it reads a file the way the build does. */
const vueCompiler = (): typeof VueCompiler => (vue ??= createRequire(import.meta.url)('@vue/compiler-sfc') as typeof VueCompiler);

/** What the walk reads of a node in the tree Vue's compiler makes of a template. */
interface TemplateNode {
  type: number;
  loc: { start: { offset: number } };
  tag?: string;
  props?: { type: number; name: string; value?: { content: string }; exp?: TemplateCode }[];
  children?: TemplateNode[];
  content?: TemplateCode | string;
}
/** A piece of code in a template: `{{ … }}`, or the value of `:is="…"`. */
interface TemplateCode {
  content?: string;
  loc: { start: { offset: number } };
}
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
const assetPath = (value: string): string | null => {
  if (/^(https?:)?\/\//.test(value) || /^\s*data:/i.test(value) || value.startsWith('#')) return null;
  // `~` is the old way to say "resolve this as a module": `~@/assets/logo.png`.
  const path = (value.startsWith('~') ? value.slice(value[1] === '/' ? 2 : 1) : value).replace(/[?#].*$/, '');
  return path === '' ? null : path;
};

/**
 * What a Vue template loads: the code in it (`:is="() => import('./Lazy.vue')"`,
 * `{{ … }}`) and the files its image and media tags name. Read from Vue's own
 * tree, so `&#46;/logo.png` is `./logo.png` and a comment is no tag.
 */
const readTemplate = (tsc: typeof ts, root: TemplateNode, where: { from?: string; index?: number }, out: Loads): void => {
  const from = where.from === undefined ? {} : { from: where.from };
  const code = (piece: TemplateCode | string | undefined) => {
    if (typeof piece !== 'object' || !piece.content || !/\bimport\b/.test(piece.content)) return;
    const source = tsc.createSourceFile('template.ts', piece.content, tsc.ScriptTarget.Latest, false, tsc.ScriptKind.TS);
    collect(tsc, source, { offset: piece.loc.start.offset, hidden: true, ...where }, out);
  };
  // A list instead of recursion, last child first so the tree is read top to bottom.
  const todo: TemplateNode[] = [];
  const queue = (nodes: TemplateNode[] | undefined) => {
    for (let i = (nodes?.length ?? 0) - 1; i >= 0; i--) todo.push((nodes as TemplateNode[])[i] as TemplateNode);
  };
  queue(root.children);
  while (todo.length > 0) {
    const node = todo.pop() as TemplateNode;
    if (node.type === INTERPOLATION) code(node.content);
    if (node.type !== ELEMENT) continue;
    queue(node.children);
    const attributes = ASSET_ATTRIBUTES.get(node.tag ?? '');
    for (const prop of node.props ?? []) {
      if (prop.type === DIRECTIVE) code(prop.exp);
      if (prop.type !== ATTRIBUTE || !prop.value || !attributes?.includes(prop.name)) continue;
      // `srcset` lists files, each with a size after it.
      const written = prop.name === 'srcset' ? prop.value.content.split(',').map((candidate) => candidate.trim().split(/\s+/)[0] ?? '') : [prop.value.content.trim()];
      for (const value of written) {
        const spec = assetPath(value);
        if (spec !== null) out.specs.push({ index: where.index ?? node.loc.start.offset, spec, hidden: true, ...from });
      }
    }
  }
};

/** A `.vue` file, block by block, as Vue's compiler splits it. */
const readVue = (tsc: typeof ts, id: string, text: string, other: ReadOther | undefined, out: Loads): void => {
  const compiler = vueCompiler();
  const { descriptor, errors } = compiler.parse(text, { filename: id, sourceMap: false });
  // A mistake in the markup (a tag left open) has a number; what Vue 3 no longer takes (`<template functional>`) has none.
  const broken = errors.find((error) => typeof (error as { code?: unknown }).code === 'number');
  if (broken) out.failed = `its markup doesn't parse: ${broken.message}`;
  for (const block of [descriptor.script, descriptor.scriptSetup]) {
    if (!block) continue;
    // `<script src="./logic.ts">`: the block is that file.
    if (typeof block.src === 'string') out.specs.push({ index: block.loc.start.offset, spec: block.src, hidden: true });
    const jsx = /^[jt]sx$/.test(block.lang ?? '');
    collect(tsc, tsc.createSourceFile(jsx ? 'script.tsx' : 'script.ts', block.content, tsc.ScriptTarget.Latest, false, jsx ? tsc.ScriptKind.TSX : tsc.ScriptKind.TS), { offset: block.loc.start.offset }, out);
  }
  // `<i18n src="./en.yaml">`: a block of the project's own, kept in another file.
  for (const block of descriptor.customBlocks) {
    if (typeof block.src === 'string') out.specs.push({ index: block.loc.start.offset, spec: block.src, hidden: true });
  }
  const template = descriptor.template;
  if (!template) return;
  const index = template.loc.start.offset;
  const plain = !template.lang || template.lang === 'html';
  if (!plain) out.failed ??= `its template is written in ${template.lang}, which the map doesn't read`;
  if (typeof template.src !== 'string') {
    if (plain && template.ast) readTemplate(tsc, template.ast as unknown as TemplateNode, {}, out);
    return;
  }
  // `<template src="./page.html">`: the template is that file, and its paths start there.
  out.specs.push({ index, spec: template.src, hidden: true });
  if (!plain) return;
  const file = other?.(template.src) ?? null;
  if (file === null) {
    out.failed ??= `its template is in ${template.src}, which couldn't be read`;
    return;
  }
  const kept = compiler.parse(`<template>${file.text}</template>`, { filename: file.id, sourceMap: false }).descriptor.template;
  if (kept?.ast) readTemplate(tsc, kept.ast as unknown as TemplateNode, { from: file.id, index }, out);
};

const EMPTY: Loads = { specs: [], computed: [], globs: [], urls: [], failed: null };

/**
 * What the file loads: see `Loads`. Other kinds of file, and text with
 * nothing to find, come back empty. A `.vue` file is read with Vue's own
 * compiler: its script blocks whole, the code and the image and media tags
 * of its template, and the template it keeps in another file, which `other`
 * reads. In a `.svelte` file, the script blocks and each `import()` in the
 * markup. Style blocks aren't read.
 */
export const loadsOf = (id: string, text: string, other?: ReadOther): Loads => {
  if (!isJsLike(id)) return EMPTY;
  const isVue = id.endsWith('.vue');
  // `\u`: an identifier can be written with escapes (`new \u0055RL(…)`). In a `.vue` file a path can be spelled with entities.
  if (!isVue && !/\bimport\b|\brequire\b|\bfrom\b|\bURL\b|\\u/.test(text)) return EMPTY;
  const out: Loads = { specs: [], computed: [], globs: [], urls: [], failed: null };
  try {
    const tsc = typescript();
    const parse = (name: string, code: string, kind: ts.ScriptKind) => tsc.createSourceFile(name, code, tsc.ScriptTarget.Latest, false, kind);
    if (isVue) readVue(tsc, id, text, other, out);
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
    } else {
      // JS may hold JSX; in a .ts file `<T>x` is a cast, so JSX is read only where the extension says so.
      const kind = /\.[cm]?ts$/.test(id) ? tsc.ScriptKind.TS : /\.tsx$/.test(id) ? tsc.ScriptKind.TSX : tsc.ScriptKind.JSX;
      collect(tsc, parse(id, text, kind), { offset: 0 }, out);
    }
  } catch (error) {
    // The parser recurses: code nested thousands deep runs it out of stack.
    out.failed = error instanceof RangeError ? 'nested too deep to parse' : String(error).slice(0, 200);
  }
  const byIndex = (a: { index: number }, b: { index: number }) => a.index - b.index;
  out.specs.sort(byIndex);
  out.computed.sort(byIndex);
  out.globs.sort(byIndex);
  out.urls.sort(byIndex);
  return out;
};

/** The gap for a file whose code `loadsOf` couldn't read. */
export const unreadLoads = (id: string, failed: string) => ({
  kind: 'unreadable-file',
  level: 'warning' as const,
  file: id,
  detail: `its code wasn't read for import(), import.meta.glob and new URL: ${failed}`,
});
