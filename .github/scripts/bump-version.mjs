import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_MARKETPLACE_URL = "https://marketplace.visualstudio.com";
const SEMVER_REGEX = /^(\d+)\.(\d+)\.(\d+)$/;
const VALID_BUMP_TYPES = new Set(["patch", "minor", "major"]);

/**
 * Parse a strict Major.Minor.Patch semver string.
 * @param {string} versionStr
 * @returns {{ major: number, minor: number, patch: number }}
 */
export function parseSemver(versionStr) {
  if (typeof versionStr !== "string") {
    throw new Error(`Invalid semver value: expected string, got ${typeof versionStr}`);
  }
  const match = SEMVER_REGEX.exec(versionStr.trim());
  if (!match) {
    throw new Error(`Invalid semver string "${versionStr}". Expected strict Major.Minor.Patch format.`);
  }
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
  };
}

/**
 * Format a semver object back into Major.Minor.Patch string.
 * @param {{ major: number, minor: number, patch: number }} v
 * @returns {string}
 */
export function formatSemver(v) {
  return `${v.major}.${v.minor}.${v.patch}`;
}

/**
 * Compare two semver objects. Returns -1, 0, or 1.
 * @param {{ major: number, minor: number, patch: number }} a
 * @param {{ major: number, minor: number, patch: number }} b
 * @returns {number}
 */
export function compareSemver(a, b) {
  if (a.major !== b.major) return a.major < b.major ? -1 : 1;
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1;
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1;
  return 0;
}

/**
 * Return the higher of two semver objects.
 * @param {{ major: number, minor: number, patch: number }} a
 * @param {{ major: number, minor: number, patch: number }} b
 * @returns {{ major: number, minor: number, patch: number }}
 */
export function maxSemver(a, b) {
  return compareSemver(a, b) >= 0 ? a : b;
}

/**
 * Increment a semver object by patch, minor, or major.
 * @param {{ major: number, minor: number, patch: number }} base
 * @param {"patch" | "minor" | "major"} bumpType
 * @returns {{ major: number, minor: number, patch: number }}
 */
export function bumpSemver(base, bumpType) {
  if (!VALID_BUMP_TYPES.has(bumpType)) {
    throw new Error(`Unsupported bump type "${bumpType}". Expected one of: patch, minor, major.`);
  }
  if (bumpType === "major") {
    return { major: base.major + 1, minor: 0, patch: 0 };
  }
  if (bumpType === "minor") {
    return { major: base.major, minor: base.minor + 1, patch: 0 };
  }
  return { major: base.major, minor: base.minor, patch: base.patch + 1 };
}

/**
 * Derive a strictly monotonic task.json version from the next extension version.
 * Maps extension (E_maj, E_min, E_pat) -> (E_maj + 1, E_min, E_pat) so task major
 * stays >= 1 during 0.x.y and increases monotonically across 0.x -> 1.0.0.
 * Protects against manual task.json bumps exceeding the derived version.
 *
 * @param {{ major: number, minor: number, patch: number }} nextExt
 * @param {{ major: number, minor: number, patch: number }} currentTask
 * @returns {{ major: number, minor: number, patch: number }}
 */
export function deriveTaskVersion(nextExt, currentTask) {
  const derived = {
    major: nextExt.major + 1,
    minor: nextExt.minor,
    patch: nextExt.patch,
  };
  if (compareSemver(derived, currentTask) <= 0) {
    return {
      major: currentTask.major,
      minor: currentTask.minor,
      patch: currentTask.patch + 1,
    };
  }
  return derived;
}

/**
 * Query Visual Studio Marketplace for the highest published Major.Minor.Patch version.
 * Returns null if the extension has not been published yet.
 * Fails fast on HTTP or network errors so we never publish a duplicate version.
 *
 * @param {string} publisher
 * @param {string} extensionId
 * @param {{ fetchImpl?: typeof fetch, marketplaceUrl?: string }} [options]
 * @returns {Promise<{ major: number, minor: number, patch: number } | null>}
 */
export async function fetchLatestMarketplaceVersion(
  publisher,
  extensionId,
  { fetchImpl = fetch, marketplaceUrl = DEFAULT_MARKETPLACE_URL } = {},
) {
  const baseUrl = marketplaceUrl.replace(/\/$/, "");
  const queryUrl = `${baseUrl}/_apis/public/gallery/extensionquery?api-version=3.0-preview.1`;
  const fullExtensionName = `${publisher}.${extensionId}`;

  const response = await fetchImpl(queryUrl, {
    method: "POST",
    headers: {
      Accept: "application/json;api-version=3.0-preview.1",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      filters: [{ criteria: [{ filterType: 7, value: fullExtensionName }] }],
      flags: 1,
    }),
  });

  if (!response.ok) {
    let snippet = "";
    try {
      snippet = (await response.text()).trim().slice(0, 500);
    } catch {
      // Ignore response read failure
    }
    throw new Error(
      `Marketplace query failed for "${fullExtensionName}" with HTTP ${response.status} ${response.statusText}${snippet ? `: ${snippet}` : ""}`,
    );
  }

  const data = await response.json();
  const extensions = data?.results?.[0]?.extensions;
  if (!Array.isArray(extensions) || extensions.length === 0) {
    return null;
  }

  const versions = extensions[0]?.versions;
  if (!Array.isArray(versions) || versions.length === 0) {
    throw new Error(`Marketplace returned extension "${fullExtensionName}" with no versions.`);
  }

  let highest = null;
  for (const entry of versions) {
    if (typeof entry?.version === "string" && SEMVER_REGEX.test(entry.version.trim())) {
      const parsed = parseSemver(entry.version);
      highest = highest ? maxSemver(highest, parsed) : parsed;
    }
  }

  if (!highest) {
    throw new Error(`Marketplace returned extension "${fullExtensionName}" without any valid Major.Minor.Patch version.`);
  }

  return highest;
}

