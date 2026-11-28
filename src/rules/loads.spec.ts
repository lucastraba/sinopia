import { loadsOf, marked, markedToRegExp, shown, urlPaths } from './loads.js';

// What a file loads, read from its syntax tree. Each test names a shape a search of the text got wrong.

const read = (id: string, text: string) => {
  const loads = loadsOf(id, text);
  return {
    specs: loads.specs.map((s) => (s.markup ? `markup ${s.spec}` : s.spec)),
    computed: loads.computed.map((c) => `${c.call} ${shown(c.parts)}`),
    globs: loads.globs.map((g) => g.patterns),
    urls: loads.urls.map((u) => shown(u.parts)),
    failed: loads.failed,
  };
};

describe('loadsOf', () => {
  it('reads every way a specifier is written whole', () => {
    const text =
      "import a from './a'; import type { B } from './b'; export * from './c'; export { d } from \"./d\"; import './e.css';\n" +
      "import f = require('./f'); type G = typeof import('./g'); let h: import('./h').H;\n" +
      "const i = import('./i'); const j = import(`./j`); const k = require('./k'); const l = import(/* @vite-ignore */ './l', { with: { type: 'json' } });";
    expect(read('a.ts', text).specs).toEqual(['./a', './b', './c', './d', './e.css', './f', './g', './h', './i', './j', './k', './l']);
  });

  it('turns an import() or require() put together at run time into its fixed pieces', () => {
    const text =
      "import(`./pages/${name}.vue`); import('./pages/' + name + '.vue'); require(`./tools/${name}.mjs`);\n" +
      "import(`./pages/${\n  name\n}.vue`);\n" +
      "import(\n  './pages/' +\n    name + '.vue'\n);\n" +
      "import((`./cast/${name}.ts` as string)!); import(`@/locales/${a.b({ c: '}' })}/${d}${e}.json?raw`); import(`./nested/${`x${y}`}.ts`);";
    expect(read('a.ts', text).computed).toEqual([
      'import ./pages/*.vue',
      'import ./pages/*.vue',
      'require ./tools/*.mjs',
      'import ./pages/*.vue',
      'import ./pages/*.vue',
      'import ./cast/*.ts',
      'import @/locales/*/*.json',
      'import ./nested/*.ts',
    ]);
    // Fixed pieces only: one file. A path that starts with a variable, or is built by a call: no folder to look in.
    expect(read('a.ts', "import('./a' + '.ts'); import(name); import(`${base}/x.ts`); import('./x/'.concat(name));").computed).toEqual([
      'import ./a.ts',
      'import *',
      'import */x.ts',
      'import *',
    ]);
  });

  it('reads code, not text: nothing in a string or a comment counts', () => {
    const text =
      'const a = "import(`../ui/${name}.ts`)"; const b = \'import x from "@content/items.yaml"\'; // import(\'./c\')\n' +
      "/* require('./d'); import.meta.glob('./e/*.ts') */ const f = `new URL('./f.yaml', import.meta.url)`; load.import(`./g/${h}.ts`); meta.glob('./i/*.ts');";
    expect(read('a.ts', text)).toEqual({ specs: [], computed: [], globs: [], urls: [], failed: null });
  });

  it('reads the patterns of import.meta.glob: one, a list, a list with other things in it', () => {
    const text =
      "import.meta.glob(['./icons/Icon[CT]*.vue', '!**/legacy/**'], { eager: true }); import.meta.glob<Mod>([...more[0], \"./a/*.ts\", `./b/*.ts`]);\n" +
      "import.meta\n  .glob('./c/[a-c]*.ts'); import.meta.globEager('./d/*.ts'); import.meta.glob(`./e/${x}/*.ts`);";
    expect(read('a.ts', text).globs).toEqual([['./icons/Icon[CT]*.vue', '!**/legacy/**'], ['./a/*.ts', './b/*.ts'], ['./c/[a-c]*.ts'], ['./d/*.ts']]);
  });

  it('reads new URL(path, import.meta.url): split over lines, behind an escape, with a variable', () => {
    const text =
      "new URL('../content/items.yaml', import.meta.url); new URL(\n  `../content/${name}.yaml?raw`,\n  import.meta.url,\n);\n" +
      "new URL('@content/a.yaml', import.meta.url); new URL('/content/b.yaml', import.meta.url); new URL('../content/\\x72ooms.yaml', import.meta.url);\n" +
      "new \\u0055RL('./u.yaml', import.meta.url); new URL('./a/' + 'b.yaml', import.meta.url);";
    expect(read('a.ts', text).urls).toEqual(['../content/items.yaml', '../content/*.yaml', '@content/a.yaml', '/content/b.yaml', '../content/rooms.yaml', './u.yaml', './a/b.yaml']);
    // Another base is another place; a path that is only a variable names nothing.
    expect(read('a.ts', "new URL('./x.yaml', 'https://example.com'); new URL('./y.yaml', location.href); new URL(where, import.meta.url);").urls).toEqual(['*']);
  });

  it('reads the script blocks of a .vue file whole, and each import() in its template', () => {
    const text =
      '<script lang="ts">\nimport a from \'./a\'\n</script>\n' +
      "<script setup lang=\"ts\">\nconst page = (name: string) => import(`./pages/${name}.vue`)\nconst items = new URL('./items.yaml', import.meta.url)\n</script>\n" +
      "<template>\n  <!-- import('./Commented.vue') -->\n  <component :is=\"() => import('./Lazy.vue')\" />\n  <component :is=\"() => import(`./views/${name}.vue`)\" />\n</template>\n" +
      "<style lang=\"less\">\n@import (reference) './x.less';\n</style>";
    expect(read('App.vue', text)).toEqual({
      specs: ['./a', 'markup ./Lazy.vue'],
      computed: ['import ./pages/*.vue', 'import ./views/*.vue'],
      globs: [],
      urls: ['./items.yaml'],
      failed: null,
    });
    expect(read('Split.vue', '<script src="./logic.ts"></script>\n<template><p /></template>').specs).toEqual(['markup ./logic.ts']);
    expect(read('Wait.svelte', "<script>\n  import A from './A.svelte';\n</script>\n{#await import('./Lazy.svelte') then m}<A />{/await}").specs).toEqual(['./A.svelte', 'markup ./Lazy.svelte']);
  });

  it('reads the files the tags of a Vue template name, the ones Vue compiles into imports', () => {
    const text =
      '<template>\n' +
      '  <img src="./logo.png" alt="a > b">\n' +
      '  <img srcset="./small.png 1x, @/assets/large.png 2x" />\n' +
      "  <video src='/media/intro.mp4' poster=\"~@/assets/still.jpg\"></video>\n" +
      '  <picture><source srcset=./wide.webp></picture>\n' +
      '  <svg><use href="./icons.svg#close" /><image xlink:href="./map.png?inline" /></svg>\n' +
      // None of these: bound, another attribute, another tag, a URL, a comment, a style.
      '  <img :src="logo" data-src="./lazy.png" alt="./alt.png" />\n' +
      '  <a href="./page.html">x</a><audio src="./sound.mp3" /><img src="https://example.com/a.png" /><img src="//cdn.example.com/a.png" /><img src="data:image/png;base64,AAAA" />\n' +
      '  <!-- <img src="./commented.png"> -->\n' +
      '</template>\n' +
      "<style>\n.a { background: url('./styled.png'); }\n</style>";
    expect(read('Art.vue', text).specs).toEqual([
      'markup ./logo.png',
      'markup ./small.png',
      'markup @/assets/large.png',
      'markup /media/intro.mp4',
      'markup @/assets/still.jpg',
      'markup ./wide.webp',
      'markup ./icons.svg',
      'markup ./map.png',
    ]);
    // Svelte compiles no tag into an import.
    expect(read('Art.svelte', '<img src="./logo.png" alt="">').specs).toEqual([]);
    const many = read('Many.vue', `<template>${'<img src="./a.png">'.repeat(1001)}</template>`);
    expect(many.specs.length).toBe(1000);
    expect(many.failed).toBe("more than 1000 image and media tags in its markup: the rest weren't read");
  });

  it('takes JSX where the extension allows it, and a cast in .ts', () => {
    expect(read('a.jsx', "export const A = () => <div onClick={() => import('./x')}>{'import(\"./y\")'}</div>;").specs).toEqual(['./x']);
    expect(read('a.tsx', 'export const f = <T,>(x: T) => import(`./t/${x}.ts`);').computed).toEqual(['import ./t/*.ts']);
    expect(read('a.ts', "const z = import(<string>('./a/' + b));").computed).toEqual(['import ./a/*']);
  });

  it('leaves other files alone, and says so when code is too much to read', () => {
    expect(read('a.yaml', "import('./x')").specs).toEqual([]);
    // Nested deeper than the parser's stack: quick, and a reason instead of a crash.
    const started = performance.now();
    expect(read('a.ts', 'import('.repeat(10000)).failed).toBe('nested too deep to parse');
    const many = `<template>${'<a :b="() => import(`./x/${y}.ts`)" />'.repeat(5000)}</template>`;
    const markup = read('Many.vue', many);
    expect(markup.computed.length).toBe(200);
    expect(markup.failed).toBe("more than 200 import() calls in its markup: the rest weren't read");
    expect(read('a.ts', 'const a = import(`./x/${y}.ts`);\n'.repeat(5000)).computed.length).toBe(5000);
    expect(performance.now() - started).toBeLessThan(5000);
  });
});

