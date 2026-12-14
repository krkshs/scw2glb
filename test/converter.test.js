import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { NodeIO } from '@gltf-transform/core';
import { DOMParser, XMLSerializer } from '@xmldom/xmldom';
import validator from 'gltf-validator';
import { convertBack, convertScw } from '../src/convert.js';
import { expandGroup, readScw } from '../src/scw.js';
import { readDae } from '../src/dae.js';
import { readGlb } from '../src/glb.js';

async function fixture(path) {
  try {
    return await readFile(new URL(path, import.meta.url));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

const [geo, idle, colt] = await Promise.all([
  fixture('../scw/bibi_geo.scw'), fixture('../scw/bibi_idle.scw'), fixture('../scw/colt_geo.scw')
]);
const bibi = Boolean(geo && idle);
const io = new NodeIO();

for (const format of ['glb', 'dae']) {
  for (const [kind, input] of [['geo', geo], ['idle', idle]]) {
    test(`${kind} → ${format} → SCW, без внешнего шаблона`, { skip: !bibi }, async () => {
      const output = await convertScw(input, format, `bibi_${kind}`, geo);
      if (format === 'glb') {
        const { issues } = await validator.validateBytes(output);
        assert.equal(issues.numErrors + issues.numWarnings, 0, JSON.stringify(issues.messages));
      }
      const scene = format === 'glb' ? await readGlb(output) : readDae(output);
      if (kind === 'geo') {
        const groups = [...scene.meshes.values()].flat();
        assert.equal(scene.meshes.size, 10);
        assert.equal(groups.reduce((n, g) => n + g.indices.length / 3, 0), 7444);
        assert.equal(new Set(groups.map(g => g.material)).size, 3);
        assert.equal(scene.tracks.size, 0);
      } else {
        assert.equal(scene.meshes.size, 0);
        assert.equal(scene.tracks.size, 55);
        assert.equal(scene.nodes.get('hips_s').parent, 'Root');
      }
      const result = await convertBack(output, format);
      assert(result.buffer.equals(input));
    });
  }
}

test('Одноимённые арматура и корневая кость после экспорта из Blender', { skip: !bibi }, async () => {
  const doc = await io.readBinary(await convertScw(idle, 'glb', 'bibi_idle', geo));
  const root = doc.getRoot();
  const skin = root.listSkins()[0];
  const bone = skin.getSkeleton();
  assert.equal(skin.getName(), 'CHARACTER');
  assert.equal(bone.getName(), skin.getName());
  const scene = root.getDefaultScene();
  scene.removeChild(bone);
  scene.addChild(doc.createNode(skin.getName()).addChild(bone));
  root.setExtras({});
  const result = await convertBack(Buffer.from(await io.writeBinary(doc)), 'glb', idle);
  assert(result.buffer.equals(idle));
});

test('Изменение вершины GLB после удаления метаданных', { skip: !bibi }, async () => {
  const doc = await io.readBinary(await convertScw(geo, 'glb', 'bibi_geo'));
  doc.getRoot().setExtras({});
  const positions = doc.getRoot().listMeshes()[0].listPrimitives()[0].getAttribute('POSITION');
  const x = positions.getArray()[0] + 0.125;
  positions.getArray()[0] = x;
  const edited = Buffer.from(await io.writeBinary(doc));
  await assert.rejects(convertBack(edited, 'glb'), /шаблон/);
  const result = await convertBack(edited, 'glb', geo);
  assert.deepEqual(result.meshes, ['hairGeo']);
  const model = readScw(result.buffer);
  const hair = model.meshes[0];
  assert(Math.abs(expandGroup(hair, hair.groups[0]).vertices[0].position[0] - x) < 0.0002);
  assert(model.blocks.at(-2).data.equals(readScw(geo).blocks.at(-2).data));
});

test('Изменение ключа GLB и сохранение скрытых костей', { skip: !bibi }, async () => {
  const doc = await io.readBinary(await convertScw(idle, 'glb', 'bibi_idle', geo));
  const channel = doc.getRoot().listAnimations()[0].listChannels().find(c =>
    c.getTargetNode().getName() === 'hips_s' && c.getTargetPath() === 'translation');
  const values = channel.getSampler().getOutput().getArray();
  values[4] += 0.25;
  const result = await convertBack(Buffer.from(await io.writeBinary(doc)), 'glb');
  assert.deepEqual(result.animated, ['hips_s']);
  const { byName } = readScw(result.buffer);
  assert.equal(byName.get('hips_s').frames[1].translation[1], values[4]);
  assert.deepEqual(byName.get('bubblegum_02_s').frames[0].rotation, [0, 0, 0, 0]);
});

async function editedDae(input, id, index, value) {
  const file = await convertScw(input, 'dae', 'bibi', geo);
  const xml = new DOMParser().parseFromString(file.toString(), 'application/xml');
  const data = xml.getElementById(id);
  const values = data.textContent.split(' ');
  values[index] = value;
  data.textContent = values.join(' ');
  return convertBack(Buffer.from(new XMLSerializer().serializeToString(xml)), 'dae');
}

test('Точечное изменение UV в DAE сохраняет исходные размеры блоков SCW', { skip: !bibi }, async () => {
  const mesh = readScw(geo).meshes[0];
  const uv = mesh.groups[0].corners[0][2];
  const result = await editedDae(geo, 'geo0-uv-array', uv * 2, 0.5);
  assert.deepEqual(result.meshes, ['hairGeo']);
  assert.equal(result.buffer.length, geo.length);
  assert.equal(readScw(result.buffer).meshes[0].sources[2].data[uv][0], 0.5);
});

test('Изменение позиции кости в DAE', { skip: !bibi }, async () => {
  const result = await editedDae(idle, 'anim2-m-array', 7, 3.5);
  assert.deepEqual(result.animated, ['hips_s']);
  assert.equal(readScw(result.buffer).byName.get('hips_s').frames[0].translation[1], 3.5);
});

test('SC3D v1 Colt проходит оба цикла с отдельными привязками мешей', { skip: !colt }, async () => {
  const model = readScw(colt);
  assert.equal(model.version, 1);
  assert.equal(model.nodes.length, 63);
  assert.equal(model.meshes.length, 6);
  assert.equal(model.meshes.flatMap(mesh => mesh.groups)
    .reduce((count, group) => count + group.corners.length / 3, 0), 7064);

  for (const format of ['glb', 'dae']) {
    const output = await convertScw(colt, format, 'colt_geo');
    if (format === 'glb') {
      const { issues } = await validator.validateBytes(output);
      assert.equal(issues.numErrors, 0, JSON.stringify(issues.messages));
    }
    const scene = format === 'glb' ? await readGlb(output) : readDae(output);
    assert.equal(scene.meshes.size, 6);
    assert.equal(scene.tracks.size, 0);
    assert.notDeepEqual(
      scene.binds.get('baseGeo').find(joint => joint.name === 'hips_s').matrix,
      scene.binds.get('gunLGeo').find(joint => joint.name === 'hips_s').matrix
    );
    const result = await convertBack(output, format);
    assert.equal(result.exact, true);
    assert(result.buffer.equals(colt));
  }
});

test('Изменение вершины SC3D v1 Colt попадает обратно в SCW', { skip: !colt }, async () => {
  const output = await convertScw(colt, 'glb', 'colt_geo');
  const doc = await io.readBinary(output);
  doc.getRoot().setExtras({});
  const primitive = doc.getRoot().listMeshes().find(mesh => mesh.getName() === 'baseGeo')
    .listPrimitives()[0];
  const positions = primitive.getAttribute('POSITION');
  const value = positions.getArray()[0] + 0.125;
  positions.getArray()[0] = value;
  const edited = Buffer.from(await io.writeBinary(doc));
  const result = await convertBack(edited, 'glb', colt);
  assert.deepEqual(result.meshes, ['baseGeo']);
  const model = readScw(result.buffer);
  const mesh = model.meshes.find(item => item.name === 'baseGeo');
  assert(Math.min(...mesh.sources[0].data.map(row => Math.abs(row[0] - value))) < 0.0002);
});

test('Повреждённый SCW отклоняется по CRC32', { skip: !geo && !colt }, async () => {
  const source = geo ?? colt;
  const broken = Buffer.from(source);
  let offset = 4;
  while (offset < broken.length) {
    const size = broken.readUInt32BE(offset);
    const type = broken.toString('ascii', offset + 4, offset + 8);
    if (type === 'GEOM') {
      broken[offset + 8] ^= 1;
      break;
    }
    offset += size + 12;
  }
  await assert.rejects(convertScw(broken, 'glb', 'broken'), /CRC32 блока GEOM/);
});
