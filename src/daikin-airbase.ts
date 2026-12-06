import {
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
  DaikinCapability,
  DaikinZone,
} from './daikin-device';

import {
  DaikinBRP069Device,
  RESOURCE_BASIC_INFO,
  RESOURCE_CONTROL_INFO,
  RESOURCE_MODEL_INFO,
  RESOURCE_SENSOR_INFO,
} from './daikin-brp069';

const RESOURCE_ZONE_SETTING = 'aircon/get_zone_setting';
const RESOURCE_SET_ZONE_SETTING = 'aircon/set_zone_setting';

// AirBase (BRP15B61) adapters, common on Australian ducted systems. Same
// query-string protocol as BRP069 but with every path under a `skyfi/`
// prefix, different mode / fan-rate numbering and a fixed set_control_info
// parameter set. Semantics follow pydaikin's daikin_airbase.py.

// AirBase `mode` codes: 0 = fan, 1 = heat, 2 = cool, 3 = auto, 7 = dry.
const CLIMATE_MODE_BY_AIRBASE_MODE: Record<string, string> = {
  '0': CLIMATE_MODE_FAN,
  '1': CLIMATE_MODE_HEATING,
  '2': CLIMATE_MODE_COOLING,
  '3': CLIMATE_MODE_AUTO,
  '7': CLIMATE_MODE_DEHUMIDIFY,
};

const AIRBASE_MODE_BY_CLIMATE_MODE: Record<string, string> = {
  [CLIMATE_MODE_FAN]: '0',
  [CLIMATE_MODE_HEATING]: '1',
  [CLIMATE_MODE_COOLING]: '2',
  [CLIMATE_MODE_AUTO]: '3',
  [CLIMATE_MODE_DEHUMIDIFY]: '7',
};

// Per-mode target-temperature memory keys (dt<mode>): dt1 = heat, dt2 = cool.
const AIRBASE_TARGET_TEMP_KEY_BY_MODE: Record<string, string> = {
  [CLIMATE_MODE_HEATING]: 'dt1',
  [CLIMATE_MODE_COOLING]: 'dt2',
  [CLIMATE_MODE_AUTO]: 'dt3',
  [CLIMATE_MODE_DEHUMIDIFY]: 'dt7',
};

// AirBase fans have three speeds (1 = low, 3 = mid, 5 = high) plus a separate
// f_auto flag; quantize the plugin's five levels onto them.
const AIRBASE_F_RATE_BY_FAN_SPEED_CODE: Record<string, string> = {
  [CLIMATE_FAN_SPEED_SLIENT]: '1',
  [CLIMATE_FAN_SPEED_1]: '1',
  [CLIMATE_FAN_SPEED_2]: '1',
  [CLIMATE_FAN_SPEED_3]: '3',
  [CLIMATE_FAN_SPEED_4]: '5',
  [CLIMATE_FAN_SPEED_5]: '5',
};

// Units with two speeds (frate_steps=2) have low and high only.
const AIRBASE_F_RATE_BY_FAN_SPEED_CODE_2_STEPS: Record<string, string> = {
  [CLIMATE_FAN_SPEED_SLIENT]: '1',
  [CLIMATE_FAN_SPEED_1]: '1',
  [CLIMATE_FAN_SPEED_2]: '1',
  [CLIMATE_FAN_SPEED_3]: '5',
  [CLIMATE_FAN_SPEED_4]: '5',
  [CLIMATE_FAN_SPEED_5]: '5',
};

const FAN_SPEED_CODE_BY_AIRBASE_F_RATE: Record<string, string> = {
  '0': CLIMATE_FAN_SPEED_AUTO,
  '1': CLIMATE_FAN_SPEED_1,
  '3': CLIMATE_FAN_SPEED_3,
  '5': CLIMATE_FAN_SPEED_5,
};

export class DaikinAirBaseDevice extends DaikinBRP069Device {

  protected readonly climateModeByDeviceMode: Record<string, string> = CLIMATE_MODE_BY_AIRBASE_MODE;
  protected readonly deviceModeByClimateMode: Record<string, string> = AIRBASE_MODE_BY_CLIMATE_MODE;
  protected readonly targetTempKeyByMode: Record<string, string> = AIRBASE_TARGET_TEMP_KEY_BY_MODE;

