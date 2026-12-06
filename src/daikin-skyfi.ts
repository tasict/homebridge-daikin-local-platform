import axios from 'axios';
import {
  DaikinCapability,
  DaikinDevice,
  DaikinZone,
  CLIMATE_MODE_FAN,
  CLIMATE_MODE_HEATING,
  CLIMATE_MODE_COOLING,
  CLIMATE_MODE_AUTO,
  CLIMATE_MODE_DEHUMIDIFY,
  CLIMATE_FAN_SPEED_AUTO,
  CLIMATE_FAN_SPEED_SLIENT,
  CLIMATE_FAN_SPEED_1,
  CLIMATE_FAN_SPEED_2,
  CLIMATE_FAN_SPEED_3,
  CLIMATE_FAN_SPEED_4,
  CLIMATE_FAN_SPEED_5,
} from './daikin-device';

import DaikinPlatformLogger from './logger';

import {
  USER_AGENT,
  REQUEST_TIMEOUT_MS
} from './const';

// SkyFi adapters (Daikin ducted systems in Australia): HTTP on port 2000,
// '&'-separated key=value bodies and a password as the first parameter of
// every request. Semantics follow pydaikin's daikin_skyfi.py: ac.cgi is the
// state, set.cgi takes the full state back (p/t/f/m), zones.cgi names the
// zones and setzone.cgi switches one. The adapter reports no MAC address
// and no name.
const SKYFI_PORT = 2000;

// `acmode`: 1 = auto (3 and 9 are auto while heating / cooling), 2 = heat,
// 4 = dry, 8 = cool, 16 = fan.
const CLIMATE_MODE_BY_ACMODE: Record<string, string> = {
  '1': CLIMATE_MODE_AUTO,
  '3': CLIMATE_MODE_AUTO,
  '9': CLIMATE_MODE_AUTO,
  '2': CLIMATE_MODE_HEATING,
  '4': CLIMATE_MODE_DEHUMIDIFY,
  '8': CLIMATE_MODE_COOLING,
  '16': CLIMATE_MODE_FAN,
};

const ACMODE_BY_CLIMATE_MODE: Record<string, string> = {
  [CLIMATE_MODE_AUTO]: '1',
  [CLIMATE_MODE_HEATING]: '2',
  [CLIMATE_MODE_DEHUMIDIFY]: '4',
  [CLIMATE_MODE_COOLING]: '8',
  [CLIMATE_MODE_FAN]: '16',
};

// Three fan speeds (fanspeed 1-3); fanflags=3 marks the automatic speed,
// which set.cgi takes as the speed + 4 (5-7).
const FANSPEED_BY_FAN_SPEED_CODE: Record<string, string> = {
  [CLIMATE_FAN_SPEED_SLIENT]: '1',
  [CLIMATE_FAN_SPEED_1]: '1',
  [CLIMATE_FAN_SPEED_2]: '2',
  [CLIMATE_FAN_SPEED_3]: '2',
  [CLIMATE_FAN_SPEED_4]: '3',
  [CLIMATE_FAN_SPEED_5]: '3',
};

const FAN_SPEED_CODE_BY_FANSPEED: Record<string, string> = {
  '1': CLIMATE_FAN_SPEED_1,
  '2': CLIMATE_FAN_SPEED_3,
  '3': CLIMATE_FAN_SPEED_5,
};
const FANFLAGS_AUTO = '3';
const AUTO_FANSPEED_OFFSET = 4;

// No range metadata either; the same limits as the BRP069 class.
const COOLING_TEMP_RANGE = [18, 32];
const HEATING_TEMP_RANGE = [10, 30];
const AUTO_TEMP_RANGE = [18, 30];

const RESOURCE_STATE = 'ac.cgi';
const RESOURCE_ZONES = 'zones.cgi';
const RESOURCE_SET = 'set.cgi';
const RESOURCE_SET_ZONE = 'setzone.cgi';

export class DaikinSkyFiDevice extends DaikinDevice {

