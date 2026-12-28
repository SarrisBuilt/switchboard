# Knowledge Layer Manifest

One line per playbook in `knowledge/`. Section 8 of `fleet/constitution.md` maps task signals to these files, so agents load the right one before they produce anything.

| File | Scope |
|---|---|
| `knowledge/model-tiers.md` | Stage-based model and effort policy: what each stage is for, relays and twins, mechanical tiers, verification ladder, escalation. |

## Your own playbooks

This brain holds no domain playbooks on purpose. Keep yours (industry standards, house style, project facts) in a separate private repository or folder, and add a row with its absolute path to section 8 of your copy of `fleet/constitution.md`. Nothing private then ends up in a shared or public copy of this repository.
