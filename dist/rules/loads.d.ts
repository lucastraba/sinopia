/** A path put together in code: its fixed pieces, `null` where a variable stands. `` `./pages/${name}.vue` `` is `['./pages/', null, '.vue']`. */
export type PathParts = (string | null)[];
export interface Loads {
    /**
     * Specifiers written whole: `import … from 'x'`, `export … from 'x'`,
     * `import('x')`, `require('x')`, `import('x').Type`. `markup`: written in
     * the markup of a `.vue` or `.svelte` file, where the base scan doesn't
     * look: an `import()`, `<script src>`, and in `.vue` a file a tag names
     * (`<img src="./logo.png">`), which Vue compiles into an import.
     */
    specs: {
        index: number;
        spec: string;
        markup: boolean;
    }[];
    /** `import()` and `require()` whose path is put together: `` import(`./pages/${name}.vue`) ``, `require('./plugins/' + name)`. */
    computed: {
        index: number;
        call: 'import' | 'require';
        written: string;
        parts: PathParts;
    }[];
    /** `import.meta.glob(…)`: the patterns of each call, `!` on the ones left out. */
    globs: {
        index: number;
        patterns: string[];
    }[];
    /** `new URL(path, import.meta.url)`: the file Vite bundles for it, and a Node script reads. */
    urls: {
        index: number;
        parts: PathParts;
    }[];
    /** Why the code couldn't be read, when it couldn't. */
    failed: string | null;
}
/** Files `loadsOf` reads: JS and TS in every spelling, `.vue`, `.svelte`. */
export declare const isJsLike: (id: string) => boolean;
/** The path as one string, the mark where a variable stands. `?raw` and `#hash` go; a leading `#` is an alias. */
export declare const marked: (parts: PathParts) => string;
/** The path as a person reads it: `./pages/*.vue`. */
export declare const shown: (parts: PathParts) => string;
/**
 * Matches the files a marked, resolved path can name. A variable stands for
 * anything but a slash. With `deep`, one right after a slash stands for
 * folders too: esbuild bundles `` import(`./tools/${name}.mjs`) `` as
 * `./tools/**\/*.mjs`, while Vite stops at the folder.
 */
export declare const markedToRegExp: (path: string, deep: boolean) => RegExp;
/**
 * The repo paths `new URL(path, import.meta.url)` can name from the file
 * `from`, best first, marked where a variable stands. Node reads the path
 * beside the file, with `%20` as a space. Vite takes the path as written,
 * beside the file, then through the project's aliases
 * (`'@content/items.yaml'`) and from its root (`'/content/items.yaml'`).
 */
export declare const urlPaths: (from: string, parts: PathParts, pathOf: (from: string, spec: string) => string | null) => string[];
/**
 * What the file loads: see `Loads`. Other kinds of file, and text with
 * nothing to find, come back empty. In a `.vue` or `.svelte` file the script
 * blocks are read whole; in the markup, each `import()`, and in `.vue` the
 * files its image and media tags name. Style blocks aren't read.
 */
export declare const loadsOf: (id: string, text: string) => Loads;
/** The gap for a file whose code `loadsOf` couldn't read. */
export declare const unreadLoads: (id: string, failed: string) => {
    kind: string;
    level: "warning";
    file: string;
    detail: string;
};