  private _state: Record<string, string> | undefined;
  private _zoneNames: Record<string, string> | undefined;

  // Commands run one at a time; settings arriving meanwhile join the next.
  private _pendingSet: { overrides: Record<string, string>; result: Promise<boolean> } | undefined;
  private _setQueue: Promise<unknown> = Promise.resolve();

  constructor(
    ip: string,
    log: DaikinPlatformLogger,
    private readonly password: string,
  ) {
    super(ip, log);
  }

  // pydaikin waits 0.3 s after every request to these adapters.
  protected requestIntervalMs(): number {
    return 300;
  }

  public getProtocolName(): string {
    return 'SkyFi';
  }

  // Port 2000 unless the configured entry names one.
  private baseUrl(): string {
    return /:\d+$/.test(this._IP) ? `http://${this._IP}` : `http://${this._IP}:${SKYFI_PORT}`;
  }

  private parse(body: string): Record<string, string> {
    const values: Record<string, string> = {};
    for (const pair of body.trim().split('&')) {
      const index = pair.indexOf('=');
      if (index > 0) {
        values[pair.substring(0, index)] = pair.substring(index + 1);
      }
    }
    return values;
  }

  // The password goes first, as pydaikin sends it.
  private async get(path: string, params: Record<string, string> = {}): Promise<Record<string, string> | undefined> {

    const query = Object.entries({ 'pass': this.password, ...params })
      .map(([key, value]) => `${key}=${encodeURIComponent(value)}`)
      .join('&');

    const response = await this.request({
      method: 'get',
      url: `${this.baseUrl()}/${path}?${query}`,
      headers: { 'User-Agent': USER_AGENT },
      timeout: REQUEST_TIMEOUT_MS,
      responseType: 'text',
      transformResponse: [(data) => data],
    });

    if (response.status !== 200 || typeof response.data !== 'string') {
      return undefined;
    }

    return this.parse(response.data);
  }

  // A state answer: what ac.cgi, set.cgi and setzone.cgi all return.
  private isState(values: Record<string, string> | undefined): values is Record<string, string> {
    return values !== undefined && values['opmode'] !== undefined;
  }

  // Only tried with a password configured for the IP.
  public async probe(): Promise<boolean> {

    try {
      return this.isState(await this.get(RESOURCE_STATE));
    }
    catch(e) {
      this.log.debug(`Daikin - probe('${this._IP}'): not a SkyFi device: '${e}'`);
    }

    return false;
  }

  protected async _doQuery(): Promise<any> {

    try {
      const state = await this.get(RESOURCE_STATE);

      if (!this.isState(state)) {
        this.log.error(`Daikin: ${this._IP}: the SkyFi adapter did not answer '/${RESOURCE_STATE}' (wrong password?).`);
        return undefined;
      }

      this._state = state;

      // Zone names never change, so they are read until the adapter answers
      // (an HTTP error status counts: no zones); until then the zones are
      // unknown (isCapabilityKnown).
      if (this._zoneNames === undefined) {
        try {
          this._zoneNames = await this.get(RESOURCE_ZONES) ?? {};
        }
        catch(e) {
          this.log.debug(`Daikin - queryDevice('${this._IP}'): '/${RESOURCE_ZONES}' failed: '${e}'`);
          if (axios.isAxiosError(e) && e.response !== undefined) {
            this._zoneNames = {};
          }
        }
      }

      this._lastUpdateTimestamp = Date.now();
      this._Response = { state: this._state, zones: this._zoneNames };

      return this._Response;
    }
    catch(e) {
      this.log.debug(`Daikin - queryDevice('${this._IP}'): Error: '${e}'`);
    }

    return undefined;
  }

  private value(key: string): string | undefined {
    return this._state?.[key];
  }

  private number(key: string): number {
    const raw = this.value(key);
    return raw === undefined ? NaN : parseFloat(raw);
  }

  // No MAC address on these adapters: the configured address identifies the
  // unit (a new address makes it a new accessory).
  public getMacAddress(): string {
    return this._state ? `skyfi-${this._IP}` : '';
  }

