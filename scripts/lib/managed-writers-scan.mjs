// AST scan behind scripts/check-managed-writers.mjs: every reference to a filesystem-mutating API in
// a set of TypeScript sources, keyed by file, enclosing function and API name (never by line).
//
// Parser: oxc-parser, as in check-acl-canonical-identity.mjs (the TypeScript 7 compiler ships no JS
// API). Comments and strings are not code to a parser, so neither can produce a site.
//
// What counts as a site:
//   * a reference to a mutating `node:fs` / `node:fs/promises` function, called or not, reached
//     through a named import, a namespace or default import, `fs.promises`, `require`, a dynamic
//     `import()`, or a `const` alias or destructure of any of those;
//   * `open` / `openSync` unless the flags argument is provably read-only (no flags argument, or a
//     literal with no `w`, `a` or `+`);
//   * `Bun.write`, and `.writer()`, `.write()`, `.delete()` or `.unlink()` on `Bun.file(...)`;
//   * a native addon write primitive (NATIVE_MUTATIONS), by property name, outside a feature test;
//   * an fs namespace handed on as a value (`fs.*`), because its users can no longer be followed.
//
// Known limits. Methods on a FileHandle or a write stream are not followed (the `open` or
// `createWriteStream` that produced the handle is the site). SQLite files, child processes and
// network effects are other roads to storage and are out of scope here.
import { parseSync } from "oxc-parser";

const FS_MODULES = new Map([
  ["fs", "fs"],
  ["node:fs", "fs"],
  ["fs/promises", "fs/promises"],
  ["node:fs/promises", "fs/promises"],
  ["bun", "Bun"],
]);

const FS_BASE_NAMES = [
  "appendFile",
  "chmod",
  "chown",
  "copyFile",
  "cp",
  "fchmod",
  "fchown",
  "ftruncate",
  "futimes",
  "lchmod",
  "lchown",
  "link",
  "lutimes",
  "mkdir",
  "mkdtemp",
  "mkdtempDisposable",
  "rename",
  "rm",
  "rmdir",
  "symlink",
  "truncate",
  "unlink",
  "utimes",
  "write",
  "writeFile",
  "writev",
];
/** Mutating function names on `fs` and `fs/promises`; `open` is judged by its flags instead. */
export const FS_MUTATING = new Set([
  ...FS_BASE_NAMES,
  ...FS_BASE_NAMES.map((n) => `${n}Sync`),
  "createWriteStream",
]);
const OPEN_NAMES = new Set(["open", "openSync"]);
const BUN_FILE_MUTATIONS = new Set(["writer", "write", "delete", "unlink"]);
/** Write primitives of the native addon (packages/native), matched by property name. */
export const NATIVE_MUTATIONS = new Set([
  "safeWriteNoteAtomic",
  "safeWriteNoteExclusive",
  "safeRenameNoReplace",
  "safeUnlink",
  "safeRmdir",
]);
/** Calls that consult the managed write-ownership guard. */
export const GUARD_CALLS = new Set(["requireManagedWriteOwnership", "hasManagedReviewOwnership"]);

const EXPRESSION_WRAPPERS = new Set([
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSNonNullExpression",
  "TSTypeAssertion",
  "TSInstantiationExpression",
  "ParenthesizedExpression",
  "ChainExpression",
]);
const TS_CONTAINERS = new Set(["TSModuleDeclaration", "TSModuleBlock", "TSExportAssignment"]);
const FUNCTION_TYPES = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
]);
const FEATURE_TEST_PARENTS = new Set(["UnaryExpression", "BinaryExpression"]);
const SKIPPED_KEYS = new Set([
  "type",
  "start",
  "end",
  "loc",
  "range",
  "typeAnnotation",
  "parentRef",
]);
// The node:fs open flags that cannot create or change a file. A closed list on purpose: any other
// name, including a local one such as `O_WRITE`, is unknown and the open is counted.
const READ_ONLY_OPEN_CONSTANTS = new Set([
  "O_RDONLY",
  "O_NOFOLLOW",
  "O_NONBLOCK",
  "O_DIRECTORY",
  "O_NOCTTY",
  "O_NOATIME",
  "O_SYMLINK",
]);
// What `constants` resolves to when it comes from node:fs or node:fs/promises.
const FS_CONSTANTS_APIS = new Set(["fs.constants", "fs/promises.constants"]);

