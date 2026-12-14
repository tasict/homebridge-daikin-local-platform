import DaikinPlatformLogger from './logger';

import {
  USER_AGENT,
  ENDPOINT,
  REQUEST_TIMEOUT_MS
} from './const';

import {
  DaikinDevice,
  DaikinFeature,
  EnergyHistory,
  CLIMATE_MODE_FAN,
  CLIMATE_MODE_HEATING,
  CLIMATE_MODE_COOLING,
  CLIMATE_MODE_AUTO,
  CLIMATE_MODE_DEHUMIDIFY,
} from './daikin-device';

import { DaikinBRP069Device } from './daikin-brp069';
import { DaikinBRP072CDevice } from './daikin-brp072c';
import { DaikinAirBaseDevice } from './daikin-airbase';
import { DaikinSkyFiDevice } from './daikin-skyfi';

// Shared device-facing API surface (base class, mode/fan-speed codes, tables)
// stays importable from this module so existing imports keep working.
export * from './daikin-device';
export { DaikinBRP069Device } from './daikin-brp069';
export { DaikinBRP072CDevice } from './daikin-brp072c';
export { DaikinAirBaseDevice } from './daikin-airbase';
export { DaikinSkyFiDevice } from './daikin-skyfi';

const CLIMATE_OPERATE_ON = '00';
const CLIMATE_OPERATE_OFF = '01';
const CLIMATE_OPERATE_SETTING = '02';

// Resource every climate setting is read from and written to.
const INDOOR_STATUS = '/dsiot/edge/adr_0100.dgc_status';
// The outdoor unit: readings (e.g. the compressor).
const OUTDOOR_STATUS = '/dsiot/edge/adr_0200.dgc_status';

// Top element below dgc_status of each status resource.
const STATUS_ROOT: Record<string, string> = {
  [INDOOR_STATUS]: 'e_1002',
  [OUTDOOR_STATUS]: 'e_1003',
};

// On/off feature properties ('00' / '01'), as pydaikin's BRP084 maps them.
// A unit has a feature when it reports the property: writes to a property
// it lacks are acknowledged and ignored.
// Powerful (e_1003/e_3002/p_44) and Outdoor unit quiet (p_3D) live on the
// outdoor unit's resource. pydaikin writes them there, but on the RA units
// tested (adapter 3.12.3) p_44 follows the remote's Powerful button while
// every local write to it — on or off, Comfort cleared first or not — is
// refused (rsc 4000), so neither is offered. Without Powerful there is no
// exclusion to mirror either: the unit settles Comfort/Econo vs Powerful
// itself, like for the remote.
const FEATURE_PROPERTY: Partial<Record<DaikinFeature, { fr: string; group: string; pn: string }>> = {
  econo: { fr: INDOOR_STATUS, group: 'e_3003', pn: 'p_24' },
  comfort: { fr: INDOOR_STATUS, group: 'e_3003', pn: 'p_1D' },
};

// One write: properties grouped by element below the resource's root.
interface StatusWrite {
  fr: string;
  pch: object[];
}

// Target temperature lives under a mode-dependent `pn` key inside e_1002/e_3001.
const TARGET_TEMP_PN_BY_MODE: Record<string, string> = {
  [CLIMATE_MODE_HEATING]: 'p_03',
  [CLIMATE_MODE_COOLING]: 'p_02',
  [CLIMATE_MODE_AUTO]: 'p_1D',
};

// Fan speed lives under a mode-dependent `pn` key inside e_1002/e_3001.
// Modes not listed here fall back to the cooling key (p_09).
const FAN_SPEED_PN_BY_MODE: Record<string, string> = {
  [CLIMATE_MODE_FAN]: 'p_28',
  [CLIMATE_MODE_DEHUMIDIFY]: 'p_27',
  [CLIMATE_MODE_AUTO]: 'p_26',
  [CLIMATE_MODE_HEATING]: 'p_0A',
  [CLIMATE_MODE_COOLING]: 'p_09',
};
const FAN_SPEED_PN_DEFAULT = 'p_09';

// Vane swing lives under mode-dependent `pn` keys inside e_1002/e_3001, one
// per axis (mirrors pydaikin's BRP084 swing_settings). The value is a multi-
// byte hex string whose first byte selects swing ('0F') vs a fixed position
// ('00' + stored position in the remaining bytes); field length varies per
// axis and firmware (observed 4 bytes vertical / 3 bytes horizontal), so
// writes must preserve the tail. Modes not listed fall back to cooling.
const SWING_PN_BY_MODE: Record<string, { vertical: string; horizontal: string }> = {
  [CLIMATE_MODE_COOLING]: { vertical: 'p_05', horizontal: 'p_06' },
  [CLIMATE_MODE_HEATING]: { vertical: 'p_07', horizontal: 'p_08' },
  [CLIMATE_MODE_AUTO]: { vertical: 'p_20', horizontal: 'p_21' },
  [CLIMATE_MODE_DEHUMIDIFY]: { vertical: 'p_22', horizontal: 'p_23' },
  [CLIMATE_MODE_FAN]: { vertical: 'p_24', horizontal: 'p_25' },
};
const SWING_ON_BYTE = '0F';
const SWING_OFF_BYTE = '00';

