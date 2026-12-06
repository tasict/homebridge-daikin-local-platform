import DaikinPlatformLogger from './logger';
import axios, { AxiosInstance, AxiosRequestConfig } from 'axios';
import rateLimit from 'axios-rate-limit';

import {
  MIN_REQUEST_INTERVAL_MS
} from './const';

export const CLIMATE_MODE_FAN = '0000';
export const CLIMATE_MODE_HEATING = '0100';
export const CLIMATE_MODE_COOLING = '0200';
export const CLIMATE_MODE_AUTO = '0300';
export const CLIMATE_MODE_DEHUMIDIFY = '0500';
export const CLIMATE_MODE_HUMIDIFY = '0800';

export const CLIMATE_FAN_SPEED_AUTO = '0A00';
export const CLIMATE_FAN_SPEED_SLIENT = '0B00';
export const CLIMATE_FAN_SPEED_1 = '0300';
export const CLIMATE_FAN_SPEED_2 = '0400';
export const CLIMATE_FAN_SPEED_3 = '0500';
export const CLIMATE_FAN_SPEED_4 = '0600';
export const CLIMATE_FAN_SPEED_5 = '0700';

export const MODE_NAME_BY_CODE: Record<string, string> = {
  [CLIMATE_MODE_FAN]: 'Fan',
  [CLIMATE_MODE_HEATING]: 'Heating',
  [CLIMATE_MODE_COOLING]: 'Cooling',
  [CLIMATE_MODE_AUTO]: 'Auto',
  [CLIMATE_MODE_DEHUMIDIFY]: 'Dehumidify',
  [CLIMATE_MODE_HUMIDIFY]: 'Humidify',
};

// Bidirectional mapping between Daikin fan-speed codes, the HomeKit rotation-speed
// step (0 = auto ... 6 = level 5) and the human-readable name.
export const FAN_SPEED_TABLE: { code: string; number: number; name: string }[] = [
  { code: CLIMATE_FAN_SPEED_AUTO, number: 0, name: 'Auto' },
  { code: CLIMATE_FAN_SPEED_SLIENT, number: 1, name: 'Silent' },
  { code: CLIMATE_FAN_SPEED_1, number: 2, name: '1' },
  { code: CLIMATE_FAN_SPEED_2, number: 3, name: '2' },
  { code: CLIMATE_FAN_SPEED_3, number: 4, name: '3' },
  { code: CLIMATE_FAN_SPEED_4, number: 5, name: '4' },
  { code: CLIMATE_FAN_SPEED_5, number: 6, name: '5' },
];

// On/off features some units have besides their climate settings, each its
// own switch in the accessory layer (climateFeatureSwitches). The unit
// settles which can run together (e.g. Powerful ends Econo), as with the
// remote; `led` is the Wi-Fi adapter's status light.
export type DaikinFeature = 'powerful' | 'econo' | 'comfort' | 'streamer' | 'led';
export const DAIKIN_FEATURES: DaikinFeature[] = ['powerful', 'econo', 'comfort', 'streamer', 'led'];

// One zone of a ducted system (AirBase, SkyFi), in the unit's order.
export interface DaikinZone {
  name: string;
  on: boolean;
}

// AirBase systems name the zone slots they do not use '-' (Home Assistant
// skips those too); they get no switch.
export const isZoneInUse = (zone: DaikinZone): boolean => zone.name !== '-';

// Capabilities read by a request of their own, which can fail while the rest
// of the status arrives (see isCapabilityKnown).
export type DaikinCapability = 'energy' | 'zones' | 'demandControl';

// Energy counters as the unit reports them (dsiot `i_power`). Arrays are
// chronological: dailyWh ends with today, thisYearKWh with the current month.
export interface EnergyHistory {
  todayRuntimeMinutes: number;
  dailyWh: number[];          // last 7 days, 100 Wh resolution
  thisYearKWh: number[];      // Jan .. current month
  previousYearKWh: number[];  // Jan .. Dec
  utcOffsetMinutes?: number;  // the unit's time zone, which sets its day boundary
}

