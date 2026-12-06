import axios from 'axios';

import {
  DaikinCapability,
  DaikinDevice,
  DaikinFeature,
  EnergyHistory,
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

import {
  USER_AGENT,
  REQUEST_TIMEOUT_MS
} from './const';

// Legacy query-string protocol spoken by BRP069xx / built-in WiFi adapters
// (firmware < 2.8.0). This is the same protocol Home Assistant's pydaikin
// DaikinBRP069 class implements; endpoint names and set semantics follow
// https://github.com/fredrike/pydaikin (daikin_brp069.py).
export const RESOURCE_BASIC_INFO = 'common/basic_info';
export const RESOURCE_CONTROL_INFO = 'aircon/get_control_info';
export const RESOURCE_SENSOR_INFO = 'aircon/get_sensor_info';
export const RESOURCE_MODEL_INFO = 'aircon/get_model_info';
export const RESOURCE_SET_CONTROL = 'aircon/set_control_info';
const RESOURCE_SET_SPECIAL_MODE = 'aircon/set_special_mode';
const RESOURCE_SET_LED = 'common/set_led';
const RESOURCE_DEMAND_CONTROL = 'aircon/get_demand_control';
const RESOURCE_SET_DEMAND_CONTROL = 'aircon/set_demand_control';
const RESOURCE_WEEK_POWER = 'aircon/get_week_power';
const RESOURCE_YEAR_POWER = 'aircon/get_year_power';
const RESOURCE_DATETIME = 'common/get_datetime';
const RESOURCE_NOTIFY_DATETIME = 'common/notify_date_time';

// basic_info and model_info never change; fetched once and kept in _Response.
const STATIC_RESOURCES = [RESOURCE_BASIC_INFO, RESOURCE_MODEL_INFO];
const INFO_RESOURCES = [RESOURCE_CONTROL_INFO, RESOURCE_SENSOR_INFO];

// Special modes in get_control_info's `adv`, '/'-joined ('2/13' = Powerful
// with Streamer); set through set_special_mode — Powerful and Econo by
// spmode_kind, Streamer by its own flag (pydaikin's set_advanced_mode and
// set_streamer). Units whose control info has `adv` support them (the
// model_info en_spmode flag is not reliable: 0 on units reporting adv=13).
const ADV_CODE_BY_FEATURE: Partial<Record<DaikinFeature, string>> = {
  powerful: '2',
  econo: '12',
  streamer: '13',
};
const SPMODE_KIND_BY_FEATURE: Partial<Record<DaikinFeature, string>> = {
  powerful: '1',
  econo: '2',
};

// Demand control caps are set in steps of 5 %.
const DEMAND_LIMIT_STEP = 5;

// A set_control_info is built from these get_control_info fields; without
// them a command would carry e.g. mode=undefined.
const REQUIRED_CONTROL_KEYS = ['pow', 'mode', 'stemp'];

// `ret` of a set_* request the unit refuses because of a value.
const RET_PARAM_NG = 'PARAM NG';

// Some units only take whole-degree setpoints and answer a half degree with
// PARAM NG (as pydaikin found). Whole degrees strictly between these are
// valid in cool, heat and auto alike, so a half degree refused in there is
// refused for being a half degree, not for its range.
const WHOLE_DEGREE_RETRY_RANGE = [18, 30];

// Legacy `mode` codes: 0/1/7 = auto variants, 2 = dry, 3 = cool, 4 = heat, 6 = fan.
const CLIMATE_MODE_BY_BRP069_MODE: Record<string, string> = {
  '0': CLIMATE_MODE_AUTO,
  '1': CLIMATE_MODE_AUTO,
  '7': CLIMATE_MODE_AUTO,
  '2': CLIMATE_MODE_DEHUMIDIFY,
  '3': CLIMATE_MODE_COOLING,
  '4': CLIMATE_MODE_HEATING,
  '6': CLIMATE_MODE_FAN,
};

const BRP069_MODE_BY_CLIMATE_MODE: Record<string, string> = {
  [CLIMATE_MODE_AUTO]: '0',
  [CLIMATE_MODE_DEHUMIDIFY]: '2',
  [CLIMATE_MODE_COOLING]: '3',
  [CLIMATE_MODE_HEATING]: '4',
  [CLIMATE_MODE_FAN]: '6',
};

// Per-mode target-temperature memory keys inside get_control_info
// (dt1 = auto, dt2 = dry, dt3 = cool, dt4 = heat; fan mode has no temperature).
const TARGET_TEMP_KEY_BY_MODE: Record<string, string> = {
  [CLIMATE_MODE_AUTO]: 'dt1',
  [CLIMATE_MODE_DEHUMIDIFY]: 'dt2',
  [CLIMATE_MODE_COOLING]: 'dt3',
  [CLIMATE_MODE_HEATING]: 'dt4',
};

// Legacy `f_rate` codes: A = auto, B = silent, 3..7 = levels 1-5.
const F_RATE_BY_FAN_SPEED_CODE: Record<string, string> = {
  [CLIMATE_FAN_SPEED_AUTO]: 'A',
  [CLIMATE_FAN_SPEED_SLIENT]: 'B',
  [CLIMATE_FAN_SPEED_1]: '3',
  [CLIMATE_FAN_SPEED_2]: '4',
  [CLIMATE_FAN_SPEED_3]: '5',
  [CLIMATE_FAN_SPEED_4]: '6',
  [CLIMATE_FAN_SPEED_5]: '7',
};

const FAN_SPEED_CODE_BY_F_RATE: Record<string, string> =
  Object.fromEntries(Object.entries(F_RATE_BY_FAN_SPEED_CODE).map(([code, rate]) => [rate, code]));

// The legacy API exposes no temperature-range metadata; these match the
// limits of the IR remotes / Daikin mobile app for BRP069-era units.
const COOLING_TEMP_RANGE = [18, 32];
const HEATING_TEMP_RANGE = [10, 30];
const AUTO_TEMP_RANGE = [18, 30];

export class DaikinBRP069Device extends DaikinDevice {

  // Wire-code lookup tables; DaikinAirBaseDevice overrides these since the
  // AirBase firmware uses different mode / memory-key numbering.
  protected readonly climateModeByDeviceMode: Record<string, string> = CLIMATE_MODE_BY_BRP069_MODE;
  protected readonly deviceModeByClimateMode: Record<string, string> = BRP069_MODE_BY_CLIMATE_MODE;
  protected readonly targetTempKeyByMode: Record<string, string> = TARGET_TEMP_KEY_BY_MODE;

  // Command waiting for the previous one to finish; settings sent meanwhile join it.
  private _pendingControl: { overrides: Record<string, string>; result: Promise<boolean> } | undefined;
  private _controlQueue: Promise<unknown> = Promise.resolve();

  // Setpoint resolution, learnt from setpoint changes (see applyControl):
  // 'half' once a half degree was taken and read back, 'whole' once one was
  // refused and the rounded value taken instead. Not persisted: after a
  // restart the first refused half degree is retried again.
  private _setpointStep: 'unknown' | 'half' | 'whole' = 'unknown';

  // Whether the unit reports its consumption history: probed once, with the
  // first query (see probeEnergy).
  private _energySupported: boolean | undefined;

  // A compressor frequency of 0 only counts as stopped once the unit was
  // seen reporting a running one: an adapter could report 0 for a reading
  // it does not have.
  private _compressorSeenRunning = false;

  // A command is four requests (read, set, then the status read-back) and
  // these adapters answer in ~100 ms; at 500 ms HomeKit gave up (issue #21).
  protected requestIntervalMs(): number {
    return 150;
  }

  public getProtocolName(): string {
    return 'BRP069 (legacy)';
  }

  public async probe(): Promise<boolean> {

    try {
      return await this.getResource(RESOURCE_BASIC_INFO) !== undefined;
    }
    catch(e) {
      this.logProbeFailure(e);
    }

    return false;
  }

  // Probing the wrong protocol is expected during discovery, so stay quiet by
  // default. DaikinBRP072CDevice overrides this to log at error level: its
  // probe only runs when the user configured a key for the IP, so a failure
  // there is a real problem the user must see.
  protected logProbeFailure(e: unknown): void {
    this.log.debug(`Daikin - probe('${this._IP}'): not a ${this.getProtocolName()} device: '${e}'`);
  }

  // Human-readable reason for a failed request: the HTTP status when the
  // device answered, otherwise the network/TLS error code and message.
  protected describeRequestError(e: unknown): string {

    if (axios.isAxiosError(e)) {

      if (e.response?.status !== undefined) {
        return `HTTP ${e.response.status}`;
      }

      return e.code !== undefined ? `${e.code}: ${e.message}` : e.message;
    }

    return `${e}`;
  }

  // Parses the `ret=OK,pow=1,name=%4c...`-style body into a key/value map,
  // `ret` included. Same tolerant regex as pydaikin's parse_response.
  protected parseFields(body: string): Record<string, string> {

    const values: Record<string, string> = {};

    for (const match of body.matchAll(/(\w+)=([^=]*)(?:,|$)/g)) {
      values[match[1]] = match[2];
    }

    return values;
  }

  // Transport override points: DaikinBRP072CDevice swaps these for HTTPS with
  // an X-Daikin-uuid header and a legacy-TLS agent, DaikinAirBaseDevice puts
  // every path under skyfi/; everything else is shared.
  protected getBaseUrl(): string {
    return `http://${this._IP}`;
  }

  protected resourcePath(path: string): string {
    return path;
  }

  protected getExtraHeaders(): Record<string, string> {
    return {};
  }

  protected getHttpsAgent(): unknown {
    return undefined;
  }

  // Raw GET for a resource; axios throws on non-2xx status codes.
  protected async requestResource(path: string, params?: Record<string, string>): Promise<any> {

    const query = params ? '?' + Object.entries(params)
      .map(([key, value]) => `${key}=${encodeURIComponent(value)}`)
      .join('&') : '';

    return this.request({
      method: 'get',
      url: `${this.getBaseUrl()}/${this.resourcePath(path)}${query}`,
      headers: {
        'User-Agent': USER_AGENT,
        ...this.getExtraHeaders(),
      },
      timeout: REQUEST_TIMEOUT_MS,
      responseType: 'text',
      // The adapter answers with text/plain (or no content type); keep the raw body.
      transformResponse: [(data) => data],
      httpsAgent: this.getHttpsAgent(),
    });
  }

  // All fields of a resource, `ret` included; undefined without a text body
  // with status 200. Throws (axios) on a non-2xx status.
  protected async getFields(path: string, params?: Record<string, string>): Promise<Record<string, string> | undefined> {

    const response = await this.requestResource(path, params);

    if (response.status !== 200 || typeof response.data !== 'string') {
      this.log.debug(`Daikin - getResource('${this._IP}', '${path}'): Error: Invalid response status code: '${response.status}'`);
      return undefined;
    }

    return this.parseFields(response.data);
  }

  // A resource's fields, or undefined when the request failed or the unit
  // rejected it (`ret` missing or not OK).
  protected async getResource(path: string, params?: Record<string, string>): Promise<Record<string, string> | undefined> {

    const values = await this.getFields(path, params);

    if (values !== undefined && values['ret'] !== 'OK') {
      this.log.debug(`Daikin - getResource('${this._IP}', '${path}'): Error: device rejected request: 'ret=${values['ret']}'`);
      return undefined;
    }

    return values;
  }

  protected async _doQuery(): Promise<any> {

    const resources = [...INFO_RESOURCES];

    // Static resources only need to be fetched once per device object.
    for (const resource of STATIC_RESOURCES) {
      if (this._Response[resource] === undefined) {
        resources.unshift(resource);
      }
    }

    for (const resource of resources) {

      let values: Record<string, string> | undefined;
      let status: number | undefined;
      let failure = 'device rejected the request';

      try {
        values = await this.getResource(resource);
      }
      catch(e) {
        // axios throws on non-2xx responses, so 404s from units that don't
        // serve a resource land here rather than in getResource.
        status = axios.isAxiosError(e) ? e.response?.status : undefined;
        failure = this.describeRequestError(e);
      }

      if (values === undefined) {

        // model_info is optional (some adapters report NOTSUPPORT or 404 it); everything else is required.
        if (resource === RESOURCE_MODEL_INFO) {
          this._Response[resource] = {};
          continue;
        }

        this.log.error(`Daikin: ${this._IP}: request for '/${resource}' failed (${failure}).`);

        // A unit that answers basic_info over plain HTTP but 404s the aircon
        // endpoints is almost certainly a secure BRP072C-style adapter (the
        // ones paired with the Daikin Comfort Control app): those only serve
        // the control endpoints over HTTPS after registering the adapter key.
        if (resource === RESOURCE_CONTROL_INFO && status === 404 && this._Response[RESOURCE_BASIC_INFO] !== undefined) {
          this.logSecureAdapterHint();
        }

        return undefined;
      }

      this._Response[resource] = values;
    }

    // Optional resources: a failure drops the feature, never the query.
    for (const resource of this.optionalResources()) {
      try {
        this._Response[resource] = await this.getResource(resource);
      }
      catch(e) {
        this.log.debug(`Daikin - queryDevice('${this._IP}'): optional '/${resource}' failed: ${this.describeRequestError(e)}`);
        this._Response[resource] = undefined;
      }
    }

    if (this.getNumber(RESOURCE_SENSOR_INFO, 'cmpfreq') > 0) {
      this._compressorSeenRunning = true;
    }

    this._lastUpdateTimestamp = Date.now();

    return this._Response;
  }

  // Resources read with every query when the unit has the feature.
  protected optionalResources(): string[] {
    return this.getValue(RESOURCE_MODEL_INFO, 'dmnd') === '1' ? [RESOURCE_DEMAND_CONTROL] : [];
  }

  public async prepareEnergy(): Promise<void> {
    if (this._energySupported === undefined) {
      this._energySupported = await this.probeEnergy();
    }
  }

  // Whether the unit answers the consumption history: undefined when it
  // could not be reached, so the next launch asks again. A refusal (ret not
  // OK, an HTTP error status) is an answer. DaikinAirBaseDevice overrides
  // this: its firmware has no power endpoints.
  protected async probeEnergy(): Promise<boolean | undefined> {
    try {
      const history = await this.readEnergyHistory();
      this.log.debug(`Daikin - prepareEnergy('${this._IP}'): energy history ${history ? '' : 'not '}available`);
      return history !== undefined;
    }
    catch(e) {
      this.log.debug(`Daikin - prepareEnergy('${this._IP}'): ${this.describeRequestError(e)}`);
      return axios.isAxiosError(e) && e.response !== undefined ? false : undefined;
    }
  }

  public isCapabilityKnown(capability: DaikinCapability): boolean {
    switch (capability) {
      case 'energy':
        return this._energySupported !== undefined;
      // model_info is stored empty when its read fails, so only an explicit
      // dmnd decides; with dmnd=1, the demand control read must have answered.
      case 'demandControl': {
        const dmnd = this.getValue(RESOURCE_MODEL_INFO, 'dmnd');
        return dmnd !== undefined && (dmnd !== '1' || this._Response[RESOURCE_DEMAND_CONTROL] !== undefined);
      }
      default:
        return true;
    }
  }

  // Guidance shown when the plain-HTTP BRP069 probe matched but the control
  // endpoints 404 — the signature of a secure BRP072C adapter. Overridden to
  // a no-op by DaikinBRP072CDevice, where the message would be misleading.
  protected logSecureAdapterHint(): void {
    this.log.info(`Daikin: ${this._IP}: the unit answers '/${RESOURCE_BASIC_INFO}' but not '/${RESOURCE_CONTROL_INFO}' over plain HTTP. If the unit answers on HTTPS (port 443), it is a secure BRP072C-style adapter: add its 13-digit key (printed on the adapter sticker) to 'climateKeys' in the plugin settings. If port 443 does not answer, it is a cloud-only unit (e.g. BRP069C4x/C8x, US ATMOSPHERA built-in WiFi) with no local control API, which no LAN-based plugin can support — see the README's 'Cloud-only units' section.`);
  }

  protected getValue(resource: string, key: string): string | undefined {
    const values = this._Response[resource];
    return values ? values[key] : undefined;
  }

  protected getNumber(resource: string, key: string): number {
    const raw = this.getValue(resource, key);
    // Unavailable readings come back as '-' or '--'; parseFloat turns those into NaN.
    return raw === undefined ? NaN : parseFloat(raw);
  }

  public getMacAddress(): string {
    return this.getValue(RESOURCE_BASIC_INFO, 'mac') ?? '';
  }

  public getSSID(): string {
    return this.getValue(RESOURCE_BASIC_INFO, 'ssid1') ?? this.getValue(RESOURCE_BASIC_INFO, 'ssid') ?? '';
  }

  public getDeviceName(): string {

    const name = this.getValue(RESOURCE_BASIC_INFO, 'name');

    if (name === undefined) {
      return '';
    }

    // The adapter percent-encodes the name (e.g. '%4c%69%76...').
    try {
      return decodeURIComponent(name);
    }
    catch(e) {
      return name;
    }
  }

  public getDeviceReg(): string {
    return this.getValue(RESOURCE_BASIC_INFO, 'reg') ?? '';
  }

  public getDeviceType(): string {

    const model = this.getValue(RESOURCE_MODEL_INFO, 'model');

    if (model && model !== 'NOTSUPPORT') {
      return model;
    }

    return this.getValue(RESOURCE_BASIC_INFO, 'type') ?? '';
  }

  public getFirmwareVersion(): string {
    // Reported as e.g. '1_2_51'.
    return (this.getValue(RESOURCE_BASIC_INFO, 'ver') ?? '').replace(/_/g, '.');
  }

  public getPowerStatus(): boolean {
    return this.getValue(RESOURCE_CONTROL_INFO, 'pow') === '1';
  }

  public getIndoorTemperature(): number {
    return this.getNumber(RESOURCE_SENSOR_INFO, 'htemp');
  }

  public getIndoorHumidity(): number {
    const humidity = this.getNumber(RESOURCE_SENSOR_INFO, 'hhum');
    return Number.isFinite(humidity) ? humidity : 0;
  }

  public supportsIndoorHumidity(): boolean {
    return Number.isFinite(this.getNumber(RESOURCE_SENSOR_INFO, 'hhum'));
  }

  public getOutdoorTemperature(): number {
    return this.getNumber(RESOURCE_SENSOR_INFO, 'otemp');
  }

  public supportsOutdoorTemperature(): boolean {
    return this.getValue(RESOURCE_SENSOR_INFO, 'otemp') !== undefined;
  }

  public getOperationMode(): string {

    const mode = this.getValue(RESOURCE_CONTROL_INFO, 'mode');

    return (mode !== undefined ? this.climateModeByDeviceMode[mode] : undefined) ?? CLIMATE_MODE_AUTO;
  }

  // The legacy API has no per-mode capability metadata; every BRP069-era unit
  // handles auto/cool/heat/dry/fan, only humidify is out of reach.
  public supportsOperationMode(mode: string): boolean {
    return this.deviceModeByClimateMode[mode] !== undefined;
  }

  public getTargetTemperatureWithMode(mode: string): number {

    const key = this.targetTempKeyByMode[mode];

    if (!key) {
      this.log.debug(`Daikin - getTargetTemperatureWithMode(): Error: Invalid mode: '${mode}'`);
      return 0;
    }

    const memorized = this.getNumber(RESOURCE_CONTROL_INFO, key);

    if (Number.isFinite(memorized)) {
      return memorized;
    }

    // Fall back to the live target; 'M' (dry) and '--' (fan) stay NaN -> 0.
    const stemp = this.getNumber(RESOURCE_CONTROL_INFO, 'stemp');

    return Number.isFinite(stemp) ? stemp : 0;
  }

  public getTargetTemperature(): number {

    const stemp = this.getNumber(RESOURCE_CONTROL_INFO, 'stemp');

    if (Number.isFinite(stemp)) {
      return stemp;
    }

    return this.getTargetTemperatureWithMode(this.getOperationMode());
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

    const rate = this.getValue(RESOURCE_CONTROL_INFO, 'f_rate');

    return (rate !== undefined ? FAN_SPEED_CODE_BY_F_RATE[rate] : undefined) ?? CLIMATE_FAN_SPEED_AUTO;
  }

  // Vane swing. Most units report the combined `f_dir` (0 = off, 1 = vertical,
  // 2 = horizontal, 3 = 3D); Australian Alira X units use the split
  // `f_dir_ud`/`f_dir_lr` keys ('S' = swing, '0' = off) instead. Like pydaikin,
  // presence of the key in get_control_info is the capability signal — the
  // combined f_dir cannot tell the axes apart, so it advertises both.
  public supportsSwingVertical(): boolean {
    return this.getValue(RESOURCE_CONTROL_INFO, 'f_dir_ud') !== undefined
      || this.getValue(RESOURCE_CONTROL_INFO, 'f_dir') !== undefined;
  }

  public supportsSwingHorizontal(): boolean {
    return this.getValue(RESOURCE_CONTROL_INFO, 'f_dir_lr') !== undefined
      || this.getValue(RESOURCE_CONTROL_INFO, 'f_dir') !== undefined;
  }

  public getSwingVertical(): boolean {

    const ud = this.getValue(RESOURCE_CONTROL_INFO, 'f_dir_ud');

    if (ud !== undefined) {
      return ud === 'S';
    }

    const dir = this.getValue(RESOURCE_CONTROL_INFO, 'f_dir');

    return dir === '1' || dir === '3';
  }

  public getSwingHorizontal(): boolean {

    const lr = this.getValue(RESOURCE_CONTROL_INFO, 'f_dir_lr');

    if (lr !== undefined) {
      return lr === 'S';
    }

    const dir = this.getValue(RESOURCE_CONTROL_INFO, 'f_dir');

    return dir === '2' || dir === '3';
  }

  public async setSwing(vertical: boolean, horizontal: boolean): Promise<boolean> {

    if (this.getValue(RESOURCE_CONTROL_INFO, 'f_dir_ud') !== undefined
      || this.getValue(RESOURCE_CONTROL_INFO, 'f_dir_lr') !== undefined) {
      return await this.sendControl({
        'f_dir_ud': vertical ? 'S' : '0',
        'f_dir_lr': horizontal ? 'S' : '0',
      });
    }

    if (this.getValue(RESOURCE_CONTROL_INFO, 'f_dir') === undefined) {
      this.log.debug(`Daikin - setSwing(${vertical}, ${horizontal}): not supported by '${this._IP}'`);
      return false;
    }

    return await this.sendControl({ 'f_dir': String((vertical ? 1 : 0) + (horizontal ? 2 : 0)) });
  }

  public async setPowerStatus(power: boolean): Promise<boolean> {
    // pydaikin keeps the current mode when powering off; some units reject a bare pow=0 otherwise.
    return await this.sendControl({ 'pow': power ? '1' : '0' });
  }

  public async setOperationMode(mode: string): Promise<boolean> {

    const deviceMode = this.deviceModeByClimateMode[mode];

    if (deviceMode === undefined) {
      this.log.debug(`Daikin - setOperationMode(): Error: unsupported mode: '${mode}'`);
      return false;
    }

    // Selecting a mode implies powering on, matching pydaikin's set() semantics.
    return await this.sendControl({ 'mode': deviceMode, 'pow': '1' });
  }

  public async setTargetTemperature(temperature: number): Promise<boolean> {

    // The unit expects half-degree steps formatted with one decimal, e.g.
    // '25.0'; whole degrees (rounded half up) once it refused a half degree.
    const step = this._setpointStep === 'whole' ? 1 : 0.5;
    const stemp = (Math.round(temperature / step) * step).toFixed(1);

    return await this.sendControl({ 'stemp': stemp });
  }

  public async setFanSpeed(speed: string): Promise<boolean> {

    const rate = F_RATE_BY_FAN_SPEED_CODE[speed];

    if (rate === undefined) {
      this.log.debug(`Daikin - setFanSpeed(): Error: unsupported speed: '${speed}'`);
      return false;
    }

    return await this.sendControl({ 'f_rate': rate });
  }

  // Compressor frequency (sensor_info cmpfreq): 0 = stopped. A running one
  // is not reported: nothing says whether the outdoor unit serves other
  // indoor units too.
  public getCompressorState(): 'running' | 'stopped' | undefined {
    return this._compressorSeenRunning && this.getNumber(RESOURCE_SENSOR_INFO, 'cmpfreq') === 0 ? 'stopped' : undefined;
  }

  // Special modes (control info `adv`) and the adapter's status light
  // (basic_info `led`, on adapters whose light can be switched).
  public supportsFeature(feature: DaikinFeature): boolean {
    if (feature === 'led') {
      return this.getValue(RESOURCE_BASIC_INFO, 'led') !== undefined;
    }
    return ADV_CODE_BY_FEATURE[feature] !== undefined && this.getValue(RESOURCE_CONTROL_INFO, 'adv') !== undefined;
  }

  public getFeature(feature: DaikinFeature): boolean {
    if (feature === 'led') {
      return this.getValue(RESOURCE_BASIC_INFO, 'led') === '1';
    }
    const code = ADV_CODE_BY_FEATURE[feature];
    return code !== undefined && (this.getValue(RESOURCE_CONTROL_INFO, 'adv') ?? '').split('/').includes(code);
  }

  public async setFeature(feature: DaikinFeature, on: boolean): Promise<boolean> {

    if (!this.supportsFeature(feature)) {
      this.log.debug(`Daikin - setFeature(${feature}, ${on}): not supported by '${this._IP}'`);
      return false;
    }

    const value = on ? '1' : '0';
    const kind = SPMODE_KIND_BY_FEATURE[feature];
    const [path, params] = feature === 'led' ? [RESOURCE_SET_LED, { 'led': value }]
      : kind !== undefined ? [RESOURCE_SET_SPECIAL_MODE, { 'spmode_kind': kind, 'set_spmode': value }]
        : [RESOURCE_SET_SPECIAL_MODE, { 'en_streamer': value }];

    const ok = await this.sendSetting(path, params);

    // basic_info is only read once: keep its LED state in step.
    if (ok && feature === 'led' && this._Response[RESOURCE_BASIC_INFO]) {
      this._Response[RESOURCE_BASIC_INFO]['led'] = value;
    }

    return ok;
  }

  // Demand control (model_info dmnd=1): get_demand_control's en_demand and
  // max_pow (percent). Switching it off resets the cap to 100 %, so it is
  // switched on together with a cap, in manual mode (mode 0).
  public supportsDemandControl(): boolean {
    return this.getValue(RESOURCE_DEMAND_CONTROL, 'en_demand') !== undefined;
  }

  public isDemandControlOn(): boolean {
    return this.getValue(RESOURCE_DEMAND_CONTROL, 'en_demand') === '1';
  }

  public getDemandLimit(): number {
    const limit = this.getNumber(RESOURCE_DEMAND_CONTROL, 'max_pow');
    return Number.isFinite(limit) ? limit : 100;
  }

  public async setDemandControl(on: boolean, percent?: number): Promise<boolean> {

    if (!this.supportsDemandControl()) {
      this.log.debug(`Daikin - setDemandControl(${on}, ${percent}): not supported by '${this._IP}'`);
      return false;
    }

    if (!on) {
      return await this.sendSetting(RESOURCE_SET_DEMAND_CONTROL, { 'en_demand': '0' });
    }

    const wanted = percent ?? this.getDemandLimit();
    const limit = Math.min(100, Math.max(DEMAND_LIMIT_STEP, Math.round(wanted / DEMAND_LIMIT_STEP) * DEMAND_LIMIT_STEP));

    return await this.sendSetting(RESOURCE_SET_DEMAND_CONTROL, { 'en_demand': '1', 'mode': '0', 'max_pow': String(limit) });
  }

  // A one-shot set_* request outside set_control_info: true on ret=OK, a
  // refusal is logged; the status is read back either way.
  private async sendSetting(path: string, params: Record<string, string>): Promise<boolean> {

    try {
      const ret = (await this.getFields(path, params))?.['ret'] ?? '';

      if (ret === 'OK') {
        this.log.debug(`Daikin - ${path}('${this._IP}'): '${JSON.stringify(params)}' : OK`);
      }
      else {
        this.log.warn(`Daikin: ${this._IP}: the unit refused the command (ret=${ret || 'missing'}): /${path} ${JSON.stringify(params)}`);
      }

      await this.fetchDeviceStatus(true);

      return ret === 'OK';
    }
    catch(e) {
      this.log.debug(`Daikin - ${path}('${this._IP}'): Error: '${e}'`);
    }

    return false;
  }

  public supportsEnergyMeasurement(): boolean {
    return this._energySupported === true;
  }

  // The consumption history: get_week_power (Wh per day, today last, plus
  // today's runtime) and get_year_power (kWh per month). The unit's day
  // boundary follows its own clock (get_datetime `cur`), so its UTC offset is
  // read off that. Adapters without a cloud connection never set their clock
  // and refuse the power requests until it is (sta=0); like pydaikin, the
  // clock is then set from the host, in UTC.
  public async fetchEnergyHistory(): Promise<EnergyHistory | undefined> {

    try {
      return await this.readEnergyHistory();
    }
    catch(e) {
      this.log.debug(`Daikin - fetchEnergyHistory('${this._IP}'): Error: '${this.describeRequestError(e)}'`);
    }

    return undefined;
  }

  // fetchEnergyHistory, throwing request errors.
  private async readEnergyHistory(): Promise<EnergyHistory | undefined> {

    // An adapter without a clock endpoint still has its history, dated in
    // the host's time zone.
    const readClock = () => this.getResource(RESOURCE_DATETIME, { 'cur': '' }).catch((e) => {
      if (axios.isAxiosError(e) && e.response !== undefined) {
        return undefined;
      }
      throw e;
    });

    let clock = await readClock();

    if (clock?.['sta'] === '0') {
      const now = new Date();
      const pad = (n: number) => String(n).padStart(2, '0');
      this.log.info(`Daikin: ${this._IP}: the adapter's clock is not set (it reports no energy without one); setting it from this host.`);
      await this.getResource(RESOURCE_NOTIFY_DATETIME, {
        'date': `${now.getUTCFullYear()}/${pad(now.getUTCMonth() + 1)}/${pad(now.getUTCDate())}`,
        'zone': 'GMT',
        'time': `${pad(now.getUTCHours())}:${pad(now.getUTCMinutes())}:${pad(now.getUTCSeconds())}`,
      });
      clock = await readClock();
    }

    const week = await this.getResource(RESOURCE_WEEK_POWER);
    const dailyWh = this.numberList(week?.['datas']);

    if (!week || dailyWh.length === 0) {
      this.log.debug(`Daikin - fetchEnergyHistory('${this._IP}'): no week power data`);
      return undefined;
    }

    const year = await this.getResource(RESOURCE_YEAR_POWER);

    return {
      todayRuntimeMinutes: parseInt(week['today_runtime'] ?? '', 10) || 0,
      dailyWh,
      thisYearKWh: this.numberList(year?.['this_year']),
      previousYearKWh: this.numberList(year?.['previous_year']),
      utcOffsetMinutes: clock?.['sta'] !== '0' ? this.clockOffsetMinutes(clock?.['cur']) : undefined,
    };
  }

  // '5700/4000/...' -> [5700, 4000, ...]; [] when absent or not numeric.
  private numberList(value: string | undefined): number[] {
    const list = (value ?? '').split('/').map((entry) => parseFloat(entry));
    return list.every((entry) => Number.isFinite(entry)) && value ? list : [];
  }

  // The adapter clock's offset from UTC ('2023/8/27 21:54:1', its wall
  // time), rounded to 15 minutes; undefined when unreadable.
  private clockOffsetMinutes(cur: string | undefined): number | undefined {
    const match = /^(\d+)\/(\d+)\/(\d+) (\d+):(\d+):(\d+)$/.exec(cur ?? '');
    if (!match) {
      return undefined;
    }
    const [year, month, day, hour, minute, second] = match.slice(1).map((part) => parseInt(part, 10));
    const wall = Date.UTC(year, month - 1, day, hour, minute, second);
    const offset = Math.round((wall - Date.now()) / 900000) * 15;
    // A clock further off than any time zone is wrong, not a zone.
    return Math.abs(offset) <= 14 * 60 ? offset : undefined;
  }

  // Commands run one at a time, so none reads the control info another is
  // about to change, and the settings that arrive while one runs are merged
  // into the next: HomeKit writes power, mode and setpoint together, each to
  // its own handler (issue #21). Like pydaikin's set(), which takes them all.
  protected sendControl(overrides: Record<string, string>): Promise<boolean> {

    if (this._pendingControl) {
      Object.assign(this._pendingControl.overrides, overrides);
      return this._pendingControl.result;
    }

    const merged = { ...overrides };

    const result = this._controlQueue
      // Let the other handlers of the same HomeKit write join first.
      .then(() => new Promise(resolve => setImmediate(resolve)))
      .then(() => {
        this._pendingControl = undefined;
        return this.applyControl(merged);
      });

    this._pendingControl = { overrides: merged, result };
    this._controlQueue = result;

    return result;
  }

  // set_control_info must always carry the full pow/mode/stemp/shum(/f_rate/f_dir)
  // state, so read the current control info, merge the overrides and send it all
  // back — the same flow as pydaikin's _update_settings()/set().
  private async applyControl(overrides: Record<string, string>): Promise<boolean> {

    try {

      const current = await this.getResource(RESOURCE_CONTROL_INFO);
      const missing = REQUIRED_CONTROL_KEYS.filter((key) => current?.[key] === undefined);

      if (current === undefined || missing.length > 0) {
        this.log.debug(`Daikin - sendControl('${this._IP}'): Error: could not read current control info`
          + (current ? ` (missing ${missing.join(', ')})` : ''));
        return false;
      }

      const values = this.mergeControlValues(current, overrides);
      let params = this.buildControlParams(current, values);
      let ret = await this.setControl(params);
      let retried = false;

      if (ret === RET_PARAM_NG && this.mayRetryWholeDegree(current, overrides)) {
        const retry = await this.wholeDegreeRetry(current, params);
        if (retry !== undefined) {
          params = retry;
          ret = await this.setControl(params);
          retried = true;
        }
      }

      if (ret === 'OK') {
        this.log.debug(`Daikin - sendControl('${this._IP}'): '${JSON.stringify(params)}' : OK`);
      }
      else {
        this.log.warn(`Daikin: ${this._IP}: the unit refused the command (ret=${ret || 'missing'}): ${JSON.stringify(params)}`);
      }

      await this.fetchDeviceStatus(true);

      if (ret === 'OK' && 'stemp' in overrides) {
        this.learnSetpointStep(params, retried, overrides['stemp']);
      }

      return ret === 'OK';

    }
    catch(e) {
      this.log.debug(`Daikin - sendControl('${this._IP}'): Error: '${e}'`);
    }

    return false;
  }

  // Sends set_control_info; returns its `ret` ('OK', 'PARAM NG', ...), or ''
  // when the answer has none.
  private async setControl(params: Record<string, string>): Promise<string> {
    return (await this.getFields(RESOURCE_SET_CONTROL, params))?.['ret'] ?? '';
  }

  // Whether a PARAM NG may be blamed on the half degree: a setpoint-only
  // change (nothing merged in) to a half degree inside the safe range, in a
  // mode with a setpoint (dry reports stemp=M, fan stemp=--), on a unit not
  // already known to take half degrees.
  private mayRetryWholeDegree(current: Record<string, string>, overrides: Record<string, string>): boolean {

    const target = parseFloat(overrides['stemp']);
    const mode = this.climateModeByDeviceMode[current['mode']];

    return this._setpointStep !== 'half'
      && Object.keys(overrides).length === 1 && overrides['stemp'] !== undefined
      && mode !== undefined && mode !== CLIMATE_MODE_DEHUMIDIFY && mode !== CLIMATE_MODE_FAN
      && Number.isFinite(parseFloat(current['stemp']))
      && target % 1 === 0.5
      && target > WHOLE_DEGREE_RETRY_RANGE[0] && target < WHOLE_DEGREE_RETRY_RANGE[1];
  }

  // The refused command with the setpoint rounded half up (23.5 -> 24), or
  // undefined when the unit changed meanwhile (another controller), since the
  // retry would then undo that change.
  private async wholeDegreeRetry(current: Record<string, string>, params: Record<string, string>): Promise<Record<string, string> | undefined> {

    const fresh = await this.getResource(RESOURCE_CONTROL_INFO);

    if (fresh === undefined || Object.keys(params).some((key) => current[key] !== undefined && fresh[key] !== current[key])) {
      this.log.debug(`Daikin - sendControl('${this._IP}'): state changed after the refused setpoint ${params['stemp']}, not retrying`);
      return undefined;
    }

    return { ...params, 'stemp': Math.round(parseFloat(params['stemp'])).toFixed(1) };
  }

  // Learns the setpoint step from an accepted setpoint change once the unit
  // reads it back in the same mode — one with a setpoint: fan mode takes
  // and ignores any stemp, which proves nothing.
  private learnSetpointStep(params: Record<string, string>, retried: boolean, requested: string) {

    const stemp = parseFloat(params['stemp']);
    const mode = this.climateModeByDeviceMode[params['mode']];

    if (mode === undefined || mode === CLIMATE_MODE_DEHUMIDIFY || mode === CLIMATE_MODE_FAN
      || this.getValue(RESOURCE_CONTROL_INFO, 'mode') !== params['mode'] || this.getNumber(RESOURCE_CONTROL_INFO, 'stemp') !== stemp) {
      return;
    }

    if (retried) {
      if (this._setpointStep !== 'whole') {
        this.log.info(`Daikin: ${this._IP}: the unit refused ${requested} °C and took ${params['stemp']} °C - `
          + 'it only takes whole degrees, so setpoints are rounded from now on.');
      }
      this._setpointStep = 'whole';
    }
    else if (stemp % 1 === 0.5) {
      this._setpointStep = 'half';
    }
  }

  // Overlays the overrides on the current control state; settings not
  // explicitly overridden follow the per-mode memory of the unit:
  // dt<mode> = target temp, dh<mode> = target humidity, dfr<mode> = fan rate.
  protected mergeControlValues(current: Record<string, string>, overrides: Record<string, string>): Record<string, string> {

    const values: Record<string, string> = { ...current, ...overrides };

    const memoryKeys: [string, string][] = [['stemp', 'dt'], ['shum', 'dh'], ['f_rate', 'dfr']];

    for (const [key, prefix] of memoryKeys) {
      if (!(key in overrides)) {
        const memorized = current[prefix + values['mode']];
        if (memorized !== undefined) {
          values[key] = memorized;
        }
      }
    }

    return values;
  }

  // Builds the query parameters for set_control_info; DaikinAirBaseDevice
  // overrides this since the AirBase firmware expects a different set.
  protected buildControlParams(current: Record<string, string>, values: Record<string, string>): Record<string, string> {

    const params: Record<string, string> = {};

    for (const key of ['pow', 'mode', 'stemp', 'shum']) {
      if (values[key] !== undefined) {
        params[key] = values[key];
      }
    }

    // Some remote controllers don't support f_rate/f_dir; only echo what the
    // unit reports. Australian Alira X units use split f_dir_ud/f_dir_lr keys.
    if (current['f_rate'] !== undefined) {
      params['f_rate'] = values['f_rate'];
    }

    if (current['f_dir_ud'] !== undefined && current['f_dir_lr'] !== undefined) {
      params['f_dir_ud'] = values['f_dir_ud'];
      params['f_dir_lr'] = values['f_dir_lr'];
    }
    else if (current['f_dir'] !== undefined) {
      params['f_dir'] = values['f_dir'];
    }

    return params;
  }

}
