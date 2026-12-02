# Midas HD96

Control the Midas Heritage HD96-24 console from Bitfocus Companion over the network.

> **Experimental.** Midas has not published the HD96 control protocol. This module was built from the console's own network traffic and tested on an HD96-24 with firmware 2.4.x. Test your buttons before using them in a show. This module is not made or endorsed by Midas / Music Tribe.

## Compatibility

- **Tested on:** Midas Heritage **HD96-24** with firmware **2.4.x**.
- **Not tested yet:** HD96-Air and firmware older than 2.4. The same firmware package covers these consoles, so the module is expected to work, but some items (selected channel, scene info, meters) may differ. If something doesn't work on your console, please open an issue with your model and firmware version.

## Setup

1. Connect the console's rear-panel **Ethernet** port to the same network as the Companion computer. The console IP is in **Setup → Network Configuration**.
2. In Companion, add a connection using this module and set **HD96 IP address**. Leave **Port** at `9990`.
3. The connection turns green once the console accepts the connection. Names, fader levels and mutes are then read from the console and kept in sync.

## Actions

- **Mute** — Input Channel (1-144), Submix (1-96), Matrix (1-24), Master (1-3: Left, Right, Mono) or VCA (1-24): Mute / Unmute / Toggle
- **Fader: Set Level** — in dB (`-100` is the bottom of the fader, `-inf`; the top is `+10`)
- **Fader: Adjust Level** — relative, in dB, for rotary encoders. Going up from `-inf` starts at -60 dB
- **Mute Group** (1-12): Mute / Unmute / Toggle
- **Advanced: Set Parameter by Key** / **Watch Parameter by Key** — send or read any console parameter by its internal key (for testing)

## Feedbacks

- Muted (any strip type)
- Mute Group: Active
- Fader: Level compared to a value (≥, ≤ or =)
- Selected on the Console — on when that input channel, submix (bus), matrix, master or VCA is selected with its SELECT key
- Meter: Signal Above Level — input channel, threshold in dB (e.g. -30 for "has signal")
- Meter: VU Bar on the Button — draws a bar on the right edge of the button: green, yellow from -10 dB, red from 0 dB
- Console: Connected

## Meters

Input channel meters are read from the console (TCP 5555). They are **pre-fader and pre-mute**, calibrated in **dB** with a 1 kHz tone (0.25 dB resolution, from -42.5 dB = no signal up to +21.25 dB). Bus meters are not available yet. Turn **Meters** off in the connection config if you don't need them: they use about 1 MB/s of network traffic.

## Variables

For each strip, where `<type>` is `input`, `submix`, `matrix`, `master` or `vca`:

| Variable | Description |
| --- | --- |
| `<type>_<n>_name` | Name, as shown on the console |
| `<type>_<n>_fader` | Fader level in dB (`-inf` at the bottom) |
| `<type>_<n>_mute` | `on` / `off` |
| `input_<n>_meter_db` | Input meter in dB, a plain number (-42.5 = no signal). Works in gauges and expressions |
| `input_<n>_meter` | Input meter as 0-100 % of the meter range |
| `mutegroup_<n>_name` / `mutegroup_<n>_mute` | Mute group name and state |
| `connection` | `connected` / `disconnected` |
| `selected_type` / `selected_number` / `selected_name` | Channel selected on the console (SELECT key). Type is `input`, `submix`, `matrix`, `master` or `vca` (anything else shows as `type N`) |
| `scene_name` / `scene_id` | Current scene. The id changes on every recall, so a trigger on it fires on each scene change |
| `show_name` / `playlist_name` | Current show and scene playlist |

Use these in Companion **Triggers** ("on variable change") to react to the console, e.g. run actions when a channel is selected or a scene is recalled.

## Presets

Mute buttons for the first 48 strips of each type and all 12 mute groups. They show the strip name and fader level, turn red when muted and, for inputs, show a VU bar. There is also a connection status button.

## Not yet supported

This module does not recall scenes; it only reads the current scene (see the variables). The HD96 does recall scenes from **MIDI** (5-pin MIDI In, Scenes → Events → Global MIDI). You can use that with the **Generic MIDI** module in the meantime.
