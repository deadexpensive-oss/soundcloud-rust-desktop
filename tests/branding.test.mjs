import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = path => readFileSync(new URL('../' + path, import.meta.url));

test('browser and player use the same logo and transparent Windows artwork', () => {
  const extension = 'browser/extension/';
  assert.deepEqual(read(extension + 'soundwave-logo.svg'), read('src/assets/soundwave-logo.svg'));
  const ico = read('src/assets/soundwave.ico');
  assert.equal(ico.readUInt32LE(0), 0x10000);
  const sizes = new Map();
  for (let i = 0; i < ico.readUInt16LE(4); i++) {
    const dir = 6 + 16 * i;
    const size = ico[dir] || 256;
    const offset = ico.readUInt32LE(dir + 12);
    const bytes = ico.subarray(offset, offset + ico.readUInt32LE(dir + 8));
    assert.equal(bytes.toString('hex', 0, 8), '89504e470d0a1a0a');
    assert.equal(bytes.readUInt32BE(16), size);
    assert.equal(bytes.readUInt32BE(20), size);
    assert.equal(bytes[25], 6); // PNG truecolor with alpha
    sizes.set(size, bytes);
  }
  for (const size of [16, 20, 24, 32, 40, 48, 64, 128, 256]) assert.ok(sizes.has(size));
  const { icons } = JSON.parse(read(extension + 'manifest.json'));
  for (const [size, file] of Object.entries(icons)) {
    assert.deepEqual(read(extension + file), sizes.get(Number(size)));
  }
});
