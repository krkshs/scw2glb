import assert from 'node:assert/strict';
import { DOMParser } from '@xmldom/xmldom';
import { decompose, identity, matrix, multiply, near, sample, transpose } from './math.js';
import { rigFor } from './scw.js';

const escapeXml = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;').replaceAll('"', '&quot;');
const numbers = values => values.map(v => Number(v.toPrecision(10))).join(' ');
const asMatrix = value => numbers(transpose(value));
const input = (semantic, id, extra = '') => `<input semantic="${semantic}" source="#${id}"${extra}/>`;

function source(id, values, params, type = 'float', stride = params.length) {
  const tag = type === 'Name' ? 'Name_array' : 'float_array';
  const data = type === 'Name' ? values.join(' ') : numbers(values);
  return `<source id="${id}">
    <${tag} id="${id}-array" count="${values.length}">${data}</${tag}>
    <technique_common><accessor source="#${id}-array" count="${values.length / stride}" stride="${stride}">
      ${params.map(name => `<param name="${name}" type="${type}"/>`).join('')}
    </accessor></technique_common></source>`;
}

function geometry(mesh, id, symbol) {
  const [positions, normals, uv] = mesh.sources;
  const triangles = mesh.groups.map(group => `
    <triangles count="${group.corners.length / 3}" material="${symbol(group.material)}">
      ${input('VERTEX', `${id}-v`, ' offset="0"')}
      ${input('NORMAL', `${id}-n`, ' offset="1"')}
      ${input('TEXCOORD', `${id}-uv`, ' offset="2" set="0"')}
      <p>${group.corners.flat().join(' ')}</p>
    </triangles>`);
  return `<geometry id="${id}" name="${escapeXml(mesh.name)}"><mesh>
    ${source(`${id}-p`, positions.data.flat(), ['X', 'Y', 'Z'])}
    ${source(`${id}-n`, normals.data.flat(), ['X', 'Y', 'Z'])}
    ${source(`${id}-uv`, uv.data.flat(), ['S', 'T'])}
    <vertices id="${id}-v">${input('POSITION', `${id}-p`)}</vertices>
    ${triangles.join('\n')}</mesh></geometry>`;
}

function controller(mesh, id) {
  const counts = [];
  const weights = [];
  const pairs = [];
  for (const { ids, values } of mesh.weights) {
    counts.push(values.filter(Boolean).length);
    values.forEach((value, i) => {
      if (value > 0) {
        pairs.push(ids[i], weights.length);
        weights.push(value);
      }
    });
  }
  return `<controller id="${id}-skin"><skin source="#${id}">
    <bind_shape_matrix>${asMatrix(mesh.shape ?? identity)}</bind_shape_matrix>
    ${source(`${id}-j`, mesh.joints.map(j => j.name), ['JOINT'], 'Name')}
    ${source(`${id}-b`, mesh.joints.flatMap(j => transpose(j.bind)), ['TRANSFORM'], 'float4x4', 16)}
    ${source(`${id}-w`, weights, ['WEIGHT'])}
    <joints>${input('JOINT', `${id}-j`)}${input('INV_BIND_MATRIX', `${id}-b`)}</joints>
    <vertex_weights count="${counts.length}">
      ${input('JOINT', `${id}-j`, ' offset="0"')}${input('WEIGHT', `${id}-w`, ' offset="1"')}
      <vcount>${counts.join(' ')}</vcount><v>${pairs.join(' ')}</v>
    </vertex_weights></skin></controller>`;
}

function animation(node, fps, id) {
  const frames = node.frames;
  const times = frames.map(frame => Math.max(0, frame.id - 1) / fps);
  return `<animation id="${id}" name="${node.name}">
    ${source(`${id}-t`, times, ['TIME'])}
    ${source(`${id}-m`, frames.flatMap(frame => transpose(matrix(frame))), ['TRANSFORM'], 'float4x4', 16)}
    ${source(`${id}-i`, times.map(() => 'LINEAR'), ['INTERPOLATION'], 'Name')}
    <sampler id="${id}-s">${input('INPUT', `${id}-t`)}${input('OUTPUT', `${id}-m`)}${input('INTERPOLATION', `${id}-i`)}</sampler>
    <channel source="#${id}-s" target="${node.name}/transform"/></animation>`;
}

