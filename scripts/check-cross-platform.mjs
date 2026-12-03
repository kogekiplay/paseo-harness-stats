import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const memberGlobals = new Set(["document", "window", "navigator"]);
const browserGlobals = new Set([
  "localStorage", "requestAnimationFrame", "cancelAnimationFrame", "getComputedStyle", "MutationObserver",
  // React supplies an empty ambient HTMLElement interface even without lib.dom.
  "HTMLElement",
]);
const htmlAttributes = new Set(["className", "onClick"]);
const regexPrefixes = new Set([
  undefined, "(", "[", "{", "=", ":", ",", ";", "!", "?", "&&", "||", "??", "=>", "return", "throw",
]);

function* codeTokens(source) {
  // Tokenize identifiers and punctuation so comments, literals and generic arguments need no tag matching.
  const tokens = /\/\/[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)|"(?:\\[\s\S]|[^"\\\r\n])*"|'(?:\\[\s\S]|[^'\\\r\n])*'|[$_\p{ID_Start}][$\p{ID_Continue}\u200c\u200d]*|\?\.|===?|=>|&&|\|\||\?\?|[^\s]/gu;
  const regexLiteral = /\/(?:\\[^\r\n]|\[(?:\\[^\r\n]|[^\]\\\r\n])*\]|[^/\\[\r\n])+\/[a-z]*/y;
  const templates = [];
  let previous;

  function skipTemplateText() {
    const delimiter = /\\[\s\S]|\$\{|`/g;
    delimiter.lastIndex = tokens.lastIndex;
    for (let match; (match = delimiter.exec(source));) {
      if (match[0][0] === "\\") continue;
      tokens.lastIndex = delimiter.lastIndex;
      if (match[0] === "${") {
        templates.push(0);
        return "{";
      }
      return "literal";
    }
    tokens.lastIndex = source.length;
    return "literal";
  }

  for (let token; (token = tokens.exec(source));) {
    const value = token[0];
    if (value.startsWith("//") || value.startsWith("/*")) continue;
    if (value[0] === '"' || value[0] === "'") {
      previous = "literal";
      continue;
    }
    if (value === "/" && regexPrefixes.has(previous)) {
      regexLiteral.lastIndex = token.index;
      if (regexLiteral.test(source)) {
        tokens.lastIndex = regexLiteral.lastIndex;
        previous = "literal";
        continue;
      }
    }
    if (value === "`") {
      yield { value, offset: token.index };
      previous = skipTemplateText();
      continue;
    }
    const template = templates.length - 1;
    if (template >= 0) {
      if (value === "{") templates[template]++;
      if (value === "}" && templates[template] === 0) {
        templates.pop();
        yield { value, offset: token.index };
        previous = skipTemplateText();
        continue;
      }
      if (value === "}") templates[template]--;
    }
    yield { value, offset: token.index };
    previous = value;
  }
}

async function* sourceFiles(directory) {
  const entries = await readdir(join(root, directory), { withFileTypes: true });
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const path = `${directory}/${entry.name}`;
    if (entry.isDirectory()) yield* sourceFiles(path);
    else if (entry.isFile() && /\.tsx?$/.test(path) && path !== "client/web.ts") yield path;
  }
}

const findings = [];

function report(path, source, offset, message) {
  const line = source.slice(0, offset).split(/\r\n?|\n/).length;
  findings.push(`${path}:${line}: ${message}`);
}

async function checkSource(path) {
  const source = await readFile(join(root, path), "utf8");
  let previous;
  for (const token of codeTokens(source)) {
    const { value, offset } = token;
    if (browserGlobals.has(value)) {
      report(path, source, offset, `Browser DOM reference "${value}" belongs in client/web.ts.`);
    }
    if (memberGlobals.has(previous?.value) && (value === "." || value === "?.")) {
      report(path, source, previous.offset, `Browser global "${previous.value}" belongs in client/web.ts.`);
    }
    if (htmlAttributes.has(previous?.value) && value === "=") {
      report(path, source, previous.offset, `HTML attribute "${previous.value}" is unavailable in React Native.`);
    }
    previous = token;
  }
}

await checkSource("index.client.tsx");
for (const directory of ["client", "shared"]) {
  for await (const path of sourceFiles(directory)) await checkSource(path);
}

const overview = await readFile(join(root, "OVERVIEW.md"), "utf8");
for (const match of overview.matchAll(/—|\bpaseo\s+plugin\s+install\b|\bnpm\s+ci\b/gi)) {
  const text = match[0].replace(/\s+/g, " ");
  report("OVERVIEW.md", overview, match.index, `Remove "${text}" from the package overview.`);
}

if (findings.length) {
  console.error(findings.join("\n"));
  process.exitCode = 1;
} else {
  console.log("Cross-platform source and package overview checks passed.");
}
