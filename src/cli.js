import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import project from '../package.json' with { type: 'json' };
import { convertBack, convertScw } from './convert.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const formats = ['glb', 'dae'];
const stamp = new Date().toISOString().replaceAll(':', '-');
const where = file => path.relative(root, file);
const extension = file => path.extname(file).slice(1).toLowerCase();
const say = message => process.stdout.write(`${message}\n`);

async function filesIn(folder, format) {
  const dir = path.join(root, folder);
  await mkdir(dir, { recursive: true });
  const files = (await readdir(dir, { withFileTypes: true }))
    .filter(item => item.isFile() && extension(item.name) === format)
    .map(item => path.join(dir, item.name)).sort();
  assert(files.length, `В ${folder}/ нет файлов .${format}`);
  return files;
}

async function save(file, data) {
  await mkdir(path.dirname(file), { recursive: true });
  if (existsSync(file)) {
    if ((await readFile(file)).equals(data)) return;
    const backup = path.join(root, 'history', stamp, where(file));
    await mkdir(path.dirname(backup), { recursive: true });
    await copyFile(file, backup);
    say(`Предыдущая версия сохранена в ${where(backup)}`);
  }
  await writeFile(file, data);
}

async function referenceFor(file) {
  const { dir, name } = path.parse(file);
  if (/_geo$/i.test(name)) return;
  const matches = (await readdir(dir)).filter(entry => /_geo\.scw$/i.test(entry) &&
    name.toLowerCase().startsWith(`${entry.slice(0, -8).toLowerCase()}_`));
  const best = matches.sort((a, b) => b.length - a.length)[0];
  if (best) return readFile(path.join(dir, best));
}

async function forward(file, targets, verify) {
  const source = await readFile(file);
  const base = path.parse(file).name;
  const reference = await referenceFor(file);
  for (const format of targets) {
    const result = await convertScw(source, format, base, reference);
    if (verify) {
      const restored = await convertBack(result, format);
      assert(restored.buffer.equals(source), `Обратная конвертация ${format} изменила ${base}.scw`);
      const hash = createHash('sha256').update(restored.buffer).digest('hex');
      say(`${path.basename(file)} → ${format} → SCW совпадает побайтно, SHA-256 ${hash}`);
    } else {
      const output = path.join(root, format, `${base}.${format}`);
      await save(output, result);
      say(`${path.basename(file)} → ${where(output)}`);
    }
  }
}

async function backward(file, original) {
  const format = extension(file);
  const name = `${path.parse(file).name}.scw`;
  const template = original || path.join(root, 'scw', name);
  const data = original || existsSync(template) ? await readFile(template) : undefined;
  const result = await convertBack(await readFile(file), format, data);
  const output = path.join(root, 'restored', format, name);
  await save(output, result.buffer);
  const info = result.exact ? 'совпадает с исходником побайтно'
    : `изменено мешей ${result.meshes.length}, узлов анимации ${result.animated.length}, CRC32 проверены`;
  say(`${path.basename(file)} → ${where(output)} (${info})`);
}

async function batch(files, action) {
  for (const file of files) {
    await action(file).then(undefined, error => {
      process.stderr.write(`${path.basename(file)} — ${error.message}\n`);
      process.exitCode = 1;
    });
  }
}

async function main(args) {
  say(`\n  ${project.name.toUpperCase()} v${project.version}   |   SC3D v1/v2
  Создатель   ${project.author}
  GitHub      ${project.homepage}\n`);

  const menu = ['exit', 'both', 'from-glb', 'from-dae', 'verify', 'glb', 'dae'];
  if (!args.length) {
    say(`  1   SCW → GLB и DAE
  2   GLB → SCW
  3   DAE → SCW
  4   Проверить побайтное восстановление в обоих форматах
  5   SCW → GLB
  6   SCW → DAE
  0   Выход\n`);
    const terminal = createInterface({ input: process.stdin, output: process.stdout });
    const choice = await terminal.question('Выбор > ');
    terminal.close();
    args = [choice.trim()];
  }
  const command = menu[args[0]] ?? args[0];
  if (command === 'exit') return;
  if (command === 'from-glb' || command === 'from-dae') {
    const format = command.slice(5);
    const files = args[1] ? [args[1]] : await filesIn(format, format);
    return batch(files, file => backward(file, args[2]));
  }
  if (['both', 'verify', ...formats].includes(command)) {
    const targets = formats.includes(command) ? [command] : formats;
    const files = args[1] ? [args[1]] : await filesIn('scw', 'scw');
    return batch(files, file => forward(file, targets, command === 'verify'));
  }
  assert(args.every(file => ['glb', 'dae', 'scw'].includes(extension(file))),
    'Команды — both, glb, dae, from-glb, from-dae, verify или путь к файлу');
  return batch(args, file => extension(file) === 'scw' ? forward(file, formats, false) : backward(file));
}

await main(process.argv.slice(2)).then(undefined, error => {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
});
