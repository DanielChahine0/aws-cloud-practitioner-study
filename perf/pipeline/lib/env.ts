/** What a pipeline measurement ran on: the machine, the tool versions and the code. */
import { readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { cores, quiet } from './proc.ts';

export interface Environment {
  machine: {
    model: string;
    cpu: string;
    cores: number;
    performanceCores: number;
    efficiencyCores: number;
    memoryGb: number;
    os: string;
  };
  tools: Record<string, string>;
  playwrightBrowsers: string[];
  code: { commit: string; branch: string; dirtyFiles: number };
}

export async function environment(root: string, tree: string): Promise<Environment> {
  const sysctl = (key: string): Promise<string> => quiet('sysctl', ['-n', key], root);
  const exec = (args: string[]): Promise<string> => quiet('pnpm', ['exec', ...args], tree);
  let browsers: string[] = [];
  try {
    browsers = readdirSync(join(homedir(), 'Library', 'Caches', 'ms-playwright')).filter((d) =>
      /-\d+$/.test(d),
    );
  } catch {}
  return {
    machine: {
      model: await sysctl('hw.model'),
      cpu: await sysctl('machdep.cpu.brand_string'),
      cores,
      performanceCores: Number(await sysctl('hw.perflevel0.physicalcpu')),
      efficiencyCores: Number(await sysctl('hw.perflevel1.physicalcpu')),
      memoryGb: Math.round(Number(await sysctl('hw.memsize')) / 2 ** 30),
      os: `macOS ${await quiet('sw_vers', ['-productVersion'], root)} (${await quiet('sw_vers', ['-buildVersion'], root)})`,
    },
    tools: {
      node: process.version,
      pnpm: await quiet('pnpm', ['--version'], tree),
      typescript: await exec(['tsc', '--version']),
      biome: await exec(['biome', '--version']),
      vitest: await exec(['vitest', '--version']),
      vite: await exec(['vite', '--version']),
      playwright: await exec(['playwright', '--version']),
      git: await quiet('git', ['--version'], root),
      gh: (await quiet('gh', ['--version'], root)).split('\n')[0] ?? '',
    },
    playwrightBrowsers: browsers,
    code: {
      commit: await quiet('git', ['rev-parse', '--short', 'HEAD'], root),
      branch: await quiet('git', ['rev-parse', '--abbrev-ref', 'HEAD'], root),
      dirtyFiles: (await quiet('git', ['status', '--porcelain'], root)).split('\n').filter((l) => l !== '')
        .length,
    },
  };
}