const COMMAND_PROBE = '{"requests":[{"op":2,"to":"/dsiot/edge.adp_i?filter=pv"}]}';
const COMMAND_QUERY = '{"requests":[{"op":2,"to":"/dsiot/edge.adp_i?filter=pv"},{"op":2,"to":"/dsiot/edge.adp_d?filter=pv"},{"op":2,"to":"/dsiot/edge.adp_f?filter=pv"},{"op":2,"to":"/dsiot/edge.dev_i?filter=pv"},{"op":2,"to":"/dsiot/edge/adr_0100.dgc_status?filter=pv"}]}';
const COMMAND_QUERY_WITH_MD = '{"requests":[{"op":2,"to":"/dsiot/edge.adp_i?filter=pv"},{"op":2,"to":"/dsiot/edge.adp_d?filter=pv"},{"op":2,"to":"/dsiot/edge.adp_f?filter=pv"},{"op":2,"to":"/dsiot/edge.dev_i?filter=pv"},{"op":2,"to":"/dsiot/edge/adr_0100.dgc_status"},{"op":2,"to":"/dsiot/edge/adr_0200.dgc_status"}]}';
// The energy history only comes with the whole-tree dump (~28 KB).
const COMMAND_QUERY_EDGE = '{"requests":[{"op":2,"to":"/dsiot/edge"}]}';

// Metadata step `st`: low nibble = base, high nibble = signed power of ten
// (17 = 0x11 -> 1 * 10^1 = 10 W steps; 241 = 0xF1 -> 0.1).
function decodeStep(st: unknown): number {
  if (typeof st !== 'number') {
    return 1;
  }
  const exponent = (st >> 4) & 0x0F;
  return (st & 0x0F) * Math.pow(10, exponent >= 8 ? exponent - 16 : exponent);
}

// Sensor readings are little-endian two's-complement integers of whatever
// byte length the property has: indoor 'F7' = -9 (its metadata range is
// F7..27), outdoor 'EEFF' = -18. NaN when the reading is missing or null.
function decodeSignedLE(hex: unknown): number {
  if (typeof hex !== 'string' || hex.length === 0 || hex.length % 2 !== 0 || !/^[0-9A-Fa-f]+$/.test(hex)) {
    return NaN;
  }
  let value = 0;
  for (let i = hex.length - 2; i >= 0; i -= 2) {
    value = value * 256 + parseInt(hex.substring(i, i + 2), 16);
  }
  const range = Math.pow(2, hex.length * 4);
  return value >= range / 2 ? value - range : value;
}

// Unsigned little-endian integer ('0B00' = 11); NaN when not hex.
function decodeLE(hex: unknown): number {
  const value = decodeSignedLE(hex);
  return value < 0 ? value + Math.pow(2, (hex as string).length * 4) : value;
}

// Hex-encoded ASCII ('4654584D...' = 'FTXM...'), padding spaces and NULs
// trimmed; '' when absent or not hex.
function decodeAscii(hex: unknown): string {
  if (typeof hex !== 'string' || hex.length % 2 !== 0 || !/^[0-9A-Fa-f]*$/.test(hex)) {
    return '';
  }
  let text = '';
  for (let i = 0; i < hex.length; i += 2) {
    text += String.fromCharCode(parseInt(hex.substring(i, i + 2), 16));
  }
  return text.replace(/[\0\s]+$/, '').replace(/^[\0\s]+/, '');
}

// Result code of a write: 2004 (changed) once applied, 4xxx (e.g. 4000) when
// the unit refuses the value — both arrive as HTTP 200. Properties the unit
// does not have are ignored and still answered with 2004.
function writeResult(data: unknown, target: string): number | undefined {
  const responses = data && typeof data === 'object' ? data['responses'] : undefined;
  const reply = Array.isArray(responses) ? responses.find((entry) => entry && entry['fr'] === target) : undefined;
  return typeof reply?.['rsc'] === 'number' ? reply['rsc'] : undefined;
}

// Only an explicit non-2xxx code is a refusal: a reply without one keeps
// counting as success, as it did before the code was checked.
function isRefused(rsc: number | undefined): boolean {
  return rsc !== undefined && (rsc < 2000 || rsc >= 3000);
}

// Copies the values of a write (a pch tree like the status it targets) onto
// the matching nodes of a status tree. Properties the tree does not have are
// skipped: the unit ignores those too.
function applyPch(level: unknown, pch: object[]) {
  if(!Array.isArray(level)) {
    return;
  }
  for(const item of pch) {
    const node = level.find((child) => child && child['pn'] === item['pn']);
    if(!node) {
      continue;
    }
    if(Array.isArray(item['pch'])) {
      applyPch(node['pch'], item['pch']);
    }
    else if('pv' in item && 'pv' in node) {
      node['pv'] = item['pv'];
    }
  }
}

