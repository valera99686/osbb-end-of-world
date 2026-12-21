// The game as a Windows program (Electron): the web build in a window of its own, offline.
//   npm run build            (the web game in build/)
//   npm run build:desktop    (releases/OSBB-End-of-World-<version>-win-x64.zip)
// The tools (Electron and its packager) go into .desktop-build/tools, not into this project's
// own dependencies. Needs a connection the first time, to fetch Electron.
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const work = join(root, '.desktop-build');
const tools = join(work, 'tools');
const stage = join(work, 'app');
const out = join(root, 'releases');
const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const NAME = 'OSBB-End-of-World';
const electronVersion = () => JSON.parse(readFileSync(join(tools, 'node_modules', 'electron', 'package.json'), 'utf8')).version;

const run = (command, args, options = {}) => {
  // Only npm is a script on Windows; everything else is called directly, so paths with spaces stay whole.
  const r = spawnSync(command, args, { stdio: 'inherit', shell: command === 'npm' && process.platform === 'win32', ...options });
  if (r.status !== 0) {
    console.error(`${command} ${args.join(' ')} failed (${r.status})`);
    process.exit(r.status ?? 1);
  }
};

if (!existsSync(join(root, 'build', 'index.html'))) {
  console.error('Run "npm run build" first.');
  process.exit(1);
}

if (!existsSync(join(tools, 'node_modules', 'electron'))) {
  mkdirSync(tools, { recursive: true });
  writeFileSync(join(tools, 'package.json'), JSON.stringify({ name: 'desktop-tools', private: true }));
  run('npm', ['install', 'electron', '@electron/packager', '--no-audit', '--no-fund'], { cwd: tools });
}

// The program's own files and a copy of the game, without the downloadable APK.
rmSync(stage, { recursive: true, force: true });
mkdirSync(stage, { recursive: true });
cpSync(join(root, 'desktop', 'main.cjs'), join(stage, 'main.cjs'));
cpSync(join(root, 'desktop', 'icon.ico'), join(stage, 'icon.ico'));
const manifest = JSON.parse(readFileSync(join(root, 'desktop', 'package.json'), 'utf8'));
writeFileSync(join(stage, 'package.json'), JSON.stringify({ ...manifest, version }, null, 2));
cpSync(join(root, 'build'), join(stage, 'game'), {
  recursive: true,
  filter: (source) => !source.replace(/\\/g, '/').includes('/build/downloads'),
});

const packaged = join(out, 'desktop');
mkdirSync(packaged, { recursive: true });
run(process.execPath, [
    join(tools, 'node_modules', '@electron', 'packager', 'bin', 'electron-packager.mjs'),
    stage, NAME, `--electron-version=${electronVersion()}`, '--platform=win32', '--arch=x64', `--out=${packaged}`, '--overwrite', `--app-version=${version}`,
    `--icon=${join(root, 'desktop', 'icon.ico')}`, '--win32metadata.ProductName=ОСББ кінця світу',
    '--win32metadata.FileDescription=ОСББ кінця світу', '--win32metadata.CompanyName=valera99686',
]);

const folder = join(packaged, `${NAME}-win32-x64`);
const zip = join(out, `${NAME}-${version}-win-x64.zip`);
rmSync(zip, { force: true });
// The system's own tar writes zip files; the one that comes with Git for Windows does not.
const tar = process.platform === 'win32' ? join(process.env.SystemRoot, 'System32', 'tar.exe') : 'tar';
run(tar, ['-a', '-c', '-f', zip, '-C', packaged, `${NAME}-win32-x64`]);
console.log(`Program: ${folder}\nArchive: ${zip}`);
