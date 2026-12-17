import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadContext } from '../../scripts/content/lib/context.ts';

let root: string;

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const git = (...args: string[]): void => {
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd: root, stdio: 'ignore' });
};

/** What `ctx.head` returned before it read HEAD in one batch: `git show HEAD:<path>`, or null when that fails. */
const gitShow = (path: string): string | null => {
  const result = spawnSync('git', ['show', `HEAD:${path}`], { cwd: root, encoding: 'utf8' });
  return result.status === 0 ? result.stdout : null;
};

describe('ctx.head', () => {
  it("reads HEAD's files byte for byte as git show does, also after the working tree changed", () => {
    root = mkdtempSync(join(tmpdir(), 'ccp-head-'));
    git('init', '--quiet');
    const files: Record<string, string> = {
      'content/concepts.yaml': '- id: c-one\n  name: One\n',
      'content/questions/01-a/01-b.yaml': 'questions: []\n',
      'content/exam/no-newline.yaml': 'name: "é ✓ ü · tab\there"',
      'content/empty.yaml': '',
      'resources/01-a/README.md': '# Outside the batch\n',
    };
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(join(root, path, '..'), { recursive: true });
      writeFileSync(join(root, path), text);
    }
    git('add', '.');
    git('commit', '--quiet', '-m', 'one');
    writeFileSync(join(root, 'content/concepts.yaml'), 'changed in the working tree\n');
    rmSync(join(root, 'content/empty.yaml'));
    writeFileSync(join(root, 'content/new.yaml'), 'not in HEAD\n');

    const ctx = loadContext(root);
    for (const path of [
      ...Object.keys(files),
      'content/new.yaml',
      'content/missing.yaml',
      'resources/x.md',
    ]) {
      expect(ctx.head(path), path).toBe(gitShow(path));
    }
    expect(ctx.head('content/concepts.yaml')).toBe(files['content/concepts.yaml']);
    expect(ctx.head('content/new.yaml')).toBeNull();
  });

  it('is null for every path in a repository with no commit yet', () => {
    root = mkdtempSync(join(tmpdir(), 'ccp-head-'));
    git('init', '--quiet');
    mkdirSync(join(root, 'content'));
    writeFileSync(join(root, 'content/concepts.yaml'), '[]\n');
    expect(loadContext(root).head('content/concepts.yaml')).toBeNull();
  });
});