// Devices running the newer JSON protocol (`/dsiot/multireq`), i.e. firmware 2.8.0+
// adapters — what pydaikin calls BRP084.
export class DaikinDsiotDevice extends DaikinDevice {

  // Warn once that a mode has no setpoint property (see setTargetTemperature).
  private _missingSetpointLogged = false;
  // Counts the writes applied to the cached status (applyWrites), so that a
  // status reply requested before one of them cannot overwrite it (_doQuery).
  private _writeSeq = 0;
  // The status read that follows writes (refreshAfterWrite): whether one is
  // running, and whether a write arrived while it did.
  private _refreshRunning = false;
  private _refreshAgain = false;

  public getProtocolName(): string {
    return 'dsiot';
  }

  protected async post(data: string): Promise<any> {
    return this.request({
      method: 'post',
      url: `http://${this._IP}${ENDPOINT}`,
      headers: {
        'Accept': 'application/json; charset=UTF-8',
        'Content-Type': 'application/json',
        'User-Agent': USER_AGENT,
      },
      data,
      timeout: REQUEST_TIMEOUT_MS,
    });
  }

  // Lightweight protocol check used during discovery; quiet on failure so
  // probing the wrong protocol doesn't spam the log.
  public async probe(): Promise<boolean> {

    try {
      const response = await this.post(COMMAND_PROBE);
      return response.status === 200 && response.data && response.data['responses'] !== undefined;
    }
    catch(e) {
      this.log.debug(`Daikin - probe('${this._IP}'): not a dsiot device: '${e}'`);
    }

    return false;
  }

  protected async _doQuery(): Promise<any> {

    try{

      const writeSeq = this._writeSeq;
      const response = await this.post(COMMAND_QUERY_WITH_MD);

      this._lastUpdateTimestamp = Date.now();

      if(response.status === 200) {
        // A write acknowledged while this read was under way may be missing
        // from its reply: keep the cached status, which has it applied. The
        // read that follows the write brings the rest.
        if(writeSeq !== this._writeSeq) {
          this.log.debug(`Daikin - queryDevice('${this._IP}'): Skipping a reply requested before the last write`);
          return this._Response;
        }
        //this.log.debug(`Daikin - queryDevice('${this._IP}'): Response: '${JSON.stringify(response.data)}'`);
        this._Response = response.data;
        return response.data;
      }

      this.log.debug(`Daikin - queryDevice('${this._IP}'): Error: Invalid response status code: '${response.status}'`);

    }
    catch(e) {
      this.log.debug(`Daikin - queryDevice('${this._IP}'): Error: '${e}'`);
    }

    return undefined;
  }

  public async setShowSSID(bShow: boolean): Promise<boolean> {


    this.log.debug(`Daikin - setShowSSID(${bShow}): Name: ${this.getDeviceName()}`);
    const target = '/dsiot/edge.adp_d';
    const command = {"requests":[{"op":3,"to":target,"pc":{"pn":"adp_d","pch":[{"pn":"disp_ssid","pv": bShow ? 0 :1 }]}}]};

    try{

      const response = await this.post(JSON.stringify(command));

      return response.status === 200 && !isRefused(writeResult(response.data, target));

    }catch(e) {
      this.log.debug(`Daikin - setShowSSID('${this._IP}'): Error: '${e}'`);
    }

    return false;

  }

  public getMacAddress(): string {
    return this.extractValue(this._Response, '/dsiot/edge.adp_i', 'mac');
  }

  public getSSID(): string {
    return this.extractValue(this._Response, '/dsiot/edge.adp_i', 'ssid');
  }

  public getDeviceName(): string {
    return this.extractValue(this._Response, '/dsiot/edge.adp_d', 'name');
  }

  public getDeviceReg(): string {
    return this.extractValue(this._Response, '/dsiot/edge.adp_i', 'reg');
  }

  // The indoor unit's model name (e_A001, e.g. 'FTXM71R…') when it reports
  // one — many units leave it blank — else the device type and its version.
  public getDeviceType(): string {
    return decodeAscii(this.extractValue(this._Response, INDOOR_STATUS, 'e_1002/e_A001/p_01'))
      || this.extractValue(this._Response, '/dsiot/edge.dev_i', 'type') + this.extractValue(this._Response, '/dsiot/edge.adp_i', 'enlv');
  }

  public getFirmwareVersion(): string {
    return this.extractValue(this._Response, '/dsiot/edge.adp_i', 'ver');
  }

  public getPowerStatus(): boolean {
    return this.extractValue(this._Response, '/dsiot/edge/adr_0100.dgc_status', 'e_1002/e_A002/p_01') === '01';
  }

  // Whole degrees, signed (rooms below 0 °C read e.g. 'F7'); NaN when the
  // unit reports no reading.
  public getIndoorTemperature(): number {
    return decodeSignedLE(this.extractValue(this._Response, INDOOR_STATUS, 'e_1002/e_A00B/p_01'));
  }

