import assert from 'node:assert/strict';
import { Reader, Writer, pack, unpack } from './binary.js';
import { identity, matrix, multiply, near, pose, transpose, unit } from './math.js';

const quant = 32512;
const fields = ['translation', 'scale'];
const bit = (field, i) => 1 << (1 + fields.indexOf(field) * 3 + i);

function readNode(r) {
  const name = r.text();
  const parent = r.text();
  const instances = r.list(r.uint(), () => {
    const type = r.text(4);
    assert(['CONT', 'GEOM'].includes(type), `Экземпляр ${type} не поддерживается`);
    const mesh = r.text();
    const materials = r.list(r.uint(), () => [r.text(), r.text()]);
    return { type, mesh, materials };
  });
  const count = r.uint();
  const mask = count ? r.uint(1) : 0;
  assert(mask < 128, `Неизвестная маска NODE для ${name}`);
  let previous;
  const frames = r.list(count, index => {
    const id = r.uint();
    assert(!previous || id > previous.id, `Неверный порядок кадров ${name}`);
    const rotation = !index || (mask & 1) ? r.list(4, () => r.int16() / quant) : previous.rotation;
    const frame = { id, rotation };
    for (const field of fields) {
      frame[field] = r.list(3, i => !index || (mask & bit(field, i)) ? r.float() : previous[field][i]);
    }
    previous = frame;
    return frame;
  });
  return { name, parent, instances, mask, frames };
}

function writeNodes(nodes) {
  const w = new Writer();
  w.uint(nodes.length);
  for (const { name, parent, instances, frames, mask } of nodes) {
    w.text(name);
    w.text(parent);
    w.uint(instances.length);
    for (const instance of instances) {
      w.bytes(Buffer.from(instance.type));
      w.text(instance.mesh);
      w.uint(instance.materials.length);
      for (const [symbol, material] of instance.materials) {
        w.text(symbol);
        w.text(material);
      }
    }
    w.uint(frames.length);
    if (!frames.length) continue;
    w.uint(mask, 1);
    frames.forEach((frame, index) => {
      w.uint(frame.id);
      if (!index || (mask & 1)) {
        for (const value of frame.rotation) w.int16(Math.round(value * quant));
      }
      for (const field of fields) {
        frame[field].forEach((value, i) => {
          if (!index || (mask & bit(field, i))) w.float(value);
        });
      }
    });
  }
  return w.finish();
}

export function updateFrames(node, frames) {
  node.frames = frames;
  node.mask = 0;
  for (const frame of frames.slice(1)) {
    if (!near(frames[0].rotation, frame.rotation)) node.mask |= 1;
    for (const field of fields) {
      frame[field].forEach((v, i) => {
        if (v !== frames[0][field][i]) node.mask |= bit(field, i);
      });
    }
  }
}

