import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_MARKETPLACE_URL = "https://marketplace.visualstudio.com";
const DEFAULT_OIDC_AUDIENCE = "marketplace.visualstudio.com";
const DEFAULT_TFX_PACKAGE = "tfx-cli@0.24.2";

function extractErrorDetails(bodyText) {
  const trimmed = bodyText.trim();
  if (!trimmed) return "";

  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object") {
      const msg = parsed.message ?? parsed.error_description ?? parsed.error;
      if (typeof msg === "string" && msg) {
        return `: ${msg}`;
      }
    }
  } catch {
    // Fall back to plain body snippet below.
  }

  return `: ${trimmed.slice(0, 500)}`;
}

/**
 * Request an OIDC JWT token from GitHub Actions for the specified audience.
 * @param {{ env?: NodeJS.ProcessEnv, audience?: string, fetchImpl?: typeof fetch }} [options]
 * @returns {Promise<string>}
 */
export async function requestGitHubOidcToken({
  env = process.env,
  audience = DEFAULT_OIDC_AUDIENCE,
  fetchImpl = fetch,
} = {}) {
  const requestUrl = env.ACTIONS_ID_TOKEN_REQUEST_URL;
  const requestToken = env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;

  if (!requestUrl || !requestToken) {
    throw new Error(
      "GitHub Actions OIDC environment variables (ACTIONS_ID_TOKEN_REQUEST_URL / ACTIONS_ID_TOKEN_REQUEST_TOKEN) are missing. Ensure `permissions: id-token: write` is set on the job.",
    );
  }

  let tokenUrl;
  try {
    tokenUrl = new URL(requestUrl);
  } catch {
    throw new Error("ACTIONS_ID_TOKEN_REQUEST_URL is not a valid URL.");
  }
  tokenUrl.searchParams.set("audience", audience);

  const response = await fetchImpl(tokenUrl.toString(), {
    method: "GET",
    headers: {
      Accept: "application/json",
      Authorization: `Bearer ${requestToken}`,
    },
  });

  const bodyText = await response.text();
  if (!response.ok) {
    throw new Error(
      `GitHub Actions OIDC token request failed with HTTP ${response.status} ${response.statusText}${extractErrorDetails(bodyText)}`,
    );
  }

  let parsed;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    throw new Error("GitHub Actions OIDC token request returned invalid JSON.");
  }

  if (typeof parsed?.value !== "string" || !parsed.value) {
    throw new Error("GitHub Actions OIDC token request returned a response without a token value.");
  }

  return parsed.value;
}

/**
 * Exchange a GitHub OIDC token for a short-lived Visual Studio Marketplace credential.
 * Matches the endpoint and FederatedToken scheme used by microsoft/vscode-vsce.
 *
 * @param {string} publisherName
 * @param {string} oidcToken
 * @param {{ marketplaceUrl?: string, fetchImpl?: typeof fetch }} [options]
 * @returns {Promise<string>}
 */
export async function exchangeOidcForMarketplaceCredential(
  publisherName,
  oidcToken,
  { marketplaceUrl = DEFAULT_MARKETPLACE_URL, fetchImpl = fetch } = {},
) {
  if (!publisherName) {
    throw new Error("publisherName is required to exchange OIDC token with Visual Studio Marketplace.");
  }
  if (!oidcToken) {
    throw new Error("oidcToken is required to exchange with Visual Studio Marketplace.");
  }

  const exchangeUrl = `${marketplaceUrl.replace(/\/$/, "")}/_apis/gallery/token?api-version=7.2-preview.1`;
  const response = await fetchImpl(exchangeUrl, {
    method: "POST",
    headers: {
      Accept: "application/json",
      Authorization: `FederatedToken ${oidcToken}`,
      "Content-Type": "application/json",
      "User-Agent": "azure-pipeline-pr-review-publisher",
    },
    body: JSON.stringify({ publisherName }),
  });

  const bodyText = await response.text();
  if (!response.ok) {
    throw new Error(
      `Marketplace OIDC token exchange failed for publisher "${publisherName}" with HTTP ${response.status} ${response.statusText}${extractErrorDetails(bodyText)}`,
    );
  }

  let parsed;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    throw new Error("Marketplace OIDC token exchange returned invalid JSON.");
  }

  if (typeof parsed?.credential !== "string" || !parsed.credential) {
    throw new Error("Marketplace OIDC token exchange returned a response without a credential.");
  }

  return parsed.credential;
}

