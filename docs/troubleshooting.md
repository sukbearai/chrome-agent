# Resolve connection failures

## Port or profile already in use

The host does not adopt a running Chrome or existing Serve handler. Choose spare ports with `--cdp-port` and `--tailnet-port`. Use a separate kit profile if another host uses the default profile.

Do not kill a process merely because it owns the desired port. Check its purpose first.

## Chrome rejects the Host header

An HTTP 500 containing `Host header is specified and is not an IP address or localhost` means the discovery or WebSocket request used the tailnet hostname as its Host header. Use the shared discovery helper and set `Host: localhost` for the WebSocket connection as well.

## Discovery works, but WebSocket fails

Do not connect to the `localhost` address returned by discovery from the remote machine. The helper replaces the authority with the remote endpoint and keeps the current browser path. Chrome restarts invalidate previous browser paths.

## The host restarted or the process was force-killed

This section covers the foreground `cdp-kit host`, which does not install an autostart service; see the next section for `mac-host`. Restart the host manually after inspecting any leftover resources. A force kill or power failure cannot run cleanup.

Inspect the configured handlers:

```bash
tailscale serve status --json
```

After confirming that a handler is the abandoned kit route, remove only its port. For a kit that used `9223`:

```bash
tailscale serve --tcp=9223 off
```

Preserve unrelated handlers. Never use `tailscale serve reset` as kit cleanup. Both platforms keep the profile lock beside the profile at `<profile>.cdp-kit-lock`. The port lock lives at `~/Library/Application Support/chrome-agent/locks/serve-<port>.lock` on macOS and `%LOCALAPPDATA%\chrome-agent\locks\serve-<port>.lock` on Windows. Each lock contains an `owner.json` file with the host process PID and start timestamp.

Inspect both locks and verify the corresponding host and Chrome processes are no longer running before manually removing stale locks. A PID alone does not prove identity, because operating systems reuse PIDs. Do not delete the browser profile to clear a lock, and do not remove Chrome's own locks while Chrome is running.

## mac-host services after a restart

`mac-host` installs LaunchAgents with `RunAtLoad`, so its Chrome and noVNC start when the user logs in. They do not start before login: after a reboot, log in on the Mac once. Logs are in `~/Library/Logs/agent-machome/`. Run `mac-host doctor` to see which check fails.

To remove the services cleanly, use the tool rather than deleting files or resetting Serve:

```bash
node packages/mac-host/bin/mac-host.mjs unexpose chrome
node packages/mac-host/bin/mac-host.mjs uninstall chrome
node packages/mac-host/bin/mac-host.mjs unexpose novnc
node packages/mac-host/bin/mac-host.mjs uninstall novnc
```

`unexpose` removes only a Serve route that exactly matches what `mac-host` created, and `uninstall` removes only its own `ai.agent-machome.*` LaunchAgents.

## The remote screen locks again after a VNC unlock

This is expected. When the last VNC client disconnects, `ScreensharingAgent` calls `SACLockScreenImmediate` and locks the screen at once. Sleep settings, `caffeinate` and the screen-lock delay do not change this, so do not adjust them to work around it.

- To keep the desktop unlocked while you need it, keep one VNC connection open: leave noVNC open in a browser, or hold a `vncdo` connection to `127.0.0.1::5900` on the Mac itself. Closing it relocks the screen, which is the safer default.
- A resident `caffeinate` is not needed; on power the Mac does not sleep by default. Use `caffeinate -u -t 5` to wake the display, or a temporary `caffeinate -d -u` during a long unattended desktop session.
- Keep the VNC or login password in a `0600` file on the Mac and use it only over local `127.0.0.1::5900`. Do not copy it to the cloud computer.
- CDP usually keeps working while the screen is locked. Unlock only when a task needs the desktop or another GUI application.

## Peers that relay through DERP time out while direct peers work

A self-hosted DERP relay can leave the Mac with a half-open TCP connection: the socket still looks established, but nothing gets through and Tailscale does not notice. Peers that reach the Mac only through DERP (for example a cloud agent behind NAT) then fail, while peers with a direct UDP path keep working.

Symptoms:

- `tailscale status` shows the peer online and the Mac reports `Running` with no health warnings, yet `tailscale ping <peer>` times out and connections to port `22` or the CDP port hang.
- A peer with a direct path (`tailscale ping` reports `via <ip>:<port>`) still answers.
- Tailscale logs show disco pings from the failing peer arriving over DERP every few seconds, but no WireGuard handshake with it ever completes. The Mac receives the probes; its replies never leave.

Confirm it by looking at the DERP socket itself. Find the relay's address with `tailscale netcheck` (or your DERP map), then sample the connection twice, a few seconds apart:

```bash
# macOS: Send-Q is the third column; addresses use a dot before the port
netstat -an -p tcp | grep '<derp-ip>.<derp-port>'
# Linux
ss -tni dst <derp-ip>
```

It is a stuck connection when the send queue stays near full (around 128 KiB) and neither the queue nor the byte counters move between samples. A reachable relay in `tailscale netcheck` (normal latency) together with a frozen socket points at a connection silently dropped somewhere on the path, not at a down server.

Rule out, before changing anything:

- Tailscale itself is not wedged: `tailscale status` shows `Running` with no health warnings.
- The relay is reachable: `tailscale netcheck` reports a latency for its region.
- A local proxy in TUN mode (for example Shadowrocket on `utun*` with `198.18.0.0/15`) is not in the path. Check that the DERP connection's local address is on the physical interface (`en0`), not a `utun` address. In the observed case the proxy was on but Tailscale's DERP and UDP traffic bypassed it.

Fix by dropping and re-establishing only the DERP connections:

```bash
tailscale debug break-derp-conns
```

Tailscale opens a new DERP connection within seconds and the old one closes. This does not restart the client and leaves Serve routes, Funnel settings and Chrome untouched. Do not reach for `tailscale serve reset` or a client restart for this. Then verify:

```bash
tailscale ping <peer>            # DERP-only peers answer "via DERP(<region>)"
tailscale serve status           # the CDP route is still there
```

Finally test port `22` and the CDP port from the remote environment itself; a test from the Mac only proves the Mac's side.

Two lasting risks:

- With a single DERP region in the tailnet, one stuck or failed relay cuts off every peer without a direct path. `tailscale debug derp <region>` warns about this. Consider a second region, or keep Tailscale's default regions alongside the self-hosted one, if your policy allows it.
- The root cause of the silent drop was not found. If the same symptoms return, run `tailscale debug break-derp-conns` first, after the netstat check above.

`mac-host doctor` does not detect this: telling a stuck socket from a quiet one needs sampling over several seconds, which does not fit a one-shot check.

## The remote environment cannot connect

Check that Tailscale is online, the host computer is awake, the host command is running, and grants or ACLs allow the caller to reach the selected TCP port. This kit does not change those permissions.

A local tailnet test does not prove another device's policy permits access. Run `probe` from the actual remote environment. If its administrator prohibits remote browser control, use an approved environment.
