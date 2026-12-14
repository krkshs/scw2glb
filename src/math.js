import assert from 'node:assert/strict';
import { mat4, quat } from 'gl-matrix';

export const identity = Array.from(mat4.create());
export const origin = { translation: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] };
export const paths = Object.keys(origin);
export const transpose = matrix => mat4.transpose([], matrix);
export const multiply = (a, b) => mat4.multiply([], a, b);
export const inverse = matrix => mat4.invert([], matrix);
export const near = (a, b, tolerance = 1e-6) => a.length === b.length &&
  a.every((value, i) => Math.abs(value - b[i]) <= tolerance);

export function unit(values) {
  const length = Math.hypot(...values);
  assert(Number.isFinite(length) && length > 0, 'Невозможно нормализовать вектор');
  return values.map(value => value / length);
}

export function pose(frame = origin) {
  const { translation, rotation, scale } = frame;
  const valid = rotation.some(Boolean);
  assert(valid || scale.every(value => value === 0), 'Нулевой поворот видимой кости');
  return { translation, rotation: valid ? unit(rotation) : origin.rotation, scale };
}

export function matrix(frame) {
  const { translation, rotation, scale } = pose(frame);
  return mat4.fromRotationTranslationScale([], rotation, translation, scale);
}

export function decompose(input) {
  const translation = mat4.getTranslation([], input);
  const scale = mat4.getScaling([], input);
  if (scale.every(value => value === 0)) return { ...origin, translation, scale };
  assert(scale.every(Boolean), 'Не поддерживается частично нулевой масштаб в матрице');
  if (mat4.determinant(input) < 0) scale[0] *= -1;
  const basis = [0, 1, 2].flatMap(i => input.slice(i * 4, i * 4 + 3).map(v => v / scale[i]));
  const rotation = unit(quat.fromMat3([], basis));
  const result = { translation, rotation, scale };
  assert(near(matrix(result), input, 0.0001), 'Матрица с перекосом не представима в SCW');
  return result;
}

export function blend(a, b, t, path) {
  if (path === 'rotation') return unit(quat.slerp([], a, b, t));
  return a.map((value, i) => value + (b[i] - value) * t);
}

export function sample(keys, time) {
  const next = keys.findIndex(key => key.time >= time - 1e-6);
  if (next < 0) return keys.at(-1);
  const b = keys[next];
  if (!next || Math.abs(time - b.time) < 1e-6) return b;
  const a = keys[next - 1];
  const t = (time - a.time) / (b.time - a.time);
  return Object.fromEntries(paths.map(path => [path, blend(a[path], b[path], t, path)]));
}
