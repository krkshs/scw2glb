import assert from 'node:assert/strict';
import { Document, NodeIO } from '@gltf-transform/core';
import { blend, identity, inverse, near, paths, pose, unit } from './math.js';
import { expandGroup, rigFor } from './scw.js';

const io = new NodeIO();
const flip = ([u, v]) => [u, 1 - v];

export async function writeGlb(model, reference, name, metadata) {
  const doc = new Document();
  const scene = doc.createScene(name);
  doc.getRoot().setDefaultScene(scene).setExtras({ scw2glb: metadata });
  const buffer = doc.createBuffer();
  const rig = rigFor(model, reference);
  const nodes = new Map();
  const materials = new Map();
  function accessor(type, values, ArrayType = Float32Array) {
    return doc.createAccessor().setType(type).setArray(new ArrayType(values)).setBuffer(buffer);
  }
  for (const { name } of rig.bones) {
    const rest = rig.rest.get(name);
    nodes.set(name, doc.createNode(name)
      .setTranslation(rest.translation).setRotation(rest.rotation).setScale(rest.scale));
  }
  for (const bone of rig.bones) {
    const parent = bone.parent ? nodes.get(bone.parent) : scene;
    parent.addChild(nodes.get(bone.name));
  }
  const jointIds = new Map(rig.joints.map(({ name }, i) => [name, i]));
  const roots = rig.joints.filter(joint => !joint.parent);
  const skin = doc.createSkin();
  if (roots.length === 1) {
    const root = nodes.get(roots[0].name);
    skin.setName(root.getName()).setSkeleton(root);
  }
  const binds = [];
  for (const joint of rig.joints) {
    skin.addJoint(nodes.get(joint.name));
    binds.push(...(rig.bind.get(joint.name) ?? inverse(rig.world.get(joint.name)) ?? identity));
  }
  skin.setInverseBindMatrices(accessor('MAT4', binds));

  for (const geo of model.meshes) {
    const mesh = doc.createMesh(geo.name);
    const node = doc.createNode(geo.name).setMesh(mesh);
    if (geo.joints.length) node.setSkin(skin);
    scene.addChild(node);
    for (const group of geo.groups) {
      const { vertices, indices, material } = expandGroup(geo, group);
      if (!materials.has(material)) {
        const info = model.materials.find(item => item.name === material);
        const mat = doc.createMaterial(material).setMetallicFactor(material.includes('metal') ? 1 : 0)
          .setRoughnessFactor(0.65).setExtras(info ?? {});
        materials.set(material, mat);
      }
      const primitive = doc.createPrimitive().setMaterial(materials.get(material))
        .setIndices(accessor('SCALAR', indices, vertices.length < 65535 ? Uint16Array : Uint32Array))
        .setAttribute('POSITION', accessor('VEC3', vertices.flatMap(v => v.position)))
        .setAttribute('NORMAL', accessor('VEC3', vertices.flatMap(v => v.normal)))
        .setAttribute('TEXCOORD_0', accessor('VEC2', vertices.flatMap(v => flip(v.uv))));
      if (geo.joints.length) {
        const joints = [];
        const weights = [];
        for (const vertex of vertices) {
          for (let i = 0; i < 4; i++) {
            const pair = vertex.influences[i];
            joints.push(pair ? jointIds.get(pair[0]) : 0);
            weights.push(pair?.[1] ?? 0);
          }
        }
        primitive.setAttribute('JOINTS_0', accessor('VEC4', joints, Uint16Array));
        primitive.setAttribute('WEIGHTS_0', accessor('VEC4', weights));
      }
      mesh.addPrimitive(primitive);
    }
  }
  if (model.animated) {
    const animation = doc.createAnimation(name);
    for (const bone of rig.bones) {
      if (!bone.frames.length) continue;
      const times = bone.frames.map(frame => Math.max(0, frame.id - 1) / model.fps);
      const input = accessor('SCALAR', times);
      const keys = bone.frames.map(pose);
      for (const path of paths) {
        const values = keys.map(key => key[path]);
        if (path === 'rotation') {
          // Держим соседние кватернионы в одном полушарии.
          for (let i = 1; i < values.length; i++) {
            if (values[i].reduce((sum, v, j) => sum + v * values[i - 1][j], 0) < 0) {
              values[i] = values[i].map(v => -v);
            }
          }
        }
        const sampler = doc.createAnimationSampler().setInterpolation('LINEAR')
          .setInput(input).setOutput(accessor(path === 'rotation' ? 'VEC4' : 'VEC3', values.flat()));
        const channel = doc.createAnimationChannel().setSampler(sampler)
          .setTargetNode(nodes.get(bone.name)).setTargetPath(path);
        animation.addSampler(sampler).addChannel(channel);
      }
    }
  }
  return Buffer.from(await io.writeBinary(doc));
}

