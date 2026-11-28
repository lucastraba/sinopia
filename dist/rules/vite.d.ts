import { type Rule } from './context.js';
import type { ScopeOptions } from './tools.js';
/** The patterns of each `import.meta.glob(…)` call: one string or a list, `!` for the ones left out. */
export declare const globCalls: (text: string) => {
    index: number;
    patterns: string[];
}[];
/**
 * Each `import()` whose path is put together at run time, as the pattern Vite
 * bundles for it: `` import(`./pages/${name}.vue`) `` and
 * `import('./pages/' + name + '.vue')` are both `./pages/*.vue`. An import of
 * a plain string isn't here: the base scan reads those.
 */
export declare const computedImports: (text: string) => {
    index: number;
    written: string;
    pattern: string;
}[];
/**
 * The imports Vite turns into a set of files: `import.meta.glob('./icons/*.vue')`,
 * and an `import()` whose path holds a variable (`` import(`./pages/${name}.vue`) ``).
 * The file that asks is linked to every file on the map the pattern names.
 * Patterns are relative, start at the Vite root (`/src/…`), or use an alias the
 * project declares (`@/…`).
 */
export declare const globImports: (options?: ScopeOptions) => Rule;
