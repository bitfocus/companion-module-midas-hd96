const { InstanceBase, InstanceStatus, runEntrypoint, combineRgb } = require('@companion-module/base');
const { HD96Client, HD96Meters } = require('./lib/hd96');
const { STRIPS, MUTE_GROUPS, FADER_MIN, FADER_MAX, METERS, METER_DB_FLOOR, meterByteToDb, meterDbToByte, STATE_KEYS, PATH_TYPES, keys, allKeys } = require('./lib/protocol');

// Midas has not published the HD96 protocol. It was worked out from the
// console's own traffic: ZeroMQ on TCP 9990 carrying protobuf messages with
// text keys (details in lib/hd96.js).

class HD96Instance extends InstanceBase {

  constructor(internal) {
    super(internal);
    this.values = new Map();    // key → last value from the console
    this.routes = new Map();    // key → { strip, n, kind }
    for (const r of allKeys()) this.routes.set(r.key, r);
    for (const [kind, key] of Object.entries(STATE_KEYS)) this.routes.set(key, { strip: 'state', n: 0, kind });
    this.selected = null;       // { strip, n, pathType } of the channel selected on the console
    this.watchKeys = new Set(); // keys added with "Advanced: Watch Parameter"
    this.pendingVars = {};
    this.pendingFeedbacks = new Set();
    this.meterFrame = null;     // last meter frame from TCP 5555
    this.meterVars = {};        // last meter % sent per variable
    this.barCache = new Map();  // drawn meter bars, by size and level
    this.ticks = 0;
  }

  // ─── Lifecycle ───────────────────────────────────────────────────────────
  async init(config) {
    this.config = config;
    this.initActions();
    this.initFeedbacks();
    this.initVariables();
    this.initPresets();
    this.connect();
  }

  async destroy() {
    this.disconnect();
  }

  async configUpdated(config) {
    this.config = config;
    this.disconnect();
    this.values.clear();
    this.connect();
  }

  getConfigFields() {
    return [
      {
        type: 'static-text',
        id: 'info',
        width: 12,
        label: 'Experimental',
        value: 'Midas has not published the HD96 protocol; this module was built from the console\'s own network traffic. Test it before using it in a show.'
      },
      {
        type: 'textinput',
        id: 'host',
        label: 'HD96 IP address',
        default: '192.168.1.100',
        width: 8,
        tooltip: 'Setup → Network Configuration on the console (Ethernet port on the rear panel)'
      },
      {
        type: 'number',
        id: 'port',
        label: 'Port',
        default: 9990,
        width: 4,
        min: 1,
        max: 65535
      },
      {
        type: 'checkbox',
        id: 'meters',
        label: 'Meters (VU) — reads TCP 5555, about 1 MB/s of network traffic',
        default: true,
        width: 12
      },
      {
        type: 'checkbox',
        id: 'logTraffic',
        label: 'Log every value received and sent (debug)',
        default: false,
        width: 12
      }
    ];
  }

  // ─── Connection ──────────────────────────────────────────────────────────
  connect() {
    const host = String(this.config.host || '').trim();
    if (!host) {
      this.updateStatus(InstanceStatus.BadConfig, 'Set the console IP');
      return;
    }
    this.updateStatus(InstanceStatus.Connecting, `Connecting to ${host}...`);
    const client = new HD96Client({ host, port: Number(this.config.port) || 9990, identity: 'Companion' });
    this.client = client;
    for (const key of this.routes.keys()) client.subscriptions.add(key);
    for (const key of this.watchKeys) client.subscriptions.add(key);

    client.on('connected', () => {
      this.log('info', `Connected to the HD96 at ${host}`);
      this.updateStatus(InstanceStatus.Ok);
      this.setVariableValues({ connection: 'connected' });
      this.checkFeedbacks('connected');
    });
    client.on('disconnected', () => {
      this.log('warn', 'Disconnected from the HD96');
      this.markDisconnected('Connection lost (retrying)');
    });
    client.on('error', (err) => {
      if (!client.connected) this.markDisconnected(err.message);
      this.log('debug', `HD96: ${err.message}`);
    });
    client.on('debug', (msg) => this.log('debug', msg));
    client.on('update', (u) => this.onUpdate(u));

    this.flushTimer = setInterval(() => this.flush(), 100);
    this.retry(client);
    if (this.config.meters !== false) this.connectMeters(host);
  }