  public getSSID(): string {
    return '';
  }

  public getDeviceName(): string {
    return '';
  }

  public getDeviceReg(): string {
    return '';
  }

  public getDeviceType(): string {
    return 'SkyFi';
  }

  public getFirmwareVersion(): string {
    return '';
  }

  public getPowerStatus(): boolean {
    return this.value('opmode') === '1';
  }

  public getIndoorTemperature(): number {
    return this.number('roomtemp');
  }

  public getIndoorHumidity(): number {
    return NaN;
  }

  public supportsIndoorHumidity(): boolean {
    return false;
  }

  public getOutdoorTemperature(): number {
    return this.number('outsidetemp');
  }

  public supportsOutdoorTemperature(): boolean {
    return this.value('outsidetemp') !== undefined;
  }

  public getOperationMode(): string {
    return CLIMATE_MODE_BY_ACMODE[this.value('acmode') ?? ''] ?? CLIMATE_MODE_AUTO;
  }

  public supportsOperationMode(mode: string): boolean {
    return ACMODE_BY_CLIMATE_MODE[mode] !== undefined;
  }

  // One setpoint for every mode.
  public getTargetTemperatureWithMode(mode: string): number {
    return this.number('settemp');
  }

  public getTargetTemperatureRange(): number[] {
    switch (this.getOperationMode()) {
      case CLIMATE_MODE_COOLING:
        return COOLING_TEMP_RANGE;
      case CLIMATE_MODE_HEATING:
        return HEATING_TEMP_RANGE;
      case CLIMATE_MODE_AUTO:
        return AUTO_TEMP_RANGE;
      default:
        return [0, 0];
    }
  }

  public getCoolingThresholdTemperatureRange(): number[] {
    return COOLING_TEMP_RANGE;
  }

  public getHeatingThresholdTemperatureRange(): number[] {
    return HEATING_TEMP_RANGE;
  }

  public getFanSpeed(): string {
    if (this.value('fanflags') === FANFLAGS_AUTO) {
      return CLIMATE_FAN_SPEED_AUTO;
    }
    return FAN_SPEED_CODE_BY_FANSPEED[this.value('fanspeed') ?? ''] ?? CLIMATE_FAN_SPEED_AUTO;
  }

  public async setPowerStatus(power: boolean): Promise<boolean> {
    return await this.sendSet({ 'p': power ? '1' : '0' });
  }

  // Selecting a mode powers the unit on, as in pydaikin.
  public async setOperationMode(mode: string): Promise<boolean> {
    const acmode = ACMODE_BY_CLIMATE_MODE[mode];
    if (acmode === undefined) {
      this.log.debug(`Daikin - setOperationMode(): Error: unsupported mode: '${mode}'`);
      return false;
    }
    return await this.sendSet({ 'm': acmode, 'p': '1' });
  }

  // Whole degrees.
  public async setTargetTemperature(temperature: number): Promise<boolean> {
    return await this.sendSet({ 't': Math.round(temperature).toFixed(1) });
  }

  public async setFanSpeed(speed: string): Promise<boolean> {
    if (speed === CLIMATE_FAN_SPEED_AUTO) {
      return await this.sendSet({ 'f': 'auto' });
    }
    const fanspeed = FANSPEED_BY_FAN_SPEED_CODE[speed];
    if (fanspeed === undefined) {
      this.log.debug(`Daikin - setFanSpeed(): Error: unsupported speed: '${speed}'`);
      return false;
    }
    return await this.sendSet({ 'f': fanspeed });
  }

  // Zones: `nz` of them, named zone1..zone8 in zones.cgi; ac.cgi's `zone` is
  // a bitmask with zone 1 in the highest of 8 bits.
  public isCapabilityKnown(capability: DaikinCapability): boolean {
    return capability !== 'zones' || this._zoneNames !== undefined;
  }

