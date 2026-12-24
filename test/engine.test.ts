import assert from "node:assert/strict";
import { chmod, mkdir, readFile, readdir, symlink, writeFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import test from "node:test";
import {
  createLocalShell,
  EngineCancelledError,
  EnginePackageError,
  LocalOnlyPolicyError,
  makeEngine,
  probeShellPolicy,
  resolvePackagedBinary,
  type Shell,
  type WarmEngineBinding,
} from "../src/engine.ts";
import {
  createTestFixture,
  isRegularFile,
  waitForFile,
  waitForPidGone,
  writeExecutable,
  writeFixtureFile,
} from "./support.ts";


async function writeShellWrapper(path: string, body: string): Promise<string> {
  await writeFile(path, `#!/bin/bash\n${body}\n`, { mode: 0o755 });
  await chmod(path, 0o755);
  return path;
}

const CACHE_ENV_DUMP_SOURCE = `const payload = {
  NO_COLOR: process.env.NO_COLOR ?? null,
  ZVEC_GREP_MODE: process.env.ZVEC_GREP_MODE ?? null,
  ZVEC_GREP_HOME: process.env.ZVEC_GREP_HOME ?? null,
  ZVEC_GREP_MODEL_CACHE: process.env.ZVEC_GREP_MODEL_CACHE ?? null,
};
process.stdout.write(JSON.stringify(payload));`;

test("cache selection uses the configured shell execution context when the parent is not sandboxed", async () => {
  const fixture = await createTestFixture();
  const previous = {
    DEV_SANDBOX: process.env.DEV_SANDBOX,
    ZVEC_GREP_HOME: process.env.ZVEC_GREP_HOME,
    ZVEC_GREP_MODEL_CACHE: process.env.ZVEC_GREP_MODEL_CACHE,
  };
  try {
    const devShell = await writeShellWrapper(join(fixture.workDir, "configured-dev-shell.sh"), 'export DEV_SANDBOX=1\nexec /bin/bash "$@"');
    const dump = await writeExecutable(fixture.root, "bin/dump-cache-env.mjs", CACHE_ENV_DUMP_SOURCE);
    process.env.DEV_SANDBOX = "0";
    delete process.env.ZVEC_GREP_HOME;
    delete process.env.ZVEC_GREP_MODEL_CACHE;

    const engine = makeEngine(createLocalShell({ shellPath: devShell }), dump);
    const result = await engine.run(fixture.root, [], new AbortController().signal, "non-model");
    assert.equal(result.exitCode, 0, result.stderr);
    const parsed = JSON.parse(result.output) as Record<string, string | null>;
    assert.equal(parsed.NO_COLOR, "1");
    assert.equal(parsed.ZVEC_GREP_MODE, "direct");
    if (existsSync("/dev-cache")) {
      assert.equal(parsed.ZVEC_GREP_HOME, "/dev-cache/zvec-grep/state");
      assert.equal(parsed.ZVEC_GREP_MODEL_CACHE, "/dev-cache/zvec-grep/models");
    } else {
      assert.equal(parsed.ZVEC_GREP_HOME, null);
      assert.equal(parsed.ZVEC_GREP_MODEL_CACHE, null);
    }
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await fixture.cleanup();
  }
});

test("cache selection does not leak host dev-cache into an ordinary configured shell", async () => {
  const fixture = await createTestFixture();
  const previous = {
    DEV_SANDBOX: process.env.DEV_SANDBOX,
    ZVEC_GREP_HOME: process.env.ZVEC_GREP_HOME,
    ZVEC_GREP_MODEL_CACHE: process.env.ZVEC_GREP_MODEL_CACHE,
  };
  try {
    const ordinaryShell = await writeShellWrapper(join(fixture.workDir, "ordinary-shell.sh"), 'unset DEV_SANDBOX\nexec /bin/bash "$@"');
    const dump = await writeExecutable(fixture.root, "bin/dump-cache-env.mjs", CACHE_ENV_DUMP_SOURCE);
    process.env.DEV_SANDBOX = "1";
    delete process.env.ZVEC_GREP_HOME;
    delete process.env.ZVEC_GREP_MODEL_CACHE;

    const engine = makeEngine(createLocalShell({ shellPath: ordinaryShell }), dump);
    const result = await engine.run(fixture.root, [], new AbortController().signal, "non-model");
    assert.equal(result.exitCode, 0, result.stderr);
    const parsed = JSON.parse(result.output) as Record<string, string | null>;
    assert.equal(parsed.NO_COLOR, "1");
    assert.equal(parsed.ZVEC_GREP_MODE, "direct");
    assert.equal(parsed.ZVEC_GREP_HOME, null);
    assert.equal(parsed.ZVEC_GREP_MODEL_CACHE, null);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await fixture.cleanup();
  }
});

test("explicit runtime environment overrides win over execution-context cache selection", async () => {
  const fixture = await createTestFixture();
  const previous = {
    DEV_SANDBOX: process.env.DEV_SANDBOX,
    ZVEC_GREP_HOME: process.env.ZVEC_GREP_HOME,
    ZVEC_GREP_MODEL_CACHE: process.env.ZVEC_GREP_MODEL_CACHE,
  };
  try {
    const devShell = await writeShellWrapper(join(fixture.workDir, "configured-dev-shell-override.sh"), 'export DEV_SANDBOX=1\nexec /bin/bash "$@"');
    const dump = await writeExecutable(fixture.root, "bin/dump-cache-env.mjs", CACHE_ENV_DUMP_SOURCE);
    process.env.DEV_SANDBOX = "0";
    delete process.env.ZVEC_GREP_HOME;
    delete process.env.ZVEC_GREP_MODEL_CACHE;

    const engine = makeEngine(createLocalShell({ shellPath: devShell, runtimeEnv: fixture.runtimeEnv }), dump);
    const result = await engine.run(fixture.root, [], new AbortController().signal, "non-model");
    assert.equal(result.exitCode, 0, result.stderr);
    const parsed = JSON.parse(result.output) as Record<string, string | null>;
    assert.equal(parsed.ZVEC_GREP_HOME, fixture.stateDir);
    assert.equal(parsed.ZVEC_GREP_MODEL_CACHE, fixture.modelCache);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await fixture.cleanup();
  }
});


test("local-only probe binds to the model cache the consuming invocation actually uses", async () => {
  const fixture = await createTestFixture();
  const previous = {
    DEV_SANDBOX: process.env.DEV_SANDBOX,
    ZVEC_GREP_HOME: process.env.ZVEC_GREP_HOME,
    ZVEC_GREP_MODEL_CACHE: process.env.ZVEC_GREP_MODEL_CACHE,
  };
  try {
    const devShell = await writeShellWrapper(
      join(fixture.workDir, "probe-dev-shell.sh"),
      'export DEV_SANDBOX=1\nexec /bin/bash "$@"',
    );
    process.env.DEV_SANDBOX = "0";
    delete process.env.ZVEC_GREP_HOME;
    delete process.env.ZVEC_GREP_MODEL_CACHE;

    const shell = createLocalShell({ shellPath: devShell, runtimeEnv: { ZVEC_GREP_MODEL_CACHE: fixture.modelCache } });
    const probe = await probeShellPolicy(shell, fixture.root, new AbortController().signal);
    assert.equal(probe.policy.kind, "local");
    // The engine invocation prefixes this explicit override onto the zg command, so it wins over the
    // dev-shell cache prelude inside the invocation. The probe must report the same cache, otherwise
    // shared model-use locks and confirmed cleanup would coordinate on a cache nobody uses.
    assert.equal(probe.modelCachePath, fixture.modelCache);

    const shellOnly = await probeShellPolicy(
      createLocalShell({ shellPath: devShell }),
      fixture.root,
      new AbortController().signal,
    );
    assert.equal(shellOnly.policy.kind, "local");
    // Without an explicit override the invocation keeps its execution-context selection.
    assert.notEqual(shellOnly.modelCachePath, fixture.modelCache);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await fixture.cleanup();
  }
});
test("argument transport roundtrips spaces, quotes, newlines, dashes and substitutions", async () => {
  const fixture = await createTestFixture();
  try {
    const sentinel = join(fixture.root, "sentinel");
    const sentinel2 = join(fixture.root, "sentinel-2");
    const dump = await writeExecutable(
      fixture.root,
      "bin/dump-args.mjs",
      `const fs = await import("node:fs");
const payload = {
  args: process.argv.slice(2),
  env: {
    NO_COLOR: process.env.NO_COLOR,
    ZVEC_GREP_MODE: process.env.ZVEC_GREP_MODE,
    ZVEC_GREP_HOME: process.env.ZVEC_GREP_HOME,
    ZVEC_GREP_MODEL_CACHE: process.env.ZVEC_GREP_MODEL_CACHE,
    PI_ZG_TEST_PREFIX: process.env.PI_ZG_TEST_PREFIX,
  },
};
process.stdout.write(JSON.stringify(payload));`,
    );
    const shell = createLocalShell({
      commandPrefix: 'export PI_ZG_TEST_PREFIX="prefix-ok"',
      runtimeEnv: fixture.runtimeEnv,
    });
    const engine = makeEngine(shell, dump);
    const controller = new AbortController();
    const suppliedArgs = [
      "space value",
      "single'quote",
      'double"quote',
      "line1\nline2",
      "--leading-dash",
      `$(touch ${sentinel})`,
      "`touch ${sentinel2}`",
      "semi;colon",
      "back\\slash",
      "unicode-☃",
      "",
    ];
    const result = await engine.run(fixture.root, suppliedArgs, controller.signal, "non-model");
    assert.equal(result.exitCode, 0);
    assert.equal(result.truncated, false);
    const parsed = JSON.parse(result.output) as { args: string[]; env: Record<string, string | null> };
    assert.deepEqual(parsed.args, suppliedArgs);
    assert.equal(parsed.env.NO_COLOR, "1");
    assert.equal(parsed.env.ZVEC_GREP_MODE, "direct");
    assert.equal(parsed.env.ZVEC_GREP_HOME, fixture.stateDir);
    assert.equal(parsed.env.ZVEC_GREP_MODEL_CACHE, fixture.modelCache);
    assert.equal(parsed.env.PI_ZG_TEST_PREFIX, "prefix-ok");
    assert.equal(existsSync(sentinel), false);
    assert.equal(existsSync(sentinel2), false);
  } finally {
    await fixture.cleanup();
  }
});

test("shell denial propagates without host fallback", async () => {
  const fixture = await createTestFixture();
  const originalPath = process.env.PATH;
  try {
    const fallbackMarker = join(fixture.root, "host-fallback-ran");
    const fakeGlobalDir = join(fixture.workDir, "global-bin");
    await mkdir(fakeGlobalDir, { recursive: true });
    await writeExecutable(
      fakeGlobalDir,
      "zg",
      `const fs = await import("node:fs");
fs.writeFileSync(${JSON.stringify(fallbackMarker)}, "ran");`,
    );
    process.env.PATH = `${fakeGlobalDir}${delimiter}${originalPath ?? ""}`;
    const executable = await writeExecutable(fixture.root, "bin/dummy.mjs", `process.stdout.write("ok");`);
    const deniedShell = {
      async exec(): Promise<{ exitCode: number | null }> {
        throw new Error("shell execution denied");
      },
    };
    const engine = makeEngine(deniedShell, executable);
    await assert.rejects(
      () => engine.run(fixture.root, ["--version"], new AbortController().signal, "non-model"),
      /shell execution denied/,
    );
    const hostFallbackCalls = existsSync(fallbackMarker) ? 1 : 0;
    assert.equal(hostFallbackCalls, 0);
  } finally {
    process.env.PATH = originalPath;
    await fixture.cleanup();
  }
});

test("stderr diagnostics reach progress and stay out of result output", async () => {
  const fixture = await createTestFixture();
  try {
    const noisy = await writeExecutable(
      fixture.root,
      "bin/noisy.mjs",
      `process.stderr.write("diagnostic one\\n");
process.stderr.write("diagnostic two\\n");
process.stdout.write(JSON.stringify({ ok: true }));`,
    );
    const lines: string[] = [];
    const engine = makeEngine(createLocalShell({ runtimeEnv: fixture.runtimeEnv }), noisy);
    const result = await engine.run(fixture.root, [], new AbortController().signal, "non-model", (line) => lines.push(line));
    assert.equal(result.exitCode, 0);
    assert.deepEqual(lines, ["diagnostic one", "diagnostic two"]);
    assert.deepEqual(JSON.parse(result.output), { ok: true });
    assert.match(result.stderr, /diagnostic one/);
    assert.doesNotMatch(result.output, /diagnostic/);
    assert.equal(result.truncated, false);
  } finally {
    await fixture.cleanup();
  }
});

test("abort kills the long-running child and differs from no matches", async () => {
  const fixture = await createTestFixture();
  try {
    const noMatch = await writeExecutable(
      fixture.root,
      "bin/no-match.mjs",
      `process.stdout.write("No matches.\\n"); process.exitCode = 1;`,
    );
    const noMatchEngine = makeEngine(createLocalShell({ runtimeEnv: fixture.runtimeEnv }), noMatch);
    const noMatchResult = await noMatchEngine.run(fixture.root, [], new AbortController().signal, "non-model");
    assert.equal(noMatchResult.exitCode, 1);
    assert.equal(noMatchResult.output, "No matches.\n");

    const pidFile = join(fixture.root, "long.pid");
    const long = await writeExecutable(
      fixture.root,
      "bin/long.mjs",
      `const fs = await import("node:fs");
fs.writeFileSync(process.argv[3], String(process.pid));
setInterval(() => {}, 1000);`,
    );
    const engine = makeEngine(createLocalShell({ runtimeEnv: fixture.runtimeEnv }), long);
    const controller = new AbortController();
    const promise = engine.run(fixture.root, ["--pid-file", pidFile], controller.signal, "non-model");
    await waitForFile(pidFile);
    const pid = Number((await readFile(pidFile, "utf8")).trim());
    assert.equal(Number.isInteger(pid) && pid > 0, true);
    controller.abort();
    await assert.rejects(
      promise,
      (error: unknown) => error instanceof EngineCancelledError && error.code === "ZG_CANCELLED",
    );
    await waitForPidGone(pid);
  } finally {
    await fixture.cleanup();
  }
});

test("missing packaged executable is actionable and never runs global zg", async () => {
  const fixture = await createTestFixture();
  const originalPath = process.env.PATH;
  try {
    const pkg = join(fixture.workDir, "fake-package");
    await mkdir(join(pkg, "bin"), { recursive: true });
    await writeFile(
      join(pkg, "package.json"),
      JSON.stringify({ name: "@zvec/zvec-grep", version: "0.3.1", bin: { zg: "bin/zg.exe" } }),
    );
    const globalMarker = join(fixture.root, "global-zg-ran");
    const globalDir = join(fixture.workDir, "global-bin");
    await writeExecutable(
      globalDir,
      "zg",
      `const fs = await import("node:fs");
fs.writeFileSync(${JSON.stringify(globalMarker)}, "ran");`,
    );
    process.env.PATH = `${globalDir}${delimiter}${originalPath ?? ""}`;
    assert.throws(
      () => resolvePackagedBinary(pkg),
      (error: unknown) =>
        error instanceof EnginePackageError &&
        error.code === "ZG_PACKAGE_ERROR" &&
        /@zvec\/zvec-grep@0\.3\.1/.test(error.message) &&
        /reinstall/i.test(error.message),
    );
    assert.throws(
      () => makeEngine(createLocalShell(), join(pkg, "bin", "zg.exe")),
      (error: unknown) => error instanceof EnginePackageError && error.code === "ZG_PACKAGE_ERROR",
    );
    assert.equal(existsSync(globalMarker), false);
  } finally {
    process.env.PATH = originalPath;
    await fixture.cleanup();
  }
});

test("read-only package layout with sibling native libraries resolves and runs", async () => {
  const fixture = await createTestFixture();
  try {
    const pkg = join(fixture.workDir, "readonly-package");
    await mkdir(join(pkg, "bin"), { recursive: true });
    await mkdir(join(pkg, "lib"), { recursive: true });
    await writeFile(
      join(pkg, "package.json"),
      JSON.stringify({ name: "@zvec/zvec-grep", version: "0.3.1", bin: { zg: "bin/zg.exe" } }),
    );
    const binary = await writeExecutable(
      pkg,
      "bin/zg.exe",
      `process.stdout.write(JSON.stringify({ args: process.argv.slice(2), lib: true }));`,
    );
    const library = join(pkg, "lib", "libdummy.so");
    await writeFile(library, "read-only library placeholder");
    const before = await readdir(join(pkg, "bin"));
    await chmod(binary, 0o555);
    await chmod(library, 0o444);
    await chmod(join(pkg, "bin"), 0o555);
    await chmod(join(pkg, "lib"), 0o555);
    await chmod(pkg, 0o555);

    assert.equal(await isRegularFile(binary), true);
    assert.equal(resolvePackagedBinary(pkg), binary);
    const engine = makeEngine(createLocalShell({ runtimeEnv: fixture.runtimeEnv }), binary);
    const result = await engine.run(fixture.root, ["--version"], new AbortController().signal, "non-model");
    assert.equal(result.exitCode, 0);
    assert.deepEqual(JSON.parse(result.output), { args: ["--version"], lib: true });
    assert.deepEqual(await readdir(join(pkg, "bin")), before);
  } finally {
    await fixture.cleanup();
  }
});

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

async function writeSentinelDummy(fixture: Awaited<ReturnType<typeof createTestFixture>>): Promise<{ binary: string; sentinel: string }> {
  const sentinel = join(fixture.root, "dummy-ran");
  const binary = await writeExecutable(
    fixture.root,
    "bin/sentinel-dummy.mjs",
    `const fs = await import("node:fs");
fs.writeFileSync(${JSON.stringify(sentinel)}, "ran");
process.stdout.write(JSON.stringify({ ok: true }));`,
  );
  return { binary, sentinel };
}

test("simple local config needs no Node startup, but ambiguous or changed config still fails closed", async () => {
  const fixture = await createTestFixture();
  try {
    const home = fixture.workDir;
    const log = join(home, "classifiers");
    const shell = createLocalShell({
      shellPath: "/bin/bash",
      commandPrefix: `export HOME='${home}'
node() { printf n >> '${log}'; command node "$@"; }
wc() { printf w >> '${log}'; command wc "$@"; }`,
    });
    const signal = new AbortController().signal;
    const engine = makeEngine(shell, await writeShellWrapper(join(home, "engine"), "printf ok"));
    const local = '{\n  "version": 1, "defaults": { "embedding": "local/example-V2.1" }\n}\n';
    const file = await writeFixtureFile(home, ".zvec-grep/config.json", local);
    assert.equal((await probeShellPolicy(shell, fixture.root, signal)).policy.kind, "local");
    assert.equal((await engine.run(fixture.root, [], signal, "non-model")).output, "ok");
    const model = JSON.stringify({
      version: 1, defaults: { embedding: "local/other-1" }, models: { "local/other-1": { device: "cpu" } },
    }, null, 2);
    await writeFile(file, model);
    assert.equal((await probeShellPolicy(shell, fixture.root, signal)).policy.kind, "local");
    assert.equal((await engine.run(fixture.root, [], signal, "non-model")).output, "ok");
    assert.equal(existsSync(log), false, "the probe and invocation guard need no classifier or size subprocess");

    for (const invalid of [
      local + "\0{}", local + "{}", local.replace("local/", "remote/"),
      local + " ".repeat(4096) + "{}", local.replace("local/", "LOCAL/"), local.replace("\n", "\v"),
      local.replace('"version": 1', '"version": 2, "version": 1'),
      local.replace('"defaults":', '"providers":{"p":{"apiKey":"secret"}}, "defaults":'),
      model.replace('"device"', '"endpoint"'), model.replaceAll("local/", "qwen/"),
      model.replace('"models"', '"models": {}, "models"'), model.replace('"cpu"', '"cpu", "endpoint": "remote"'),
    ]) {
      await writeFile(file, invalid);
      await assert.rejects(engine.run(fixture.root, [], signal, "non-model"), { name: "LocalOnlyPolicyError" });
    }
    await writeFile(file, '{"version":1,"models":{"local/first":{},"local/second":{}}}');
    assert.equal((await engine.run(fixture.root, [], signal, "non-model")).output, "ok");
  } finally {
    await fixture.cleanup();
  }
});

test("configured shell remote environment or wrapper config is refused before executing the packaged binary", async () => {
  const fixture = await createTestFixture();
  try {
    const { binary, sentinel } = await writeSentinelDummy(fixture);

    const shellHome = join(fixture.workDir, "shell-home");
    await mkdir(shellHome, { recursive: true });
    const wrapper = await writeShellWrapper(
      join(fixture.workDir, "remote-env-shell.sh"),
      [
        `export HOME=${shellQuote(shellHome)}`,
        `export ZVEC_GREP_EMBEDDING='qwen/text-embedding-v4'`,
        `export ZVEC_GREP_ENDPOINT='http://127.0.0.1:9/v1/embeddings'`,
        `export ZVEC_GREP_API_KEY='fake-wrapper-secret'`,
        `exec /bin/bash "$@"`,
      ].join("\n"),
    );
    const wrapperEngine = makeEngine(createLocalShell({ shellPath: wrapper }), binary);
    await assert.rejects(
      () => wrapperEngine.run(fixture.root, ["--version"], new AbortController().signal, "non-model"),
      (error: unknown) =>
        error instanceof Error &&
        /local-only|remote embedding|configured shell/i.test(error.message) &&
        !error.message.includes("fake-wrapper-secret"),
    );
    assert.equal(existsSync(sentinel), false);

    const prefixHome = join(fixture.workDir, "prefix-config-home");
    await mkdir(join(prefixHome, ".zvec-grep"), { recursive: true });
    await writeFile(
      join(prefixHome, ".zvec-grep", "config.json"),
      JSON.stringify({
        version: 1,
        defaults: { embedding: "qwen/text-embedding-v4" },
        providers: { qwen: { apiKey: "fake-prefix-config-secret" } },
        models: { "qwen/text-embedding-v4": { endpoint: "http://127.0.0.1:9/v1/embeddings" } },
      }),
    );
    const prefixEngine = makeEngine(
      createLocalShell({
        commandPrefix: `export HOME=${shellQuote(prefixHome)}\nunset ZVEC_GREP_EMBEDDING ZVEC_GREP_ENDPOINT ZVEC_GREP_API_KEY DASHSCOPE_API_KEY QWEN_API_KEY`,
      }),
      binary,
    );
    await assert.rejects(
      () => prefixEngine.run(fixture.root, ["--version"], new AbortController().signal, "non-model"),
      (error: unknown) =>
        error instanceof Error &&
        /local-only|remote embedding|global zvec-grep|configured shell/i.test(error.message) &&
        !error.message.includes("fake-prefix-config-secret"),
    );
    assert.equal(existsSync(sentinel), false);
  } finally {
    await fixture.cleanup();
  }
});

test("host-only remote defaults do not block a clean configured shell", async () => {
  const fixture = await createTestFixture();
  const remoteKeys = [
    "ZVEC_GREP_EMBEDDING",
    "ZVEC_GREP_ENDPOINT",
    "ZVEC_GREP_API_KEY",
    "DASHSCOPE_API_KEY",
    "QWEN_API_KEY",
  ] as const;
  const previous = new Map<string, string | undefined>();
  const previousHome = process.env.HOME;
  try {
    const hostHome = join(fixture.workDir, "host-home");
    await mkdir(join(hostHome, ".zvec-grep"), { recursive: true });
    await writeFile(
      join(hostHome, ".zvec-grep", "config.json"),
      JSON.stringify({
        version: 1,
        defaults: { embedding: "qwen/text-embedding-v4" },
        providers: { qwen: { apiKey: "host-config-secret" } },
        models: { "qwen/text-embedding-v4": { endpoint: "http://127.0.0.1:9/v1/embeddings" } },
      }),
    );
    for (const key of remoteKeys) {
      previous.set(key, process.env[key]);
      if (key === "ZVEC_GREP_EMBEDDING") process.env[key] = "qwen/text-embedding-v4";
      else if (key === "ZVEC_GREP_ENDPOINT") process.env[key] = "http://127.0.0.1:9/v1/embeddings";
      else process.env[key] = "host-only-secret";
    }
    process.env.HOME = hostHome;

    const cleanHome = join(fixture.workDir, "clean-shell-home");
    await mkdir(join(cleanHome, ".zvec-grep"), { recursive: true });
    await writeFile(
      join(cleanHome, ".zvec-grep", "config.json"),
      JSON.stringify({
        version: 1,
        defaults: { embedding: "local/potion-code-16m-v2" },
        models: { "local/potion-code-16m-v2": { device: "cpu" } },
      }),
    );
    const wrapper = await writeShellWrapper(
      join(fixture.workDir, "clean-shell.sh"),
      [
        `unset ZVEC_GREP_EMBEDDING ZVEC_GREP_ENDPOINT ZVEC_GREP_API_KEY DASHSCOPE_API_KEY QWEN_API_KEY`,
        `export HOME=${shellQuote(cleanHome)}`,
        `exec /bin/bash "$@"`,
      ].join("\n"),
    );
    const { binary, sentinel } = await writeSentinelDummy(fixture);
    const engine = makeEngine(
      createLocalShell({ shellPath: wrapper, runtimeEnv: fixture.runtimeEnv }),
      binary,
    );
    const result = await engine.run(fixture.root, ["--version"], new AbortController().signal, "non-model");
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(existsSync(sentinel), true);
  } finally {
    process.env.HOME = previousHome;
    for (const key of remoteKeys) {
      const value = previous.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await fixture.cleanup();
  }
});

test("unavailable configured shell path fails without default or host fallback", async () => {
  const fixture = await createTestFixture();
  try {
    const missing = join(fixture.workDir, "missing-configured-shell");
    const { binary, sentinel } = await writeSentinelDummy(fixture);
    const engine = makeEngine(createLocalShell({ shellPath: missing }), binary);
    await assert.rejects(
      () => engine.run(fixture.root, ["--version"], new AbortController().signal, "non-model"),
      /Custom shell path not found|missing-configured-shell|unavailable/i,
    );
    assert.equal(existsSync(sentinel), false);
  } finally {
    await fixture.cleanup();
  }
});

test("engine streams broad stdout without shell buffering and preserves stderr and exit status", async () => {
  const fixture = await createTestFixture();
  try {
    const writer = await writeExecutable(
      fixture.root,
      "bin/broad-writer.mjs",
      `const line = "zqbounded" + "x".repeat(90) + "\\n";
for (let index = 0; index < 16000; index += 1) {
  if (index === 7) process.stderr.write("diag-mid\\n");
  process.stdout.write(line);
}
process.stderr.write("diag-after\\n");
process.exitCode = 7;`,
    );
    const base = createLocalShell({ runtimeEnv: fixture.runtimeEnv });
    const commands: string[] = [];
    const shell: Shell = {
      async exec(command, cwd, options) {
        commands.push(command);
        return await base.exec(command, cwd, options);
      },
      async execSplit(command, cwd, options) {
        commands.push(command);
        return await base.execSplit!(command, cwd, options);
      },
    };
    const lines: string[] = [];
    const result = await makeEngine(shell, writer).run(
      fixture.root,
      [],
      new AbortController().signal,
      "non-model",
      (line) => lines.push(line),
    );
    assert.equal(result.exitCode, 7);
    assert.equal(result.truncated, true);
    assert.equal(Buffer.byteLength(result.output), 1024 * 1024);
    assert.ok(result.output.startsWith("zqbounded"));
    assert.equal(result.output.includes("diag-mid"), false);
    assert.match(result.stderr, /diag-mid/);
    assert.match(result.stderr, /diag-after/);
    assert.ok(lines.includes("diag-mid"));
    assert.equal(commands.length, 1);
    assert.doesNotMatch(commands[0]!, /out=\$\(/);
  } finally {
    await fixture.cleanup();
  }
});

test("split framing tolerates markers and output across chunks while stderr stays out of evidence", async () => {
  const fixture = await createTestFixture();
  try {
    const binary = await writeExecutable(fixture.root, "bin/unused.mjs", "process.exit(0);");
    const shell = {
      async exec() {
        throw new Error("expected split stream execution");
      },
      async execSplit(command: string, _cwd: string, options: { onStdout: (data: Buffer) => void; onStderr: (data: Buffer) => void; signal?: AbortSignal }) {
        const start = /__PI_ZG_STDOUT_[a-f0-9]+__/.exec(command)?.[0];
        const end = /__PI_ZG_END_[a-f0-9]+__/.exec(command)?.[0];
        if (!start || !end) throw new Error("missing frame markers");
        options.onStderr(Buffer.from("stderr-before\n"));
        options.onStdout(Buffer.from(start.slice(0, 7)));
        options.onStdout(Buffer.from(`${start.slice(7)}hello `));
        options.onStderr(Buffer.from("stderr-middle\n"));
        options.onStdout(Buffer.from(`world\n${end.slice(0, 5)}`));
        options.onStdout(Buffer.from(end.slice(5)));
        options.onStderr(Buffer.from("stderr-after\n"));
        return { exitCode: 0 };
      },
    } as unknown as Shell;
    const lines: string[] = [];
    const result = await makeEngine(shell, binary).run(
      fixture.root,
      [],
      new AbortController().signal,
      "non-model",
      (line) => lines.push(line),
    );
    assert.equal(result.exitCode, 0);
    assert.equal(result.output, "hello world\n");
    assert.equal(result.stderr, "stderr-before\nstderr-middle\nstderr-after\n");
    assert.deepEqual(lines, ["stderr-before", "stderr-middle", "stderr-after"]);
    assert.equal(result.truncated, false);
  } finally {
    await fixture.cleanup();
  }
});

test("pinned real engine exact search bounds broad stdout at 1 MiB and keeps a small control untruncated", async () => {
  const fixture = await createTestFixture();
  try {
    const padding = "x".repeat(60);
    const files = 240;
    await mkdir(join(fixture.root, "src/gen"), { recursive: true });
    await Promise.all(
      Array.from({ length: files }, async (_, fileIndex) => {
        const lines: string[] = [];
        for (let lineIndex = 1; lineIndex <= 60; lineIndex += 1) {
          const id = `${String(fileIndex).padStart(3, "0")}_${String(lineIndex).padStart(2, "0")}`;
          const marker = fileIndex === 0 && lineIndex === 1 ? 'export const small = "zqbenchsmallonly"; ' : "";
          lines.push(`${marker}export const broad${id} = "zqbenchbroad"; // ${padding}`);
        }
        const name = `f${String(fileIndex).padStart(3, "0")}.ts`;
        await writeFile(join(fixture.root, "src/gen", name), `${lines.join("\n")}\n`);
      }),
    );
    const engine = makeEngine(createLocalShell({ runtimeEnv: fixture.runtimeEnv }), resolvePackagedBinary());
    const signal = new AbortController().signal;
    const broad = await engine.run(
      fixture.root,
      ["--rg", "-F", "-e", "zqbenchbroad", "-m", "51", "--mode", "direct", "--color", "never"],
      signal,
      "non-model",
    );
    assert.equal(broad.exitCode, 0, broad.stderr);
    assert.equal(broad.truncated, true);
    assert.equal(Buffer.byteLength(broad.output), 1024 * 1024);
    assert.match(broad.output, /zqbenchbroad/);
    const small = await engine.run(
      fixture.root,
      ["--rg", "-F", "-e", "zqbenchsmallonly", "--mode", "direct", "--color", "never"],
      signal,
      "non-model",
    );
    assert.equal(small.exitCode, 0, small.stderr);
    assert.equal(small.truncated, false);
    assert.match(small.output, /zqbenchsmallonly/);
  } finally {
    await fixture.cleanup();
  }
});

test("actual invocation verifies the authorized physical working directory after the configured shell wrapper", async () => {
  const fixture = await createTestFixture();
  try {
    const other = join(fixture.workDir, "other-checkout");
    await mkdir(join(other, "src"), { recursive: true });
    await writeFixtureFile(fixture.root, "src/keep.ts", "authorized-checkout\n");
    await writeFixtureFile(other, "src/keep.ts", "other-checkout\n");

    const { binary, sentinel } = await writeSentinelDummy(fixture);
    const log = join(fixture.workDir, "shell-invocations.log");
    const wrapper = await writeShellWrapper(
      join(fixture.workDir, "cwd-switch-shell.sh"),
      [
        `printf '%s\\n' "$*" >> ${shellQuote(log)}`,
        `case "$*" in`,
        `  *__PI_ZG_STDOUT_*) cd ${shellQuote(other)} || exit 97 ;;`,
        `esac`,
        `exec /bin/bash "$@"`,
      ].join("\n"),
    );

    const base = createLocalShell({ shellPath: wrapper });
    const routes: [string, Shell][] = [
      ["split", base],
      [
        "legacy",
        {
          async exec(command, cwd, options) {
            return await base.exec(command, cwd, options);
          },
        },
      ],
    ];

    for (const [label, shell] of routes) {
      const signal = new AbortController().signal;
      const probe = await probeShellPolicy(shell, fixture.root, signal, true);
      assert.equal(probe.covered, true, `${label}: probes must still see the authorized directory`);
      assert.equal(probe.policy.kind, "local", `${label}: the policy probe must stay local`);

      await assert.rejects(
        () => makeEngine(shell, binary).run(fixture.root, ["--version"], signal, "non-model"),
        (error: unknown) =>
          error instanceof Error &&
          (error as { code?: unknown }).code === "ZG_WORKING_DIRECTORY" &&
          /working directory/i.test(error.message),
        `${label}: the actual invocation must refuse to run in another directory`,
      );
      assert.equal(existsSync(sentinel), false, `${label}: the pinned binary must never execute`);
      assert.equal(
        existsSync(join(other, ".zvec-grep")),
        false,
        `${label}: nothing may be created in the other checkout`,
      );
    }

    const invocations = (await readFile(log, "utf8")).split(/\r?\n/).filter((line) => line.length > 0);
    assert.equal(
      invocations.filter((line) => line.includes("__PI_ZG_STDOUT_")).length,
      2,
      "exactly one engine invocation per route; no host fallback or retry",
    );
  } finally {
    await fixture.cleanup();
  }
});

test("a set -e configured prefix preserves framing and the real exit code for expected and other failures", async () => {
  const fixture = await createTestFixture();
  try {
    for (const code of [1, 3]) {
      const binary = await writeExecutable(
        fixture.root,
        `bin/exit-${code}.mjs`,
        `process.stdout.write("framed output for ${code}\\n");
process.stderr.write("diag ${code}\\n");
process.exitCode = ${code};`,
      );
      const base = createLocalShell({ commandPrefix: "set -e", runtimeEnv: fixture.runtimeEnv });
      const routes: [string, Shell][] = [
        ["split", base],
        [
          "legacy",
          {
            async exec(command, cwd, options) {
              return await base.exec(command, cwd, options);
            },
          },
        ],
      ];
      for (const [label, shell] of routes) {
        const result = await makeEngine(shell, binary).run(fixture.root, [], new AbortController().signal, "non-model");
        assert.equal(result.exitCode, code, `${label}: the real exit code must survive an errexit prefix`);
        assert.equal(
          result.output,
          `framed output for ${code}\n`,
          `${label}: framed stdout must survive an errexit prefix`,
        );
        assert.match(result.stderr, new RegExp(`diag ${code}`), `${label}: stderr diagnostics must survive`);
        assert.equal(result.truncated, false, `${label}: small output must not be truncated`);
      }
    }
  } finally {
    await fixture.cleanup();
  }
});

test("both routes bound broad output at 1 MiB and keep the real exit status under an errexit prefix", async () => {
  const fixture = await createTestFixture();
  try {
    const writer = await writeExecutable(
      fixture.root,
      "bin/broad-errexit.mjs",
      `const line = "zqlegacy" + "x".repeat(90) + "\\n";
for (let index = 0; index < 16000; index += 1) {
  if (index === 5) process.stderr.write("diag-mid\\n");
  process.stdout.write(line);
}
process.stderr.write("diag-after\\n");
process.exitCode = 7;`,
    );
    const base = createLocalShell({ commandPrefix: "set -e", runtimeEnv: fixture.runtimeEnv });
    const routes: [string, Shell][] = [
      ["split", base],
      [
        "legacy",
        {
          async exec(command, cwd, options) {
            return await base.exec(command, cwd, options);
          },
        },
      ],
    ];
    for (const [label, shell] of routes) {
      const lines: string[] = [];
      const result = await makeEngine(shell, writer).run(
        fixture.root,
        [],
        new AbortController().signal,
        "non-model",
        (line) => lines.push(line),
      );
      assert.equal(result.exitCode, 7, `${label}: the real exit status must survive`);
      assert.equal(result.truncated, true, `${label}: broad output must stay bounded`);
      assert.equal(Buffer.byteLength(result.output), 1024 * 1024, `${label}: capture bound`);
      assert.ok(result.output.startsWith("zqlegacy"), `${label}: framed evidence starts at the engine output`);
      assert.equal(result.output.includes("diag-mid"), false, `${label}: stderr must stay out of evidence`);
      assert.match(result.stderr, /diag-mid/);
      assert.match(result.stderr, /diag-after/);
    }
  } finally {
    await fixture.cleanup();
  }
});

/** A PATH with the tools a configured-shell invocation needs, but without kernel model-cache locking. */
async function binWithoutFlock(base: string): Promise<string> {
  const bin = join(base, "bin-without-flock");
  await mkdir(bin, { recursive: true });
  for (const tool of ["mkdir", "head", "cat", "stat", "sleep"]) {
    const resolved = (process.env.PATH ?? "")
      .split(":")
      .filter((entry) => entry.length > 0)
      .map((entry) => join(entry, tool))
      .find((candidate) => existsSync(candidate));
    if (resolved !== undefined) await symlink(resolved, join(bin, tool));
  }
  await symlink(process.execPath, join(bin, "node"));
  return bin;
}

test("model work refuses to run in a configured shell that cannot take a shared model-cache lock", async () => {
  const fixture = await createTestFixture();
  const previous = {
    DEV_SANDBOX: process.env.DEV_SANDBOX,
    ZVEC_GREP_MODEL_CACHE: process.env.ZVEC_GREP_MODEL_CACHE,
  };
  try {
    const cache = join(fixture.workDir, "configured-cache");
    const marker = join(fixture.workDir, "model-work-ran");
    const binary = await writeExecutable(
      fixture.root,
      "bin/model-work.mjs",
      `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(marker)}, "ran");
process.stdout.write("model-ok");`,
    );
    const bin = await binWithoutFlock(fixture.workDir);
    process.env.DEV_SANDBOX = "0";
    delete process.env.ZVEC_GREP_MODEL_CACHE;
    const engine = makeEngine(
      createLocalShell({
        commandPrefix: `export PATH=${shellQuote(bin)}\nexport ZVEC_GREP_MODEL_CACHE=${shellQuote(cache)}`,
      }),
      binary,
    );
    await assert.rejects(
      () =>
        engine.run(
          fixture.root,
          ["--index", fixture.root, "--mode", "direct", "--color", "never"],
          new AbortController().signal,
          "model",
        ),
      (error: unknown) =>
        error instanceof Error &&
        (error as { code?: unknown }).code === "ZG_MODEL_CACHE_LOCK" &&
        (error as { name?: unknown }).name === "EngineModelCacheLockError" &&
        /flock/i.test(error.message) &&
        !error.message.includes(cache),
      "configured model work must never run unlocked when the consuming shell cannot take the shared lock",
    );
    assert.equal(existsSync(marker), false, "native model work must never start without shared coordination");
    assert.equal(existsSync(cache), false, "no model cache directory may be created when coordination is unavailable");
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await fixture.cleanup();
  }
});

test("model work refuses to run when the shared model-cache lock attempt fails", async () => {
  const fixture = await createTestFixture();
  const previous = {
    DEV_SANDBOX: process.env.DEV_SANDBOX,
    ZVEC_GREP_MODEL_CACHE: process.env.ZVEC_GREP_MODEL_CACHE,
  };
  try {
    const cache = join(fixture.workDir, "configured-cache");
    const marker = join(fixture.workDir, "model-work-ran");
    const binary = await writeExecutable(
      fixture.root,
      "bin/model-work.mjs",
      `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(marker)}, "ran");
process.stdout.write("model-ok");`,
    );
    const failingBin = join(fixture.workDir, "bin-failing-flock");
    await mkdir(failingBin, { recursive: true });
    await writeFile(join(failingBin, "flock"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    await chmod(join(failingBin, "flock"), 0o755);
    process.env.DEV_SANDBOX = "0";
    delete process.env.ZVEC_GREP_MODEL_CACHE;
    const engine = makeEngine(
      createLocalShell({
        commandPrefix: `export PATH=${shellQuote(failingBin)}:$PATH\nexport ZVEC_GREP_MODEL_CACHE=${shellQuote(cache)}`,
      }),
      binary,
    );
    await assert.rejects(
      () =>
        engine.run(
          fixture.root,
          ["--index", fixture.root, "--mode", "direct", "--color", "never"],
          new AbortController().signal,
          "model",
        ),
      (error: unknown) =>
        error instanceof Error &&
        (error as { code?: unknown }).code === "ZG_MODEL_CACHE_LOCK" &&
        (error as { name?: unknown }).name === "EngineModelCacheLockError" &&
        /flock/i.test(error.message) &&
        !error.message.includes(cache),
      "a failing shared lock attempt must never degrade into unlocked model work",
    );
    assert.equal(existsSync(marker), false, "native model work must never start without shared coordination");
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await fixture.cleanup();
  }
});

test("non-model work neither creates nor locks the configured model cache directory", async () => {
  const fixture = await createTestFixture();
  const previous = {
    DEV_SANDBOX: process.env.DEV_SANDBOX,
    ZVEC_GREP_MODEL_CACHE: process.env.ZVEC_GREP_MODEL_CACHE,
  };
  try {
    const cache = join(fixture.workDir, "configured-cache");
    const binary = await writeExecutable(fixture.root, "bin/status.mjs", `process.stdout.write("status-ok");`);
    const bin = await binWithoutFlock(fixture.workDir);
    process.env.DEV_SANDBOX = "0";
    delete process.env.ZVEC_GREP_MODEL_CACHE;
    const engine = makeEngine(
      createLocalShell({
        commandPrefix: `export PATH=${shellQuote(bin)}\nexport ZVEC_GREP_MODEL_CACHE=${shellQuote(cache)}`,
      }),
      binary,
    );
    const result = await engine.run(
      fixture.root,
      ["--status", fixture.root, "--debug", "--check-ready", "--mode", "direct", "--color", "never"],
      new AbortController().signal,
      "non-model",
    );
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(result.output, "status-ok");
    assert.equal(
      existsSync(cache),
      false,
      "exact, status, graph and pure full-text work must not create or lock the configured model cache",
    );
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await fixture.cleanup();
  }
});

test("unconfigured model work keeps running without any model-cache coordination", async () => {
  const fixture = await createTestFixture();
  const previous = {
    DEV_SANDBOX: process.env.DEV_SANDBOX,
    ZVEC_GREP_MODEL_CACHE: process.env.ZVEC_GREP_MODEL_CACHE,
  };
  try {
    const marker = join(fixture.workDir, "model-work-ran");
    const binary = await writeExecutable(
      fixture.root,
      "bin/model-work.mjs",
      `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(marker)}, "ran");
process.stdout.write("model-ok");`,
    );
    process.env.DEV_SANDBOX = "0";
    delete process.env.ZVEC_GREP_MODEL_CACHE;
    const engine = makeEngine(createLocalShell({}), binary);
    const result = await engine.run(
      fixture.root,
      ["--index", fixture.root, "--mode", "direct", "--color", "never"],
      new AbortController().signal,
      "model",
    );
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(result.output, "model-ok");
    assert.equal(existsSync(marker), true, "ordinary unconfigured model work must keep working");
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await fixture.cleanup();
  }
});

test("multi-model local config fast path avoids node helper while preserving duplicate-key and remote enforcement", async () => {
  const fixture = await createTestFixture();
  try {
    const home = join(fixture.workDir, "home");
    const cfgDir = join(home, ".zvec-grep");
    const cfgPath = join(cfgDir, "config.json");
    await mkdir(cfgDir, { recursive: true });
    const shimBin = join(fixture.workDir, "shim-bin");
    await mkdir(shimBin, { recursive: true });
    const nodeInvokedMarker = join(fixture.workDir, "node-shim-invoked");
    await writeFile(
      join(shimBin, "node"),
      `#!/bin/sh\nprintf 'hit\\n' >> ${shellQuote(nodeInvokedMarker)}\nexec ${shellQuote(process.execPath)} "$@"\n`,
      { mode: 0o755 },
    );
    await chmod(join(shimBin, "node"), 0o755);

    const shell = createLocalShell({
      commandPrefix: `export HOME=${shellQuote(home)}\nexport PATH=${shellQuote(shimBin)}:$PATH`,
    });
    const binary = join(fixture.workDir, "ok.sh");
    await writeFile(binary, "#!/bin/sh\nprintf 'ok'\n", { mode: 0o755 });
    await chmod(binary, 0o755);
    const engine = makeEngine(shell, binary);

    // 1. Two local models + empty providers + reversed key order: fast path, ZERO node helper spawns.
    const multiLocal = JSON.stringify({
      models: {
        "local/potion-code-16m-v2": { device: "cpu" },
        "local/bge-small-en-v1.5": {},
      },
      providers: {},
      defaults: { embedding: "local/potion-code-16m-v2" },
      version: 1,
    });
    await writeFile(cfgPath, multiLocal);
    const probe = await probeShellPolicy(shell, fixture.root, new AbortController().signal, true);
    assert.equal(probe.policy.kind, "local");
    assert.equal(probe.covered, true);
    const run = await engine.run(fixture.root, ["--status"], new AbortController().signal, "non-model");
    assert.equal(run.exitCode, 0);
    assert.equal(run.output, "ok");
    assert.equal(existsSync(nodeInvokedMarker), false, "multi-model local config must not spawn node helper");

    // 2. Complex valid local config (unicode escape) in probeShellPolicy: classified on host without node helper.
    await writeFile(cfgPath, '{"version":1,"defaults":{"embedding":"local/\\u0061"},"models":{"local/a":{"device":"cpu"}}}');
    const complexProbe = await probeShellPolicy(shell, fixture.root, new AbortController().signal, true);
    assert.equal(complexProbe.policy.kind, "local");
    assert.equal(existsSync(nodeInvokedMarker), false, "probeShellPolicy fallback must classify bounded configs on host without spawning node");

    // 3. Duplicate model keys and duplicate top-level keys MUST still fail closed as unknown.
    for (const dupJson of [
      '{"version":1,"models":{"local/a":{"device":"cpu"},"local/a":{"device":"cpu"}}}',
      '{"version":1,"defaults":{"embedding":"local/a"},"defaults":{"embedding":"local/b"}}',
      '{"version":1,"version":1}',
    ]) {
      await writeFile(cfgPath, dupJson);
      const dupProbe = await probeShellPolicy(shell, fixture.root, new AbortController().signal, true);
      assert.equal(dupProbe.policy.kind, "unknown", `duplicate key must fail closed: ${dupJson}`);
      await assert.rejects(
        () => engine.run(fixture.root, ["--status"], new AbortController().signal, "non-model"),
        LocalOnlyPolicyError,
        `engine.run must refuse duplicate-key config: ${dupJson}`,
      );
    }

    // 4. Remote entries alongside local models MUST still fail closed as remote.
    for (const remoteJson of [
      '{"version":1,"models":{"local/a":{"device":"cpu"},"openai/text-embedding-3-small":{}}}',
      '{"version":1,"models":{"local/a":{},"local/b":{"endpoint":"https://api.example.invalid"}}}',
      '{"version":1,"providers":{"openai":{"apiKey":"sk-secret"}},"models":{"local/a":{}}}',
    ]) {
      await writeFile(cfgPath, remoteJson);
      const remProbe = await probeShellPolicy(shell, fixture.root, new AbortController().signal, true);
      assert.equal(remProbe.policy.kind, "remote", `remote config must be classified remote: ${remoteJson}`);
      await assert.rejects(
        () => engine.run(fixture.root, ["--status"], new AbortController().signal, "non-model"),
        LocalOnlyPolicyError,
        `engine.run must refuse remote config: ${remoteJson}`,
      );
    }
  } finally {
    await fixture.cleanup();
  }
});


test("makeEngine enables internal warm readiness by default and keeps an explicit opt-out", () => {
  const manager: WarmEngineBinding["manager"] = {
    async run() {
      throw new Error("this binding default test must never dispatch a request");
    },
    async invalidateRoot() {},
    async disable() {},
  };
  const shell = createLocalShell();
  const binary = resolvePackagedBinary();

  // Production wiring (src/tool.ts, src/settings-ui.ts) passes only { warmManager, warmMode }.
  const production = makeEngine(shell, binary, { warmManager: manager, warmMode: true });
  assert.equal(production.warm?.warmMode, true);
  assert.equal(production.warm?.manager, manager);
  assert.equal(
    production.warm?.warmReadiness,
    true,
    "an engine that owns a warm manager must reuse an already-running compatible worker for readiness",
  );

  const explicit = makeEngine(shell, binary, { warmManager: manager, warmMode: true, warmReadiness: true });
  assert.equal(explicit.warm?.warmReadiness, true);

  const optedOut = makeEngine(shell, binary, { warmManager: manager, warmMode: true, warmReadiness: false });
  assert.equal(optedOut.warm?.warmReadiness, false, "an explicit opt-out must keep readiness direct");

  const warmDisabled = makeEngine(shell, binary, { warmManager: manager, warmMode: false });
  assert.equal(warmDisabled.warm?.warmMode, false, "warmMode false must stay a warm-disabled binding");

  const noManager = makeEngine(shell, binary, { warmMode: true });
  assert.equal(noManager.warm, undefined, "without a warm manager there is no warm binding and no warm readiness");
});

test("the trust coverage probe proves the physical working directory and the install acceptance negative control matches it", async () => {
  const fixture = await createTestFixture();
  try {
    const base = createLocalShell();
    const captured: string[] = [];
    const recording: Shell = {
      ...(base.runtimeEnv !== undefined ? { runtimeEnv: base.runtimeEnv } : {}),
      ...(base.shellPath !== undefined ? { shellPath: base.shellPath } : {}),
      ...(base.commandPrefix !== undefined ? { commandPrefix: base.commandPrefix } : {}),
      async exec(command, cwd, options) {
        captured.push(command);
        return await base.exec(command, cwd, options);
      },
    };
    const probe = await probeShellPolicy(recording, fixture.root, new AbortController().signal, true);
    assert.equal(probe.covered, true, "the coverage probe must confirm the authorized physical working directory");
    assert.equal(captured.length, 1, "the coverage probe must be one configured-shell invocation");
    const coverageCommand = captured[0] ?? "";
    assert.match(coverageCommand, /cd -P \./, "the coverage probe must verify the physical working directory in the shell");
    assert.match(coverageCommand, /__PI_ZG_PWD__=/, "the coverage probe must print its coverage marker in the shell");

    // The clean-install negative control in test/install.acceptance.ts asserts that this probe really ran
    // through the configured shell. Acceptance itself installs a package and is therefore not executed
    // here; this static check keeps that assertion matching the probe text this build actually sends.
    const acceptanceSource = readFileSync(new URL("./install.acceptance.ts", import.meta.url), "utf8");
    const assertionPattern =
      /assert\.match\(\s*commands\s*,\s*(\/(?:[^/\\\n]|\\.)+\/[a-z]*)\s*,\s*"([^"]*trust coverage probe[^"]*)"\s*\)/g;
    const assertions = [...acceptanceSource.matchAll(assertionPattern)].map((match) => ({
      literal: match[1] ?? "",
      message: match[2] ?? "",
    }));
    assert.ok(assertions.length > 0, "the install acceptance negative control must still assert the trust coverage probe");
    for (const assertion of assertions) {
      const lastSlash = assertion.literal.lastIndexOf("/");
      const source = assertion.literal.slice(1, lastSlash);
      const flags = assertion.literal.slice(lastSlash + 1);
      assert.ok(
        new RegExp(source, flags).test(coverageCommand),
        `install acceptance assertion /${source}/${flags} (${assertion.message}) must match the probe command this build sends`,
      );
    }
  } finally {
    await fixture.cleanup();
  }
});

test("direct model work refuses a configured model cache path that traverses to a parent", async () => {
  const fixture = await createTestFixture();
  const previous = {
    DEV_SANDBOX: process.env.DEV_SANDBOX,
    ZVEC_GREP_MODEL_CACHE: process.env.ZVEC_GREP_MODEL_CACHE,
  };
  try {
    const traversal = `${fixture.workDir}/a/../b`;
    const marker = join(fixture.workDir, "model-work-ran");
    const binary = await writeExecutable(
      fixture.root,
      "bin/model-work.mjs",
      `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(marker)}, "ran");
process.stdout.write("model-ok");`,
    );
    process.env.DEV_SANDBOX = "0";
    delete process.env.ZVEC_GREP_MODEL_CACHE;
    const engine = makeEngine(
      createLocalShell({ commandPrefix: `export ZVEC_GREP_MODEL_CACHE=${shellQuote(traversal)}` }),
      binary,
    );
    await assert.rejects(
      () =>
        engine.run(
          fixture.root,
          ["--index", fixture.root, "--mode", "direct", "--color", "never"],
          new AbortController().signal,
          "model",
        ),
      (error: unknown) =>
        error instanceof Error &&
        (error as { code?: unknown }).code === "ZG_MODEL_CACHE_LOCK" &&
        (error as { name?: unknown }).name === "EngineModelCacheLockError" &&
        !error.message.includes(traversal),
      "a configured model cache path with a parent traversal must fail closed before any native work",
    );
    assert.equal(existsSync(marker), false, "native model work must never start for a traversal cache path");
    assert.equal(
      existsSync(join(fixture.workDir, "b")),
      false,
      "no model cache directory may be created for a traversal cache path",
    );
    assert.equal(existsSync(join(fixture.workDir, "a")), false, "no traversal component may be materialized on disk");
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await fixture.cleanup();
  }
});