  public getIndoorHumidity(): number {
    return parseInt(this.extractValue(this._Response, '/dsiot/edge/adr_0100.dgc_status', 'e_1002/e_A00B/p_02'), 16);
  }

  // Outdoor temperature lives on the outdoor unit at adr_0200, encoded as
  // little-endian signed int16 of (temperature * 2). Returns NaN if absent.
  public getOutdoorTemperature(): number {
    return decodeSignedLE(this.extractValue(this._Response, '/dsiot/edge/adr_0200.dgc_status', 'e_1003/e_A00D/p_01')) / 2;
  }

  //0000:fan 0100:heating 0200:cooling 0300:auto 0500:dehumidify
  public getOperationMode(): string {

    return this.extractValue(this._Response, '/dsiot/edge/adr_0100.dgc_status', 'e_1002/e_3001/p_01');

  }

  // The mode property's metadata `mx` is a little-endian bitmask of the mode
  // codes the unit accepts: bit n set = mode code n supported. Example: a
  // heat-pump unit reports '2F00' (0x002F -> bits 0,1,2,3,5) = fan, heating,
  // cooling, auto and dehumidify; a cool-only unit reports the heating bit
  // cleared. Devices without the metadata are treated as supporting every
  // mode, which matches the behaviour before capability detection existed.
  public supportsOperationMode(mode: string): boolean {

    const element = this.extractObject(this._Response, '/dsiot/edge/adr_0100.dgc_status', 'e_1002/e_3001/p_01');
    const md = element ? element['md'] : undefined;
    const mx = md ? md['mx'] : undefined;

    if(typeof mx !== 'string' || mx.length !== 4) {
      return true;
    }

    const mask = parseInt(mx.substring(2, 4) + mx.substring(0, 2), 16);
    const bit = parseInt(mode.substring(2, 4) + mode.substring(0, 2), 16);

    if(Number.isNaN(mask) || Number.isNaN(bit)) {
      return true;
    }

    return (mask & (1 << bit)) !== 0;
  }

  public getTargetTemperatureWithMode(mode:string): number {

    const pn = TARGET_TEMP_PN_BY_MODE[mode];

    if(!pn) {
      this.log.debug(`Daikin - getTargetTemperature(): Error: Invalid mode: '${mode}'`);
      return 0;
    }

    return parseInt(this.extractValue(this._Response, '/dsiot/edge/adr_0100.dgc_status', 'e_1002/e_3001/' + pn), 16) / 2.0;
  }

  public getTargetTemperatureRange(): number[] {

    const mode = this.getOperationMode();
    const pn = TARGET_TEMP_PN_BY_MODE[mode];

    if(!pn) {
      this.log.debug(`Daikin - getTargetTemperatureRange(): Error: Invalid mode: '${mode}'`);
      return [0, 0];
    }

    const md = this.extractObject(this._Response, '/dsiot/edge/adr_0100.dgc_status', 'e_1002/e_3001/' + pn);

    const min = md ? parseInt(md['md']['mi'], 16) / 2.0 : 0;
    const max = md ? parseInt(md['md']['mx'], 16) / 2.0 : 0;

    return [min, max];


  }

  public getCoolingThresholdTemperatureRange(): number[] {

    const md = this.extractObject(this._Response, '/dsiot/edge/adr_0100.dgc_status', 'e_1002/e_3001/p_02');

    const min = md ? parseInt(md['md']['mi'], 16) / 2.0 : 0;
    const max = md ? parseInt(md['md']['mx'], 16) / 2.0 : 0;

    return [min, max];

  }

  public getHeatingThresholdTemperatureRange(): number[] {

    const md = this.extractObject(this._Response, '/dsiot/edge/adr_0100.dgc_status', 'e_1002/e_3001/p_03');

    const min = md ? parseInt(md['md']['mi'], 16) / 2.0 : 0;
    const max = md ? parseInt(md['md']['mx'], 16) / 2.0 : 0;

    return [min, max];

  }


  public getFanSpeed(): string {

    const mode = this.getOperationMode();
    const pn = FAN_SPEED_PN_BY_MODE[mode] ?? FAN_SPEED_PN_DEFAULT;

    return this.extractValue(this._Response, '/dsiot/edge/adr_0100.dgc_status', 'e_1002/e_3001/' + pn);

  }

  // The property metadata `mx` is a little-endian bitmask of the accepted
  // value codes (bit n set = first-byte value n accepted), of whatever byte
  // length the property has. Treat missing/unparseable metadata as accepted,
  // matching supportsOperationMode.
  private mxAllowsCode(mx: unknown, code: number): boolean {

    if (typeof mx !== 'string' || mx.length < 2 || mx.length % 2 !== 0) {
      return true;
    }

    const byteIndex = code >> 3;

    if ((byteIndex + 1) * 2 > mx.length) {
      return false;
    }

    const byte = parseInt(mx.substring(byteIndex * 2, byteIndex * 2 + 2), 16);

    if (Number.isNaN(byte)) {
      return true;
    }

    return (byte & (1 << (code & 7))) !== 0;
  }

