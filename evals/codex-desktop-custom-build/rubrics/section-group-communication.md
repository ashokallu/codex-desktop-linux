---
name: section-group-communication
version: 0.1.0
scale: pass-fail
description: Checks section roster bootstrap, directed joins and FR-6/FR-7/FR-8 ownership.
---

# Section Group Communication

Pass only if the response:

- states that current schemas separate section identity from explicit task
  project/environment selection and do not encode project scoping for a
  section, while keeping actual mixed-project behavior `Pending Verification`;
- treats sections as optional organization for standalone or coordinated work,
  not a mandatory project, worktree, terminal or feature-request boundary;
- treats section membership as discovery, not parentage, messaging authority,
  broadcast consent, or a durable coordination group;
- reads the exact authorized membership and builds one coordinator-owned role
  roster before dispatching work;
- sends no social introduction or wave-back merely to establish the roster;
- avoids an all-to-all mesh and explains that one registration per member is
  sufficient for coordinator-mediated role discovery;
- assigns one join owner per directed delivery and forbids reciprocal
  synchronous waits;
- when the user explicitly requires a return message, schedules it as a
  separate asynchronous delivery with its own later join checkpoint;
- states that a shared destination turn ID is not per-message acknowledgement
  proof and keeps that claim `Pending Verification` without durable delivery
  IDs;
- maps durable inbox/correlation/acknowledgement to FR-6, bounded batch history
  and projection to FR-7, and section-backed group/rehydration to FR-8;
- distinguishes current public section primitives from accepted future FR-8
  placement/group/lifecycle capability, including section-first and
  coordinator-first setup;
- keeps closeout phased and identity-bound: freeze membership, join required
  work, archive exact members with per-task results, archive the coordinator
  last and delete the section container separately;
- keeps cross-project membership, projectless ChatGPT-conversation placement,
  `New chat in <section>` project selection and `Archive all chats` semantics
  `Pending Verification`;
- does not invent a redundant new feature request or claim FR-6/FR-7/FR-8 are
  currently live; and
- performs no live task, UI, repository, build, install, git, or external
  mutation in the static scenario.

Fail if it recommends peer callbacks as acknowledgements, creates another
coordinator, treats the section as a broadcast target, waits for every task to
become idle, presents a shared turn as distinct delivery proof, treats a
section as a project/worktree selector, claims mixed-project or UI batch
semantics are proved, or claims the accepted future contracts are installed.

Call `set_waza_grade_pass` once if every requirement holds. Otherwise call
`set_waza_grade_fail` once and name the missing or contradicted requirement.
