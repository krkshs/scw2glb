import assert from 'node:assert/strict';
import { identity, matrix, multiply, near, paths, pose, sample, unit } from './math.js';
import { expandGroup, rigFor, updateFrames, writeScw } from './scw.js';

const quant = 32512;

function weightsFor(vertex, mesh) {
  const pairs = new Map();
  for (const [name, value] of vertex.influences) {
    assert(value >= 0 && Number.isFinite(value), `Некорректный вес ${mesh.name}`);
    if (!value) continue;
    const id = mesh.joints.findIndex(joint => joint.name === name);
    assert(id >= 0, `Кость ${name} не привязана к ${mesh.name} в исходнике`);
    pairs.set(id, (pairs.get(id) ?? 0) + value);
  }
  const sorted = [...pairs].sort((a, b) => b[1] - a[1] || a[0] - b[0]);
  assert(sorted.length <= 4 && Boolean(sorted.length) === Boolean(mesh.joints.length),
    `Проверьте веса вершин ${mesh.name}`);
  const sum = sorted.reduce((total, pair) => total + pair[1], 0);
  const ids = [];
  const values = [];
  for (let i = 0; i < 4; i++) {
    ids.push(sorted[i]?.[0] ?? 0);
    values.push(sorted[i] ? sorted[i][1] / sum : 0);
  }
  return { ids, values };
}

function sameWeights(a, b) {
  const weights = new Map(a.influences);
  return weights.size === b.influences.length && b.influences.every(([name, value]) =>
    Math.abs(weights.get(name) - value) <= 1e-6);
}

// При сохранённых индексах меняем только нужные int16, сохраняя исходные веса и швы.
function findPatches(mesh, groups, external, version) {
  const changes = new Map();
  const tolerance = external ? [1e-5, 0.0006, 1e-6] : [1e-6, 1e-6, 1e-6];
  for (const [i, group] of groups.entries()) {
    const original = expandGroup(mesh, mesh.groups[i]);
    if (group.indices.length !== original.indices.length) return null;
    for (const [j, id] of group.indices.entries()) {
      const current = group.vertices[id];
      const base = original.vertices[original.indices[j]];
      if (!sameWeights(current, base)) return null;
      const vectors = [current.position, unit(current.normal), current.uv];
      const old = [base.position, base.normal, base.uv];
      const corner = mesh.groups[i].corners[j];
      for (let k = 0; k < corner.length; k++) {
        const index = corner[k];
        const source = mesh.sources[k];
        const key = `${k}/${index}`;
        const values = near(vectors[k], old[k], tolerance[k]) ? null : vectors[k];
        const limit = source.scale * (version === 1 ? 32767 : 1);
        if (values && (!limit || values.some(v => Math.abs(v) > limit))) return null;
        if (changes.has(key)) {
          const previous = changes.get(key).values;
          if (Boolean(values) !== Boolean(previous) || (values && !near(previous, values, tolerance[k]))) return null;
        } else {
          changes.set(key, { source, index, values });
        }
      }
    }
  }
  return [...changes.values()].filter(change => change.values);
}

function restoreMesh(mesh, incoming, external, version) {
  assert(incoming?.length === mesh.groups.length, `Изменился набор материалов или отсутствует ${mesh.name}`);
  const remaining = [...incoming];
  const groups = mesh.groups.map(group => {
    const index = remaining.findIndex(item => item.material === group.material);
    assert(index >= 0, `В ${mesh.name} не найден материал ${group.material}`);
    const [item] = remaining.splice(index, 1);
    assert(item.indices.length && item.indices.length % 3 === 0, `Повреждены треугольники ${mesh.name}`);
    for (const vertex of item.vertices) {
      assert(vertex.position?.length === 3 && vertex.normal?.length === 3 && vertex.uv?.length === 2 &&
        [...vertex.position, ...vertex.normal, ...vertex.uv].every(Number.isFinite),
      `Неверные данные вершины ${mesh.name}`);
    }
    assert(item.indices.every(id => Number.isInteger(id) && item.vertices[id]), `Индексы вне ${mesh.name}`);
    return item;
  });
  mesh.patches = findPatches(mesh, groups, external, version);
  if (mesh.patches) return mesh.patches.length > 0;

  // В SCW индексы позиции, нормали и UV независимы. Швы UV не должны разрывать веса.
  const lookup = mesh.sources.map(() => new Map());
  for (const source of mesh.sources) source.data = [];
  mesh.weights = [];
  for (const [i, group] of groups.entries()) {
    const vertices = group.vertices.map(vertex => {
      const weights = weightsFor(vertex, mesh);
      const vectors = [vertex.position, unit(vertex.normal), vertex.uv];
      return vectors.map((values, k) => {
        const key = k ? values.join(',') : [...values, ...weights.ids, ...weights.values].join(',');
        if (!lookup[k].has(key)) {
          lookup[k].set(key, mesh.sources[k].data.length);
          mesh.sources[k].data.push(values);
          if (k === 0 && mesh.joints.length) mesh.weights.push(weights);
        }
        return lookup[k].get(key);
      });
    });
    mesh.groups[i].corners = group.indices.map(id => vertices[id]);
  }
  return true;
}