  connectMeters(host) {
    const meters = new HD96Meters({ host });
    this.meters = meters;
    meters.on('connected', () => this.log('info', 'Meters connected'));
    meters.on('disconnected', () => {
      this.meterFrame = null;
      this.meterDirty = true;
      this.log('debug', 'Meters disconnected');
    });
    meters.on('error', (err) => this.log('debug', `Meters: ${err.message}`));
    meters.on('frame', (frame) => {
      if (frame.length !== METERS.frameSize) return; // unknown layout (other firmware?)
      this.meterFrame = frame;
      this.meterDirty = true;
    });
    const retry = () => {
      if (this.meters !== meters) return;
      if (!meters.sock) meters.connect();
      this.meterRetryTimer = setTimeout(retry, 5000);
    };
    retry();
  }

  // Connects now and keeps reconnecting every 5 s while this client is current
  retry(client) {
    if (this.client !== client) return;
    if (!client.sock) client.connect();
    this.reconnectTimer = setTimeout(() => this.retry(client), 5000);
  }

  markDisconnected(message) {
    this.updateStatus(InstanceStatus.ConnectionFailure, message);
    this.setVariableValues({ connection: 'disconnected' });
    this.checkFeedbacks('connected');
  }

  disconnect() {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.meterRetryTimer) clearTimeout(this.meterRetryTimer);
    if (this.flushTimer) clearInterval(this.flushTimer);
    this.reconnectTimer = this.meterRetryTimer = this.flushTimer = null;
    if (this.meters) {
      const m = this.meters;
      this.meters = null;
      m.removeAllListeners();
      m.on('error', () => {});
      m.close();
    }
    this.meterFrame = null;
    if (this.client) {
      const c = this.client;
      this.client = null;
      c.removeAllListeners();
      c.on('error', () => {});
      c.close();
    }
  }

  // ─── Incoming values ─────────────────────────────────────────────────────
  onUpdate({ key, value }) {
    if (value === undefined) return;
    this.values.set(key, value);
    if (this.config.logTraffic) this.log('debug', `RX ${key} = ${JSON.stringify(value)}`);
    if (this.watchKeys.has(key)) this.log('info', `${key} = ${JSON.stringify(value)}`);
    const r = this.routes.get(key);
    if (!r) return;
    if (r.strip === 'state') { this.onStateUpdate(r.kind, value); return; }
    const prefix = `${r.strip}_${r.n}`;
    if (r.kind === 'name') {
      this.pendingVars[`${prefix}_name`] = String(value);
      if (this.selected && this.selected.strip === r.strip && this.selected.n === r.n) this.pendingVars.selected_name = String(value);
    }
    if (r.kind === 'mute') {
      this.pendingVars[`${prefix}_mute`] = value ? 'on' : 'off';
      this.pendingFeedbacks.add(r.strip === 'mutegroup' ? 'mutegroup_muted' : 'strip_muted');
    }
    if (r.kind === 'fader') {
      this.pendingVars[`${prefix}_fader`] = HD96Instance.fmtDb(value);
      this.pendingFeedbacks.add('fader_level');
    }
  }

  onStateUpdate(kind, value) {
    if (kind === 'selected') {
      if (!value || typeof value !== 'object') return;
      const strip = PATH_TYPES[value.pathType] || null;
      const n = value.index + 1;
      this.selected = { strip, n, pathType: value.pathType };
      const name = strip ? this.values.get(keys.name(strip, n)) : undefined;
      Object.assign(this.pendingVars, {
        selected_type: strip || `type ${value.pathType}`,
        selected_number: n,
        selected_name: name !== undefined ? String(name) : ''
      });
      this.pendingFeedbacks.add('selected');
      if (this.config.logTraffic || !strip) this.log(strip ? 'debug' : 'info', `Selected on the console: path type ${value.pathType}, index ${value.index}`);
      return;
    }
    const vars = { sceneId: 'scene_id', sceneName: 'scene_name', showName: 'show_name', playlistName: 'playlist_name' };
    if (vars[kind]) this.pendingVars[vars[kind]] = String(value);
  }

  // Fader moves arrive in bursts; batch them so Companion is not flooded
  flush() {
    if (Object.keys(this.pendingVars).length) {
      this.setVariableValues(this.pendingVars);
      this.pendingVars = {};
    }
    if (this.pendingFeedbacks.size) {
      this.checkFeedbacks(...this.pendingFeedbacks);
      this.pendingFeedbacks.clear();
    }
    // Meters: feedbacks at 10 Hz, variables at 5 Hz (only the ones that changed)
    this.ticks++;
    if (this.meterDirty) {
      this.meterDirty = false;
      this.checkFeedbacks('meter_bar', 'meter_level');
    }
    if (this.ticks % 2 === 0 && this.config.meters !== false) this.updateMeterVariables();
  }

  // Raw meter byte (0-255); undefined without meter data
  meterByte(strip, n) {
    const m = METERS[strip];
    if (!this.meterFrame || !m || !(n >= 1 && n <= m.count)) return undefined;
    return this.meterFrame[m.offset + (n - 1) * m.stride];
  }

  meterPercent(strip, n) {
    const b = this.meterByte(strip, n);
    return b === undefined ? undefined : Math.round((b / 255) * 100);
  }

  meterDb(strip, n) {
    const b = this.meterByte(strip, n);
    return b === undefined ? undefined : meterByteToDb(b);
  }

  // Plain numbers, so they work in gauges and expressions
  updateMeterVariables() {
    const changed = {};
    for (let n = 1; n <= METERS.input.count; n++) {
      const b = this.meterByte('input', n) ?? 0;
      const pct = Math.round((b / 255) * 100);
      const db = meterByteToDb(b);
      if (this.meterVars[`input_${n}_meter`] !== pct) changed[`input_${n}_meter`] = this.meterVars[`input_${n}_meter`] = pct;
      if (this.meterVars[`input_${n}_meter_db`] !== db) changed[`input_${n}_meter_db`] = this.meterVars[`input_${n}_meter_db`] = db;
    }
    if (Object.keys(changed).length) this.setVariableValues(changed);
  }

  // Vertical meter bar (RGBA) for the right edge of a button. Colours follow
  // the calibrated scale: yellow from −10 dB, red from 0 dB.
  drawBar(width, height, percent) {
    const lit = Math.round((height * Math.max(0, Math.min(100, percent))) / 100);
    const cacheKey = `${width}x${height}:${lit}`;
    let buf = this.barCache.get(cacheKey);
    if (buf) return buf;
    buf = Buffer.alloc(width * height * 4);
    const yellowAt = (meterDbToByte(-10) / 255) * height;
    const redAt = (meterDbToByte(0) / 255) * height;
    for (let y = 0; y < height; y++) {
      const fromBottom = height - y;
      let rgb = [45, 45, 45];
      if (fromBottom <= lit) rgb = fromBottom >= redAt ? [230, 30, 30] : fromBottom >= yellowAt ? [240, 200, 0] : [0, 200, 60];
      for (let x = 0; x < width; x++) {
        const i = (y * width + x) * 4;
        buf[i] = rgb[0]; buf[i + 1] = rgb[1]; buf[i + 2] = rgb[2]; buf[i + 3] = 255;
      }
    }
    if (this.barCache.size > 2000) this.barCache.clear();
    this.barCache.set(cacheKey, buf);
    return buf;
  }

  static fmtDb(v) {
    if (typeof v !== 'number') return '';
    if (v <= FADER_MIN) return '-inf';
    return `${v > 0 ? '+' : ''}${v.toFixed(1)}`;
  }

  // ─── Sending ─────────────────────────────────────────────────────────────
  send(key, value) {
    if (!this.client || !this.client.connected) {
      this.log('warn', 'Not connected to the HD96 — command not sent');
      return;
    }
    this.client.set(key, value);
    if (this.config.logTraffic) this.log('debug', `TX ${key} = ${JSON.stringify(value)}`);
  }

  setMute(key, state) {
    const on = state === 'toggle' ? !this.values.get(key) : state === 'on';
    this.send(key, { bool: on });
  }

  static clampDb(v) {
    return Math.min(FADER_MAX, Math.max(FADER_MIN, Number(v)));
  }

  // ─── Actions ─────────────────────────────────────────────────────────────
  static stripOptions() {
    return [
      {
        type: 'dropdown', id: 'strip', label: 'Type', default: 'input',
        choices: Object.entries(STRIPS).map(([id, s]) => ({ id, label: `${s.label} (1-${s.count})` }))
      },
      { type: 'number', id: 'n', label: 'Number', default: 1, min: 1, max: 144 }
    ];
  }

  static meterOptions() {
    return [
      {
        type: 'dropdown', id: 'strip', label: 'Type', default: 'input',
        choices: [{ id: 'input', label: 'Input Channel (1-144)' }]
      },
      { type: 'number', id: 'n', label: 'Number', default: 1, min: 1, max: 144 }
    ];
  }

  static stateOption() {
    return {
      type: 'dropdown', id: 'state', label: 'State', default: 'toggle',
      choices: [{ id: 'on', label: 'Mute' }, { id: 'off', label: 'Unmute' }, { id: 'toggle', label: 'Toggle' }]
    };
  }

  validStrip(options) {
    const s = STRIPS[options.strip];
    const n = Number(options.n);
    if (!s || !(n >= 1 && n <= s.count)) {
      this.log('warn', `${s ? s.label : options.strip} ${n} does not exist (1-${s ? s.count : '?'})`);
      return false;
    }
    return true;
  }

  initActions() {
    this.setActionDefinitions({
      strip_mute: {
        name: 'Mute',
        options: [...HD96Instance.stripOptions(), HD96Instance.stateOption()],
        callback: async (action) => {
          if (!this.validStrip(action.options)) return;
          this.setMute(keys.mute(action.options.strip, action.options.n), action.options.state);
        }
      },

      strip_fader: {
        name: 'Fader: Set Level (dB)',
        options: [
          ...HD96Instance.stripOptions(),
          { type: 'number', id: 'db', label: 'Level in dB (-100 = -inf, max +10)', default: 0, min: FADER_MIN, max: FADER_MAX, step: 0.1 }
        ],
        callback: async (action) => {
          if (!this.validStrip(action.options)) return;
          this.send(keys.fader(action.options.strip, action.options.n), { float: HD96Instance.clampDb(action.options.db) });
        }
      },

      strip_fader_adjust: {
        name: 'Fader: Adjust Level (relative dB — for encoders)',
        options: [
          ...HD96Instance.stripOptions(),
          { type: 'number', id: 'delta', label: 'Adjustment in dB (negative to lower)', default: 1, min: -110, max: 110, step: 0.1 }
        ],
        callback: async (action) => {
          if (!this.validStrip(action.options)) return;
          const key = keys.fader(action.options.strip, action.options.n);
          const current = this.values.get(key);
          if (typeof current !== 'number') { this.log('warn', 'Fader level not received from the console yet'); return; }
          // From the bottom (-inf), going up starts at -60 dB instead of crawling up from -100
          const base = current <= FADER_MIN && action.options.delta > 0 ? -60 : current;
          const next = HD96Instance.clampDb(base + Number(action.options.delta));
          this.values.set(key, next); // fast encoder turns build on each other
          this.send(key, { float: next });
        }
      },

      mutegroup_mute: {
        name: 'Mute Group',
        options: [
          { type: 'number', id: 'n', label: `Mute group (1-${MUTE_GROUPS.count})`, default: 1, min: 1, max: MUTE_GROUPS.count },
          HD96Instance.stateOption()
        ],
        callback: async (action) => {
          const n = Number(action.options.n);
          if (!(n >= 1 && n <= MUTE_GROUPS.count)) return;
          this.setMute(keys.muteGroup(n), action.options.state);
        }
      },

      raw_set: {
        name: 'Advanced: Set Parameter by Key',
        options: [
          {
            type: 'textinput', id: 'key', label: 'Key', useVariables: true,
            default: 'msg:enPPCSwitchMessage;pt:enVirtualMicInputs/0;param:enUserMuteSwitch;',
            tooltip: 'msg:<type>;pt:<point>/<0-based index>;param:<param>;'
          },
          {
            type: 'dropdown', id: 'type', label: 'Value type', default: 'bool',
            choices: [{ id: 'bool', label: 'On/Off (switch)' }, { id: 'float', label: 'Number (fader, rotary)' }, { id: 'int', label: 'Integer' }, { id: 'string', label: 'Text' }]
          },
          { type: 'textinput', id: 'value', label: 'Value (on/off/1/0, a number, or text)', default: '1', useVariables: true }
        ],
        callback: async (action, context) => {
          const key = (await context.parseVariablesInString(action.options.key)).trim();
          const raw = (await context.parseVariablesInString(action.options.value)).trim();
          const t = action.options.type;
          let value;
          if (t === 'bool') value = { bool: /^(1|on|true|yes)$/i.test(raw) };
          else if (t === 'string') value = { string: raw };
          else {
            const num = Number(raw);
            if (Number.isNaN(num)) { this.log('error', `Not a number: "${raw}"`); return; }
            value = t === 'float' ? { float: num } : { int: num };
          }
          this.send(key, value);
        }
      },

      raw_watch: {
        name: 'Advanced: Watch Parameter by Key (logs its value)',
        options: [{ type: 'textinput', id: 'key', label: 'Key', default: 'msg:SharedParameter;pt:enVirtualMicInputs/0;param:Name;' }],
        callback: async (action) => {
          const key = String(action.options.key).trim();
          if (this.values.has(key)) this.log('info', `${key} = ${JSON.stringify(this.values.get(key))}`);
          this.watchKeys.add(key);
          if (this.client) this.client.subscribe(key);
        }
      }
    });
  }

  // ─── Feedbacks ───────────────────────────────────────────────────────────
  initFeedbacks() {
    const muteRed = { bgcolor: combineRgb(200, 0, 0), color: combineRgb(255, 255, 255) };
    this.setFeedbackDefinitions({
      strip_muted: {
        name: 'Muted',
        type: 'boolean',
        defaultStyle: muteRed,
        options: HD96Instance.stripOptions(),
        callback: (fb) => (STRIPS[fb.options.strip] ? !!this.values.get(keys.mute(fb.options.strip, fb.options.n)) : false)
      },
      mutegroup_muted: {
        name: 'Mute Group: Active',
        type: 'boolean',
        defaultStyle: muteRed,
        options: [{ type: 'number', id: 'n', label: `Mute group (1-${MUTE_GROUPS.count})`, default: 1, min: 1, max: MUTE_GROUPS.count }],
        callback: (fb) => !!this.values.get(keys.muteGroup(fb.options.n))
      },
      fader_level: {
        name: 'Fader: Level Compared to a Value',
        type: 'boolean',
        defaultStyle: { bgcolor: combineRgb(0, 123, 255), color: combineRgb(255, 255, 255) },
        options: [
          ...HD96Instance.stripOptions(),
          {
            type: 'dropdown', id: 'op', label: 'Comparison', default: 'ge',
            choices: [{ id: 'ge', label: '≥' }, { id: 'le', label: '≤' }, { id: 'eq', label: '= (±0.5 dB)' }]
          },
          { type: 'number', id: 'db', label: 'dB', default: 0, min: FADER_MIN, max: FADER_MAX, step: 0.1 }
        ],
        callback: (fb) => {
          if (!STRIPS[fb.options.strip]) return false;
          const v = this.values.get(keys.fader(fb.options.strip, fb.options.n));
          if (typeof v !== 'number') return false;
          if (fb.options.op === 'le') return v <= fb.options.db;
          if (fb.options.op === 'eq') return Math.abs(v - fb.options.db) <= 0.5;
          return v >= fb.options.db;
        }
      },
      selected: {
        name: 'Selected on the Console (SELECT key)',
        type: 'boolean',
        defaultStyle: { bgcolor: combineRgb(255, 140, 0), color: combineRgb(0, 0, 0) },
        options: [
          {
            type: 'dropdown', id: 'strip', label: 'Type', default: 'input',
            choices: Object.values(PATH_TYPES).map((id) => ({ id, label: `${STRIPS[id].label} (1-${STRIPS[id].count})` }))
          },
          { type: 'number', id: 'n', label: 'Number', default: 1, min: 1, max: 144 }
        ],
        callback: (fb) => !!(this.selected && this.selected.strip === fb.options.strip && this.selected.n === Number(fb.options.n))
      },
      meter_level: {
        name: 'Meter: Signal Above Level',
        type: 'boolean',
        defaultStyle: { bgcolor: combineRgb(0, 160, 60), color: combineRgb(255, 255, 255) },
        options: [
          ...HD96Instance.meterOptions(),
          { type: 'number', id: 'db', label: 'On when the meter reaches (dB) — e.g. -30 for "has signal", 0 for hot', default: -30, min: -42, max: 21, step: 0.5 }
        ],
        callback: (fb) => {
          const v = this.meterDb(fb.options.strip, Number(fb.options.n));
          return v !== undefined && v > METER_DB_FLOOR && v >= Number(fb.options.db);
        }
      },
      meter_bar: {
        name: 'Meter: VU Bar on the Button',
        type: 'advanced',
        options: [
          ...HD96Instance.meterOptions(),
          { type: 'number', id: 'barWidth', label: 'Bar width (px)', default: 8, min: 2, max: 36 }
        ],
        callback: (fb) => {
          const v = this.meterPercent(fb.options.strip, Number(fb.options.n));
          if (v === undefined || !fb.image) return {};
          const width = Math.max(2, Math.min(36, Number(fb.options.barWidth) || 8));
          const height = Math.max(8, fb.image.height - 6);
          return {
            imageBuffer: this.drawBar(width, height, v),
            imageBufferEncoding: { pixelFormat: 'RGBA' },
            imageBufferPosition: { x: fb.image.width - width - 3, y: 3, width, height }
          };
        }
      },
      connected: {
        name: 'Console: Connected',
        type: 'boolean',
        defaultStyle: { bgcolor: combineRgb(0, 180, 0), color: combineRgb(255, 255, 255) },
        options: [],
        callback: () => !!(this.client && this.client.connected)
      }
    });
  }

  // ─── Variables ───────────────────────────────────────────────────────────
  initVariables() {
    const defs = [
      { variableId: 'connection', name: 'Connection (connected/disconnected)' },
      { variableId: 'selected_type', name: 'Selected channel: type (input, or "type N" if not mapped yet)' },
      { variableId: 'selected_number', name: 'Selected channel: number' },
      { variableId: 'selected_name', name: 'Selected channel: name' },
      { variableId: 'scene_name', name: 'Current scene name' },
      { variableId: 'scene_id', name: 'Current scene id (changes on every scene recall)' },
      { variableId: 'show_name', name: 'Current show name' },
      { variableId: 'playlist_name', name: 'Current scene playlist name' }
    ];
    for (const [s, def] of Object.entries(STRIPS)) {
      for (let n = 1; n <= def.count; n++) {
        defs.push({ variableId: `${s}_${n}_name`, name: `${def.label} ${n}: name` });
        defs.push({ variableId: `${s}_${n}_fader`, name: `${def.label} ${n}: fader (dB)` });
        defs.push({ variableId: `${s}_${n}_mute`, name: `${def.label} ${n}: mute (on/off)` });
        if (METERS[s]) {
          defs.push({ variableId: `${s}_${n}_meter`, name: `${def.label} ${n}: meter level (0-100 %, pre-fader)` });
          defs.push({ variableId: `${s}_${n}_meter_db`, name: `${def.label} ${n}: meter level in dB (-42.5 = no signal, pre-fader)` });
        }
      }
    }
    for (let n = 1; n <= MUTE_GROUPS.count; n++) {
      defs.push({ variableId: `mutegroup_${n}_name`, name: `Mute Group ${n}: name` });
      defs.push({ variableId: `mutegroup_${n}_mute`, name: `Mute Group ${n}: active (on/off)` });
    }
    this.setVariableDefinitions(defs);
    this.setVariableValues({ connection: 'disconnected' });
  }

  // ─── Presets ─────────────────────────────────────────────────────────────
  initPresets() {
    const presets = {};
    const white = combineRgb(255, 255, 255);
    const black = combineRgb(0, 0, 0);
    const red = { bgcolor: combineRgb(200, 0, 0), color: white };
    const v = (id) => `$(${this.label}:${id})`;
    const muteButton = (category, name, text, action, feedback) => ({
      type: 'button',
      category,
      name,
      style: { text, size: '14', color: white, bgcolor: black },
      steps: [{ down: [action], up: [] }],
      feedbacks: [feedback]
    });

    for (const [s, def] of Object.entries(STRIPS)) {
      for (let n = 1; n <= Math.min(def.count, 48); n++) {
        presets[`mute_${s}_${n}`] = muteButton(
          `Mute: ${def.label}`,
          `${def.label} ${n} mute`,
          `${v(`${s}_${n}_name`)}\\n${v(`${s}_${n}_fader`)}`,
          { actionId: 'strip_mute', options: { strip: s, n, state: 'toggle' } },
          { feedbackId: 'strip_muted', options: { strip: s, n }, style: red }
        );
        if (METERS[s]) presets[`mute_${s}_${n}`].feedbacks.push({ feedbackId: 'meter_bar', options: { strip: s, n, barWidth: 8 } });
      }
    }
    for (let n = 1; n <= MUTE_GROUPS.count; n++) {
      presets[`mutegroup_${n}`] = muteButton(
        'Mute Groups',
        `Mute group ${n}`,
        `MG ${n}\\n${v(`mutegroup_${n}_name`)}`,
        { actionId: 'mutegroup_mute', options: { n, state: 'toggle' } },
        { feedbackId: 'mutegroup_muted', options: { n }, style: red }
      );
    }
    presets.connection = {
      type: 'button',
      category: 'Status',
      name: 'Connection',
      style: { text: 'HD96', size: '18', color: white, bgcolor: combineRgb(120, 0, 0) },
      steps: [{ down: [], up: [] }],
      feedbacks: [{ feedbackId: 'connected', options: {}, style: { bgcolor: combineRgb(0, 140, 0), color: white } }]
    };
    this.setPresetDefinitions(presets);
  }

}

