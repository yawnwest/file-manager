#!/usr/bin/env node
// Prints the CHANGELOG.md section of a version (without its heading), for the release notes.
// Usage: node scripts/release-notes.mjs <major.minor.patch | vmajor.minor.patch>
import { readFileSync } from "fs";

const version = (process.argv[2] ?? "").replace(/^v/, "");
if (!/^\d+\.\d+\.\d+$/.test(version)) {
  console.error("Usage: node scripts/release-notes.mjs <major.minor.patch>");
  process.exit(1);
}

const lines = readFileSync("CHANGELOG.md", "utf8").split("\n");
const start = lines.findIndex((line) => line.startsWith(`## [${version}]`));
if (start === -1) {
  console.error(`CHANGELOG.md has no section "## [${version}]"`);
  process.exit(1);
}
const end = lines.findIndex((line, i) => i > start && line.startsWith("## ["));
const notes = lines
  .slice(start + 1, end === -1 ? undefined : end)
  .join("\n")
  .trim();
if (!notes) {
  console.error(`The CHANGELOG.md section "## [${version}]" is empty`);
  process.exit(1);
}
console.log(notes);
