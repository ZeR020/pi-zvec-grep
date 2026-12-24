import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const projectRoot = new URL("../", import.meta.url);

/** The entry lists a fixture's `copyPackageTree` copies into its disposable package tree. */
function copyEntryLists(source: string): string[] {
  const lists: string[] = [];
  const pattern = /for \(const entry of \[([\s\S]*?)\]\)/g;
  for (const match of source.matchAll(pattern)) lists.push(match[1] ?? "");
  return lists;
}

test("the package declares MIT and ships the declared root LICENSE", () => {
  const manifest = JSON.parse(readFileSync(new URL("package.json", projectRoot), "utf8")) as { license?: string };
  assert.equal(manifest.license, "MIT");

  const licenseText = readFileSync(new URL("LICENSE", projectRoot), "utf8");
  assert.equal(
    licenseText.replace(/\s+/g, " ").trim(),
    'MIT License Copyright (c) 2026 pi-zvec-grep contributors Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions: The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software. THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.',
    "the root LICENSE must be the standard MIT license text for the declared copyright holder",
  );
  assert.doesNotMatch(
    licenseText,
    /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/,
    "the license must not carry private contact information",
  );
  assert.doesNotMatch(licenseText, /https?:\/\//, "the license must not carry private links");
});

test("package fixture copy lists include the root LICENSE", () => {
  for (const fixture of ["test/install.acceptance.ts", "test/agents.acceptance.ts"]) {
    const source = readFileSync(new URL(fixture, projectRoot), "utf8");
    const lists = copyEntryLists(source);
    assert.ok(lists.length > 0, `${fixture} must still copy an explicit package tree entry list`);
    for (const list of lists) {
      assert.ok(list.includes('"LICENSE"'), `${fixture} copyPackageTree must copy the root LICENSE`);
    }
  }
});
