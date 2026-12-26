import test from 'node:test'
import assert from 'node:assert/strict'
import { alignTs, packetBlocks } from '../src/ts-reader.ts'

test('TS 任意字节跳转与连续读取一致，补包不覆盖音视频', () => {
  const data = Buffer.alloc(188 * 873)
  for (let i = 0; i < data.length; i += 188) {
    data[i] = 0x47
    data.writeUInt32BE(i, i + 4)
  }
  const size = 188 * 3561
  const read = (start: number, end: number) => Buffer.concat([...packetBlocks(data, size, start, end)])
  const full = read(0, size)
  const chunks = []
  for (let i = 0; i < size; i += 188) if (!full[i + 1]) chunks.push(full.subarray(i, i + 188))
  assert.deepEqual(Buffer.concat(chunks), data)
  for (const [a, b] of [
    [0, 1],
    [529, 188004],
    [92412, 188 * 512 + 5],
    [size - 1501, size],
  ]) {
    assert.deepEqual(read(a, b), full.subarray(a, b))
  }
  assert.throws(() => alignTs(Buffer.alloc(188), 0))
})
test('TS 分片时钟从零重启后，视频显示时间与节目时钟一起移动', () => {
  const b = Buffer.alloc(188)
  b.set([0x47, 0x41, 0, 0x30, 7, 16, 0, 0, 0, 0, 126, 0, 0, 0, 1, 224, 0, 0, 128, 128, 5, 33, 0, 1, 0, 1])
  alignTs(b, 2733.52)
  const clock = b.readUInt32BE(6) * 2 + (b[10] >> 7)
  assert.equal(clock, Math.round(2735.52 * 90000))
  const pts = (b[21] & 14) * 2 ** 29 + b[22] * 2 ** 22 + (b[23] >> 1) * 2 ** 15 + b[24] * 128 + (b[25] >> 1)
  assert.equal(pts, clock)
})