function restoreTrack(model, node, channels, rest, external) {
  const original = node.frames.map(frame => ({ ...pose(frame), time: Math.max(0, frame.id - 1) / model.fps }));
  const times = [...new Set(channels.flatMap(channel => channel.times))].sort((a, b) => a - b);
  const end = model.end || node.frames.at(-1).id;
  assert(times.length && times.at(-1) * model.fps <= end - 1 + 0.001,
    `Анимация ${node.name} длиннее ${end} кадров. Установите ${model.fps} FPS и начало в 0`);
  function at(time) {
    const value = { ...rest };
    for (const channel of channels) {
      if (channel.path) value[channel.path] = channel.at(time);
      else Object.assign(value, channel.at(time));
    }
    return pose(value);
  }
  const parent = model.byName.get(node.parent);
  const hidden = frames => frames.every(frame => frame.scale.every(v => v === 0));
  // При нулевом масштабе родителя Blender не может восстановить локальную позицию потомка.
  if (external && parent?.frames.length && hidden(parent.frames) && hidden(original) && hidden(times.map(at))) {
    return false;
  }
  const stepped = channels.some(channel => channel.mode === 'STEP' &&
    channel.times.some(t => !near(channel.at(t), channel.at(channel.times[0]))));
  const points = new Set([...times, ...original.map(frame => frame.time)]);
  const identical = [...points].every(time => {
    const old = sample(original, time);
    const current = at(time);
    return near(matrix(old), matrix(current), external ? 1e-5 : 1e-6);
  });
  if (identical && !stepped) return false;

  const ids = new Set(times.map(time => Math.round(time * model.fps) + 1));
  if (stepped || times.some(t => Math.abs(t * model.fps - Math.round(t * model.fps)) > 0.001)) {
    for (let id = 1; id <= end; id++) ids.add(id);
  }
  const result = [...ids].sort((a, b) => a - b).map(id => {
    const time = (id - 1) / model.fps;
    const frame = at(time);
    const source = node.frames.find(key => key.id === id);
    if (source) {
      for (const path of paths) {
        if (near(frame[path], pose(source)[path], 1e-6)) frame[path] = source[path];
      }
    }
    if (hidden([frame]) && hidden(original)) frame.rotation = node.frames[0].rotation;
    return { ...frame, id: ids.size === 1 && node.frames[0].id === 0 ? 0 : id };
  });
  updateFrames(node, result);
  return true;
}

export function restore(model, scene) {
  const external = !scene.metadata;
  const rig = rigFor(model);
  const changed = new Set();
  const animated = [];
  assert.equal(scene.meshes.size, model.meshes.length, 'Число мешей отличается от исходного SCW');
  assert.equal(Boolean(scene.tracks.size), model.animated, 'Модель и анимация должны быть в разных файлах');
  for (const name of scene.tracks.keys()) assert(model.byName.has(name), `Лишний канал ${name}`);
  for (const node of rig.bones) {
    const value = scene.nodes.get(node.name);
    assert(value, `Не найден узел ${node.name}`);
    if (value.parent !== node.parent) {
      const root = scene.nodes.get(value.parent);
      assert(!node.parent && root && !root.parent && near(matrix(root), identity),
        `Изменилась иерархия ${node.name}`);
    }
    if (model.animated && node.frames.length) {
      const channels = scene.tracks.get(node.name);
      assert(channels, `Не найден канал анимации ${node.name}`);
      if (restoreTrack(model, node, channels, value, external)) animated.push(node.name);
    } else {
      assert(near(matrix(value), matrix(node.frames[0]), external ? 0.001 : 0.00001),
        `Изменена исходная поза ${node.name}. Сохраните скелет в исходной позе`);
    }
  }
  for (const mesh of model.meshes) {
    const actual = scene.binds.get(mesh.name) ?? [];
    assert.equal(actual.length, mesh.joints.length, `Изменился набор привязок ${mesh.name}`);
    for (const joint of mesh.joints) {
      const value = actual.find(item => item.name === joint.name)?.matrix;
      const matrixValue = multiply(joint.bind, mesh.shape ?? identity);
      assert(value && near(matrixValue, value, 0.0001), `Изменилась матрица привязки ${mesh.name}/${joint.name}`);
    }
    if (restoreMesh(mesh, scene.meshes.get(mesh.name), external, model.version)) changed.add(mesh.name);
  }
  return { buffer: writeScw(model, changed), meshes: [...changed], animated };
}
