// Streaming replay helper for the acceptance contract:
//
//   Every byte position of this session's wrong-beat declarations and of each
//   piano's closed-take tail tokens is cut into single-byte chunks, then the
//   chunks are fed round-robin across pianos (lane 0 byte k, lane 1 byte k,
//   ...), so the incremental decoder in every lane is exercised at byte grain
//   under genuine cross-lane interleaving.
//
// The start/data frames are normally fed first as whole frames by the caller;
// this helper owns only the byte-sliced declaration + tail phase.

export function toBuffer(bytes) {
  if (Buffer.isBuffer(bytes)) return bytes;
  if (bytes instanceof Uint8Array) return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return Buffer.from(bytes);
}

export function feedByteInterleaved(assistant, lanes, { onFeed } = {}) {
  const buffers = lanes.map((lane) => ({
    streamId: lane.streamId >>> 0,
    bytes: toBuffer(lane.bytes),
  }));
  const maxLength = buffers.reduce((max, lane) => Math.max(max, lane.bytes.length), 0);
  let calls = 0;
  let bytesFed = 0;
  for (let offset = 0; offset < maxLength; offset++) {
    for (const lane of buffers) {
      if (offset >= lane.bytes.length) continue;
      const byte = lane.bytes.subarray(offset, offset + 1);
      assistant.ingest(lane.streamId, byte);
      calls++;
      bytesFed++;
      if (onFeed !== undefined) onFeed({ streamId: lane.streamId, offset, byte });
    }
  }
  return { calls, bytesFed, maxLength, lanes: buffers.length };
}

// Build the per-lane sliced byte image: concatenate the given frame buffers in
// order.  Callers pass the closed-tail END frames and the MARK declaration
// frames for one piano.
export function concatFrames(frames) {
  return Buffer.concat(frames.map(toBuffer));
}
