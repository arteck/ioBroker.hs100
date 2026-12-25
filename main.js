/**
 *
 *      ioBroker hs100 Adapter
 *
 *      (c) 2014-2020 arteck <arteck@outlook.com>
 *
 *      MIT License
 *
 */

'use strict';

const utils = require('@iobroker/adapter-core');
const {Client} = require('./lib/tplink-smarthome-api');

const MAX_POWER_VALUE = 10 * 1000; // max value for power consumption: 10 kW
const MIN_POLL_INTERVAL_MS = 5000;
const DEFAULT_POLL_INTERVAL_MS = 30000;
const DEVICE_TIMEOUT_MS = 20000;
const LIGHT_STATE_DATAPOINTS = ['brightness', 'hue', 'saturation', 'color_temp'];

const isBulb = model => /LB/i.test(String(model || ''));
const hasEmeter = model => /110|115/.test(String(model || ''));

function ipToObjectId(ip) {
    return String(ip || '').trim().replace(/[.\s]+/g, '_');
}

function objectIdToIp(id) {
    return String(id || '').trim().replace(/[_\s]+/g, '.');
}

/**
 * Energy (kWh) of the entry with `field === value`, 0 if not found.
 *
 * @param {Array<any>} list
 * @param {string} field
 * @param {number} value
 * @returns {number}
 */
function findEnergy(list, field, value) {
    const entry = (Array.isArray(list) ? list : []).find(e => e && e[field] === value);
    if (!entry) {
        return 0;
    }
    if (entry.energy !== undefined) {
        return Number(entry.energy) || 0;
    }
    if (entry.energy_wh !== undefined) {
        return (Number(entry.energy_wh) || 0) / 1000;
    }
    return 0;
}

class hs100Controll extends utils.Adapter {

    /**
     * @param {Partial<utils.AdapterOptions>} [options]
     */
    constructor(options) {
        super({
            ...options,
            name: 'hs100',
        });

        this.client = new Client({
            defaultSendOptions: {timeout: DEVICE_TIMEOUT_MS, transport: 'tcp'},
        });
        this.pollIntervalMs = DEFAULT_POLL_INTERVAL_MS;
        this.pollTimer = null;
        this.isPolling = false;
        this.isUnloading = false;
        // devices on protocol "auto" that refused port 9999 and answered over KLAP instead
        this.klapDetected = new Set();

        this.on('ready', this.onReady.bind(this));
        this.on('objectChange', this.onObjectChange.bind(this));
        this.on('stateChange', this.onStateChange.bind(this));
        this.on('unload', this.onUnload.bind(this));
    }

    /**
     * Is called when databases are connected and adapter received configuration.
     */
    async onReady() {
        try {
            await this.setStateAsync('info.connection', false, true);
            await this.initialization();
            await this.create_state();
            await this.getInfos();
            this.scheduleNextPoll();
            await this.setStateAsync('info.connection', true, true);
        } catch (err) {
            this.log.error(`Error in onReady: ${err?.stack || err?.message || err}`);
        }
    }

    /**
     * Is called when adapter shuts down - callback has to be called under any circumstances!
     *
     * @param {() => void} callback
     */
    onUnload(callback) {
        this.isUnloading = true;
        try {
            if (this.pollTimer) {
                this.clearTimeout(this.pollTimer);
                this.pollTimer = null;
            }
            this.client.closeKlapConnections();

            this.log.info('cleaned everything up...');
            this.setState('info.connection', false, true, () => callback());
        } catch (err) {
            this.log.warn(`Error during unload: ${err?.message || err}`);
            callback();
        }
    }

    /**
     * Is called if a subscribed object changes
     *
     * @param {string} id
     * @param {ioBroker.Object | null | undefined} obj
     */
    onObjectChange(id, obj) {
        if (obj) {
            this.log.info(`object ${id} changed: ${JSON.stringify(obj)}`);
        } else {
            this.log.info(`object ${id} deleted`);
        }
    }