export function writeDae(model, reference, name, metadata) {
  const rig = rigFor(model, reference);
  const materials = [...new Set(model.meshes.flatMap(mesh => mesh.groups.map(g => g.material)))];
  const symbol = material => `mat${materials.indexOf(material)}`;
  const roots = rig.bones.filter(node => !node.parent);
  const joints = new Set(rig.joints.map(node => node.name));
  function tree(node) {
    assert(/^[\w.-]+$/.test(node.name), `Недопустимое имя COLLADA ${node.name}`);
    const children = rig.bones.filter(child => child.parent === node.name);
    return `<node id="${node.name}" sid="${node.name}" name="${node.name}" type="${joints.has(node.name) ? 'JOINT' : 'NODE'}">
      <matrix sid="transform">${asMatrix(matrix(rig.rest.get(node.name)))}</matrix>
      ${children.map(tree).join('\n')}</node>`;
  }
  const geometries = [];
  const skins = [];
  const instances = [];
  model.meshes.forEach((mesh, i) => {
    const id = `geo${i}`;
    geometries.push(geometry(mesh, id, symbol));
    const skinned = mesh.joints.length > 0;
    if (skinned) skins.push(controller(mesh, id));
    const tag = skinned ? 'instance_controller' : 'instance_geometry';
    const targets = [...new Set(mesh.groups.map(g => symbol(g.material)))];
    instances.push(`<node id="${id}-node" name="${escapeXml(mesh.name)}">
      <${tag} url="#${id}${skinned ? '-skin' : ''}">
        ${skinned ? roots.map(root => `<skeleton>#${root.name}</skeleton>`).join('') : ''}
        <bind_material><technique_common>
          ${targets.map(m => `<instance_material symbol="${m}" target="#${m}"/>`).join('')}
        </technique_common></bind_material>
      </${tag}></node>`);
  });
  const effects = materials.map(m => `<effect id="${symbol(m)}-fx"><profile_COMMON>
    <technique sid="common"><lambert><diffuse><color>0.8 0.8 0.8 1</color></diffuse></lambert></technique>
  </profile_COMMON></effect>`);
  const mats = materials.map(m => `<material id="${symbol(m)}" name="${escapeXml(m)}">
    <instance_effect url="#${symbol(m)}-fx"/></material>`);
  const animations = model.animated ? rig.bones.filter(n => n.frames.length)
    .map((node, i) => animation(node, model.fps, `anim${i}`)) : [];
  const library = (type, content) => content.length
    ? `<library_${type}>${content.join('\n')}</library_${type}>` : '';
  const date = new Date().toISOString();
  return Buffer.from(`<?xml version="1.0" encoding="utf-8"?>
<COLLADA xmlns="http://www.collada.org/2005/11/COLLADASchema" version="1.4.1">
  <asset><contributor><authoring_tool>scw2glb</authoring_tool></contributor>
    <created>${date}</created><modified>${date}</modified><unit name="meter" meter="1"/><up_axis>Y_UP</up_axis></asset>
  ${library('effects', effects)}
  ${library('materials', mats)}
  ${library('geometries', geometries)}
  ${library('controllers', skins)}
  ${library('animations', animations)}
  <library_visual_scenes><visual_scene id="Scene" name="${escapeXml(name)}">
    ${roots.map(tree).join('\n')}
    ${instances.join('\n')}
  </visual_scene></library_visual_scenes>
  <scene><instance_visual_scene url="#Scene"/></scene>
  <extra><technique profile="SCW2GLB"><scw>${escapeXml(JSON.stringify(metadata))}</scw></technique></extra>
</COLLADA>\n`);
}

const attr = (element, key) => element.getAttribute(key);
const all = (element, tag) => Array.from(element.getElementsByTagName(tag));
const children = (element, tag) => Array.from(element.childNodes).filter(child => child.tagName === tag);
const words = element => element.textContent.trim().split(/\s+/);
function floats(element) {
  const values = words(element).map(Number);
  assert(values.every(Number.isFinite), `Некорректные данные ${element.tagName}`);
  return values;
}

function parseSources(doc) {
  const sources = new Map();
  for (const element of all(doc, 'source')) {
    const accessor = all(element, 'accessor')[0];
    const data = all(element, 'float_array')[0];
    const values = data ? floats(data) : words(all(element, 'Name_array')[0]);
    const stride = Number(attr(accessor, 'stride') || 1);
    assert(stride > 0 && values.length === Number(attr(accessor, 'count')) * stride, 'Неверный размер массива DAE');
    sources.set(attr(element, 'id'), Array.from({ length: values.length / stride },
      (_, i) => values.slice(i * stride, (i + 1) * stride)));
  }
  function inputs(element) {
    const result = { width: 0 };
    for (const entry of children(element, 'input')) {
      const id = attr(entry, 'source').slice(1);
      const offset = Number(attr(entry, 'offset') || 0);
      result[attr(entry, 'semantic')] = { data: sources.get(id), offset };
      result.width = Math.max(result.width, offset + 1);
    }
    return result;
  }
  for (const v of all(doc, 'vertices')) sources.set(attr(v, 'id'), inputs(v).POSITION.data);
  return inputs;
}

function readSkin(skin, inputs, binds) {
  const { JOINT, INV_BIND_MATRIX } = inputs(all(skin, 'joints')[0]);
  const shape = all(skin, 'bind_shape_matrix')[0];
  const base = shape ? transpose(floats(shape)) : identity;
  JOINT.data.forEach(([name], i) => {
    const value = multiply(transpose(INV_BIND_MATRIX.data[i]), base);
    assert(!binds.has(name) || near(binds.get(name), value, 1e-5), `Разные привязки ${name}`);
    binds.set(name, value);
  });
  const weights = all(skin, 'vertex_weights')[0];
  const info = inputs(weights);
  const pairs = floats(all(weights, 'v')[0]);
  let cursor = 0;
  return floats(all(weights, 'vcount')[0]).map(count => {
    assert(count >= 0 && count <= 4, 'SCW допускает до 4 весов на вершину');
    return Array.from({ length: count }, () => {
      const joint = info.JOINT.data[pairs[cursor + info.JOINT.offset]][0];
      const weight = info.WEIGHT.data[pairs[cursor + info.WEIGHT.offset]][0];
      cursor += info.width;
      return [joint, weight];
    });
  });
}

function readTriangles(element, inputs, weights, materials) {
  const { VERTEX, NORMAL, TEXCOORD, width } = inputs(element);
  assert(VERTEX && NORMAL && TEXCOORD, 'В DAE требуются позиции, нормали и UV');
  const array = floats(all(element, 'p')[0]);
  assert.equal(array.length, Number(attr(element, 'count')) * 3 * width, 'Неверные индексы DAE');
  const vertices = [];
  const indices = [];
  const seen = new Map();
  for (let i = 0; i < array.length; i += width) {
    const key = array.slice(i, i + width).join('/');
    if (!seen.has(key)) {
      const p = array[i + VERTEX.offset];
      seen.set(key, vertices.length);
      vertices.push({
        position: VERTEX.data[p], normal: NORMAL.data[array[i + NORMAL.offset]],
        uv: TEXCOORD.data[array[i + TEXCOORD.offset]], influences: weights[p] ?? []
      });
    }
    indices.push(seen.get(key));
  }
  return { material: materials.get(attr(element, 'material')), vertices, indices };
}

export function readDae(buffer) {
  const xml = buffer.toString('utf8');
  assert(!/<!DOCTYPE/i.test(xml), 'DOCTYPE не поддерживается');
  const doc = new DOMParser().parseFromString(xml, 'application/xml');
  assert.equal(doc.documentElement.tagName, 'COLLADA');
  assert.equal(all(doc, 'up_axis')[0]?.textContent.trim(), 'Y_UP', 'Сохраните DAE с осью Y вверх');
  const inputs = parseSources(doc);
  const nodes = new Map();
  const tracks = new Map();
  const binds = new Map();
  const meshes = new Map();
  const skins = new Map();
  for (const skin of all(doc, 'skin')) {
    skins.set(attr(skin, 'source').slice(1), readSkin(skin, inputs, binds));
  }
  const materials = new Map(all(doc, 'material').map(m => [attr(m, 'id'), attr(m, 'name')]));
  for (const instance of all(doc, 'instance_material')) {
    materials.set(attr(instance, 'symbol'), materials.get(attr(instance, 'target').slice(1)));
  }
  for (const geo of all(doc, 'geometry')) {
    const weights = skins.get(attr(geo, 'id')) ?? [];
    const triangles = all(geo, 'triangles');
    assert(triangles.length, 'Сохраните модель с триангуляцией');
    meshes.set(attr(geo, 'name'), triangles.map(t => readTriangles(t, inputs, weights, materials)));
  }
  const names = new Map();
  for (const node of all(doc, 'node')) {
    const name = attr(node, 'name') || attr(node, 'id');
    names.set(attr(node, 'id'), name);
    const parent = names.get(attr(node.parentNode, 'id')) ?? '';
    const value = children(node, 'matrix')[0];
    const transform = value ? transpose(floats(value)) : identity;
    if (children(node, 'instance_controller').length || children(node, 'instance_geometry').length) {
      assert(near(transform, identity), `Примените трансформации объекта ${name}`);
      continue;
    }
    nodes.set(name, { ...decompose(transform), parent });
  }
  const samplers = new Map(all(doc, 'sampler').map(s => [attr(s, 'id'), inputs(s)]));
  for (const channel of all(doc, 'channel')) {
    const name = names.get(attr(channel, 'target').split('/')[0]);
    const data = samplers.get(attr(channel, 'source').slice(1));
    const times = data.INPUT.data.flat();
    const keys = data.OUTPUT.data.map((value, i) => {
      assert(value.length === 16 && data.INTERPOLATION.data[i][0] === 'LINEAR', 'Нужны линейные матричные ключи DAE');
      assert(times[i] >= 0 && (!i || times[i] > times[i - 1]), 'Неверное время ключа');
      return { time: times[i], ...decompose(transpose(value)) };
    });
    assert(!tracks.has(name), `Повтор анимации ${name}`);
    tracks.set(name, [{ times, at: time => sample(keys, time) }]);
  }
  const data = all(doc, 'scw')[0]?.textContent;
  return { metadata: data ? JSON.parse(data) : null, nodes, meshes, tracks, binds };
}