function readGroup(primitive, joints) {
  assert(primitive.getMode() === 4 && !primitive.listTargets().length, 'Нужны треугольники без morph targets');
  const positions = primitive.getAttribute('POSITION');
  const normal = primitive.getAttribute('NORMAL');
  const uv = primitive.getAttribute('TEXCOORD_0');
  const bones = primitive.getAttribute('JOINTS_0');
  const weights = primitive.getAttribute('WEIGHTS_0');
  assert(positions && normal && uv, 'В GLB нужны позиции, нормали и UV');
  assert(!primitive.getAttribute('WEIGHTS_1'), 'В SCW доступно до 4 весов на вершину');
  const vertices = Array.from({ length: positions.getCount() }, (_, i) => {
    const ids = bones?.getElement(i, []);
    const influences = weights?.getElement(i, []).flatMap((weight, j) => weight > 0
      ? [[joints[ids[j]], weight]] : []) ?? [];
    return {
      position: positions.getElement(i, []), normal: normal.getElement(i, []),
      uv: flip(uv.getElement(i, [])), influences
    };
  });
  const indices = primitive.getIndices()?.getArray() ?? vertices.map((_, i) => i);
  return { material: primitive.getMaterial()?.getName(), vertices, indices: Array.from(indices) };
}

function readTrack(channel) {
  const path = channel.getTargetPath();
  const sampler = channel.getSampler();
  const times = Array.from(sampler.getInput().getArray());
  const output = sampler.getOutput();
  const mode = sampler.getInterpolation();
  assert(paths.includes(path) && ['LINEAR', 'STEP'].includes(mode), `Не поддерживается ${path} ${mode}`);
  assert(times.length > 0 && times.length === output.getCount(), 'Повреждён канал анимации');
  const values = times.map((time, i) => {
    assert(time >= 0 && (!i || time > times[i - 1]), 'Неверное время ключа');
    const value = output.getElement(i, []);
    return path === 'rotation' ? unit(value) : value;
  });
  function at(time) {
    const i = times.findIndex(t => t >= time - 1e-6);
    if (i < 0) return values.at(-1);
    if (!i || Math.abs(time - times[i]) < 1e-6) return values[i];
    if (mode === 'STEP') return values[i - 1];
    return blend(values[i - 1], values[i], (time - times[i - 1]) / (times[i] - times[i - 1]), path);
  }
  return { path, times, at, mode };
}

export async function readGlb(buffer) {
  assert.equal(buffer.readUInt32LE(8), buffer.length, 'Некорректный размер GLB');
  const doc = await io.readBinary(buffer);
  const root = doc.getRoot();
  const nodes = new Map();
  const meshes = new Map();
  const tracks = new Map();
  const binds = new Map();
  // Blender может дать объекту арматуры и корневой кости одно имя.
  const joints = new Set(root.listSkins().flatMap(skin => skin.listJoints()));
  const wrappers = new Set();
  for (const joint of joints) {
    const parent = joint.getParentNode();
    if (parent && !joints.has(parent) && !parent.getParentNode() && !parent.getMesh() &&
        parent.getName() === joint.getName() && near(parent.getMatrix(), identity)) {
      wrappers.add(parent);
    }
  }
  for (const node of root.listNodes()) {
    if (wrappers.has(node)) continue;
    const name = node.getName();
    const mesh = node.getMesh();
    if (!mesh) {
      assert(!nodes.has(name), `Повтор узла ${name}`);
      const parent = node.getParentNode();
      nodes.set(name, {
        parent: wrappers.has(parent) ? '' : parent?.getName() ?? '', translation: node.getTranslation(),
        rotation: node.getRotation(), scale: node.getScale()
      });
      continue;
    }
    assert(near(node.getWorldMatrix(), identity, 1e-4), `Примените трансформации объекта ${name}`);
    const jointNames = node.getSkin()?.listJoints().map(joint => joint.getName()) ?? [];
    const key = name || mesh.getName();
    assert(!meshes.has(key), `Повтор меша ${key}`);
    meshes.set(key, mesh.listPrimitives().map(primitive => readGroup(primitive, jointNames)));
  }
  for (const skin of root.listSkins()) {
    const matrices = skin.getInverseBindMatrices();
    skin.listJoints().forEach((joint, i) => {
      const value = matrices?.getElement(i, []) ?? identity;
      const name = joint.getName();
      assert(!binds.has(name) || near(binds.get(name), value, 0.0001), `Разные матрицы ${name}`);
      binds.set(name, value);
    });
  }
  assert(root.listAnimations().length <= 1, 'Сохраните каждую анимацию отдельным GLB');
  for (const channel of root.listAnimations()[0]?.listChannels() ?? []) {
    assert(!wrappers.has(channel.getTargetNode()), 'Анимацию объекта арматуры перенесите на корневую кость');
    const name = channel.getTargetNode().getName();
    if (!tracks.has(name)) tracks.set(name, []);
    tracks.get(name).push(readTrack(channel));
  }
  return { metadata: root.getExtras().scw2glb, meshes, nodes, tracks, binds };
}