// 0.2.0: the console is controlled on TCP 9990. Connections created with the
// 0.1.x lab builds used 8000 and OSC templates — move them over.
const upgradeScripts = [
  function v020PortAndTemplates(context, props) {
    const result = { updatedConfig: null, updatedActions: [], updatedFeedbacks: [] };
    const config = props.config;
    if (config) {
      if (!config.port || Number(config.port) === 8000) config.port = 9990;
      for (const k of Object.keys(config)) {
        if (/^tpl_|^(transport|localPort|keepalive|keepaliveSecs)$/.test(k)) delete config[k];
      }
      result.updatedConfig = config;
    }
    return result;
  },

  // 0.4.5: the 24 "Main Out" strips are the console's matrices — type renamed
  // from 'main' to 'matrix'
  function v045MainToMatrix(context, props) {
    const result = { updatedConfig: null, updatedActions: [], updatedFeedbacks: [] };
    for (const a of props.actions) {
      if (a.options && a.options.strip === 'main') { a.options.strip = 'matrix'; result.updatedActions.push(a); }
    }
    for (const f of props.feedbacks) {
      if (f.options && f.options.strip === 'main') { f.options.strip = 'matrix'; result.updatedFeedbacks.push(f); }
    }
    return result;
  },

  // 0.5.0: meters calibrated in dB — "Signal Above Level" takes dB instead of %
  function v050MeterThresholdDb(context, props) {
    const result = { updatedConfig: null, updatedActions: [], updatedFeedbacks: [] };
    for (const f of props.feedbacks) {
      if (f.feedbackId === 'meter_level' && f.options && f.options.threshold !== undefined) {
        const pct = Number(f.options.threshold) || 0;
        f.options.db = Math.min(21, Math.round(meterByteToDb((pct / 100) * 255) * 2) / 2);
        delete f.options.threshold;
        f.options.strip = 'input';
        result.updatedFeedbacks.push(f);
      }
    }
    return result;
  }
];

runEntrypoint(HD96Instance, upgradeScripts);
