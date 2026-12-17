import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * Public datasets, pinned by source and checksum. They are downloaded into a cache folder on first use
 * and never committed. A dataset without a checksum here (one we couldn't download to check) only loads
 * with `allowUnpinned`, and the run records the checksum it saw.
 */
export interface DatasetSpec {
  name: string;
  file: string;
  url: string;
  /** What the report names as the version. */
  version: string;
  sha256?: string;
  license: string;
}

export const DATASETS = {
  locomo: {
    name: "locomo",
    file: "locomo10.json",
    url: "https://raw.githubusercontent.com/snap-research/locomo/3eb6f2c585f5e1699204e3c3bdf7adc5c28cb376/data/locomo10.json",
    version: "snap-research/locomo@3eb6f2c (locomo10.json)",
    sha256: "79fa87e90f04081343b8c8debecb80a9a6842b76a7aa537dc9fdf651ea698ff4",
    license: "none stated in the repository",
  },
  "longmemeval-s": {
    name: "longmemeval-s",
    file: "longmemeval_s_cleaned.json",
    url: "https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned/resolve/main/longmemeval_s_cleaned.json",
    version: "xiaowu0162/longmemeval-cleaned (longmemeval_s_cleaned.json, 2025-09 cleanup)",
    license: "MIT (LongMemEval repository)",
  },
} as const satisfies Record<string, DatasetSpec>;

export type DatasetName = keyof typeof DATASETS;

export interface LoadedDataset {
  spec: DatasetSpec;
  path: string;
  sha256: string;
  /** The checksum matched a pinned one. False: loaded with `allowUnpinned`. */
  pinned: boolean;
  text: string;
}

export interface LoadOptions {
  /** Where downloads are kept. */
  cacheDir: string;
  /** Read this file instead of the cache or a download. Its checksum is still checked where pinned. */
  file?: string;
  /** Accept a dataset with no pinned checksum. */
  allowUnpinned?: boolean;
  fetch?: typeof fetch;
}

export class DatasetError extends Error {}

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

export async function loadDataset(spec: DatasetSpec, options: LoadOptions): Promise<LoadedDataset> {
  const path = options.file ?? join(options.cacheDir, spec.file);
  let bytes: Uint8Array | undefined;
  try {
    bytes = await readFile(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    if (options.file) throw new DatasetError(`No file at ${options.file}.`);
  }
  if (!bytes) {
    const res = await (options.fetch ?? fetch)(spec.url);
    if (!res.ok)
      throw new DatasetError(
        `Couldn't download ${spec.name} from ${spec.url} (HTTP ${res.status}). Download it yourself and pass --data <file>.`,
      );
    bytes = new Uint8Array(await res.arrayBuffer());
    const seen = sha256(bytes);
    if (spec.sha256 && seen !== spec.sha256)
      throw new DatasetError(
        `${spec.name}: the download's checksum is ${seen}, not the pinned ${spec.sha256}.`,
      );
    await mkdir(options.cacheDir, { recursive: true });
    await writeFile(`${path}.part`, bytes);
    await rename(`${path}.part`, path);
  }
  const seen = sha256(bytes);
  if (spec.sha256) {
    if (seen !== spec.sha256)
      throw new DatasetError(`${spec.name}: ${path} has checksum ${seen}, not the pinned ${spec.sha256}.`);
  } else if (!options.allowUnpinned) {
    throw new DatasetError(
      `${spec.name} has no pinned checksum yet. ${path} has checksum ${seen}; check it, then rerun with --allow-unpinned (the report records the checksum).`,
    );
  }
  return {
    spec,
    path,
    sha256: seen,
    pinned: spec.sha256 !== undefined,
    text: new TextDecoder().decode(bytes),
  };
}
