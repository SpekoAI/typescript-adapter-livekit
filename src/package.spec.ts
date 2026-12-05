import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { VERSION } from './version.js';

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

function readJson(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
}

const manifest = readJson(join(packageRoot, 'package.json'));
const peerDependencies = manifest['peerDependencies'] as Record<string, string>;
const files = manifest['files'] as string[];

describe('package manifest', () => {
  it('is 1.0.0 and src/version.ts says the same', () => {
    expect(manifest['version']).toBe('1.0.0');
    expect(VERSION).toBe(manifest['version']);
  });

  it('peers on the 1.x SDK line', () => {
    expect(peerDependencies['@spekoai/sdk']).toBe('^1.0.0');
  });
});

describe('published tarball contents', () => {
  it('ships every file it lists, LICENSE, CHANGELOG and MIGRATION included', () => {
    for (const name of ['LICENSE', 'README.md', 'CHANGELOG.md', 'MIGRATION.md']) {
      expect(files).toContain(name);
      expect(existsSync(join(packageRoot, name)), `${name} is missing`).toBe(true);
    }
    expect(readFileSync(join(packageRoot, 'LICENSE'), 'utf8')).toMatch(/^MIT License/);
    expect(manifest['license']).toBe('MIT');
  });

  it('covers every path its export map points at', () => {
    const root = (manifest['exports'] as Record<string, Record<string, string> | string>)['.'] as Record<
      string,
      string
    >;
    for (const target of Object.values(root)) {
      const relative = target.replace(/^\.\//, '');
      const topLevel = relative.split('/')[0] as string;
      expect(files, `${target} is not covered by "files"`).toContain(topLevel);
      if (topLevel === 'dist') continue;
      expect(existsSync(join(packageRoot, relative)), `${target} is missing`).toBe(true);
    }
  });

  it('keeps specs out of the shipped source tree', () => {
    expect(files).toContain('src');
    expect(files).toContain('!src/**/*.spec.ts');
  });
});

const shippedSources = readdirSync(join(packageRoot, 'src'))
  .filter((name) => name.endsWith('.ts') && !name.endsWith('.spec.ts'))
  .map((name) => join('src', name));

describe('shipped text is plain ASCII', () => {
  // Comments in these files are emitted verbatim into dist, so a non-ASCII
  // character here lands in a consumer's IDE tooltip or terminal.
  it.each([...shippedSources, 'README.md', 'CHANGELOG.md', 'MIGRATION.md', 'package.json'])(
    '%s',
    (relativePath) => {
      const text = readFileSync(join(packageRoot, relativePath), 'utf8');
      const offenders = [...text.matchAll(/[^\p{ASCII}]/gu)].map((match) => {
        const line = text.slice(0, match.index).split('\n').length;
        return `${relativePath}:${line} ${JSON.stringify(match[0])}`;
      });
      expect(offenders).toEqual([]);
    },
  );
});

/**
 * Every published `createSpekoComponents({ ... })` call (README and the JSDoc
 * example in dist/components.d.ts) must run: the TTS and the streaming STT
 * need routerUrl and apiKey.
 */
describe('documented createSpekoComponents examples are runnable', () => {
  const documents = [
    ['README.md', readFileSync(join(packageRoot, 'README.md'), 'utf8')],
    ['MIGRATION.md', readFileSync(join(packageRoot, 'MIGRATION.md'), 'utf8')],
    ['src/components.ts', readFileSync(join(packageRoot, 'src', 'components.ts'), 'utf8')],
  ] as const;

  it.each(documents)('%s passes routerUrl and apiKey', (_name, text) => {
    const calls = [...text.matchAll(/createSpekoComponents\(\{/g)].map((match) =>
      balancedCall(text, (match.index ?? 0) + 'createSpekoComponents('.length),
    );

    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) {
      const credentialled = /routerUrl\b/.test(call) && /apiKey\b/.test(call);
      expect(credentialled, `unrunnable example:\n${call}`).toBe(true);
    }
  });
});

/** Slice out `{ ... }` starting at `openIndex`, matching braces. */
function balancedCall(text: string, openIndex: number): string {
  let depth = 0;
  for (let index = openIndex; index < text.length; index += 1) {
    if (text[index] === '{') depth += 1;
    if (text[index] === '}') {
      depth -= 1;
      if (depth === 0) return text.slice(openIndex, index + 1);
    }
  }
  throw new Error('unbalanced createSpekoComponents call in documentation');
}
