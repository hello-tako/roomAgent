#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

const ALLOWED_LICENSES = new Set([
  "0BSD",
  "Apache-2.0",
  "BlueOak-1.0.0",
  "BSD",
  "BSD-1-Clause",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "CC-BY-4.0",
  "CC0",
  "CC0-1.0",
  "ISC",
  "MIT",
  "MIT-0",
  "MPL-2.0",
  "OFL-1.1",
  "Python-2.0",
  "Unlicense",
  "Zlib",
]);

// Optional prebuilt dynamic native bindings under devDependencies (miniflare -> sharp).
const DEV_ONLY_DYNAMIC_NATIVE_EXCEPTIONS = [
  {
    namePrefix: "@img/sharp-libvips-",
    license: "LGPL-3.0-or-later",
    reason: "Dev-only optional prebuilt libvips shared library under miniflare/sharp",
  },
];

// Verified third-party packages whose package.json omits `license` while shipping a permissive LICENSE file.
const MISSING_LICENSE_ALLOWLIST = [
  {
    name: "webgl-constants",
    version: "1.1.1",
    license: "MIT",
    reason: "Upstream package.json omits license field; ships MIT LICENSE file in package tarball",
  },
];

const UNSAFE_PROTOCOL_RE = /^(?:http:|git\+http:|git:\/\/|git\+ssh:)/i;
const PINNED_GIT_HTTPS_RE = /^git\+https:\/\/[^\s#]+#[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;
const WILDCARD_SPEC_RE = /^(?:\*+|x+|latest|>=?\s*0(?:\.0(?:\.0)?)?|\s*)$/i;
const SAFE_WORKSPACE_SPEC_RE = /^workspace:(?:\*|\^|~|[~^]?\d+\.\d+\.\d+.*)$/;
const SAFE_SEMVER_OR_TAG_RE =
  /^(?:npm:.+@.+|catalog:.*|[~^=<>v]*\d+(?:\.\d+|\.x|\.\*)*(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?(?:\s*\|\|\s*[~^=<>v]*\d+.*)?|\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?\s*-\s*\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/;

function readJson(filePath) {
  return JSON.parse(readFileSync(filePath, "utf8"));
}

function discoverWorkspacePackageJsons(rootDir) {
  const results = [];
  const rootPkg = join(rootDir, "package.json");
  if (existsSync(rootPkg)) {
    results.push(rootPkg);
  }

  const workspaceYamlPath = join(rootDir, "pnpm-workspace.yaml");
  const patterns = [];
  if (existsSync(workspaceYamlPath)) {
    const raw = readFileSync(workspaceYamlPath, "utf8");
    let inPackages = false;
    for (const line of raw.split(/\r?\n/)) {
      if (/^packages:\s*$/.test(line)) {
        inPackages = true;
        continue;
      }
      if (inPackages && /^[A-Za-z0-9_-]+:/.test(line)) {
        inPackages = false;
        continue;
      }
      if (inPackages) {
        const match = line.match(/^\s*-\s*["']?([^"'\s#]+)["']?\s*$/);
        if (match) patterns.push(match[1]);
      }
    }
  }

  if (patterns.length === 0) {
    patterns.push("apps/*", "packages/*", "durable-objects/*");
  }

  const seen = new Set(results);
  for (const pattern of patterns) {
    if (pattern.startsWith("!")) continue;
    if (pattern.endsWith("/*")) {
      const parentDir = join(rootDir, pattern.slice(0, -2));
      if (!existsSync(parentDir)) continue;
      for (const entry of readdirSync(parentDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const pkgPath = join(parentDir, entry.name, "package.json");
        if (existsSync(pkgPath) && !seen.has(pkgPath)) {
          seen.add(pkgPath);
          results.push(pkgPath);
        }
      }
    } else {
      const pkgPath = join(rootDir, pattern, "package.json");
      if (existsSync(pkgPath) && !seen.has(pkgPath)) {
        seen.add(pkgPath);
        results.push(pkgPath);
      }
    }
  }

  return results.sort();
}

function parsePnpmLockPackages(lockContent) {
  const packageKeys = new Set();
  const unsafeResolutions = [];
  let inPackages = false;
  let currentPkg = null;

  for (const [idx, line] of lockContent.split(/\r?\n/).entries()) {
    if (line === "packages:") {
      inPackages = true;
      currentPkg = null;
      continue;
    }
    if (inPackages && /^[A-Za-z0-9_-]+:/.test(line)) {
      inPackages = false;
      currentPkg = null;
      continue;
    }
    if (inPackages) {
      const pkgMatch = line.match(/^ {2}['"]?(@?[^@\s'"]+@[^:\s'"]+)['"]?:/);
      if (pkgMatch) {
        currentPkg = pkgMatch[1];
        packageKeys.add(currentPkg);
      }
    }

    const urlMatch = line.match(
      /^\s*(?:tarball|resolution|url):\s*['"]?((?:https?|git\+[a-z]+|git):\/\/[^\s'"]+)/i,
    );
    if (urlMatch && UNSAFE_PROTOCOL_RE.test(urlMatch[1])) {
      unsafeResolutions.push({
        line: idx + 1,
        package: currentPkg ?? "unknown",
        url: urlMatch[1],
      });
    }
  }

  return { packageKeys, unsafeResolutions };
}

function extractLicenseText(pkgJson) {
  if (typeof pkgJson.license === "string" && pkgJson.license.trim()) {
    return pkgJson.license.trim();
  }
  if (pkgJson.license && typeof pkgJson.license === "object" && pkgJson.license.type) {
    return String(pkgJson.license.type).trim();
  }
  if (Array.isArray(pkgJson.licenses) && pkgJson.licenses.length > 0) {
    const parts = pkgJson.licenses
      .map((item) => (typeof item === "string" ? item : item?.type))
      .filter(Boolean)
      .map((s) => String(s).trim());
    if (parts.length > 0) return parts.join(" OR ");
  }
  return null;
}

function stripParens(expr) {
  let s = expr.trim();
  while (s.startsWith("(") && s.endsWith(")")) {
    let depth = 0;
    let balancedOuter = true;
    for (let i = 0; i < s.length; i += 1) {
      if (s[i] === "(") depth += 1;
      else if (s[i] === ")") depth -= 1;
      if (depth === 0 && i < s.length - 1) {
        balancedOuter = false;
        break;
      }
    }
    if (!balancedOuter || depth !== 0) break;
    s = s.slice(1, -1).trim();
  }
  return s;
}

function splitTopLevel(expr, operator) {
  const parts = [];
  let depth = 0;
  let start = 0;
  const re = new RegExp(`\\s+${operator}\\s+`, "gi");
  for (let i = 0; i < expr.length; i += 1) {
    if (expr[i] === "(") depth += 1;
    else if (expr[i] === ")") depth = Math.max(0, depth - 1);
    if (depth === 0) {
      re.lastIndex = i;
      const match = re.exec(expr);
      if (match && match.index === i) {
        parts.push(expr.slice(start, i));
        i += match[0].length - 1;
        start = i + 1;
      }
    }
  }
  parts.push(expr.slice(start));
  return parts.length > 1 ? parts : null;
}

function findMissingLicenseAllowlistEntry(pkgName = "", version = null) {
  if (!pkgName) return null;
  for (const entry of MISSING_LICENSE_ALLOWLIST) {
    if (pkgName === `${entry.name}@${entry.version}`) {
      return entry;
    }
    if (pkgName === entry.name && (!version || !entry.version || version === entry.version)) {
      return entry;
    }
  }
  return null;
}

export function isLicenseAllowed(licenseExpr, pkgName = "", options = {}) {
  const { isProdDependency = false, isPrivateWorkspace = false, version = null } = options ?? {};

  if (!licenseExpr || !String(licenseExpr).trim()) {
    if (isPrivateWorkspace) {
      return { allowed: true, exception: null };
    }
    const allowlisted = findMissingLicenseAllowlistEntry(pkgName, version);
    if (allowlisted) {
      return { allowed: true, exception: allowlisted };
    }
    return { allowed: false, exception: null };
  }
  const cleaned = stripParens(licenseExpr);

  const andParts = splitTopLevel(cleaned, "AND");
  if (andParts) {
    const subResults = andParts.map((part) => isLicenseAllowed(part, pkgName, options));
    const allowed = subResults.every((r) => r.allowed);
    const exception = subResults.find((r) => r.exception)?.exception ?? null;
    return { allowed, exception };
  }

  const orParts = splitTopLevel(cleaned, "OR");
  if (orParts) {
    for (const part of orParts) {
      const res = isLicenseAllowed(part, pkgName, options);
      if (res.allowed) return res;
    }
    return { allowed: false, exception: null };
  }

  const normalized = cleaned.replace(/^SEE LICENSE IN .+$/i, "").trim();
  if (!normalized) {
    return { allowed: false, exception: null };
  }

  for (const allowedName of ALLOWED_LICENSES) {
    if (normalized.toLowerCase() === allowedName.toLowerCase()) {
      return { allowed: true, exception: null };
    }
  }

  if (
    /^BSD(?:-New|-Simplified|-2-Clause-Plus-Patent)?$/i.test(normalized) ||
    /^Apache(?:-2\.0)?$/i.test(normalized) ||
    /^BlueOak/i.test(normalized)
  ) {
    return { allowed: true, exception: null };
  }

  if (!isProdDependency) {
    for (const exc of DEV_ONLY_DYNAMIC_NATIVE_EXCEPTIONS) {
      if (
        pkgName.startsWith(exc.namePrefix) &&
        normalized.toLowerCase() === exc.license.toLowerCase()
      ) {
        return { allowed: true, exception: exc };
      }
    }
  }

  return { allowed: false, exception: null };
}

export function validateDeclaredSpec(section, depName, spec) {
  if (typeof spec !== "string") {
    return {
      code: "INVALID_DEPENDENCY_SPEC",
      message: `Non-string dependency spec for ${depName} in ${section}`,
    };
  }
  const trimmed = spec.trim();
  if (UNSAFE_PROTOCOL_RE.test(trimmed)) {
    return {
      code: "UNSAFE_DEPENDENCY_PROTOCOL",
      message: `Insecure protocol in ${section} for ${depName}: ${trimmed}`,
    };
  }
  if (section === "dependencies" && WILDCARD_SPEC_RE.test(trimmed)) {
    return {
      code: "WILDCARD_PROD_DEPENDENCY",
      message: `Wildcard or empty prod dependency spec for ${depName}: "${trimmed}"`,
    };
  }
  if (WILDCARD_SPEC_RE.test(trimmed)) {
    return {
      code: "WILDCARD_DEPENDENCY",
      message: `Wildcard or empty dependency spec in ${section} for ${depName}: "${trimmed}"`,
    };
  }
  if (trimmed.startsWith("workspace:")) {
    if (!SAFE_WORKSPACE_SPEC_RE.test(trimmed)) {
      return {
        code: "UNSAFE_WORKSPACE_SPEC",
        message: `Unexpected workspace dependency spec for ${depName}: ${trimmed}`,
      };
    }
    return null;
  }
  if (/^https:\/\//i.test(trimmed)) {
    if (section === "dependencies") {
      return {
        code: "UNSAFE_PROD_TARBALL_SPEC",
        message: `Direct https:// tarball dependency spec is forbidden in production dependencies for ${depName}: ${trimmed}`,
      };
    }
    return null;
  }
  if (/^git\+https:\/\//i.test(trimmed)) {
    if (section === "dependencies" && !PINNED_GIT_HTTPS_RE.test(trimmed)) {
      return {
        code: "UNPINNED_PROD_GIT_SPEC",
        message: `Unpinned git+https:// dependency spec is forbidden in production dependencies for ${depName} (must pin full 40-char commit SHA): ${trimmed}`,
      };
    }
    return null;
  }
  if (!SAFE_SEMVER_OR_TAG_RE.test(trimmed)) {
    return {
      code: "UNSAFE_DEPENDENCY_SPEC",
      message: `Unsupported or unsafe dependency spec in ${section} for ${depName}: ${trimmed}`,
    };
  }
  return null;
}

function collectInstalledPackages(rootDir, workspacePkgDirs, lockedPackageKeys) {
  const checked = new Map();

  const recordPkg = (pkgJsonPath, directSection = null) => {
    if (!existsSync(pkgJsonPath)) return;
    let data;
    try {
      data = readJson(pkgJsonPath);
    } catch {
      return;
    }
    if (!data?.name || !data?.version) return;
    const key = `${data.name}@${data.version}`;
    if (checked.has(key)) {
      if (directSection === "dependencies") {
        checked.get(key).directSection = "dependencies";
      }
      return;
    }
    checked.set(key, {
      name: data.name,
      version: data.version,
      license: extractLicenseText(data),
      private: Boolean(data.private),
      directSection,
      path: relative(rootDir, pkgJsonPath),
    });
  };

  for (const wsDir of workspacePkgDirs) {
    const wsPkgPath = join(wsDir, "package.json");
    if (!existsSync(wsPkgPath)) continue;
    const wsPkg = readJson(wsPkgPath);
    for (const section of [
      "dependencies",
      "devDependencies",
      "optionalDependencies",
      "peerDependencies",
    ]) {
      const deps = wsPkg[section] ?? {};
      for (const depName of Object.keys(deps)) {
        recordPkg(join(wsDir, "node_modules", depName, "package.json"), section);
      }
    }
  }

  const scanNodeModulesDir = (nmDir) => {
    if (!existsSync(nmDir)) return;
    for (const entry of readdirSync(nmDir, { withFileTypes: true })) {
      if (entry.name.startsWith(".")) continue;
      const candidateDirs = entry.name.startsWith("@")
        ? readdirSync(join(nmDir, entry.name), { withFileTypes: true })
            .filter((sub) => sub.isDirectory() || sub.isSymbolicLink())
            .map((sub) => join(nmDir, entry.name, sub.name))
        : [join(nmDir, entry.name)];
      for (const dir of candidateDirs) {
        const pkgJsonPath = join(dir, "package.json");
        if (!existsSync(pkgJsonPath)) continue;
        try {
          const data = readJson(pkgJsonPath);
          if (!data?.name || !data?.version) continue;
          const key = `${data.name}@${data.version}`;
          if (lockedPackageKeys.size > 0 && !lockedPackageKeys.has(key)) continue;
          recordPkg(pkgJsonPath, null);
        } catch {
          // Ignore malformed transient directories.
        }
      }
    }
  };

  scanNodeModulesDir(join(rootDir, "node_modules"));

  const pnpmStoreDir = join(rootDir, "node_modules", ".pnpm");
  if (existsSync(pnpmStoreDir)) {
    for (const storeEntry of readdirSync(pnpmStoreDir, { withFileTypes: true })) {
      if (!storeEntry.isDirectory()) continue;
      scanNodeModulesDir(join(pnpmStoreDir, storeEntry.name, "node_modules"));
    }
  }

  return [...checked.values()].sort(
    (a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version),
  );
}

function collectProductionReachablePackages(rootDir, workspacePkgFiles) {
  const prodNames = new Set();
  const prodKeys = new Set();
  const visitedRealPaths = new Set();
  const queue = [];

  for (const pkgFile of workspacePkgFiles) {
    const wsDir = dirname(pkgFile);
    let pkg;
    try {
      pkg = readJson(pkgFile);
    } catch {
      continue;
    }
    for (const depName of Object.keys(pkg?.dependencies ?? {})) {
      prodNames.add(depName);
      const wsCandidate = join(wsDir, "node_modules", depName, "package.json");
      if (existsSync(wsCandidate)) queue.push(wsCandidate);
      const rootCandidate = join(rootDir, "node_modules", depName, "package.json");
      if (existsSync(rootCandidate)) queue.push(rootCandidate);
    }
  }

  while (queue.length > 0) {
    const candidatePath = queue.shift();
    let realPath;
    try {
      realPath = realpathSync(candidatePath);
    } catch {
      continue;
    }
    if (visitedRealPaths.has(realPath)) continue;
    visitedRealPaths.add(realPath);

    let data;
    try {
      data = readJson(realPath);
    } catch {
      continue;
    }
    if (data?.name) prodNames.add(data.name);
    if (data?.name && data?.version) prodKeys.add(`${data.name}@${data.version}`);

    const pkgDir = dirname(realPath);
    const enclosingNm = data?.name?.startsWith("@")
      ? resolve(pkgDir, "..", "..")
      : resolve(pkgDir, "..");

    for (const section of ["dependencies", "optionalDependencies"]) {
      for (const subDep of Object.keys(data?.[section] ?? {})) {
        prodNames.add(subDep);
        for (const nextCandidate of [
          join(pkgDir, "node_modules", subDep, "package.json"),
          join(enclosingNm, subDep, "package.json"),
          join(rootDir, "node_modules", subDep, "package.json"),
        ]) {
          if (existsSync(nextCandidate)) queue.push(nextCandidate);
        }
      }
    }
  }

  return { prodNames, prodKeys };
}

export function scanDependencies({ rootDir = process.cwd() } = {}) {
  const resolvedRoot = resolve(rootDir);
  const findings = [];
  const devExceptions = [];

  const workspacePkgFiles = discoverWorkspacePackageJsons(resolvedRoot);
  const workspaceDirs = workspacePkgFiles.map((filePath) => resolve(filePath, ".."));
  const privateWorkspaceNames = new Set();

  for (const pkgFile of workspacePkgFiles) {
    const relPath = relative(resolvedRoot, pkgFile);
    const pkg = readJson(pkgFile);
    if (pkg?.private === true && typeof pkg?.name === "string" && pkg.name.trim()) {
      privateWorkspaceNames.add(pkg.name.trim());
    } else if (pkg?.private !== true && !extractLicenseText(pkg)) {
      findings.push({
        code: "MISSING_LICENSE",
        message: `Non-private workspace package ${pkg?.name ?? relPath} is missing a license declaration`,
        package: pkg?.name ? `${pkg.name}@${pkg.version ?? "0.0.0"}` : relPath,
        license: null,
        source: relPath,
      });
    }
    for (const section of [
      "dependencies",
      "devDependencies",
      "optionalDependencies",
      "peerDependencies",
    ]) {
      const deps = pkg[section];
      if (!deps || typeof deps !== "object") continue;
      for (const [depName, spec] of Object.entries(deps)) {
        const finding = validateDeclaredSpec(section, depName, spec);
        if (finding) {
          findings.push({
            ...finding,
            package: depName,
            spec,
            source: relPath,
          });
        }
      }
    }
  }

  const lockPath = join(resolvedRoot, "pnpm-lock.yaml");
  const lockfilePresent = existsSync(lockPath);
  let lockedPackageKeys = new Set();

  if (!lockfilePresent) {
    findings.push({
      code: "LOCKFILE_MISSING",
      message: "pnpm-lock.yaml is missing at repository root",
      source: "pnpm-lock.yaml",
    });
  } else {
    const lockContent = readFileSync(lockPath, "utf8");
    if (!/^lockfileVersion:/m.test(lockContent)) {
      findings.push({
        code: "INVALID_LOCKFILE",
        message: "pnpm-lock.yaml does not declare lockfileVersion",
        source: "pnpm-lock.yaml",
      });
    }
    const parsedLock = parsePnpmLockPackages(lockContent);
    lockedPackageKeys = parsedLock.packageKeys;
    for (const unsafe of parsedLock.unsafeResolutions) {
      findings.push({
        code: "INSECURE_LOCKFILE_RESOLUTION",
        message: `Insecure lockfile resolution URL for ${unsafe.package}: ${unsafe.url}`,
        package: unsafe.package,
        line: unsafe.line,
        source: "pnpm-lock.yaml",
      });
    }
  }

  const { prodNames, prodKeys } = collectProductionReachablePackages(
    resolvedRoot,
    workspacePkgFiles,
  );

  const installedPackages = collectInstalledPackages(
    resolvedRoot,
    workspaceDirs,
    lockedPackageKeys,
  );
  for (const pkg of installedPackages) {
    const pkgKey = `${pkg.name}@${pkg.version}`;
    const isPrivateWorkspace = pkg.private === true && privateWorkspaceNames.has(pkg.name);
    const isProdDependency =
      pkg.directSection === "dependencies" || prodKeys.has(pkgKey) || prodNames.has(pkg.name);

    if (!pkg.license) {
      const verdict = isLicenseAllowed(null, pkg.name, {
        version: pkg.version,
        isProdDependency,
        isPrivateWorkspace,
      });
      if (!verdict.allowed) {
        findings.push({
          code: "MISSING_LICENSE",
          message: `Package ${pkgKey} does not declare a license`,
          package: pkgKey,
          license: null,
          source: pkg.path,
        });
      }
      continue;
    }

    const verdict = isLicenseAllowed(pkg.license, pkg.name, {
      version: pkg.version,
      isProdDependency,
      isPrivateWorkspace,
    });
    if (!verdict.allowed) {
      findings.push({
        code: "DISALLOWED_LICENSE",
        message: `Package ${pkgKey} declares disallowed license "${pkg.license}"`,
        package: pkgKey,
        license: pkg.license,
        source: pkg.path,
      });
    } else if (verdict.exception) {
      devExceptions.push({
        package: pkgKey,
        license: pkg.license,
        reason: verdict.exception.reason,
      });
    }
  }

  return {
    ok: findings.length === 0,
    workspaces_checked: workspacePkgFiles.length,
    packages_checked: installedPackages.length,
    lockfile_present: lockfilePresent,
    dev_exceptions: devExceptions,
    findings,
  };
}

function runCli() {
  const args = process.argv.slice(2);
  let rootDir = process.cwd();
  const rootIdx = args.indexOf("--root");
  if (rootIdx !== -1 && args[rootIdx + 1]) {
    rootDir = args[rootIdx + 1];
  }
  const summary = scanDependencies({ rootDir });
  console.log(JSON.stringify(summary, null, 2));
  if (!summary.ok) {
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runCli();
}