    /**
     * Is called if a subscribed state changes
     *
     * @param {string} id
     * @param {ioBroker.State | null | undefined} state
     */
    async onStateChange(id, state) {
        if (!state || state.ack) {
            return;
        }

        const parts = String(id || '').split('.');
        if (parts.length < 4) {
            this.log.warn(`Unexpected state ID format: ${id}`);
            return;
        }

        const dp = parts[parts.length - 1];
        const deviceObjId = parts[parts.length - 2];
        const ip = objectIdToIp(deviceObjId);

        this.log.debug(`stateID ${id} changed: ${state.val} (ack = ${state.ack})`);
        await this.setDevice(ip, dp, state);
    }

    /**
     * @param {string} ip
     * @param {string} dp
     * @param {ioBroker.State} state
     */
    async setDevice(ip, dp, state) {
        let devName = '';
        try {
            const device = await this.getKasaDevice(ip);
            if (!device) {
                this.log.warn(`Could not resolve TP-Link device at ${ip}`);
                return;
            }
            devName = device.name || devName;

            const model = device.model || '';
            const bulb = isBulb(model);

            if (dp === 'state') {
                await device.setPowerState(Boolean(state.val));
                this.log.debug(`Set power state of ${ip} (${model}) to ${Boolean(state.val)}`);
            } else if (dp === 'ledState' && !bulb) {
                await device.setLedState(Boolean(state.val));
                this.log.debug(`Set LED state of ${ip} (${model}) to ${Boolean(state.val)}`);
            } else if (bulb && LIGHT_STATE_DATAPOINTS.includes(dp)) {
                const currentLightState = device.sysInfo?.light_state || {};
                const nextLightState = {...currentLightState};

                if (dp === 'brightness' || dp === 'color_temp' || dp === 'hue' || dp === 'saturation') {
                    nextLightState[dp] = Number(state.val);
                } else {
                    nextLightState[dp] = state.val;
                }

                await device.lighting.setLightState(nextLightState);
                this.log.debug(`Updated light state of ${ip} (${model}) for ${dp}`);
            } else {
                this.log.debug(`Ignoring unsupported writable datapoint "${dp}" for device ${ip} (${model})`);
            }
        } catch (error) {
            this.log.warn(`setDevice ${dp} for IP ${ip} ${devName} failed: ${error?.message || error}`);
        }
    }

    scheduleNextPoll() {
        if (this.isUnloading) {
            return;
        }
        if (this.pollTimer) {
            this.clearTimeout(this.pollTimer);
        }
        this.pollTimer = this.setTimeout(async () => {
            await this.getInfos();
            this.scheduleNextPoll();
        }, this.pollIntervalMs);
    }

    async getInfos() {
        // skip a cycle if the previous one has not finished yet
        if (this.isPolling || this.isUnloading) {
            return;
        }
        this.isPolling = true;
        this.log.debug(`get Information`);

        try {
            const devices = Array.isArray(this.config.devices) ? this.config.devices : [];
            const activeDevices = devices.filter(device => device && device.active && device.ip);
            await Promise.allSettled(activeDevices.map(device => this.updateDevice(device)));
        } catch (err) {
            this.log.error(`getInfosError ${err?.message || err}`);
        } finally {
            this.isPolling = false;
        }
    }

