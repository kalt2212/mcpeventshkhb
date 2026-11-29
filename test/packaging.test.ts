import { readdirSync, readFileSync } from 'node:fs';
import { builtinModules } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as {
  dependencies: Record<string, string>;
  devDependencies: Record<string, string>;
  bin: Record<string, string>;
  files: string[];
  scripts: Record<string, string>;
  repository?: { url?: string };
};

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? sources(path.join(dir, e.name)) : e.name.endsWith('.ts') ? [path.join(dir, e.name)] : []));
}

/** The package a bare import comes from: "a/b" → "a", "@scope/a/b" → "@scope/a". */
const packageOf = (spec: string) => spec.split('/').slice(0, spec.startsWith('@') ? 2 : 1).join('/');

describe('the package as someone else installs it', () => {
  it('declares everything the program imports as a dependency, not a development one', () => {
    const imported = new Map<string, string>();
    for (const file of sources(path.join(root, 'src'))) {
      const text = readFileSync(file, 'utf8');
      // `import type` is erased when compiling, so it needs nothing at run time.
      for (const m of text.matchAll(/^(?:import|export)\s+(?!type\s)[^'"]*?from\s+['"]([^'"]+)['"]|^import\s+['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/gm)) {
        const spec = m[1] ?? m[2] ?? m[3]!;
        if (spec.startsWith('.') || spec.startsWith('node:') || builtinModules.includes(spec)) continue;
        imported.set(packageOf(spec), path.relative(root, file));
      }
    }
    expect([...imported.keys()].sort()).toEqual(Object.keys(pkg.dependencies).sort());
    for (const [name, file] of imported) expect(pkg.devDependencies[name], `${name} (imported by ${file}) is only a development dependency`).toBeUndefined();
  });

  it('can be installed straight from the repository and says where that is', () => {
    // npm builds a package installed from git with its "prepare" script.
    expect(pkg.scripts.prepare).toBe('npm run build');
    expect(pkg.repository?.url).toMatch(/github\.com\/kalt2212\/mcpeventshkhb/);
    expect(pkg.bin['homebridge-events-mcp']).toBe('dist/cli.js');
    expect(pkg.files).toContain('dist');
  });
});