// Protocol-independent Daikin device. Subclasses implement one wire protocol
// each (see DaikinDsiotDevice and DaikinBRP069Device); every getter/setter
// exchanges values in the shared CLIMATE_MODE_* / CLIMATE_FAN_SPEED_* codes so
// the accessory layer never needs to know which protocol is underneath.
export abstract class DaikinDevice {

  protected _IP: string;
  protected _Response: object;
  protected _log: DaikinPlatformLogger;
  protected _lastUpdateTimestamp: number = 0;
  // Status listeners: a unit being migrated has both a HAP and a Matter accessory.
  protected _callbacks: ((device: DaikinDevice) => void)[] = [];
  // Shared promise for an in-flight query so concurrent reads don't each hit the unit.
  protected _inflightQuery: Promise<any> | null = null;
  // Each unit has its own request queue: with a shared one, a command waited
  // behind every other unit's polling (issue #21).
  private readonly _http: AxiosInstance;

  constructor(
    public readonly IP: string,
    protected readonly log: DaikinPlatformLogger,
  ) {
    this._IP = IP;
    this._Response = {};
    this._log = log;
    this._http = rateLimit(axios.create(), { maxRequests: 1, perMilliseconds: this.requestIntervalMs() });
  }

  // Minimum time between two requests to the unit. dsiot controllers answer a
  // burst (e.g. dragging the fan speed) with HTTP 429.
  protected requestIntervalMs(): number {
    return 500;
  }

  // Homebridge saves accessory.context, which holds this device, as JSON.
  // Persist only the IP (the platform's cache lookups read nothing else):
  // live state such as the BRP072C https.Agent holds circular sockets
  // mid-request and would fail the save for the whole bridge.
  public toJSON() {
    return { IP: this.IP };
  }

  public addCallback(callback: (device: DaikinDevice) => void) {
    this._callbacks.push(callback);
  }

  protected async request(config: AxiosRequestConfig): Promise<any> {
    return this._http.request(config);
  }

  public async queryDevice(bForce:boolean = false): Promise<any> {

    if(!bForce) {
      if((Date.now() - this._lastUpdateTimestamp) < MIN_REQUEST_INTERVAL_MS) {
        this.log.debug(`Daikin - queryDevice('${this._IP}'): Skipping query as last update was less than ${MIN_REQUEST_INTERVAL_MS} ms ago`);
        return this._Response;
      }

      // Coalesce concurrent (non-forced) reads onto a single request.
      if(this._inflightQuery) {
        return this._inflightQuery;
      }
    }

    const request = this._doQuery();

    if(!bForce) {
      this._inflightQuery = request;
    }

    try {
      return await request;
    }
    finally {
      if(this._inflightQuery === request) {
        this._inflightQuery = null;
      }
    }
  }

  protected abstract _doQuery(): Promise<any>;

  // Short human-readable protocol tag used in discovery logs.
  public abstract getProtocolName(): string;

  // Lightweight protocol check used during discovery; must stay quiet on
  // failure (debug only) since probing the wrong protocol is expected.
  public abstract probe(): Promise<boolean>;

  public async fetchDeviceStatus(bForce:boolean = false): Promise<boolean> {

    const response = await this.queryDevice(bForce);

    if(response === undefined) {
      this.log.error(`Daikin - fetchDeviceStatus('${this._IP}', ${bForce}): Error: No response from device`);
      return false;
    }


    if(!this.getMacAddress()){
      this.log.error(`Daikin - fetchDeviceStatus(${bForce}): Error: ${this._IP} no MAC address found`);
      this.log.debug(`Daikin - fetchDeviceStatus(${bForce}): Response: '${this._Response}'`);
      return false;
    }


    this.log.debug(`Daikin - fetchDeviceStatus(${bForce}): Name: ${this.getDeviceName()} MAC:${this.getMacAddress()} Power:${this.getPowerStatus()} Temp:${this.getIndoorTemperature()} Humidity:${this.getIndoorHumidity()} Target Temp:${this.getTargetTemperature()}'  Mode:${this.getOperationModeName()} FanSpeed:${this.getFanSpeedName()} `);

    this._callbacks.forEach((callback) => callback(this));

    return true;
  }

