import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const ts = require("typescript");

const ROOT_DIR = resolve(fileURLToPath(new URL("..", import.meta.url)));
const I18N_DIR = resolve(ROOT_DIR, "apps/web/src/shared/i18n");
const LOCALE_FILES = [
  ["EN", "en.ts"],
  ["VI", "vi.ts"],
  ["JA", "ja.ts"],
];
const W6_API_PATH = resolve(ROOT_DIR, "apps/web/src/api/w6.ts");
const REQUIRED_W6_DEFAULT_SECTIONS = ["nav", "hub", "onboarding", "designSystem"];

function evalAstNode(node, sourceFile, pathLabel) {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return node.text;
  }
  if (ts.isNumericLiteral(node)) {
    return Number(node.text);
  }
  if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (node.kind === ts.SyntaxKind.FalseKeyword) return false;
  if (node.kind === ts.SyntaxKind.NullKeyword) return null;

  if (
    ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isSatisfiesExpression(node)
  ) {
    return evalAstNode(node.expression, sourceFile, pathLabel);
  }

  if (ts.isArrayLiteralExpression(node)) {
    return node.elements.map((el, idx) => evalAstNode(el, sourceFile, `${pathLabel}[${idx}]`));
  }

  if (ts.isObjectLiteralExpression(node)) {
    const out = {};
    for (const prop of node.properties) {
      if (!ts.isPropertyAssignment(prop)) {
        throw new Error(`Unsupported property kind at ${pathLabel}: ${prop.getText(sourceFile)}`);
      }
      const key =
        ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)
          ? prop.name.text
          : prop.name.getText(sourceFile);
      out[key] = evalAstNode(prop.initializer, sourceFile, `${pathLabel}.${key}`);
    }
    return out;
  }

  throw new Error(`Unsupported AST node at ${pathLabel}: ${ts.SyntaxKind[node.kind]}`);
}

