import assert from 'node:assert/strict';
import { crc32 } from 'node:zlib';

export class Reader {
  offset = 0;

  constructor(data) {
    this.data = data;
  }

  take(size) {
    const start = this.offset;
    this.offset += size;
    assert(this.offset <= this.data.length, `Обрезанный блок SCW на байте ${start}`);
    return this.data.subarray(start, this.offset);
  }

  uint(bytes = 2) {
    const value = this.data.readUIntBE(this.offset, bytes);
    this.offset += bytes;
    return value;
  }

  int16() {
    const value = this.data.readInt16BE(this.offset);
    this.offset += 2;
    return value;
  }

  float() {
    const value = this.data.readFloatBE(this.offset);
    assert(Number.isFinite(value), 'Некорректное число в SCW');
    this.offset += 4;
    return value;
  }

  text(size = this.uint()) {
    return this.take(size).toString('utf8');
  }

  list(count, read) {
    assert(count <= this.data.length - this.offset, `Некорректная длина массива SCW ${count}`);
    return Array.from({ length: count }, (_, i) => read(i));
  }

  end() {
    assert.equal(this.offset, this.data.length, 'В блоке SCW есть нераспознанные поля');
  }
}

export class Writer {
  data = Buffer.alloc(1024);
  offset = 0;

  reserve(size) {
    const start = this.offset;
    this.offset += size;
    if (this.offset > this.data.length) {
      const next = Buffer.alloc(Math.max(this.offset, this.data.length * 2));
      this.data.copy(next);
      this.data = next;
    }
    return start;
  }

  bytes(data) {
    const start = this.reserve(data.length);
    data.copy(this.data, start);
  }

  uint(value, size = 2) {
    assert(Number.isInteger(value), 'Ожидалось целое значение SCW');
    const start = this.reserve(size);
    this.data.writeUIntBE(value, start, size);
  }

  int16(value) {
    const start = this.reserve(2);
    this.data.writeInt16BE(value, start);
  }

  float(value) {
    assert(Number.isFinite(Math.fround(value)), 'Некорректное число для записи SCW');
    const start = this.reserve(4);
    this.data.writeFloatBE(value, start);
  }

  text(value) {
    const data = Buffer.from(value);
    this.uint(data.length);
    this.bytes(data);
  }

  finish() {
    return this.data.subarray(0, this.offset);
  }
}

export function unpack(buffer) {
  const r = new Reader(buffer);
  assert.equal(r.text(4), 'SC3D', 'Не найден заголовок SC3D');
  const blocks = [];
  while (r.offset < buffer.length) {
    const size = r.uint(4);
    const type = r.text(4);
    const data = r.take(size);
    const sum = crc32(buffer.subarray(r.offset - size - 4, r.offset));
    assert.equal(r.uint(4), sum, `Неверная CRC32 блока ${type}`);
    blocks.push({ type, data });
    if (type === 'WEND') break;
  }
  r.end();
  assert(blocks[0]?.type === 'HEAD' && blocks.at(-1)?.type === 'WEND', 'Нет HEAD или WEND');
  return blocks;
}

export function pack(blocks) {
  const w = new Writer();
  w.bytes(Buffer.from('SC3D'));
  for (const { type, data } of blocks) {
    const tag = Buffer.from(type, 'latin1');
    w.uint(data.length, 4);
    w.bytes(tag);
    w.bytes(data);
    w.uint(crc32(data, crc32(tag)), 4);
  }
  return w.finish();
}