  public getProtocolName(): string {
    return 'AirBase (BRP15)';
  }

  // Every AirBase endpoint lives under the skyfi/ prefix.
  protected resourcePath(path: string): string {
    return `skyfi/${path}`;
  }

  public getDeviceType(): string {

    const model = this.getValue(RESOURCE_MODEL_INFO, 'model');

    if (model && model !== 'NOTSUPPORT') {
      return model;
    }

    // AirBase adapters report model=NOTSUPPORT; use the adapter name instead.
    return 'Airbase BRP15B61';
  }

  // AirBase units report otemp='-' when no outdoor thermometer is fitted.
  public supportsOutdoorTemperature(): boolean {
    return Number.isFinite(this.getNumber(RESOURCE_SENSOR_INFO, 'otemp'));
  }

  // Ducted systems have no controllable vanes: the firmware still echoes an
  // f_dir field (always 0), so the inherited presence check would wrongly
  // advertise swing. pydaikin's DaikinAirBase does not support swing either.
  public supportsSwingVertical(): boolean {
    return false;
  }

  public supportsSwingHorizontal(): boolean {
    return false;
  }

  // No energy endpoints on the AirBase firmware (pydaikin reads none).
  protected async probeEnergy(): Promise<boolean> {
    return false;
  }

  // The zone list is an optional read: unknown until it has been answered,
  // unless the unit reports that it has no zones.
  public isCapabilityKnown(capability: DaikinCapability): boolean {
    if (capability === 'zones') {
      return this._Response[RESOURCE_ZONE_SETTING] !== undefined || this.capability('en_zone') === '0';
    }
    return super.isCapabilityKnown(capability);
  }

  protected optionalResources(): string[] {
    return [...super.optionalResources(), RESOURCE_ZONE_SETTING];
  }

  // A capability flag, wherever the firmware reports it (model_info on the
  // units pydaikin was written against).
  private capability(key: string): string | undefined {
    return [RESOURCE_MODEL_INFO, RESOURCE_BASIC_INFO, RESOURCE_CONTROL_INFO]
      .map((resource) => this.getValue(resource, key))
      .find((value) => value !== undefined);
  }

  // Fan speed is fixed on units with en_frate=0 and set by the zone dampers
  // on linear-zone systems (en_linear_zone=1); en_frate_auto=0 means no
  // automatic speed (pydaikin's support_fan_rate / fan_rate).
  public supportsFanSpeedControl(): boolean {
    return this.capability('en_frate') !== '0' && this.capability('en_linear_zone') !== '1';
  }

  public supportsFanSpeedAuto(): boolean {
    return this.supportsFanSpeedControl() && this.capability('en_frate_auto') !== '0';
  }

  // Zones: get_zone_setting's zone_name and zone_onoff, ';'-separated and
  // percent-encoded; en_zone, when reported, is how many are in use.
  public getZones(): DaikinZone[] {
    const names = this.zoneList('zone_name');
    const states = this.zoneList('zone_onoff');
    const count = parseInt(this.capability('en_zone') ?? '', 10);
    const zones = names.map((name, index) => ({
      name: name.replace(/^[\s+,]+|[\s+,]+$/g, '') || `Zone ${index + 1}`,
      on: states[index] === '1',
    }));
    return Number.isFinite(count) && count >= 0 ? zones.slice(0, count) : zones;
  }

  private zoneList(key: string, source?: Record<string, string>): string[] {
    const raw = source ? source[key] : this.getValue(RESOURCE_ZONE_SETTING, key);
    if (!raw) {
      return [];
    }
    let decoded = raw;
    try {
      decoded = decodeURIComponent(raw);
    }
    catch(e) {
      // Keep the raw text.
    }
    return decoded.split(';');
  }

