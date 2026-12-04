import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import {
  bumpSemver,
  deriveTaskVersion,
  fetchLatestMarketplaceVersion,
  formatSemver,
  parseSemver,
  resolveAndApplyVersions,
} from "./bump-version.mjs";
import {
  buildTfxPublishArgs,
  exchangeOidcForMarketplaceCredential,
  parseShareWith,
  publishWithTrustedPublishing,
  requestGitHubOidcToken,
} from "./publish-marketplace.mjs";

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "azdo-release-test-"));
}

describe("bump-version", () => {
  it("parseSemver parses valid Major.Minor.Patch and rejects invalid versions", () => {
    assert.deepEqual(parseSemver("0.0.32"), { major: 0, minor: 0, patch: 32 });
    assert.deepEqual(parseSemver("1.2.3"), { major: 1, minor: 2, patch: 3 });

    for (const invalid of ["1.2", "v1.0.0", "1.0.0-beta", "", "1.2.3.4"]) {
      assert.throws(() => parseSemver(invalid), /Invalid semver/);
    }
  });

  it("bumpSemver increments patch, minor, and major properly", () => {
    const base = { major: 0, minor: 2, patch: 9 };
    assert.deepEqual(bumpSemver(base, "patch"), { major: 0, minor: 2, patch: 10 });
    assert.deepEqual(bumpSemver(base, "minor"), { major: 0, minor: 3, patch: 0 });
    assert.deepEqual(bumpSemver(base, "major"), { major: 1, minor: 0, patch: 0 });
    assert.throws(() => bumpSemver(base, "prerelease"), /Unsupported bump type/);
  });

  it("deriveTaskVersion stays strictly monotonic across patch, minor, and major transitions", () => {
    const v1 = deriveTaskVersion({ major: 0, minor: 0, patch: 33 }, { major: 1, minor: 0, patch: 8 });
    assert.equal(formatSemver(v1), "1.0.33");

    const v2 = deriveTaskVersion({ major: 0, minor: 1, patch: 0 }, v1);
    assert.equal(formatSemver(v2), "1.1.0");

    const v3 = deriveTaskVersion({ major: 1, minor: 0, patch: 0 }, v2);
    assert.equal(formatSemver(v3), "2.0.0");

    // Floor protection when task.json was manually bumped higher than derived
    const floored = deriveTaskVersion({ major: 0, minor: 0, patch: 33 }, { major: 1, minor: 0, patch: 40 });
    assert.equal(formatSemver(floored), "1.0.41");
  });

  it("fetchLatestMarketplaceVersion picks highest semver from unsorted versions, handles unpublished, and fails fast on HTTP 500", async () => {
    const mockFetchUnsorted = async (url, init) => {
      assert.equal(url, "https://marketplace.visualstudio.com/_apis/public/gallery/extensionquery?api-version=3.0-preview.1");
      assert.equal(init.method, "POST");
      return new Response(
        JSON.stringify({
          results: [
            {
              extensions: [
                {
                  versions: [
                    { version: "0.0.30" },
                    { version: "0.0.35" },
                    { version: "0.0.32" },
                  ],
                },
              ],
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    const highest = await fetchLatestMarketplaceVersion("DekiruSolutionsAB", "AIPullRequestReview", {
      fetchImpl: mockFetchUnsorted,
    });
    assert.deepEqual(highest, { major: 0, minor: 0, patch: 35 });

    const mockFetchUnpublished = async () =>
      new Response(JSON.stringify({ results: [{ extensions: [] }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });

    const unpublished = await fetchLatestMarketplaceVersion("DekiruSolutionsAB", "NewExt", {
      fetchImpl: mockFetchUnpublished,
    });
    assert.equal(unpublished, null);

    const mockFetch500 = async () => new Response("Internal Server Error", { status: 500, statusText: "Server Error" });
    await assert.rejects(
      () => fetchLatestMarketplaceVersion("DekiruSolutionsAB", "AIPullRequestReview", { fetchImpl: mockFetch500 }),
      /HTTP 500/,
    );
  });

  it("resolveAndApplyVersions bumps from Marketplace when ahead, from manifest when ahead, and respects dryRun", async () => {
    const tmpDir = makeTempDir();
    try {
      const extPath = path.join(tmpDir, "vss-extension.json");
      const taskPath = path.join(tmpDir, "task.json");

      // Case 1: Marketplace ahead of manifest (0.0.35 vs 0.0.32)
      fs.writeFileSync(
        extPath,
        JSON.stringify({ publisher: "DekiruSolutionsAB", id: "AIPullRequestReview", version: "0.0.32" }, null, 2),
      );
      fs.writeFileSync(
        taskPath,
        JSON.stringify({ version: { Major: 1, Minor: 0, Patch: 8 } }, null, 2),
      );

      const mockMarketplace035 = async () =>
        new Response(
          JSON.stringify({ results: [{ extensions: [{ versions: [{ version: "0.0.35" }] }] }] }),
          { status: 200 },
        );

      const dryResult = await resolveAndApplyVersions({
        extManifestPath: extPath,
        taskManifestPath: taskPath,
        bumpType: "patch",
        dryRun: true,
        fetchImpl: mockMarketplace035,
      });
      assert.equal(dryResult.nextExtVersion, "0.0.36");
      assert.equal(dryResult.nextTaskVersion, "1.0.36");
      // Verify dryRun left files untouched
      assert.equal(JSON.parse(fs.readFileSync(extPath, "utf8")).version, "0.0.32");
      assert.equal(JSON.parse(fs.readFileSync(taskPath, "utf8")).version.Patch, 8);

      const appliedResult = await resolveAndApplyVersions({
        extManifestPath: extPath,
        taskManifestPath: taskPath,
        bumpType: "patch",
        dryRun: false,
        fetchImpl: mockMarketplace035,
      });
      assert.equal(appliedResult.nextExtVersion, "0.0.36");
      assert.equal(JSON.parse(fs.readFileSync(extPath, "utf8")).version, "0.0.36");
      assert.deepEqual(JSON.parse(fs.readFileSync(taskPath, "utf8")).version, {
        Major: 1,
        Minor: 0,
        Patch: 36,
      });

      // Case 2: Manifest ahead of Marketplace (0.1.0 vs 0.0.32)
      fs.writeFileSync(
        extPath,
        JSON.stringify({ publisher: "DekiruSolutionsAB", id: "AIPullRequestReview", version: "0.1.0" }, null, 2),
      );
      fs.writeFileSync(
        taskPath,
        JSON.stringify({ version: { Major: 1, Minor: 0, Patch: 36 } }, null, 2),
      );

      const mockMarketplace032 = async () =>
        new Response(
          JSON.stringify({ results: [{ extensions: [{ versions: [{ version: "0.0.32" }] }] }] }),
          { status: 200 },
        );

      const manifestAhead = await resolveAndApplyVersions({
        extManifestPath: extPath,
        taskManifestPath: taskPath,
        bumpType: "patch",
        dryRun: false,
        fetchImpl: mockMarketplace032,
      });
      assert.equal(manifestAhead.nextExtVersion, "0.1.1");
      assert.equal(manifestAhead.nextTaskVersion, "1.1.1");
      assert.equal(JSON.parse(fs.readFileSync(extPath, "utf8")).version, "0.1.1");
      assert.deepEqual(JSON.parse(fs.readFileSync(taskPath, "utf8")).version, {
        Major: 1,
        Minor: 1,
        Patch: 1,
      });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("publish-marketplace", () => {
  it("requestGitHubOidcToken requests marketplace audience with Bearer token and validates env", async () => {
    await assert.rejects(() => requestGitHubOidcToken({ env: {} }), /id-token: write/);

    let capturedUrl = "";
    let capturedHeaders = null;
    const token = await requestGitHubOidcToken({
      env: {
        ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.actions.githubusercontent.com/request?foo=bar",
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: "gh-req-token",
      },
      fetchImpl: async (url, init) => {
        capturedUrl = url;
        capturedHeaders = init.headers;
        return new Response(JSON.stringify({ value: "oidc-jwt-123" }), { status: 200 });
      },
    });

    assert.equal(token, "oidc-jwt-123");
    const parsedUrl = new URL(capturedUrl);
    assert.equal(parsedUrl.searchParams.get("audience"), "marketplace.visualstudio.com");
    assert.equal(parsedUrl.searchParams.get("foo"), "bar");
    assert.equal(capturedHeaders.Authorization, "Bearer gh-req-token");
  });

  it("exchangeOidcForMarketplaceCredential posts FederatedToken and hides token on errors", async () => {
    let capturedUrl = "";
    let capturedInit = null;

    const cred = await exchangeOidcForMarketplaceCredential("DekiruSolutionsAB", "secret-oidc-jwt", {
      fetchImpl: async (url, init) => {
        capturedUrl = url;
        capturedInit = init;
        return new Response(JSON.stringify({ credential: "short-lived-cred" }), { status: 200 });
      },
    });

    assert.equal(cred, "short-lived-cred");
    assert.equal(capturedUrl, "https://marketplace.visualstudio.com/_apis/gallery/token?api-version=7.2-preview.1");
    assert.equal(capturedInit.method, "POST");
    assert.equal(capturedInit.headers.Authorization, "FederatedToken secret-oidc-jwt");
    assert.deepEqual(JSON.parse(capturedInit.body), { publisherName: "DekiruSolutionsAB" });

    await assert.rejects(
      () =>
        exchangeOidcForMarketplaceCredential("DekiruSolutionsAB", "secret-oidc-jwt", {
          fetchImpl: async () =>
            new Response(JSON.stringify({ message: "Trust policy mismatch" }), {
              status: 403,
              statusText: "Forbidden",
            }),
        }),
      (err) => {
        assert.match(err.message, /HTTP 403 Forbidden: Trust policy mismatch/);
        assert.equal(err.message.includes("secret-oidc-jwt"), false);
        return true;
      },
    );
  });

  it("parseShareWith splits commas and whitespace cleanly", () => {
    assert.deepEqual(parseShareWith(""), []);
    assert.deepEqual(parseShareWith("   "), []);
    assert.deepEqual(parseShareWith("orgA"), ["orgA"]);
    assert.deepEqual(parseShareWith("orgA, orgB  orgC"), ["orgA", "orgB", "orgC"]);
  });

  it("publishWithTrustedPublishing masks secrets before calling tfx-cli with expected args", async () => {
    const tmpDir = makeTempDir();
    const vsixPath = path.join(tmpDir, "test.vsix");
    fs.writeFileSync(vsixPath, "dummy");

    try {
      const events = [];
      let execCommand = "";
      let execArgs = [];

      await publishWithTrustedPublishing({
        vsixPath,
        publisherName: "DekiruSolutionsAB",
        shareWith: ["org1", "org2"],
        env: {
          ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.actions.githubusercontent.com/oidc",
          ACTIONS_ID_TOKEN_REQUEST_TOKEN: "gh-req-tok",
        },
        fetchImpl: async (url) => {
          if (url.includes("githubusercontent.com")) {
            return new Response(JSON.stringify({ value: "oidc-jwt-secret" }), { status: 200 });
          }
          return new Response(JSON.stringify({ credential: "mkt-cred-secret" }), { status: 200 });
        },
        maskSecret: (secret) => {
          events.push(`mask:${secret}`);
        },
        execFileImpl: (cmd, args) => {
          events.push("exec");
          execCommand = cmd;
          execArgs = args;
        },
      });

      assert.deepEqual(events, ["mask:oidc-jwt-secret", "mask:mkt-cred-secret", "exec"]);
      assert.equal(execCommand, process.platform === "win32" ? "npx.cmd" : "npx");
      assert.deepEqual(
        execArgs,
        buildTfxPublishArgs({
          vsixPath,
          token: "mkt-cred-secret",
          shareWith: ["org1", "org2"],
        }),
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
