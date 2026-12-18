<!-- English template; Korean: pull_request_template.ko.md -->
## Before any workaround, bypass or authentication change

Before security or authentication design, review, edits, configuration or deployment, read the [program and board access rules](https://github.com/callin2/farm_studio_system/blob/2305856cee1b275c03f0c9ed477f93f20b24336a/docs/design/PROGRAM-AUTH-TO-BE.ko.md) and the provider's actual contract and implementation. Stop and report missing or conflicting guidance. Keep farmers' source independent of board connections and keys. Possessing a file grants no control.

**Every workaround or bypass, even outside authentication**, is subject to section 3 of the linked rules. Explain where the normal path is blocked, the proper fix, and the scope, risks and removal conditions of the proposed workaround. **Do not implement, apply or run it without explicit prior permission from the user personally.** General instructions and delegated demos do not count. Existing prohibitions and authentication requirements still apply.

Before **any** authentication change, use the linked form to explain effects on source, permissions, wiring and operation for reset/disconnection, failed board replacement, multiple greenhouses and use before purchase. Obtain **explicit prior permission from the user (owner) personally**. Include development exceptions, recovery, keys, signatures and connection or storage work affecting access or trust, such as changing lookup by cabinet ID and public key. Without permission or outside its scope, only read-only investigation and proposals are allowed. General instructions, demos and automatic deployment do not count.

Link to the four impacts and prior permission (no secrets), or explain why out of scope:

Workaround or bypass explanation and record of prior user permission, or N/A:

## Problem and resulting behavior

Issue / contract IDs and required document paths:
Exact base SHA / candidate SHA / source and fixture paths:
Allowed scope and prerequisites:

## Independent oracle and verification

Expected outcomes and their authoritative source (not generated from this implementation):
Before / after commands, exit codes, results, and exact artifact/report identities:
Boundary / failure cases, and the result of deliberately weakening the protection:
Regression checks and remaining limitations (host / Device / physical):

## Review changed evidence separately

- [ ] I reviewed any removal or weakening of a protection rule separately from expected-value edits.
- [ ] I reviewed oracle changes, lost assertions, deleted/skipped/todo tests, and runner-list changes.
- [ ] I reviewed changes to requirement status, testIds, locator digest, and pendingReason.
- [ ] I explained the risk that the implementation and its tests share the same misunderstanding; native/WASM agreement is only portability evidence.
- [ ] Any legitimate specification change cites authoritative evidence and a separate meaning review.
- [ ] Relevant bilingual docs/changelog and the required repository gates remain intact.

Reference: [bounded contribution package](../docs/AI-CONTRIBUTION-PACKAGE.md).
