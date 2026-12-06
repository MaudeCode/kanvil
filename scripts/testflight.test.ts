import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { expect, test } from "vite-plus/test";

const workflow = readFileSync(
  new URL("../.github/workflows/testflight.yml", import.meta.url),
  "utf8",
);
const domain = "applinks:tickets.example.com";
const otherDomain = "applinks:work.example.com";

function runStep(
  name: string,
  {
    upload = true,
    hosts,
    signedDomains,
  }: { upload?: boolean; hosts: string; signedDomains?: string[] | undefined },
) {
  const step = workflow.split(/^      - /m).find((block) => block.startsWith(`name: ${name}\n`));
  const script = step?.match(/^        run: \|\n((?:^          .*\n|\n)+)/m)?.[1];
  if (!script) throw new Error(`Missing shell step: ${name}`);

  const directory = mkdtempSync(join(tmpdir(), "kanvil-testflight-"));
  try {
    const app = join(directory, "Kanvil.xcarchive/Products/Applications/Kanvil.app");
    mkdirSync(app, { recursive: true });
    writeFileSync(join(app, "main.jsbundle"), "built bundle");
    writeFileSync(
      join(app, "signed-entitlements.json"),
      JSON.stringify({
        "application-identifier": "ABCDE12345.dev.kil.kanvil",
        "com.apple.developer.associated-domains": signedDomains,
      }),
    );
    const tools = {
      node: 'if [[ "$1" == scripts/verify-ios-tabs.ts ]]; then exit 0; fi\nexec "$TEST_NODE" "$@"',
      codesign: '[[ " $* " == *" --xml "* ]]\napp="${@: -1}"\ncat "$app/signed-entitlements.json"',
      plutil: `case "$2" in
  CFBundleSupportedPlatforms.0) echo iPhoneOS ;;
  ITSAppUsesNonExemptEncryption) echo false ;;
  json) cat ;;
  *) exit 1 ;;
esac`,
    };
    for (const [tool, body] of Object.entries(tools)) {
      writeFileSync(join(directory, tool), `#!/bin/bash\nset -eu\n${body}\n`, { mode: 0o755 });
    }
    const result = spawnSync(
      "bash",
      ["-e", "-o", "pipefail", "-c", script.replace(/^ {10}/gm, "")],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: [directory, process.env.PATH].join(delimiter),
          TEST_NODE: process.execPath,
          GITHUB_ENV: join(directory, "github-env"),
          RUNNER_TEMP: directory,
          KANVIL_IOS_UPLOAD: String(upload),
          KANVIL_LINK_HOSTS: hosts,
        },
      },
    );
    if (result.error) throw result.error;
    return result;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test.each([
  { name: "empty", hosts: "" },
  { name: "whitespace and separators", hosts: "  ,  ,  " },
])("upload refuses $name host configuration before signing", ({ hosts }) => {
  const result = runStep("Resolve app identity", { hosts });
  expect(result.status, result.stderr).toBe(1);
  expect(result.stderr).toContain("Set the KANVIL_LINK_HOSTS repository variable");
});

test("hostless dry run can verify a bundle without associated domains", () => {
  const options = { upload: false, hosts: "" };
  for (const step of ["Resolve app identity", "Verify Kanvil's bundle"]) {
    const result = runStep(step, options);
    expect(result.status, result.stderr).toBe(0);
  }
});

test.each([
  { name: "missing", signedDomains: undefined },
  { name: "mismatched", signedDomains: [domain, "applinks:wrong.example.com"] },
  { name: "unexpected", signedDomains: [domain, otherDomain, "applinks:extra.example.com"] },
])("archive verification refuses $name signed Universal Links", ({ signedDomains }) => {
  const result = runStep("Verify Kanvil's bundle", {
    hosts: "tickets.example.com, work.example.com",
    signedDomains,
  });
  expect(result.status, result.stderr).toBe(1);
  expect(result.stderr).toContain("Signed Universal Links do not match");
});

test("archive verification accepts the configured signed Universal Links", () => {
  const result = runStep("Verify Kanvil's bundle", {
    hosts: " tickets.example.com , , work.example.com ",
    signedDomains: [otherDomain, "webcredentials:tickets.example.com", domain],
  });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain(`Verified signed Universal Links: ${domain}, ${otherDomain}`);
});
