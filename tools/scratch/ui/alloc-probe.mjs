// Which loop constructs allocate in this Chrome? Isolated variants of the graph's hot loop, measured with the
// sampling heap profiler (1-byte interval, collected objects included) after a light and a heavy warm-up so that
// both the mid-tier and the top-tier JIT are covered.
//
//   node tools/scratch/ui/alloc-probe.mjs
import { launch, sleep } from '../../lib/browser.mjs';
import { previewUrl } from './lib.mjs';

const { browser, context, page } = await launch({ headless: true, width: 1280, height: 720 });
const cdp = await context.newCDPSession(page);

function sumFor(profile, name) {
  let bytes = 0;
  const walk = (node) => {
    if (node.callFrame.functionName === name) bytes += node.selfSize;
    for (const child of node.children ?? []) walk(child);
  };
  walk(profile.head);
  return bytes;
}

try {
  await page.goto(await previewUrl());
  await page.waitForFunction(() => window.__ui && window.__mock);
  await page.evaluate(() => {
    window.__ui.setVisible(false);
    const N = 240;
    const buf = new Float32Array(N);
    for (let i = 0; i < N; i++) buf[i] = 6.1 + Math.random();
    const canvas = document.createElement('canvas');
    canvas.width = 261;
    canvas.height = 74;
    const ctx = canvas.getContext('2d');
    const state = { range: 20.5, scale: 3.37 };
    window.__probe = {
      N,
      // Running float maximum, assigned on (almost) every sample: the pattern of the current trace().
      floatAcrossBranch() {
        let out = 0;
        let peak = 0;
        for (let i = 0; i < N; i++) {
          if (i & 1) {
            out += (peak * 3.37 + 0.5) | 0;
            peak = 0;
          }
          const v = buf[i];
          if (v > peak) peak = v;
        }
        return out;
      },
      // Running float maximum that is rarely assigned: the pattern of the peak scan in draw().
      floatRunningMax() {
        let peak = 0;
        for (let i = 0; i < N; i++) {
          const v = buf[i];
          if (v > peak) peak = v;
        }
        return (peak * 100) | 0;
      },
      // Float accumulator without a branch: the pattern of the legend mean.
      floatSum() {
        let sum = 0;
        for (let i = 0; i < N; i++) sum += buf[i];
        return (sum * 10) | 0;
      },
      // The same maximum kept in whole pixels.
      intAcrossBranch() {
        const scale = state.scale;
        let out = 0;
        let top = 0;
        for (let i = 0; i < N; i++) {
          if (i & 1) {
            out += top;
            top = 0;
          }
          const rise = (buf[i] * scale + 0.5) | 0;
          if (rise > top) top = rise;
        }
        return out;
      },
      lineToInt() {
        ctx.beginPath();
        for (let i = 0; i < N; i++) ctx.lineTo(i, (buf[i] * 3.37 + 0.5) | 0);
        return 0;
      },
      lineToFloat() {
        ctx.beginPath();
        for (let i = 0; i < N; i++) ctx.lineTo(i * 1.0878, 70 - buf[i] * 3.37);
        return 0;
      },
      // Float read from an object field and compared with a float parameter (no store).
      floatParam(limit) {
        let count = 0;
        for (let i = 0; i < N; i++) if (buf[i] < limit) count++;
        return count;
      },
      // A float merged with a function parameter by a conditional: `peak < range ? peak : range` in trace().
      floatMergedWithParam(limit) {
        let out = 0;
        for (let i = 0; i < N; i++) {
          const v = buf[i];
          out += ((v < limit ? v : limit) * 3.37 + 0.5) | 0;
        }
        return out;
      },
      // The same clamp done after converting to whole pixels (only integers are merged).
      intClampedByParam(limit) {
        const scale = state.scale;
        const limitPx = (limit * scale + 0.5) | 0;
        let out = 0;
        for (let i = 0; i < N; i++) {
          const v = buf[i];
          out += v >= limit ? limitPx : (v * scale + 0.5) | 0;
        }
        return out;
      },
    };
    window.__run = (name, times) => {
      const fn = window.__probe[name];
      let acc = 0;
      for (let i = 0; i < times; i++) acc += fn(20.5);
      return acc;
    };
  });

  const names = [
    'floatAcrossBranch',
    'floatRunningMax',
    'floatSum',
    'intAcrossBranch',
    'lineToInt',
    'lineToFloat',
    'floatParam',
    'floatMergedWithParam',
    'intClampedByParam',
  ];
  const stages = [
    ['after 300 calls', 300],
    ['after 5k calls', 4700],
    ['after 100k calls', 95000],
  ];
  const table = {};
  for (const name of names) table[name] = [];

  for (const [, warm] of stages) {
    for (const name of names) {
      await page.evaluate(([n, times]) => window.__run(n, times), [name, warm]);
    }
    await sleep(1200); // let concurrent compile jobs finish and install
    for (const name of names) {
      await page.evaluate(([n, times]) => window.__run(n, times), [name, 50]);
      await cdp.send('HeapProfiler.startSampling', {
        samplingInterval: 1,
        includeObjectsCollectedByMajorGC: true,
        includeObjectsCollectedByMinorGC: true,
      });
      const calls = 200;
      await page.evaluate(([n, times]) => window.__run(n, times), [name, calls]);
      const { profile } = await cdp.send('HeapProfiler.stopSampling');
      table[name].push(sumFor(profile, name) / (calls * 240));
    }
  }

  console.log(`bytes allocated per loop iteration (240 iterations per call)\n`);
  console.log(`${'variant'.padEnd(22)}${stages.map(([label]) => label.padStart(18)).join('')}`);
  for (const name of names) console.log(`${name.padEnd(22)}${table[name].map((v) => v.toFixed(2).padStart(18)).join('')}`);
  console.log(`\nChrome ${await browser.version()}`);
} finally {
  await browser.close();
}
