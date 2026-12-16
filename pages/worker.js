// Self-hosted Pyodide and a small allowlist of Python modules. Only JSON crosses
// the worker boundary. No user text is ever passed to the interpreter as code.
importScripts('./python/pyodide.js');

async function boot() {
  const py = await loadPyodide({ indexURL: new URL('./python/', self.location).href });
  const response = await fetch('./analysis.json');
  if (!response.ok) throw new Error('Analysis modules are unavailable');
  const files = await response.json();
  py.FS.mkdir('doi_hunter_web');
  for (const [file, contents] of Object.entries(files)) py.FS.writeFile(file, contents);
  return py.runPython('from engine import analyse\nanalyse');
}

let engine;
self.onmessage = async ({ data }) => {
  try {
    engine ??= boot();
    const analyse = await engine;
    self.postMessage({ result: JSON.parse(analyse(data)) });
  } catch (error) {
    self.postMessage({ error: error.message });
  }
};
