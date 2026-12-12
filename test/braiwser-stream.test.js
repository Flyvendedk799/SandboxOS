import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { setTimeout as wait } from "node:timers/promises";
import { streamWindow } from "../packages/braiwser/src/stream.js";

test("Braiwser drops stale frames under pressure and detaches on close", async () => {
  const images = [], inputs = [];
  let detached = false;
  const ws = Object.assign(new EventEmitter(), {
    send(data) { if (Buffer.isBuffer(data)) images.push(data[0]); },
    close() { ws.emit("close"); },
  });
  const client = Object.assign(new EventEmitter(), {
    async send() {},
    async detach() { detached = true; },
  });
  const page = { _raw: { viewportSize: () => ({ width: 800, height: 600 }) } };
  const rec = {
    session: { _context: { newCDPSession: async () => client } },
    touch() {}, page: () => page, describe: async () => ({ tabs: [] }),
    async input({ text }) { if (text === "a") await wait(10); inputs.push(text); },
  };
  streamWindow(rec, ws, () => true);
  const frame = n => client.emit("Page.screencastFrame", { data: Buffer.from([n]).toString("base64"), sessionId: n });
  try {
    await wait(0);
    frame(1);
    await wait(60);
    frame(2);
    frame(3);
    frame(4);
    await wait(60);
    assert.deepEqual(images, [1, 2]);
    ws.emit("message", Buffer.from("ack"));
    assert.deepEqual(images, [1, 2, 4]);
    for (const text of ["a", "b"]) ws.emit("message", Buffer.from(JSON.stringify({ kind: "text", text })));
    await wait(50);
    assert.deepEqual(inputs, ["a", "b"]);
  } finally { ws.close(); }
  assert.ok(detached);
  assert.equal(rec.stopStream, undefined);
});

test("motion collapses behind a slow input without moving a click", async () => {
  const events = [];
  let release;
  const waiting = new Promise(resolve => { release = resolve; });
  const ws = Object.assign(new EventEmitter(), { send() {}, close() {} });
  const client = Object.assign(new EventEmitter(), { async send() {}, async detach() {} });
  const page = { _raw: { viewportSize: () => ({}) } };
  const rec = {
    session: { _context: { newCDPSession: async () => client } },
    touch() {}, page: () => page, describe: async () => ({}),
    async input(event) { events.push(event); await waiting; },
  };
  streamWindow(rec, ws, () => true);
  try {
    const send = input => ws.emit("message", Buffer.from(JSON.stringify(input)));
    send({ kind: "key", key: "Enter" });
    for (let x = 0; x < 100; x++) send({ kind: "move", x, y: 1 });
    send({ kind: "click", x: 99, y: 1 });
    for (let i = 0; i < 10; i++) send({ kind: "scroll", deltaX: 0, deltaY: 15 });
    release();
    await wait(0);
    assert.deepEqual(events, [
      { kind: "key", key: "Enter" }, { kind: "move", x: 99, y: 1 },
      { kind: "click", x: 99, y: 1 }, { kind: "scroll", deltaX: 0, deltaY: 150 },
    ]);
  } finally { rec.stopStream(); }
});