  // set_zone_setting takes the whole list back: zone_name exactly as the unit
  // sent it (re-encoding it turns %20 into %2520, as pydaikin found) and the
  // new states percent-encoded like pydaikin sends them. Both go into the
  // path, so the request layer does not encode them again.
  public async setZone(index: number, on: boolean): Promise<boolean> {

    try {
      const current = await this.getResource(RESOURCE_ZONE_SETTING);
      const states = current ? this.zoneList('zone_onoff', current) : [];

      if (!current || current['zone_name'] === undefined || index < 0 || index >= states.length) {
        this.log.debug(`Daikin - setZone(${index}, ${on}): no such zone on '${this._IP}'`);
        return false;
      }

      states[index] = on ? '1' : '0';
      const params: [string, string][] = [
        ['zone_name', current['zone_name']],
        ['zone_onoff', encodeURIComponent(states.join(';')).toLowerCase()],
      ];
      // Units with per-zone setpoints expect them back too.
      for (const key of ['lztemp_c', 'lztemp_h']) {
        if (current[key] !== undefined) {
          params.push([key, current[key]]);
        }
      }

      const path = `${RESOURCE_SET_ZONE_SETTING}?${params.map(([key, value]) => `${key}=${value}`).join('&')}`;
      const ret = (await this.getFields(path))?.['ret'] ?? '';

      if (ret !== 'OK') {
        this.log.warn(`Daikin: ${this._IP}: the unit refused the command (ret=${ret || 'missing'}): /${path}`);
      }

      await this.fetchDeviceStatus(true);

      return ret === 'OK';
    }
    catch(e) {
      this.log.debug(`Daikin - setZone('${this._IP}'): Error: '${e}'`);
    }

    return false;
  }

  // Fan-speed auto lives in the separate f_auto flag, not in f_rate.
  public getFanSpeed(): string {

    if (this.getValue(RESOURCE_CONTROL_INFO, 'f_auto') === '1') {
      return CLIMATE_FAN_SPEED_AUTO;
    }

    const rate = this.getValue(RESOURCE_CONTROL_INFO, 'f_rate');

    return (rate !== undefined ? FAN_SPEED_CODE_BY_AIRBASE_F_RATE[rate] : undefined) ?? CLIMATE_FAN_SPEED_AUTO;
  }

  public async setFanSpeed(speed: string): Promise<boolean> {

    if (!this.supportsFanSpeedControl() || (speed === CLIMATE_FAN_SPEED_AUTO && !this.supportsFanSpeedAuto())) {
      this.log.debug(`Daikin - setFanSpeed(${speed}): the unit has no such fan setting ('${this._IP}')`);
      return false;
    }

    if (speed === CLIMATE_FAN_SPEED_AUTO) {
      // Keep the current base rate (dfr<mode> memory fills f_rate) and raise the flag.
      return await this.sendControl({ 'f_auto': '1' });
    }

    const rate = (this.capability('frate_steps') === '2'
      ? AIRBASE_F_RATE_BY_FAN_SPEED_CODE_2_STEPS : AIRBASE_F_RATE_BY_FAN_SPEED_CODE)[speed];

    if (rate === undefined) {
      this.log.debug(`Daikin - setFanSpeed(): Error: unsupported speed: '${speed}'`);
      return false;
    }

    return await this.sendControl({ 'f_rate': rate, 'f_auto': '0' });
  }

  protected mergeControlValues(current: Record<string, string>, overrides: Record<string, string>): Record<string, string> {

    const values = super.mergeControlValues(current, overrides);

    // When the fan speed isn't being changed, follow the unit's per-mode
    // auto-fan memory (auto<mode>), mirroring pydaikin's _update_settings().
    if (current['f_auto'] !== undefined && !('f_auto' in overrides) && !('f_rate' in overrides)) {
      const memorized = current['auto' + values['mode']];
      if (memorized !== undefined) {
        values['f_auto'] = memorized;
      }
    }

    return values;
  }

  // The AirBase firmware expects this exact parameter set (including the
  // empty lpw and f_airside) on every set_control_info call.
  protected buildControlParams(current: Record<string, string>, values: Record<string, string>): Record<string, string> {

    return {
      'f_airside': values['f_airside'] ?? '0',
      'f_auto': values['f_auto'] ?? '0',
      'f_dir': values['f_dir'] ?? '0',
      'f_rate': (values['f_rate'] ?? '1').charAt(0),
      'lpw': '',
      'mode': values['mode'],
      'pow': values['pow'],
      'shum': values['shum'] ?? '--',
      'stemp': values['stemp'],
    };
  }

}