  public getZones(): DaikinZone[] {
    const count = parseInt(this._zoneNames?.['nz'] ?? '', 10);
    const mask = parseInt(this.value('zone') ?? '', 10);
    if (!Number.isFinite(count) || count <= 0 || !Number.isFinite(mask)) {
      return [];
    }
    const zones: DaikinZone[] = [];
    for (let i = 0; i < Math.min(count, 8); i++) {
      let name = this._zoneNames?.[`zone${i + 1}`] ?? `Zone ${i + 1}`;
      try {
        name = decodeURIComponent(name);
      }
      catch(e) {
        // Keep the raw name.
      }
      zones.push({ name: name.replace(/^[\s+,]+|[\s+,]+$/g, '') || `Zone ${i + 1}`, on: (mask & (0x80 >> i)) !== 0 });
    }
    return zones;
  }

  public async setZone(index: number, on: boolean): Promise<boolean> {

    if (index < 0 || index >= this.getZones().length) {
      this.log.debug(`Daikin - setZone(${index}, ${on}): no such zone on '${this._IP}'`);
      return false;
    }

    try {
      const state = await this.get(RESOURCE_SET_ZONE, { 'z': String(index + 1), 's': on ? '1' : '0' });
      return await this.finishCommand(state, `/${RESOURCE_SET_ZONE} zone ${index + 1}`);
    }
    catch(e) {
      this.log.debug(`Daikin - setZone('${this._IP}'): Error: '${e}'`);
    }

    return false;
  }

  // set.cgi takes the whole state (power, setpoint, fan, mode) or, to switch
  // off, the power alone; settings arriving while a command runs are merged
  // into the next, like the BRP069 class does.
  private sendSet(overrides: Record<string, string>): Promise<boolean> {

    if (this._pendingSet) {
      Object.assign(this._pendingSet.overrides, overrides);
      return this._pendingSet.result;
    }

    const merged = { ...overrides };

    const result = this._setQueue
      .then(() => new Promise(resolve => setImmediate(resolve)))
      .then(() => {
        this._pendingSet = undefined;
        return this.applySet(merged);
      });

    this._pendingSet = { overrides: merged, result };
    this._setQueue = result;

    return result;
  }

  private async applySet(overrides: Record<string, string>): Promise<boolean> {

    try {
      const current = await this.get(RESOURCE_STATE);

      if (!this.isState(current)) {
        this.log.debug(`Daikin - sendSet('${this._IP}'): Error: could not read the current state`);
        return false;
      }

      const power = overrides['p'] ?? current['opmode'];
      let params: Record<string, string> = { 'p': power };

      if (power !== '0') {
        // The current speed, + 4 while automatic; 'auto' keeps the speed.
        const speed = current['fanspeed'] ?? '1';
        const automatic = (current['fanflags'] === FANFLAGS_AUTO && overrides['f'] === undefined) || overrides['f'] === 'auto';
        const fan = overrides['f'] !== undefined && overrides['f'] !== 'auto' ? overrides['f'] : speed;
        params = {
          'p': power,
          't': overrides['t'] ?? current['settemp'],
          'f': automatic ? String(parseInt(fan, 10) + AUTO_FANSPEED_OFFSET) : fan,
          'm': overrides['m'] ?? current['acmode'],
        };
      }

      const state = await this.get(RESOURCE_SET, params);
      return await this.finishCommand(state, `/${RESOURCE_SET} ${JSON.stringify(params)}`);
    }
    catch(e) {
      this.log.debug(`Daikin - sendSet('${this._IP}'): Error: '${e}'`);
    }

    return false;
  }

  // A command answers with the new state; anything else is a refusal.
  private async finishCommand(state: Record<string, string> | undefined, description: string): Promise<boolean> {

    if (!this.isState(state)) {
      this.log.warn(`Daikin: ${this._IP}: the unit refused the command: ${description}`);
      await this.fetchDeviceStatus(true);
      return false;
    }

    this.log.debug(`Daikin - command('${this._IP}'): ${description} : OK`);
    await this.fetchDeviceStatus(true);
    return true;
  }

}