    /**
     * @param {{ ip: string, name?: string, active?: boolean }} device
     */
    async updateDevice(device) {
        const ip = device.ip;
        const devName = device.name || ip;
        const ipState = ipToObjectId(ip);

        try {
            const result = await this.getKasaDevice(ip);
            if (!result) {
                return;
            }

            const lastUpdate = Date.now();
            const hsModel = await this.hs_all_info(result, ipState);
            const hsState = isBulb(hsModel)
                ? result.sysInfo?.light_state?.on_off !== 0
                : result.sysInfo?.relay_state !== 0;

            await this.setForeignStateAsync(`${this.namespace}.${ipState}.state`, hsState, true);
            await this.setForeignStateAsync(`${this.namespace}.${ipState}.last_update`, lastUpdate, true);

            if (hasEmeter(hsModel)) {
                await this.hs_getRealtime(result, ipState, devName);
            }

            if (isBulb(hsModel) || hasEmeter(hsModel)) {
                await this.hs_getMonthStats(result, ipState, devName);
                await this.hs_getDayStats(result, ipState, devName);
            }

            if (isBulb(hsModel)) {
                await this.lb_dimmable(result, ipState);
            }
            // bulb KL60
            if (/KL/i.test(hsModel)) {
                const klBright = result.sysInfo?.light_state?.brightness;
                if (klBright !== undefined) {
                    await this.setForeignStateAsync(`${this.namespace}.${ipState}.brightness`, klBright, true);
                }
            }
        } catch (err) {
            if (!this.config.warning) {
                this.log.warn(`Socket connection timeout for ${ipState} (${devName}): ${err?.message || err}`);
            }
        }
    }

    /**
     * Gets the device over the protocol set for it: "legacy" (XOR on port 9999), "klap"
     * (HTTP on port 80, newer Kasa firmware) or "auto", which tries 9999 first and moves to
     * KLAP for good once the device refuses that port.
     *
     * @param {string} ip - the device's IP address, as configured
     */
    async getKasaDevice(ip) {
        const configured = (this.config.devices || []).find(device => device.ip === ip);
        const protocol = (configured && configured.protocol) || 'auto';
        const klap = {transport: 'klap'};

        if (protocol === 'klap' || (protocol === 'auto' && this.klapDetected.has(ip))) {
            return this.client.getDevice({host: ip, defaultSendOptions: klap}, klap);
        }
        try {
            return await this.client.getDevice({host: ip});
        } catch (error) {
            if (protocol !== 'auto' || !/ECONNREFUSED/.test(String(error && (error.code || error.message)))) {
                throw error;
            }
            const device = await this.client.getDevice({host: ip, defaultSendOptions: klap}, klap);
            this.klapDetected.add(ip);
            this.log.info(`${ip} refused port 9999 and answers over KLAP, using KLAP from now on`);
            return device;
        }
    }

    /**
     * @param {any} result
     * @param {string} ipState
     * @returns {Promise<string>}
     */
    async hs_all_info(result, ipState) {
        const hsModel = result.model || 'undefined';
        await Promise.all([
            this.setForeignStateAsync(`${this.namespace}.${ipState}.sw_ver`, result.softwareVersion || 'undefined', true),
            this.setForeignStateAsync(`${this.namespace}.${ipState}.hw_ver`, result.hardwareVersion || 'undefined', true),
            this.setForeignStateAsync(`${this.namespace}.${ipState}.model`, hsModel, true),
            this.setForeignStateAsync(`${this.namespace}.${ipState}.mac`, result.mac || 'undefined', true),
        ]);
        return hsModel;
    }

    /**
     * @param {any} result
     * @param {string} ipState
     * @param {string} devName
     */
    async hs_getDayStats(result, ipState, devName) {
        const dat = new Date();

        try {
            const resultDayStats = await result.emeter.getDayStats(dat.getFullYear(), dat.getMonth() + 1);
            const dayList = Array.isArray(resultDayStats?.day_list) ? resultDayStats.day_list : [];
            const energy = findEnergy(dayList, 'day', dat.getDate());
            await this.setForeignStateAsync(`${this.namespace}.${ipState}.totalNow`, energy, true);
        } catch (err) {
            this.log.error(`result.emeter.getDayStats ${ipState} ${devName}: ${err?.message || err}`);
        }
    }

