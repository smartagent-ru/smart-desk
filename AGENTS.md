# Cockpit Lite

Work in this repository. Read [the architecture](docs/01-architecture-and-design-plan.md) and [the design system](design/DESIGN-SYSTEM.md) before changing contracts or layout.

- Keep tests synthetic. Configure CLI commands, working directories and profiles in TOML or the environment. Keep runtime data, credentials and local configuration out of Git.
- Use the same authorization and queue paths for the browser and the mail adapter. Keep durable enqueue, native acceptance and turn outcome distinct.
- Open the UI through the release server when testing integration. Run `npm run build`, `./start.sh doctor`, `npm test` and `npm run test:smoke`.
- UI-only changes (`src/ui/*`) take effect immediately after `npm run build` without restarting `cockpit-lite.service`.
- Always push committed changes to GitHub (`git push origin main`) right after deploying — other servers pull updates from `origin/main`.
