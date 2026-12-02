// HD96 parameter map, taken from the keys the console exposes (see lib/hd96.js).
// Numbers in Companion are 1-based; the console's points are 0-based.
//
// Confirmed on a real HD96-24 (fw 2.4.x): input fader write/read, input mute
// read, names read. Mute writes for inputs use the exact message Mixing
// Station sends. The other strip types follow the same pattern but are not
// yet confirmed by a test on the console.

const STRIPS = {
  input:  { label: 'Input Channel', pt: 'enVirtualMicInputs',  count: 144, mute: 'enUserMuteSwitch', fader: 'enFaderLevel' },
  submix: { label: 'Submix (Bus)',  pt: 'enVirtualSubMixes',   count: 96,  mute: 'enFaderMute',      fader: 'enFaderLevel' },
  matrix: { label: 'Matrix',        pt: 'enVirtualMainOuts',   count: 24,  mute: 'enFaderMute',      fader: 'enFaderLevel' }, // the console calls matrices "MainOuts" internally
  master: { label: 'Master',        pt: 'enVirtualMasters',    count: 3,   mute: 'enFaderMute',      fader: 'enFaderLevel' },
  vca:    { label: 'VCA',           pt: 'enVirtualVCAGroups',  count: 24,  mute: 'enVCAMute',        fader: 'enVCAFaderLevel' }
};

const MUTE_GROUPS = { pt: 'enVirtualMuteGroups', count: 12, mute: 'enMuteGroupMute' };

// Faders are in dB; -100 is the bottom of the fader (−∞), +10 the top.
const FADER_MIN = -100;
const FADER_MAX = 10;

function point(pt, n) {
  return `${pt}/${n - 1}`;
}

const keys = {
  mute: (s, n) => `msg:enPPCSwitchMessage;pt:${point(STRIPS[s].pt, n)};param:${STRIPS[s].mute};`,
  fader: (s, n) => `msg:enPPCFaderMessage;pt:${point(STRIPS[s].pt, n)};param:${STRIPS[s].fader};`,
  name: (s, n) => `msg:SharedParameter;pt:${point(STRIPS[s].pt, n)};param:Name;`,
  muteGroup: (n) => `msg:enPPCSwitchMessage;pt:${point(MUTE_GROUPS.pt, n)};param:${MUTE_GROUPS.mute};`,
  muteGroupName: (n) => `msg:SharedParameter;pt:${point(MUTE_GROUPS.pt, n)};param:Name;`
};

// Every key the module subscribes to, with what it means — used to route
// incoming updates to variables and feedbacks.
function allKeys() {
  const out = [];
  for (const [s, def] of Object.entries(STRIPS)) {
    for (let n = 1; n <= def.count; n++) {
      out.push({ key: keys.mute(s, n), strip: s, n, kind: 'mute' });
      out.push({ key: keys.fader(s, n), strip: s, n, kind: 'fader' });
      out.push({ key: keys.name(s, n), strip: s, n, kind: 'name' });
    }
  }
  for (let n = 1; n <= MUTE_GROUPS.count; n++) {
    out.push({ key: keys.muteGroup(n), strip: 'mutegroup', n, kind: 'mute' });
    out.push({ key: keys.muteGroupName(n), strip: 'mutegroup', n, kind: 'name' });
  }
  return out;
}

// Meter frame (TCP 5555): "FULL" + one byte (0-255) per meter point, 40148
// bytes. Each input channel has a 129-byte block right after the header;
// byte 0 of the block is the channel meter. Confirmed with a 1 kHz tone on
// input 32 (block at 4 + 31 × 129), and the live inputs 11-14 and 16 light up
// their own blocks. Pre-fader and pre-mute.
//
// Scale, calibrated with that tone: 0 dB → 170, −20 dB → 90, so
// dB = (byte − 170) / 4 (0.25 dB per step; 0 = −42.5 dB or less, 255 = +21.25 dB).
//
// Bus meters live in other parts of the frame and are not mapped yet.
const METERS = {
  frameSize: 40148,
  input: { offset: 4, stride: 129, count: 144 }
};
const METER_DB_REF = 170;   // byte value at 0 dB
const METER_DB_STEP = 4;    // bytes per dB
const METER_DB_FLOOR = (0 - METER_DB_REF) / METER_DB_STEP; // −42.5 dB: byte 0, no signal

function meterDbToByte(db) {
  return Math.max(0, Math.min(255, db * METER_DB_STEP + METER_DB_REF));
}

function meterByteToDb(byte) {
  return (byte - METER_DB_REF) / METER_DB_STEP;
}

// Console state found in the firmware (mkt-squig 2.4.x strings) and confirmed
// on the console: the selected channel follows the SELECT keys on the surface
// (inputs 5 then 20 read back as path type 1, index 4 then 19).
const STATE_KEYS = {
  selected: 'msg:LocalTransient;pt:selectedChannel/0;param:channelTouch;',
  sceneId: 'msg:SharedTransient;pt:Automation/0;param:CurrentScene;',
  sceneName: 'msg:SharedTransient;pt:Automation/0;param:CurrentSceneName;',
  showName: 'msg:SharedTransient;pt:Automation/0;param:CurrentShowName;',
  playlistName: 'msg:SharedTransient;pt:Automation/0;param:CurrentPlaylistName;'
};

// Path types of the selected channel: 1 = input, 2 = submix (bus), 3 = master,
// 4 = matrix, 11 = VCA —
// each confirmed with SELECT on the console. Any
// other type is reported as "type <n>" until it is mapped.
const PATH_TYPES = { 1: 'input', 2: 'submix', 3: 'master', 4: 'matrix', 11: 'vca' };

module.exports = { STRIPS, MUTE_GROUPS, FADER_MIN, FADER_MAX, METERS, METER_DB_FLOOR, meterByteToDb, meterDbToByte, STATE_KEYS, PATH_TYPES, keys, allKeys };
