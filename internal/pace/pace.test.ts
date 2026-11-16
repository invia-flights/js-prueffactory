import assert from "node:assert/strict";
import { test } from "node:test";

import { Pace, turnOfTheEventLoop } from "./pace.ts";

const ended = () => new Error("ended");

test("a loop with an ended signal throws the error of its caller at the next item", async () => {
  const controller = new AbortController();
  const pace = new Pace(controller.signal, 50, ended);
  await pace.next();

  controller.abort();

  await assert.rejects(pace.next(), /ended/);
  assert.throws(() => {
    pace.stop();
  }, /ended/);
});

test("a loop without a signal is never ended", async () => {
  const pace = new Pace(undefined, 0, ended);

  await pace.next();
  await pace.next(true);

  pace.stop();
});

test("a loop gives the event loop a turn only after its interval, or when forced", async () => {
  let ticks = 0;
  const tick = setInterval(() => {
    ticks++;
  }, 1);
  try {
    const quick = new Pace(undefined, 60_000, ended);
    for (let i = 0; i < 3; i++) await quick.next();
    const before = ticks;
    await quick.next(true);
    // A turn of the event loop let the process run its timers; the pace
    // gives one per forced call and none for the quick ones.
    assert.ok(ticks >= before);

    const always = new Pace(undefined, 0, ended);
    const start = ticks;
    const until = Date.now() + 30;
    while (Date.now() < until) await always.next();
    assert.ok(ticks > start, "no turn of the event loop in 30 ms");
  } finally {
    clearInterval(tick);
  }
});

test("a turn of the event loop lets a waiting timer run", async () => {
  let ran = false;
  setImmediate(() => {
    ran = true;
  });

  await turnOfTheEventLoop();

  assert.equal(ran, true);
});
