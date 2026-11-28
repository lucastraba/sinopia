import { readFileSync } from 'node:fs';
import { normalizeCycle, ownCruiseReads, readCruise, unreadFiles } from './cruise.js';

const SRC = 'packages/apps/web/src';

describe('readCruise', () => {
  const scan = readCruise(
    {
      modules: [
        {
          source: `${SRC}/a.ts`,
          dependencies: [
            { module: '@/b', resolved: `${SRC}/b.ts`, couldNotResolve: false },
            {
              module: '@acme/ui',
              resolved: 'packages/libs/ui/src/main.ts',
              couldNotResolve: false,
            },
            {
              module: './en/a.json',
              resolved: `${SRC}/en/a.json`,
              couldNotResolve: false,
            },
            { module: 'vue', resolved: 'vue', couldNotResolve: true },
            { module: '@/gone', resolved: '@/gone', couldNotResolve: true },
          ],
        },
      ],
      summary: {
        violations: [
          {
            rule: { name: 'no-circular' },
            from: `${SRC}/b.ts`,
            cycle: [{ name: `${SRC}/a.ts` }, { name: `${SRC}/b.ts` }],
          },
          {
            rule: { name: 'no-circular' },
            from: `${SRC}/a.ts`,
            cycle: [{ name: `${SRC}/b.ts` }, { name: `${SRC}/a.ts` }],
          },
          { rule: { name: 'no-orphans' }, from: `${SRC}/c.ts` },
        ],
      },
    },
    {
      srcDir: SRC,
      libraryOf: (dependency) => (dependency.module.startsWith('@acme/') ? dependency.module : null),
      isLocal: (specifier) => specifier.startsWith('@/') || specifier.startsWith('.'),
    }
  );

  it('keeps code imports inside the app and libraries apart, and drops JSON and packages', () => {
    const entry = scan.byFile.get(`${SRC}/a.ts`);
    expect(entry?.imports).toEqual([`${SRC}/b.ts`]);
    expect(entry?.libraries).toEqual(['@acme/ui']);
    expect(entry?.unresolved).toEqual(['@/gone']);
  });

  it('lists each import cycle once, whichever file dependency-cruiser reported it from', () => {
    expect(scan.cycles).toEqual([[`${SRC}/a.ts`, `${SRC}/b.ts`]]);
  });
});

describe('normalizeCycle', () => {
  it('starts a cycle at its smallest file id', () => {
    expect(normalizeCycle(['c', 'a', 'b'])).toEqual(['a', 'b', 'c']);
  });
});

describe('unreadFiles', () => {
  const paths = ['src/App.vue', 'src/ui/Button.vue', 'src/main.ts', 'src/Widget.svelte'];

  it('names the file types nothing can read, with how many there are and the missing compiler', () => {
    expect(unreadFiles(paths, (extension) => extension === '.ts')).toEqual([
      { extension: '.vue', compiler: '@vue/compiler-sfc', count: 2 },
      { extension: '.svelte', compiler: 'svelte', count: 1 },
    ]);
  });

  it('says nothing about a type that can be read, or one the repo has no files of', () => {
    expect(unreadFiles(paths, () => true)).toEqual([]);
    expect(unreadFiles(['src/main.ts'], () => false)).toEqual([]);
  });
});

describe('the Vue compiler', () => {
  // An installed sinopia (npm install -g) has only its dependencies. As a devDependency, or as
  // something `vue` happens to bring along, the compiler is missing there and .vue files go unread.
  it('ships with sinopia as a dependency, and its dependency-cruiser finds it', async () => {
    const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
      dependencies: Record<string, string>;
    };
    expect(Object.keys(manifest.dependencies)).toContain('@vue/compiler-sfc');
    expect((await ownCruiseReads())('.vue')).toBe(true);
  });
});