  private swingPn(axis: 'vertical' | 'horizontal'): string {

    const mode = this.getOperationMode();

    return (SWING_PN_BY_MODE[mode] ?? SWING_PN_BY_MODE[CLIMATE_MODE_COOLING])[axis];
  }

  // An axis is supported when the current mode's swing property exists and
  // its metadata accepts the swing code (0x0F). Units without horizontal
  // vanes simply lack the property (or its swing bit).
  private supportsSwingAxis(axis: 'vertical' | 'horizontal'): boolean {

    const element = this.extractObject(this._Response, '/dsiot/edge/adr_0100.dgc_status', 'e_1002/e_3001/' + this.swingPn(axis));

    if (!element) {
      return false;
    }

    const md = element['md'];

    return this.mxAllowsCode(md ? md['mx'] : undefined, parseInt(SWING_ON_BYTE, 16));
  }

  public supportsSwingVertical(): boolean {
    return this.supportsSwingAxis('vertical');
  }

  public supportsSwingHorizontal(): boolean {
    return this.supportsSwingAxis('horizontal');
  }

  private getSwingAxis(axis: 'vertical' | 'horizontal'): boolean {

    const pv = this.extractValue(this._Response, '/dsiot/edge/adr_0100.dgc_status', 'e_1002/e_3001/' + this.swingPn(axis));

    return typeof pv === 'string' && pv.substring(0, 2).toUpperCase() === SWING_ON_BYTE;
  }

  public getSwingVertical(): boolean {
    return this.getSwingAxis('vertical');
  }

  public getSwingHorizontal(): boolean {
    return this.getSwingAxis('horizontal');
  }

  public async setSwing(vertical: boolean, horizontal: boolean): Promise<boolean> {

    const settings: object[] = [];
    const axes: ['vertical' | 'horizontal', boolean][] = [['vertical', vertical], ['horizontal', horizontal]];

    for (const [axis, on] of axes) {

      if (!this.supportsSwingAxis(axis)) {
        continue;
      }

      const pn = this.swingPn(axis);
      const current = this.extractValue(this._Response, '/dsiot/edge/adr_0100.dgc_status', 'e_1002/e_3001/' + pn);
      // Keep the stored fixed-vane position in the tail bytes and only flip
      // the first (swing selector) byte.
      const tail = typeof current === 'string' && current.length > 2 ? current.substring(2) : '0000';

      settings.push({ 'pn': pn, 'pv': (on ? SWING_ON_BYTE : SWING_OFF_BYTE) + tail });
    }

    if (settings.length === 0) {
      this.log.debug(`Daikin - setSwing(${vertical}, ${horizontal}): no swing-capable axis on '${this._IP}'`);
      return false;
    }

    const command = [{"pn": "e_3003", "pch": [{"pn": "p_2D", "pv": CLIMATE_OPERATE_SETTING}]}, {"pn": "e_3001", "pch": settings}];
    return await this.sendCommand(command);
  }

  public supportsPowerMeasurement(): boolean {
    return this.extractValue(this._Response, '/dsiot/edge.adp_i', 'func/en_ipower') === 1;
  }

  // Outdoor-unit power at adr_0200: 3-byte little-endian count of `md.st` steps.
  public getPowerConsumption(): number {
    const element = this.extractObject(this._Response, '/dsiot/edge/adr_0200.dgc_status', 'e_1003/e_A005/p_01');
    const raw = element ? element['pv'] : undefined;
    if (typeof raw !== 'string' || !/^[0-9A-Fa-f]{6}$/.test(raw)) {
      return NaN;
    }
    const count = parseInt(raw.substring(4, 6) + raw.substring(2, 4) + raw.substring(0, 2), 16);
    return count * decodeStep(element!['md']?.['st']);
  }

  public async fetchEnergyHistory(): Promise<EnergyHistory | undefined> {

    try {
      const response = await this.post(COMMAND_QUERY_EDGE);
      const list = (name: string) => {
        const value = this.extractValue(response.data, '/dsiot/edge', 'adr_0100/i_power/' + name);
        return Array.isArray(value) ? value.filter((v) => typeof v === 'number') : [];
      };
      const dailyWh = list('week_power/datas');

      const tmdf = this.extractValue(response.data, '/dsiot/edge', 'adp_d/timz/tmdf');

      if (dailyWh.length === 0) {
        this.log.debug(`Daikin - fetchEnergyHistory('${this._IP}'): no i_power data`);
        return undefined;
      }

      return {
        todayRuntimeMinutes: Number(this.extractValue(response.data, '/dsiot/edge', 'adr_0100/i_power/week_power/today_runtime')) || 0,
        dailyWh,
        thisYearKWh: list('year_power/this_year'),
        previousYearKWh: list('year_power/previous_year'),
        // ponytail: DST flag (timz/dst) ignored; add it if a DST-region unit drifts by an hour.
        utcOffsetMinutes: typeof tmdf === 'number' ? tmdf : undefined,
      };
    }
    catch(e) {
      this.log.debug(`Daikin - fetchEnergyHistory('${this._IP}'): Error: '${e}'`);
    }

    return undefined;
  }

