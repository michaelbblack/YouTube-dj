'use strict';

/**
 * Worker thread: runs the CPU-heavy analysis off the main event loop so the
 * server keeps answering requests while tracks are being analyzed.
 */

const { parentPort, workerData } = require('worker_threads');
const { analyzePCM } = require('./analyzer');

try {
  const samples = new Float32Array(workerData.buffer, workerData.byteOffset || 0, workerData.length);
  const result = analyzePCM(samples, workerData.sampleRate, { videoId: workerData.videoId });
  parentPort.postMessage({ ok: true, result });
} catch (err) {
  parentPort.postMessage({ ok: false, error: err && err.message ? err.message : String(err) });
}
