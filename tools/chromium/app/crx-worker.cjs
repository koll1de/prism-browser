'use strict';
const { parentPort, workerData } = require('node:worker_threads');
const { unpackCrx } = require('./crx.cjs');
const { bytes, id, destination } = workerData;
parentPort.postMessage(unpackCrx(Buffer.from(bytes),id,destination));