/**
 * Resolve the next extension and task versions from Marketplace + manifests, and apply them unless dryRun is true.
 *
 * @param {{
 *   extManifestPath: string,
 *   taskManifestPath: string,
 *   bumpType: "patch" | "minor" | "major",
 *   dryRun?: boolean,
 *   fetchImpl?: typeof fetch,
 *   marketplaceUrl?: string
 * }} options
 */
export async function resolveAndApplyVersions({
  extManifestPath,
  taskManifestPath,
  bumpType,
  dryRun = false,
  fetchImpl = fetch,
  marketplaceUrl = DEFAULT_MARKETPLACE_URL,
}) {
  const extRaw = fs.readFileSync(extManifestPath, "utf8");
  const extManifest = JSON.parse(extRaw);
  const publisher = extManifest.publisher;
  const extensionId = extManifest.id;

  if (!publisher || !extensionId) {
    throw new Error(`Missing "publisher" or "id" in ${extManifestPath}.`);
  }

  const manifestExt = parseSemver(extManifest.version);

  const taskRaw = fs.readFileSync(taskManifestPath, "utf8");
  const taskManifest = JSON.parse(taskRaw);
  if (
    typeof taskManifest?.version?.Major !== "number" ||
    typeof taskManifest?.version?.Minor !== "number" ||
    typeof taskManifest?.version?.Patch !== "number"
  ) {
    throw new Error(`Invalid version object in ${taskManifestPath}.`);
  }

  const currentTask = {
    major: taskManifest.version.Major,
    minor: taskManifest.version.Minor,
    patch: taskManifest.version.Patch,
  };

  const marketplaceSemver = await fetchLatestMarketplaceVersion(publisher, extensionId, {
    fetchImpl,
    marketplaceUrl,
  });

  const baseExt = marketplaceSemver ? maxSemver(manifestExt, marketplaceSemver) : manifestExt;
  const nextExt = bumpSemver(baseExt, bumpType);
  const nextTask = deriveTaskVersion(nextExt, currentTask);

  if (!dryRun) {
    extManifest.version = formatSemver(nextExt);
    fs.writeFileSync(extManifestPath, `${JSON.stringify(extManifest, null, 2)}\n`, "utf8");

    taskManifest.version = {
      Major: nextTask.major,
      Minor: nextTask.minor,
      Patch: nextTask.patch,
    };
    fs.writeFileSync(taskManifestPath, `${JSON.stringify(taskManifest, null, 2)}\n`, "utf8");
  }

  return {
    publisher,
    extensionId,
    marketplaceVersion: marketplaceSemver ? formatSemver(marketplaceSemver) : null,
    manifestExtVersion: formatSemver(manifestExt),
    previousExtVersion: formatSemver(baseExt),
    nextExtVersion: formatSemver(nextExt),
    previousTaskVersion: formatSemver(currentTask),
    nextTaskVersion: formatSemver(nextTask),
  };
}

function parseCliArgs(argv) {
  const opts = {
    bump: process.env.VERSION_BUMP || "patch",
    dryRun: false,
    extManifest: "vss-extension.json",
    taskManifest: "GPTPullRequestReview/task.json",
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--dry-run") {
      opts.dryRun = true;
    } else if (arg === "--bump") {
      opts.bump = argv[++i];
    } else if (arg === "--ext-manifest") {
      opts.extManifest = argv[++i];
    } else if (arg === "--task-manifest") {
      opts.taskManifest = argv[++i];
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return opts;
}

function writeGitHubOutputs(outputs) {
  const outputFile = process.env.GITHUB_OUTPUT;
  if (!outputFile) return;

  const lines = Object.entries(outputs).map(([k, v]) => `${k}=${v}`);
  fs.appendFileSync(outputFile, `${lines.join("\n")}\n`, "utf8");
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  const result = await resolveAndApplyVersions({
    extManifestPath: path.resolve(opts.extManifest),
    taskManifestPath: path.resolve(opts.taskManifest),
    bumpType: opts.bump,
    dryRun: opts.dryRun,
  });

  console.log(`Extension: ${result.publisher}.${result.extensionId}`);
  console.log(`Marketplace version: ${result.marketplaceVersion ?? "(not published yet)"}`);
  console.log(`Manifest version:    ${result.manifestExtVersion}`);
  console.log(`Extension version:   ${result.previousExtVersion} -> ${result.nextExtVersion}${opts.dryRun ? " (dry-run)" : ""}`);
  console.log(`Task version:        ${result.previousTaskVersion} -> ${result.nextTaskVersion}${opts.dryRun ? " (dry-run)" : ""}`);

  if (!opts.dryRun) {
    writeGitHubOutputs({
      publisher: result.publisher,
      extension_id: result.extensionId,
      previous_extension_version: result.previousExtVersion,
      extension_version: result.nextExtVersion,
      previous_task_version: result.previousTaskVersion,
      task_version: result.nextTaskVersion,
    });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