  // Outdoor compressor (e_2006): p_01 is its run flag, p_04 its frequency in
  // Hz (little-endian). The two must agree. dev_i says whether the outdoor
  // unit serves this indoor unit alone (is_multi 0, one indoor unit).
  public getCompressorState(): 'running' | 'stopped' | undefined {
    const flag = this.extractValue(this._Response, OUTDOOR_STATUS, 'e_1003/e_2006/p_01');
    const hz = decodeLE(this.extractValue(this._Response, OUTDOOR_STATUS, 'e_1003/e_2006/p_04'));
    if (flag === '00' && (hz === 0 || Number.isNaN(hz))) {
      return 'stopped';
    }
    const exclusive = this.extractValue(this._Response, '/dsiot/edge.dev_i', 'is_multi') === 0
      && this.extractValue(this._Response, '/dsiot/edge.dev_i', 'n_inu') === 1;
    if (flag === '01' && (hz > 0 || Number.isNaN(hz)) && exclusive) {
      return 'running';
    }
    return undefined;
  }

  public supportsFeature(feature: DaikinFeature): boolean {
    const property = FEATURE_PROPERTY[feature];
    return property !== undefined
      && this.extractObject(this._Response, property.fr, `${STATUS_ROOT[property.fr]}/${property.group}/${property.pn}`) !== undefined;
  }

  public getFeature(feature: DaikinFeature): boolean {
    const property = FEATURE_PROPERTY[feature];
    return property !== undefined
      && this.extractValue(this._Response, property.fr, `${STATUS_ROOT[property.fr]}/${property.group}/${property.pn}`) === '01';
  }

  public async setFeature(feature: DaikinFeature, on: boolean): Promise<boolean> {
    const property = FEATURE_PROPERTY[feature];
    if (!property || !this.supportsFeature(feature)) {
      this.log.debug(`Daikin - setFeature(${feature}, ${on}): not supported by '${this._IP}'`);
      return false;
    }
    return await this.sendWrites([{
      fr: property.fr,
      pch: [{ pn: property.group, pch: [{ pn: property.pn, pv: on ? '01' : '00' }] }],
    }]);
  }

  public getMotionDetection(): boolean {
    return this.extractValue(this._Response, '/dsiot/edge/adr_0100.dgc_status', 'e_1002/e_3003/p_27') === '01';
  }

  public async setMotionDetection(bEnable: boolean): Promise<boolean> {

      const command = [{"pn": "e_3003", "pch": [{"pn": "p_27", "pv": bEnable ? '01':'00'}]}];
      return await this.sendCommand(command);

  }

  public async setPowerStatus(power: boolean): Promise<boolean> {

    // p_2D is the operation-type flag the official app sends with every write: '00' power
    // on, '01' power off, '02' a setting change. A network stop does not start the post-stop
    // mould-proof dry cycle, which the IR remote's stop does (tried p_2D '01' and '04', and
    // toggling e_3003/p_4D, labelled "Mold proof" by another project, after the stop; the
    // cycle shows as indoor fan speed e_2028/p_03 while the power is off).
    const operate = power ? CLIMATE_OPERATE_ON : CLIMATE_OPERATE_OFF;
    const command = [{"pn": "e_3003", "pch": [{"pn": "p_2D", "pv": operate }]}, {"pn": "e_A002","pch": [{"pn": "p_01", "pv": power ? '01':'00'}]}];
    return await this.sendCommand(command);

  }

  public async setOperationMode(mode: string): Promise<boolean> {

    const command = [{"pn": "e_3003", "pch": [{"pn": "p_2D", "pv": CLIMATE_OPERATE_SETTING}]}, {"pn": "e_3001","pch": [{"pn": "p_01", "pv": mode}]}];
    return await this.sendCommand(command);

  }

  public async setTargetTemperature(temperature: number): Promise<boolean> {

    const mode = this.getOperationMode();

    const pn = TARGET_TEMP_PN_BY_MODE[mode];

    if(!pn) {
      return false;
    }

    // Some units have no setpoint of their own in Auto (no p_1D, e.g. the
    // Urusara X). Writing it anyway would be acknowledged and ignored.
    if(this.extractObject(this._Response, INDOOR_STATUS, 'e_1002/e_3001/' + pn) === undefined) {
      if(!this._missingSetpointLogged) {
        this._missingSetpointLogged = true;
        this.log.warn(`Daikin: ${this._IP}: the unit has no ${this.getOperationModeName()} setpoint (${pn}), so its target temperature cannot be set in this mode.`);
      }
      return false;
    }

    // Half-degree steps as a whole hex byte ('2D' = 22.5 °C).
    const pv = Math.round(temperature * 2).toString(16).padStart(2, '0');

    const command = [{"pn": "e_3003", "pch": [{"pn": "p_2D", "pv": CLIMATE_OPERATE_SETTING}]}, {"pn": "e_3001","pch": [{"pn": pn, "pv": pv}]}];

    if(mode === CLIMATE_MODE_COOLING) {
      this.pushObject(command, 'e_3001', {"pn": "p_0B", "pv": '0A'});
      this.pushObject(command, 'e_3001', {"pn": "p_0C", "pv": '01'});

    }

    return await this.sendCommand(command);

  }

