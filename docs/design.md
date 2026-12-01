# Design

> 本文记录 `cdp-kit` 的设计。其他包的设计和边界写在各自的 README 里。

The kit has two owners. The Mac host process owns one Chrome child and one Tailscale Serve TCP handler. The remote client owns a temporary CDP connection and any tabs it creates.

The host stays in the foreground. A normal exit or Ctrl+C removes its matching handler and terminates its own Chrome child. This avoids a detached daemon, persisted PID adoption, and automatic takeover of existing browsers. Profile locking prevents two kit hosts from sharing browser state. Existing listeners and Serve handlers are conflicts, even when their destination appears compatible.

The transport module owns discovery, authority rewriting, the Host header, timeouts, and the read-only version probe. Examples use that module so another agent does not need to rediscover Chrome's host validation behavior.

Four independent design sketches compared Python standard-library tooling with Node tooling. The selected base uses Node.js and the `ws` library. This keeps the CLI and Playwright example in one language and avoids implementing WebSocket frames by hand. The foreground ownership model reduces the proposed background lifecycle to resources held by one live process. The sketches' shared constraints remain: isolated profiles, loopback binding, exact route cleanup, no unrelated browser termination, and no global Serve reset.

The configured design lanes used the same model. There was no cross-provider judge. The implementation is checked separately against live Chrome and Tailscale, as recorded in `verification.md`.