const ns = (module) => ({ kind: "ns", module });
const fn = (api) => ({ kind: "fn", api });
const isNode = (v) => v !== null && typeof v === "object" && typeof v.type === "string";
const unwrap = (node) => {
  let cur = node;
  while (cur && EXPRESSION_WRAPPERS.has(cur.type)) cur = cur.expression;
  return cur;
};

class Scope {
  constructor(parent) {
    this.parent = parent;
    this.names = new Map();
  }
  lookup(name) {
    for (let s = this; s; s = s.parent) if (s.names.has(name)) return s.names.get(name);
    return undefined;
  }
}

function isMutatingApi(api) {
  const dot = api.lastIndexOf(".");
  const module = api.slice(0, dot);
  const name = api.slice(dot + 1);
  if (module === "Bun") return name === "write";
  return FS_MUTATING.has(name) || OPEN_NAMES.has(name);
}

function memberBinding(base, prop) {
  if (prop === "default") return base;
  if (base.module === "fs" && prop === "promises") return ns("fs/promises");
  return fn(`${base.module}.${prop}`);
}

const propName = (node) => {
  if (!node.computed && node.property?.type === "Identifier") return node.property.name;
  if (node.computed && typeof node.property?.value === "string") return node.property.value;
  return undefined;
};

function moduleOfLoad(call) {
  const first = call.arguments?.[0];
  const callee = unwrap(call.callee);
  const isRequire = callee?.type === "Identifier" && callee.name === "require";
  const isBuiltin = callee?.type === "MemberExpression" && propName(callee) === "getBuiltinModule";
  if (!isRequire && !isBuiltin) return undefined;
  return typeof first?.value === "string" ? FS_MODULES.get(first.value) : undefined;
}

/** The fs binding an expression evaluates to, if it can be told statically. */
function resolve(expr, scope) {
  const node = unwrap(expr);
  if (!node) return undefined;
  if (node.type === "Identifier") return scope.lookup(node.name) ?? undefined;
  if (node.type === "AwaitExpression") return resolve(node.argument, scope);
  if (node.type === "ImportExpression") {
    const module = FS_MODULES.get(node.source?.value);
    return module ? ns(module) : undefined;
  }
  if (node.type === "CallExpression") {
    const module = moduleOfLoad(node);
    return module ? ns(module) : undefined;
  }
  if (node.type !== "MemberExpression") return undefined;
  const base = resolve(node.object, scope);
  const prop = propName(node);
  return base?.kind === "ns" && prop ? memberBinding(base, prop) : undefined;
}

function bindPattern(pattern, binding, scope) {
  if (!pattern) return;
  if (pattern.type === "Identifier") scope.names.set(pattern.name, binding ?? null);
  else if (pattern.type === "AssignmentPattern") bindPattern(pattern.left, binding, scope);
  else if (pattern.type === "RestElement") bindPattern(pattern.argument, undefined, scope);
  else if (pattern.type === "TSParameterProperty") bindPattern(pattern.parameter, binding, scope);
  else if (pattern.type === "ArrayPattern")
    for (const el of pattern.elements) bindPattern(el, undefined, scope);
  else if (pattern.type === "ObjectPattern")
    for (const p of pattern.properties) {
      if (p.type === "RestElement") bindPattern(p.argument, undefined, scope);
      else {
        const key = p.key?.type === "Identifier" && !p.computed ? p.key.name : p.key?.value;
        const sub = binding?.kind === "ns" && key ? memberBinding(binding, key) : undefined;
        bindPattern(p.value, sub, scope);
      }
    }
}

function bindImport(decl, scope) {
  if (decl.importKind === "type") return;
  const module = FS_MODULES.get(decl.source.value);
  for (const spec of decl.specifiers) {
    if (!module || spec.importKind === "type") scope.names.set(spec.local.name, null);
    else if (spec.type === "ImportSpecifier") {
      const imported = spec.imported.name ?? spec.imported.value;
      scope.names.set(spec.local.name, memberBinding(ns(module), imported));
    } else scope.names.set(spec.local.name, ns(module));
  }
}

/**
 * Declare every name a statement list introduces, before any of it is walked (hoisting). Imports
 * go first wherever they sit in the file, so an alias declared above its import still resolves.
 */