describe('paths with a variable in them', () => {
  const files = ['tools/art.mjs', 'tools/deep/pack.mjs', 'tools/art.json', 'tools/[id]/a+b.mjs'];
  const named = (parts: (string | null)[], deep: boolean) => files.filter((file) => markedToRegExp(marked(parts), deep).test(file));

  it('lets a variable stand for anything but a slash; right after a slash, for folders too when asked', () => {
    expect(named(['tools/', null, '.mjs'], false)).toEqual(['tools/art.mjs']);
    expect(named(['tools/', null, '.mjs'], true)).toEqual(['tools/art.mjs', 'tools/deep/pack.mjs', 'tools/[id]/a+b.mjs']);
    expect(named(['tools/a', null, '.mjs'], true)).toEqual(['tools/art.mjs']);
    // The fixed pieces are plain text, never a pattern.
    expect(named(['tools/[id]/a+', null, '.mjs'], false)).toEqual(['tools/[id]/a+b.mjs']);
  });

  it('lists where new URL can point: beside the file, through an alias, from the root', () => {
    const pathOf = (_from: string, spec: string) => (spec.startsWith('@content/') ? `content/${spec.slice(9)}` : spec.startsWith('/') ? spec.slice(1) : null);
    const paths = (parts: (string | null)[]) => urlPaths('src/ui/shop.ts', parts, pathOf).map((path) => path.replaceAll('\uE000', '*'));
    expect(paths(['../../content/items.yaml'])).toEqual(['content/items.yaml']);
    expect(paths(['@content/items.yaml'])).toEqual(['src/ui/@content/items.yaml', 'content/items.yaml']);
    expect(paths(['/content/items.yaml'])).toEqual(['content/items.yaml']);
    expect(paths(['items.yaml'])).toEqual(['src/ui/items.yaml']);
    expect(paths(['@content/', null, '.yaml'])).toEqual(['content/*.yaml']);
    // Node decodes the path; Vite takes it as written. Both are offered.
    expect(paths(['../../content/item%20list.yaml'])).toEqual(['content/item%20list.yaml', 'content/item list.yaml']);
    expect(paths(['../../content%2Fitems.yaml'])).toEqual(['content%2Fitems.yaml']);
    expect(paths(['../../content/100%.yaml'])).toEqual(['content/100%.yaml']);
    // Out of the repo, or a bare path with a variable: nothing a bundler takes.
    expect(paths(['../../../items.yaml'])).toEqual([]);
    expect(paths(['data/', null, '.yaml'])).toEqual([]);
  });
});
