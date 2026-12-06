import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { z } from "zod";
import config from "../apps/mobile/app.config.ts";

function universalLinks(domains: string[] = []) {
  return [...new Set(domains.filter((domain) => domain.startsWith("applinks:")))].toSorted();
}

const expectedDomains = universalLinks(config.ios?.associatedDomains);
const app = process.argv[2];
if (!app) {
  assert(
    process.env.KANVIL_IOS_UPLOAD !== "true" || expectedDomains.length > 0,
    "Set the KANVIL_LINK_HOSTS repository variable to the comma-separated Kanvil hosts before uploading to TestFlight.",
  );
  assert(config.ios?.bundleIdentifier, "Expo must configure the iOS bundle identifier.");
  console.log(config.ios.bundleIdentifier);
} else if (expectedDomains.length) {
  const signed = execFileSync("codesign", ["--display", "--xml", "--entitlements", "-", app]);
  const json = execFileSync("plutil", ["-convert", "json", "-o", "-", "-"], {
    input: signed,
    encoding: "utf8",
  });
  const key = "com.apple.developer.associated-domains";
  const entitlements = z.object({ [key]: z.array(z.string()).optional() }).parse(JSON.parse(json));
  const actualDomains = universalLinks(entitlements[key]);
  assert.deepEqual(
    actualDomains,
    expectedDomains,
    "Signed Universal Links do not match Expo's configuration.",
  );
  console.log(`Verified signed Universal Links: ${actualDomains.join(", ")}`);
}
