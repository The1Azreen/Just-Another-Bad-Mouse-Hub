# Just Another Bad Mouse Hub

A small local web app for configuring a Redragon M913 Impact Elite (2.4 GHz receiver `25a7:fa07` or USB cable `25a7:fa08`) without Redragon's own software.

- Battery percentage, refreshed every minute
- 5 DPI levels (100–16000), which levels are enabled, and each level's indicator colour
- Remapping all 16 buttons: mouse clicks, back and forward, rapid fire, triple click, media keys (play/pause, next, previous, stop, volume, mute), browser back, forward, refresh, home, stop and favorites, app launchers (email, calculator, This PC, search), DPI up/down/cycle, profile switch, keyboard keys, macros, or disabled
- A macro editor: key taps and mouse clicks, recording from the keyboard and mouse, reordering steps, delays, and repeat modes (once, a number of times, while held, until another key)
- Polling rate and lighting (experimental)
- Backup and restore of the mouse's settings to a JSON file
- A diagnostics panel with a raw packet log

## Run it

Double-click **`run.bat`**. It starts a small server on `http://127.0.0.1:8913` that only this computer can reach, then opens the app in Chrome or Edge. The app needs WebHID, which Firefox doesn't have.

The first time, click **Connect mouse** and pick **2.4G Wireless Receiver**. After that it reconnects on its own.

Requires Python 3. No packages to install.

## How it works

The browser talks to the mouse directly over WebHID, using the vendor HID interface and 17-byte feature report `0x08`. `server.py` only serves the files in `web/`.

| File | Purpose |
| --- | --- |
| `web/protocol.js` | Packet format, checksum, memory map, DPI/button/key tables |
| `web/hid.js` | WebHID transport: one request at a time, each waiting for the mouse's reply |
| `web/app.js` | UI, staged edits, apply-and-verify, backup and restore |

Changes are staged in the UI first. **Apply to mouse** writes only the sections you changed, then reads them back from the mouse to check they were saved.

## Caveats

Redragon doesn't publish this protocol. It comes from the community reverse-engineering in [dokutan/mouse_m908](https://github.com/dokutan/mouse_m908), which lists the M913 as partially supported.

- DPI, buttons and battery follow that work closely. Lighting, polling rate and key combinations with modifiers are informed guesses, and the UI marks them experimental.
- Changes are saved to the active onboard profile only.
- Macros store up to 70 steps, with delays in milliseconds (minimum 3). The format for mouse clicks and repeat modes comes from [Qehbr/m913-ctl](https://github.com/Qehbr/m913-ctl). Mouse movement and scrolling inside macros aren't supported.
- Saving can freeze the cursor for a moment, so don't apply changes mid-game.
- Take a backup before experimenting.
