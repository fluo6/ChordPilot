const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const root = path.resolve(__dirname, "..", "..", "..");

function loadScript(relativePath, exportNames, globals = {}) {
  if (relativePath === "src/renderer/bars.js" && !globals.chordBeatLayout) {
    globals = {...globals, chordBeatLayout:loadScript("src/renderer/chart-layout.js",["chordBeatLayout"]).chordBeatLayout};
  }
  const filename = path.join(root, relativePath);
  const prelude = relativePath === "src/renderer/stems.js"
    ? fs.readFileSync(path.join(root, "src/renderer/stem-manifest.js"), "utf8") + "\n" : "";
  const source = prelude + fs.readFileSync(filename, "utf8");
  const context = vm.createContext({
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    URL,
    ...require(path.join(root, "src/renderer/notation-clock.js")),
    ...globals
  });
  const exportsSource = exportNames.map((name) => `${JSON.stringify(name)}: typeof ${name} === "undefined" ? undefined : ${name}`).join(",");
  vm.runInContext(`${source}\n;globalThis.__testExports = {${exportsSource}};`, context, { filename });
  return { ...context.__testExports, context };
}

function plain(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

module.exports = { loadScript, plain, root };