  public getDeviceIP(): string {
    return this._IP;
  }

  public abstract getMacAddress(): string;

  public abstract getSSID(): string;

  public abstract getDeviceName(): string;

  public abstract getDeviceReg(): string;

  public abstract getDeviceType(): string;

  public abstract getFirmwareVersion(): string;

  public abstract getPowerStatus(): boolean;

  public abstract setPowerStatus(power: boolean): Promise<boolean>;

  public abstract getIndoorTemperature(): number;

  public abstract getIndoorHumidity(): number;

  public abstract getOutdoorTemperature(): number;

  // Returns one of the CLIMATE_MODE_* codes.
  public abstract getOperationMode(): string;

  public abstract setOperationMode(mode: string): Promise<boolean>;

  public abstract supportsOperationMode(mode: string): boolean;

  public getOperationModeName(): string {

    return MODE_NAME_BY_CODE[this.getOperationMode()] ?? 'Unknown';

  }

  public getSupportedOperationModeNames(): string[] {

    return Object.keys(MODE_NAME_BY_CODE)
      .filter(mode => this.supportsOperationMode(mode))
      .map(mode => MODE_NAME_BY_CODE[mode]);
  }

  public abstract getTargetTemperatureWithMode(mode:string): number;

  public getTargetTemperature(): number {

    const mode = this.getOperationMode();

    return this.getTargetTemperatureWithMode(mode);

  }

  public abstract setTargetTemperature(temperature: number): Promise<boolean>;

  public abstract getTargetTemperatureRange(): number[];

  public abstract getCoolingThresholdTemperatureRange(): number[];

  public abstract getHeatingThresholdTemperatureRange(): number[];

  // Returns one of the CLIMATE_FAN_SPEED_* codes.
  public abstract getFanSpeed(): string;

  public abstract setFanSpeed(speed: string): Promise<boolean>;

  public getFanSpeedName(): string {

    const speed = this.getFanSpeed();

    return FAN_SPEED_TABLE.find(entry => entry.code === speed)?.name ?? 'Unknown';
  }

  public getFanSpeedNumber(): number {

    const speed = this.getFanSpeed();

    return FAN_SPEED_TABLE.find(entry => entry.code === speed)?.number ?? 0;
  }

  // Whether the unit reports an indoor humidity / outdoor temperature reading;
  // the accessory only exposes the matching HomeKit sensor service when true.
  public supportsIndoorHumidity(): boolean {
    return true;
  }

  public supportsOutdoorTemperature(): boolean {
    return true;
  }

  // Vane swing, one boolean per axis. Not every unit has both axes (ducted
  // units have neither), so the accessory layer checks supportsSwing* before
  // exposing the matching HomeKit controls. setSwing sets both axes in one
  // device command; unsupported axes are ignored.
  public supportsSwingVertical(): boolean {
    return false;
  }

  public supportsSwingHorizontal(): boolean {
    return false;
  }

  public getSwingVertical(): boolean {
    return false;
  }

  public getSwingHorizontal(): boolean {
    return false;
  }

  public async setSwing(vertical: boolean, horizontal: boolean): Promise<boolean> {
    this.log.debug(`Daikin - setSwing(${vertical}, ${horizontal}): not supported by '${this._IP}'`);
    return false;
  }

  // Manual fan speeds and the automatic one. Some ducted units have neither
  // (fan speed set by the zones), some no automatic speed.
  public supportsFanSpeedControl(): boolean {
    return true;
  }

  public supportsFanSpeedAuto(): boolean {
    return true;
  }

  // The outdoor compressor: 'stopped' means the unit neither heats nor cools,
  // whatever the room reading says; 'running' is only reported when the
  // compressor serves this unit alone — on a multi-split it may run for
  // another indoor unit. Undefined when the unit does not say.
  public getCompressorState(): 'running' | 'stopped' | undefined {
    return undefined;
  }

