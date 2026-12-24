import { lstat, mkdir, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

// Disposable fixture seeder: writes the shape a pinned zg 0.3.1 model cache artifact has, including the
// completion marker whose recorded metadata must match the files on disk. Used by stand-in invocations that
// populate a configured cache during the invocation (first use), never by production code.
const FINGERPRINT = "7db565dd4d3a5969b4c61568";
const REVISION = "e9d2a44ca6a05ac6685f3b23709ea57eb7352d5b";

const destination = process.argv[2];
if (!destination) throw new Error("missing destination");

const artifact = join(destination, "model2vec", "minishlab--potion-code-16M-v2", REVISION);
const files: Record<string, string> = {
  "model.safetensors": "weights-12345",
  "tokenizer/tokenizer.json": "{}",
};
await mkdir(artifact, { recursive: true });
for (const [relativePath, content] of Object.entries(files)) {
  const target = join(artifact, relativePath);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, content);
}
const stamps: Record<string, { size: number; mtimeMs: number; ctimeMs: number }> = {};
for (const relativePath of Object.keys(files)) {
  const info = await lstat(join(artifact, relativePath));
  stamps[basename(relativePath)] = { size: info.size, mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs };
}
await writeFile(
  join(artifact, `.zvec-grep-artifacts-${FINGERPRINT}.complete`),
  JSON.stringify({ version: 1, fingerprint: FINGERPRINT, files: stamps }),
);
