# companion-module-midas-hd96

Bitfocus Companion module for the **Midas Heritage HD96-24** console. See [HELP.md](./companion/HELP.md) for setup, actions, feedbacks and variables.

> This module is not made or endorsed by Midas / Music Tribe. Midas has not published a control protocol for the HD96; the module was built by observing the console's own network traffic, for interoperability.

**Tested on:** HD96-24 with firmware 2.4.x. HD96-Air and older firmware are not tested yet.

## What it does

- Mute, fader (absolute and relative, in dB) and mute groups for input channels, submixes, matrices, masters and VCAs
- Names, fader levels and mute states read back from the console
- Input meters, calibrated in dB
- Channel selected on the console (SELECT key), current scene, show and playlist — for Companion triggers

## Protocol notes

- TCP **9990**: ZeroMQ (ZMTP 3.0, NULL mechanism) ROUTER on the console; the module connects as a DEALER. Each message is one protobuf frame. Parameters are addressed by text keys such as `msg:enPPCFaderMessage;pt:enVirtualMicInputs/0;param:enFaderLevel;` (points are 0-based). Clients subscribe to keys and receive the current value and every change.
- TCP **5555**: ZeroMQ PUB with ~25 meter frames per second ("FULL" + one byte per meter point).

Details are in [lib/hd96.js](./lib/hd96.js) and [lib/protocol.js](./lib/protocol.js).

## Development

```
yarn install
yarn test      # offline tests, including bytes captured from a real console
yarn package   # builds the .tgz to import in Companion
```