function readGeometry(r, version) {
  const name = r.text();
  const group = r.text();
  const transform = version === 1 ? transpose(r.list(16, () => r.float())) : identity;
  assert(near(transform, identity), `Преобразование GEOM SC3D v${version} в ${name} не поддерживается`);
  const sources = r.list(r.uint(1), () => {
    const semantic = r.text();
    const offset = r.uint(1);
    const set = r.uint(1);
    const width = r.uint(1);
    const storedScale = r.float();
    const scale = version === 1 ? storedScale / quant : storedScale;
    assert(width > 0 && width <= 4 && scale >= 0, `Неверный поток ${semantic}`);
    const count = r.uint(4);
    const start = r.offset;
    const data = r.list(count, () => r.list(width, () => r.int16() * scale / (version === 1 ? 1 : quant)));
    return { semantic, offset, set, width, scale, data, start };
  }).sort((a, b) => a.offset - b.offset);
  assert.equal(sources.map(s => `${s.semantic}:${s.width}`).join(' '), 'POSITION:3 NORMAL:3 TEXCOORD:2',
    `Ожидались POSITION, NORMAL и TEXCOORD в ${name}`);
  const readMatrix = () => transpose(r.list(16, () => r.float()));
  const shape = r.uint(1) ? readMatrix() : null;
  const joints = r.list(r.uint(1), () => ({ name: r.text(), bind: readMatrix() }));
  const weights = r.list(r.uint(4), () => {
    const ids = r.list(4, () => r.uint(1));
    const values = r.list(4, () => r.uint());
    const sum = values.reduce((a, b) => a + b, 0);
    assert(sum && ids.every((id, i) => !values[i] || id < joints.length), `Неверные веса ${name}`);
    return { ids, values: values.map(value => value / sum) };
  });
  assert.equal(weights.length, joints.length ? sources[0].data.length : 0, `Не совпадают веса ${name}`);
  const groups = r.list(r.uint(1), () => {
    const material = r.text();
    const count = r.uint(4);
    assert.equal(r.uint(1), 3, 'Поддерживаются только треугольники');
    const size = r.uint(1);
    assert(size >= 1 && size <= 4, 'Неверная ширина индекса');
    const corners = r.list(count * 3, () => sources.map(source => {
      const id = r.uint(size);
      assert(id < source.data.length, `Индекс ${source.semantic} вне диапазона в ${name}`);
      return id;
    }));
    return { material, corners };
  });
  r.end();
  return { name, group, transform, sources, shape, joints, weights, groups };
}

function writeGeometry(geo, original, version) {
  if (geo.patches) {
    const result = Buffer.from(original);
    for (const { source, index, values } of geo.patches) {
      values.forEach((value, i) => {
        const address = source.start + (index * source.width + i) * 2;
        const factor = version === 1 ? 1 : quant;
        result.writeInt16BE(Math.round(value * factor / source.scale), address);
      });
    }
    return result;
  }
  const w = new Writer();
  w.text(geo.name);
  w.text(geo.group);
  if (version === 1) transpose(geo.transform).forEach(value => w.float(value));
  w.uint(geo.sources.length, 1);
  for (const source of geo.sources) {
    w.text(source.semantic);
    w.uint(source.offset, 1);
    w.uint(source.set, 1);
    w.uint(source.width, 1);
    const max = source.data.reduce((max, row) => Math.max(max, ...row.map(Math.abs)), 0);
    const scale = Math.fround(Math.max(max / (version === 1 ? 32767 : 1), source.scale)) || 1;
    w.float(version === 1 ? scale * quant : scale);
    w.uint(source.data.length, 4);
    for (const row of source.data) {
      for (const value of row) w.int16(Math.round(value * (version === 1 ? 1 : quant) / scale));
    }
  }
  const writeMatrix = values => transpose(values).forEach(value => w.float(value));
  w.uint(Number(Boolean(geo.shape)), 1);
  if (geo.shape) writeMatrix(geo.shape);
  w.uint(geo.joints.length, 1);
  for (const joint of geo.joints) {
    w.text(joint.name);
    writeMatrix(joint.bind);
  }
  w.uint(geo.weights.length, 4);
  for (const { ids, values } of geo.weights) {
    ids.forEach(id => w.uint(id, 1));
    const packed = values.map(value => Math.round(value * 65535));
    packed[values.indexOf(Math.max(...values))] += 65535 - packed.reduce((a, b) => a + b, 0);
    packed.forEach(value => w.uint(value));
  }
  w.uint(geo.groups.length, 1);
  const count = Math.max(...geo.sources.map(source => source.data.length));
  assert(count <= 65535, `Слишком много вершин в ${geo.name}`);
  const size = count > 255 ? 2 : 1;
  for (const group of geo.groups) {
    w.text(group.material);
    w.uint(group.corners.length / 3, 4);
    w.uint(3, 1);
    w.uint(size, 1);
    for (const corner of group.corners) corner.forEach(index => w.uint(index, size));
  }
  return w.finish();
}