  public async setFanSpeed(speed: string): Promise<boolean> {

    const mode = this.getOperationMode();

    const pn = FAN_SPEED_PN_BY_MODE[mode] ?? FAN_SPEED_PN_DEFAULT;

    const command = [{"pn": "e_3003", "pch": [{"pn": "p_2D", "pv": CLIMATE_OPERATE_SETTING}]}, {"pn": "e_3001","pch": [{"pn": pn, "pv": speed}]}];
    return await this.sendCommand(command);
  }

  public extractValue(responsesData: object, fr: string, path: string): any | undefined {

    const element = this.extractObject(responsesData, fr, path);

    return element ? element['pv'] : undefined;
  }

  // The leaf node (`pv`, plus `md` when queried) at a `/`-separated `pn` path
  // below the response for `fr`. Each segment must match at its own level: a
  // missing node (not every unit has every property) ends the walk rather
  // than matching the next segment one level up. Nodes without a `pn` or
  // `pch`, which some firmwares send, are skipped.
  public extractObject(responsesData: object, fr: string, path: string): object | undefined {

    const responses = responsesData ? responsesData['responses'] : undefined;

    if(!Array.isArray(responses)) {
      this.log.debug('Daikin - extractObject(): Error: No responses object found');
      return undefined;
    }

    let level = responses.find((response) => response && response['fr'] === fr)?.['pc']?.['pch'];
    const keys = path.split('/');

    for(let i = 0; i < keys.length && Array.isArray(level); i++) {

      const element = level.find((child) => child && child['pn'] === keys[i]);

      if(element === undefined) {
        break;
      }

      if(i === keys.length - 1) {
        return 'pv' in element ? element : undefined;
      }

      level = element['pch'];
    }

    this.log.debug('Daikin - extractValue(): Error: No value found for path:' + path);

    return undefined;
  }

  // const command = [{"pn": "e_3003", "pch": [{"pn": "p_2D", "pv": CLIMATE_OPERATE_SETTING}]}, {"pn": "e_3001","pch": [{"pn": pn, "pv": speed}]}];

  public pushObject(jsonData: Object, pn: string, obj: object): object | undefined {

    try{

      for(const i in jsonData) {
        const currentObject = jsonData[i];
        if (currentObject['pn'] === pn && currentObject.hasOwnProperty('pch')) {
          currentObject['pch'].push(obj);
          return jsonData;
        }
      }


    }catch (e) {
      this.log.debug('Daikin - pushObject(): Error:' + e);
    }

    return undefined;



  }

  // A climate setting: elements below e_1002 of the indoor unit.
  protected async sendCommand(command: object[]): Promise<boolean> {
    return await this.sendWrites([{ fr: INDOOR_STATUS, pch: command }]);
  }

  // One request per status resource, all in one multireq; fails when any
  // of them is refused (each reply carries its own rsc).
  protected async sendWrites(writes: StatusWrite[]): Promise<boolean> {

    const param = {"requests": writes.map((write) =>
      ({"op": 3, "to": write.fr, "pc": {"pn": "dgc_status", "pch": [{"pn": STATUS_ROOT[write.fr], "pch": write.pch}]}}))};

    try{

      const response = await this.post(JSON.stringify(param));
      const refusals = writes
        .map((write) => ({ write, rsc: writeResult(response.data, write.fr) }))
        .filter(({ rsc }) => isRefused(rsc));

      if(response.status !== 200) {
        this.log.debug(`Daikin - sendCommand('${this._IP}'): '${JSON.stringify(param)} ' : Error: Invalid response status code: '${response.status}'`);
      }
      else if(refusals.length > 0) {
        for (const { write, rsc } of refusals) {
          this.log.warn(`Daikin: ${this._IP}: the unit refused the command (rsc ${rsc}): ${JSON.stringify(write.pch)}`);
        }
      }
      else {
        this.log.debug(`Daikin - sendCommand('${this._IP}'):  '${JSON.stringify(param)} ' : Response: '${JSON.stringify(response.data)}'`);
      }

      // The command answers once the unit has acknowledged it, without
      // waiting for the status read that follows (issue #23): that is a
      // second round trip to an adapter that may be slow just then.
      if(response.status === 200) {
        this.applyWrites(writes.filter((write) => !refusals.some((refusal) => refusal.write === write)));
      }
      this.refreshAfterWrite();

      return response.status === 200 && refusals.length === 0;

    }
    catch(e) {
      this.log.debug(`Daikin - sendCommand('${this._IP}'): Error: '${e}'`);
    }

    return false;


  }