  // What a unit that is on is doing, for both accessories' heating/cooling
  // status: idle in fan and dry mode and while the compressor is stopped; in
  // the mode's direction while it runs for this unit alone (Auto: towards
  // the setpoint); otherwise read off the room vs the target temperature,
  // idle when either is unknown.
  public getActivity(): 'heating' | 'cooling' | 'idle' {

    const mode = this.getOperationMode();
    const heats = mode === CLIMATE_MODE_AUTO || mode === CLIMATE_MODE_HEATING;
    const cools = mode === CLIMATE_MODE_AUTO || mode === CLIMATE_MODE_COOLING;
    const compressor = this.getCompressorState();

    if ((!heats && !cools) || compressor === 'stopped') {
      return 'idle';
    }
    if (compressor === 'running' && mode !== CLIMATE_MODE_AUTO) {
      return mode === CLIMATE_MODE_HEATING ? 'heating' : 'cooling';
    }

    const indoor = this.getIndoorTemperature();
    const target = this.getTargetTemperature();

    if (!Number.isFinite(indoor) || !Number.isFinite(target)) {
      return 'idle';
    }
    return heats && indoor < target ? 'heating' : cools && indoor > target ? 'cooling' : 'idle';
  }

  // Power metering: an instantaneous reading (dsiot units with the en_ipower
  // function only).
  public supportsPowerMeasurement(): boolean {
    return false;
  }

  // Instantaneous consumption in W, NaN when unknown.
  public getPowerConsumption(): number {
    return NaN;
  }

  // Energy counters (fetchEnergyHistory): metered dsiot units and BRP069
  // units that report their consumption history.
  public supportsEnergyMeasurement(): boolean {
    return this.supportsPowerMeasurement();
  }

  // Settles supportsEnergyMeasurement() where that takes requests of its own
  // (BRP069). The platform calls it only for units published over Matter,
  // the only place energy is shown, so HomeKit-only units are never asked.
  public async prepareEnergy(): Promise<void> {
    // Nothing to settle by default.
  }

  // False while a capability's own request has not been answered yet (it
  // failed, or for energy, prepareEnergy could not reach the unit): the
  // accessories then keep the tiles they had instead of dropping them.
  public isCapabilityKnown(capability: DaikinCapability): boolean {
    return true;
  }

  public async fetchEnergyHistory(): Promise<EnergyHistory | undefined> {
    return undefined;
  }

  // Feature switches (see DaikinFeature).
  public supportsFeature(feature: DaikinFeature): boolean {
    return false;
  }

  public getFeature(feature: DaikinFeature): boolean {
    return false;
  }

  public async setFeature(feature: DaikinFeature, on: boolean): Promise<boolean> {
    this.log.debug(`Daikin - setFeature(${feature}, ${on}): not supported by '${this._IP}'`);
    return false;
  }

  // Demand control: a cap on the unit's power draw, in percent of its
  // nominal power (BRP069 units with the dmnd function).
  public supportsDemandControl(): boolean {
    return false;
  }

  public isDemandControlOn(): boolean {
    return false;
  }

  // The cap in percent; 100 when off.
  public getDemandLimit(): number {
    return 100;
  }

  // Switches the cap on at `percent` (manual mode), or off.
  public async setDemandControl(on: boolean, percent?: number): Promise<boolean> {
    this.log.debug(`Daikin - setDemandControl(${on}, ${percent}): not supported by '${this._IP}'`);
    return false;
  }

  // Zones of a ducted system; empty when the unit has none.
  public getZones(): DaikinZone[] {
    return [];
  }

  public async setZone(index: number, on: boolean): Promise<boolean> {
    this.log.debug(`Daikin - setZone(${index}, ${on}): not supported by '${this._IP}'`);
    return false;
  }

  // Optional features not available on every protocol; subclasses override.
  public getMotionDetection(): boolean {
    return false;
  }

  public async setMotionDetection(bEnable: boolean): Promise<boolean> {
    this.log.debug(`Daikin - setMotionDetection(${bEnable}): not supported by '${this._IP}'`);
    return false;
  }

  public async setShowSSID(bShow: boolean): Promise<boolean> {
    this.log.debug(`Daikin - setShowSSID(${bShow}): not supported by '${this._IP}'`);
    return false;
  }

}