export function readScw(buffer) {
  const blocks = unpack(buffer);
  const header = new Reader(blocks[0].data);
  const version = header.uint();
  assert([1, 2].includes(version), `Поддерживается SC3D версии 1 и 2, получена версия ${version}`);
  const fps = header.uint();
  const start = header.uint();
  const end = header.uint();
  const meshes = [];
  const materials = [];
  let nodes;
  for (const block of blocks) {
    const r = new Reader(block.data);
    if (block.type === 'NODE') {
      assert(!nodes, 'Несколько блоков NODE');
      nodes = r.list(r.uint(), () => readNode(r));
      r.end();
    } else if (block.type === 'GEOM') {
      meshes.push(readGeometry(r, version));
    } else if (block.type === 'MATE') {
      const name = r.text();
      const shader = r.text();
      const maps = block.data.toString('latin1').match(/[\w/.-]+\.(?:png|ktx|webp|jpg)/gi) ?? [];
      materials.push({ name, shader, maps });
    }
  }
  assert(nodes?.length, 'Нет узлов NODE');
  const byName = new Map(nodes.map(node => [node.name, node]));
  assert.equal(byName.size, nodes.length, 'Повторяющиеся имена узлов');
  for (const node of nodes) {
    if (node.parent) assert(byName.has(node.parent), `Нет родителя ${node.parent}`);
    node.frames.forEach(pose);
  }
  for (const mesh of meshes) {
    for (const joint of mesh.joints) assert(byName.has(joint.name), `Нет кости ${joint.name}`);
  }
  const animated = !meshes.length || nodes.some(node => node.frames.length > 1);
  if (animated) assert(fps > 0, 'Нулевой FPS');
  return { blocks, version, fps, start, end, meshes, materials, nodes, byName, animated };
}

export function writeScw(model, changed = new Set()) {
  let index = 0;
  const blocks = model.blocks.map(block => {
    if (block.type === 'NODE') return { type: 'NODE', data: writeNodes(model.nodes) };
    if (block.type === 'GEOM') {
      const mesh = model.meshes[index++];
      if (changed.has(mesh.name)) return { type: 'GEOM', data: writeGeometry(mesh, block.data, model.version) };
    }
    return block;
  });
  const buffer = pack(blocks);
  readScw(buffer);
  return buffer;
}

export function rigFor(model, reference = model) {
  const meshNodes = new Set(model.nodes.filter(n => n.instances.length).map(n => n.name));
  const bones = model.nodes.filter(n => !meshNodes.has(n.name));
  const bind = new Map();
  for (const mesh of reference.meshes) {
    for (const joint of mesh.joints) {
      const value = multiply(joint.bind, mesh.shape ?? identity);
      if (!bind.has(joint.name)) bind.set(joint.name, value);
    }
  }
  const world = new Map();
  const rest = new Map();
  function visit(node) {
    if (world.has(node.name)) {
      assert(world.get(node.name), 'Цикл в иерархии SCW');
      return world.get(node.name);
    }
    world.set(node.name, null);
    const base = reference.byName.get(node.name) ?? node;
    const parent = node.parent ? visit(model.byName.get(node.parent)) : identity;
    const frame = pose(base.frames[0]);
    rest.set(node.name, frame);
    const result = multiply(parent, matrix(frame));
    world.set(node.name, result);
    return result;
  }
  bones.forEach(visit);
  const groups = new Set(model.meshes.map(mesh => mesh.group));
  const joints = bones.filter(node => !groups.has(node.name));
  return { bones, joints, rest, world, bind };
}

export function expandGroup(mesh, group) {
  const vertices = [];
  const ids = new Map();
  const [positions, normals, uv] = mesh.sources;
  const indices = group.corners.map(corner => {
    const key = corner.join('/');
    if (!ids.has(key)) {
      const [p, n, t] = corner;
      const weight = mesh.weights[p];
      const influences = weight?.ids.flatMap((id, i) => weight.values[i] > 0
        ? [[mesh.joints[id].name, weight.values[i]]] : []) ?? [];
      ids.set(key, vertices.length);
      vertices.push({ position: positions.data[p], normal: unit(normals.data[n]), uv: uv.data[t], influences });
    }
    return ids.get(key);
  });
  return { material: group.material, vertices, indices };
}