    /**
     * @param {any} result
     * @param {string} ipState
     * @param {string} devName
     */
    async hs_getMonthStats(result, ipState, devName) {
        const dat = new Date();

        try {
            const resultMonthStats = await result.emeter.getMonthStats(dat.getFullYear());
            const monthList = Array.isArray(resultMonthStats?.month_list) ? resultMonthStats.month_list : [];
            const energy = findEnergy(monthList, 'month', dat.getMonth() + 1);
            await this.setForeignStateAsync(`${this.namespace}.${ipState}.totalMonthNow`, energy, true);
        } catch (err) {
            this.log.error(`result.emeter.getMonthStats ${ipState} ${devName}: ${err?.message || err}`);
        }
    }

    /**
     * @param {any} result
     * @param {string} ipState
     * @param {string} devName
     */
    async hs_getRealtime(result, ipState, devName) {
        const hsHwVer = result.hardwareVersion;

        try {
            const resultRealtime = await result.emeter.getRealtime();
            if (!resultRealtime) {
                return;
            }

            let hsCurrent;
            let hsPower;
            let hsVoltage;

            if (hsHwVer === '2.0' || hsHwVer === '3.0') {
                hsCurrent = resultRealtime.current_ma;
                hsPower = resultRealtime.power_mw > 0 ? resultRealtime.power_mw / 1000 : resultRealtime.power_mw;
                hsVoltage = resultRealtime.voltage_mv > 0 ? resultRealtime.voltage_mv / 1000 : resultRealtime.voltage_mv;
            } else {
                hsCurrent = resultRealtime.current;
                hsPower = resultRealtime.power;
                hsVoltage = Math.ceil(resultRealtime.voltage);
            }

            const hsLed = result.sysInfo?.led_off === 0;
            const parsedPower = parseFloat(hsPower) || 0;

            await this.setForeignStateAsync(`${this.namespace}.${ipState}.current`, parseFloat(hsCurrent) || 0, true);
            if (parsedPower < MAX_POWER_VALUE) {
                await this.setForeignStateAsync(`${this.namespace}.${ipState}.power`, parsedPower, true);
            }
            await this.setForeignStateAsync(`${this.namespace}.${ipState}.voltage`, parseFloat(hsVoltage) || 0, true);
            await this.setForeignStateAsync(`${this.namespace}.${ipState}.ledState`, hsLed, true);
            this.log.debug(`Refresh Data HS110 ${ipState} ${devName}`);
        } catch (err) {
            this.log.error(`Error in hs_getRealtime ${ipState} ${devName}: ${err?.message || err}`);
        }
    }

    /**
     * @param {any} result
     * @param {string} ipState
     */
    async lb_dimmable(result, ipState) {
        if (result.sysInfo?.is_dimmable === 1 && result.sysInfo?.light_state) {
            const lightState = result.sysInfo.light_state;
            await Promise.all([
                this.setForeignStateAsync(`${this.namespace}.${ipState}.brightness`, lightState.brightness, true),
                this.setForeignStateAsync(`${this.namespace}.${ipState}.color_temp`, lightState.color_temp, true),
                this.setForeignStateAsync(`${this.namespace}.${ipState}.hue`, lightState.hue, true),
                this.setForeignStateAsync(`${this.namespace}.${ipState}.saturation`, lightState.saturation, true),
            ]);
        }
    }

    async create_state() {
        this.log.debug(`create state`);

        const devices = Array.isArray(this.config.devices) ? this.config.devices : [];
        for (const device of devices) {
            if (device && device.active && device.ip) {
                this.log.info(`Start with ${device.ip} ${device.name} `);
                await this.cre_state(device.ip, device.name);
            }
        }
    }

    ip_replace(ip) {
        return ipToObjectId(ip);
    }

    /**
     * @param {string} ipState
     * @param {string} id
     * @param {string} name
     * @param {Record<string, any>} common
     */
    async createDeviceState(ipState, id, name, common) {
        await this.extendObjectAsync(`${ipState}.${id}`, {
            type: 'state',
            common: {
                name,
                read: true,
                write: false,
                ...common,
            },
            native: {},
        });
    }

