import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { storageConformance } from "../../../testing/conformance/src/storage.js";
import { files } from "../src/index.js";

storageConformance("files", async () => files({ dir: await mkdtemp(join(tmpdir(), "om-files-")) }));
storageConformance("files with git", async () =>
  files({ dir: await mkdtemp(join(tmpdir(), "om-git-")), git: true }),
);