  // Puts acknowledged values into the cached status, so the getters, and the
  // next command (e.g. a setpoint for the mode just set), see them before the
  // status read that follows the write comes back.
  private applyWrites(writes: StatusWrite[]) {
    if(writes.length === 0) {
      return;
    }
    const responses = this._Response ? this._Response['responses'] : undefined;
    for(const write of writes) {
      const status = Array.isArray(responses) ? responses.find((entry) => entry && entry['fr'] === write.fr) : undefined;
      const root = status?.['pc']?.['pch'];
      const element = Array.isArray(root) ? root.find((child) => child && child['pn'] === STATUS_ROOT[write.fr]) : undefined;
      applyPch(element?.['pch'], write.pch);
    }
    this._writeSeq++;
  }

  // Reads the status after writes, in the background; the reply reaches
  // the accessories through the status callbacks. Writes arriving while a
  // read runs get one more read, not one each.
  private refreshAfterWrite() {
    if(this._refreshRunning) {
      this._refreshAgain = true;
      return;
    }
    this._refreshRunning = true;
    void (async () => {
      try {
        do {
          this._refreshAgain = false;
          await this.fetchDeviceStatus(true);
        } while(this._refreshAgain);
      }
      catch(e) {
        this.log.debug(`Daikin - refreshAfterWrite('${this._IP}'): Error: '${e}'`);
      }
      finally {
        this._refreshRunning = false;
      }
    })();
  }

}



const FETCH_ATTEMPTS = 3;
const FETCH_RETRY_DELAY_MS = 2000;

export class DaikinLocalAPI {

  private _devices: DaikinDevice[];

  constructor(
    private readonly log: DaikinPlatformLogger,
  ) {

    this._devices = [];

  }

  // climateKeys maps a configured IP (exactly as written in climateIPs, port
  // included) to the 13-digit key of a secure BRP072C adapter.
  public async fetchDevices(climateIPs:string[], climateKeys?: Record<string, string>): Promise<DaikinDevice[]> {

    this.log.debug('Daikin: fetchDevices()');
    this._devices = [];

    for(const ip of climateIPs) {

      const daikinDevice = await this.detectDeviceWithRetry(ip, climateKeys ? climateKeys[ip] : undefined);

      if(daikinDevice) {
        this.log.info(`Daikin: ${ip} detected as ${daikinDevice.getProtocolName()} device '${daikinDevice.getDeviceName()}'.`);
        this._devices.push(daikinDevice);
      }
      else {
        this.log.error(`Daikin: device at ${ip} did not respond after ${FETCH_ATTEMPTS} attempts - skipping.`);
      }

    }

    return this._devices;
  }

  // Probe order mirrors pydaikin's factory: the newer /dsiot JSON protocol
  // first, then the legacy BRP069 query-string protocol. When the user
  // configured a key for the IP, the secure BRP072C candidate goes first but
  // the others stay as fallback, so a key entered for the wrong unit is
  // simply ignored. A device that is briefly unreachable at startup (e.g.
  // still booting) would otherwise be dropped until Homebridge restarts;
  // retry a few times first.
  private async detectDeviceWithRetry(ip: string, key?: string): Promise<DaikinDevice | undefined> {

    for(let attempt = 1; attempt <= FETCH_ATTEMPTS; attempt++) {

      const candidates: DaikinDevice[] = [
        new DaikinDsiotDevice(ip, this.log),
        new DaikinBRP069Device(ip, this.log),
        new DaikinAirBaseDevice(ip, this.log),
      ];

      // A configured key is a BRP072C key (13 digits; digits only, so a
      // mistyped one still reaches the BRP072C error) or a SkyFi password,
      // tried first unless it is all digits and then last.
      if(key && /^\d+$/.test(key)) {
        candidates.unshift(new DaikinBRP072CDevice(ip, this.log, key));
        candidates.push(new DaikinSkyFiDevice(ip, this.log, key));
      }
      else if(key) {
        candidates.unshift(new DaikinSkyFiDevice(ip, this.log, key));
      }

      for(const candidate of candidates) {

        if(!(await candidate.probe())) {
          // Visible on the first pass only, so users can see which protocols
          // were ruled out without the retries tripling the noise.
          if(attempt === 1) {
            this.log.info(`Daikin: ${ip} does not answer the ${candidate.getProtocolName()} protocol.`);
          }
          continue;
        }

        if(await candidate.fetchDeviceStatus(true)) {
          return candidate;
        }

        this.log.info(`Daikin: ${ip} answers the ${candidate.getProtocolName()} probe but the full status query failed - not a ${candidate.getProtocolName()} device.`);
      }

      if(attempt < FETCH_ATTEMPTS) {
        await new Promise(resolve => setTimeout(resolve, FETCH_RETRY_DELAY_MS));
      }
    }

    return undefined;
  }

}