    /**
     * @param {string} ip
     * @param {string} [devName]
     */
    async cre_state(ip, devName) {
        let hsModel;

        try {
            this.log.debug(`create_state for IP : ${ip}`);

            const result = await this.getKasaDevice(ip);
            if (!result) {
                this.log.warn(`Could not resolve TP-Link device at ${ip}`);
                return;
            }

            hsModel = result.model || '';
            const hsState = result.sysInfo?.relay_state === 1;
            const ipState = ipToObjectId(ip);
            const name = devName || ip;
            const create = (id, common) => this.createDeviceState(ipState, id, name, common);

            await this.extendObjectAsync(ipState, {
                type: 'device',
                common: {name},
                native: {},
            });

            await create('state', {write: true, type: 'boolean', def: hsState, role: 'switch', desc: 'Switch on/off'});
            await create('last_update', {type: 'number', role: 'value.time', desc: 'last update'});
            await create('mac', {type: 'string', def: result.mac, role: 'value', desc: 'Mac address'});
            await create('sw_ver', {type: 'string', def: result.softwareVersion, role: 'value', desc: 'Software Version'});
            await create('hw_ver', {type: 'string', def: result.hardwareVersion, role: 'value', desc: 'Hardware Version'});
            await create('model', {type: 'string', def: hsModel, role: 'value', desc: 'Model'});

            // plug HS110
            if (hasEmeter(hsModel)) {
                await create('current', {type: 'number', def: 0, role: 'value.current', unit: 'mA', desc: 'current value'});
                await create('power', {type: 'number', unit: 'W', def: 0, role: 'value', desc: 'power value'});
                await create('voltage', {type: 'number', def: 0, role: 'value.voltage', unit: 'V', desc: 'voltage value'});
                await create('ledState', {type: 'boolean', def: result.sysInfo?.led_off === 0, role: 'switch', desc: 'Led on/off'});
            }

            // bulb LBxxx
            if (isBulb(hsModel)) {
                await create('brightness', {type: 'number', def: 100, role: 'value', desc: 'brightness'});
                await create('saturation', {type: 'number', def: 100, role: 'value', desc: 'saturation'});
                await create('hue', {type: 'number', def: 0, role: 'value', desc: 'color'});
                await create('color_temp', {type: 'number', def: 2700, role: 'value', desc: 'color_temp'});
            }

            if (isBulb(hsModel) || hasEmeter(hsModel)) {
                await create('totalNow', {type: 'number', def: 0, role: 'value', unit: 'kWh', desc: 'total now value'});
                await create('totalMonthNow', {type: 'number', def: 0, role: 'value', unit: 'kWh', desc: 'total month now value'});
            }

            await this.subscribeForeignStatesAsync(`${this.namespace}.${ipState}.state`);

            this.log.debug(`${hsModel} generated ${ip}`);
        } catch (error) {
            this.log.warn(`Could not create states for ${ip}: ${error?.message || error}`);
        }
    }

    async initialization() {
        this.client.klapCredentials = {
            username: this.config.klapUsername || '',
            password: this.config.klapPassword || '',
        };

        if (!Array.isArray(this.config.devices) || this.config.devices.length === 0) {
            this.log.warn('No devices configured in adapter settings');
        }

        const rawIntervalMs = Number(this.config.interval) * 1000;
        this.pollIntervalMs = Number.isFinite(rawIntervalMs) && rawIntervalMs >= MIN_POLL_INTERVAL_MS
            ? Math.floor(rawIntervalMs)
            : DEFAULT_POLL_INTERVAL_MS;
    }
}

if (require.main !== module) {
    // Export the constructor in compact mode
    /**
     * @param {Partial<utils.AdapterOptions>} [options]
     */
    module.exports = options => new hs100Controll(options);
} else {
    // otherwise start the instance directly
    new hs100Controll();
}
