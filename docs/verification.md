# Verification record

> 本记录主要覆盖 `cdp-kit`；末尾另有一节记录操作者在真实 Mac 上对屏幕共享行为的实测结论。

This record distinguishes local test evidence from a remote Agent's acceptance run. No credentials, personal hostnames, browser identifiers, or browser profiles are included.

## Real Mac session, 2026-11-29

Environment: macOS arm64, Node.js 22.22.0, Chrome 159.0.8154.33, an authenticated Tailscale CLI. The checks used the complete MagicDNS hostname through Tailscale Serve from the same Mac. A different machine's ACL or hosted bot restrictions were not exercised.

The following checks passed:

1. `probe` connected to the pre-existing isolated CDP endpoint and received `Browser.getVersion`.
2. `host --cdp-port 9324 --tailnet-port 9323 --profile <new-temporary-profile> --url <test-application>` launched a separate Chrome, verified its loopback listener, and reported a ready tailnet endpoint.
3. The Playwright example opened the test application and returned its expected page title.
4. A Playwright client opened its own page, set a small button fixture, clicked the button, and asserted its changed text. It closed only that page and disconnected.
5. A fresh `probe` succeeded after the example and after the button test. The browser remained alive across client disconnects.
6. Ctrl+C stopped the host with exit code 0. The test CDP listener and test Serve handler disappeared. The pre-existing platform and CDP Serve handlers remained, and the original CDP endpoint still passed `probe`.

These checks establish host startup, real CDP control, Playwright disconnect behavior, and normal cleanup. They do not establish the test application's business acceptance, unattended recovery after power loss, or compatibility with every Chrome and Tailscale version.

## Automated tests

Local `npm test` passed 15 tests with no failures or skips on 2026-11-29. The suite exercises the shared discovery/client code against real local HTTP and WebSocket fixtures, and host lifecycle behavior against controlled subprocess and Tailscale adapters. It covers conflicting listeners and routes, partial Serve failure, route drift, profile locks, an unconfirmed Chrome exit, invalid configuration, and cancellation during preflight. The cancellation regression test failed before the fix and passed after cancellation checks were added immediately before Chrome launch and Serve publication.

Run `npm ci` and `npm test` to reproduce. GitHub Actions is configured to run the suite on Linux and macOS with Node.js 22. A configured workflow is not evidence of a completed remote run; inspect its actual result.

## Remote handoff check

From the actual Grok Bot, Muse, or other authorized remote environment, run `probe` against the supplied endpoint, then run the Playwright example against an authorized test URL. Confirm the observed title, permitted interaction, and screenshot. This last boundary remains the caller's acceptance step until that environment has been tested.

## Screen Sharing relock behavior, operator-reported, 2026-12-01

The operator tested VNC unlock on a real Mac with Screen Sharing and noVNC. This section records their findings; it was not reproduced by the automated tests.

- After an unlock over VNC, disconnecting the last VNC client made `ScreensharingAgent` call `SACLockScreenImmediate`, which locked the screen immediately. `caffeinate` and the screen-lock delay had no effect on this.
- Keeping one VNC connection open (noVNC in a browser, or a local `vncdo` connection to `127.0.0.1::5900`) kept the desktop unlocked.
- On power the Mac did not sleep with default settings, so a resident `caffeinate` was not needed.

From these findings the operator recommends `caffeinate -u -t 5` to wake the display on demand, a temporary `caffeinate -d -u` only for long unattended desktop sessions, and unlocking only when a task needs the desktop, since CDP usually keeps working while the screen is locked.

No password, hostname or screenshot from that test is stored here.
