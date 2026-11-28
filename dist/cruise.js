import { spawnSync } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
export const CODE_FILE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|vue|svelte)$/;
/**
 * File types dependency-cruiser reads only when their compiler is installed
 * beside it, and the package that brings it. Without it, it skips such files
 * without a word. `@vue/compiler-sfc` is a dependency of sinopia for that
 * reason; `svelte` is not.
 */
const COMPILERS = { '.vue': '@vue/compiler-sfc', '.svelte': 'svelte' };
/** The file types among `paths` whose imports go unread: files of that type exist and nothing can read them. */
export const unreadFiles = (paths, reads) => Object.entries(COMPILERS)
    .map(([extension, compiler]) => ({ extension, compiler, count: paths.filter((path) => path.endsWith(extension)).length }))
    .filter(({ extension, count }) => count > 0 && !reads(extension));
/** Whether sinopia's own dependency-cruiser can read files with a given extension (`.vue`). */
export const ownCruiseReads = async () => {
    const { allExtensions } = await import('dependency-cruiser');
    const readable = new Set(allExtensions.filter((entry) => entry.available).map((entry) => entry.extension));
    return (extension) => readable.has(extension);
};
const defaults = {
    srcDir: '',
    codeFile: CODE_FILE,
    libraryOf: () => null,
    isLocal: (specifier) => specifier.startsWith('.'),
};
/** A cycle listed from its smallest file id, so the same loop always reads the same. */
export const normalizeCycle = (cycle) => {
    if (cycle.length === 0)
        return cycle;
    const start = cycle.indexOf([...cycle].toSorted()[0] ?? '');
    return [...cycle.slice(start), ...cycle.slice(0, start)];
};
export const readCruise = (output, options = {}) => {
    const { srcDir, codeFile, libraryOf, isLocal } = { ...defaults, ...options };
    const byFile = new Map();
    for (const module of output.modules) {
        if (!module.source.startsWith(srcDir))
            continue;
        const entry = {
            imports: [],
            libraries: [],
            specifiers: new Map(),
            unresolved: [],
        };
        for (const dependency of module.dependencies) {
            const library = libraryOf(dependency);
            if (library) {
                if (!entry.libraries.includes(library))
                    entry.libraries.push(library);
                continue;
            }
            if (dependency.couldNotResolve) {
                if (isLocal(dependency.module)) {
                    entry.unresolved.push(dependency.module);
                }
                continue;
            }
            if (!dependency.resolved.startsWith(srcDir) ||
                !codeFile.test(dependency.resolved)) {
                continue;
            }
            entry.specifiers.set(dependency.module, dependency.resolved);
            if (!entry.imports.includes(dependency.resolved)) {
                entry.imports.push(dependency.resolved);
            }
        }
        byFile.set(module.source, entry);
    }
    const seen = new Set();
    const cycles = [];
    for (const violation of output.summary.violations) {
        if (violation.rule.name !== 'no-circular' || !violation.cycle)
            continue;
        const names = violation.cycle.map((step) => step.name);
        const cycle = normalizeCycle(names.includes(violation.from) ? names : [violation.from, ...names]);
        const key = cycle.join(' > ');
        if (seen.has(key))
            continue;
        seen.add(key);
        cycles.push(cycle);
    }
    return { byFile, cycles };
};
const runCruise = (bin, args, cwd) => {
    // depcruise exits non-zero when a rule at "error" level fails; the JSON on
    // stdout is still complete, so only a missing or broken report is fatal.
    const [command, ...prefix] = bin;
    const result = spawnSync(command ?? 'depcruise', [...prefix, ...args, '--output-type', 'json', '--progress', 'none'], { cwd, encoding: 'utf8', maxBuffer: 512 * 1024 * 1024 });
    const stdout = (result.stdout ?? '').trim();
    if (!stdout.startsWith('{')) {
        throw new Error(`dependency-cruiser failed in ${cwd}: ${result.stderr}`);
    }
    return JSON.parse(stdout);
};
/**
 * Runs the repo's own dependency-cruiser with the repo's own config, so its
 * aliases resolve the way its own checks resolve them. `cwd` is the repo or a
 * `git archive` snapshot of an older commit.
 */
export const cruiseWithRepoConfig = (repo, cwd, targets, config, options = {}) => readCruise(runCruise([join(repo, 'node_modules', '.bin', 'depcruise')], [...targets, '--config', config], cwd), options);
/** sinopia's own dependency-cruiser CLI, found from the package's main entry (it exports no package.json). */
const ownDepcruise = () => {
    let dir = dirname(fileURLToPath(import.meta.resolve('dependency-cruiser')));
    while (!existsSync(join(dir, 'bin', 'dependency-cruiser.mjs'))) {
        const parent = dirname(dir);
        if (parent === dir)
            throw new Error('Cannot find the dependency-cruiser CLI');
        dir = parent;
    }
    return join(dir, 'bin', 'dependency-cruiser.mjs');
};
/**
 * Runs sinopia's own dependency-cruiser on a repo that has no config for it:
 * follows nothing in node_modules, uses the repo's tsconfig.json when there is
 * one, and reports cycles that aren't type-only.
 */
export const cruiseWithoutConfig = (cwd, targets, scratch, options = {}) => {
    const config = {
        forbidden: [
            {
                name: 'no-circular',
                severity: 'warn',
                from: {},
                to: { circular: true, viaOnly: { dependencyTypesNot: ['type-only'] } },
            },
        ],
        options: {
            doNotFollow: { path: ['node_modules'] },
            exclude: { path: ['(^|/)node_modules/', '(^|/)dist/', '(^|/)build/', '(^|/)coverage/', '(^|/)\\.[\\w-]'] },
            tsPreCompilationDeps: true,
            ...(existsSync(join(cwd, 'tsconfig.json')) ? { tsConfig: { fileName: 'tsconfig.json' } } : {}),
        },
    };
    const configPath = join(scratch, 'dependency-cruiser.config.json');
    writeFileSync(configPath, JSON.stringify(config));
    return readCruise(runCruise([process.execPath, ownDepcruise()], [...targets, '--config', configPath], cwd), options);
};