/**
 * Parse a comma- or whitespace-separated list of Azure DevOps organizations.
 * @param {string | undefined | null} raw
 * @returns {string[]}
 */
export function parseShareWith(raw) {
  if (typeof raw !== "string" || !raw.trim()) {
    return [];
  }
  return raw
    .split(/[\s,]+/)
    .map((entry) => entry.trim())
    .filter(Boolean);
}

/**
 * Build argument vector for `npx tfx-cli extension publish`.
 * @param {{ vsixPath: string, token: string, shareWith?: string[], tfxPackage?: string }} options
 * @returns {string[]}
 */
export function buildTfxPublishArgs({
  vsixPath,
  token,
  shareWith = [],
  tfxPackage = DEFAULT_TFX_PACKAGE,
}) {
  const args = [
    "--yes",
    tfxPackage,
    "extension",
    "publish",
    "--vsix",
    vsixPath,
    "--token",
    token,
    "--no-prompt",
  ];

  if (shareWith.length > 0) {
    args.push("--share-with", ...shareWith);
  }

  return args;
}

/**
 * Publish a VSIX package using Visual Studio Marketplace Trusted Publishing (GitHub OIDC).
 * Masks both the GitHub OIDC token and exchanged Marketplace credential before invoking tfx-cli.
 *
 * @param {{
 *   vsixPath: string,
 *   publisherName: string,
 *   shareWith?: string[],
 *   env?: NodeJS.ProcessEnv,
 *   marketplaceUrl?: string,
 *   tfxPackage?: string,
 *   fetchImpl?: typeof fetch,
 *   maskSecret?: (secret: string) => void,
 *   execFileImpl?: typeof execFileSync
 * }} options
 */
export async function publishWithTrustedPublishing({
  vsixPath,
  publisherName,
  shareWith = [],
  env = process.env,
  marketplaceUrl = DEFAULT_MARKETPLACE_URL,
  tfxPackage = DEFAULT_TFX_PACKAGE,
  fetchImpl = fetch,
  maskSecret = (secret) => console.log(`::add-mask::${secret}`),
  execFileImpl = execFileSync,
}) {
  if (!vsixPath) {
    throw new Error("vsixPath is required.");
  }
  if (!fs.existsSync(vsixPath)) {
    throw new Error(`VSIX file not found: ${vsixPath}`);
  }

  const oidcToken = await requestGitHubOidcToken({ env, fetchImpl });
  maskSecret(oidcToken);

  const credential = await exchangeOidcForMarketplaceCredential(publisherName, oidcToken, {
    marketplaceUrl,
    fetchImpl,
  });
  maskSecret(credential);

  const npxCommand = process.platform === "win32" ? "npx.cmd" : "npx";
  const tfxArgs = buildTfxPublishArgs({ vsixPath, token: credential, shareWith, tfxPackage });

  try {
    execFileImpl(npxCommand, tfxArgs, { stdio: "inherit" });
  } catch (err) {
    // Rethrow without Node's spawnargs/cmd metadata so the credential never appears in logs.
    const exitCode = typeof err?.status === "number" ? err.status : "unknown";
    throw new Error(`tfx-cli extension publish failed (exit code: ${exitCode}).`);
  }
}

function parseCliArgs(argv) {
  const opts = {
    vsix: "",
    publisher: "",
    shareWith: process.env.SHARE_WITH || "",
    extManifest: "vss-extension.json",
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--vsix") {
      opts.vsix = argv[++i];
    } else if (arg === "--publisher") {
      opts.publisher = argv[++i];
    } else if (arg === "--share-with") {
      opts.shareWith = argv[++i];
    } else if (arg === "--ext-manifest") {
      opts.extManifest = argv[++i];
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return opts;
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (!opts.vsix) {
    throw new Error("Missing required --vsix <path> argument.");
  }

  let publisherName = opts.publisher;
  if (!publisherName) {
    const extManifest = JSON.parse(fs.readFileSync(path.resolve(opts.extManifest), "utf8"));
    publisherName = extManifest.publisher;
  }

  const shareWith = parseShareWith(opts.shareWith);
  console.log(`Publishing ${path.basename(opts.vsix)} to publisher "${publisherName}" via OIDC Trusted Publishing...`);
  if (shareWith.length > 0) {
    console.log(`Sharing extension with: ${shareWith.join(", ")}`);
  }

  await publishWithTrustedPublishing({
    vsixPath: path.resolve(opts.vsix),
    publisherName,
    shareWith,
  });

  console.log("Successfully published extension to Visual Studio Marketplace.");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
