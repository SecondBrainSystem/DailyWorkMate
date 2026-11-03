// Writes a SentencePiece model's vocabulary as "piece<TAB>score" lines (the bpe.vocab format sherpa-onnx needs to
// encode hot words). Reads the protobuf directly: ModelProto.pieces (field 1) = { piece: 1 string, score: 2 float }.
//   node scripts/bpe-vocab.cjs <bpe.model> <bpe.vocab>
const fs = require('node:fs')

function varint(buffer, state) {
  let result = 0, shift = 0, byte
  do { byte = buffer[state.offset++]; result += (byte & 0x7f) * 2 ** shift; shift += 7 } while (byte & 0x80)
  return result
}
function skip(buffer, state, wire) {
  if (wire === 0) varint(buffer, state)
  else if (wire === 1) state.offset += 8
  // Read the length first: `state.offset += varint(...)` would add it to the offset from before the length bytes.
  else if (wire === 2) { const length = varint(buffer, state); state.offset += length }
  else if (wire === 5) state.offset += 4
  else throw new Error('Unsupported protobuf wire type ' + wire)
}
function vocabulary(buffer) {
  const pieces = []
  const state = { offset: 0 }
  while (state.offset < buffer.length) {
    const key = varint(buffer, state), field = Math.floor(key / 8), wire = key % 8
    if (field !== 1 || wire !== 2) { skip(buffer, state, wire); continue }
    const end = varint(buffer, state) + state.offset
    let piece = '', score = 0
    while (state.offset < end) {
      const inner = varint(buffer, state), number = Math.floor(inner / 8), type = inner % 8
      if (number === 1 && type === 2) { const length = varint(buffer, state); piece = buffer.toString('utf8', state.offset, state.offset + length); state.offset += length }
      else if (number === 2 && type === 5) { score = buffer.readFloatLE(state.offset); state.offset += 4 }
      else skip(buffer, state, type)
    }
    pieces.push([piece, score])
  }
  return pieces
}
module.exports = { vocabulary }

if (require.main === module) {
  const [input, output] = process.argv.slice(2)
  const pieces = vocabulary(fs.readFileSync(input))
  fs.writeFileSync(output, pieces.map(([piece, score]) => piece + '\t' + score).join('\n') + '\n')
  console.log(pieces.length + ' pieces -> ' + output)
}
