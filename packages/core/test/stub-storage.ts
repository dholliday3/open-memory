import type { Storage } from "../src/index.js";

const unused = async (): Promise<never> => {
  throw new Error("not used in this test");
};

export function stubStorage(): Storage {
  return {
    get: unused,
    list: unused,
    create: unused,
    update: unused,
    delete: unused,
    versions: unused,
    createProposal: unused,
    getProposal: unused,
    listProposals: unused,
    updateProposal: unused,
    appendLog: unused,
    readLog: unused,
    getOperation: unused,
    putOperation: unused,
  };
}
