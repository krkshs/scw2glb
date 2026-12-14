import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { readScw } from './scw.js';
import { readGlb, writeGlb } from './glb.js';
import { readDae, writeDae } from './dae.js';
import { restore } from './restore.js';

const sha256 = data => createHash('sha256').update(data).digest('hex');

export async function convertScw(buffer, format, name, geometry) {
  const model = readScw(buffer);
  const reference = model.animated && geometry ? readScw(geometry) : model;
  const metadata = {
    version: 1, name, fps: model.fps, materials: model.materials, sha256: sha256(buffer),
    sc3d: deflateRawSync(buffer).toString('base64')
  };
  assert(['glb', 'dae'].includes(format), 'Выберите glb или dae');
  const write = format === 'glb' ? writeGlb : writeDae;
  return write(model, reference, name, metadata);
}

export async function convertBack(buffer, format, template) {
  assert(['glb', 'dae'].includes(format), 'Выберите glb или dae');
  const scene = format === 'glb' ? await readGlb(buffer) : readDae(buffer);
  const meta = scene.metadata;
  let source = template;
  if (meta) {
    assert.equal(meta.version, 1, 'Неподдерживаемая версия метаданных');
    source = inflateRawSync(Buffer.from(meta.sc3d, 'base64'), { maxOutputLength: 256 * 1024 * 1024 });
    assert.equal(sha256(source), meta.sha256, 'Нарушена целостность встроенного SCW');
  }
  assert(source, 'Редактор удалил данные SCW. Положите одноимённый оригинал в scw/ или укажите шаблон');
  const result = restore(readScw(source), scene);
  return { ...result, exact: source.equals(result.buffer) };
}
