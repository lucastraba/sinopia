import { type Rule } from './context.js';
import type { ScopeOptions } from './tools.js';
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
export declare const globImports: (options?: ScopeOptions) => Rule;