function predeclare(statements, scope) {
  const declared = (raw) =>
    raw?.declaration && raw.type?.startsWith("Export") ? raw.declaration : raw;
  for (const raw of statements) {
    const stmt = declared(raw);
    if (isNode(stmt) && stmt.type === "ImportDeclaration") bindImport(stmt, scope);
  }
  for (const raw of statements) {
    const stmt = declared(raw);
    if (!isNode(stmt) || stmt.type === "ImportDeclaration") continue;
    if (stmt.type === "VariableDeclaration")
      for (const d of stmt.declarations) bindPattern(d.id, resolve(d.init, scope), scope);
    else if (stmt.id?.type === "Identifier") scope.names.set(stmt.id.name, null);
  }
}

function lineOf(state, offset) {
  let lo = 0;
  let hi = state.lineStarts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (state.lineStarts[mid] <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
}

function record(state, call, node) {
  state.sites.push({
    file: state.file,
    function: state.names.length ? state.names.join(".") : "<module>",
    call,
    line: lineOf(state, node.start),
  });
}

function recordBinding(state, binding, node) {
  if (binding?.kind === "ns") record(state, `${binding.module}.*`, node);
  else if (binding?.kind === "fn" && isMutatingApi(binding.api)) record(state, binding.api, node);
}

/**
 * The property a flag operand reads off node:fs `constants`, as in `constants.O_RDONLY` or
 * `fs.constants.O_RDONLY`; undefined otherwise. A bare name is undefined on purpose, and so is a
 * property of any other object: either can hold any value, whatever it is called.
 */
function flagConstant(node, scope) {
  if (node.type !== "MemberExpression" || node.computed) return undefined;
  if (node.property?.type !== "Identifier") return undefined;
  const object = resolve(node.object, scope);
  if (object?.kind !== "fn" || !FS_CONSTANTS_APIS.has(object.api)) return undefined;
  return node.property.name;
}

/**
 * True only when EVERY operand is the number 0 or one of READ_ONLY_OPEN_CONSTANTS read off
 * node:fs `constants`, joined by `|` or a logical operator. Any other operand (a bare name, a
 * call, a computed member, a property of another object, other arithmetic) makes the whole
 * expression unknown, so the open is counted.
 */
function readOnlyFlags(flagArg, scope) {
  const node = unwrap(flagArg);
  if (!isNode(node)) return false;
  if (node.type === "Literal") return node.value === 0;
  if (node.type === "ConditionalExpression")
    return readOnlyFlags(node.consequent, scope) && readOnlyFlags(node.alternate, scope);
  const joins =
    node.type === "LogicalExpression" ||
    (node.type === "BinaryExpression" && node.operator === "|");
  if (joins) return readOnlyFlags(node.left, scope) && readOnlyFlags(node.right, scope);
  const name = flagConstant(node, scope);
  return name !== undefined && READ_ONLY_OPEN_CONSTANTS.has(name);
}

/** "read" only when the flags are provably read-only; anything unclear is "write". */
export function openMode(flagArg, scope) {
  const node = unwrap(flagArg);
  if (!node) return "read";
  if (node.type === "Literal" && typeof node.value === "string")
    return ["w", "a", "+"].some((mark) => node.value.includes(mark)) ? "write" : "read";
  if (node.type === "ConditionalExpression")
    return openMode(node.consequent, scope) === "read" && openMode(node.alternate, scope) === "read"
      ? "read"
      : "write";
  return readOnlyFlags(node, scope) ? "read" : "write";
}

function withScope(state, fnBody) {
  const outer = state.scope;
  state.scope = new Scope(outer);
  fnBody();
  state.scope = outer;
}

function withName(state, name, fnBody) {
  if (!name) return fnBody();
  state.names.push(name);
  fnBody();
  state.names.pop();
}

function walkChildren(node, state) {
  for (const key of Object.keys(node)) {
    if (SKIPPED_KEYS.has(key)) continue;
    const value = node[key];
    for (const child of Array.isArray(value) ? value : [value])
      if (isNode(child)) walk(child, node, state);
  }
}

/** Binding positions hold no references, except default values and computed keys. */
function walkPattern(pattern, state) {
  if (!isNode(pattern)) return;
  if (pattern.type === "AssignmentPattern") {
    walkPattern(pattern.left, state);
    walk(pattern.right, pattern, state);
  } else if (pattern.type === "ObjectPattern") {
    for (const p of pattern.properties) {
      if (p.computed) walk(p.key, p, state);
      walkPattern(p.type === "RestElement" ? p.argument : p.value, state);
    }
  } else if (pattern.type === "ArrayPattern")
    for (const el of pattern.elements) walkPattern(el, state);
  else if (pattern.type === "RestElement") walkPattern(pattern.argument, state);
  else if (pattern.type === "TSParameterProperty") walkPattern(pattern.parameter, state);
  else if (pattern.type !== "Identifier") walk(pattern, null, state);
}

function walkFunction(node, state) {
  withScope(state, () => {
    for (const p of node.params) bindPattern(p, undefined, state.scope);
    for (const p of node.params) walkPattern(p, state);
    if (node.body) walk(node.body, node, state);
  });
}

function walkBlock(node, statements, state) {
  withScope(state, () => {
    predeclare(statements, state.scope);
    walkChildren(node, state);
  });
}

function walkDeclarator(node, state) {
  walkPattern(node.id, state);
  const init = unwrap(node.init);
  if (!init || resolve(init, state.scope)) return;
  const named = node.id.type === "Identifier" ? node.id.name : undefined;
  const isCallable = FUNCTION_TYPES.has(init.type) || init.type === "ClassExpression";
  const atTop = state.names.length === 0;
  withName(state, isCallable || atTop ? named : undefined, () => walk(init, node, state));
}

function walkMember(node, state) {
  const binding = resolve(node, state.scope);
  if (binding) return recordBinding(state, binding, node);
  const prop = propName(node);
  const object = unwrap(node.object);
  if (prop && NATIVE_MUTATIONS.has(prop) && !isFeatureTest(node))
    record(state, `native.${prop}`, node);
  if (prop && BUN_FILE_MUTATIONS.has(prop) && object?.type === "CallExpression") {
    const made = resolve(object.callee, state.scope);
    if (made?.kind === "fn" && made.api === "Bun.file") record(state, `Bun.file.${prop}`, node);
  }
  walk(node.object, node, state);
  if (node.computed) walk(node.property, node, state);
}

/**
 * True when the node is only asked whether it exists. Under `&&`, `||` or `??` that holds for the
 * left side of `&&`; any other operand can be the value of the expression, so it is a test only
 * when the whole expression is one.
 */
function isFeatureTest(node) {
  let child = node;
  let up = node.parentRef;
  while (up && EXPRESSION_WRAPPERS.has(up.type)) {
    child = up;
    up = up.parentRef;
  }
  if (!up) return false;
  if (FEATURE_TEST_PARENTS.has(up.type)) return true;
  if (up.type === "LogicalExpression")
    return (up.operator === "&&" && up.left === child) || isFeatureTest(up);
  return (up.type === "IfStatement" || up.type === "ConditionalExpression") && up.test === child;
}

function walkCall(node, state) {
  const callee = unwrap(node.callee);
  if (callee?.type === "Identifier" && GUARD_CALLS.has(callee.name))
    state.guards.push({
      file: state.file,
      function: state.names.length ? state.names.join(".") : "<module>",
      call: callee.name,
      line: lineOf(state, node.start),
    });
  const binding = resolve(callee, state.scope);
  const isOpen = binding?.kind === "fn" && OPEN_NAMES.has(binding.api.split(".").pop());
  if (isOpen && openMode(node.arguments[1], state.scope) === "read") {
    for (const arg of node.arguments) walk(arg, node, state);
    return;
  }
  walkChildren(node, state);
}

function walkExport(node, state) {
  if (node.declaration) return walk(node.declaration, node, state);
  const module = node.source ? FS_MODULES.get(node.source.value) : undefined;
  for (const spec of node.specifiers ?? []) {
    const local = spec.local.name ?? spec.local.value;
    if (module) recordBinding(state, memberBinding(ns(module), local), spec);
    else if (!node.source) recordBinding(state, state.scope.lookup(local), spec);
  }
}

function walkNamed(node, state) {
  const key = node.key;
  const name = !node.computed && key ? (key.name ?? key.value) : undefined;
  if (node.computed && key) walk(key, node, state);
  const value = unwrap(node.value);
  const callable = value && (FUNCTION_TYPES.has(value.type) || node.type !== "Property");
  if (value)
    withName(state, callable ? String(name ?? "") : undefined, () => walk(value, node, state));
}

const HANDLERS = new Map([
  ["ImportDeclaration", () => {}],
  ["BreakStatement", () => {}],
  ["ContinueStatement", () => {}],
  ["MetaProperty", () => {}],
  ["Identifier", (n, s) => recordBinding(s, s.scope.lookup(n.name), n)],
  ["MemberExpression", walkMember],
  ["CallExpression", (n, s) => walkCall(n, s)],
  ["VariableDeclarator", walkDeclarator],
  ["Property", (n, s) => walkNamed(n, s)],
  ["MethodDefinition", (n, s) => walkNamed(n, s)],
  ["PropertyDefinition", (n, s) => walkNamed(n, s)],
  ["AccessorProperty", (n, s) => walkNamed(n, s)],
  ["ExportNamedDeclaration", (n, s) => walkExport(n, s)],
  ["LabeledStatement", (n, s) => walk(n.body, n, s)],
  ["Program", (n, s) => walkBlock(n, n.body, s)],
  ["BlockStatement", (n, s) => walkBlock(n, n.body, s)],
  ["StaticBlock", (n, s) => walkBlock(n, n.body, s)],
  [
    "SwitchStatement",
    (n, s) =>
      walkBlock(
        n,
        n.cases.flatMap((c) => c.consequent),
        s,
      ),
  ],
  ["ForStatement", (n, s) => walkBlock(n, [n.init], s)],
  ["ForInStatement", (n, s) => walkBlock(n, [n.left], s)],
  ["ForOfStatement", (n, s) => walkBlock(n, [n.left], s)],
  [
    "ExportAllDeclaration",
    (n, s) => {
      const module = FS_MODULES.get(n.source.value);
      if (module) record(s, `${module}.*`, n);
    },
  ],
  [
    "CatchClause",
    (n, s) =>
      withScope(s, () => {
        bindPattern(n.param, undefined, s.scope);
        walk(n.body, n, s);
      }),
  ],
  [
    "AssignmentExpression",
    (n, s) => {
      walkPattern(n.left, s);
      walk(n.right, n, s);
    },
  ],
]);

function walk(node, parent, state) {
  if (!isNode(node)) return;
  node.parentRef = parent;
  const handler = HANDLERS.get(node.type);
  if (handler) return handler(node, state);
  if (
    FUNCTION_TYPES.has(node.type) ||
    node.type === "ClassDeclaration" ||
    node.type === "ClassExpression"
  ) {
    const named = node.type === "FunctionExpression" ? undefined : node.id?.name;
    const body = FUNCTION_TYPES.has(node.type) ? walkFunction : walkChildrenSkippingId;
    return withName(state, named, () => body(node, state));
  }
  if (EXPRESSION_WRAPPERS.has(node.type)) return walk(node.expression, node, state);
  if (node.type.startsWith("TS") && !TS_CONTAINERS.has(node.type)) return;
  walkChildren(node, state);
}

function walkChildrenSkippingId(node, state) {
  if (node.superClass) walk(node.superClass, node, state);
  walk(node.body, node, state);
}

function scanOne(file, source) {
  const lineStarts = [0];
  for (let i = 0; i < source.length; i++) if (source.charCodeAt(i) === 10) lineStarts.push(i + 1);
  const state = { file, lineStarts, sites: [], guards: [], names: [], scope: new Scope(undefined) };
  state.scope.names.set("Bun", ns("Bun"));
  const lang = file.endsWith("x") ? "tsx" : "ts";
  const parsed = parseSync(file, source, { lang, preserveParens: false });
  const fatal = parsed.errors.filter((e) => e.severity === "Error");
  if (fatal.length > 0) return { ...state, error: fatal[0].message };
  walk(parsed.program, null, state);
  return state;
}

/**
 * Scan `{ file, source }` pairs. Paths are normalised to forward slashes so a Windows checkout and
 * a Linux runner produce the same keys.
 */
export function analyzeSources(sources) {
  const result = { files: 0, sites: [], guards: [], errors: [] };
  for (const { file, source } of sources) {
    const scanned = scanOne(file.replaceAll("\\", "/"), source);
    result.files += 1;
    result.sites.push(...scanned.sites);
    result.guards.push(...scanned.guards);
    if (scanned.error) result.errors.push(`${scanned.file}: does not parse: ${scanned.error}`);
  }
  return result;
}

export const siteKey = (s) => `${s.file}#${s.function}#${s.call}`;
