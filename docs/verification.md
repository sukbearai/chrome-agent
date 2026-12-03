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

## Real Windows session, 2026-11-30

Windows 11 ran Node.js 24.22.1, Chrome 158.0.8127.88 and Tailscale 1.104.7. The client ran on the same PC through its tailnet endpoint. In the commands below, `$endpoint` represents that endpoint and `$testUrl` represents the public example page.

```powershell
tailscale serve status --json
node bin/cdp-kit.mjs host --cdp-port 9334 --tailnet-port 9333 --profile "$env:TEMP\cdp-kit-win-acc\profile"
node bin/cdp-kit.mjs probe $endpoint
node examples/playwright.mjs --endpoint $endpoint --url $testUrl
```

1. `Get-NetTCPConnection` found one IPv4 loopback listener on 9334. Its PID matched the Chrome PID in `ready`, and its parent was the host. Serve gained one TCP rule on 9333.
2. `probe` returned `Chrome/158.0.8127.88` and protocol `1.3`. Playwright printed `Example Domain`. A second probe succeeded after Playwright disconnected.
3. Ctrl+C in a PowerShell terminal stopped the host with exit code 0, observed through an independent process handle. Closing the dedicated Chrome window in a separate run also stopped the host with exit code 0. After each exit, `tailscale serve status --json` matched the initial `{}`, both ports had zero listeners, no Chrome process referenced the profile, and both lock directories were gone.
4. A headless Chrome run using the same host lifecycle exercised the forced shutdown path. After the window-close request and grace period, the host invoked `taskkill.exe /PID <owned-pid> /T /F` and confirmed the profile was idle. The same cleanup checks passed.
5. With a test listener already on 9334, the host exited with code 1 and reported `Local CDP port 9334 is already occupied`. The listener kept its PID and returned `still-owned` on a new connection. Serve stayed at its initial configuration.

`npm test -w @agent-machome/cdp-kit` passed 24 tests with zero failures or skips on Windows.

## Windows profile locking and shutdown, 2026-12-01

The Windows 11 host and client used Node.js 24.22.1, Chrome 158.0.8127.88 and Tailscale 1.104.7 on the same PC. `$profile` was a new temporary directory path containing spaces. `$endpoint` was the host's tailnet endpoint. Serve initially returned `{}`.

```powershell
tailscale serve status --json
tailscale serve --bg --tcp=9339 tcp://127.0.0.1:9338
node bin/cdp-kit.mjs host --cdp-port 9334 --tailnet-port 9333 --profile "$profile"
node bin/cdp-kit.mjs probe $endpoint
node examples/playwright.mjs --endpoint $endpoint --url https://example.com
node bin/cdp-kit.mjs probe $endpoint
```

- The CDP listener was bound only to IPv4 loopback. Its PID matched the reported Chrome child. On the first run and the interactive run, both probes returned `Chrome/158.0.8127.88` and protocol `1.3`. Playwright printed `Example Domain` each time.
- Three normal shutdowns took 1,065.5, 998.8 and 1,084.2 ms from sending the console `CTRL_C_EVENT` until the Node process handle signaled exit. All three exited with code 0. Closing the dedicated Chrome window in another run also stopped the host with code 0.
- A short-lived PowerShell launcher started `ping.exe -n 120 127.0.0.1` in a hidden window. With the launcher gone and ping still running, a Ctrl+C key in the foreground terminal stopped Node with code 0 in 1,035.4 ms. The observer received one control event. The Chrome root had exited, no Chrome process referenced the profile, and both locks were gone while ping was still alive. The test then stopped its ping by handle.
- A manually started Chrome using the profile without a debugging port stayed alive when `host` refused to start. The test URL received zero requests. With a test listener on 9334, `host` refused the occupied port and the listener returned `still-owned` on a new connection.
- All 577 Serve samples matched the expected configuration, including the unrelated 9339 rule. The test checked that rule again before running `tailscale serve --tcp=9339 off`. Final Serve status was `{}`, the four test ports had no listeners, no Chrome process referenced the profile and both locks were gone.

On Windows, `npm test -w @agent-machome/cdp-kit` passed all 41 tests with zero failures or skips. The tests included a reused Chrome PID, an unreadable browser command line and a failed final inventory. When two browser PIDs continued to use the profile, the host retained the lock and reported both PIDs. Real subprocess tests covered profile arguments with trailing separators, native command diagnostics, the Node fallback and forced shutdown of a test-owned process tree.
