# Release notes

## 0.4.35

- **Hosted delivery view:** Added a read-only **Hosted delivery** section under
  **Library** backed by Foundation `observe` for repositories, software
  products, individual builds, and paginated releases, with strict read-query
  validation.
- **Typed task verification:** Added accept and rework decision controls in
  task verification, sending typed verification payloads with required rework
  feedback while preserving stale-revision and authorization checks.

## 0.4.34

Open **Account → Diagnostics & maintenance → Version history** to see how
Foundation changed between versions. The web and Linux apps now load 50
entries at a time so long release histories stay manageable.

- Type a version prefix to find a release and compare any two versions.
- Choose **Overview** for major milestones or **Upgrade impact** for
  versions with migration guidance.
- During a server outage, the viewer can show a saved page for the same
  connected identity or recent history bundled with the installed CLI.
  The viewer identifies the source of the results.

Version history requires Foundation `agent-cli` 0.3.99 or later. Update the
Foundation server to 0.3.99 or later for full archive access. Reading history
does not start an upgrade.
