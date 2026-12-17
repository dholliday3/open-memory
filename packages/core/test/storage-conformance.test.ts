import { storageConformance } from "../../../testing/conformance/src/storage.js";
import { memoryStorage } from "../src/index.js";

storageConformance("memory", () => memoryStorage());
