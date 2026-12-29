'use strict';
// Worker thread around the Bergamot translation engine (WebAssembly). workerData.route holds
// the folders of one model, or of two models that meet in English.

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { parentPort, workerData } = require('worker_threads');

const CONFIG = `beam-size: 1
normalize: 1.0
word-penalty: 0
max-length-break: 128
mini-batch-words: 1024
workspace: 128
max-length-factor: 2.0
skip-cost: true
cpu-threads: 0
quiet: true
quiet-translation: true
gemm-precision: int8shiftAlphaAll
alignment: soft
`;

// Names that the engine imports → its own implementations of them.
const MATH = {
  int8_prepare_a: 'int8PrepareAFallback',
  int8_prepare_b: 'int8PrepareBFallback',
  int8_prepare_b_from_transposed: 'int8PrepareBFromTransposedFallback',
  int8_prepare_b_from_quantized_transposed: 'int8PrepareBFromQuantizedTransposedFallback',
  int8_prepare_bias: 'int8PrepareBiasFallback',
  int8_multiply_and_add_bias: 'int8MultiplyAndAddBiasFallback',
  int8_select_columns_of_b: 'int8SelectColumnsOfBFallback',
};

function loadEngine() {
  const dir = path.join(path.dirname(require.resolve('@browsermt/bergamot-translator')), 'worker');
  return new Promise((resolve, reject) => {
    const engine = {
      onAbort: reject,
      onRuntimeInitialized: () => resolve(engine),
      instantiateWasm(imports, accept) {
        const math = Object.fromEntries(Object.entries(MATH).map(([name, own]) => [name, (...args) => engine.asm[own](...args)]));
        WebAssembly.instantiate(fs.readFileSync(path.join(dir, 'bergamot-translator-worker.wasm')), { ...imports, wasm_gemm: math })
          .then(({ instance }) => accept(instance)).catch(reject);
        return {};
      },
    };
    globalThis.Module = engine; // the script picks its options up from here
    vm.runInThisContext(fs.readFileSync(path.join(dir, 'bergamot-translator-worker.js'), 'utf8'));
  });
}

function loadModel(engine, dir) {
  const memory = (name, alignment) => {
    const data = fs.readFileSync(path.join(dir, name));
    const aligned = new engine.AlignedMemory(data.length, alignment);
    aligned.getByteArrayView().set(data);
    return aligned;
  };
  const vocabs = new engine.AlignedMemoryList();
  for (const name of fs.existsSync(path.join(dir, 'vocab')) ? ['vocab'] : ['srcvocab', 'trgvocab']) vocabs.push_back(memory(name, 64));
  return new engine.TranslationModel(CONFIG, memory('model', 256), memory('lex', 64), vocabs, null);
}

const ready = loadEngine().then((engine) => ({
  engine,
  service: new engine.BlockingService({ cacheSize: 0 }),
  models: workerData.route.map((dir) => loadModel(engine, dir)),
}));
ready.catch(() => {}); // answered with the first message

parentPort.on('message', async ({ texts }) => {
  try {
    const { engine, service, models } = await ready;
    const input = new engine.VectorString();
    const options = new engine.VectorResponseOptions();
    for (const text of texts) {
      input.push_back(text);
      options.push_back({ alignment: false, html: false, qualityScores: false });
    }
    const result = models.length > 1 ? service.translateViaPivoting(...models, input, options) : service.translate(...models, input, options);
    const out = texts.map((_, i) => result.get(i).getTranslatedText());
    for (const x of [input, options, result]) x.delete();
    parentPort.postMessage({ texts: out });
  } catch (e) {
    parentPort.postMessage({ error: String(e?.message || e) });
  }
});