function collectDictionariesFromFile(filePath, found, expectedNames) {
  const sourceText = readFileSync(filePath, "utf8");
  const scriptKind = filePath.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sourceFile = ts.createSourceFile(
    filePath,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    scriptKind,
  );

  function visit(node) {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
      const name = node.name.text;
      if (expectedNames.has(name) && node.initializer) {
        found[name] = evalAstNode(node.initializer, sourceFile, name);
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
}

export function extractDictionaries(targetPath = I18N_DIR) {
  const found = {};
  if (existsSync(targetPath) && statSync(targetPath).isDirectory()) {
    for (const [code, fileName] of LOCALE_FILES) {
      const filePath = resolve(targetPath, fileName);
      if (existsSync(filePath)) {
        collectDictionariesFromFile(filePath, found, new Set([code]));
      }
    }
    return found;
  }

  collectDictionariesFromFile(targetPath, found, new Set(["EN", "VI", "JA"]));
  return found;
}

export function extractDefaultW6Dictionary(filePath = W6_API_PATH) {
  const sourceText = readFileSync(filePath, "utf8");
  const sourceFile = ts.createSourceFile(
    filePath,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  let found = null;

  function visit(node) {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === "DEFAULT_W6_DICTIONARY" &&
      node.initializer
    ) {
      found = evalAstNode(node.initializer, sourceFile, "DEFAULT_W6_DICTIONARY");
    }
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  if (!found) {
    throw new Error(`DEFAULT_W6_DICTIONARY not found in ${filePath}`);
  }
  return found;
}

export function validateDefaultW6Drift(enW6, defaultW6 = extractDefaultW6Dictionary()) {
  const errors = [];
  if (!isPlainObject(defaultW6)) {
    errors.push("DEFAULT_W6_DICTIONARY is missing or not an object");
    return errors;
  }
  if (!isPlainObject(enW6)) {
    errors.push("DICTIONARIES.en.w6 is missing or not an object");
    return errors;
  }

  for (const section of REQUIRED_W6_DEFAULT_SECTIONS) {
    if (!(section in defaultW6)) {
      errors.push(`Missing section in DEFAULT_W6_DICTIONARY: ${section}`);
    }
    if (!(section in enW6)) {
      errors.push(`Missing DEFAULT_W6_DICTIONARY section in DICTIONARIES.en.w6: ${section}`);
    }
  }

  function checkSubset(defNode, enNode, keyPath) {
    if (isPlainObject(defNode)) {
      if (!isPlainObject(enNode)) {
        errors.push(`Type mismatch for DEFAULT_W6_DICTIONARY at w6.${keyPath}: expected object`);
        return;
      }
      for (const k of Object.keys(defNode)) {
        const nextPath = keyPath ? `${keyPath}.${k}` : k;
        if (!(k in enNode)) {
          errors.push(`Missing DEFAULT_W6_DICTIONARY key in DICTIONARIES.en.w6: w6.${nextPath}`);
        } else {
          checkSubset(defNode[k], enNode[k], nextPath);
        }
      }
      return;
    }
    if (typeof defNode !== typeof enNode) {
      errors.push(
        `Type mismatch for DEFAULT_W6_DICTIONARY key at w6.${keyPath}: expected ${typeof defNode}, got ${typeof enNode}`,
      );
    }
  }

  checkSubset(defaultW6, enW6, "");
  return errors;
}

function isPlainObject(val) {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

export function validateI18nCompleteness(dicts, defaultW6 = extractDefaultW6Dictionary()) {
  const errors = [];
  let leafCount = 0;

  for (const code of ["EN", "VI", "JA"]) {
    if (!isPlainObject(dicts[code])) {
      errors.push(`Missing or non-object dictionary: ${code}`);
    }
  }
  if (errors.length > 0) return { errors, leafCount };

  function compare(enVal, viVal, jaVal, keyPath) {
    if (Array.isArray(enVal)) {
      if (!Array.isArray(viVal)) {
        errors.push(`Type mismatch at ${keyPath}: VI is not an array`);
        return;
      }
      if (!Array.isArray(jaVal)) {
        errors.push(`Type mismatch at ${keyPath}: JA is not an array`);
        return;
      }
      if (viVal.length !== enVal.length) {
        errors.push(`Array length mismatch at ${keyPath}: EN=${enVal.length}, VI=${viVal.length}`);
      }
      if (jaVal.length !== enVal.length) {
        errors.push(`Array length mismatch at ${keyPath}: EN=${enVal.length}, JA=${jaVal.length}`);
      }
      const len = Math.min(enVal.length, viVal.length, jaVal.length);
      for (let i = 0; i < len; i += 1) {
        compare(enVal[i], viVal[i], jaVal[i], `${keyPath}[${i}]`);
      }
      return;
    }

    if (isPlainObject(enVal)) {
      if (!isPlainObject(viVal)) {
        errors.push(`Type mismatch at ${keyPath}: VI is not an object`);
        return;
      }
      if (!isPlainObject(jaVal)) {
        errors.push(`Type mismatch at ${keyPath}: JA is not an object`);
        return;
      }

      const enKeys = Object.keys(enVal);
      const viKeys = Object.keys(viVal);
      const jaKeys = Object.keys(jaVal);

      for (const k of enKeys) {
        if (!(k in viVal)) errors.push(`Missing VI key: ${keyPath ? `${keyPath}.` : ""}${k}`);
        if (!(k in jaVal)) errors.push(`Missing JA key: ${keyPath ? `${keyPath}.` : ""}${k}`);
        if (k in viVal && k in jaVal) {
          compare(enVal[k], viVal[k], jaVal[k], keyPath ? `${keyPath}.${k}` : k);
        }
      }
      for (const k of viKeys) {
        if (!(k in enVal))
          errors.push(`Extra VI key not in EN: ${keyPath ? `${keyPath}.` : ""}${k}`);
      }
      for (const k of jaKeys) {
        if (!(k in enVal))
          errors.push(`Extra JA key not in EN: ${keyPath ? `${keyPath}.` : ""}${k}`);
      }
      return;
    }

    if (typeof enVal === "string") {
      leafCount += 1;
      if (typeof viVal !== "string") errors.push(`Type mismatch at ${keyPath}: VI is not a string`);
      if (typeof jaVal !== "string") errors.push(`Type mismatch at ${keyPath}: JA is not a string`);

      const inW6 = keyPath === "w6" || keyPath.startsWith("w6.");
      if (inW6 && enVal.trim().length === 0) {
        errors.push(`Empty EN string under w6 at ${keyPath}`);
      }
      if (
        (inW6 || enVal.trim().length > 0) &&
        typeof viVal === "string" &&
        viVal.trim().length === 0
      ) {
        errors.push(`Empty VI string at ${keyPath}`);
      }
      if (
        (inW6 || enVal.trim().length > 0) &&
        typeof jaVal === "string" &&
        jaVal.trim().length === 0
      ) {
        errors.push(`Empty JA string at ${keyPath}`);
      }
      return;
    }

    leafCount += 1;
    if (typeof viVal !== typeof enVal || typeof jaVal !== typeof enVal) {
      errors.push(`Primitive type mismatch at ${keyPath}`);
    }
  }

  compare(dicts.EN, dicts.VI, dicts.JA, "");

  // Explicit check that w6 section and all 6 personas exist
  const requiredPersonas = ["dev", "creator", "commerce", "research", "support", "agency"];
  for (const p of requiredPersonas) {
    if (!dicts.EN?.w6?.personas?.[p]) {
      errors.push(`Missing required w6 persona: w6.personas.${p}`);
    }
  }

  // Verify DEFAULT_W6_DICTIONARY keys in apps/web/src/api/w6.ts exist in DICTIONARIES.en.w6
  errors.push(...validateDefaultW6Drift(dicts.EN?.w6, defaultW6));

  return { errors, leafCount };
}

const isNodeTestRunner =
  Boolean(process.env.NODE_TEST_CONTEXT) || process.execArgv.some((arg) => arg.includes("--test"));

if (isNodeTestRunner) {
  test("EN, VI, JA dictionaries have 100% recursive key parity and complete w6 coverage", () => {
    const dicts = extractDictionaries();
    const { errors, leafCount } = validateI18nCompleteness(dicts);
    assert.deepEqual(errors, []);
    assert.ok(leafCount > 100, `Expected >100 translation leaves, got ${leafCount}`);
  });

  test("DEFAULT_W6_DICTIONARY keys (nav, hub, onboarding, designSystem) exist in DICTIONARIES.en.w6", () => {
    const dicts = extractDictionaries();
    const defaultW6 = extractDefaultW6Dictionary();
    for (const section of REQUIRED_W6_DEFAULT_SECTIONS) {
      assert.ok(section in defaultW6, `DEFAULT_W6_DICTIONARY missing ${section}`);
      assert.ok(section in dicts.EN.w6, `DICTIONARIES.en.w6 missing ${section}`);
    }
    assert.deepEqual(validateDefaultW6Drift(dicts.EN.w6, defaultW6), []);

    // Confirm drift detection fails when a key is missing from DICTIONARIES.en.w6
    const drifted = { ...dicts.EN.w6, nav: { ...dicts.EN.w6.nav } };
    delete drifted.nav.designSystem;
    const driftErrors = validateDefaultW6Drift(drifted, defaultW6);
    assert.ok(
      driftErrors.some((msg) => msg.includes("w6.nav.designSystem")),
      `Expected drift error for w6.nav.designSystem, got: ${driftErrors.join(", ")}`,
    );
  });
} else {
  const dicts = extractDictionaries();
  const { errors, leafCount } = validateI18nCompleteness(dicts);
  if (errors.length > 0) {
    console.error(`FAIL i18n completeness (${errors.length} issues):`);
    for (const err of errors) console.error(`  - ${err}`);
    process.exitCode = 1;
  } else {
    console.log(
      `PASS i18n completeness: EN/VI/JA 100% parity (${leafCount} verified leaves, including w6 & 6 personas)`,
    );
  }
}
