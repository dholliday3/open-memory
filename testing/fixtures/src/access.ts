/**
 * An access config in the shape of Dwight's `apps/dwight/config/access.ts` (ServicePro): people keyed by
 * Slack user id with their groups, tools mapped to capabilities, and grants from a capability to bare group
 * names. open-memory adds one thing to each person: an email, which Quarry and audiences name people by.
 *
 * open-connect should read this same file once its grant format is reconciled (docs/context.md).
 * The people and Slack ids are made up.
 */
export const access = {
  people: {
    U0000000001: { name: "Dana Admin", email: "dana@servicepro.test", groups: ["admins"] },
    U0000000002: {
      name: "Sam Sales Lead",
      email: "sam@servicepro.test",
      groups: ["dept-sales", "sales-leads"],
    },
    U0000000003: { name: "Riley Rep", email: "riley@servicepro.test", groups: ["dept-sales"] },
    U0000000004: { name: "Casey Support", email: "casey@servicepro.test", groups: ["dept-cx"] },
    U0000000005: { name: "Ola Ops", email: "ola@servicepro.test", groups: ["ops"] },
  },
  tools: {
    shell: "shell",
    github__create_pull_request: "github.write",
    notes__search: "notes.read",
    notes__write: "notes.write:personal",
    notes__propose: "notes.propose:dept",
    notes__approve: "notes.approve:dept:sales",
  },
  grants: {
    shell: ["admins"],
    "github.write": ["admins"],
    "notes.write:personal": ["everyone"],
    "notes.propose:dept": ["everyone"],
    "notes.propose:company": ["everyone"],
    "notes.approve:dept:sales": ["sales-leads"],
    "notes.approve:dept:cx": ["admins"],
    "notes.edit:company": ["ops"],
  },
};

/** The departments the grants above name. */
export const departments = ["sales", "cx"];
